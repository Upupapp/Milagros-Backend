// Copy a JSON file store (DATA_DIR) into a migrated Postgres schema, keeping ids, versions, timestamps and fields.
// Reads DATABASE_URL and DATABASE_SCHEMA (default milagros) from the environment or .env.local.
//
//   npm run db:import -- --from ./data --dry-run         validate and rehearse; always rolls back
//   npm run db:import -- --from ./data                   import into an EMPTY migrated schema (all or nothing)
//   npm run db:import -- --from ./data --skip-existing   allow a non-empty schema; rows whose id exists are skipped
//
// Stop the server that uses the data dir first. Exit code 0 only when the import (or dry run) found no problems.
import { existsSync } from 'node:fs';
import pg from 'pg';
import { importFileStore } from '../src/adapters/data/postgres/import-file-store.ts';
import { C } from '../src/data/collections.ts';

const args = process.argv.slice(2);
const value = (flag: string) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const from = value('--from');
const known = new Set(['--from', '--dry-run', '--skip-existing', from]);
const unknown = args.filter((a) => !known.has(a));
if (!from || unknown.length) {
  console.error(
    `usage: npm run db:import -- --from <DATA_DIR> [--dry-run] [--skip-existing]${unknown.length ? `\nunknown argument(s): ${unknown.join(' ')}` : ''}`,
  );
  process.exit(2);
}
const envFile = process.env.ENV_FILE ?? '.env.local';
if (existsSync(envFile)) process.loadEnvFile(envFile);
const url = process.env.DATABASE_URL;
const schema = process.env.DATABASE_SCHEMA ?? 'milagros';
if (!url || !/^postgres(ql)?:\/\//.test(url)) {
  console.error('set DATABASE_URL (postgres://…) and optionally DATABASE_SCHEMA');
  process.exit(2);
}
const dryRun = args.includes('--dry-run');
const pool = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 10_000 });
try {
  const report = await importFileStore(pool, {
    dir: from,
    schema,
    specs: Object.values(C),
    dryRun,
    onExisting: args.includes('--skip-existing') ? 'skip' : 'refuse',
  });
  console.log(`${dryRun ? 'DRY RUN: ' : ''}${from} -> schema ${schema}`);
  console.log(['collection'.padEnd(44), 'rows'.padStart(7), 'imported'.padStart(9), 'skipped'.padStart(8), 'failed'.padStart(7)].join(' '));
  const total = { rows: 0, imported: 0, skipped: 0, failed: 0 };
  for (const c of report.collections) {
    console.log(
      [
        c.collection.padEnd(44),
        String(c.rows).padStart(7),
        String(c.imported).padStart(9),
        String(c.skipped).padStart(8),
        String(c.failed).padStart(7),
      ].join(' '),
    );
    for (const e of c.errors) console.log(`    ! ${e}`);
    for (const k of ['rows', 'imported', 'skipped', 'failed'] as const) total[k] += c[k];
  }
  console.log(
    [
      `total (${report.collections.length} files)`.padEnd(44),
      String(total.rows).padStart(7),
      String(total.imported).padStart(9),
      String(total.skipped).padStart(8),
      String(total.failed).padStart(7),
    ].join(' '),
  );
  for (const w of report.warnings) console.log(`note: ${w}`);
  for (const p of report.problems) console.error(`PROBLEM: ${p}`);
  if (report.committed) console.log(`committed: ${total.imported} rows imported, ${total.skipped} skipped`);
  else console.log(dryRun && !report.problems.length ? 'dry run passed: rolled back, nothing written' : 'nothing was written');
  process.exitCode = report.problems.length ? 1 : 0;
} finally {
  await pool.end();
}
