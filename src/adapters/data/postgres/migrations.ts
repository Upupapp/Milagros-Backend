import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { checkout } from './checkout.ts';
import { collectionDdl, IDENT, MIGRATIONS_TABLE, schemaLockKey, type DdlStatement, type SpecShape } from './ddl.ts';

/**
 * Numbered SQL migrations for the Postgres data adapter.
 *
 * - Files: `migrations/NNNN_slug.sql` next to this module, numbered from 0001 with no gaps. Each runs in its own
 *   transaction with `search_path` set to the target schema, so it names tables unqualified and must not contain
 *   BEGIN/COMMIT. A failing migration rolls back completely; the ones before it stay applied.
 * - Tracking: `<schema>.schema_migrations (version, name, checksum, applied_at)`. A migration is applied at most once;
 *   an applied migration whose file changed (checksum), or a recorded version this code does not know, stops the
 *   run (and the app's startup check) instead of guessing.
 * - Several migrators (or API instances with DATABASE_MIGRATIONS=apply) take a schema-scoped advisory lock, so they
 *   run one at a time and the later ones find nothing pending.
 * - Collection tables and indexes come from `src/data/collections.ts` through `collectionDdl` (the same statements the
 *   store would create on demand). `planCollections` diffs the collections against what the migration files declare;
 *   `npm run db:migration:new` writes that diff as the next file, and a unit test fails while the diff is non-empty.
 */

export const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));
const FILE = /^(\d{4})_([a-z0-9_]+)\.sql$/;
/** First key of the two-key advisory lock that serialises migrators of one schema (the second is the schema hash). */
const MIGRATE_LOCK = 7_313_002;

export interface Migration {
  version: number;
  name: string;
  file: string;
  sql: string;
  checksum: string;
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

/** The migration files in order. Throws on a bad name, a duplicate or a gap in the numbering. */
export function loadMigrations(dir = MIGRATIONS_DIR): Migration[] {
  const out: Migration[] = [];
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.sql')) continue;
    const m = FILE.exec(file);
    if (!m) throw new MigrationError(`${file}: migration files are named NNNN_slug.sql (lower-case slug)`);
    const sql = readFileSync(`${dir}/${file}`, 'utf8').replace(/\r\n/g, '\n');
    if (controlsTransaction(sql)) throw new MigrationError(`${file}: a migration must not control its own transaction`);
    out.push({ version: Number(m[1]), name: m[2]!, file, sql, checksum: createHash('sha256').update(sql).digest('hex') });
  }
  out.forEach((mig, i) => {
    if (mig.version !== i + 1)
      throw new MigrationError(`${mig.file}: expected migration number ${String(i + 1).padStart(4, '0')} (no gaps or duplicates)`);
  });
  return out;
}

/**
 * Whether a statement of the migration begins, commits or rolls back a transaction. Dollar-quoted bodies (a
 * `DO $$ BEGIN ... END $$` block or a function body, where BEGIN opens a PL/pgSQL block), quoted strings and
 * identifiers, and comments are left out first (`withoutLiterals`), so they never count.
 */
function controlsTransaction(sql: string): boolean {
  return /(^|;)\s*(BEGIN|COMMIT|END|ROLLBACK|ABORT|START\s+TRANSACTION)\b/i.test(withoutLiterals(sql));
}

/**
 * The SQL with every comment, string, quoted identifier and dollar-quoted body replaced by a space, read left to right
 * the way PostgreSQL's lexer reads it (QA3 M4): `--` comments run to the end of the line (a `$$` or quote inside one
 * starts nothing), block comments nest (each opening inside one needs its own close), `'...'` doubles a quote to
 * escape it, `E'...'` also escapes with a backslash (`E'it\'s'`), `"..."` doubles a quote, and `$tag$...$tag$` (not
 * after an identifier character, so `$1` and `a$b` are not tags) ends at the same tag. An unterminated one runs to the
 * end of the file.
 * Not handled: `standard_conforming_strings = off` (backslashes in plain strings), which migrations never set.
 */
