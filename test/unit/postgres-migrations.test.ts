/**
 * Postgres migrations without a database: the files are well formed, and they create exactly what
 * src/data/collections.ts declares. When this fails after a collections.ts change, run
 * `npm run db:migration:new -- <slug>` and commit the new file (never edit an applied migration).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { collectionDdl, MIGRATIONS_TABLE } from '../../src/adapters/data/postgres/ddl.ts';
import {
  declaredObjects,
  loadMigrations,
  planCollections,
  renderMigration,
  type Migration,
} from '../../src/adapters/data/postgres/migrations.ts';
import { C } from '../../src/data/collections.ts';

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
function folder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'mil-migrations-'));
  dirs.push(dir);
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return dir;
}
const mig = (version: number, sql: string): Migration => ({
  version,
  name: `m${version}`,
  file: `${version}.sql`,
  sql,
  checksum: String(version),
});

describe('postgres migrations: files and collections.ts', () => {
  it('the migration files match collections.ts (run npm run db:migration:new when this fails)', () => {
    const plan = planCollections(Object.values(C), loadMigrations());
    assert.deepEqual(plan.statements, [], 'collections.ts declares tables/indexes no migration creates');
    assert.deepEqual(plan.orphanTables, []);
  });

  it('every collection has a table and no collection takes the tracking table name', () => {
    const { tables } = declaredObjects(loadMigrations());
    for (const spec of Object.values(C)) assert.ok(tables.has(spec.name), spec.name);
    assert.ok(!Object.values(C).some((s) => s.name === MIGRATIONS_TABLE));
  });

  it('migration files are numbered from 0001 without gaps and never control their own transaction', () => {
    assert.throws(() => loadMigrations(folder({ '0001_a.sql': 'SELECT 1;', '0003_c.sql': 'SELECT 1;' })), /expected migration number 0002/);
    assert.throws(() => loadMigrations(folder({ '0001_a.sql': 'SELECT 1;', '0001_b.sql': 'SELECT 1;' })), /expected migration number 0002/);
    assert.throws(() => loadMigrations(folder({ '1_a.sql': 'SELECT 1;' })), /NNNN_slug\.sql/);
    assert.throws(() => loadMigrations(folder({ '0001_a.sql': 'BEGIN;\nSELECT 1;\nCOMMIT;' })), /must not control its own transaction/);
    // A PL/pgSQL block opens with BEGIN inside its dollar-quoted body: that is not transaction control (QA D8).
    const plpgsql =
      "DO $$\nBEGIN\n  UPDATE t SET x = 1;\nEND\n$$;\nCREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $fn$\nBEGIN\n  RETURN;\nEND;\n$fn$;\n-- BEGIN in a comment\nSELECT 'BEGIN; COMMIT;';\n";
    assert.equal(loadMigrations(folder({ '0001_a.sql': plpgsql })).length, 1);
    for (const sql of [
      'SELECT 1;\nCOMMIT;',
      'SELECT 1; ROLLBACK;',
      'START TRANSACTION;\nSELECT 1;',
      'DO $$ BEGIN END $$;\nBEGIN;\nSELECT 1;',
      'SELECT 1;\nend;',
    ]) {
      assert.throws(() => loadMigrations(folder({ '0001_a.sql': sql })), /must not control its own transaction/, sql);
    }
    // Read as PostgreSQL reads it (QA3 M4): a `$$` or quote inside a -- comment starts nothing, block comments nest,
    // E'' strings escape with a backslash, quoted identifiers and $1 parameters are not literals.
    for (const sql of [
      '-- costs $$ here\nCOMMIT;\nSELECT 1; -- $$\n',
      "-- it's\nCOMMIT;\nSELECT 'x';\n",
      '/* a /* b */ c */ BEGIN;\n',
      'SELECT 1; /* x */ ROLLBACK;\n',
      "SELECT E'it\\'s';\nCOMMIT;\n",
      'SELECT "a""b";\nBEGIN;\n',
      'PREPARE p AS SELECT $1;\nCOMMIT;\n',
    ]) {
      assert.throws(() => loadMigrations(folder({ '0001_a.sql': sql })), /must not control its own transaction/, sql);
    }
    for (const sql of [
      "SELECT E'it\\'s; COMMIT; ok';\n",
      "SELECT e'\\\\'; SELECT 'a''; COMMIT; b';\n",
      '/* a /* b; COMMIT; */ still a comment; COMMIT; */ SELECT 1;\n',
      'SELECT "x; COMMIT;";\n',
      'CREATE FUNCTION g() RETURNS int LANGUAGE sql AS $body$ SELECT 1; $body$;\n',
      "SELECT U&'d\\0061t; COMMIT;';\n",
    ]) {
      assert.equal(loadMigrations(folder({ '0001_a.sql': sql })).length, 1, sql);
    }
    const ok = loadMigrations(folder({ '0001_a.sql': 'SELECT 1;\r\n', '0002_b.sql': 'SELECT 2;\n', 'notes.txt': 'ignored' }));
    assert.deepEqual(
      ok.map((m) => [m.version, m.name]),
      [
        [1, 'a'],
        [2, 'b'],
      ],
    );
    // Line endings do not change the checksum (a Windows checkout must not look like an edited migration).
    assert.equal(ok[0]!.checksum, loadMigrations(folder({ '0001_a.sql': 'SELECT 1;\n' }))[0]!.checksum);
  });

  it('plans new tables, new indexes, changed indexes (drop + create) and dropped indexes; never drops a table', () => {
    const v1 = { name: 'widgets', unique: [['sku']], indexes: [['owner']] };
    const base = [mig(1, renderMigration('base', { statements: collectionDdl(v1).map((s) => s.sql), orphanTables: [] }))];
    assert.deepEqual(planCollections([v1], base).statements, []);
    // New collection: its table and indexes.
    const gadgets = { name: 'gadgets', indexes: [['kind']] };
    assert.deepEqual(
      planCollections([v1, gadgets], base).statements,
      collectionDdl(gadgets).map((s) => s.sql),
    );
    // Changed unique key keeps its name (u0), so it is dropped and recreated; a new index is added; a removed one dropped.
    const v2 = { name: 'widgets', unique: [['sku', 'owner']], sorted: ['name'] };
    const plan = planCollections([v2], base);
    assert.deepEqual(plan.statements, [
      'DROP INDEX IF EXISTS "widgets__u0";',
      "CREATE UNIQUE INDEX IF NOT EXISTS \"widgets__u0\" ON \"widgets\" ((NULLIF(data->'sku', 'null'::jsonb)), (NULLIF(data->'owner', 'null'::jsonb)));",
      'CREATE INDEX IF NOT EXISTS "widgets__s0" ON "widgets" (((data->>\'name\') COLLATE "C"));',
      'DROP INDEX IF EXISTS "widgets__i0";',
    ]);
    // Replaying the generated migration closes the gap.
    assert.deepEqual(planCollections([v2], [...base, mig(2, renderMigration('v2', plan))]).statements, []);
    // A collection removed from code: its table is reported, not dropped.
    assert.deepEqual(
      planCollections(
        [gadgets],
        [
          mig(
            1,
            renderMigration('both', { statements: [...collectionDdl(v1), ...collectionDdl(gadgets)].map((s) => s.sql), orphanTables: [] }),
          ),
        ],
      ),
      { statements: [], orphanTables: ['widgets'] },
    );
  });

  it('refuses a collection named like the tracking table, and two different specs with one name', () => {
    assert.throws(() => planCollections([{ name: MIGRATIONS_TABLE }], []), /reserved/);
    assert.throws(() => planCollections([{ name: 'a' }, { name: 'a', unique: [['x']] }], []), /defined twice/);
  });
});
