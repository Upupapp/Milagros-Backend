/**
 * The daily retention sweep reads nothing for a record type without a delete rule, reads only finished rows past the
 * period (indexed `find`s with a limit, never `all`), works in batches that are each their own unit of work, and
 * deletes exactly what the single-unit sweep before it deleted (23 Nov 2026).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { Deps } from '../../src/container.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import type { CollectionSpec, DataStore, Repository, RepositoryFactory, Row } from '../../src/ports/repository.ts';
import { DONE_STATUSES } from '../../src/modules/requests/dto.ts';
import { retentionSweep } from '../../src/modules/retention/sweep.ts';
import { retentionDecision } from '../../src/modules/support/service.ts';
import type { RetentionRule } from '../../src/modules/directory/service.ts';
import { buildDemoApp } from '../helpers.ts';

const DAY = 86_400_000;
const NOW = '2027-06-01T08:00:00.000Z';
const KEEP = 30;
const SWEPT = [
  'incident_reports',
  'document_requests',
  'assistance_applications',
  'payments',
  'verification_documents',
  'audit_log',
] as const;
const TABLES = {
  incident_reports: 'incidents',
  document_requests: 'requests',
  assistance_applications: 'requests',
  payments: 'payments',
  verification_documents: 'verification_submissions',
  audit_log: 'audit_log',
} as const;

interface Call {
  collection: string;
  method: string;
  args: unknown[];
}
interface Spy {
  calls: Call[];
  units: number;
  fail: ((c: Call) => boolean) | null;
}

/** The store as the sweep sees it, logging every repository call (inside units of work too) and counting units. */
function spyStore(store: DataStore, spy: Spy): DataStore {
  const wrap = <T extends Row>(spec: CollectionSpec<T>, repo: Repository<T>) =>
    new Proxy(repo, {
      get(target, method, receiver) {
        const v = Reflect.get(target, method, receiver) as unknown;
        if (typeof v !== 'function') return v;
        return (...args: unknown[]) => {
          const call = { collection: spec.name, method: String(method), args };
          spy.calls.push(call);
          if (spy.fail?.(call)) return Promise.reject(new Error(`injected failure on ${spec.name}.${String(method)}`));
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  const factory = (f: RepositoryFactory): RepositoryFactory => ({ repo: (spec) => wrap(spec, f.repo(spec)) });
  return new Proxy(store, {
    get(target, p, receiver) {
      if (p === 'repo') return factory(target).repo;
      if (p === 'run')
        return (fn: (tx: RepositoryFactory) => Promise<unknown>) => {
          spy.units++;
          return target.run((tx) => fn(factory(tx)));
        };
      const v = Reflect.get(target, p, receiver) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}
const newSpy = (): Spy => ({ calls: [], units: 0, fail: null });
const depsWith = (app: FastifyInstance, spy: Spy): Deps => ({ ...app.deps, store: spyStore(app.deps.store, spy) });

const rule = (record: string, action: RetentionRule['action'] = 'delete'): RetentionRule => ({
  record,
  label: record,
  keep_days: action === 'keep' ? null : KEEP,
  action,
  basis: 'Synthetic test rule',
  status: 'Set',
  set_by: 'Test',
  set_at: NOW,
  version: 1,
});
async function setRules(app: FastifyInstance, rules: Record<string, RetentionRule>) {
  const repo = app.deps.store.repo(C.systemSettings);
  const cur = await repo.findOne({ key: 'retention' });
  if (cur) await repo.update(cur.id, { value: rules });
  else await repo.insert({ key: 'retention', value: rules });
}

/**
 * Synthetic rows on both sides of the period (`created_at` well before, exactly at, 1 ms after the cut-off, and
 * recent), finished and unfinished. Returns how many of each kind were added.
 */
async function seed(app: FastifyInstance, perKind = 3) {
  const store = app.deps.store;
  const now = new Date(NOW).getTime();
  const ages = [400 * DAY, 90 * DAY, KEEP * DAY, KEEP * DAY - 1, 2 * DAY];
  const tag = randomUUID().slice(0, 8);
  let n = 0;
  for (const age of ages) {
    for (let i = 0; i < perKind; i++) {
      const created_at = new Date(now - age - i * 1000).toISOString();
      const k = `${tag}-${n++}`;
      for (const [status, command_managed] of [
        ['Closed', undefined],
        ['Closed', true],
        ['Closed', false],
        ['New', undefined],
      ] as const) {
        await store.repo(C.incidents).insert(
          {
            ref: `TST-INC-${k}-${status}-${String(command_managed)}`,
            user_id: null,
            status,
            ...(command_managed === undefined ? {} : { command_managed }),
          } as never,
          { created_at },
        );
      }
      for (const kind of ['dokyu', 'tulong'] as const) {
        for (const status of ['Completed', 'Rejected', 'Cancelled', 'Pending', 'For Review']) {
          await store
            .repo(C.requests)
            .insert({ reference_no: `TST-${kind}-${k}-${status}`, applicant_user_id: null, kind, status, status_history: [] } as never, {
              created_at,
            });
        }
      }
      for (const status of ['paid', 'failed', 'expired', 'refunded', 'pending']) {
        await store.repo(C.payments).insert({ ref: `TST-PAY-${k}-${status}`, provider_ref: null, status } as never, { created_at });
      }
      for (const status of ['Approved', 'Rejected', 'Revoked', 'Pending Review', 'Resubmitted']) {
        await store
          .repo(C.verificationSubmissions)
          .insert({ status, id_scan_file_id: null, selfie_file_id: null } as never, { created_at });
      }
      await store.repo(C.auditLog).insert({ action: 'test.synthetic', entity: 'test', entity_id: k } as never, { created_at });
    }
  }
}

/** What the single-unit sweep (before 23 Nov 2026) deleted: its predicates, applied to every row. */
async function expectedGone(app: FastifyInstance, rules: Record<string, RetentionRule>): Promise<Record<string, Set<string>>> {
  const store = app.deps.store;
  const now = new Date(NOW);
  const pick = <T extends { id: string; created_at: string }>(record: string, rows: T[], finished: (r: T) => boolean) => {
    const r = rules[record];
    if (!r || r.status !== 'Set' || r.action !== 'delete') return new Set<string>();
    return new Set(rows.filter((x) => finished(x) && retentionDecision(r, x.created_at, now).erase).map((x) => x.id));
  };
  const requests = await store.repo(C.requests).all();
  return {
    incident_reports: pick('incident_reports', await store.repo(C.incidents).all(), (r) => !r.command_managed && r.status === 'Closed'),
    document_requests: pick(
      'document_requests',
      requests.filter((r) => r.kind === 'dokyu'),
      (r) => DONE_STATUSES.has(r.status),
    ),
    assistance_applications: pick(
      'assistance_applications',
      requests.filter((r) => r.kind === 'tulong'),
      (r) => DONE_STATUSES.has(r.status),
    ),
    payments: pick('payments', await store.repo(C.payments).all(), (r) => r.status !== 'pending'),
    verification_documents: pick(
      'verification_documents',
      await store.repo(C.verificationSubmissions).all(),
      (r) => r.status !== 'Pending Review' && r.status !== 'Resubmitted',
    ),
    audit_log: pick('audit_log', await store.repo(C.auditLog).all(), () => true),
  };
}
async function ids(app: FastifyInstance): Promise<Record<string, Set<string>>> {
  const s = app.deps.store;
  const of = async <T extends Row>(spec: CollectionSpec<T>) => new Set((await s.repo(spec).all()).map((r) => r.id));
  return {
    incidents: await of(C.incidents),
    requests: await of(C.requests),
    payments: await of(C.payments),
    verification_submissions: await of(C.verificationSubmissions),
    audit_log: await of(C.auditLog),
  };
}
function assertSweptExactly(before: Record<string, Set<string>>, after: Record<string, Set<string>>, gone: Record<string, Set<string>>) {
  for (const [table, all] of Object.entries(before)) {
    const goneHere = new Set(SWEPT.filter((rec) => TABLES[rec] === table).flatMap((rec) => [...gone[rec]!]));
    const expected = [...all].filter((id) => !goneHere.has(id)).sort();
    assert.deepEqual([...after[table]!].sort(), expected, `${table}: what is left`);
  }
}
const allDelete = () => Object.fromEntries(SWEPT.map((r) => [r, rule(r)]));

describe('retention sweep: bounded reads and batches (23 Nov 2026)', () => {
  it('reads no record table when no delete rule is set, and still records the run', async () => {
    const clock = new ManualClock(NOW);
    const app = await buildDemoApp({}, { clock });
    try {
      await seed(app, 1);
      // Rules that delete nothing: unset, keep, archive.
      await setRules(app, { payments: rule('payments', 'keep'), incident_reports: rule('incident_reports', 'archive') });
      const before = await ids(app);
      const spy = newSpy();
      const r = await retentionSweep(depsWith(app, spy));
      assert.deepEqual(r.deleted, {});
      assert.deepEqual(r.skipped, [...SWEPT, 'resident_profiles']);
      const touched = new Set(spy.calls.map((c) => c.collection));
      for (const t of ['incidents', 'requests', 'payments', 'verification_submissions', 'audit_log', 'request_chat_messages'])
        assert.ok(!touched.has(t), `no read of ${t}`);
      assert.deepEqual(
        spy.calls.filter((c) => c.method === 'all'),
        [],
        'never a whole-table read',
      );
      const fileReads = spy.calls.filter((c) => c.collection === 'files');
      assert.ok(
        fileReads.every(
          (c) =>
            c.method === 'find' &&
            (c.args[0] as { limit?: number }).limit === 200 &&
            (c.args[0] as { range?: { field: string } }).range?.field === 'retention_until',
        ),
        'expired files are found by a bounded range read',
      );
      assert.deepEqual(await ids(app), before, 'nothing deleted');
      const rec = await app.deps.store.repo(C.systemSettings).findOne({ key: 'retention_sweep' });
      assert.deepEqual(rec?.value, r, 'the run is recorded as before');
    } finally {
      await app.close();
    }
  });

  it('with delete rules, removes exactly the finished rows past the period, as the single-unit sweep did, in short batches', async () => {
    const clock = new ManualClock(NOW);
    const app = await buildDemoApp({}, { clock });
    try {
      await seed(app);
      const rules = allDelete();
      await setRules(app, rules);
      const gone = await expectedGone(app, rules);
      for (const rec of SWEPT) assert.ok(gone[rec]!.size > 0, `${rec}: the fixture has expired finished rows`);
      const before = await ids(app);
      const auditBefore = before['audit_log']!.size;
      const spy = newSpy();
      const batch = 4;
      const r = await retentionSweep(depsWith(app, spy), { batch });
      for (const rec of SWEPT) assert.equal(r.deleted[rec], gone[rec]!.size, `${rec}: count`);
      assert.deepEqual(r.skipped, ['resident_profiles']);
      assertSweptExactly(before, await ids(app), gone);
      assert.equal(
        (await ids(app))['audit_log']!.size,
        auditBefore - gone['audit_log']!.size,
        'the sweep itself writes no audit_log row (as before)',
      );

      // Only bounded reads: `find` with the batch limit and a created_at bound (or the files range); never `all`.
      assert.deepEqual(
        spy.calls.filter((c) => c.method === 'all' || c.method === 'list'),
        [],
      );
      const reads = spy.calls.filter(
        (c) => c.method === 'find' && ['incidents', 'requests', 'payments', 'verification_submissions', 'audit_log'].includes(c.collection),
      );
      assert.ok(reads.length > 0);
      for (const c of reads) {
        const q = c.args[0] as { limit?: number; range?: { field: string; lt?: string } };
        assert.equal(q.limit, batch);
        assert.equal(q.range?.field, 'created_at');
        assert.ok(q.range.lt! <= new Date(new Date(NOW).getTime() - KEEP * DAY + 1).toISOString(), 'only rows past the period');
      }
      const total = Object.values(r.deleted).reduce((a, b) => a + b, 0);
      assert.ok(spy.units >= Math.ceil(total / batch) + 1, `one unit per batch (${spy.units} units for ${total} rows)`);

      const again = await retentionSweep(app.deps);
      for (const rec of SWEPT) assert.equal(again.deleted[rec], 0, `${rec}: nothing left on a second run`);
    } finally {
      await app.close();
    }
  });

  it('a failed batch rolls back alone; earlier batches stay done and recorded, and the next run finishes the job', async () => {
    const clock = new ManualClock(NOW);
    const app = await buildDemoApp({}, { clock });
    try {
      await seed(app);
      const rules = { payments: rule('payments'), incident_reports: rule('incident_reports') };
      await setRules(app, rules);
      const gone = await expectedGone(app, rules);
      const before = await ids(app);
      const spy = newSpy();
      let deletes = 0;
      // The 7th payment delete fails: batches of 3 → the first two payment batches commit, the third rolls back.
      spy.fail = (c) => c.collection === 'payments' && c.method === 'delete' && ++deletes === 7;
      await assert.rejects(retentionSweep(depsWith(app, spy), { batch: 3 }), /injected failure on payments\.delete/);
      const mid = await ids(app);
      assert.equal(before['payments']!.size - mid['payments']!.size, 6, 'two batches of payments committed');
      assert.equal(before['incidents']!.size - mid['incidents']!.size, gone['incident_reports']!.size, 'incidents (swept first) are done');
      const rec = (await app.deps.store.repo(C.systemSettings).findOne({ key: 'retention_sweep' }))?.value as {
        deleted: Record<string, number>;
      };
      assert.deepEqual(rec.deleted, { incident_reports: gone['incident_reports']!.size, payments: 6 }, 'the partial run is recorded');

      const r = await retentionSweep(app.deps, { batch: 3 });
      assert.equal(r.deleted['payments'], gone['payments']!.size - 6, 'the next run resumes');
      assert.equal(r.deleted['incident_reports'], 0);
      assertSweptExactly(before, await ids(app), gone);
    } finally {
      await app.close();
    }
  });

  it('expires generated files in batches, and only those past retention_until', async () => {
    const clock = new ManualClock(NOW);
    const app = await buildDemoApp({}, { clock });
    try {
      const files = app.deps.store.repo(C.files);
      const now = new Date(NOW).getTime();
      const mk = (retention_until: string | null, deleted_at: string | null = null) =>
        files.insert({ key: `test/${randomUUID()}.csv`, retention_until, deleted_at } as never);
      const past = await Promise.all([1, 2, 3, 4, 5].map((d) => mk(new Date(now - d * DAY).toISOString())));
      const atNow = await mk(NOW);
      const future = await mk(new Date(now + DAY).toISOString());
      const none = await mk(null);
      const already = await mk(new Date(now - DAY).toISOString(), '2027-01-01T00:00:00.000Z');
      const spy = newSpy();
      const r = await retentionSweep(depsWith(app, spy), { batch: 2 });
      assert.equal(r.files_expired, 5);
      for (const f of past) assert.equal((await files.get(f.id))!.deleted_at, NOW);
      for (const f of [atNow, future, none]) assert.equal((await files.get(f.id))!.deleted_at, null);
      assert.equal((await files.get(already.id))!.deleted_at, '2027-01-01T00:00:00.000Z', 'an already deleted file keeps its time');
      assert.ok(spy.units >= 3 + 1, 'three batches of files, then the run record');
    } finally {
      await app.close();
    }
  });
});
