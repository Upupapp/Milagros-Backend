import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { MockPaymentProvider } from '../../src/adapters/payments/mock.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { feeCentavos } from '../../src/modules/payments/rows.ts';
import { PERLITA, bearer, buildDemoApp, signIn, reopenDokyu } from '../helpers.ts';
import { caller, staff, type H, withRequiredFiles } from '../request-helpers.ts';

const CLEARANCE = { service_key: 'dokyu_barangay_clearance', form_fields: { dateOfBirth: '2001-02-04', purpose: 'Proof of Residency' } };
const CLEARANCE_REQS = ['One (1) valid government-issued ID', 'Proof of residency'];

describe('payments (Sprint 17)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  const gateway = new MockPaymentProvider('payments-test-secret-payments-test-secret', '/api/v1');
  let call: ReturnType<typeof caller>;
  let perlita: H;
  let sa: H;
  let tawad1: H;
  let viewer: H;
  const file = async (body: Record<string, unknown>) => {
    clock.advance(60_000);
    const r = await call(
      'POST',
      '/citizen/requests',
      perlita,
      await withRequiredFiles(app, perlita, { client_uuid: randomUUID(), ...CLEARANCE, ...body }),
    );
    assert.equal(r.statusCode, 201, r.body);
    return r.json() as { id: string; referenceNumber: string; receipt: unknown };
  };
  const webhook = (body: string, headers: Record<string, string>) =>
    app.inject({ method: 'POST', url: '/api/v1/webhooks/payments/mock', headers, payload: body });

  before(async () => {
    // Checkout mode: GCash/Maya wait for the gateway webhook instead of settling at filing.
    app = await buildDemoApp({ PAYMENT_CONFIRM_ON_SUBMIT: 'false' }, { clock, payments: gateway });
    await reopenDokyu(app);
    call = caller(app);
    perlita = bearer(await signIn(app, PERLITA));
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    viewer = bearer(await signIn(app, staff('viewer')));
  });
  after(() => app.close());

  it('fees are integer centavos', () => {
    assert.equal(feeCentavos('₱50.00'), 5000);
    assert.equal(feeCentavos('₱1,234.56'), 123456);
    assert.equal(feeCentavos('₱0.10'), 10);
    assert.ok(Number.isInteger(feeCentavos('₱19.99')));
  });

  it('online: intent → signed webhook → paid with a receipt; a repeated webhook is a no-op; a bad signature is 401', async () => {
    const req = await file({ payment_method: 'GCash' });
    assert.equal(req.receipt, null);
    const intent = await call('POST', `/citizen/payments/${req.id}/intent`, perlita, { method: 'GCash' });
    assert.equal(intent.statusCode, 201, intent.body);
    const p = intent.json().payment;
    assert.deepEqual([p.status, p.amount_centavos, p.amount, p.method], ['pending', 5000, '₱50.00', 'GCash']);
    assert.match(p.checkout_url, /\/dev\/payment-checkouts\/mock_/);
    // Resuming returns the same checkout.
    const again = await call('POST', `/citizen/payments/${req.id}/intent`, perlita, { method: 'GCash' });
    assert.deepEqual([again.statusCode, again.json().payment.id, again.json().replay], [200, p.id, true]);

    const row = await app.deps.store.repo(C.payments).require(p.id);
    const forged = gateway.signedEvent(row.provider_ref!, 'paid', 5000, clock.now());
    const bad = await webhook(forged.body.replace('5000', '1'), forged.headers);
    assert.deepEqual([bad.statusCode, bad.json().error.code], [401, 'INVALID_SIGNATURE']);
    const unsigned = await webhook(forged.body, { 'content-type': 'application/json' });
    assert.equal(unsigned.statusCode, 401);

    const ok = await webhook(forged.body, forged.headers);
    assert.deepEqual([ok.statusCode, ok.json().outcome, ok.json().duplicate], [200, 'paid', false]);
    const dup = await webhook(forged.body, forged.headers);
    assert.deepEqual([dup.statusCode, dup.json().duplicate], [200, true]);
    assert.equal((await app.deps.store.repo(C.paymentWebhookEvents).all({ event_id: JSON.parse(forged.body).id })).length, 1);

    const mine = await call('GET', `/citizen/requests/${req.id}`, perlita);
    assert.equal(mine.json().receipt.referenceNumber, p.ref);
    assert.equal(mine.json().receipt.type, 'gcash');
    const receipt = await call('GET', `/citizen/receipts/${p.ref}`, perlita);
    assert.equal(receipt.statusCode, 200, receipt.body);
    assert.deepEqual(
      [receipt.json().amount, receipt.json().requestReferenceNumber, receipt.json().status],
      ['₱50.00', req.referenceNumber, 'paid'],
    );
    const paidAgain = await call('POST', `/citizen/payments/${req.id}/intent`, perlita, { method: 'Maya' });
    assert.equal(paidAgain.json().error.code, 'ALREADY_PAID');
    await app.deps.background.drain();
    const user = await app.deps.store.repo(C.users).findOne({ email: PERLITA });
    assert.ok((await app.deps.store.repo(C.notifications).all({ user_id: user!.id })).some((n) => n.kind === 'payment.paid'));
  });

  it('an amount that does not match is not settled; a failed outcome fails the payment; stale checkouts expire', async () => {
    const req = await file({ payment_method: 'Maya' });
    const p = (await call('POST', `/citizen/payments/${req.id}/intent`, perlita, { method: 'Maya' })).json().payment;
    const short = await call('POST', `/dev/payments/${p.id}/simulate`, {}, { outcome: 'paid', amount_centavos: 100 });
    assert.equal(short.json().outcome, 'amount_mismatch');
    assert.equal((await app.deps.store.repo(C.payments).require(p.id)).status, 'pending');
    const failed = await call('POST', `/dev/payments/${p.id}/simulate`, {}, { outcome: 'failed' });
    assert.equal(failed.json().outcome, 'failed');
    const p2 = (await call('POST', `/citizen/payments/${req.id}/intent`, perlita, { method: 'Maya' })).json().payment;
    assert.notEqual(p2.id, p.id);
    clock.advance(31 * 60_000);
    const { expireStale } = await import('../../src/modules/payments/service.ts');
    assert.ok((await expireStale(app.deps)) >= 1);
    assert.equal((await app.deps.store.repo(C.payments).require(p2.id)).status, 'expired');
  });

  it('onsite: a pending counter payment; staff mark it paid (one audit row); online ones cannot be marked by staff', async () => {
    const req = await file({ payment_method: 'Onsite' });
    const pending = await app.deps.store.repo(C.payments).findOne({ request_id: req.id });
    assert.deepEqual([pending!.status, pending!.provider, pending!.amount_centavos], ['pending', 'counter', 5000]);
    const tawad = await call('POST', `/staff/payments/${pending!.id}/mark-paid`, tawad1);
    assert.equal(tawad.statusCode, 403); // Matanglad is outside Tawad
    const view = await call('POST', `/staff/payments/${pending!.id}/mark-paid`, viewer);
    assert.equal(view.json().error.code, 'CASHIER_ROLE_REQUIRED', 'v1.1.6: recording is a cashier function');
    const ok = await call('POST', `/staff/payments/${pending!.id}/mark-paid`, sa);
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().status, 'paid');
    const again = await call('POST', `/staff/payments/${pending!.id}/mark-paid`, sa);
    assert.equal(again.json().error.code, 'PAYMENT_NOT_PENDING');
    assert.equal((await app.deps.store.repo(C.auditLog).all({ action: 'payment.mark_paid', entity_id: pending!.id })).length, 1);
    const online = await file({ payment_method: 'GCash' });
    const op = (await call('POST', `/citizen/payments/${online.id}/intent`, perlita, { method: 'GCash' })).json().payment;
    assert.equal((await call('POST', `/staff/payments/${op.id}/mark-paid`, sa)).json().error.code, 'ONLINE_PAYMENT');
  });

  it('Mark to Release waits for the payment; the counter route records it through the ledger', async () => {
    const req = await file({ payment_method: 'Onsite' });
    for (const requirement of CLEARANCE_REQS)
      await call('POST', `/staff/requests/${req.id}/requirements`, sa, { requirement, received: true });
    for (const to of ['Under Verification', 'Approved'])
      assert.equal((await call('POST', `/staff/requests/${req.id}/transition`, sa, { to })).statusCode, 200);
    const blocked = await call('POST', `/staff/requests/${req.id}/transition`, sa, { to: 'Mark to Release' });
    assert.equal(blocked.statusCode, 409, blocked.body);
    const rec = await call('POST', `/staff/requests/${req.id}/payment`, sa, { method: 'Onsite' });
    assert.equal(rec.statusCode, 200, rec.body);
    const rows = await app.deps.store.repo(C.payments).all({ request_id: req.id });
    assert.deepEqual(
      rows.map((p) => p.status),
      ['paid'],
    ); // the pending counter payment was settled, not duplicated
    assert.equal((await call('POST', `/staff/requests/${req.id}/transition`, sa, { to: 'Mark to Release' })).statusCode, 200);
  });

  it('a counter payment refunded in full on an open request waits at the counter again, and is recorded once more', async () => {
    const req = await file({ payment_method: 'Onsite' });
    const all = () => app.deps.store.repo(C.payments).all({ request_id: req.id });
    const [first] = await all();
    await call('POST', `/staff/payments/${first!.id}/mark-paid`, sa, { or_number: 'OR 0001' });
    await call('POST', `/staff/payments/${first!.id}/refund`, sa, { reason: 'Overcharged', amount_centavos: 1000 });
    assert.equal((await all()).length, 1, 'a partial refund keeps the payment: nothing is owed');
    await call('POST', `/staff/payments/${first!.id}/refund`, sa, { reason: 'Wrong resident' });
    const again = (await all()).find((p) => p.status === 'pending');
    assert.ok(again && (await all()).length === 2);
    assert.deepEqual([again.provider, again.method, again.amount_centavos], ['counter', 'Onsite', first!.amount_centavos]);
    assert.notEqual(again.ref, first!.ref);
    const queue = (await call('GET', '/staff/work-queue?limit=100', sa)).json().items as { kind: string; ref: string; action: string }[];
    assert.deepEqual(
      queue.filter((i) => i.kind === 'payment' && [first!.ref, again.ref].includes(i.ref)).map((i) => [i.ref, i.action]),
      [[again.ref, 'Mark paid']],
    );
    const paid = await call('POST', `/staff/payments/${again.id}/mark-paid`, sa, { or_number: 'OR 0002' });
    assert.equal(paid.statusCode, 200, paid.body);
    const mine = (await call('GET', `/citizen/requests/${req.id}`, perlita)).json();
    assert.deepEqual([mine.receipt.referenceNumber, mine.receipt.officialReceiptNumber], [again.ref, 'OR 0002']);

    // A request that closed takes no more money: its refund opens nothing.
    const closed = await file({ payment_method: 'Onsite' });
    const p = await app.deps.store.repo(C.payments).findOne({ request_id: closed.id });
    await call('POST', `/staff/payments/${p!.id}/mark-paid`, sa);
    assert.equal((await call('POST', `/citizen/requests/${closed.id}/cancel`, perlita, {})).statusCode, 200);
    assert.equal((await call('POST', `/staff/payments/${p!.id}/refund`, sa, { reason: 'Request cancelled' })).statusCode, 200);
    assert.deepEqual(
      (await app.deps.store.repo(C.payments).all({ request_id: closed.id })).map((x) => x.status),
      ['refunded'],
    );
  });

  it('refunds: Refund action needed; partial then full; a full refund before release takes the receipt back', async () => {
    const req = await file({ payment_method: 'Onsite' });
    const p = await app.deps.store.repo(C.payments).findOne({ request_id: req.id });
    await call('POST', `/staff/payments/${p!.id}/mark-paid`, sa);
    const denied = await call('POST', `/staff/payments/${p!.id}/refund`, viewer, { reason: 'Wrong service' });
    assert.equal(denied.statusCode, 403);
    const tooMuch = await call('POST', `/staff/payments/${p!.id}/refund`, sa, { reason: 'Wrong service', amount_centavos: 9999 });
    assert.equal(tooMuch.json().error.code, 'REFUND_TOO_LARGE');
    const part = await call('POST', `/staff/payments/${p!.id}/refund`, sa, { reason: 'Overcharged', amount_centavos: 1000 });
    assert.deepEqual([part.json().status, part.json().refunded_centavos], ['paid', 1000]);
    assert.ok((await call('GET', `/citizen/requests/${req.id}`, perlita)).json().receipt);
    const full = await call('POST', `/staff/payments/${p!.id}/refund`, sa, { reason: 'Filed by mistake' });
    assert.deepEqual([full.json().status, full.json().refunded_centavos, full.json().refunds.length], ['refunded', 5000, 2]);
    assert.equal((await call('GET', `/citizen/requests/${req.id}`, perlita)).json().receipt, null);
    assert.equal(
      (await call('POST', `/staff/payments/${p!.id}/refund`, sa, { reason: 'Again please' })).json().error.code,
      'NOT_REFUNDABLE',
    );
    // Gateway payments are refunded through the provider.
    const online = await file({ payment_method: 'GCash' });
    const op = (await call('POST', `/citizen/payments/${online.id}/intent`, perlita, { method: 'GCash' })).json().payment;
    await call('POST', `/dev/payments/${op.id}/simulate`, {}, { outcome: 'paid' });
    const before = gateway.refunds.length;
    assert.equal((await call('POST', `/staff/payments/${op.id}/refund`, sa, { reason: 'Duplicate payment' })).statusCode, 200);
    assert.equal(gateway.refunds.length, before + 1);
  });

  it('reconciliation flags gateway lines we do not have and closes a day once', async () => {
    const today = '2026-10-04';
    gateway.injectSettlement({ provider_ref: 'mock_ghost', amount_centavos: 7700, paid_at: clock.now().toISOString() });
    const preview = await call('GET', `/staff/reconciliation?date=${today}`, sa);
    assert.equal(preview.statusCode, 200, preview.body);
    assert.ok(preview.json().matched >= 1);
    assert.ok(
      preview
        .json()
        .discrepancies.some((d: { kind: string; provider_ref: string }) => d.kind === 'missing_here' && d.provider_ref === 'mock_ghost'),
    );
    assert.ok(preview.json().totals.every((t: { amount_centavos: number }) => Number.isInteger(t.amount_centavos)));
    assert.equal((await call('POST', '/staff/reconciliation', sa, { date: today })).json().error.code, 'DAY_NOT_OVER');
    assert.equal((await call('GET', '/staff/reconciliation', tawad1)).statusCode, 403);
    assert.equal((await call('POST', '/staff/reconciliation', viewer, { date: '2026-10-03' })).json().error.code, 'MISSING_ACTION');
    clock.advance(24 * 3600_000);
    sa = bearer(await signIn(app, staff('sa'))); // tokens expire across the day
    const done = await call('POST', '/staff/reconciliation', sa, { date: today });
    assert.equal(done.statusCode, 200, done.body);
    assert.ok(done.json().reconciled);
    assert.equal((await call('POST', '/staff/reconciliation', sa, { date: today })).json().error.code, 'ALREADY_RECONCILED');
    const listed = await call('GET', `/staff/payments?date=${today}&status=paid`, sa);
    assert.ok(listed.json().items.some((p: { reconciliation_id: string | null }) => p.reconciliation_id === done.json().reconciled.id));
  });

  it('the app default settles at filing with an instant payment row', async () => {
    const app2 = await buildDemoApp({}, { clock: new ManualClock('2026-10-04T01:00:00.000Z') });
    await reopenDokyu(app2);
    try {
      const h = bearer(await signIn(app2, PERLITA));
      const r = await caller(app2)(
        'POST',
        '/citizen/requests',
        h,
        await withRequiredFiles(app2, h, { client_uuid: randomUUID(), ...CLEARANCE, payment_method: 'GCash' }),
      );
      assert.equal(r.statusCode, 201, r.body);
      const p = await app2.deps.store.repo(C.payments).findOne({ request_id: r.json().id });
      assert.deepEqual([p!.status, p!.provider, p!.ref], ['paid', 'instant', r.json().receipt.referenceNumber]);
      assert.equal((await caller(app2)('GET', '/citizen/payments', h)).json().items.length, 1);
    } finally {
      await app2.close();
    }
  });
});
