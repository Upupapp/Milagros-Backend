// Kim, 25 Dec 2026 (suggested fixes, UI 12): the cashier records the paper Official Receipt's number, which the resident
// sees on the receipt; a Tulong approval can record the amount approved, which the resident sees on the application.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, verifiedCitizen, withRequiredFiles, type H } from '../request-helpers.ts';

describe('Official Receipt number and approved amount', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  const clock = new ManualClock('2026-12-25T01:00:00.000Z');
  let perlita: H, sa: H, treasurer: H;

  const file = async (h: H, body: Record<string, unknown>) => {
    clock.advance(60_000);
    const r = await call('POST', '/citizen/requests', h, await withRequiredFiles(app, h, { client_uuid: randomUUID(), ...body }));
    assert.equal(r.statusCode, 201, r.body);
    return r.json().id as string;
  };
  const birth = (payment_method = 'Onsite') =>
    file(perlita, { service_key: 'dokyu_mcro_live_birth', form_fields: {}, purpose: 'School enrollment (synthetic)', payment_method });
  const pending = async (id: string) =>
    (await app.deps.store.repo(C.payments).all({ request_id: id })).find((p) => p.status === 'pending')!;
  const mine = async (h: H, id: string) => (await call('GET', `/citizen/requests/${id}`, h)).json();
  const move = (id: string, body: Record<string, unknown>) => {
    clock.advance(1000);
    return call('POST', `/staff/requests/${id}/transition`, sa, body);
  };
  const checked = async (id: string) => {
    assert.equal((await move(id, { to: 'Under Verification' })).statusCode, 200);
    for (const q of (await call('GET', `/staff/requests/${id}`, sa)).json().requirements)
      await call('POST', `/staff/requests/${id}/requirements`, sa, { requirement: q.label, received: true });
  };

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    perlita = bearer(await signIn(app, PERLITA));
    sa = bearer(await signIn(app, staff('sa')));
    treasurer = bearer(await signIn(app, staff('treasurer1')));
  });
  after(() => app.close());

  it('Mark paid keeps the receipt number: on the payment, the request, the resident’s receipt and the audit log', async () => {
    const id = await birth();
    const pay = await pending(id);
    const paid = await call('POST', `/staff/payments/${pay.id}/mark-paid`, treasurer, { or_number: '  0012345 ' });
    assert.equal(paid.statusCode, 200, paid.body);
    assert.equal(paid.json().or_number, '0012345');
    const r = await mine(perlita, id);
    assert.deepEqual([r.receipt.officialReceiptNumber, r.receipt.referenceNumber], ['0012345', pay.ref]);
    assert.equal((await call('GET', `/citizen/receipts/${pay.id}`, perlita)).json().officialReceiptNumber, '0012345');
    assert.equal((await call('GET', `/staff/requests/${id}`, sa)).json().payment.or_number, '0012345');
    const audit = await app.deps.store.repo(C.auditLog).all({ entity_id: pay.id });
    assert.equal((audit.find((a) => a.action === 'payment.mark_paid')!.after as { or_number: string }).or_number, '0012345');
  });

  it('a payment recorded on the request page takes the number too', async () => {
    const id = await birth();
    const res = await call('POST', `/staff/requests/${id}/payment`, treasurer, { method: 'Onsite', or_number: 'OR 77' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().payment.or_number, 'OR 77');
    assert.equal((await mine(perlita, id)).receipt.officialReceiptNumber, 'OR 77');
  });

  it('an older portal still marks paid without it (empty body or none); a number too short or too long is refused', async () => {
    const id = await birth();
    const pay = await pending(id);
    for (const or_number of ['1', '   ', 'x'.repeat(41)])
      assert.equal((await call('POST', `/staff/payments/${pay.id}/mark-paid`, treasurer, { or_number })).statusCode, 400);
    assert.equal((await pending(id)).id, pay.id, 'still pending');
    const none = await app.inject({ method: 'POST', url: `/api/v1/staff/payments/${pay.id}/mark-paid`, headers: treasurer });
    assert.equal(none.statusCode, 200, none.body);
    assert.equal(none.json().or_number, null);
    assert.equal((await mine(perlita, id)).receipt.officialReceiptNumber, null);
    const other = await pending(await birth());
    assert.equal((await call('POST', `/staff/payments/${other.id}/mark-paid`, treasurer, {})).statusCode, 200);
  });

  it('a Tulong approval records the amount, the resident sees it, and what was given stays on the payout', async () => {
    const who = await verifiedCitizen(app, { first: 'Amount', last: 'Tester', mobile: '09175550101', barangay: 'Tawad' });
    const id = await file(who.h, { service_key: 'tulong_medical' });
    await checked(id);
    for (const amount_approved_centavos of [0, -5, 1.5, 100_000_001])
      assert.equal((await move(id, { to: 'Approved', amount_approved_centavos })).statusCode, 400);
    const ok = await move(id, { to: 'Approved', amount_approved_centavos: 500_000 });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.deepEqual([ok.json().request.amount_approved_centavos, ok.json().request.amount_approved], [500_000, '₱5,000.00']);
    assert.equal((await mine(who.h, id)).amount_approved, '₱5,000.00');
    const wrong = await move(id, { to: 'Mark to Release', amount_approved_centavos: 1 });
    assert.deepEqual([wrong.statusCode, wrong.json().error.code], [400, 'AMOUNT_NOT_ALLOWED']);
    assert.equal((await move(id, { to: 'Mark to Release' })).statusCode, 200);
    const claim_code = (await mine(who.h, id)).claim_code;
    const out = await move(id, { to: 'Released', released_to: 'Amount Tester', claim_code, payout: { amount_centavos: 450_000 } });
    assert.equal(out.statusCode, 200, out.body);
    assert.equal((await app.deps.store.repo(C.tulongPayouts).findOne({ request_id: id }))!.amount_centavos, 450_000);
    assert.equal((await mine(who.h, id)).amount_approved, '₱5,000.00');
  });

  it('rejected after approval shows no amount; approved without one shows none; Dokyu takes none', async () => {
    const who = await verifiedCitizen(app, { first: 'Second', last: 'Tester', mobile: '09175550102', barangay: 'Tawad' });
    const id = await file(who.h, { service_key: 'tulong_medical' });
    await checked(id);
    assert.equal((await move(id, { to: 'Approved', amount_approved_centavos: 300_000 })).statusCode, 200);
    assert.equal((await move(id, { to: 'Rejected', reason: 'Approved by mistake (synthetic test)' })).statusCode, 200);
    assert.deepEqual([(await mine(who.h, id)).amount_approved, (await mine(who.h, id)).amount_approved_centavos], [null, null]);

    const third = await verifiedCitizen(app, { first: 'Third', last: 'Tester', mobile: '09175550103', barangay: 'Tawad' });
    const plain = await file(third.h, { service_key: 'tulong_medical' });
    await checked(plain);
    assert.equal((await move(plain, { to: 'Approved' })).statusCode, 200);
    assert.equal((await mine(third.h, plain)).amount_approved, null);

    const doc = await birth();
    await checked(doc);
    const refused = await move(doc, { to: 'Approved', amount_approved_centavos: 100 });
    assert.deepEqual([refused.statusCode, refused.json().error.code], [400, 'AMOUNT_NOT_ALLOWED']);
  });
});
