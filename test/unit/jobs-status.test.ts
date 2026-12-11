/**
 * `npm run jobs:status`: the read-only job report over the file and Postgres stores (Postgres in a throwaway schema
 * when MILAGROS_PG_TEST_URL is set). Synthetic job names and payloads only.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { FileStore } from '../../src/adapters/data/file/file-store.ts';
import { PgStore } from '../../src/adapters/data/postgres/pg-store.ts';
import { InProcessJobQueue, JOB_LEASE_MS } from '../../src/adapters/jobs/in-process.ts';
import { readFileStoreJobs, readPostgresJobs, summarizeJobs } from '../../src/adapters/jobs/status.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import type { DataStore } from '../../src/ports/repository.ts';
import { dropSchemas, PG_SKIP, PG_URL, schemaName } from '../pg-schemas.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';

/** done ×1, dead ×1 (synthetic error), pending overdue ×1, pending future ×1, running past its lease ×1. */
async function fill(store: DataStore, clock: ManualClock) {
  const q = new InProcessJobQueue(store, clock);
  q.register('demo.ok', async () => {});
  q.register('demo.fail', async () => {
    throw new Error('synthetic failure');
  });
  await q.enqueue('demo.ok', { resident: 'MM-RES-2024-9001' });
  await q.enqueue('demo.fail', {}, { maxAttempts: 1 });
  await q.runDue();
  await q.enqueue('demo.later', {}, { runAt: new Date(clock.now().getTime() - 5 * 60_000) });
  await q.enqueue('demo.later', {}, { runAt: new Date(clock.now().getTime() + 60_000) });
  const lost = (await q.enqueue('demo.lost', {}))!;
  await store.repo(C.jobs).update(lost.id, { status: 'running', run_at: new Date(clock.now().getTime() - 1000).toISOString() });
}

function assertReport(rows: ReturnType<typeof readFileStoreJobs>, now: Date) {
  const r = summarizeJobs(rows.rows, now, rows.doneByName);
  assert.deepEqual(r.counts, { pending: 2, running: 1, done: 1, dead: 1 });
  assert.equal(r.overdue.count, 1);
  assert.equal(r.overdue.oldest_age_s, 300);
  assert.equal(r.lease_expired, 1);
  assert.equal(r.dead_last_24h, 1);
  assert.deepEqual(
    r.recent_dead.map((d) => [d.name, d.attempts, d.max_attempts, d.last_error]),
    [['demo.fail', 1, 1, 'synthetic failure']],
  );
  assert.deepEqual(
    r.by_name.map((n) => n.name),
    ['demo.fail', 'demo.later', 'demo.lost', 'demo.ok'],
  );
  assert.ok(!JSON.stringify(r).includes('MM-RES'), 'payloads are never reported');
  assert.equal(
    summarizeJobs(rows.rows, new Date(now.getTime() + 2 * 86_400_000), rows.doneByName).dead_last_24h,
    0,
    'old dead jobs stop counting for alerts',
  );
}

describe('job status report', () => {
  it('reads a file store without its lock, next to a running server', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'milagros-jobs-status-'));
    const clock = new ManualClock(new Date().toISOString()); // the CLI reads with the real clock
    const store = FileStore.open(dir, clock, new SequentialIdGen());
    try {
      await fill(store, clock);
      assertReport(readFileStoreJobs(dir), clock.now());
      // The CLI, with the store still open (locked): read-only, exit 1 under --check for the dead and overdue jobs.
      const res = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/jobs-status.ts', '--check'], {
        env: { ...process.env, ENV_FILE: '/nonexistent', DATA_ADAPTER: 'file', DATA_DIR: dir },
        encoding: 'utf8',
        timeout: CHILD_TIMEOUT_MS,
      });
      assert.equal(res.status, 1, res.stderr);
      assert.match(res.stdout, /DEAD .* demo\.fail .* attempts 1\/1 {2}synthetic failure/);
      assert.match(res.stdout, /OVERDUE: 1 pending job/);
      assert.match(res.stdout, /LEASE EXPIRED: 1 running job/);
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
    assert.deepEqual(readFileStoreJobs(join(dir, 'missing')), { rows: [], doneByName: {} });
  });

  describe('postgres', { skip: PG_SKIP }, () => {
    const schemas: string[] = [];
    after(() => dropSchemas(...schemas));

    it('reads <schema>.jobs with plain SELECTs', async () => {
      const schema = schemaName('jobs_status_test');
      schemas.push(schema);
      const clock = new ManualClock('2026-11-09T02:00:00.000Z');
      const store = new PgStore({ connectionString: PG_URL!, schema, max: 2 }, clock, new SequentialIdGen());
      try {
        await fill(store, clock);
      } finally {
        await store.close();
      }
      assertReport(await readPostgresJobs(PG_URL!, schema), clock.now());
      assert.deepEqual(await readPostgresJobs(PG_URL!, schemaName('jobs_status_absent')), { rows: [], doneByName: {} });
      await assert.rejects(readPostgresJobs(PG_URL!, 'Bad-Name'), /lower-case identifier/);
    });
  });

  it('JOB_LEASE_MS is the documented 10 minutes', () => assert.equal(JOB_LEASE_MS, 600_000));
});
