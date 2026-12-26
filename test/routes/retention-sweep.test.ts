/**
 * The daily clean-up (Settings > Data retention). Without a Delete rule it reads no records. With one it takes the
 * finished records whose time is over, exactly as many as the settings page said before the rule was saved, and never one
 * that somebody still needs. It reads in pages, deletes in short units of work, goes on after a failed one, and takes the
 * uploads of a record with it (23 Nov 2026; rewritten 26 Dec 2026). What it decides per record: unit/retention-rules.test.ts.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { Deps } from '../../src/container.ts';
import { C, type PrivacyRequestRow } from '../../src/data/collections.ts';
import { refundView } from '../../src/modules/requests/dto.ts';
import { retentionSweep, SWEEP_JOB, type SweepPart, type SweepResult } from '../../src/modules/retention/sweep.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import type { CollectionSpec, DataStore, Repository, RepositoryFactory, Row } from '../../src/ports/repository.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, uploadAs, verifiedCitizen, type H } from '../request-helpers.ts';
import {
  attachmentOf,
  DAY,
  fileRow,
  incidentRow,
  paymentRow,
  put,
  receiptOf,
  refunded,
  requestRow,
  setRules,
  shift,
  verificationRow,
} from '../retention-fixtures.ts';

const NOW = '2027-06-01T08:00:00.000Z';
const FILED = shift(NOW, -900);
/** Finished long enough ago for a period of a year. */
const OLD = shift(NOW, -400);
const SWEPT = ['incident_reports', 'document_requests', 'assistance_applications', 'payments', 'verification_documents'] as const;

interface Call {
  collection: string;
  method: string;
}
interface Spy {
  calls: Call[];
  units: number;
  fail: ((c: Call) => boolean) | null;
  /** What happens elsewhere just before each unit of work. */
  before: (() => Promise<void>) | null;
}

