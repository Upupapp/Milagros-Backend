import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import type { JobRow, JobStatus } from '../../data/collections.ts';

/**
 * Read-only job queue report for operators (`npm run jobs:status`): what is waiting, what lost its worker, and the
 * dead-letter list. It reads the store directly and never changes a row, so it is safe next to a running server.
 * Payloads are never shown (they can hold resident ids).
 */
export interface JobStatusReport {
  at: string;
  counts: Record<JobStatus, number>;
  by_name: Array<{ name: string } & Record<JobStatus, number>>;
  /** Pending jobs due more than OVERDUE_S ago: nothing is running the background loop, or it is far behind. */
  overdue: { count: number; oldest_run_at: string | null; oldest_age_s: number | null };
  /** Running jobs past their lease: their worker stopped; a worker reclaims them (counting the lost attempt). */
  lease_expired: number;
  /** Jobs that went dead in the last 24 hours (dead rows are kept, so the total only grows). */
  dead_last_24h: number;
  recent_dead: Array<Pick<JobRow, 'id' | 'name' | 'attempts' | 'max_attempts' | 'last_error' | 'finished_at'>>;
}

export const OVERDUE_S = 60;
type JobLike = Pick<JobRow, 'id' | 'name' | 'status' | 'run_at' | 'attempts' | 'max_attempts' | 'last_error' | 'finished_at'>;

const zero = (): Record<JobStatus, number> => ({ pending: 0, running: 0, done: 0, dead: 0 });

/** `rows`: every job not done (done ones only add to the counts in `doneByName`). */
export function summarizeJobs(rows: JobLike[], now: Date, doneByName: Record<string, number> = {}, deadLimit = 20): JobStatusReport {
  const counts = zero();
  const byName = new Map<string, Record<JobStatus, number>>();
  const bump = (name: string, status: JobStatus, n = 1) => {
    counts[status] += n;
    const c = byName.get(name) ?? zero();
    c[status] += n;
    byName.set(name, c);
  };
  for (const [name, n] of Object.entries(doneByName)) bump(name, 'done', n);
  const nowIso = now.toISOString();
  const overdueCut = new Date(now.getTime() - OVERDUE_S * 1000).toISOString();
  let overdue = 0;
  let oldest: string | null = null;
  let leaseExpired = 0;
  let deadRecently = 0;
  const dayAgo = new Date(now.getTime() - 86_400_000).toISOString();
  for (const j of rows) {
    bump(j.name, j.status);
    if (j.status === 'pending' && j.run_at <= overdueCut) {
      overdue++;
      if (!oldest || j.run_at < oldest) oldest = j.run_at;
    }
    if (j.status === 'running' && j.run_at <= nowIso) leaseExpired++;
    if (j.status === 'dead' && (j.finished_at ?? '') >= dayAgo) deadRecently++;
  }
  const dead = rows
    .filter((j) => j.status === 'dead')
    .sort((a, b) => (b.finished_at ?? '').localeCompare(a.finished_at ?? ''))
    .slice(0, deadLimit)
    .map(({ id, name, attempts, max_attempts, last_error, finished_at }) => ({
      id,
      name,
      attempts,
      max_attempts,
      last_error,
      finished_at,
    }));
  return {
    at: nowIso,
    counts,
    by_name: [...byName.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, c]) => ({ name, ...c })),
    overdue: {
      count: overdue,
      oldest_run_at: oldest,
      oldest_age_s: oldest ? Math.round((now.getTime() - Date.parse(oldest)) / 1000) : null,
    },
    lease_expired: leaseExpired,
    dead_last_24h: deadRecently,
    recent_dead: dead,
  };
}

/** The file adapter's `jobs.json` (read only; the data dir's lock is not needed for a read). */
export function readFileStoreJobs(dataDir: string): { rows: JobLike[]; doneByName: Record<string, number> } {
  const file = join(dataDir, 'jobs.json');
  if (!existsSync(file)) return { rows: [], doneByName: {} };
  const body = JSON.parse(readFileSync(file, 'utf8')) as { rows?: JobLike[] };
  const doneByName: Record<string, number> = {};
  const rows: JobLike[] = [];
  for (const r of body.rows ?? []) {
    if (r.status === 'done') doneByName[r.name] = (doneByName[r.name] ?? 0) + 1;
    else rows.push(r);
  }
  return { rows, doneByName };
}

/** The Postgres adapter's `<schema>.jobs` table, with plain SELECTs (no DDL, no lock). */
export async function readPostgresJobs(
  connectionString: string,
  schema: string,
): Promise<{ rows: JobLike[]; doneByName: Record<string, number> }> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('DATABASE_SCHEMA must be a lower-case identifier');
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    const exists = await client.query('SELECT to_regclass($1) AS t', [`"${schema}".jobs`]);
    if (!exists.rows[0]?.t) return { rows: [], doneByName: {} };
    const done = await client.query<{ name: string; n: string }>(
      `SELECT data->>'name' AS name, count(*) AS n FROM "${schema}".jobs WHERE data->>'status' = 'done' GROUP BY 1`,
    );
    const open = await client.query<{ id: string; data: Omit<JobLike, 'id'> }>(
      `SELECT id, data FROM "${schema}".jobs WHERE data->>'status' IN ('pending', 'running', 'dead')`,
    );
    return {
      rows: open.rows.map((r) => ({ ...r.data, id: r.id })),
      doneByName: Object.fromEntries(done.rows.map((r) => [r.name, Number(r.n)])),
    };
  } finally {
    await client.end();
  }
}
