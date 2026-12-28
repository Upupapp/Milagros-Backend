import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type pg from 'pg';
import { ADDED } from '../file/file-store.ts';
import { checkout } from './checkout.ts';
import { IDENT, MIGRATIONS_TABLE, schemaLockKey, SYSTEM, WRITE_LOCK, type SpecShape } from './ddl.ts';
import { migrationStatus } from './migrations.ts';

/**
 * One-off copy of a JSON file store (DATA_DIR, `<collection>.json` = `{format: 1, collection, rows}`) into a migrated
 * Postgres schema, keeping every row exactly: id, version, created_at, updated_at and all other fields.
 *
 * Safety: nothing is written unless everything is valid. The data dir must be quiet (no live `.lock`, no pending
 * commit); every file and row is validated first; the target must be migrated and, by default, empty. The copy is one
 * transaction under the schema's write lock: a unique-key clash or any other failure rolls it all back, and `dryRun`
 * always rolls back (it still runs every INSERT, so it reports the clashes a real run would hit). With
 * `onExisting: 'skip'` a non-empty target is allowed and rows whose id already exists are skipped (never overwritten).
 */

const FORMAT = 1;
const BATCH = 500;

interface ImportOptions {
  dir: string;
  schema: string;
  specs: ReadonlyArray<SpecShape>;
  dryRun: boolean;
  /** `refuse` (default): the target must have no rows. `skip`: rows whose id exists are left as they are. */
  onExisting?: 'refuse' | 'skip';
}

export interface CollectionReport {
  collection: string;
  rows: number;
  imported: number;
  skipped: number;
  failed: number;
  errors: string[];
}

export interface ImportReport {
  dryRun: boolean;
  /** True only when the rows were committed (never for a dry run or any failure). */
  committed: boolean;
  collections: CollectionReport[];
  /** Reasons the import did not run (or was rolled back). Empty on success. */
  problems: string[];
  /** Things to do outside this tool (keys, uploaded files). */
  warnings: string[];
}

interface Parsed {
  collection: string;
  rows: Array<{ id: string; version: number; created_at: string; updated_at: string; data: string }>;
  report: CollectionReport;
}

/** The env setting that must carry each key the file store generated, or existing data stops verifying/decrypting. */
const KEY_FILES: Record<string, string> = {
  '.wallet-key': 'WALLET_ENC_KEY',
  '.files-secret': 'FILES_URL_SECRET',
  '.payments-secret': 'PAYMENTS_WEBHOOK_SECRET',
  '.id-signing-key.pem': 'ID_SIGNING_KEY (base64 of the PEM)',
  '.auth-secret': 'AUTH_MOCK_SECRET',
};

