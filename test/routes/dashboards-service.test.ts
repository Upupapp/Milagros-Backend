// Dashboards DB-20, DB-21, Q-48/Q-58, Q-49: Dokyu and Tulong overview figures from each request's own history, the
// staff-entered processing days and programme budgets. Hand-computed synthetic fixtures; no real people.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C, type RequestRow } from '../../src/data/collections.ts';
import { isOverdue, spread, stays, workingDaysBetween } from '../../src/modules/overview/service-analytics.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

type Clock = { set(iso: string): void };
const Z = (d: string, h = 1) => `${d}T${String(h).padStart(2, '0')}:00:00.000Z`;

describe('Dashboards: service analytics (DB-20, DB-21)', () => {
  it('working days count Mon–Fri after the first day; same day is 0', () => {
    assert.equal(workingDaysBetween('2026-10-16', '2026-10-16'), 0);
    assert.equal(workingDaysBetween('2026-10-16', '2026-10-19'), 1, 'Fri → Mon');
    assert.equal(workingDaysBetween('2026-10-12', '2026-10-16'), 4);
    assert.equal(workingDaysBetween('2026-10-01', '2026-10-16'), 11);
    assert.equal(workingDaysBetween('2026-10-17', '2026-10-18'), 0, 'Sat → Sun');
    assert.equal(workingDaysBetween('2026-01-01', '2026-12-31'), 260);
    assert.deepEqual(spread([1, 2, 1]), { n: 3, median: 1, p90: 2 });
    assert.deepEqual(spread([]), { n: 0, median: null, p90: null });
    assert.deepEqual(
      stays({
        status_history: [
          { status: 'Submitted', at: Z('2026-10-12') },
          { status: 'Approved', at: Z('2026-10-13') },
        ],
      } as never),
      [{ status: 'Submitted', start: Z('2026-10-12'), end: Z('2026-10-13') }],
    );
    assert.equal(isOverdue({ submitted_at: Z('2026-10-01'), status: 'Submitted' }, 2, '2026-10-16'), true);
    assert.equal(isOverdue({ submitted_at: Z('2026-10-01'), status: 'Released' }, 2, '2026-10-16'), false, 'closed is never overdue');
    assert.equal(isOverdue({ submitted_at: Z('2026-10-01'), status: 'Submitted' }, null, '2026-10-16'), false, 'no target, no overdue');
  });

  describe('over HTTP', () => {
    let app: FastifyInstance;
    let call: ReturnType<typeof caller>;
    let sa: H;
    beforeEach(async () => {
      app = await buildDemoApp({ SEED_DEMO_REQUESTS: 'true' });
      call = caller(app);
      (app.deps.clock as unknown as Clock).set('2026-10-16T02:00:00.000Z');
      sa = bearer(await signIn(app, staff('sa')));
    });
    afterEach(() => app.close());
    const get = async (path: string, h: H, status = 200) => {
      const r = await call('GET', path, h);
      assert.equal(r.statusCode, status, r.body);
      return r.json();
    };

    /** Replaces every request of `kind` with synthetic ones built from a seeded template, each with an exact history. */
    async function fixture(kind: 'dokyu' | 'tulong', specs: Array<{ submitted: string; steps: Array<[string, string]> }>) {
      const repo = app.deps.store.repo(C.requests);
      const all = await repo.find({});
      const tpl = all.find((r) => r.kind === kind)!;
      assert.ok(tpl, `a seeded ${kind} request to copy`);
      for (const r of all.filter((x) => x.kind === kind)) await repo.delete(r.id);
      const { id: _i, version: _v, created_at: _c, updated_at: _u, ...base } = tpl;
      const rows: RequestRow[] = [];
      for (const [i, s] of specs.entries()) {
        const history = [
          { status: 'Submitted', at: s.submitted, remarks: null, actor: 'Synthetic', by_user_id: null },
          ...s.steps.map(([status, at]) => ({ status, at, remarks: null, actor: 'Synthetic', by_user_id: null })),
        ];
        rows.push(
          await repo.insert({
            ...base,
            client_uuid: randomUUID(),
            reference_no: `SYN-${kind}-${i}-${randomUUID().slice(0, 6)}`,
            status: history.at(-1)!.status,
            status_history: history,
            submitted_at: s.submitted,
            flagged_requirements: [],
            release: null,
            appeal: null,
          }),
        );
      }
      return { tpl, rows };
    }
    // The Dokyu fixture: range Mon 12 – Fri 16 Oct 2026 (clock Fri 16, 10:00 Manila).
    const DOKYU = [
      {
        submitted: Z('2026-10-12'),
        steps: [
          ['Under Verification', Z('2026-10-12', 3)],
          ['Approved', Z('2026-10-13')],
          ['Mark to Release', Z('2026-10-13', 5)],
          ['Released', Z('2026-10-14')],
        ],
      },
      {
        submitted: Z('2026-10-12'),
        steps: [
          ['Under Verification', Z('2026-10-13')],
          ['Approved', Z('2026-10-14')],
          ['Mark to Release', Z('2026-10-15')],
          ['Released', Z('2026-10-16')],
        ],
      },
      { submitted: Z('2026-10-14'), steps: [['Rejected', Z('2026-10-15')]] },
      { submitted: Z('2026-10-15'), steps: [] },
      { submitted: Z('2026-10-01'), steps: [['Under Verification', Z('2026-10-02')]] },
    ] as Array<{ submitted: string; steps: Array<[string, string]> }>;

    it('dokyu: every figure matches the hand-computed fixture and the request queue totals', async () => {
      const { tpl } = await fixture('dokyu', DOKYU);
      const q = '/staff/service-analytics?kind=dokyu&from=2026-10-12&to=2026-10-16';
      const before = await get(q, sa);
      assert.equal(before.queue.data.within_published_time, null, 'no target yet');
      assert.equal(before.queue.data.overdue_open, null);
      assert.equal(
        before.queue.data.services.find((s: { service_key: string }) => s.service_key === tpl.service_key).target_working_days,
        null,
      );
      const t = await call('PUT', `/staff/services/${tpl.service_key}/processing-days`, sa, { processing_days_max: 2 });
      assert.equal(t.statusCode, 200, t.body);
      const body = await get(`${q}&compare=previous`, sa);
      assert.equal(body.contract, 'service-analytics-v1');
      const d = body.queue.data;
      assert.equal(d.filed_in_range, 4);
      assert.deepEqual(d.decided_in_range, { total: 3, approved: 2, rejected: 1 });
      assert.deepEqual([d.time_to_decide.n, d.time_to_decide.median_days, d.time_to_decide.p90_days], [3, 1, 2]);
      assert.equal(d.released_in_range, 2);
      assert.deepEqual(
        [d.turnaround.n, d.turnaround.median_days, d.turnaround.p90_days, d.turnaround.median_working_days, d.turnaround.p90_working_days],
        [2, 2, 4, 2, 4],
      );
      assert.equal(d.turnaround.distribution_working_days.find((b: { working_days: string }) => b.working_days === '2').count, 1);
      assert.equal(d.turnaround.distribution_working_days.find((b: { working_days: string }) => b.working_days === '4').count, 1);
      assert.deepEqual(
        d.within_published_time,
        { basis: 'submitted_to_mark_to_release', n: 2, count: 1, services_with_target: 1 },
        'measured to Mark to Release: 1 and 3 working days against 2 (QA1-05)',
      );
      assert.equal(d.ready_in_range, 2);
      assert.deepEqual([d.to_ready.n, d.to_ready.median_working_days], [2, 1]);
      assert.deepEqual(d.filed_by_status, { Released: 2, Rejected: 1, Submitted: 1 });
      assert.deepEqual([d.awaiting_release.total, d.awaiting_release.items.length], [0, 0]);
      assert.equal(body.compare.blocks.queue.data['turnaround.n'], 0);
      assert.equal(body.compare.blocks.queue.data['time_to_decide.n'], 0);
      assert.equal(d.open, 2);
      assert.equal(d.overdue_open, 1, 'filed 1 Oct, 11 working days against 2');
      assert.deepEqual(d.by_status, { Released: 2, Rejected: 1, Submitted: 1, 'Under Verification': 1 });
      const stage = (s: string) => d.stages.find((x: { status: string }) => x.status === s);
      assert.equal(stage('Submitted').days_in_stage.n, 3, 'stays that ended in range');
      assert.equal(stage('Under Verification').days_in_stage.n, 2);
      assert.equal(stage('Under Verification').oldest.since, Z('2026-10-02'));
      assert.equal(stage('Submitted').oldest.days_waiting, 1);
      assert.equal(stage('Submitted').oldest.hours_waiting, 25);
      const svc = d.services.find((s: { service_key: string }) => s.service_key === tpl.service_key);
      assert.deepEqual(
        [svc.open, svc.released_in_range, svc.median_working_days, svc.target_working_days, svc.overdue_open],
        [2, 2, 2, 2, 1],
      );
      assert.deepEqual(svc.within_target, { n: 2, count: 1 });
      assert.equal(d.working_days_note, 'weekends_excluded_holidays_not_counted');
      // Figure = list: each status count and the open total equal GET /staff/requests.
      for (const [status, count] of Object.entries(d.by_status))
        assert.equal((await get(`/staff/requests?kind=dokyu&status=${encodeURIComponent(status)}`, sa)).total, count, status);
      assert.equal((await get('/staff/requests?kind=dokyu', sa)).total, d.open);
      // Previous period (5–9 Oct): E was filed earlier still, so nothing.
      assert.deepEqual(body.compare.range, { from: '2026-10-07', to: '2026-10-11' });
      assert.equal(body.compare.blocks.queue.data.filed_in_range, 0);
      assert.equal(body.compare.blocks.queue.data['decided_in_range.total'], 0);
      assert.equal(body.pickup.data.waiting, 0);
      assert.equal(body.test_data, true);
      assert.ok(body.not_available.some((x: { metric: string }) => x.metric === 'holidays'));
    });

    it('dokyu fees: paid in range net of refunds, equal to the Transactions list, marked as test payments', async () => {
      const { rows } = await fixture('dokyu', DOKYU);
      const repo = app.deps.store.repo(C.payments);
      for (const p of await repo.find({})) await repo.delete(p.id);
      const tpl = rows[0]!;
      const pay = (i: number, amount: number, refunded: number, at: string) =>
        repo.insert({
          ref: `SYN-PAY-${i}-${randomUUID().slice(0, 6)}`,
          request_id: rows[i]!.id,
          request_ref: rows[i]!.reference_no,
          user_id: null,
          account_id: tpl.applicant_account_id!,
          barangay: tpl.barangay,
          barangay_id: tpl.barangay_id,
          item: tpl.item,
          amount_centavos: amount,
          currency: 'PHP',
          method: 'GCash',
          provider: 'mock',
          provider_ref: randomUUID(),
          checkout_url: null,
          expires_at: null,
          status: refunded ? 'refunded' : 'paid',
          paid_at: at,
          recorded_by_user_id: null,
          refunded_centavos: refunded,
          refunds: [],
          reconciliation_id: null,
          events: [],
        });
      await pay(0, 50_000, 10_000, Z('2026-10-13'));
      await pay(1, 30_000, 0, Z('2026-10-14'));
      await pay(2, 99_000, 0, Z('2026-09-01'));
      const r = await get('/staff/service-analytics?kind=dokyu&from=2026-10-12&to=2026-10-16', sa);
      assert.deepEqual(r.fees.data, {
        basis: 'paid_at',
        authority: 'test_payments',
        payments: 2,
        gross_centavos: 80_000,
        refunded_centavos: 10_000,
        net_centavos: 70_000,
      });
      assert.ok(r.test_data_reasons.includes('MOCK_PAYMENTS'));
      // The Transactions list for the same days holds the same payments.
      let listed = 0;
      for (const d of ['2026-10-12', '2026-10-13', '2026-10-14', '2026-10-15', '2026-10-16'])
        listed += (await get(`/staff/payments?date=${d}`, sa)).items.filter((p: { status: string }) =>
          ['paid', 'refunded'].includes(p.status),
        ).length;
      assert.equal(listed, r.fees.data.payments);
      assert.equal(r.cash, undefined, 'Tulong blocks are not on the Dokyu reply');
    });

    it('per-role gates: each block is denied without its sub, never 0; no tab is 403', async () => {
      await fixture('dokyu', DOKYU);
      // A Dokyu queue role without Payments: fees denied, queue available.
      await call('PUT', '/staff/users/viewer/grants', sa, {
        scope: 'lgu',
        tabs: { dokyu: { subs: ['request-queue'], items: { 'Barangay Clearance': ['View'] } } },
      });
      const v = await get('/staff/service-analytics?kind=dokyu&from=2026-10-12&to=2026-10-16', bearer(await signIn(app, staff('viewer'))));
      assert.equal(v.queue.status, 'available');
      assert.equal(v.fees.status, 'denied');
      assert.equal(v.fees.data, null);
      assert.equal(v.pickup.status, 'denied');
      // Items scope: the queue counts only the items the person can View, as the queue does.
      assert.equal(v.queue.data.open, (await get('/staff/requests?kind=dokyu', bearer(await signIn(app, staff('viewer'))))).total);
      assert.equal((await call('GET', '/staff/service-analytics?kind=tulong', bearer(await signIn(app, staff('viewer'))))).statusCode, 403);
      assert.equal((await call('GET', '/staff/service-analytics?kind=dokyu&from=2026-02-31', sa)).statusCode, 400);
      assert.equal((await call('GET', '/staff/service-analytics?kind=other', sa)).statusCode, 400);
    });

    it('tulong: cash released from Cash payouts, classes per person, and an optional budget with remaining', async () => {
      const { tpl, rows } = await fixture('tulong', [
        {
          submitted: Z('2026-10-12'),
          steps: [
            ['Under Verification', Z('2026-10-12', 3)],
            ['Approved', Z('2026-10-13')],
            ['Mark to Release', Z('2026-10-14')],
            ['Released', Z('2026-10-15')],
          ],
        },
        {
          submitted: Z('2026-10-13'),
          steps: [
            ['Under Verification', Z('2026-10-13', 3)],
            ['Approved', Z('2026-10-14')],
          ],
        },
      ]);
      const payouts = app.deps.store.repo(C.tulongPayouts);
      for (const p of await payouts.find({})) await payouts.delete(p.id);
      const pay = (form: 'Cash' | 'Goods', amount: number | null, at: string) =>
        payouts.insert({
          request_id: randomUUID(),
          request_ref: rows[0]!.reference_no + form + at,
          service_key: tpl.service_key,
          item: tpl.item,
          barangay: tpl.barangay,
          barangay_id: tpl.barangay_id,
          account_id: tpl.applicant_account_id,
          user_id: tpl.applicant_user_id,
          form,
          amount_centavos: amount,
          description: null,
          released_to: 'Synthetic',
          method: 'id_checked',
          by: 'Synthetic',
          by_user_id: 'x',
          paid_at: at,
        });
      await pay('Cash', 250_000, Z('2026-10-15'));
      await pay('Goods', null, Z('2026-10-15'));
      await pay('Cash', 100_000, Z('2026-09-01'));
      const ind = await app.deps.store.repo(C.individuals).findOne({ account_id: tpl.applicant_account_id! });
      assert.ok(ind, 'the applicant has a profile');
      await app.deps.store
        .repo(C.individuals)
        .update(ind!.id, { is_senior_citizen: true, is_pwd: true, is_solo_parent: false, is_four_ps_beneficiary: false });
      const q = '/staff/service-analytics?kind=tulong&from=2026-10-12&to=2026-10-16';
      const none = await get(q, sa);
      const prog = (b: { data: { programmes: Array<{ service_key: string }> } }) =>
        b.data.programmes.find((p) => p.service_key === tpl.service_key) as unknown as {
          budget: null | Record<string, unknown>;
          reason: string | null;
        };
      assert.deepEqual([prog(none.budgets).budget, prog(none.budgets).reason], [null, 'NO_BUDGET_ENTERED']);
      const b = await call('PUT', `/staff/tulong-programmes/${tpl.service_key}/budget`, sa, {
        period_from: '2026-01-01',
        period_to: '2026-12-31',
        amount_centavos: 1_000_000,
      });
      assert.equal(b.statusCode, 200, b.body);
      assert.equal(
        (
          await call('PUT', `/staff/tulong-programmes/${tpl.service_key}/budget`, sa, {
            period_from: '2026-06-01',
            period_to: '2027-05-31',
            amount_centavos: 5,
          })
        ).statusCode,
        409,
        'overlap',
      );
      const body = await get(q, sa);
      assert.deepEqual(
        { ...body.cash.data, basis: undefined },
        {
          basis: undefined,
          cash_released_centavos: 250_000,
          cash_payouts: 1,
          cash_payouts_without_amount: 0,
          goods_payouts: 1,
          service_payouts: 0,
        },
      );
      const budget = prog(body.budgets).budget!;
      assert.equal(budget['amount_centavos'], 1_000_000);
      assert.equal(budget['cash_released_centavos'], 350_000, 'cash released in the budget period (Sep and Oct)');
      assert.equal(budget['remaining_centavos'], 650_000);
      assert.equal(budget['set_aside_centavos'], null);
      assert.equal(budget['set_aside_reason'], 'APPROVED_AMOUNTS_NOT_STORED');
      assert.equal(body.classes.data.approved_applicants, 1, 'both approvals are by the same applicant: one person');
      assert.deepEqual(body.classes.data.by_class, {
        'Senior Citizen': 1,
        'Person with Disability (PWD)': 1,
        'Solo Parent': 0,
        '4Ps Beneficiary': 0,
      });
      assert.equal(body.classes.data.note, 'a_person_may_be_in_more_than_one');
      assert.equal(body.queue.data.decided_in_range.approved, 2);
      assert.equal(body.queue.data.released_in_range, 1);
      assert.equal(body.fees, undefined);
      // Audited, and only a programme manager may set it (Q-57).
      const audit = await app.deps.store.repo(C.auditLog).find({ where: { action: 'tulong.budget_set' } });
      assert.equal(audit.length, 1);
      await call('PUT', '/staff/users/viewer/grants', sa, {
        scope: 'lgu',
        tabs: { tulong: { subs: ['programs'], items: { [tpl.item]: ['View'] } } },
      });
      const viewer = bearer(await signIn(app, staff('viewer')));
      const refused = await call('PUT', `/staff/tulong-programmes/${tpl.service_key}/budget`, viewer, {
        period_from: '2027-06-01',
        period_to: '2027-12-31',
        amount_centavos: 1,
      });
      assert.equal(refused.statusCode, 403);
      assert.equal(refused.json().error.code, 'NOT_A_SERVICE_MANAGER');
      assert.equal(
        (await call('PUT', `/staff/services/${tpl.service_key}/processing-days`, viewer, { processing_days_max: 3 })).statusCode,
        403,
      );
      const listed = await get(`/staff/tulong-programmes/${tpl.service_key}/budgets`, viewer);
      assert.equal(listed.items.length, 1);
      const removed = await call('DELETE', `/staff/tulong-programmes/${tpl.service_key}/budget?period_from=2026-01-01`, sa);
      assert.equal(removed.statusCode, 200, removed.body);
      assert.equal((await app.deps.store.repo(C.auditLog).find({ where: { action: 'tulong.budget_removed' } })).length, 1);
    });
  });
});
