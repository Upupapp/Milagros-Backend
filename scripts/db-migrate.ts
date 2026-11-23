// Postgres schema migrations (DATA_ADAPTER=postgres). Reads DATABASE_URL and DATABASE_SCHEMA (default milagros) from
// the environment or .env.local, like the server.
//
//   npm run db:migrate                      apply pending migrations to DATABASE_SCHEMA (safe to re-run)
//   npm run db:migrate -- --status          list applied / pending migrations; exit 1 when pending or drifted
//   npm run db:migration:new -- <slug>      write the next migrations/NNNN_<slug>.sql from collections.ts changes
//                                           (no database needed; refuses when there is nothing to add)
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import {
  loadMigrations,
  migrate,
  MigrationError,
  migrationStatus,
  MIGRATIONS_DIR,
  planCollections,
  renderMigration,
} from '../src/adapters/data/postgres/migrations.ts';
import { C } from '../src/data/collections.ts';

const args = process.argv.slice(2);

/** A MigrationError is an expected refusal (a failed or changed migration): one clean line and exit 1, no stack trace. */
function refuse(err: unknown): never {
  if (!(err instanceof MigrationError)) throw err;
  console.error(`db:migrate: ${err.message}`);
  process.exit(1);
}

if (args[0] === 'new') {
  const slug = args[1];
  if (!slug || !/^[a-z0-9_]+$/.test(slug)) {
    console.error('usage: npm run db:migration:new -- <slug>   (lower-case letters, digits and _)');
    process.exit(2);
  }
  let migrations: ReturnType<typeof loadMigrations>;
  try {
    migrations = loadMigrations();
  } catch (err) {
    refuse(err);
  }
  const plan = planCollections(Object.values(C), migrations);
  for (const t of plan.orphanTables)
    console.warn(`note: table ${t} is no longer in collections.ts; it is kept (drop it by hand in a migration if its data can go)`);
  if (!plan.statements.length) {
    console.log('collections.ts and the migrations already agree: nothing to write');
    process.exit(0);
  }
  const file = join(MIGRATIONS_DIR, `${String(migrations.length + 1).padStart(4, '0')}_${slug}.sql`);
  if (existsSync(file)) throw new Error(`${file} exists`);
  writeFileSync(file, renderMigration(slug.replaceAll('_', ' '), plan));
  console.log(`wrote ${file} (${plan.statements.length} statements). Review it, then run npm run db:migrate.`);
  process.exit(0);
}

const envFile = process.env.ENV_FILE ?? '.env.local';
if (existsSync(envFile)) process.loadEnvFile(envFile);
const url = process.env.DATABASE_URL;
const schema = process.env.DATABASE_SCHEMA ?? 'milagros';
if (!url || !/^postgres(ql)?:\/\//.test(url)) {
  console.error('set DATABASE_URL (postgres://…) and optionally DATABASE_SCHEMA');
  process.exit(2);
}
const pool = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 10_000 });
let failure: unknown;
try {
  if (args.includes('--status')) {
    const s = await migrationStatus(pool, schema);
    for (const a of s.applied) console.log(`applied  ${String(a.version).padStart(4, '0')}_${a.name}  ${a.applied_at}`);
    for (const p of s.pending) console.log(`pending  ${p.file}`);
    for (const p of s.problems) console.error(`PROBLEM  ${p}`);
    if (!s.tracked) console.log(`schema ${schema} has no migration history yet`);
    process.exitCode = s.pending.length || s.problems.length ? 1 : 0;
  } else {
    const r = await migrate(pool, schema, loadMigrations(), (line) => console.log(line));
    console.log(
      r.applied.length
        ? `schema ${schema}: applied ${r.applied.length} migration(s)`
        : `schema ${schema}: up to date (${r.alreadyApplied} applied)`,
    );
  }
} catch (err) {
  failure = err;
} finally {
  await pool.end();
}
if (failure !== undefined) refuse(failure);