/** The store as the clean-up sees it, logging every repository call (inside units of work too) and counting units. */
function spyStore(store: DataStore, spy: Spy): DataStore {
  const wrap = <T extends Row>(spec: CollectionSpec<T>, repo: Repository<T>) =>
    new Proxy(repo, {
      get(target, method, receiver) {
        const v = Reflect.get(target, method, receiver) as unknown;
        if (typeof v !== 'function') return v;
        return (...args: unknown[]) => {
          const call = { collection: spec.name, method: String(method) };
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
      if (p === 'read') return (fn: (tx: RepositoryFactory) => Promise<unknown>) => target.read((tx) => fn(factory(tx)));
      if (p === 'run')
        return async (fn: (tx: RepositoryFactory) => Promise<unknown>) => {
          spy.units++;
          await spy.before?.();
          return target.run((tx) => fn(factory(tx)));
        };
      const v = Reflect.get(target, p, receiver) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}
const newSpy = (): Spy => ({ calls: [], units: 0, fail: null, before: null });
const depsWith = (app: FastifyInstance, spy: Spy): Deps => ({ ...app.deps, store: spyStore(app.deps.store, spy) });

describe('the daily clean-up', () => {
  let app: FastifyInstance;
  let clock: ManualClock;
  let call: ReturnType<typeof caller>;

  beforeEach(async () => {
    clock = new ManualClock(NOW);
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    // The requests of the sample data go: they are dated by the real day, and some would become due in a later year here.
    const requests = app.deps.store.repo(C.requests);
    for (const r of await requests.all()) await requests.delete(r.id);
  });
  afterEach(() => app.close());

  const store = () => app.deps.store;
  const get = <T extends Row>(spec: CollectionSpec<T>, id: string) => store().repo(spec).get(id);
  const superAdmin = async (): Promise<H> => bearer(await signIn(app, staff('sa')));
  const lastRun = async () => (await store().repo(C.systemSettings).findOne({ key: 'retention_sweep' }))?.value as SweepResult;
  /** What the audit log says about the nights in which something went. */
  const nights = async () =>
    (await store().repo(C.auditLog).all({ action: SWEEP_JOB })).map(
      (l) => l.after as { finished: boolean; deleted: Record<string, number>; rules: object },
    );
  /** What the settings page says such a rule would take: how many go, how many stay for now, and of these for their payment. */
  const shown = async (record: string, days: number) => {
    const due = await call('GET', `/staff/settings/retention/${record}/due?keep_days=${days}`, await superAdmin());
    assert.equal(due.statusCode, 200, due.body);
    return [due.json().count, due.json().kept_back, due.json().kept_for_payment];
  };
  /** The ids of every record a rule can be about. */
  const records = async () =>
    [
      ...(await store().repo(C.incidents).all()),
      ...(await store().repo(C.requests).all()),
      ...(await store().repo(C.payments).all()),
      ...(await store().repo(C.verificationSubmissions).all()),
    ]
      .map((r) => r.id)
      .sort();
  /** One record of this type, filed long ago and finished at `end`. */
  const finished = (record: (typeof SWEPT)[number], end: string): Promise<Row> => {
    switch (record) {
      case 'incident_reports':
        return put(app, C.incidents, incidentRow('Closed', FILED, end));
      case 'document_requests':
        return put(app, C.requests, requestRow('Released', FILED, end));
      case 'assistance_applications':
        return put(app, C.requests, requestRow('Released', FILED, end, { kind: 'tulong' }));
      case 'payments':
        return put(app, C.payments, paymentRow('paid', end, { created_at: FILED }));
      case 'verification_documents':
        return put(app, C.verificationSubmissions, verificationRow('Approved', FILED, end));
    }
  };

  const deleted = async (id: string) => (await get(C.files, id))!.deleted_at !== null;
  /** Closes this resident's account at their request, as the office does. Answers a reader of that request. */
  const closeAccount = async (who: { h: H }) => {
    const del = await call('DELETE', '/citizen/account', who.h, { reason: 'Synthetic test' });
    assert.equal(del.statusCode, 202, del.body);
    const id = del.json().id as string;
    const sa = await superAdmin();
    for (const [step, note] of [
      ['verify', 'Resident ID checked at the hall'],
      ['complete', 'Account closed; resident told in person.'],
    ] as const)
      assert.equal((await call('POST', `/staff/privacy-requests/${id}/${step}`, sa, { note })).statusCode, 200, step);
    await app.deps.background.drain();
    return () => store().repo(C.privacyRequests).require(id);
  };
  const kept = (r: PrivacyRequestRow) => Object.fromEntries(r.erasure!.kept.map((k) => [k.record, k.count]));

  it('runs right after a start, and from then on once per day at midnight in Manila', async () => {
    await app.deps.background.drain();
    assert.equal((await lastRun()).at, NOW);
    clock.set('2027-06-01T15:59:59.000Z');
    await app.deps.background.drain();
    assert.equal((await lastRun()).at, NOW, 'the same day in Manila');
    clock.set('2027-06-01T16:00:00.000Z');
    await app.deps.background.drain();
    assert.equal((await lastRun()).at, '2027-06-01T16:00:00.000Z');
  });

  it('without a Delete rule it reads and deletes no record, and notes that it ran', async () => {
    for (const record of SWEPT) await finished(record, OLD);
    const entry = await store()
      .repo(C.auditLog)
      .insert({ action: 'test.synthetic', entity: 'test', entity_id: 'x' } as never, { created_at: '2015-01-01T00:00:00.000Z' });
    // Keep, a rule nobody set, and one for the audit log, which is never deleted.
    await setRules(app, { payments: null, audit_log: 365 });
    const before = await records();
    const spy = newSpy();
    const r = await retentionSweep(depsWith(app, spy));
    assert.deepEqual([r.deleted, r.kept_back, r.finished], [{}, {}, true]);
    assert.deepEqual(r.skipped, [...SWEPT, 'audit_log', 'resident_profiles']);
    assert.deepEqual([r.papers_deleted, r.profiles_cleared], [0, 0]);
    assert.deepEqual(
      spy.calls.filter((c) => c.method === 'all' || c.method === 'list'),
      [],
    );
    assert.deepEqual(await records(), before);
    assert.ok(await get(C.auditLog, entry.id));
    assert.deepEqual(await lastRun(), r);
  });

  it('takes in the first night after a rule starts exactly the records the settings page counted, and none before', async () => {
    const START = shift(NOW, 7);
    const NIGHT = '2027-06-08T16:00:00.000Z'; // the first midnight in Manila after it
    const goes: string[] = [],
      given: string[] = [];
    for (const record of SWEPT) {
      // Decided 26 Dec 2026: who got which help stays on record, so an application whose help was given is only emptied.
      const to = record === 'assistance_applications' ? given : goes;
      for (const end of [shift(NIGHT, -400), shift(NIGHT, -365)]) to.push((await finished(record, end)).id);
      for (const end of [shift(NIGHT, -365, 1), shift(NIGHT, -10)]) await finished(record, end);
    }
    // Filed as long ago and still open, or part of the emergency response record.
    await put(app, C.incidents, incidentRow('New', FILED, null));
    await put(app, C.incidents, incidentRow('Closed', FILED, OLD, { command_managed: true }));
    await put(app, C.requests, requestRow('Processing', FILED, null));
    await put(app, C.requests, requestRow('Under Review', FILED, null, { kind: 'tulong' }));
    await put(app, C.payments, paymentRow('pending', FILED));
    await put(app, C.verificationSubmissions, verificationRow('Pending Review', FILED, null));
    const before = await records();

    const sa = await superAdmin();
    for (const record of SWEPT) {
      const due = await call('GET', `/staff/settings/retention/${record}/due?keep_days=365`, sa);
      assert.equal(due.statusCode, 200, due.body);
      const expected = { record, keep_days: 365, starts_at: START, count: 2, oldest_at: shift(NIGHT, -400) };
      assert.deepEqual(due.json(), { ...expected, kept_back: 0, kept_for_payment: 0 });
      const rule = { keep_days: 365, action: 'delete', basis: 'Synthetic test rule' };
      const saved = await call('PUT', `/staff/settings/retention/${record}`, sa, rule);
      assert.equal(saved.statusCode, 200, saved.body);
    }
    clock.set(shift(START, 0, -1));
    assert.deepEqual((await retentionSweep(app.deps)).deleted, {}, 'no rule has started');
    assert.deepEqual(await records(), before);

    clock.set(NIGHT);
    const spy = newSpy();
    const r = await retentionSweep(depsWith(app, spy), { batch: 2 });
    assert.deepEqual(r.deleted, Object.fromEntries(SWEPT.map((k) => [k, 2])));
    assert.deepEqual(r.skipped, ['audit_log', 'resident_profiles']);
    assert.deepEqual(
      await records(),
      before.filter((id) => !goes.includes(id)),
    );
    for (const id of given) {
      const r = await get(C.requests, id);
      assert.deepEqual([!!r?.cleared_at, r?.purpose, r?.attachments], [true, '', []]);
    }
    assert.ok(!spy.calls.some((c) => c.method === 'all'), 'never a whole table');
    const lines = () => app.deps.store.repo(C.auditLog).all({ action: 'retention.sweep' });
    const [line, ...more] = await lines();
    assert.equal(more.length, 0, 'one line for the night, with the counts only');
    assert.equal(line!.actor_name, 'system');
    assert.deepEqual((line!.after as { deleted: unknown }).deleted, r.deleted);
    const rules = SWEPT.map((k) => [k, { keep_days: 365, since: START }] as const);
    assert.deepEqual(
      (line!.after as { rules: unknown }).rules,
      Object.fromEntries(rules),
      'for how long each kind is kept, and since when',
    );
    const again = await retentionSweep(app.deps);
    assert.deepEqual(again.deleted, Object.fromEntries(SWEPT.map((k) => [k, 0])), 'nothing is left for a second run');
    assert.equal((await lines()).length, 1, 'no line for a night in which nothing went');
  });

  it('the first clean-up after a change of server takes nothing under the rules saved before it, which can be stopped for 7 days', async () => {
    // Records that ended more than a year ago, and Delete rules that the server before this one saved years ago.
    for (const record of SWEPT) await finished(record, OLD);
    await setRules(app, Object.fromEntries([...SWEPT, 'resident_profiles'].map((k) => [k, 365])), { before: true });
    const before = await records();
    const first = await retentionSweep(app.deps);
    assert.deepEqual([first.deleted, first.kept_back, first.papers_deleted, first.profiles_cleared], [{}, {}, 0, 0]);
    assert.deepEqual(await records(), before);

    const read = await call('GET', '/staff/settings/retention', await superAdmin());
    for (const r of read.json().items)
      if (r.record !== 'audit_log')
        assert.deepEqual(
          [r.action, r.keep_days, r.starts_at, r.previous?.status, r.version],
          ['delete', 365, shift(NOW, 7), 'To be set', 1],
          r.record,
        );
    const due = (await call('GET', '/staff/settings/retention/payments/due?keep_days=365', await superAdmin())).json();
    assert.deepEqual([due.starts_at, due.count], [shift(NOW, 7), 1], 'the number can be seen before anything goes');
    const stop = await call('POST', '/staff/settings/retention/payments/stop', await superAdmin(), { expected_version: 1 });
    assert.equal(stop.statusCode, 200, stop.body);

    clock.set(shift(NOW, 7, -1));
    assert.deepEqual((await retentionSweep(app.deps)).deleted, {}, 'a later clean-up does not start them sooner');
    assert.deepEqual(await records(), before);
    clock.set(shift(NOW, 7));
    const others = SWEPT.filter((k) => k !== 'payments');
    assert.deepEqual((await retentionSweep(app.deps)).deleted, Object.fromEntries(others.map((k) => [k, 1])));
  });

  it('goes on past the records that have to stay for a while', async () => {
    await setRules(app, { document_requests: 365 });
    // Five rejected requests whose fee was never given back, filed before the one that may go: the first pages hold nothing.
    for (let i = 0; i < 5; i++) {
      const p = paymentRow('paid', OLD);
      const row = requestRow('Rejected', shift(FILED, i), OLD, { receipt: receiptOf(p) });
      await put(app, C.requests, row);
      await put(app, C.payments, { ...p, request_id: row.id });
    }
    const free = await put(app, C.requests, requestRow('Rejected', shift(FILED, 9), OLD));
    const due = (await call('GET', '/staff/settings/retention/document_requests/due?keep_days=365', await superAdmin())).json();
    assert.deepEqual([due.starts_at, due.count, due.oldest_at, due.kept_back], [null, 1, OLD, 5], 'this period counts already');
    const r = await retentionSweep(app.deps, { batch: 2 });
    assert.deepEqual([r.deleted, r.kept_back], [{ document_requests: 1 }, { document_requests: 5 }]);
    assert.equal(await get(C.requests, free.id), null);
    assert.equal(await store().repo(C.requests).count({ status: 'Rejected' }), 5);
  });

  it('money that is owed back keeps the payment and its request, until it was given back', async () => {
    await setRules(app, { document_requests: 365, payments: 365 });
    const p = paymentRow('paid', OLD);
    const cancelled = await put(app, C.requests, requestRow('Cancelled', FILED, OLD, { receipt: receiptOf(p) }));
    await put(app, C.payments, { ...p, request_id: cancelled.id });
    const first = await retentionSweep(app.deps);
    assert.deepEqual(first.deleted, { document_requests: 0, payments: 0 });
    assert.deepEqual(first.kept_back, { document_requests: 1, payments: 1 });

    await store().repo(C.payments).update(p.id, refunded(p, NOW));
    const second = await retentionSweep(app.deps);
    assert.deepEqual(second.deleted, { document_requests: 0, payments: 0 }, 'the payment stays for its own period, from the refund');
    assert.deepEqual(second.kept_back, { document_requests: 1, payments: 0 }, 'and the request with it');
    clock.set(shift(NOW, 365, -1));
    assert.deepEqual((await retentionSweep(app.deps)).deleted, { document_requests: 0, payments: 0 });
    clock.set(shift(NOW, 365));
    assert.deepEqual((await retentionSweep(app.deps)).deleted, { document_requests: 1, payments: 1 });
    assert.deepEqual([await get(C.requests, cancelled.id), await get(C.payments, p.id)], [null, null]);
  });

  it('a request stays with its payment, and its receipt still opens; both go the same night, as the number said', async () => {
    const who = await verifiedCitizen(app, { first: 'Luzviminda', last: 'Halimbawa', mobile: '09175553106', barangay: 'Tawad' });
    const p = paymentRow('paid', OLD, { user_id: who.userId, account_id: who.accountId });
    const row = requestRow('Released', FILED, OLD, {
      applicant_user_id: who.userId,
      applicant_account_id: who.accountId,
      requires_payment: true,
      fee: '₱50.00',
      receipt: receiptOf(p),
    });
    await put(app, C.requests, row);
    await put(app, C.payments, { ...p, request_id: row.id, request_ref: row.reference_no });
    await setRules(app, { document_requests: 365, payments: 730 });
    assert.deepEqual(await shown('document_requests', 365), [0, 1, 1]);
    const first = await retentionSweep(app.deps);
    assert.deepEqual([first.deleted, first.kept_back['document_requests']], [{ document_requests: 0, payments: 0 }, 1]);
    const receipt = await call('GET', `/citizen/receipts/${p.ref}`, who.h);
    assert.equal(receipt.statusCode, 200, receipt.body);
    assert.deepEqual([receipt.json().residentName, receipt.json().requestReferenceNumber], ['Synthetic Resident', row.reference_no]);

    clock.set(shift(OLD, 730, -1));
    assert.deepEqual((await retentionSweep(app.deps)).deleted, { document_requests: 0, payments: 0 });
    // The number is for the next midnight, when the payment's own time is over.
    assert.deepEqual(
      [await shown('document_requests', 365), await shown('payments', 730)],
      [
        [1, 0, 0],
        [1, 0, 0],
      ],
    );
    clock.set('2028-04-26T16:00:00.000Z');
    assert.deepEqual((await retentionSweep(app.deps)).deleted, { document_requests: 1, payments: 1 });
  });

  it('a fee that was given back is not owed again once its payment is gone and the request is still there', async () => {
    await setRules(app, { payments: 365 });
    const p = paymentRow('paid', FILED);
    const row = await put(app, C.requests, requestRow('Rejected', FILED, OLD, { receipt: receiptOf(p) }));
    await put(app, C.payments, { ...p, ...refunded(p, OLD), request_id: row.id });
    const said = async () =>
      refundView(await store().repo(C.requests).require(row.id), await store().repo(C.payments).all({ request_id: row.id }));
    const before = await said();
    assert.deepEqual([before?.state, before?.amount_centavos, before?.at], ['refunded', 5000, OLD]);
    assert.deepEqual((await retentionSweep(app.deps)).deleted, { payments: 1 });
    assert.deepEqual(await said(), before);
    // And so nothing holds the request back when its own time comes.
    await setRules(app, { document_requests: 365, payments: 365 });
    assert.deepEqual((await retentionSweep(app.deps)).deleted, { document_requests: 1, payments: 0 });
  });

  it('a fee given back in part still reads as part of it once its payment is gone', async () => {
    await setRules(app, { payments: 365 });
    const p = paymentRow('paid', FILED);
    const row = await put(app, C.requests, requestRow('Released', FILED, OLD, { receipt: receiptOf(p) }));
    // As the cashier's refund of a part leaves it: still paid.
    const part = refunded(p, OLD).refunds.map((x) => ({ ...x, amount_centavos: 2000 }));
    await put(app, C.payments, { ...p, refunded_centavos: 2000, refunds: part, request_id: row.id });
    const said = async () =>
      refundView(await store().repo(C.requests).require(row.id), await store().repo(C.payments).all({ request_id: row.id }));
    const before = await said();
    assert.deepEqual([before?.state, before?.amount_centavos, before?.at], ['partial', 2000, OLD]);
    assert.deepEqual((await retentionSweep(app.deps)).deleted, { payments: 1 });
    assert.deepEqual(await said(), before);
  });

  it('help that was given stays on record without its papers, so nobody gets it twice (decided 26 Dec 2026)', async () => {
    await setRules(app, { assistance_applications: 365 });
    const account = (await store().repo(C.residentAccounts).all())[0]!;
    const wrote = {
      kind: 'tulong' as const,
      applicant_account_id: account.id,
      purpose: 'Medicine for my mother',
      form_fields: { illness: 'Private' },
      citizen_remarks: 'Private',
      admin_remarks: 'Private',
    };
    const given = await put(app, C.requests, requestRow('Released', FILED, OLD, wrote));
    const refused = await put(app, C.requests, requestRow('Rejected', FILED, OLD, wrote));
    assert.deepEqual((await retentionSweep(app.deps)).deleted, { assistance_applications: 2 });
    assert.equal(await get(C.requests, refused.id), null);
    const kept = (await get(C.requests, given.id))!;
    assert.equal(kept.cleared_at, NOW);
    assert.deepEqual(
      [kept.status, kept.type_name, kept.applicant_account_id, kept.submitted_at],
      [given.status, given.type_name, account.id, given.submitted_at],
    );
    assert.ok(!/Private|Medicine/.test(JSON.stringify(kept)), JSON.stringify(kept));
    // It isn't counted or taken again the next night.
    assert.equal((await shown('assistance_applications', 365))[0], 0);
    clock.set(shift(NOW, 1));
    assert.deepEqual((await retentionSweep(app.deps)).deleted, { assistance_applications: 0 });
    assert.equal((await get(C.requests, given.id))!.cleared_at, NOW);
  });

  it('a past record that staff imported stays its whole period from the day it came in', async () => {
    await setRules(app, { assistance_applications: 365 });
    const past = requestRow('Released', shift(NOW, -3000), shift(NOW, -2990), { kind: 'tulong', source: 'Imported' });
    await put(app, C.requests, { ...past, created_at: shift(NOW, -1) });
    assert.equal((await shown('assistance_applications', 365))[0], 0);
    assert.deepEqual((await retentionSweep(app.deps)).deleted, { assistance_applications: 0 }, 'not the night after the import');
    clock.set(shift(NOW, 364, -1));
    assert.deepEqual((await retentionSweep(app.deps)).deleted, { assistance_applications: 0 });
    clock.set(shift(NOW, 364));
    assert.deepEqual((await retentionSweep(app.deps)).deleted, { assistance_applications: 1 });
  });

  it('a long clean-up lets others go first: what was queued meanwhile goes out before its next part, and the numbers go on', async () => {
    await setRules(app, { incident_reports: 365, document_requests: 365, payments: 365 });
    for (let i = 0; i < 5; i++) await finished('incident_reports', OLD);
    for (let i = 0; i < 3; i++) {
      const p = paymentRow('paid', OLD); // never given back: its request and the payment stay
      const row = await put(app, C.requests, requestRow('Rejected', FILED, OLD, { receipt: receiptOf(p) }));
      await put(app, C.payments, { ...p, request_id: row.id });
    }
    for (let i = 0; i < 3; i++) await finished('payments', OLD);
    const { jobs, background } = app.deps;
    const order: string[] = [];
    // With no time at all each part does one thing: a unit of work, or a page of records.
    jobs.register(SWEEP_JOB, async (p) => {
      order.push('clean-up');
      await retentionSweep(app.deps, { batch: 2, stretch_ms: 0, from: (p['from'] as SweepPart | undefined) ?? null });
    });
    jobs.register('test.message', async () => {
      order.push('message');
    });
    await background.drain();
    for (let i = 0; i < 100 && !(await lastRun()).finished; i++) {
      await jobs.enqueue('test.message', {});
      clock.advance(5_000);
      await background.drain();
    }
    const r = await lastRun();
    assert.equal(r.finished, true);
    assert.ok(order.length > 10, `${order.length} parts and messages`);
    assert.deepEqual(
      order,
      order.map((_, i) => (i % 2 ? 'message' : 'clean-up')),
    );
    assert.deepEqual(r.deleted, { incident_reports: 5, document_requests: 0, payments: 3 });
    assert.deepEqual(r.kept_back, { incident_reports: 0, document_requests: 3, payments: 3 }, 'each one counted once');
    assert.deepEqual(r.skipped, ['assistance_applications', 'verification_documents', 'audit_log', 'resident_profiles']);
    assert.deepEqual(
      (await nights()).map((n) => [n.finished, n.deleted]),
      [[true, { incident_reports: 5, payments: 3 }]],
      'one line for the night, not one for each part',
    );

    // A part of a day that is over does nothing: the next day has a clean-up of its own.
    const from: SweepPart = { day: '2027-06-01', part: 2, step: 2, place: null, skipped: [], kept_back: {} };
    assert.deepEqual(await retentionSweep(app.deps, { from }), r, 'nor one of a day that is done');
    const late = await finished('payments', OLD);
    clock.advance(DAY);
    assert.deepEqual(await retentionSweep(app.deps, { from }), r);
    assert.ok(await get(C.payments, late.id));
  });

  it('what changes while it runs counts at once: a rule that now says keep, and a payment that was just given back', async () => {
    await setRules(app, { document_requests: 365, payments: 365 });
    const request = await finished('document_requests', OLD);
    const p = await put(app, C.payments, paymentRow('paid', OLD));
    const spy = newSpy();
    const found = (collection: string) => spy.calls.some((c) => c.collection === collection && c.method === 'list');
    let step = 0;
    spy.before = async () => {
      // Both times the clean-up has found the record already, and is about to delete it.
      if (step === 0 && found('requests')) {
        step = 1;
        await setRules(app, { document_requests: null, payments: 365 });
      } else if (step === 1 && found('payments')) {
        step = 2;
        await store().repo(C.payments).update(p.id, refunded(p, NOW));
      }
    };
    const r = await retentionSweep(depsWith(app, spy));
    assert.deepEqual([step, r.deleted], [2, { document_requests: 0, payments: 0 }]);
    assert.ok(await get(C.requests, request.id));
    assert.ok(await get(C.payments, p.id));
  });

  it('no payment is left without its request, also when the rule for payments changes right after the request went', async () => {
    await setRules(app, { document_requests: 365, payments: 365 });
    const p = paymentRow('paid', OLD);
    const row = await put(app, C.requests, requestRow('Released', FILED, OLD, { receipt: receiptOf(p) }));
    await put(app, C.payments, { ...p, request_id: row.id });
    const spy = newSpy();
    let changed = false;
    spy.before = async () => {
      if (changed || (await get(C.requests, row.id))) return;
      changed = true;
      await setRules(app, { document_requests: 365, payments: null });
    };
    const r = await retentionSweep(depsWith(app, spy));
    assert.deepEqual([changed, await get(C.requests, row.id), await get(C.payments, p.id)], [true, null, null]);
    assert.deepEqual([r.deleted['document_requests'], r.deleted['payments']], [1, 1]);
  });

  it('a unit that fails is undone alone, the numbers say what is gone, and the next run of that day goes on', async () => {
    await setRules(app, { incident_reports: 365, payments: 365 });
    for (let i = 0; i < 3; i++) await finished('incident_reports', OLD);
    for (let i = 0; i < 8; i++) await finished('payments', OLD);
    const spy = newSpy();
    let deletes = 0;
    // The 7th payment fails: with 3 at a time, two units are done and the third is undone.
    spy.fail = (c) => c.collection === 'payments' && c.method === 'delete' && ++deletes === 7;
    await assert.rejects(retentionSweep(depsWith(app, spy), { batch: 3 }), /injected failure on payments\.delete/);
    assert.equal(await store().repo(C.payments).count({ item: 'Synthetic item' }), 2);
    const broke = await lastRun();
    assert.deepEqual([broke.finished, broke.deleted], [false, { incident_reports: 3, payments: 6 }]);

    clock.advance(60_000);
    const r = await retentionSweep(app.deps, { batch: 3 });
    assert.deepEqual([r.finished, r.deleted], [true, { incident_reports: 3, payments: 8 }], 'one day, one set of numbers');
    assert.equal(await store().repo(C.payments).count({ item: 'Synthetic item' }), 0);

    // What broke off one day is not added to the numbers of the next.
    for (let i = 0; i < 2; i++) await finished('payments', OLD);
    deletes = 5;
    await assert.rejects(retentionSweep(depsWith(app, spy), { batch: 1 }), /injected failure/);
    assert.equal((await lastRun()).deleted['payments'], 1);
    clock.advance(DAY);
    assert.equal((await retentionSweep(app.deps)).deleted['payments'], 1);
    // The night that never finished still has its line in the audit log, once.
    assert.deepEqual(
      (await nights()).filter((n) => !n.finished).map((n) => n.deleted),
      [{ payments: 1 }],
    );
  });

  it('expires generated files in batches, and only those past retention_until', async () => {
    const files = store().repo(C.files);
    const mk = (retention_until: string | null, deleted_at: string | null = null) =>
      files.insert({ key: `test/${randomUUID()}.csv`, retention_until, deleted_at } as never);
    const past = await Promise.all([1, 2, 3, 4, 5].map((d) => mk(shift(NOW, -d))));
    const atNow = await mk(NOW);
    const future = await mk(shift(NOW, 1));
    const none = await mk(null);
    const already = await mk(shift(NOW, -1), '2027-01-01T00:00:00.000Z');
    const spy = newSpy();
    const r = await retentionSweep(depsWith(app, spy), { batch: 2 });
    assert.equal(r.files_expired, 5);
    for (const f of past) assert.equal((await files.get(f.id))!.deleted_at, NOW);
    for (const f of [atNow, future, none]) assert.equal((await files.get(f.id))!.deleted_at, null);
    assert.equal((await files.get(already.id))!.deleted_at, '2027-01-01T00:00:00.000Z', 'an already deleted file keeps its time');
    assert.ok(spy.units >= 3 + 1, 'three batches of files, then the run record');
  });

  it('the uploads of a request go with it, also the replaced ones; what another record uses moves to that record', async () => {
    await setRules(app, { document_requests: 365 });
    const who = await verifiedCitizen(app, { first: 'Pepita', last: 'Halimbawa', mobile: '09175553101', barangay: 'Tawad' });
    const mine = { applicant_user_id: who.userId, applicant_account_id: who.accountId };
    const old = requestRow('Released', FILED, OLD, mine);
    const paper = (entity = 'request') => put(app, C.files, fileRow(who.userId, FILED, { entity, entity_id: old.id }));
    const named = await paper();
    const [first, second, third] = [await paper(), await paper(), await paper()]; // the resident replaced it twice
    const shared = await paper();
    const own = await paper();
    const chatPhoto = await paper('request_chat');
    await put(app, C.requests, {
      ...old,
      attachments: [attachmentOf(named), attachmentOf(third, { replaces_file_id: second.id }), attachmentOf(shared), attachmentOf(own)],
    });
    await store().repo(C.requestChatMessages).insert({
      request_id: old.id,
      seq: 1,
      from: 'resident',
      author_label: 'Synthetic Resident',
      author_user_id: who.userId,
      body: 'Synthetic message',
      photo_file_id: chatPhoto.id,
      at: FILED,
      client_uuid: null,
    });
    const open = requestRow('Processing', NOW, null, { ...mine, attachments: [attachmentOf(shared, { reused: true })] });
    await put(app, C.requests, open);
    const document = await store().repo(C.masterFile).insert({
      account_id: who.accountId,
      user_id: who.userId,
      document_type: 'synthetic',
      label: 'Synthetic paper',
      file_id: own.id,
      origin: 'Manual',
      service_name: null,
      uploaded_at: FILED,
    });

    const r = await retentionSweep(app.deps);
    assert.deepEqual([r.deleted, r.papers_deleted], [{ document_requests: 1 }, 4]);
    for (const f of [named, first, second, third, chatPhoto]) assert.equal(await deleted(f.id), true);
    for (const [f, entity, entity_id] of [
      [shared, 'request', open.id],
      [own, 'master_file', document.id],
    ] as const) {
      const kept = (await get(C.files, f.id))!;
      assert.deepEqual([kept.deleted_at, kept.attached_to], [null, { entity, entity_id }]);
    }
    assert.equal(await store().repo(C.requestChatMessages).count({ request_id: old.id }), 0);
  });

  it('so do those of a walk-in, an ID check and an incident report; an ID photo that a later check uses stays', async () => {
    await setRules(app, { document_requests: 365, verification_documents: 30, incident_reports: 365 });
    const who = await verifiedCitizen(app, { first: 'Conchita', last: 'Halimbawa', mobile: '09175553102', barangay: 'Tawad' });
    const checks = store().repo(C.verificationSubmissions);
    const latest = (await checks.findOne({ account_id: who.accountId }))!;
    // The resident answered a question about the first check: the new one shows the same ID photo.
    const mine = { account_id: who.accountId, user_id: who.userId };
    const refused = verificationRow('Rejected', FILED, OLD, mine);
    const of = (entity: string, entity_id: string, owner = who.userId) => put(app, C.files, fileRow(owner, FILED, { entity, entity_id }));
    const idPhoto = await of('verification_submission', refused.id);
    const selfie = await of('verification_submission', refused.id);
    await put(app, C.verificationSubmissions, { ...refused, id_scan_file_id: idPhoto.id, selfie_file_id: selfie.id });
    await checks.update(latest.id, { id_scan_file_id: idPhoto.id });

    const walkIn = requestRow('Released', FILED, OLD, { source: 'Barangay Encoder', encoded_by_user_id: 'synthetic-staff' });
    const scanned = await of('request', walkIn.id, 'synthetic-staff');
    const replaced = await of('request', walkIn.id, 'synthetic-staff'); // only the file itself still says whose it was
    await put(app, C.requests, { ...walkIn, attachments: [attachmentOf(scanned)] });
    const report = incidentRow('Closed', FILED, OLD);
    const photo = await of('incident', report.id);
    await put(app, C.incidents, { ...report, photo_file_id: photo.id });

    const r = await retentionSweep(app.deps);
    assert.deepEqual([r.deleted['document_requests'], r.deleted['incident_reports'], r.papers_deleted], [1, 1, 4]);
    for (const f of [selfie, scanned, replaced, photo]) assert.equal(await deleted(f.id), true);
    const kept = (await get(C.files, idPhoto.id))!;
    assert.deepEqual([kept.deleted_at, kept.attached_to], [null, { entity: 'verification_submission', entity_id: latest.id }]);
  });

  it('an upload whose record was gone already goes only when that is certain; the others are counted', async () => {
    const lost = (entity: string, sent: string, owner = 'synthetic-user') =>
      put(app, C.files, fileRow(owner, sent, { entity, entity_id: randomUUID() }));
    await store()
      .repo(C.privacyRequests)
      .insert({
        ref: 'TST-DP-1',
        user_id: 'synthetic-left',
        account_id: 'synthetic-left',
        name: 'Synthetic Resident',
        barangay: 'Tawad',
        type: 'delete',
        details: null,
        status: 'Released',
        handled_by: 'Synthetic Staff',
        handled_by_user_id: null,
        due_at: NOW,
        history: [],
        export_file_id: null,
        erasure: { erased: {}, kept: [], profile_anonymised: true },
        completed_at: OLD,
      });
    await setRules(app, { document_requests: 365, verification_documents: 30 });
    const sure = [
      await lost('request', shift(NOW, -5), 'synthetic-left'), // the resident's deletion request was completed
      await lost('verification_submission', shift(NOW, -30)),
    ];
    const request = await lost('request', OLD); // of a document, or of a Tulong application, for which no rule is set?
    const unsure = [await lost('verification_submission', shift(NOW, -30, 1)), await lost('incident', OLD)];
    const others = [await lost('command_incident', OLD), await put(app, C.files, fileRow('synthetic-user', NOW, null))];
    const first = await retentionSweep(app.deps);
    assert.deepEqual([first.papers_deleted, first.papers_without_record], [2, 3]);
    for (const f of sure) assert.equal(await deleted(f.id), true);
    for (const f of [request, ...unsure, ...others]) assert.equal(await deleted(f.id), false);

    await setRules(app, { document_requests: 365, assistance_applications: 365, verification_documents: 60 });
    const second = await retentionSweep(app.deps);
    assert.deepEqual([second.papers_deleted, second.papers_without_record], [1, 2]);
    assert.equal(await deleted(request.id), true, 'too old under both rules');
    for (const f of [...unsure, ...others]) assert.equal(await deleted(f.id), false);
  });

  it('a completed deletion request loses what was kept for a while once its time is over, and then the profile', async () => {
    await setRules(app, { verification_documents: 30, document_requests: 365, resident_profiles: 1 });
    const who = await verifiedCitizen(app, { first: 'Teresita', last: 'Halimbawa', mobile: '09175553103', barangay: 'Tawad' });
    const row = requestRow('Released', FILED, shift(NOW, -200), { applicant_user_id: who.userId, applicant_account_id: who.accountId });
    const paper = await put(app, C.files, fileRow(who.userId, FILED, { entity: 'request', entity_id: row.id }));
    await put(app, C.requests, { ...row, attachments: [attachmentOf(paper)] });
    const read = await closeAccount(who);
    let r = await read();
    assert.deepEqual(kept(r), { verification_documents: 1, document_requests: 1, resident_profiles: 1, resident_id: 1, audit_log: 0 });
    assert.equal(r.erasure!.profile_anonymised, false);

    clock.set(shift(NOW, 31));
    assert.equal((await retentionSweep(app.deps)).profiles_cleared, 0);
    r = await read();
    assert.deepEqual(kept(r), { document_requests: 1, resident_profiles: 1, resident_id: 1, audit_log: 0 });
    assert.equal(r.erasure!.erased['verification_documents'], 1);
    const line = r.history.at(-1)!;
    assert.deepEqual(
      [line.status, line.by, line.note],
      ['Released', 'System', 'Deleted because their time was over: Verification documents (1).'],
    );
    const account = () => store().repo(C.residentAccounts).require(who.accountId);
    assert.equal((await account()).first_name, 'Teresita', 'the request that is kept names the resident');
    assert.equal(await deleted(paper.id), false);

    clock.set(shift(NOW, 165)); // a year after the request ended
    const run = await retentionSweep(app.deps);
    assert.deepEqual([run.deleted['document_requests'], run.papers_deleted, run.profiles_cleared], [1, 1, 1]);
    r = await read();
    assert.deepEqual(kept(r), { resident_id: 1, audit_log: 0 }, 'what no rule covers is still named');
    assert.deepEqual([r.erasure!.profile_anonymised, r.erasure!.erased['document_requests']], [true, 1]);
    assert.equal(
      r.history.at(-1)!.note,
      'Deleted because their time was over: Document requests (1). No request, payment, ID check or incident report of this resident is kept any more, so the profile is cleared.',
    );
    const cleared = await account();
    assert.deepEqual([cleared.first_name, cleared.last_name, cleared.email, cleared.mobile], ['Deleted', 'Resident', null, null]);
    const user = await store().repo(C.users).require(who.userId);
    assert.deepEqual([user.email, user.mobile, user.display_name], [null, null, 'Deleted resident']);
    assert.equal(await deleted(paper.id), true);

    assert.equal((await retentionSweep(app.deps)).profiles_cleared, 0);
    assert.equal((await read()).version, r.version, 'nothing more to do');
  });

  it('a request completed before the list named what no rule covers gets those lines the next night, and nothing in its history', async () => {
    await setRules(app, { resident_profiles: 1 });
    const who = await verifiedCitizen(app, { first: 'Milagros', last: 'Halimbawa', mobile: '09175553111', barangay: 'Tawad' });
    const child = { full_name: 'Synthetic Child', relationship_to_head: 'Son' };
    assert.equal((await call('POST', '/citizen/family-members', who.h, child)).statusCode, 201);
    const read = await closeAccount(who);
    const { id, erasure } = await read();
    const never = ['family_records', 'profile_changes', 'resident_id'];
    assert.deepEqual(
      erasure!.kept.map((k) => k.record),
      ['verification_documents', 'resident_profiles', ...never, 'audit_log'],
    );
    const older = { ...erasure!, kept: erasure!.kept.filter((k) => !never.includes(k.record)) };
    const old = await store().repo(C.privacyRequests).update(id, { erasure: older });

    clock.set(shift(NOW, 1));
    assert.equal((await retentionSweep(app.deps)).profiles_cleared, 0);
    const r = await read();
    assert.deepEqual(r.erasure, erasure);
    assert.deepEqual(r.history, old.history);
    clock.set(shift(NOW, 2));
    await retentionSweep(app.deps);
    assert.equal((await read()).version, r.version, 'nothing more to do');
  });

  it('a cleared profile stops neither the search at check-in nor the list of who needs help to leave', async () => {
    await setRules(app, { verification_documents: 30, resident_profiles: 1 });
    const leaves = await verifiedCitizen(app, { first: 'Rosario', last: 'Halimbawa', mobile: '09175553107', barangay: 'Tawad' });
    const other = await verifiedCitizen(app, { first: 'Consuelo', last: 'Halimbawa', mobile: '09175553108', barangay: 'Tawad' });
    for (const { h } of [leaves, other]) assert.equal((await call('GET', '/citizen/household', h)).statusCode, 200);
    const people = store().repo(C.individuals);
    const person = (await people.findOne({ account_id: leaves.accountId }))!;
    const family = (await store().repo(C.families).findOne({ head_individual_id: person.id }))!;
    const photo = await put(app, C.files, fileRow(leaves.userId, NOW, { entity: 'individual_photo', entity_id: person.id }));
    await people.update(person.id, { photo_file_id: photo.id, mobile: '09175553107', birthdate: '1988-03-15' });
    const read = await closeAccount(leaves);
    // On staging and live the sign-in itself is at Google, which this server can only refuse.
    await store()
      .repo(C.mockIdentities)
      .delete((await store().repo(C.users).require(leaves.userId)).auth_uid);
    clock.set(shift(NOW, 40));
    assert.equal((await retentionSweep(app.deps)).profiles_cleared, 1);
    assert.match((await read()).history.at(-1)!.note!, /so the profile is cleared\. Their sign-in is blocked, but Google still has/);
    const cleared = await people.require(person.id);
    assert.deepEqual(
      [cleared.first_name, cleared.last_name, cleared.mobile, cleared.birthdate, cleared.photo_file_id],
      ['Deleted', 'Resident', null, null, null],
    );
    assert.equal(await deleted(photo.id), true);

    const sa = await superAdmin();
    const office = (await store().repo(C.offices).find({ limit: 1 }))[0]!;
    /** The heads of the families the search finds, and how the list of who needs help to leave names the head of the cleared one. */
    const lists = async () => {
      const search = await call('GET', `/staff/evacuation-family-identities?office_id=${office.id}&q=Halimbawa`, sa);
      assert.equal(search.statusCode, 200, search.body);
      const help = await call('GET', '/staff/household-vulnerabilities?limit=100', sa);
      assert.equal(help.statusCode, 200, help.body);
      const families = help.json().items.flatMap((h: { families: { family_id: string; head_display_name: string }[] }) => h.families);
      return [
        search.json().items.map((f: { display: { members: { name: string }[] } }) => f.display.members[0]!.name),
        families.find((f: { family_id: string }) => f.family_id === family.id).head_display_name,
      ];
    };
    assert.deepEqual(await lists(), [['Consuelo Halimbawa'], 'Deleted Resident']);
    // An older server deleted the person record instead.
    await people.delete(person.id);
    assert.deepEqual(await lists(), [['Consuelo Halimbawa'], 'No longer on record']);
  });

  it('a relief request from the app and a payout keep the profile, and the deletion request names them', async () => {
    await setRules(app, { verification_documents: 30, resident_profiles: 1 });
    const who = await verifiedCitizen(app, { first: 'Remedios', last: 'Halimbawa', mobile: '09175553109', barangay: 'Tawad' });
    const read = await closeAccount(who);
    await store()
      .repo(C.reliefIntakes)
      .insert({ owner_user_id: who.userId } as never);
    await store()
      .repo(C.tulongPayouts)
      .insert({ request_id: randomUUID(), account_id: who.accountId } as never);
    clock.set(shift(NOW, 40));
    assert.equal((await retentionSweep(app.deps)).profiles_cleared, 0);
    const r = await read();
    assert.deepEqual(kept(r), {
      relief_accountability: 1,
      payout_accountability: 1,
      resident_profiles: 1,
      resident_id: 1,
      audit_log: 0,
    });
    assert.equal(r.erasure!.kept.find((k) => k.record === 'payout_accountability')!.label, 'Payouts of assistance');
    assert.equal((await store().repo(C.residentAccounts).require(who.accountId)).first_name, 'Remedios');
    assert.ok(!r.history.some((h) => /so the profile is cleared/.test(h.note ?? '')));
  });

  it('a new ID check gets a higher number than every one before it, also when the first ones were deleted', async () => {
    await setRules(app, { verification_documents: 30 });
    const who = await verifiedCitizen(app, { first: 'Anita', last: 'Halimbawa', mobile: '09175553110', barangay: 'Tawad' });
    const checks = store().repo(C.verificationSubmissions);
    const mine = { account_id: who.accountId, user_id: who.userId };
    await checks.update((await checks.findOne({ account_id: who.accountId }))!.id, { attempt: 3 });
    for (const attempt of [1, 2]) await put(app, C.verificationSubmissions, verificationRow('Rejected', FILED, OLD, { ...mine, attempt }));
    await retentionSweep(app.deps);
    const numbers = async () =>
      (await checks.all({ account_id: who.accountId })).map((s) => [s.attempt, s.status] as const).sort((a, b) => a[0] - b[0]);
    assert.deepEqual(await numbers(), [[3, 'Approved']]);
    const revoked = await call('POST', `/staff/residents/${who.accountId}/verification/revoke`, await superAdmin(), {
      reason: 'Synthetic test of the numbers.',
    });
    assert.equal(revoked.statusCode, 200, revoked.body);
    const again = await call('POST', '/citizen/verification', who.h, {
      id_type: 'PhilSys',
      id_scan_file_id: await uploadAs(app, who.h, 'id_scan'),
      selfie_file_id: await uploadAs(app, who.h, 'selfie'),
      terms_accepted: true,
    });
    assert.equal(again.statusCode, 201, again.body);
    assert.deepEqual(await numbers(), [
      [3, 'Revoked'],
      [4, 'Resubmitted'],
    ]);
  });

  it('a deletion request goes by the rule that counts, not by one that still waits', async () => {
    const who = await verifiedCitizen(app, { first: 'Corazon', last: 'Halimbawa', mobile: '09175553104', barangay: 'Tawad' });
    const mine = { user_id: who.userId, account_id: who.accountId };
    const report = await put(app, C.incidents, incidentRow('Closed', FILED, OLD, mine));
    const open = await put(app, C.incidents, incidentRow('New', FILED, null, mine));
    const rule = { keep_days: 365, action: 'delete', basis: 'Synthetic test rule' };
    const saved = await call('PUT', '/staff/settings/retention/incident_reports', await superAdmin(), rule);
    assert.equal(saved.statusCode, 200, saved.body);
    const read = await closeAccount(who);
    assert.equal(kept(await read())['incident_reports'], 2);
    assert.match((await read()).erasure!.kept.find((k) => k.record === 'incident_reports')!.reason, /^Retention period not set yet/);
    assert.ok(await get(C.incidents, report.id));

    clock.set(shift(NOW, 8));
    await retentionSweep(app.deps);
    assert.equal(await get(C.incidents, report.id), null);
    assert.ok(await get(C.incidents, open.id), 'an open report stays');
    const r = await read();
    assert.deepEqual([kept(r)['incident_reports'], r.erasure!.erased['incident_reports']], [1, 1]);
  });

  it('the profile of a deletion request is never cleared once the sign-in was opened again', async () => {
    await setRules(app, { verification_documents: 30, resident_profiles: 1 });
    const who = await verifiedCitizen(app, { first: 'Milagros', last: 'Halimbawa', mobile: '09175553105', barangay: 'Tawad' });
    const read = await closeAccount(who);
    const { version } = await read();
    await store().repo(C.users).update(who.userId, { disabled_at: null });
    clock.set(shift(NOW, 40));
    assert.equal((await retentionSweep(app.deps)).profiles_cleared, 0);
    assert.equal((await store().repo(C.residentAccounts).require(who.accountId)).first_name, 'Milagros');
    assert.equal((await read()).version, version);
  });
});
