// Background job report for operators: counts per job and status, overdue pending jobs (no worker running?), jobs
// whose worker stopped mid-run, and the dead-letter list. Read-only; safe next to a running server. Reads DATA_ADAPTER,
// DATA_DIR, DATABASE_URL and DATABASE_SCHEMA from the environment or .env.local, like the server.
//
//   npm run jobs:status                     human-readable report
//   npm run jobs:status -- --json           the same as JSON (for monitoring)
//   npm run jobs:status -- --check          exit 1 when a job went dead in the last 24 h or a pending job is overdue
//                                           (for a cron alert; dead rows are kept, so older ones do not count)
import { existsSync } from 'node:fs';
import { readFileStoreJobs, readPostgresJobs, summarizeJobs, OVERDUE_S } from '../src/adapters/jobs/status.ts';

const args = process.argv.slice(2);
const envFile = process.env.ENV_FILE ?? '.env.local';
if (existsSync(envFile)) process.loadEnvFile(envFile);
const adapter = process.env.DATA_ADAPTER ?? 'file';

let source: Awaited<ReturnType<typeof readPostgresJobs>>;
if (adapter === 'postgres') {
  const url = process.env.DATABASE_URL;
  if (!url || !/^postgres(ql)?:\/\//.test(url)) {
    console.error('DATA_ADAPTER=postgres: set DATABASE_URL (postgres://…) and optionally DATABASE_SCHEMA');
    process.exit(2);
  }
  source = await readPostgresJobs(url, process.env.DATABASE_SCHEMA ?? 'milagros');
} else if (adapter === 'file') {
  source = readFileStoreJobs(process.env.DATA_DIR ?? './data');
} else {
  console.error(`DATA_ADAPTER=${adapter}: the in-memory store lives inside the server process; nothing to read`);
  process.exit(2);
}

const report = summarizeJobs(source.rows, new Date(), source.doneByName);
if (args.includes('--json')) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const c = report.counts;
  console.log(
    `jobs at ${report.at}: ${c.pending} pending, ${c.running} running, ${c.dead} dead (${report.dead_last_24h} in the last 24 h), ${c.done} done`,
  );
  for (const n of report.by_name)
    console.log(`  ${n.name.padEnd(36)} pending ${n.pending}  running ${n.running}  dead ${n.dead}  done ${n.done}`);
  if (report.overdue.count)
    console.log(
      `OVERDUE: ${report.overdue.count} pending job(s) due more than ${OVERDUE_S} s ago (oldest ${report.overdue.oldest_age_s} s); is an instance running with BACKGROUND_WORKER=on?`,
    );
  if (report.lease_expired)
    console.log(`LEASE EXPIRED: ${report.lease_expired} running job(s) lost their worker; the next worker pass reclaims them`);
  for (const d of report.recent_dead)
    console.log(`DEAD ${d.finished_at ?? '?'}  ${d.name}  ${d.id}  attempts ${d.attempts}/${d.max_attempts}  ${d.last_error ?? ''}`);
}
if (args.includes('--check') && (report.dead_last_24h > 0 || report.overdue.count > 0)) process.exitCode = 1;
