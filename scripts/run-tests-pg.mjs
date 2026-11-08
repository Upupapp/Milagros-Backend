// Runs the test suite with the Postgres data adapter instead of the in-memory one (opt-in; `npm test` is unchanged):
//
//   MILAGROS_PG_TEST_URL=postgres://user@127.0.0.1:5432/scratch_db npm run test:pg-routes [-- <file filters>]
//
// Every app the tests build with the default store gets its own throwaway schema `routes_pg_<run>_<pid>_<n>`
// (migrated with DATABASE_MIGRATIONS=apply unless MILAGROS_TEST_PG_MIGRATIONS=off), dropped when the app closes; this
// runner drops whatever is left afterwards. Tests that pick the file adapter or pass their own store are unaffected.
// Point it at a scratch database: never at one that holds real data.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import pg from 'pg';

const url = process.env.MILAGROS_PG_TEST_URL;
if (!url) {
  console.error('set MILAGROS_PG_TEST_URL to a scratch Postgres database');
  process.exit(2);
}
const run = randomBytes(3).toString('hex');
const r = spawnSync(process.execPath, ['scripts/run-tests.mjs', ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, MILAGROS_TEST_DATA_ADAPTER: 'postgres', MILAGROS_TEST_PG_RUN: run },
});

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query('SET client_min_messages = warning');
  const { rows } = await client.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE $1", [`routes_pg_${run}_%`]);
  for (const { nspname } of rows) await client.query(`DROP SCHEMA IF EXISTS "${nspname}" CASCADE`);
  console.log(`test:pg-routes run ${run}: dropped ${rows.length} leftover schema(s)`);
} finally {
  await client.end();
}
process.exit(r.status ?? 1);
