import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { MockPaymentProvider } from '../../src/adapters/payments/mock.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { PERLITA, bearer, buildDemoApp, signIn, reopenDokyu } from '../helpers.ts';
import { caller, staff, tickAll, verifiedCitizen, withRequiredFiles, type H } from '../request-helpers.ts';

/** The payment problems of the full test of 25 Dec 2026. */
const CLEARANCE = { service_key: 'dokyu_barangay_clearance', form_fields: { dateOfBirth: '2001-02-04', purpose: 'Proof of Residency' } };
const ID = 'One (1) valid government-issued ID';
const REASON = 'The proof of residency is for another barangay.';

describe('payments: full test of 25 Dec 2026', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  const gateway = new MockPaymentProvider('dec25-test-secret-dec25-test-secret-dec', '/api/v1');
  let call: ReturnType<typeof caller>;
  let perlita: H;
  let ben: H;
  let sa: H;
  const file = async (body: Record<string, unknown>, who = perlita) => {
    clock.advance(60_000);
    const r = await call(
      'POST',
      '/citizen/requests',
      who,
      await withRequiredFiles(app, who, { client_uuid: randomUUID(), ...CLEARANCE, ...body }),
    );
    assert.equal(r.statusCode, 201, r.body);
    return r.json() as { id: string; referenceNumber: string };
  };
  const move = async (id: string, body: Record<string, unknown>, who = sa) => {
    clock.advance(60_000);
    const r = await call('POST', `/staff/requests/${id}/transition`, who, body);
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const paymentsOf = async (id: string) =>
    (await app.deps.store.repo(C.payments).all({ request_id: id })).sort((a, b) => a.ref.localeCompare(b.ref));
  const pendingOf = async (id: string) => (await paymentsOf(id)).filter((p) => p.status === 'pending');
  const mine = async (id: string, who = perlita) => (await call('GET', `/citizen/requests/${id}`, who)).json();
  const markPaid = async (id: string, body: Record<string, unknown> = {}) => {
    const r = await call('POST', `/staff/payments/${id}/mark-paid`, sa, body);
    assert.equal(r.statusCode, 200, r.body);
  };
  const refund = async (id: string, body: Record<string, unknown> = {}) => {
    clock.advance(60_000);
    const r = await call('POST', `/staff/payments/${id}/refund`, sa, { reason: 'Fee returned at the counter', ...body });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const queue = async () =>
    ((await call('GET', '/staff/work-queue?limit=100', sa)).json().items as { kind: string; ref: string; action: string }[]).filter(
      (i) => i.kind === 'payment',
    );

  before(async () => {
    app = await buildDemoApp({ PAYMENT_CONFIRM_ON_SUBMIT: 'false' }, { clock, payments: gateway });
    await reopenDokyu(app);
    call = caller(app);
    perlita = bearer(await signIn(app, PERLITA));
    ben = (await verifiedCitizen(app, { first: 'Ben', last: 'Sampleton', mobile: '09171230055', barangay: 'Matanglad' })).h;
    sa = bearer(await signIn(app, staff('sa')));
  });
  after(() => app.close());

  it('an assessed fee paid at the office waits for the cashier; centavos are kept; a correction replaces the amount', async () => {
    const r = await file({ service_key: 'dokyu_cedula', form_fields: {}, payment_method: 'Onsite' });
    assert.equal((await paymentsOf(r.id)).length, 0, 'no amount yet');
    const fee = (amount: number) => call('POST', `/staff/requests/${r.id}/fee`, sa, { amount });
    assert.equal((await fee(120.505)).statusCode, 400, 'no more than two decimals');
    assert.equal((await fee(120.5)).statusCode, 200);
    assert.equal((await mine(r.id)).amount_due, '₱120.50');
    const [first] = await pendingOf(r.id);
    assert.deepEqual([first!.amount_centavos, first!.provider, first!.method], [12050, 'counter', 'Onsite']);
    assert.ok((await queue()).some((i) => i.ref === first!.ref && i.action === 'Mark paid'));

    assert.equal((await fee(100.25)).statusCode, 200);
    const now = await pendingOf(r.id);
    assert.deepEqual(
      now.map((p) => p.amount_centavos),
      [10025],
    );
    assert.equal((await app.deps.store.repo(C.payments).require(first!.id)).status, 'expired');
    await markPaid(now[0]!.id);
    assert.equal((await mine(r.id)).receipt.amount, '₱100.25');
  });

  it('a corrected fee ends the open online checkout, so the resident cannot pay the old amount', async () => {
    const r = await file({ service_key: 'dokyu_cedula', form_fields: {}, payment_method: 'GCash' });
    await call('POST', `/staff/requests/${r.id}/fee`, sa, { amount: 200 });
    const intent = () => call('POST', `/citizen/payments/${r.id}/intent`, perlita, { method: 'GCash' });
    const old = (await intent()).json().payment;
    await call('POST', `/staff/requests/${r.id}/fee`, sa, { amount: 150 });
    assert.equal((await app.deps.store.repo(C.payments).require(old.id)).status, 'expired');
    assert.equal((await intent()).json().payment.amount, '₱150.00');
    assert.ok(
      (await paymentsOf(r.id)).every((p) => p.provider !== 'counter'),
      'they pay online: nothing waits at the counter',
    );
  });

  it('an unpaid walk-in waits for the cashier; cash taken while filing keeps its Official Receipt number', async () => {
    const account = await app.deps.store.repo(C.residentAccounts).findOne({ email: PERLITA });
    const walkIn = (extra: Record<string, unknown>) =>
      call('POST', '/staff/requests/walk-in', sa, { resident_id: account!.id, ...CLEARANCE, received: [ID], ...extra });
    const unpaid = await walkIn({});
    assert.equal(unpaid.statusCode, 201, unpaid.body);
    assert.deepEqual(
      (await pendingOf(unpaid.json().id)).map((p) => [p.method, p.provider]),
      [['Onsite', 'counter']],
    );
    const paid = await walkIn({ pay_now: 'Onsite', or_number: 'OR 7001' });
    assert.equal(paid.statusCode, 201, paid.body);
    assert.deepEqual([paid.json().payment.paid, paid.json().payment.or_number], [true, 'OR 7001']);
    assert.equal((await paymentsOf(paid.json().id))[0]!.or_number, 'OR 7001');
  });

  it('cash at the counter closes the open checkout; money that still arrives is owed back, and refunding either keeps the request paid', async () => {
    const pay = async () => {
      const r = await file({ payment_method: 'GCash' });
      const p = (await call('POST', `/citizen/payments/${r.id}/intent`, perlita, { method: 'GCash' })).json().payment;
      assert.equal((await call('POST', `/staff/requests/${r.id}/payment`, sa, { method: 'Onsite' })).statusCode, 200);
      const online = await app.deps.store.repo(C.payments).require(p.id);
      assert.equal(online.status, 'expired', 'the checkout page no longer takes money');
      const late = gateway.signedEvent(online.provider_ref!, 'paid', online.amount_centavos, clock.now());
      await app.inject({ method: 'POST', url: '/api/v1/webhooks/payments/mock', headers: late.headers, payload: late.body });
      const cash = (await paymentsOf(r.id)).find((x) => x.provider === 'counter')!;
      return { r, online: p as { id: string; ref: string }, cash };
    };
    const one = await pay();
    const due = async (q: string) =>
      ((await call('GET', `/staff/payments?refund_due=true&${q}`, sa)).json().items as { ref: string }[]).map((x) => x.ref);
    assert.deepEqual(await due(`request=${one.r.id}`), [one.online.ref]);
    assert.ok((await queue()).some((i) => i.ref === one.online.ref && i.action === 'Refund'));
    assert.match((await mine(one.r.id)).statusHistory.at(-1).remarks, /already paid this request\. It is to be refunded at the/);
    await refund(one.online.id);
    const kept = await mine(one.r.id);
    assert.deepEqual([kept.receipt.referenceNumber, kept.fee_status, kept.refund], [one.cash.ref, 'paid', null]);
    assert.deepEqual(await due(`request=${one.r.id}`), []);

    const two = await pay();
    await refund(two.cash.id);
    assert.deepEqual([(await mine(two.r.id)).receipt.referenceNumber, (await pendingOf(two.r.id)).length], [two.online.ref, 0]);
  });

  it('the resident is told about the money: due when a paid request closes, refunded after, and nothing once paid again', async () => {
    const r = await file({ payment_method: 'Onsite' });
    const [p] = await pendingOf(r.id);
    await markPaid(p!.id);
    assert.equal((await mine(r.id)).refund, null);
    await refund(p!.id);
    assert.equal((await mine(r.id)).refund.state, 'refunded');
    const [again] = await pendingOf(r.id);
    await markPaid(again!.id);
    assert.equal((await mine(r.id)).refund, null, 'paid anew');
    clock.advance(60_000);
    const closed = (await call('POST', `/citizen/requests/${r.id}/cancel`, perlita, {})).json();
    const office = "Barangay Matanglad Treasurer's Office";
    assert.deepEqual(closed.refund, {
      state: 'due',
      amount_centavos: 5000,
      amount: '₱50.00',
      reference: again!.ref,
      office,
      at: null,
    });
    await refund(again!.id);
    const after = await mine(r.id);
    assert.deepEqual([after.refund.state, after.refund.amount, after.fee_status], ['refunded', '₱50.00', 'closed']);
  });

  it('nothing is released once its fee was refunded; a refund after release keeps the receipt and says refunded', async () => {
    const r = await file({ payment_method: 'Onsite' });
    const [p] = await pendingOf(r.id);
    await markPaid(p!.id);
    await tickAll(app, sa, r.id);
    for (const to of ['Under Verification', 'Approved', 'Mark to Release']) await move(r.id, { to });
    await refund(p!.id);
    const release = { to: 'Released', released_to: 'Perlita Quiambao', id_type: 'philsys', last4: '1234' };
    const blocked = await call('POST', `/staff/requests/${r.id}/transition`, sa, release);
    assert.deepEqual([blocked.statusCode, blocked.json().error.code], [409, 'STEP_BLOCKED'], blocked.body);
    const [again] = await pendingOf(r.id);
    await markPaid(again!.id);
    await move(r.id, release);
    await refund(again!.id);
    const dto = await mine(r.id);
    assert.deepEqual([dto.status, dto.receipt.referenceNumber, dto.refund.state], ['Released', again!.ref, 'refunded']);
    assert.equal((await pendingOf(r.id)).length, 0);
  });

  it('a granted appeal can be worked again: the fee waits at the counter and a flagged paper can be ticked', async () => {
    const r = await file({ payment_method: 'Onsite' });
    await move(r.id, { to: 'Under Verification' });
    await move(r.id, { to: 'Under Review', requirement: ID, reason: 'The photo is blurred' });
    await move(r.id, { to: 'Rejected', reason: REASON });
    assert.equal((await pendingOf(r.id)).length, 0);
    clock.advance(60_000);
    const appeal = await call('POST', `/citizen/requests/${r.id}/appeal`, perlita, {
      grounds: 'I live in this barangay; please check again.',
    });
    assert.equal(appeal.statusCode, 200, appeal.body);
    assert.equal((await pendingOf(r.id)).length, 1);
    const granted = await move(r.id, { to: 'Under Verification', reason: 'The proof is acceptable after all.' });
    assert.ok(granted.requirements.every((q: { flag: unknown }) => q.flag === null));
    const tick = await call('POST', `/staff/requests/${r.id}/requirements`, sa, { requirement: ID, received: true });
    assert.equal(tick.statusCode, 200, tick.body);
    assert.equal((await pendingOf(r.id)).length, 1, 'still one, not two');
  });

  it("an Official Receipt number is used once: refused on another payment, the same resident's too, however it is typed", async () => {
    const ready = async (who: H) => {
      const r = await file({ service_key: 'dokyu_cedula', form_fields: {}, payment_method: 'Onsite' }, who);
      await call('POST', `/staff/requests/${r.id}/fee`, sa, { amount: 100 });
      return (await pendingOf(r.id))[0]!;
    };
    const first = await ready(perlita);
    await markPaid(first.id, { or_number: 'OR 9001' });
    const other = await ready(ben);
    const dup = await call('POST', `/staff/payments/${other.id}/mark-paid`, sa, { or_number: 'or  9001' });
    assert.deepEqual([dup.statusCode, dup.json().error.code], [409, 'OR_NUMBER_USED'], dup.body);
    assert.match(dup.json().error.message, new RegExp(first.ref));
    assert.equal((await app.deps.store.repo(C.payments).require(other.id)).status, 'pending');
    // Kim, 27 Dec 2026: the same resident's next payment has its own receipt.
    const again = await ready(perlita);
    for (const or_number of ['OR 9001', '9001', 'OR-9001', 'or no. 9001']) {
      const same = await call('POST', `/staff/payments/${again.id}/mark-paid`, sa, { or_number });
      assert.deepEqual([same.statusCode, same.json().error.code], [409, 'OR_NUMBER_USED'], or_number);
    }
    const counter = await call('POST', `/staff/requests/${again.request_id}/payment`, sa, { method: 'Onsite', or_number: '9001' });
    assert.equal(counter.json().error.code, 'OR_NUMBER_USED', 'from the request page too');
    await markPaid(again.id, { or_number: 'OR 9002' });
  });

  it('payments are found by payment, request or receipt number and by name; the paid total covers the whole list', async () => {
    const list = async (q: string) => (await call('GET', `/staff/payments?${q}`, sa)).json();
    const found = await list('q=9001');
    assert.equal(found.total, 1);
    assert.equal((await list(`q=${found.items[0].request_reference}`)).items[0].request_reference, found.items[0].request_reference);
    const named = await list('q=perlita%20quiambao');
    assert.ok(named.total > 1);
    // As the lists write a name, with a comma (2 Jan 2027).
    assert.equal((await list(`q=${encodeURIComponent('Quiambao, Perlita')}`)).total, named.total);
    assert.equal((await list('q=nobody-here')).total, 0);
    const all = await list('');
    const page = await list('limit=2');
    assert.deepEqual([page.items.length, page.paid_centavos, page.total], [2, all.paid_centavos, all.total]);
  });

  const gatewayPays = async (id: string) => {
    const p = await app.deps.store.repo(C.payments).require(id);
    const e = gateway.signedEvent(p.provider_ref!, 'paid', p.amount_centavos, clock.now());
    const r = await app.inject({ method: 'POST', url: '/api/v1/webhooks/payments/mock', headers: e.headers, payload: e.body });
    assert.deepEqual([r.statusCode, r.json().outcome], [200, 'paid'], r.body);
  };

  it('money for a fee that was corrected meanwhile does not pay the request: it is owed back and the new fee is still due', async () => {
    const r = await file({ service_key: 'dokyu_cedula', form_fields: {}, payment_method: 'GCash' });
    const fee = (amount: number) => call('POST', `/staff/requests/${r.id}/fee`, sa, { amount });
    await fee(100);
    const old = (await call('POST', `/citizen/payments/${r.id}/intent`, perlita, { method: 'GCash' })).json().payment;
    await fee(150);
    const now = (await call('POST', `/citizen/payments/${r.id}/intent`, perlita, { method: 'GCash' })).json().payment;
    await gatewayPays(old.id);
    const dto = await mine(r.id);
    assert.deepEqual([dto.receipt, dto.amount_due, dto.refund.state, dto.refund.amount], [null, '₱150.00', 'due', '₱100.00']);
    assert.deepEqual(
      (await pendingOf(r.id)).map((p) => p.id),
      [now.id],
      'the page with the right amount stays open',
    );
    const due = async () =>
      ((await call('GET', `/staff/payments?refund_due=true&request=${r.id}`, sa)).json().items as { ref: string }[]).map((x) => x.ref);
    assert.deepEqual(await due(), [old.ref]);
    await refund(old.id);
    assert.equal((await mine(r.id)).refund.state, 'refunded');
    await gatewayPays(now.id);
    const paid = await mine(r.id);
    assert.deepEqual([paid.receipt.referenceNumber, paid.receipt.amount, paid.refund], [now.ref, '₱150.00', null]);
    assert.deepEqual(await due(), []);
  });

  it('money that arrives after a rejection is owed back, and pays the request when an appeal reopens it', async () => {
    const late = async () => {
      const r = await file({ payment_method: 'GCash' });
      const p = (await call('POST', `/citizen/payments/${r.id}/intent`, perlita, { method: 'GCash' })).json().payment;
      await move(r.id, { to: 'Rejected', reason: REASON });
      await gatewayPays(p.id);
      const dto = await mine(r.id);
      assert.deepEqual([dto.receipt, dto.refund.state, dto.refund.amount, dto.refund.reference], [null, 'due', '₱50.00', p.ref]);
      return { r, p: p as { id: string; ref: string } };
    };
    const appeal = async (id: string) => {
      const a = await call('POST', `/citizen/requests/${id}/appeal`, perlita, { grounds: 'I live in this barangay; please check again.' });
      assert.equal(a.statusCode, 200, a.body);
      return a.json();
    };
    const kept = await late();
    await app.deps.background.drain();
    const told = (await app.deps.store.repo(C.notifications).all()).find((n) => n.kind === 'payment.paid' && n.body.includes(kept.p.ref));
    assert.match(told!.body, /This payment is not needed, so the office will refund it\. Payment /);
    assert.doesNotMatch(told!.body, /Receipt/);
    const open = await appeal(kept.r.id);
    assert.deepEqual([open.receipt.referenceNumber, open.fee_status, open.refund], [kept.p.ref, 'paid', null]);
    const again = await call('POST', `/citizen/payments/${kept.r.id}/intent`, perlita, { method: 'GCash' });
    assert.equal(again.json().error.code, 'ALREADY_PAID');

    const returned = await late();
    await refund(returned.p.id);
    assert.equal((await mine(returned.r.id)).refund.state, 'refunded');
    // Staff record this one at the counter: the money was given back, so the fee is due again.
    const recorded = await move(returned.r.id, { to: 'Under Review', grounds: 'Lives in this barangay; asks to check again.' });
    assert.deepEqual([recorded.payment.paid, recorded.request.fee_status], [false, 'due']);
  });

  it('a closed request takes no new fee, and marking a payment paid does not call it owed back', async () => {
    const r = await file({ service_key: 'dokyu_cedula', form_fields: {}, payment_method: 'Onsite' });
    await call('POST', `/staff/requests/${r.id}/fee`, sa, { amount: 100 });
    const [p] = await pendingOf(r.id);
    const paid = await call('POST', `/staff/payments/${p!.id}/mark-paid`, sa, {});
    assert.deepEqual([paid.statusCode, paid.json().refund_due], [200, false], paid.body);
    const closed = await file({ service_key: 'dokyu_cedula', form_fields: {}, payment_method: 'Onsite' }, ben);
    assert.equal((await call('POST', `/citizen/requests/${closed.id}/cancel`, ben, {})).statusCode, 200);
    const fee = await call('POST', `/staff/requests/${closed.id}/fee`, sa, { amount: 100 });
    assert.deepEqual([fee.statusCode, fee.json().error.code], [409, 'REQUEST_CLOSED']);
  });

  it('PAY-01: a GCash request with nothing started is found by the cashier and paid in cash, once', async () => {
    const r = await file({ payment_method: 'GCash' });
    const treasurer = bearer(await signIn(app, staff('treasurer1')));
    const tawad = bearer(await signIn(app, staff('tawadtreas')));
    const search = async (q: string, who = sa) => (await call('GET', `/staff/payments?${q}`, who)).json().unpaid_requests as unknown[];
    const [found, ...more] = (await search(`q=${r.referenceNumber}`)) as { request_id: string; amount: string; method: string }[];
    assert.deepEqual([found!.request_id, found!.amount, found!.method, more.length], [r.id, '₱50.00', 'GCash', 0]);
    assert.equal((await search(`q=${r.referenceNumber}`, treasurer)).length, 1);
    const byName = (await search(`q=${encodeURIComponent('Quiambao, Perlita')}`)) as { request_id: string }[];
    assert.ok(
      byName.some((x) => x.request_id === r.id),
      'by the name as the lists write it',
    );
    assert.deepEqual(await search(`q=${r.referenceNumber}`, tawad), [], 'another barangay');
    for (const q of ['', `q=${r.referenceNumber}&status=paid`, `q=${r.referenceNumber}&method=Maya`, 'q=nobody-here'])
      assert.deepEqual(await search(q), [], q);
    // A started checkout is in the list itself, and is not listed twice.
    const online = (await call('POST', `/citizen/payments/${r.id}/intent`, perlita, { method: 'GCash' })).json().payment;
    assert.deepEqual(await search(`q=${r.referenceNumber}`), []);
    await app.deps.store.repo(C.payments).update(online.id, { status: 'failed' });
    assert.equal((await search(`q=${r.referenceNumber}`)).length, 1);
    assert.equal((await call('POST', `/staff/requests/${r.id}/payment`, sa, { method: 'Onsite', or_number: 'OR 8101' })).statusCode, 200);
    assert.deepEqual(await search(`q=${r.referenceNumber}`), []);
    const again = await call('POST', `/citizen/payments/${r.id}/intent`, perlita, { method: 'GCash' });
    assert.deepEqual([again.statusCode, again.json().error.code], [409, 'ALREADY_PAID']);
    assert.equal((await paymentsOf(r.id)).filter((p) => p.status === 'paid').length, 1);
  });

  it('PAY-30: an unpaid walk-in tells the resident where to pay, also one filed before the counter payment was made', async () => {
    const account = await app.deps.store.repo(C.residentAccounts).findOne({ email: PERLITA });
    const walkIn = await call('POST', '/staff/requests/walk-in', sa, { resident_id: account!.id, ...CLEARANCE, received: [ID] });
    assert.equal(walkIn.statusCode, 201, walkIn.body);
    const id = walkIn.json().id as string;
    const now = await mine(id);
    assert.match(now.payment_instructions, /^Pay ₱50\.00 at the Barangay .+ Treasurer's Office and show reference/);
    // As it was stored before 25 Dec 2026: no method, and no payment waiting.
    await app.deps.store.repo(C.requests).update(id, { payment_method: null });
    for (const p of await pendingOf(id)) await app.deps.store.repo(C.payments).delete(p.id);
    const old = await mine(id);
    assert.deepEqual([old.payment_instructions, old.paymentMethod], [now.payment_instructions, 'Onsite']);
    const found = (await call('GET', `/staff/payments?q=${now.referenceNumber}`, sa)).json().unpaid_requests;
    assert.deepEqual([found.length, found[0].method], [1, 'Onsite']);
  });

  it('the refund is read from the payments, so older refunds and older corrected fees say it too, in the list as well', async () => {
    const inList = async (id: string) =>
      ((await call('GET', '/citizen/requests', perlita)).json().items as { id: string; refund: unknown }[]).find((x) => x.id === id)!
        .refund;
    const inStaff = async (id: string) => (await call('GET', `/staff/requests/${id}`, sa)).json().request.refund;
    const store = app.deps.store;
    // As stored before the request carried anything about a refund: only the payment row knows.
    const r = await file({ payment_method: 'Onsite' });
    const [p] = await pendingOf(r.id);
    const at = clock.now().toISOString();
    await store.repo(C.payments).update(p!.id, {
      status: 'refunded',
      paid_at: at,
      refunded_centavos: p!.amount_centavos,
      refunds: [{ refund_ref: `${p!.ref}-R1`, amount_centavos: p!.amount_centavos, reason: 'Sample', by: 'Sample Cashier', at }],
    });
    await store.repo(C.requests).update(r.id, { status: 'Cancelled', closed_at: at });
    const given = (await mine(r.id)).refund;
    assert.deepEqual([given.state, given.amount, given.reference, given.at], ['refunded', '₱50.00', p!.ref, at]);
    assert.deepEqual(await inList(r.id), given);
    assert.deepEqual(await inStaff(r.id), given);

    // The old amount was paid, then the fee was corrected: the current fee is still to pay and the old money goes back.
    const c = await file({ service_key: 'dokyu_cedula', form_fields: {}, payment_method: 'Onsite' });
    const fee = (amount: number) => call('POST', `/staff/requests/${c.id}/fee`, sa, { amount });
    await fee(100);
    const [old] = await pendingOf(c.id);
    await fee(150);
    await store.repo(C.payments).update(old!.id, { status: 'paid', paid_at: at });
    const dto = await mine(c.id);
    assert.deepEqual(
      [dto.receipt, dto.amount_due, dto.refund.state, dto.refund.amount, dto.refund.reference],
      [null, '₱150.00', 'due', '₱100.00', old!.ref],
    );
    assert.deepEqual(await inStaff(c.id), dto.refund);
    await refund(old!.id, { amount_centavos: 4000 });
    const rest = (await mine(c.id)).refund;
    assert.deepEqual([rest.state, rest.amount], ['due', '₱60.00'], 'the rest is still owed');
    // The current fee is paid too: only the resident's list of payments still says which one goes back.
    const [now] = await pendingOf(c.id);
    assert.equal((await call('POST', `/staff/payments/${now!.id}/mark-paid`, sa, { or_number: 'OR-REV-3' })).statusCode, 200);
    assert.equal((await mine(c.id)).refund, null);
    const listed = (await call('GET', '/citizen/payments', perlita)).json().items as { id: string; refund_due: boolean }[];
    assert.deepEqual(
      [old!.id, now!.id, p!.id].map((id) => listed.find((x) => x.id === id)!.refund_due),
      [true, false, false],
    );
  });

  /** Paid at the counter and online, for the same fee: the counter payment has the receipt. */
  const paidTwice = async (closed = false) => {
    const r = await file({ payment_method: 'GCash' });
    const p = (await call('POST', `/citizen/payments/${r.id}/intent`, perlita, { method: 'GCash' })).json().payment;
    assert.equal((await call('POST', `/staff/requests/${r.id}/payment`, sa, { method: 'Onsite' })).statusCode, 200);
    if (closed) await move(r.id, { to: 'Rejected', reason: REASON });
    const row = await app.deps.store.repo(C.payments).require(p.id);
    const late = gateway.signedEvent(row.provider_ref!, 'paid', row.amount_centavos, clock.now());
    await app.inject({ method: 'POST', url: '/api/v1/webhooks/payments/mock', headers: late.headers, payload: late.body });
    const all = await paymentsOf(r.id);
    return { id: r.id, ref: r.referenceNumber, online: all.find((x) => x.id === p.id)!, cash: all.find((x) => x.provider === 'counter')! };
  };
  const listed = async (id: string) =>
    ((await call('GET', '/citizen/requests', perlita)).json().items as { id: string; receipt: unknown; other_refund: unknown }[]).find(
      (x) => x.id === id,
    )!;

  it('other_refund: a paid request also says that another payment goes back, for the resident and staff, until paid once is all', async () => {
    const d = await paidTwice();
    const both = async () => {
      const m = await mine(d.id);
      assert.deepEqual((await listed(d.id)).other_refund, m.other_refund);
      assert.deepEqual((await call('GET', `/staff/requests/${d.id}`, sa)).json().request.other_refund, m.other_refund);
      return m;
    };
    const due = await both();
    assert.equal(due.refund, null, 'refund itself stays about the receipt');
    assert.deepEqual(
      [due.fee_status, due.other_refund.state, due.other_refund.amount, due.other_refund.reference, due.other_refund.at],
      ['paid', 'due', '₱50.00', d.online.ref, null],
    );
    assert.equal(due.other_refund.office, `Barangay ${due.barangay} Treasurer's Office`);
    await refund(d.online.id, { amount_centavos: 2000 });
    assert.deepEqual([(await both()).other_refund.state, (await both()).other_refund.amount], ['due', '₱30.00']);
    await refund(d.online.id);
    const back = await both();
    assert.deepEqual([back.refund, back.other_refund.state, back.other_refund.amount], [null, 'refunded', '₱50.00']);

    const once = await file({ payment_method: 'Onsite' });
    assert.equal((await mine(once.id)).other_refund, null, 'unpaid');
    await markPaid((await pendingOf(once.id))[0]!.id);
    assert.equal((await mine(once.id)).other_refund, null, 'paid once');

    // Closed undelivered: refund counts both payments already.
    const closed = await paidTwice(true);
    const m = await mine(closed.id);
    assert.deepEqual([m.refund.amount, m.other_refund], ['₱100.00', null]);
  });

  /** As stored when a double payment was refunded before 25 Dec 2026: no receipt, and a new fee waiting at the counter. */
  const refundedBefore = async (online: Record<string, unknown> = {}) => {
    const d = await paidTwice();
    const { payments, requests } = { payments: app.deps.store.repo(C.payments), requests: app.deps.store.repo(C.requests) };
    const at = clock.now().toISOString();
    const amount = d.cash.amount_centavos;
    await payments.update(d.cash.id, {
      status: 'refunded',
      refunded_centavos: amount,
      refunds: [{ refund_ref: `${d.cash.ref}-R1`, amount_centavos: amount, reason: 'Sample', by: 'Sample Cashier', at }],
    });
    await payments.update(d.online.id, online);
    await requests.update(d.id, { receipt: null, payment_method: 'Onsite' });
    const { id: _id, version: _v, created_at: _c, updated_at: _u, ...copy } = d.cash;
    const pending = await payments.insert({
      ...copy,
      ref: await app.deps.refs.next('PAY'),
      status: 'pending',
      paid_at: null,
      or_number: null,
    });
    return { ...d, pending };
  };

  it('a double payment refunded before the change reads paid by the payment that stays, and staff acting on it store that', async () => {
    const d = await refundedBefore();
    const m = await mine(d.id);
    assert.deepEqual(
      [m.fee_status, m.amount_due_centavos, m.payment_instructions, m.paymentMethod, m.receipt.referenceNumber, m.refund],
      ['paid', 0, null, 'GCash', d.online.ref, null],
    );
    assert.deepEqual([m.other_refund.state, m.other_refund.reference], ['refunded', d.cash.ref]);
    assert.deepEqual((await listed(d.id)).receipt, m.receipt);
    const detail = (await call('GET', `/staff/requests/${d.id}`, sa)).json();
    assert.deepEqual(
      [detail.paid, detail.payment.paid, detail.payment.refund_due, detail.payment.reference],
      [true, true, false, d.online.ref],
    );
    const row = (await call('GET', `/staff/requests?kind=dokyu&q=${d.ref}`, sa)).json().items[0];
    assert.equal(row.paid, true);
    assert.deepEqual((await call('GET', `/staff/payments?refund_due=true&request=${d.id}`, sa)).json().items, []);
    const own = (await call('GET', '/citizen/payments', perlita)).json().items as { id: string; refund_due: boolean }[];
    assert.equal(own.find((x) => x.id === d.online.id)!.refund_due, false);
    const q = await queue();
    assert.ok(!q.some((i) => [d.online.ref, d.pending.ref].includes(i.ref)), 'nothing for the cashier to do');
    // Nobody pays it again.
    for (const res of [
      await call('POST', `/staff/payments/${d.pending.id}/mark-paid`, sa, {}),
      await call('POST', `/staff/requests/${d.id}/payment`, sa, { method: 'Onsite' }),
      await call('POST', `/citizen/payments/${d.id}/intent`, perlita, { method: 'GCash' }),
    ])
      assert.deepEqual([res.statusCode, res.json().error.code], [409, 'ALREADY_PAID'], res.body);
    assert.equal((await app.deps.store.repo(C.requests).require(d.id)).receipt, null, 'reading and refusals store nothing');

    // The version the page read still works for the step, which stores the receipt.
    await move(d.id, { to: 'Under Verification', version: detail.version });
    const stored = await app.deps.store.repo(C.requests).require(d.id);
    assert.deepEqual([stored.receipt!.reference_number, stored.payment_method], [d.online.ref, 'GCash']);
    assert.equal((await app.deps.store.repo(C.payments).require(d.pending.id)).status, 'expired');
    await tickAll(app, sa, d.id);
    await move(d.id, { to: 'Approved' });
    await move(d.id, { to: 'Mark to Release' });
  });

  it('refunding the payment that stays asks for the fee again, as for any paid request', async () => {
    const d = await refundedBefore();
    await refund(d.online.id);
    const m = await mine(d.id);
    assert.deepEqual([m.fee_status, m.receipt, m.other_refund, m.refund.reference], ['due', null, null, d.online.ref]);
  });

  it('no payment of exactly the fee, or part of it given back: the request stays unpaid and the money is owed back', async () => {
    for (const change of [{ amount_centavos: 4900 }, { refunded_centavos: 100 }]) {
      const d = await refundedBefore(change);
      const m = await mine(d.id);
      assert.deepEqual([m.fee_status, m.receipt, m.refund.state, m.other_refund], ['due', null, 'due', null]);
      assert.equal((await call('GET', `/staff/requests/${d.id}`, sa)).json().payment.paid, false);
      assert.ok((await queue()).some((i) => i.ref === d.pending.ref && i.action === 'Mark paid'));
    }
  });

  it('PAY-21: the audit entry of a refund names the payment', async () => {
    const r = await file({ payment_method: 'Onsite' });
    const [p] = await pendingOf(r.id);
    await markPaid(p!.id);
    await refund(p!.id);
    const [entry] = await app.deps.store.repo(C.auditLog).all({ action: 'payment.refund', entity_id: p!.id });
    assert.equal((entry!.after as { ref: string }).ref, p!.ref);
  });

  it('the CSV export prints the staff status words, and the receipt number last', async () => {
    const r = await file({ payment_method: 'Onsite' });
    const [p] = await pendingOf(r.id);
    await markPaid(p!.id, { or_number: 'OR 8102' });
    await tickAll(app, sa, r.id);
    for (const to of ['Under Verification', 'Approved', 'Mark to Release']) await move(r.id, { to });
    const csv = async (dataset: string) => {
      const e = await call('POST', '/staff/exports', sa, { dataset });
      assert.equal(e.statusCode, 202, e.body);
      await app.deps.background.drain();
      const done = (await call('GET', `/staff/exports/${e.json().id}`, sa)).json();
      const link = (await call('GET', `/files/${done.file_id}/url`, sa)).json().path as string;
      return (await app.inject({ method: 'GET', url: link })).body.replace(/^\uFEFF/, '').split('\r\n');
    };
    const requests = await csv('requests');
    assert.ok(requests.find((l) => l.startsWith(`${r.referenceNumber},`))!.includes(',Ready for pickup,'));
    assert.ok(!requests.join().includes('Mark to Release'));
    const payments = await csv('payments');
    assert.equal(payments[0], 'ref,request_ref,barangay,method,amount_php,status,paid_at,or_number');
    assert.ok(payments.find((l) => l.startsWith(`${p!.ref},`))!.endsWith(',OR 8102'));
  });

  it('a fee paid while filing sends the payment received notice', async () => {
    const instant = await buildDemoApp({}, { clock });
    try {
      await reopenDokyu(instant);
      const h = bearer(await signIn(instant, PERLITA));
      const body = await withRequiredFiles(instant, h, { client_uuid: randomUUID(), ...CLEARANCE, payment_method: 'GCash' });
      const r = await caller(instant)('POST', '/citizen/requests', h, body);
      assert.equal(r.statusCode, 201, r.body);
      await instant.deps.background.drain();
      const user = await instant.deps.store.repo(C.users).findOne({ email: PERLITA });
      const kinds = (await instant.deps.store.repo(C.notifications).all({ user_id: user!.id })).map((n) => n.kind);
      assert.ok(kinds.includes('payment.paid'), kinds.join());
    } finally {
      await instant.close();
    }
  });
});
