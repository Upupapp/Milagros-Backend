/**
 * Numbered migrations against a real Postgres (MILAGROS_PG_TEST_URL), each test on its own throwaway schema.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import pg from 'pg';
import { PgStore } from '../../src/adapters/data/postgres/pg-store.ts';
import { loadMigrations, migrate, migrationStatus, MigrationError } from '../../src/adapters/data/postgres/migrations.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import { defineCollection, type Row } from '../../src/ports/repository.ts';
import { dropSchemas, PG_SKIP, PG_URL, schemaName, sql } from '../pg-schemas.ts';

describe('postgres migrations', { skip: PG_SKIP }, () => {
  const schemas: string[] = [];
  const dirs: string[] = [];
  const pools: pg.Pool[] = [];
  const fresh = () => {
    const s = schemaName('mig_test');
    schemas.push(s);
    return s;
  };
  const pool = () => {
    const p = new pg.Pool({ connectionString: PG_URL, max: 2 });
    pools.push(p);
    return p;
  };
  const folder = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'mil-mig-'));
    dirs.push(dir);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    return dir;
  };
  const store = (schema: string, migrations: 'check' | 'apply' | 'off') =>
    new PgStore(
      { connectionString: PG_URL!, schema, migrations, max: 2 },
      new ManualClock('2026-11-09T00:00:00.000Z'),
      new SequentialIdGen(),
    );
  const tables = async (schema: string) =>
    (await sql<{ t: string }>('SELECT tablename AS t FROM pg_tables WHERE schemaname = $1 ORDER BY 1', [schema])).map((r) => r.t);
  after(async () => {
    await Promise.all(pools.map((p) => p.end()));
    await dropSchemas(...schemas);
    dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
  });

  it('creates every collection table and index on a fresh schema, once; a re-run applies nothing', async () => {
    const s = fresh();
    const p = pool();
    const first = await migrate(p, s);
    assert.deepEqual(
      first.applied,
      loadMigrations().map((m) => m.file),
    );
    const names = await tables(s);
    for (const spec of Object.values(C)) assert.ok(names.includes(spec.name), spec.name);
    assert.ok(names.includes('schema_migrations'));
    const indexes = Number((await sql<{ n: string }>('SELECT count(*) AS n FROM pg_indexes WHERE schemaname = $1', [s]))[0]!.n);
    const second = await migrate(p, s);
    assert.deepEqual(second, { schema: s, applied: [], alreadyApplied: loadMigrations().length });
    assert.equal(Number((await sql<{ n: string }>('SELECT count(*) AS n FROM pg_indexes WHERE schemaname = $1', [s]))[0]!.n), indexes);
    const status = await migrationStatus(p, s);
    assert.deepEqual([status.tracked, status.pending, status.problems], [true, [], []]);
  });

  it('a failing migration is rolled back completely; the earlier ones stay; fixing the file lets it apply', async () => {
    const s = fresh();
    const p = pool();
    const one = '0001_one.sql';
    const good = 'CREATE TABLE IF NOT EXISTS "alpha" (id text PRIMARY KEY);\n';
    const bad = 'CREATE TABLE "beta" (id text PRIMARY KEY);\nINSERT INTO "beta" VALUES (\'x\');\nSELECT * FROM "no_such_table";\n';
    let dir = folder({ [one]: good, '0002_two.sql': bad });
    await assert.rejects(
      migrate(p, s, loadMigrations(dir)),
      (err: Error) => err instanceof MigrationError && /0002_two\.sql failed and was rolled back/.test(err.message),
    );
    assert.deepEqual(await tables(s), ['alpha', 'schema_migrations'], 'nothing from 0002 is left behind');
    assert.deepEqual(
      (await sql<{ version: number }>(`SELECT version FROM "${s}".schema_migrations`)).map((r) => r.version),
      [1],
    );
    dir = folder({ [one]: good, '0002_two.sql': 'CREATE TABLE "beta" (id text PRIMARY KEY);\n' });
    assert.deepEqual((await migrate(p, s, loadMigrations(dir))).applied, ['0002_two.sql']);
    assert.deepEqual(await tables(s), ['alpha', 'beta', 'schema_migrations']);
  });

  it('refuses to run when an applied migration changed or the database knows a migration the code does not', async () => {
    const s = fresh();
    const p = pool();
    await migrate(
      p,
      s,
      loadMigrations(folder({ '0001_one.sql': 'CREATE TABLE "alpha" (id text);\n', '0002_two.sql': 'CREATE TABLE "beta" (id text);\n' })),
    );
    const edited = loadMigrations(
      folder({ '0001_one.sql': 'CREATE TABLE "alpha" (id text, extra text);\n', '0002_two.sql': 'CREATE TABLE "beta" (id text);\n' }),
    );
    await assert.rejects(migrate(p, s, edited), /0001_one\.sql changed after it was applied/);
    const older = loadMigrations(folder({ '0001_one.sql': 'CREATE TABLE "alpha" (id text);\n' }));
    await assert.rejects(migrate(p, s, older), /migration 2 \(two\) is applied .* unknown to this code/);
    assert.equal((await migrationStatus(p, s, older)).problems.length, 1);
  });

  it('concurrent migrators apply each migration exactly once', async () => {
    const s = fresh();
    const results = await Promise.all([pool(), pool(), pool()].map((p) => migrate(p, s)));
    assert.equal(
      results.reduce((n, r) => n + r.applied.length, 0),
      loadMigrations().length,
    );
    assert.equal(Number((await sql<{ n: string }>(`SELECT count(*) AS n FROM "${s}".schema_migrations`))[0]!.n), loadMigrations().length);
  });

  it('DATABASE_MIGRATIONS=check: refuses an unmigrated schema, works once migrated, and never runs DDL', async () => {
    const s = fresh();
    const unmigrated = store(s, 'check');
    try {
      await assert.rejects(unmigrated.repo(C.barangays).get('x'), /never been migrated.*npm run db:migrate/);
      assert.equal(await unmigrated.ready(), false);
      assert.deepEqual(await tables(s), [], 'check mode created nothing');
      await migrate(unmigrated.pool, s);
      // The failed check is retried on the next use.
      assert.equal(await unmigrated.ready(), true);
      const row = await unmigrated.repo(C.systemSettings).insert({ key: 'k', value: 'v' } as never);
      assert.equal((await unmigrated.repo(C.systemSettings).get(row.id))?.id, row.id);
      // A collection no migration created is a deployment error, not an on-demand CREATE TABLE.
      const Stray = defineCollection<Row & { x: number }>('stray_collection');
      await assert.rejects(unmigrated.repo(Stray).insert({ x: 1 }), /stray_collection does not exist: add a migration/);
      assert.ok(!(await tables(s)).includes('stray_collection'));
      // clear() empties the tables but keeps the schema and its migration history.
      await unmigrated.clear();
      assert.equal(await unmigrated.repo(C.systemSettings).count(), 0);
      assert.equal((await migrationStatus(unmigrated.pool, s)).pending.length, 0);
    } finally {
      await unmigrated.close();
    }
  });

  it('DATABASE_MIGRATIONS=apply migrates a fresh schema on first use', async () => {
    const s = fresh();
    const st = store(s, 'apply');
    try {
      assert.equal(await st.repo(C.users).count(), 0);
      assert.deepEqual((await migrationStatus(st.pool, s)).pending, []);
    } finally {
      await st.close();
    }
  });

  it('adopts a schema whose tables were created on demand before migrations, keeping its rows', async () => {
    const s = fresh();
    const lazy = store(s, 'off');
    const row = await lazy.repo(C.systemSettings).insert({ key: 'kept', value: 'yes' } as never);
    await lazy.close();
    const p = pool();
    assert.equal((await migrate(p, s)).applied.length, loadMigrations().length);
    const checked = store(s, 'check');
    try {
      assert.equal((await checked.repo(C.systemSettings).get(row.id))?.version, 1);
    } finally {
      await checked.close();
    }
  });
  it('npm run db:migrate prints a refusal as one clean line and exits 1, without a stack trace (QA D9)', async () => {
    const schema = fresh();
    // A schema "newer than the code": an applied migration this code does not know.
    await sql(`CREATE SCHEMA "${schema}"`);
    await sql(
      `CREATE TABLE "${schema}".schema_migrations (version integer PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    await sql(`INSERT INTO "${schema}".schema_migrations (version, name, checksum) VALUES (9999, 'from_the_future', 'x')`);
    const res = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/db-migrate.ts'], {
      env: { ...process.env, ENV_FILE: '/nonexistent', DATABASE_URL: PG_URL, DATABASE_SCHEMA: schema },
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stderr, /^db:migrate: migration 9999 \(from_the_future\) is applied in .* but unknown to this code/);
    assert.doesNotMatch(res.stderr, /\n\s+at /, 'no stack trace');
    assert.equal(res.stderr.trim().split('\n').length, 1);
  });
});
