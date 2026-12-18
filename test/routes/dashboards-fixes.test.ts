// Dashboards fix round (QA-1, QA-2, FE/UX requests): no silent truncation, the interim owner rules, and the additions.
// Synthetic records only, written into the in-memory store of each test app.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C, type RequestRow } from '../../src/data/collections.ts';
import { trendOf } from '../../src/modules/overview/service-analytics.ts';
import { parseConfig } from '../../src/config/env.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';
import { commandFixture } from '../command-fixtures.ts';

type Clock = { set(iso: string): void };
const Z = (d: string, h = 1) => `${d}T${String(h).padStart(2, '0')}:00:00.000Z`;

describe('Dashboards fix round', () => {
  it('TEST_DATA_LABELS=hidden drops the test data flag on a demo staging server, and production refuses it', async () => {
    const app = await buildDemoApp({ TEST_DATA_LABELS: 'hidden' });
    try {
      const sa = bearer(await signIn(app, staff('sa')));
      const d = (await caller(app)('GET', '/staff/dashboard', sa)).json();
      assert.equal(d.test_data, false);
      assert.deepEqual(d.test_data_reasons, []);
      const p = await caller(app)('GET', '/staff/payment-analytics', sa);
      if (p.statusCode === 200) assert.equal(p.json().test_payments_only, true, 'the payments notice stays');
    } finally {
      await app.close();
    }
    assert.throws(() => parseConfig({ NODE_ENV: 'production', TEST_DATA_LABELS: 'hidden' }), /TEST_DATA_LABELS/);
  });

  it('QA1-17: trends are weekly above 92 days', () => {
    assert.equal(trendOf({ from: '2026-01-01', to: '2026-03-31', basis: '' }, []).bucket, 'day');
    const w = trendOf({ from: '2025-11-11', to: '2026-11-11', basis: '' }, [Z('2026-11-10')]);
    assert.equal(w.bucket, 'week');
    assert.equal(
      w.points.reduce((s, p) => s + p.count, 0),
      1,
    );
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
    const get = async (path: string, h: H = sa, status = 200) => {
      const r = await call('GET', path, h);
      assert.equal(r.statusCode, status, r.body);
      return r.json();
    };
    async function requests(kind: 'dokyu' | 'tulong', specs: Array<{ submitted: string; steps: Array<[string, string]> }>) {
      const repo = app.deps.store.repo(C.requests);
      const all = await repo.find({});
      const tpl = all.find((r) => r.kind === kind)!;
      for (const r of all.filter((x) => x.kind === kind)) await repo.delete(r.id);
      const { id: _i, version: _v, created_at: _c, updated_at: _u, ...base } = tpl;
      const rows: RequestRow[] = [];
      for (const s of specs) {
        const history = [
          { status: 'Submitted', at: s.submitted, remarks: null, actor: 'Synthetic', by_user_id: null },
          ...s.steps.map(([status, at]) => ({ status, at, remarks: null, actor: 'Synthetic', by_user_id: null })),
        ];
        rows.push(
          await repo.insert({
            ...base,
            client_uuid: randomUUID(),
            reference_no: `SYN-${randomUUID().slice(0, 8)}`,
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

    it('QA1-05: Mark to Release is never overdue and ranks as pickup; QA2-09: overdue candidates carry the target; QA2-16: test_data', async () => {
      const { tpl, rows } = await requests('dokyu', [
        { submitted: Z('2026-10-01'), steps: [['Under Verification', Z('2026-10-02')]] },
        {
          submitted: Z('2026-10-01'),
          steps: [
            ['Under Verification', Z('2026-10-02')],
            ['Approved', Z('2026-10-05')],
            ['Mark to Release', Z('2026-10-06')],
          ],
        },
      ]);
      await call('PUT', `/staff/services/${tpl.service_key}/processing-days`, sa, { processing_days_max: 2 });
      const a = await get('/staff/service-analytics?kind=dokyu&from=2026-10-01&to=2026-10-16');
      assert.equal(a.queue.data.overdue_open, 1, 'only the request still being processed');
      assert.equal(a.queue.data.services.find((s: { service_key: string }) => s.service_key === tpl.service_key).overdue_open, 1);
      assert.deepEqual(a.queue.data.within_published_time, {
        basis: 'submitted_to_mark_to_release',
        n: 1,
        count: 0,
        services_with_target: 1,
      });
      assert.equal(a.queue.data.awaiting_release.total, 1);
      const d = await get('/staff/dashboard');
      const late = d.urgent.candidates.find((c: { category: string }) => c.category === 'overdue');
      assert.equal(late.id, rows[0]!.id);
      assert.deepEqual([late.target_working_days, late.working_days_waiting], [2, 11]);
      assert.equal(d.urgent.candidates.find((c: { id: string }) => c.id === rows[1]!.id).category, 'pickup');
      assert.equal(d.requests.dokyu.overdue.count, 1);
      assert.equal(d.test_data, true);
      // {n: 0} when a target exists but nothing became ready in the range.
      const none = await get('/staff/service-analytics?kind=dokyu&from=2026-10-14&to=2026-10-16');
      assert.deepEqual(none.queue.data.within_published_time, {
        basis: 'submitted_to_mark_to_release',
        n: 0,
        count: 0,
        services_with_target: 1,
      });
    });

    it("QA1-07: an unknown service is 400, one outside the person's items 403; QA1-20: a Draft never reaches the banner", async () => {
      assert.equal((await call('GET', '/staff/service-analytics?kind=dokyu&service_key=no_such_service', sa)).statusCode, 400);
      assert.equal((await call('GET', '/staff/service-analytics?kind=dokyu&service_key=tulong_medical', sa)).statusCode, 400, 'wrong kind');
      const cedula = (await app.deps.store.repo(C.services).findOne({ key: 'dokyu_cedula' }))!;
      await call('PUT', '/staff/users/viewer/grants', sa, {
        scope: 'lgu',
        tabs: {
          dashboard: { subs: ['overview'], items: { Overview: ['View'] } },
          dokyu: { subs: ['request-queue'], items: { 'Barangay Clearance': ['View'] } },
        },
      });
      const viewer = bearer(await signIn(app, staff('viewer')));
      const r = await call('GET', `/staff/service-analytics?kind=dokyu&service_key=${cedula.key}`, viewer);
      assert.equal(r.statusCode, 403);
      assert.equal(r.json().error.code, 'OUT_OF_SCOPE');
      const clearance = (await app.deps.store.repo(C.services).find({ where: { kind: 'dokyu' } })).find(
        (s) => s.item === 'Barangay Clearance',
      )!;
      const { tpl } = await requests('dokyu', [{ submitted: Z('2026-09-01'), steps: [] }]);
      await app.deps.store.repo(C.requests).update((await app.deps.store.repo(C.requests).find({ where: { kind: 'dokyu' } }))[0]!.id, {
        status: 'Draft',
        service_key: clearance.key,
        item: clearance.item,
      });
      void tpl;
      const v = await get('/staff/dashboard', viewer);
      assert.ok(!v.urgent.candidates.some((c: { status: string }) => c.status === 'Draft'));
      assert.equal(v.requests.dokyu.oldest_open.status, 'Draft', 'the figure still follows the list');
    });

    it('QA1-18: a source that passes its bound is unavailable, never denied', async () => {
      const { tpl } = await requests('dokyu', []).catch(() => ({ tpl: null }));
      const base = tpl ?? (await app.deps.store.repo(C.requests).find({}))[0]!;
      const { id: _i, version: _v, created_at: _c, updated_at: _u, ...row } = base as RequestRow;
      for (let i = 0; i < 5001; i++)
        await app.deps.store.repo(C.requests).insert({
          ...row,
          kind: 'dokyu',
          client_uuid: randomUUID(),
          reference_no: `SYN-BULK-${i}`,
          status: 'Submitted',
          status_history: [{ status: 'Submitted', at: Z('2026-10-01'), remarks: null, actor: 'Synthetic', by_user_id: null }],
          submitted_at: Z('2026-10-01'),
          release: null,
          appeal: null,
          flagged_requirements: [],
        });
      const d = await get('/staff/dashboard');
      assert.equal(d.urgent.sources.oldest_open, 'unavailable');
      assert.equal(d.urgent.sources.overdue, 'unavailable');
    });

    it('QA1-03: programme cash released is filtered by period and scope in the query, never truncated; QA2-05, QA2-18: no 0 budget, a note and the history', async () => {
      const prog = (await app.deps.store.repo(C.services).find({ where: { kind: 'tulong' } }))[0]!;
      assert.equal(
        (
          await call('PUT', `/staff/tulong-programmes/${prog.key}/budget`, sa, {
            period_from: '2026-01-01',
            period_to: '2026-12-31',
            amount_centavos: 0,
          })
        ).statusCode,
        400,
        'a budget is above 0',
      );
      assert.equal(
        (
          await call('PUT', `/staff/tulong-programmes/${prog.key}/budget`, sa, {
            period_from: '2026-01-01',
            period_to: '2026-12-31',
            amount_centavos: 200_000_000,
            note: 'Synthetic note',
          })
        ).statusCode,
        200,
      );
      assert.equal(
        (
          await call('PUT', `/staff/tulong-programmes/${prog.key}/budget`, sa, {
            period_from: '2026-01-01',
            period_to: '2026-12-31',
            amount_centavos: 210_000_000,
          })
        ).statusCode,
        200,
      );
      const acct = (await app.deps.store.repo(C.residentAccounts).find({}))[0]!;
      const payouts = app.deps.store.repo(C.tulongPayouts);
      const pay = (at: string, amount: number | null) =>
        payouts.insert({
          request_id: randomUUID(),
          request_ref: `SYN-${randomUUID().slice(0, 6)}`,
          service_key: prog.key,
          item: prog.item,
          barangay: acct.barangay,
          barangay_id: acct.barangay_id,
          account_id: acct.id,
          user_id: acct.user_id,
          form: 'Cash',
          amount_centavos: amount,
          description: null,
          released_to: 'Synthetic',
          method: 'id_checked',
          by: 'Synthetic',
          by_user_id: 'x',
          paid_at: at,
        });
      for (let i = 0; i < 5001; i++) await pay(Z('2025-06-01'), 100);
      await pay(Z('2026-10-15'), 1_000_000);
      await pay(Z('2026-10-15'), null);
      const r = await get(`/staff/service-analytics?kind=tulong&service_key=${prog.key}&from=2026-10-01&to=2026-10-16`);
      const b = r.budgets.data.programmes[0].budget;
      assert.equal(r.budgets.status, 'available');
      assert.deepEqual([b.cash_released_centavos, b.remaining_centavos, b.cash_payouts_without_amount], [1_000_000, 209_000_000, 1]);
      assert.equal(r.cash.data.cash_payouts_without_amount, 1);
      const list = await get(`/staff/tulong-programmes/${prog.key}/budgets`);
      assert.equal(list.items[0].note, 'Synthetic note', 'a later save without a note keeps it');
      assert.deepEqual(
        list.history.map((h: { action: string; from_centavos: number | null; to_centavos: number }) => [
          h.action,
          h.from_centavos,
          h.to_centavos,
        ]),
        [
          ['set', 200_000_000, 210_000_000],
          ['set', null, 200_000_000],
        ],
      );
      assert.equal(list.history[1].by, 'Super Admin');
    });

    it('QA1-04: households are counted in the query for a scoped viewer, never truncated', async () => {
      const acct = (await app.deps.store.repo(C.residentAccounts).find({}))[0]!;
      const households = app.deps.store.repo(C.households);
      const before = (await get('/staff/resident-analytics', bearer(await signIn(app, staff('tawad1'))))).households.data.households;
      for (let i = 0; i < 5001; i++)
        await households.insert({
          owner_account_id: randomUUID(),
          barangay: 'Bara',
          barangay_id: acct.barangay_id,
          info: {} as never,
          other_families: [],
          source: 'Synthetic',
        });
      await households.insert({
        owner_account_id: randomUUID(),
        barangay: 'Tawad',
        barangay_id: acct.barangay_id,
        info: {} as never,
        other_families: [],
        source: 'Synthetic',
      });
      const after = await get('/staff/resident-analytics', bearer(await signIn(app, staff('tawad1'))));
      assert.equal(after.households.data.households, before + 1);
      assert.equal(after.households.status, 'available');
    });

    it('QA1-10: Digital ID figures stay inside the Digital ID scope; QA1-19: a suspended card is not a claim', async () => {
      await call('PUT', '/staff/users/viewer/grants', sa, {
        scope: ['Tawad'],
        tabs: {
          residents: { subs: ['resident-registry'], items: { 'Resident registry': ['View'] } },
          'digital-id': { subs: ['resident-ids'], items: { 'Resident IDs': ['View'] } },
        },
      });
      // A person's barangay scope is shared by both tabs, so the scopes agree here; the ID figures still read the Digital ID scope.
      const v = await get('/staff/resident-analytics', bearer(await signIn(app, staff('viewer'))));
      assert.equal(v.digital_id.data.scope, 'your_digital_id_and_residents_barangays');
      assert.ok(v.funnel.data.id_issued_reason === null || v.funnel.data.id_issued_reason === 'DIGITAL_ID_SCOPE_NARROWER');
      const perlita = bearer(await signIn(app, PERLITA));
      const mine = await app.deps.store.repo(C.residentAccounts).findOne({ email: PERLITA });
      const card = (await app.deps.store.repo(C.residentIds).findOne({ account_id: mine!.id }))!;
      const s = await call('POST', `/staff/resident-ids/${card.id}/suspend`, sa, {
        reason: 'Synthetic suspension for the claim check',
        expected_version: card.version,
      });
      assert.ok(s.statusCode < 300, s.body);
      assert.equal((await call('GET', '/citizen/resident-id', perlita)).statusCode, 200);
      assert.equal(await app.deps.store.repo(C.residentIdClaims).count({}), 0, 'a suspended card is not a claim');
    });

    it('QA1-13: the registration channel is returned, audited and correctable; QA1-14: SOS from the stored type', async () => {
      const h = (await app.deps.store.repo(C.households).find({}))[0]!;
      const add = await call('POST', `/staff/households/${h.id}/members`, sa, {
        expected_version: h.version,
        full_name: `Synthetic ${randomUUID().slice(0, 6)}`,
        relationship_to_head: 'Other Relative',
        registration_channel: 'walk_in',
      });
      assert.equal(add.statusCode, 201, add.body);
      const member = add
        .json()
        .families.flatMap(
          (f: { members: Array<{ full_name: string; registration_channel: string | null; id: string; version: number }> }) => f.members,
        )
        .find((m: { full_name: string }) => m.full_name.startsWith('Synthetic'));
      assert.equal(member.registration_channel, 'walk_in');
      const audit = (await app.deps.store.repo(C.auditLog).find({ where: { action: 'household.member_add' } })).at(-1)!;
      assert.equal((audit.after as { registration_channel: string }).registration_channel, 'walk_in');
      const fix = await call('PATCH', `/staff/households/${h.id}/members/${member.id}`, sa, {
        expected_version: member.version,
        registration_channel: 'outreach',
      });
      assert.equal(fix.statusCode, 200, fix.body);
      const upd = (await app.deps.store.repo(C.auditLog).find({ where: { action: 'household.member_update' } })).at(-1)!;
      assert.deepEqual(
        [
          (upd.before as { registration_channel: string }).registration_channel,
          (upd.after as { registration_channel: string }).registration_channel,
        ],
        ['walk_in', 'outreach'],
      );
      // QA1-14: a command case titled with "sos" but typed flood is an emergency report, not an SOS.
      const f = await commandFixture(app, sa);
      await app.deps.store.repo(C.commandCases).update(f.bundle.incident.id, {
        assessment: { ...f.bundle.incident.assessment, title: 'Mesosphere flood (synthetic)', type: 'flood' },
      } as never);
      const d = await get('/staff/dashboard');
      const c = d.urgent.candidates.find((x: { id: string }) => x.id === f.bundle.incident.id);
      assert.equal(c.why, 'An emergency report has not been validated yet.');
      assert.equal(c.incident_type, 'flood');
    });

    it('QA1-22: a barangay-scoped approver cannot set an LGU-wide budget or processing time', async () => {
      const prog = (await app.deps.store.repo(C.services).find({ where: { kind: 'tulong' } }))[0]!;
      await call('PUT', '/staff/users/viewer/grants', sa, {
        scope: ['Tawad'],
        tabs: { tulong: { subs: ['programs'], items: { [prog.item]: ['View', 'Approve'] } } },
      });
      const viewer = bearer(await signIn(app, staff('viewer')));
      for (const [path, body] of [
        [`/staff/tulong-programmes/${prog.key}/budget`, { period_from: '2027-01-01', period_to: '2027-12-31', amount_centavos: 100 }],
        [`/staff/services/${prog.key}/processing-days`, { processing_days_max: 3 }],
      ] as const) {
        const r = await call('PUT', path, viewer, body);
        assert.equal(r.statusCode, 403, path);
        assert.equal(r.json().error.code, 'NOT_A_SERVICE_MANAGER');
      }
      await call('PUT', '/staff/users/viewer/grants', sa, {
        scope: 'lgu',
        tabs: { tulong: { subs: ['programs'], items: { [prog.item]: ['View', 'Approve'] } } },
      });
      assert.equal(
        (
          await call('PUT', `/staff/services/${prog.key}/processing-days`, bearer(await signIn(app, staff('viewer'))), {
            processing_days_max: 3,
          })
        ).statusCode,
        200,
        'an LGU-wide approver may',
      );
    });

    it('B: active command events, the relief review total, the payment method filter and summary sentences', async () => {
      const event = await call('POST', '/staff/damage-events', sa, {
        client_uuid: randomUUID(),
        name: 'Synthetic typhoon week',
        started_on: '2026-10-14',
        source: 'Synthetic test',
      });
      assert.ok(event.statusCode < 300, event.body);
      const f = await commandFixture(app, sa);
      await app.deps.store.repo(C.commandCases).update(f.bundle.incident.id, { event_id: event.json().id } as never);
      const inc = await get('/staff/sakuna-analytics/incidents');
      assert.deepEqual(
        inc.command.data.active_events.map((e: { name: string; active_cases: number }) => [e.name, e.active_cases]),
        [['Synthetic typhoon week', 1]],
      );
      assert.equal(inc.summary.length, 1);
      const sum = await get('/staff/sakuna-analytics/summary');
      assert.equal(typeof sum.relief.data.pending_review, 'number');
      // Relief plan 4.10: the families' own requests to review (none in this sample), never the old staff drafts.
      assert.equal(sum.relief.data.pending_review, 0);
      const pay = await get('/staff/payment-analytics?method=GCash');
      assert.equal(pay.filters.method, 'GCash');
      assert.equal(pay.reconciliation.status, 'unavailable');
      assert.deepEqual(pay.reconciliation.reasons, ['NOT_BY_METHOD']);
      assert.ok(
        pay.collections.data.by_method
          .filter((m: { payments: number }) => m.payments > 0)
          .every((m: { method: string }) => m.method === 'GCash'),
      );
      assert.ok(pay.summary[0].includes('test payment'));
    });
  });
});