function withoutLiterals(sql: string): string {
  const identifierChar = (ch: string | undefined) => !!ch && /[A-Za-z0-9_$\u0080-\uffff]/.test(ch);
  let out = '';
  let i = 0;
  const skipTo = (end: number) => {
    i = end;
    out += ' ';
  };
  while (i < sql.length) {
    const ch = sql[i]!;
    if (sql.startsWith('--', i)) {
      const end = sql.indexOf('\n', i);
      skipTo(end === -1 ? sql.length : end);
    } else if (sql.startsWith('/*', i)) {
      let depth = 0;
      let j = i;
      while (j < sql.length) {
        if (sql.startsWith('/*', j)) {
          depth++;
          j += 2;
        } else if (sql.startsWith('*/', j)) {
          depth--;
          j += 2;
          if (depth === 0) break;
        } else j++;
      }
      skipTo(j);
    } else if (ch === "'" || ch === '"') {
      const backslash = ch === "'" && /[eE]/.test(sql[i - 1] ?? '') && !identifierChar(sql[i - 2]);
      let j = i + 1;
      while (j < sql.length) {
        if (backslash && sql[j] === '\\') j += 2;
        else if (sql[j] === ch && sql[j + 1] === ch) j += 2;
        else if (sql[j] === ch) {
          j++;
          break;
        } else j++;
      }
      skipTo(Math.min(j, sql.length));
    } else if (ch === '$' && !identifierChar(sql[i - 1])) {
      const tag = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(sql.slice(i, i + 64));
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        skipTo(end === -1 ? sql.length : end + tag[0].length);
      } else {
        out += ch;
        i++;
      }
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

export interface AppliedMigration {
  version: number;
  name: string;
  checksum: string;
  applied_at: string;
}

export interface MigrationStatus {
  schema: string;
  /** Whether the tracking table exists (false: never migrated). */
  tracked: boolean;
  applied: AppliedMigration[];
  pending: Migration[];
  /** Applied migrations that no longer match their file, or that this code does not know. Non-empty: do not run. */
  problems: string[];
}

type Db = Pick<pg.PoolClient, 'query'>;

function q(schema: string): string {
  if (!IDENT.test(schema)) throw new MigrationError(`invalid schema name ${schema}`);
  return `"${schema}"`;
}

/** Applied vs. known migrations for a schema. Read-only. */
export async function migrationStatus(db: Db, schema: string, migrations = loadMigrations()): Promise<MigrationStatus> {
  q(schema);
  const found = await db.query<{ t: string | null }>('SELECT to_regclass($1) AS t', [`"${schema}".${MIGRATIONS_TABLE}`]);
  const tracked = found.rows[0]?.t != null;
  const applied = tracked
    ? (
        await db.query<AppliedMigration>(
          `SELECT version, name, checksum, applied_at::text AS applied_at FROM ${q(schema)}.${MIGRATIONS_TABLE} ORDER BY version`,
        )
      ).rows
    : [];
  const problems: string[] = [];
  const done = new Map(applied.map((a) => [a.version, a]));
  for (const a of applied) {
    const mig = migrations.find((m) => m.version === a.version);
    if (!mig)
      problems.push(
        `migration ${a.version} (${a.name}) is applied in ${schema} but unknown to this code (the database is newer than the code)`,
      );
    else if (mig.checksum !== a.checksum || mig.name !== a.name)
      problems.push(
        `migration ${mig.file} changed after it was applied to ${schema} (checksum mismatch); add a new migration instead of editing an applied one`,
      );
  }
  const pending = migrations.filter((m) => !done.has(m.version));
  const lastApplied = applied.at(-1)?.version ?? 0;
  if (pending.some((p) => p.version < lastApplied))
    problems.push(
      `migrations ${pending
        .filter((p) => p.version < lastApplied)
        .map((p) => p.file)
        .join(', ')} are older than the last applied one (${lastApplied}) but were never applied`,
    );
  return { schema, tracked, applied, pending, problems };
}

export interface MigrateResult {
  schema: string;
  applied: string[];
  alreadyApplied: number;
}

/**
 * Applies the pending migrations to `schema`, oldest first, each in its own transaction (statements + tracking row
 * commit together). Refuses to start when `migrationStatus` reports a problem. Safe to run again: applied migrations
 * are skipped. Concurrent callers wait for each other (advisory lock).
 */
export async function migrate(
  pool: pg.Pool,
  schema: string,
  migrations = loadMigrations(),
  log: (line: string) => void = () => undefined,
): Promise<MigrateResult> {
  const s = q(schema);
  const { client, release } = await checkout(pool);
  let broken: Error | undefined;
  try {
    // Wait as long as another migrator needs (the API pool sets lock_timeout for request traffic); reset below.
    await client.query('SET lock_timeout = 0');
    await client.query('SELECT pg_advisory_lock($1, $2)', [MIGRATE_LOCK, schemaLockKey(schema)]);
    try {
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${s}`);
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${s}.${MIGRATIONS_TABLE} (version integer PRIMARY KEY, name text NOT NULL, ` +
          'checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())',
      );
      const status = await migrationStatus(client, schema, migrations);
      if (status.problems.length) throw new MigrationError(status.problems.join('; '));
      const applied: string[] = [];
      for (const mig of status.pending) {
        try {
          await client.query('BEGIN');
          await client.query(`SET LOCAL search_path TO ${s}`);
          await client.query(mig.sql);
          await client.query(`INSERT INTO ${s}.${MIGRATIONS_TABLE} (version, name, checksum) VALUES ($1, $2, $3)`, [
            mig.version,
            mig.name,
            mig.checksum,
          ]);
          await client.query('COMMIT');
        } catch (err) {
          try {
            await client.query('ROLLBACK');
          } catch (rollbackErr) {
            broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
          }
          throw new MigrationError(
            `migration ${mig.file} failed and was rolled back (nothing from it was applied): ${(err as Error).message}`,
          );
        }
        applied.push(mig.file);
        log(`applied ${mig.file}`);
      }
      return { schema, applied, alreadyApplied: status.applied.length };
    } finally {
      if (!broken) {
        await client.query('SELECT pg_advisory_unlock($1, $2)', [MIGRATE_LOCK, schemaLockKey(schema)]);
        await client.query('RESET lock_timeout');
      }
    }
  } finally {
    release(broken);
  }
}

// ---------------------------------------------------------------- collections vs. migration files

/** One line per statement, as `collectionDdl` writes them (unqualified). */
const CREATE_TABLE = /^CREATE TABLE IF NOT EXISTS "([a-z0-9_]+)" \(.*\);$/;
const CREATE_INDEX = /^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "([a-z0-9_]+)" ON "([a-z0-9_]+)" \(.*\);$/;
const DROP_INDEX = /^DROP INDEX IF EXISTS "([a-z0-9_]+)";$/;

/**
 * The tables and indexes the migration files create, replaying CREATE TABLE / CREATE INDEX / DROP INDEX lines in
 * order (a later definition of an index replaces an earlier one). Other statements (data fixes) are ignored here.
 */
export function declaredObjects(migrations: Migration[]): {
  tables: Map<string, string>;
  indexes: Map<string, { table: string; sql: string }>;
} {
  const tables = new Map<string, string>();
  const indexes = new Map<string, { table: string; sql: string }>();
  for (const mig of migrations) {
    for (const raw of mig.sql.split('\n')) {
      const line = raw.trim();
      let m = CREATE_TABLE.exec(line);
      if (m) {
        tables.set(m[1]!, line);
        continue;
      }
      m = CREATE_INDEX.exec(line);
      if (m) {
        indexes.set(m[1]!, { table: m[2]!, sql: line });
        continue;
      }
      m = DROP_INDEX.exec(line);
      if (m) indexes.delete(m[1]!);
    }
  }
  return { tables, indexes };
}

export interface CollectionPlan {
  /** Statements that bring the migrations up to the collections (new tables, new or changed indexes, dropped indexes). */
  statements: string[];
  /** Tables the migrations create that no collection uses any more. Never dropped automatically (they hold data). */
  orphanTables: string[];
}

/** What a new migration must contain so that the migration files match `specs`. Empty statements: nothing to do. */
export function planCollections(specs: ReadonlyArray<SpecShape>, migrations: Migration[]): CollectionPlan {
  const declared = declaredObjects(migrations);
  const statements: string[] = [];
  const wantedIndexes = new Set<string>();
  const wantedTables = new Set<string>();
  const byName = new Map<string, SpecShape>();
  for (const spec of specs) {
    if (spec.name === MIGRATIONS_TABLE)
      throw new MigrationError(`collection name ${MIGRATIONS_TABLE} is reserved for the migrations table`);
    const prior = byName.get(spec.name);
    if (prior && prior !== spec) throw new MigrationError(`collection ${spec.name} is defined twice with different specs`);
    byName.set(spec.name, spec);
  }
  for (const spec of byName.values()) {
    const ddl: DdlStatement[] = collectionDdl(spec);
    for (const st of ddl) {
      if (st.kind === 'table') {
        wantedTables.add(st.name);
        if (!declared.tables.has(st.name)) statements.push(st.sql);
        continue;
      }
      wantedIndexes.add(st.name);
      const have = declared.indexes.get(st.name);
      if (!have) statements.push(st.sql);
      else if (have.sql !== st.sql) statements.push(`DROP INDEX IF EXISTS "${st.name}";`, st.sql);
    }
  }
  for (const [name, def] of declared.indexes) {
    if (!wantedIndexes.has(name) && wantedTables.has(def.table)) statements.push(`DROP INDEX IF EXISTS "${name}";`);
  }
  const orphanTables = [...declared.tables.keys()].filter((t) => !wantedTables.has(t));
  return { statements, orphanTables };
}

/** The body of a new migration file for `plan`. */
export function renderMigration(title: string, plan: CollectionPlan): string {
  return [
    `-- ${title}`,
    '-- Generated by `npm run db:migration:new` from src/data/collections.ts. Runs with search_path = the target schema.',
    ...plan.statements,
    '',
  ].join('\n');
}
