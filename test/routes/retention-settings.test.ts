/**
 * Settings > Data retention (26 Dec 2026): how many records a rule would take before it is saved, the 7 days before it
 * starts, Stop, the smallest periods, and one change of one rule per save, with its old and new value in the audit log.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { retentionSweep } from '../../src/modules/retention/sweep.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';
import { incidentRow, paymentRow, put, requestRow, setRules, shift, verificationRow } from '../retention-fixtures.ts';

const NOW = '2027-06-01T08:00:00.000Z';
const BASIS = 'Synthetic LGU memo 12';
const NEVER_SET = { keep_days: null, action: 'keep', basis: null, status: 'To be set', set_by: null, set_at: null };
/** What the page reads for the payments rule when nothing waits. */
const PAYMENTS = { record: 'payments', label: 'Payments', min_days: 365, starts_at: null, previous: null };
const url = '/staff/settings/retention';

interface Rule {
  record: string;
  label: string;
  keep_days: number | null;
  action: string;
  basis: string | null;
  status: string;
  set_by: string | null;
  set_at: string | null;
  version: number;
  min_days: number | null;
  starts_at: string | null;
  previous: object | null;
}
interface Listed extends Rule {
  total: number | null;
  oldest_at: string | null;
}

describe('data retention settings', () => {
  let app: FastifyInstance;
  let clock: ManualClock;
  let call: ReturnType<typeof caller>;
  let sa: H;

  beforeEach(async () => {
    clock = new ManualClock(NOW);
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  afterEach(() => app.close());

  const save = (record: string, keep_days: number | null, over: object = {}) =>
    call('PUT', `${url}/${record}`, sa, { keep_days, action: keep_days === null ? 'keep' : 'delete', basis: BASIS, ...over });
  const due = (record: string, days: number | string) => call('GET', `${url}/${record}/due?keep_days=${days}`, sa);
  const stop = (record: string, body: object = {}) => call('POST', `${url}/${record}/stop`, sa, body);
  const items = async (): Promise<Listed[]> => (await call('GET', url, sa)).json().items;
  /** A rule as saving it answers: without the two numbers that only the list has. */
  const rule = async (record: string): Promise<Rule> => {
    const { total: _t, oldest_at: _o, ...rest } = (await items()).find((r) => r.record === record)!;
    return rest;
  };
  /** The clean-up on a later day, with a new session: the old one has ended by then. */
  const cleanUpOn = async (day: number) => {
    clock.set(shift(NOW, day));
    sa = bearer(await signIn(app, staff('sa')));
    return retentionSweep(app.deps);
  };
  /** Every notice about a rule that is going to start, with who got it. */
  const told = async () => {
    const people = new Map((await app.deps.store.repo(C.staffProfiles).all()).map((p) => [p.user_id, p.person_id]));
    const notices = (await app.deps.store.repo(C.staffNotices).all()).filter((n) => n.dedupe_key.startsWith('retention:'));
    return notices.map((n) => `${people.get(n.user_id)}: ${n.title}`).sort();
  };
  /** A counter payment settled so many days ago. Answers whether it is still there. */
  const paid = async (days: number) => {
    const { id } = await put(app, C.payments, paymentRow('paid', shift(NOW, -days)));
    return async () => (await app.deps.store.repo(C.payments).get(id)) !== null;
  };

  it('sends each rule with its smallest period, the day a waiting one starts and the rule that counts until then', async () => {
    const page = (await call('GET', url, bearer(await signIn(app, staff('viewer'))))).json();
    assert.equal(page.safe_delete, true);
    assert.equal(page.last_sweep, null);
    assert.deepEqual(Object.fromEntries(page.items.map((r: { record: string; min_days: number | null }) => [r.record, r.min_days])), {
      resident_profiles: null,
      verification_documents: 30,
      document_requests: 365,
      assistance_applications: 365,
      incident_reports: 365,
      payments: 365,
      audit_log: null,
    });
    assert.deepEqual(await rule('payments'), { ...PAYMENTS, ...NEVER_SET, version: 0 });

    const saved = await save('payments', 3650, { basis: `  ${BASIS} ` });
    assert.equal(saved.statusCode, 200, saved.body);
    const { set_by, ...rest } = saved.json();
    assert.ok(set_by);
    assert.deepEqual(rest, {
      ...PAYMENTS,
      keep_days: 3650,
      action: 'delete',
      basis: BASIS,
      status: 'Set',
      set_at: NOW,
      version: 1,
      starts_at: shift(NOW, 7),
      previous: NEVER_SET,
    });
    assert.deepEqual(await rule('payments'), saved.json());
  });

  it('the list says how many records of each kind there are, finished or not, and since when', async () => {
    const totals = async () => Object.fromEntries((await items()).map((r) => [r.record, [r.total, r.oldest_at] as const]));
    const before = await totals();
    const { store } = app.deps;
    await put(app, C.payments, paymentRow('pending', shift(NOW, -900)));
    await put(app, C.requests, requestRow('Released', shift(NOW, -800), NOW));
    await put(app, C.requests, requestRow('Processing', shift(NOW, -700), null, { kind: 'tulong' }));
    // A past record that staff imported today: it is as old as the day it was filed.
    const past = requestRow('Released', shift(NOW, -2000), shift(NOW, -1990), { kind: 'tulong', source: 'Imported' });
    await store.repo(C.requests).insert(past);
    await put(app, C.verificationSubmissions, verificationRow('Pending Review', shift(NOW, -500), null));
    await put(app, C.incidents, incidentRow('New', shift(NOW, -600), null));
    // Part of the emergency response record, which has no rule: not counted here.
    await put(app, C.incidents, incidentRow('Closed', shift(NOW, -1000), NOW, { command_managed: true }));
    const entry = { action: 'test.synthetic', entity: 'test', entity_id: 'x' };
    await store.repo(C.auditLog).insert(entry as never, { created_at: shift(NOW, -3000) });

    const more = (record: string, n: number, days: number) => [before[record]![0]! + n, shift(NOW, -days)];
    assert.deepEqual(await totals(), {
      resident_profiles: before['resident_profiles'],
      verification_documents: more('verification_documents', 1, 500),
      document_requests: more('document_requests', 1, 800),
      assistance_applications: more('assistance_applications', 2, 2000),
      incident_reports: more('incident_reports', 1, 600),
      payments: more('payments', 1, 900),
      audit_log: [null, shift(NOW, -3000)], // the log is never counted
    });
    assert.ok(before['resident_profiles']![0]! > 0);
  });

  it('a new Delete rule takes nothing for 7 days; from then on it can no longer be stopped', async () => {
    const old = await paid(400);
    await save('payments', 365);
    assert.deepEqual((await cleanUpOn(6)).deleted, {});
    assert.equal(await old(), true);
    assert.equal((await rule('payments')).starts_at, shift(NOW, 7));

    const run = await cleanUpOn(7);
    assert.deepEqual(run.deleted, { payments: 1 });
    assert.equal(await old(), false);
    const page = (await call('GET', url, sa)).json();
    assert.deepEqual(page.last_sweep, run, 'the page can say when the last clean-up ran and what it did');
    const started = await rule('payments');
    assert.deepEqual([started.keep_days, started.starts_at, started.previous, started.version], [365, null, null, 1]);
    const late = await stop('payments', { expected_version: 1 });
    assert.deepEqual([late.statusCode, late.json().error.code], [409, 'RETENTION_ALREADY_STARTED']);
  });

  it('Stop within those days takes a new rule back, and nothing is ever deleted under it', async () => {
    const old = await paid(400);
    await save('payments', 365);
    await cleanUpOn(6);
    const stale = await stop('payments', { expected_version: 0 });
    assert.deepEqual([stale.statusCode, stale.json().error.code], [409, 'VERSION_CONFLICT']);
    const stopped = await stop('payments', { expected_version: 1 });
    assert.equal(stopped.statusCode, 200, stopped.body);
    assert.deepEqual(stopped.json(), { ...PAYMENTS, ...NEVER_SET, version: 2 });
    assert.deepEqual((await cleanUpOn(60)).deleted, {});
    assert.equal(await old(), true);
  });

  it('a shorter period waits while the old one counts, and Stop brings the old one back with its name and day', async () => {
    await setRules(app, { payments: 3650 });
    const [eleven, four, two] = [await paid(4015), await paid(1500), await paid(700)]; // about so many years ago
    const answer = (r: { starts_at: string; count: number; oldest_at: string }) => [r.starts_at, r.count, r.oldest_at];
    assert.deepEqual(answer((await due('payments', 3650)).json()), [null, 1, shift(NOW, -4015)], 'this period counts already');
    assert.deepEqual(answer((await due('payments', 1095)).json()), [shift(NOW, 7), 2, shift(NOW, -4015)]);

    const before = await rule('payments');
    const saved = (await save('payments', 1095)).json();
    assert.deepEqual([saved.keep_days, saved.starts_at], [1095, shift(NOW, 7)]);
    assert.deepEqual([saved.previous.keep_days, saved.previous.set_by], [3650, 'Synthetic Staff']);
    assert.deepEqual((await cleanUpOn(1)).deleted, { payments: 1 }, 'the 10-year rule goes on');
    assert.deepEqual([await eleven(), await four(), await two()], [false, true, true]);

    assert.deepEqual((await stop('payments')).json(), { ...before, version: 3 });
    assert.deepEqual((await cleanUpOn(30)).deleted, { payments: 0 });
    assert.deepEqual([await four(), await two()], [true, true]);
  });

  it('a longer period, or keep, counts at once', async () => {
    await setRules(app, { payments: 365 });
    const old = await paid(700);
    const longer = (await save('payments', 1095)).json();
    assert.deepEqual([longer.keep_days, longer.starts_at, longer.previous], [1095, null, null]);
    assert.deepEqual((await cleanUpOn(1)).deleted, { payments: 0 });
    const keep = (await save('payments', null)).json();
    assert.deepEqual([keep.action, keep.keep_days, keep.starts_at, keep.version], ['keep', null, null, 3]);
    assert.deepEqual((await cleanUpOn(400)).deleted, {}, 'the 3 years are over, but it is kept now');
    assert.equal(await old(), true);
  });

  it('everybody else who may stop a new Delete rule is told of it, and again the day before it starts, once each', async () => {
    const profiles = app.deps.store.repo(C.staffProfiles);
    await profiles.update((await profiles.findOne({ person_id: 'mdrrmo-head' }))!.id, { super_admin: true });
    const { tabs } = (await call('GET', '/staff/users/editor1', sa)).json().person;
    const settings = { subs: ['data-retention'], items: { 'Data retention': ['View', 'Edit'] } };
    const grant = await call('PUT', '/staff/users/editor1/grants', sa, { tabs: { ...tabs, settings } });
    assert.equal(grant.statusCode, 200, grant.body);
    for (const days of [100, 400, 800]) await paid(days);
    await save('payments', 365);
    await app.deps.background.drain();
    const set = 'From 8 Jun 2027 on, payments older than 1 year are deleted';
    const others = ['editor1', 'mdrrmo-head'].map((who) => `${who}: ${set}`);
    assert.deepEqual(await told(), others, 'not the person who saved it: they read it on the page');
    const [notice] = (await app.deps.store.repo(C.staffNotices).all()).filter((n) => n.title === set);
    assert.match(notice!.detail, /^As of today that is 2, and later each one when its time is over\. Until it starts, it can be stopped/);
    assert.deepEqual([notice!.category, notice!.level, notice!.link], ['system', 'warning', '/settings/data-retention']);

    for (const day of [1, 3, 5]) {
      clock.set(shift(NOW, day));
      await app.deps.background.drain();
    }
    assert.deepEqual(await told(), others, 'every clean-up asks, and nobody is told twice');
    for (const hours of [0, 1]) {
      clock.set(shift(NOW, 6, hours * 3600_000));
      await app.deps.background.drain();
    }
    const again = ['editor1', 'mdrrmo-head', 'sa'].map(
      (who) => `${who}: Reminder: from 8 Jun 2027 on, payments older than 1 year are deleted`,
    );
    assert.deepEqual(await told(), [...others, ...again].sort());
  });

  it('a rule of the server before this one: its first clean-up tells them all; one that was stopped gets no reminder', async () => {
    await setRules(app, { payments: 365 }, { before: true });
    await app.deps.background.drain();
    const first = ['sa: From 8 Jun 2027 on, payments older than 1 year are deleted'];
    assert.deepEqual(await told(), first);
    assert.equal((await stop('payments')).statusCode, 200);
    clock.set(shift(NOW, 6));
    await app.deps.background.drain();
    assert.deepEqual(await told(), first);
  });

  it('a notice says a period as the settings page does: 1096 days are 3 years, and 90 days stay days', async () => {
    await setRules(app, { payments: 1096, document_requests: 366, incident_reports: 400, verification_documents: 90 }, { before: true });
    await app.deps.background.drain();
    assert.deepEqual(
      await told(),
      [
        'document requests older than 1 year',
        'incident reports older than 400 days',
        'payments older than 3 years',
        'verification documents older than 90 days',
      ].map((what) => `sa: From 8 Jun 2027 on, ${what} are deleted`),
    );
  });

  it('refuses a period that is too short, a rule without its basis, and deleting the audit log', async () => {
    const said = (r: Awaited<ReturnType<typeof call>>) => {
      const { code, message, details } = r.json().error;
      return [r.statusCode, code, details?.field, message];
    };
    const year = [400, 'RETENTION_PERIOD_TOO_SHORT', 'keep_days', 'Keep payments for at least 1 year.'];
    assert.deepEqual(said(await save('payments', 364)), year);
    assert.deepEqual(said(await due('payments', 364)), year);
    assert.equal((await due('payments', 364)).json().error.details.min_days, 365);
    assert.equal(said(await save('verification_documents', 29)).at(-1), 'Keep verification documents for at least 30 days.');
    assert.deepEqual(said(await save('payments', null, { action: 'delete' })).slice(0, 3), [400, 'VALIDATION_FAILED', 'keep_days']);
    assert.deepEqual(said(await save('payments', 3650, { basis: ' x ' })).slice(0, 3), [400, 'BASIS_REQUIRED', 'basis']);
    assert.deepEqual(said(await save('audit_log', 3650)).slice(0, 3), [400, 'RETENTION_NOT_DELETED', 'action']);
    for (const r of [await save('selfies', 3650), await due('selfies', 3650), await stop('selfies')])
      assert.deepEqual(said(r).slice(0, 2), [404, 'NOT_FOUND']);
    for (const days of ['x', 0, 1.5]) assert.equal((await due('payments', days)).statusCode, 400, String(days));
    assert.equal((await stop('payments')).json().error.code, 'RETENTION_ALREADY_STARTED', 'nothing waits');
    const saved = await app.deps.store.repo(C.systemSettings).findOne({ key: 'retention' });
    assert.deepEqual(saved?.value ?? {}, {}, 'nothing was saved');

    sa = bearer(await signIn(app, staff('viewer')));
    for (const r of [await save('payments', 3650), await due('payments', 3650), await stop('payments')]) assert.equal(r.statusCode, 403);
  });

  it('a profile goes only with a deletion request and an audit entry never: the number is 0', async () => {
    assert.equal((await save('resident_profiles', 1)).statusCode, 200, 'no smallest period');
    for (const [record, starts_at] of [
      ['resident_profiles', shift(NOW, 7)],
      ['audit_log', null],
    ] as const)
      assert.deepEqual((await due(record, 1)).json(), {
        record,
        keep_days: 1,
        starts_at,
        count: 0,
        oldest_at: null,
        kept_back: 0,
        kept_for_payment: 0,
      });
  });

  it('archive never did anything: an older portal can still save it, and it reads and counts as keep', async () => {
    const old = await paid(4000);
    const saved = await save('payments', 365, { action: 'archive' });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual([saved.json().action, saved.json().keep_days, saved.json().starts_at], ['keep', null, null]);
    assert.deepEqual((await cleanUpOn(60)).deleted, {});

    // The same for one that was stored by the server before this one.
    const settings = app.deps.store.repo(C.systemSettings);
    const stored = { ...PAYMENTS, keep_days: 365, action: 'archive', basis: BASIS, status: 'Set', set_by: 'Synthetic Staff', set_at: NOW };
    await settings.update((await settings.findOne({ key: 'retention' }))!.id, { value: { payments: stored } });
    const read = await rule('payments');
    assert.deepEqual([read.action, read.keep_days, read.basis, read.starts_at, read.version], ['keep', null, BASIS, null, 1]);
    assert.deepEqual((await cleanUpOn(120)).deleted, {});
    assert.equal(await old(), true);
  });

  it('two rules saved in the same moment are both kept; of two changes to one rule the second is refused', async () => {
    const both = await Promise.all([
      save('payments', 3650, { expected_version: 0 }),
      save('incident_reports', 1825, { expected_version: 0 }),
    ]);
    assert.deepEqual(
      both.map((r) => r.statusCode),
      [200, 200],
    );
    assert.deepEqual([(await rule('payments')).keep_days, (await rule('incident_reports')).keep_days], [3650, 1825]);

    const race = await Promise.all([save('payments', 1825, { expected_version: 1 }), save('payments', 2000, { expected_version: 1 })]);
    assert.deepEqual(race.map((r) => r.statusCode).sort(), [200, 409]);
    const won = race.find((r) => r.statusCode === 200)!;
    const lost = race.find((r) => r.statusCode === 409)!;
    assert.equal(lost.json().error.code, 'VERSION_CONFLICT');
    assert.deepEqual(await rule('payments'), won.json());
  });

  it('the audit log has the old and the new value of that one rule, and no line when nothing changed', async () => {
    const lines = async () =>
      (await app.deps.store.repo(C.auditLog).all({ entity_id: 'retention:payments' })).map((a) => [a.action, a.before, a.after]);
    const never = { action: null, keep_days: null, basis: null, starts_at: null };
    const first = { action: 'delete', keep_days: 3650, basis: BASIS, starts_at: shift(NOW, 7) };
    await save('payments', 3650);
    const same = await save('payments', 3650, { expected_version: 1 });
    assert.deepEqual([same.statusCode, same.json().version], [200, 1]);
    assert.deepEqual(await lines(), [['settings.retention.update', never, first]]);

    await cleanUpOn(8);
    await save('payments', 1095);
    clock.advance(1000);
    await stop('payments');
    const running = { ...first, starts_at: null };
    const shorter = { ...first, keep_days: 1095, starts_at: shift(NOW, 15) };
    assert.deepEqual((await lines()).slice(1), [
      ['settings.retention.update', running, shorter],
      ['settings.retention.stop', shorter, running],
    ]);
  });
});