export async function importFileStore(pool: pg.Pool, options: ImportOptions): Promise<ImportReport> {
  const { schema, dryRun } = options;
  const onExisting = options.onExisting ?? 'refuse';
  const report: ImportReport = { dryRun, committed: false, collections: [], problems: [], warnings: [] };
  if (!IDENT.test(schema)) throw new Error(`invalid schema name ${schema}`);
  const dir = resolve(options.dir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    report.problems.push(`${dir} is not a directory`);
    return report;
  }

  // 1. The data dir must be at rest.
  if (existsSync(join(dir, '.lock')))
    report.problems.push(
      `${dir}/.lock exists: stop the server using this data dir first (a stale lock from a crash is removed by starting and stopping it once)`,
    );
  for (const marker of ['.transaction.pending', '.arrival-persist-incomplete']) {
    if (existsSync(join(dir, marker)))
      report.problems.push(`${dir}/${marker} exists: an interrupted commit must be recovered by the file adapter before importing`);
  }
  for (const name of readdirSync(dir).filter((n) => n.endsWith(ADDED)))
    report.problems.push(
      `${dir}/${name} exists: the server stopped without closing its store, and these rows are not in ${name.slice(0, -ADDED.length)}.json yet. Start and stop it once, then import`,
    );
  for (const [file, env] of Object.entries(KEY_FILES)) {
    if (existsSync(join(dir, file)))
      report.warnings.push(
        `${file} exists: set ${env} to its value on the Postgres server, or data that depends on it will not verify or decrypt`,
      );
  }
  report.warnings.push('uploaded files (UPLOADS_DIR or the bucket) are not copied by this tool; rows that reference them keep their keys');

  // 2. Parse and validate every file and row before touching the database.
  const specs = new Map(options.specs.map((s) => [s.name, s]));
  const parsed: Parsed[] = [];
  for (const name of readdirSync(dir)
    .filter((n) => n.endsWith('.json'))
    .sort()) {
    const stem = name.slice(0, -'.json'.length);
    const rep: CollectionReport = { collection: stem, rows: 0, imported: 0, skipped: 0, failed: 0, errors: [] };
    report.collections.push(rep);
    let body: unknown;
    try {
      body = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    } catch (err) {
      rep.errors.push(`${name}: not valid JSON (${(err as Error).message})`);
      continue;
    }
    const file = body as { format?: unknown; collection?: unknown; rows?: unknown };
    if (!isRecord(body) || file.format !== FORMAT || file.collection !== stem || !Array.isArray(file.rows)) {
      rep.errors.push(`${name}: not a Milagros data file (format ${FORMAT}, collection "${stem}", rows[])`);
      continue;
    }
    rep.rows = file.rows.length;
    if (!specs.has(stem) || stem === MIGRATIONS_TABLE) {
      rep.failed = rep.rows;
      rep.errors.push(`${stem} is not a collection in src/data/collections.ts; nothing creates its table`);
      continue;
    }
    const rows: Parsed['rows'] = [];
    const ids = new Set<string>();
    file.rows.forEach((row: unknown, i: number) => {
      const why = rowProblem(row, ids);
      if (why) {
        rep.failed++;
        if (rep.errors.length < 20)
          rep.errors.push(`row ${i}${isRecord(row) && typeof row['id'] === 'string' ? ` (id ${row['id']})` : ''}: ${why}`);
        return;
      }
      const r = row as Record<string, unknown>;
      ids.add(r['id'] as string);
      const data: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) if (!SYSTEM.has(k)) data[k] = v;
      rows.push({
        id: r['id'] as string,
        version: r['version'] as number,
        created_at: r['created_at'] as string,
        updated_at: r['updated_at'] as string,
        data: JSON.stringify(data),
      });
    });
    parsed.push({ collection: stem, rows, report: rep });
  }
  const invalid = report.collections.filter((c) => c.errors.length);
  if (invalid.length) report.problems.push(`${invalid.length} collection file(s) have invalid data (see errors); nothing was imported`);

  // 3. The target: migrated, and empty unless told to skip existing rows.
  const status = await migrationStatus(pool, schema);
  if (!status.tracked || status.pending.length || status.problems.length) {
    report.problems.push(
      `schema ${schema} is not fully migrated (run npm run db:migrate first)${status.problems.length ? `: ${status.problems.join('; ')}` : ''}`,
    );
  }
  if (report.problems.length) return report;

  const { client, release } = await checkout(pool);
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [WRITE_LOCK, schemaLockKey(schema)]);
    if (onExisting === 'refuse') {
      const tables = (
        await client.query<{ t: string }>('SELECT tablename AS t FROM pg_tables WHERE schemaname = $1 AND tablename <> $2', [
          schema,
          MIGRATIONS_TABLE,
        ])
      ).rows.map((r) => r.t);
      const used: string[] = [];
      for (const t of tables) if ((await client.query(`SELECT 1 FROM "${schema}"."${t}" LIMIT 1`)).rowCount) used.push(t);
      if (used.length)
        report.problems.push(
          `schema ${schema} already has rows (${used.slice(0, 5).join(', ')}${used.length > 5 ? ', …' : ''}); import into an empty schema, or pass --skip-existing to keep existing rows and skip their ids`,
        );
    }
    if (!report.problems.length) {
      for (const p of parsed) await copyCollection(client, schema, p, onExisting);
      if (report.collections.some((c) => c.failed))
        report.problems.push('some rows could not be inserted (see errors); nothing was imported');
    }
    if (dryRun || report.problems.length) {
      await client.query('ROLLBACK');
    } else {
      await client.query('COMMIT');
      report.committed = true;
    }
    return report;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
    }
    throw err;
  } finally {
    release(broken);
  }
}

