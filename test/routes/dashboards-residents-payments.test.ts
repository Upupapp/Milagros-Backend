// Dashboards DB-30, DB-32, Q-17, Q-20, Q-52, Q-53, Q-59, Q-60: Residents and Payments overview figures.
// Synthetic demo residents and synthetic payments only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { RECORDING_SETTING, ageOn } from '../../src/modules/overview/resident-analytics.ts';
import { suppressTable, type SuppressedTable } from '../../src/modules/overview/suppress.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

/** No row or column (with its total) has exactly one hidden count; 1–4 never shows; the grand total shows. */
function assertProtected(t: SuppressedTable) {
  const R = t.rows.length, K = t.columns.length;
  const grid = [...t.cells.map((row, r) => [...row, t.row_totals[r]!]), [...t.column_totals, { value: t.total, display: String(t.total), suppressed: null }]];
  for (const row of grid) for (const c of row) if (c.value !== null) assert.ok(c.value === 0 || c.value >= 5 || c === grid[R]![K], `a visible ${c.value}`);
  const lines = [...grid.map((row, r) => row.filter((_, c) => !(r === R && c === K))), ...Array.from({ length: K + 1 }, (_, c) => grid.map((row) => row[c]!).filter((_, r) => !(r === R && c === K)))];
  for (const line of lines) assert.notEqual(line.filter((c) => c.suppressed).length, 1, JSON.stringify(line));
}

