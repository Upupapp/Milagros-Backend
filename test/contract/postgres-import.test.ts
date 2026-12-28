/**
 * JSON file store -> Postgres import, against throwaway schemas (MILAGROS_PG_TEST_URL) and synthetic temp data dirs
 * (the demo seed). Never run the import against a schema or data dir that holds real data.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { importFileStore, type ImportReport } from '../../src/adapters/data/postgres/import-file-store.ts';
import { migrate } from '../../src/adapters/data/postgres/migrations.ts';
import { PgStore } from '../../src/adapters/data/postgres/pg-store.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import type { CollectionSpec, Row } from '../../src/ports/repository.ts';
import { bearer, buildDemoApp, buildTestApp, PERLITA, signIn } from '../helpers.ts';
import { dropSchemas, PG_SKIP, PG_URL, schemaName } from '../pg-schemas.ts';

const specs = Object.values(C);
const SECRET = 'import-test-secret-import-test-secret-0123';

describe('import a JSON file store into Postgres', { skip: PG_SKIP }, () => {
  const schemas: string[] = [];
  const dirs: string[] = [];
  let pool: pg.Pool;
  let source: string;
  /** The seeded data dir's files: collection -> rows. */
  let files: Map<string, Row[]>;

  const tempDir = () => {
    const d = mkdtempSync(join(tmpdir(), 'mil-import-'));
    dirs.push(d);
    return d;
  };
  const migrated = async () => {
    const s = schemaName('import_test');
    schemas.push(s);
    await migrate(pool, s);
    return s;
  };
  /** A key the file store generated into its data dir (the import tells the operator to carry these into env). */
  const key = (name: string) => readFileSync(join(source, name), 'utf8').trim();
  const run = (schema: string, dir: string, extra: { dryRun?: boolean; onExisting?: 'refuse' | 'skip' } = {}) =>
    importFileStore(pool, { dir, schema, specs, dryRun: extra.dryRun ?? false, onExisting: extra.onExisting });
  const totals = (r: ImportReport) =>
    r.collections.reduce(
      (t, c) => ({ rows: t.rows + c.rows, imported: t.imported + c.imported, skipped: t.skipped + c.skipped, failed: t.failed + c.failed }),
      { rows: 0, imported: 0, skipped: 0, failed: 0 },
    );
  const rowCount = async (schema: string) => {
    const tables = (
      await pool.query<{ t: string }>('SELECT tablename AS t FROM pg_tables WHERE schemaname = $1 AND tablename <> $2', [
        schema,
        'schema_migrations',
      ])
    ).rows;
    if (!tables.length) return 0;
    const counts = tables.map(({ t }) => `(SELECT count(*) FROM "${schema}"."${t}")`).join(' + ');
    return Number((await pool.query<{ n: string }>(`SELECT ${counts} AS n`)).rows[0]!.n);
  };
  /** A copy of the seeded data dir with `edit` applied to one collection's file. */
  const variant = (edit: (files: Map<string, Row[]>) => void, extraFiles: Record<string, string> = {}) => {
    const dir = tempDir();
    const copy = new Map([...files].map(([k, v]) => [k, structuredClone(v)]));
    edit(copy);
    for (const [collection, rows] of copy) writeFileSync(join(dir, `${collection}.json`), JSON.stringify({ format: 1, collection, rows }));
    for (const [name, text] of Object.entries(extraFiles)) writeFileSync(join(dir, name), text);
    return dir;
  };

  before(async () => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 2 });
    // A synthetic file store: the demo seed (synthetic residents and staff) with the demo requests.
    source = tempDir();
    const app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: source, SEED_DEMO_REQUESTS: 'true', AUTH_MOCK_SECRET: SECRET });
    await app.close();
    files = new Map(
      readdirSync(source)
        .filter((n) => n.endsWith('.json'))
        .map((n) => {
          const body = JSON.parse(readFileSync(join(source, n), 'utf8')) as { collection: string; rows: Row[] };
          return [body.collection, body.rows];
        }),
    );
  });
  after(async () => {
    await pool.end();
    await dropSchemas(...schemas);
    dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
  });

  it('a dry run validates and rehearses every insert, then writes nothing', async () => {
    const schema = await migrated();
    const report = await run(schema, source, { dryRun: true });
    assert.deepEqual(report.problems, []);
    assert.equal(report.committed, false);
    const t = totals(report);
    assert.ok(t.rows > 100, `seeded ${t.rows} rows`);
    assert.deepEqual(t, { rows: t.rows, imported: t.rows, skipped: 0, failed: 0 });
    assert.equal(await rowCount(schema), 0);
  });

  it('imports every row unchanged (ids, versions, timestamps, fields), and the API serves it', async () => {
    const schema = await migrated();
    const report = await run(schema, source);
    assert.deepEqual(report.problems, []);
    assert.equal(report.committed, true);
    assert.equal(
      totals(report).imported,
      [...files.values()].reduce((n, r) => n + r.length, 0),
    );
    assert.ok(
      report.warnings.some((w) => w.startsWith('.wallet-key exists: set WALLET_ENC_KEY')),
      'the generated wallet key must move with the data',
    );
    const store = new PgStore(
      { connectionString: PG_URL!, schema, migrations: 'check', max: 2 },
      new ManualClock('2026-11-09T00:00:00.000Z'),
      new SequentialIdGen(),
    );
    try {
      for (const spec of specs) {
        const expected = files.get(spec.name) ?? [];
        const actual = await store.repo(spec as unknown as CollectionSpec<Row>).all();
        const order = (rows: Row[]) => [...rows].sort((a, b) => (a.created_at + a.id < b.created_at + b.id ? -1 : 1));
        assert.deepStrictEqual(order(actual), order(expected), spec.name);
      }
    } finally {
      await store.close();
    }
    const app = await buildTestApp({
      DATA_ADAPTER: 'postgres',
      DATABASE_URL: PG_URL,
      DATABASE_SCHEMA: schema,
      DATABASE_MIGRATIONS: 'check',
      AUTH_MOCK_SECRET: SECRET,
      WALLET_ENC_KEY: key('.wallet-key'),
      PAYMENTS_WEBHOOK_SECRET: key('.payments-secret'),
      ID_SIGNING_KEY: Buffer.from(key('.id-signing-key.pem')).toString('base64'),
    });
    try {
      const me = await app.inject({ method: 'GET', url: '/api/v1/citizen/profile', headers: bearer(await signIn(app, PERLITA)) });
      assert.equal(me.statusCode, 200, me.body);
    } finally {
      await app.close();
    }
  });

  it('refuses a non-empty schema; --skip-existing skips existing ids and a re-run changes nothing', async () => {
    const schema = await migrated();
    const half = variant((f) => {
      for (const [k, rows] of f)
        f.set(
          k,
          rows.filter((_, i) => i % 2 === 0),
        );
    });
    const first = await run(schema, half);
    assert.equal(first.committed, true);
    const before = await rowCount(schema);
    const refused = await run(schema, source);
    assert.equal(refused.committed, false);
    assert.match(refused.problems.join(), /already has rows/);
    assert.equal(await rowCount(schema), before);
    const rest = await run(schema, source, { onExisting: 'skip' });
    assert.deepEqual(rest.problems, []);
    assert.deepEqual(totals(rest), { rows: totals(rest).rows, imported: totals(rest).rows - before, skipped: before, failed: 0 });
    const again = await run(schema, source, { onExisting: 'skip' });
    assert.equal(totals(again).imported, 0);
    assert.equal(totals(again).skipped, totals(again).rows);
    assert.equal(await rowCount(schema), totals(again).rows);
  });

  it('invalid rows or files stop the whole import and are reported per collection', async () => {
    const schema = await migrated();
    const dir = variant(
      (f) => {
        const users = f.get('users')!;
        users[0] = { ...users[0]!, version: 0 };
        users.push({ ...users[1]! });
        const settings = f.get('system_settings')!;
        settings[0] = { ...settings[0]!, created_at: 'yesterday' };
        (settings[1] as unknown as Record<string, unknown>)['note'] = `bad${String.fromCharCode(0)}text`;
      },
      {
        'not_a_collection.json': JSON.stringify({
          format: 1,
          collection: 'not_a_collection',
          rows: [{ id: 'x', version: 1, created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' }],
        }),
        'broken.json': '{',
      },
    );
    const report = await run(schema, dir);
    assert.equal(report.committed, false);
    assert.match(report.problems.join(), /invalid data/);
    const by = (name: string) => report.collections.find((c) => c.collection === name)!;
    assert.equal(by('users').failed, 2);
    assert.match(by('users').errors.join('\n'), /version must be a positive integer[\s\S]*appears twice/);
    assert.equal(by('system_settings').failed, 2);
    assert.match(by('system_settings').errors.join('\n'), /created_at must be an ISO timestamp[\s\S]*NUL character/);
    assert.equal(by('not_a_collection').failed, 1);
    assert.match(by('broken').errors.join(), /not valid JSON/);
    assert.equal(await rowCount(schema), 0, 'nothing was written');
  });

  it('a row that clashes with an existing unique key rolls the whole import back', async () => {
    const schema = await migrated();
    const settings = files.get('system_settings')!;
    const one = variant((f) => {
      for (const k of [...f.keys()]) if (k !== 'system_settings') f.delete(k);
      f.set('system_settings', [settings[0]!]);
    });
    assert.equal((await run(schema, one)).committed, true);
    // The same setting key under a new id: skip-existing does not skip it (different id), the unique key refuses it.
    const clash = variant((f) => {
      f.get('system_settings')![0] = { ...settings[0]!, id: 'another-id' };
    });
    const report = await run(schema, clash, { onExisting: 'skip' });
    assert.equal(report.committed, false);
    const s = report.collections.find((c) => c.collection === 'system_settings')!;
    assert.equal(s.failed, 1);
    assert.match(s.errors.join(), /id another-id: duplicate unique key/);
    assert.equal(await rowCount(schema), 1, 'only the first import is there');
  });

  it('refuses a data dir in use or mid-commit, and an unmigrated schema', async () => {
    const schema = await migrated();
    const locked = variant(() => undefined, { '.lock': JSON.stringify({ pid: process.pid }) });
    assert.match((await run(schema, locked)).problems.join(), /stop the server using this data dir/);
    const pending = variant(() => undefined, { '.transaction.pending': '{}' });
    assert.match((await run(schema, pending)).problems.join(), /interrupted commit/);
    const unclosed = variant(() => undefined, { 'audit_log.added.ndjson': '[]\n' });
    assert.match((await run(schema, unclosed)).problems.join(), /not in audit_log\.json yet\. Start and stop it once/);
    const bare = schemaName('import_test');
    schemas.push(bare);
    assert.match((await run(bare, source)).problems.join(), /not fully migrated/);
    assert.equal(await rowCount(schema), 0);
  });
});