/** Inserts one collection's rows in batches; on a failing batch, row by row to name the failures. */
async function copyCollection(client: pg.PoolClient, schema: string, p: Parsed, onExisting: 'refuse' | 'skip'): Promise<void> {
  const t = `"${schema}"."${p.collection}"`;
  const conflict = onExisting === 'skip' ? ' ON CONFLICT (id) DO NOTHING' : '';
  const insert = (rows: Parsed['rows']) =>
    client.query<{ id: string }>(
      `INSERT INTO ${t} (id, version, created_at, updated_at, data) SELECT * FROM unnest($1::text[], $2::int[], $3::text[], $4::text[], $5::jsonb[])${conflict} RETURNING id`,
      [
        rows.map((r) => r.id),
        rows.map((r) => r.version),
        rows.map((r) => r.created_at),
        rows.map((r) => r.updated_at),
        rows.map((r) => r.data),
      ],
    );
  for (let i = 0; i < p.rows.length; i += BATCH) {
    const batch = p.rows.slice(i, i + BATCH);
    await client.query('SAVEPOINT batch');
    try {
      const r = await insert(batch);
      await client.query('RELEASE SAVEPOINT batch');
      p.report.imported += r.rowCount ?? 0;
      p.report.skipped += batch.length - (r.rowCount ?? 0);
      continue;
    } catch {
      // The batch is retried row by row below, which records each failing row and its reason.
      await client.query('ROLLBACK TO SAVEPOINT batch');
    }
    for (const row of batch) {
      await client.query('SAVEPOINT one');
      try {
        const r = await insert([row]);
        await client.query('RELEASE SAVEPOINT one');
        if (r.rowCount) p.report.imported++;
        else p.report.skipped++;
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT one');
        p.report.failed++;
        const e = err as { code?: string; constraint?: string; message?: string };
        const why =
          e.code === '23505'
            ? `duplicate ${e.constraint?.endsWith('_pkey') ? 'id' : `unique key (${e.constraint})`}`
            : (e.message ?? String(err));
        if (p.report.errors.length < 20) p.report.errors.push(`id ${row.id}: ${why}`);
      }
    }
  }
}

function rowProblem(row: unknown, seen: ReadonlySet<string>): string | null {
  if (!isRecord(row)) return 'not an object';
  const { id, version, created_at, updated_at } = row;
  if (typeof id !== 'string' || !id.length) return 'id must be a non-empty string';
  if (seen.has(id)) return 'id appears twice in the file';
  if (!Number.isSafeInteger(version) || (version as number) < 1 || (version as number) > 2_147_483_647)
    return 'version must be a positive integer';
  for (const [k, v] of [
    ['created_at', created_at],
    ['updated_at', updated_at],
  ] as const) {
    if (typeof v !== 'string' || !Number.isFinite(Date.parse(v))) return `${k} must be an ISO timestamp string`;
  }
  if (hasNul(row)) return 'contains the NUL character (U+0000), which Postgres cannot store';
  return null;
}

const NUL = String.fromCharCode(0);
/** Whether any string or key in the value contains U+0000 (jsonb and text reject it). */
function hasNul(v: unknown): boolean {
  if (typeof v === 'string') return v.includes(NUL);
  if (Array.isArray(v)) return v.some(hasNul);
  if (isRecord(v)) return Object.entries(v).some(([k, x]) => k.includes(NUL) || hasNul(x));
  return false;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