describe('Dashboards: residents and payments (DB-30, DB-32)', () => {
  it('suppression: 1–4 read "<5", and the next smallest in a line with one hidden count is hidden too', () => {
    const t = suppressTable(['A', 'B'], ['X', 'Y', 'Z'], [[10, 3, 20], [8, 12, 0]]);
    assert.deepEqual(t.cells.map((r) => r.map((c) => c.display)), [['hidden', '<5', '20'], ['hidden', 'hidden', '0']]);
    assert.deepEqual(t.row_totals.map((c) => c.display), ['33', '20']);
    assert.deepEqual(t.column_totals.map((c) => c.display), ['18', '15', '20']);
    assert.equal(t.total, 53);
    assert.equal(t.cells[0]![1]!.value, null, 'a hidden cell carries no value');
    assertProtected(t);
    // A small total is hidden too, and protected by its line.
    assertProtected(suppressTable(['A', 'B'], ['X', 'Y'], [[2, 0], [0, 0]]));
    // Random tables: the invariant always holds.
    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
    for (let i = 0; i < 300; i++) {
      const counts = Array.from({ length: 6 }, () => Array.from({ length: 4 }, () => (rnd() < 0.3 ? Math.floor(rnd() * 5) : Math.floor(rnd() * 40))));
      assertProtected(suppressTable(['a', 'b', 'c', 'd', 'e', 'f'], ['m', 'f', 'p', 'n'], counts));
    }
    assert.equal(ageOn('2000-11-12', '2026-11-11'), 25);
    assert.equal(ageOn('2000-11-11', '2026-11-11'), 26);
  });

  describe('over HTTP', () => {
    let app: FastifyInstance; let call: ReturnType<typeof caller>; let sa: H;
    beforeEach(async () => { app = await buildDemoApp(); call = caller(app); sa = bearer(await signIn(app, staff('sa'))); });
    afterEach(() => app.close());
    const get = async (path: string, h: H, status = 200) => { const r = await call('GET', path, h); assert.equal(r.statusCode, status, r.body); return r.json(); };

    it('residents: counts equal the registry and the queue, no population figure, age × sex suppressed', async () => {
      const body = await get('/staff/resident-analytics?compare=previous', sa);
      assert.equal(body.contract, 'resident-analytics-v1');
      assert.ok(!JSON.stringify(body).toLowerCase().includes('population_2020'), 'no census figure (Q-52)');
      const reg = body.registrations.data;
      assert.equal(reg.registered, (await get('/staff/residents?limit=1', sa)).total);
      assert.equal(reg.by_barangay.reduce((s: number, b: { registered: number }) => s + b.registered, 0), reg.registered);
      assert.equal(reg.by_barangay.length, await app.deps.store.repo(C.barangays).count({}), 'every barangay, zero-filled');
      assert.equal(body.verification.data.waiting, (await get('/staff/verification-queue?limit=1', sa)).total);
      const table = body.demographics.data.age_by_sex;
      assert.equal(table.total, reg.registered);
      assertProtected(table);
      assert.deepEqual(table.columns, ['Male', 'Female', 'Prefer not', 'Not recorded']);
      assert.equal(body.funnel.data.basis, 'accounts_created_in_range');
      assert.ok(body.funnel.data.verified <= body.funnel.data.signed_up);
      assert.ok(body.compare.blocks.funnel);
      // A barangay staff member sees their barangay only.
      const tawad = await get('/staff/resident-analytics', bearer(await signIn(app, staff('tawad1'))));
      assert.deepEqual(tawad.registrations.data.by_barangay.map((b: { barangay: string }) => b.barangay), ['Tawad']);
      assert.equal(tawad.registrations.data.registered, (await get('/staff/residents?limit=1', bearer(await signIn(app, staff('tawad1'))))).total);
      const other = await app.deps.store.repo(C.barangays).findOne({ name: 'Matanglad' });
      assert.equal((await call('GET', `/staff/resident-analytics?barangay_id=${other!.id}`, bearer(await signIn(app, staff('tawad1'))))).statusCode, 403);
      // No Residents tab: 403. Blocks without their sub: denied, never 0.
      assert.equal((await call('GET', '/staff/resident-analytics', bearer(await signIn(app, staff('editor1'))))).statusCode, 403);
      await call('PUT', '/staff/users/viewer/grants', sa, { scope: 'lgu', tabs: { residents: { subs: ['verification-queue'], items: { 'Verification queue': ['View'] } } } });
      const v = await get('/staff/resident-analytics', bearer(await signIn(app, staff('viewer'))));
      assert.equal(v.verification.status, 'available');
      for (const b of ['registrations', 'funnel', 'channels', 'demographics', 'households', 'digital_id']) assert.equal(v[b].status, 'denied', b);
    });

    it('Digital ID claimed: recorded on the first successful fetch only, with recorded_since; older IDs are not recorded', async () => {
      const before = (await get('/staff/resident-analytics', sa)).digital_id.data;
      assert.ok(before.recorded_since, 'the recording start is set at boot');
      const perlita = bearer(await signIn(app, PERLITA));
      assert.equal((await call('GET', '/citizen/resident-id', perlita)).statusCode, 200);
      assert.equal((await call('GET', '/citizen/resident-id', perlita)).statusCode, 200);
      assert.equal(await app.deps.store.repo(C.residentIdClaims).count({}), 1, 'once per resident');
      const after = (await get('/staff/resident-analytics', sa)).digital_id.data;
      assert.equal(after.claimed, before.claimed + 1);
      assert.equal(after.issued, (await get('/staff/resident-ids?limit=1', sa)).counts.Active + after.by_status.Suspended + after.by_status.Expired);
      // Move the recording start after every issue date: unclaimed IDs become "not recorded", never "not claimed".
      const s = (await app.deps.store.repo(C.systemSettings).findOne({ key: RECORDING_SETTING }))!;
      await app.deps.store.repo(C.systemSettings).update(s.id, { value: { id_claimed: '2999-01-01T00:00:00.000Z', registration_channel: '2999-01-01T00:00:00.000Z' } });
      const later = (await get('/staff/resident-analytics', sa)).digital_id.data;
      assert.equal(later.not_claimed, 0);
      assert.equal(later.not_recorded, later.issued - later.claimed);
    });

    it('registration channel: staff choose Walk-in or Outreach for a person they add; older entries are not recorded', async () => {
      const h = (await app.deps.store.repo(C.households).find({}))[0]!;
      const before = (await get('/staff/resident-analytics', sa)).channels.data;
      assert.equal(before.resident_accounts.app, (await get('/staff/residents?limit=1', sa)).total, 'every account is self-registered (Q-60)');
      const add = async (channel?: string) => {
        const cur = await app.deps.store.repo(C.households).require(h.id);
        const r = await call('POST', `/staff/households/${h.id}/members`, sa, { expected_version: cur.version, full_name: `Synthetic Member ${randomUUID().slice(0, 8)}`, relationship_to_head: 'Other Relative', ...(channel ? { registration_channel: channel } : {}) });
        assert.equal(r.statusCode, 201, r.body);
      };
      await add('walk_in');
      await add('outreach');
      await add();
      assert.equal((await call('POST', `/staff/households/${h.id}/members`, sa, { full_name: 'Synthetic X', relationship_to_head: 'Other Relative', registration_channel: 'door_to_door' })).statusCode, 400);
      const after = (await get('/staff/resident-analytics', sa)).channels.data;
      assert.equal(after.staff_entered_people.walk_in, before.staff_entered_people.walk_in + 1);
      assert.equal(after.staff_entered_people.outreach, before.staff_entered_people.outreach + 1);
      assert.equal(after.staff_entered_people.not_recorded, before.staff_entered_people.not_recorded + 1, 'a client that sends no channel is not recorded, never guessed');
      assert.ok(after.recorded_since);
    });

    it('payments: test payments only; collections, states and pending equal the Transactions list; reconciliation is LGU-wide', async () => {
      const repo = app.deps.store.repo(C.payments);
      for (const p of await repo.find({})) await repo.delete(p.id);
      const tpl = (await app.deps.store.repo(C.residentAccounts).find({ where: { barangay: 'Tawad' } }))[0]!;
      const now = app.deps.clock.now();
      const at = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
      const pay = (method: 'GCash' | 'Maya' | 'Onsite', amount: number, status: 'paid' | 'refunded' | 'pending' | 'failed', refunded = 0, paidDaysAgo: number | null = 1, barangay = 'Tawad') => repo.insert({
        ref: `SYN-${randomUUID().slice(0, 8)}`, request_id: randomUUID(), request_ref: `SYN-REQ-${randomUUID().slice(0, 6)}`, user_id: null, account_id: tpl.id, barangay, barangay_id: tpl.barangay_id,
        item: method === 'Onsite' ? 'Cedula' : 'Barangay Clearance', amount_centavos: amount, currency: 'PHP', method, provider: 'mock', provider_ref: randomUUID(), checkout_url: null, expires_at: null,
        status, paid_at: paidDaysAgo === null ? null : at(paidDaysAgo), recorded_by_user_id: null, refunded_centavos: refunded, refunds: [], reconciliation_id: null, events: [],
      });
      await pay('GCash', 10_000, 'paid');
      await pay('Maya', 20_000, 'refunded', 5_000);
      await pay('Onsite', 30_000, 'paid', 0, 2, 'Matanglad');
      await pay('GCash', 7_000, 'pending', 0, null);
      await pay('GCash', 9_000, 'failed', 0, null);
      const body = await get('/staff/payment-analytics?compare=previous', sa);
      assert.equal(body.test_payments_only, true);
      assert.ok(body.test_data_reasons.includes('MOCK_PAYMENTS'));
      const c = body.collections.data;
      assert.deepEqual([c.payments, c.gross_centavos, c.refunded_centavos, c.net_centavos, c.average_centavos], [3, 60_000, 5_000, 55_000, 18_333]);
      assert.deepEqual(c.by_method, [{ method: 'GCash', payments: 1, net_centavos: 10_000 }, { method: 'Maya', payments: 1, net_centavos: 15_000 }, { method: 'Onsite', payments: 1, net_centavos: 30_000 }]);
      assert.deepEqual(c.e_wallet_share, { e_wallet_net_centavos: 25_000, of_net_centavos: 55_000 });
      assert.ok(!('payer' in c.recent[0]) && !('name' in c.recent[0]), 'no payer name');
      assert.deepEqual(body.states.data.problems, { failed: 1, expired: 0, refunded: 1 });
      assert.equal(body.states.data.started, 5);
      assert.equal(body.pending.data.pending, (await get('/staff/payments?status=pending', sa)).total);
      for (const st of ['paid', 'refunded', 'failed']) assert.equal(body.states.data.by_status[st], (await get(`/staff/payments?status=${st}`, sa)).total, st);
      assert.equal(body.reconciliation.status, 'available');
      assert.ok(body.not_available.some((x: { metric: string }) => x.metric === 'bank_transfer'));
      assert.equal(body.compare.blocks.collections.data['by_method.GCash.net_centavos'], 0);
      // A barangay-scoped cashier sees their barangay only, and no reconciliation (it covers every barangay).
      await call('PUT', '/staff/users/tawad1/grants', sa, { scope: ['Tawad'], tabs: { payments: { subs: ['transactions', 'reconciliation'], items: { Transactions: ['View'], Reconciliation: ['View'] } } } });
      const t = await get('/staff/payment-analytics', bearer(await signIn(app, staff('tawad1'))));
      assert.equal(t.collections.data.payments, 2);
      assert.equal(t.collections.data.net_centavos, 25_000);
      assert.equal(t.reconciliation.status, 'denied');
      assert.deepEqual(t.reconciliation.reasons, ['LGU_SCOPE_REQUIRED']);
      assert.equal((await call('GET', '/staff/payment-analytics', bearer(await signIn(app, staff('editor1'))))).statusCode, 403);
    });
  });
});
