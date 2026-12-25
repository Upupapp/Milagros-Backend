import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { MockPaymentProvider } from '../../src/adapters/payments/mock.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { PERLITA, bearer, buildDemoApp, signIn, reopenDokyu } from '../helpers.ts';
import { caller, staff, tickAll, uploadAs, verifiedCitizen, withRequiredFiles, type H } from '../request-helpers.ts';

/** BE-11: the backend findings of QA-02 (Dokyu end to end). */
const CLEARANCE = { service_key: 'dokyu_barangay_clearance', form_fields: { dateOfBirth: '2001-02-04', purpose: 'Proof of Residency' } };
const ID = 'One (1) valid government-issued ID';
const RESIDENCY = 'Proof of residency';

describe('BE-11: QA-02 Dokyu fixes', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  const gateway = new MockPaymentProvider('be11-test-secret-be11-test-secret-be11', '/api/v1');
  let call: ReturnType<typeof caller>;
  let perlita: H;
  let sa: H;
  const tick = () => clock.advance(60_000);
  const file = async (body: Record<string, unknown>) => {
    tick();
    const r = await call(
      'POST',
      '/citizen/requests',
      perlita,
      await withRequiredFiles(app, perlita, { client_uuid: randomUUID(), ...CLEARANCE, ...body }),
    );
    assert.equal(r.statusCode, 201, r.body);
    return r.json() as { id: string; referenceNumber: string };
  };
  const move = (id: string, body: Record<string, unknown>) => {
    tick();
    return call('POST', `/staff/requests/${id}/transition`, sa, body);
  };
  const mine = async (id: string) => (await call('GET', `/citizen/requests/${id}`, perlita)).json();
  const paymentsOf = (id: string) => app.deps.store.repo(C.payments).all({ request_id: id });

  before(async () => {
    // Checkout mode: GCash/Maya wait for the gateway (so an online checkout can be pending when the request closes).
    app = await buildDemoApp({ PAYMENT_CONFIRM_ON_SUBMIT: 'false' }, { clock, payments: gateway });
    await reopenDokyu(app);
    call = caller(app);
    perlita = bearer(await signIn(app, PERLITA));
    sa = bearer(await signIn(app, staff('sa')));
  });
  after(() => app.close());

  describe('1. a closed request takes no payment', () => {
    it('cancelling voids the pending counter payment; mark-paid answers 409 REQUEST_CLOSED; nothing is due', async () => {
      const r = await file({ payment_method: 'Onsite' });
      const [pending] = await paymentsOf(r.id);
      assert.deepEqual([pending!.status, pending!.provider], ['pending', 'counter']);
      assert.equal((await mine(r.id)).fee_status, 'due');

      tick();
      const cancelled = await call('POST', `/citizen/requests/${r.id}/cancel`, perlita, { reason: 'Filed by mistake' });
      assert.equal(cancelled.statusCode, 200, cancelled.body);
      const voided = await app.deps.store.repo(C.payments).require(pending!.id);
      assert.equal(voided.status, 'expired');
      assert.equal(voided.events.at(-1)!.type, 'voided');

      const paid = await call('POST', `/staff/payments/${pending!.id}/mark-paid`, sa);
      assert.equal(paid.statusCode, 409, paid.body);
      assert.deepEqual([paid.json().error.code, paid.json().error.details.status], ['REQUEST_CLOSED', 'Cancelled']);
      assert.equal((await call('POST', `/staff/requests/${r.id}/payment`, sa, { method: 'Onsite' })).json().error.code, 'REQUEST_CLOSED');
      assert.equal((await app.deps.store.repo(C.payments).require(pending!.id)).status, 'expired', 'still not paid');

      const dto = await mine(r.id);
      assert.deepEqual(
        [dto.status, dto.receipt, dto.amount_due_centavos, dto.amount_due, dto.payment_instructions, dto.fee_status],
        ['Cancelled', null, 0, '₱0.00', null, 'closed'],
      );
      assert.deepEqual(
        dto.statusHistory.map((h: { status: string; kind: string }) => [h.status, h.kind]),
        [
          ['Submitted', 'step'],
          ['Cancelled', 'step'],
        ],
      );

      const list = (await call('GET', `/staff/payments?request=${r.id}`, sa)).json();
      assert.deepEqual(
        list.items.map((p: { status: string; refund_due: boolean; request_status: string }) => [p.status, p.refund_due, p.request_status]),
        [['expired', false, 'Cancelled']],
      );
      assert.equal((await app.deps.store.repo(C.auditLog).all({ action: 'payment.mark_paid', entity_id: pending!.id })).length, 0);
    });

    it('rejecting voids a pending online checkout; the intent and the mock checkout answer 409 REQUEST_CLOSED; a gateway payment that still lands is flagged to refund', async () => {
      const r = await file({ payment_method: 'GCash' });
      const intent = await call('POST', `/citizen/payments/${r.id}/intent`, perlita, { method: 'GCash' });
      assert.equal(intent.statusCode, 201, intent.body);
      const p = intent.json().payment;
      assert.equal((await move(r.id, { to: 'Rejected', reason: 'The proof of residency is for another barangay.' })).statusCode, 200);
      const row = await app.deps.store.repo(C.payments).require(p.id);
      assert.deepEqual([row.status, row.events.at(-1)!.type], ['expired', 'voided']);

      assert.equal(
        (await call('POST', `/citizen/payments/${r.id}/intent`, perlita, { method: 'GCash' })).json().error.code,
        'REQUEST_CLOSED',
      );
      const sim = await call('POST', `/dev/payments/${p.id}/simulate`, {}, { outcome: 'paid' });
      assert.deepEqual([sim.statusCode, sim.json().error.code], [409, 'REQUEST_CLOSED']);
      const page = await app.inject({
        method: 'POST',
        url: `/api/v1/dev/payment-checkouts/${row.provider_ref}/complete`,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'outcome=paid',
      });
      assert.deepEqual([page.statusCode, page.json().error.code], [409, 'REQUEST_CLOSED']);
      assert.equal((await app.deps.store.repo(C.payments).require(p.id)).status, 'expired');

      // A real gateway's late webhook is money that moved: recorded, no receipt, and owed back.
      const late = gateway.signedEvent(row.provider_ref!, 'paid', row.amount_centavos, clock.now());
      const hook = await app.inject({ method: 'POST', url: '/api/v1/webhooks/payments/mock', headers: late.headers, payload: late.body });
      assert.equal(hook.json().outcome, 'paid');
      const staffView = (await call('GET', `/staff/payments/${p.id}`, sa)).json();
      assert.deepEqual([staffView.status, staffView.refund_due], ['paid', true]);
      const dto = await mine(r.id);
      assert.deepEqual([dto.receipt, dto.fee_status, dto.amount_due_centavos], [null, 'closed', 0]);
      const last = dto.statusHistory.at(-1);
      assert.deepEqual([last.status, last.kind], ['Rejected', 'note']);
      assert.match(
        last.remarks,
        /received after the request closed \(Rejected\)\. It is to be refunded at the Barangay Matanglad Treasurer's Office\./,
      );
    });

    it('a request paid and then rejected keeps its payment, flagged refund due until a cashier refunds it', async () => {
      const r = await file({ payment_method: 'Onsite' });
      const [pending] = await paymentsOf(r.id);
      assert.equal((await call('POST', `/staff/payments/${pending!.id}/mark-paid`, sa)).statusCode, 200);
      assert.equal((await call('GET', `/staff/payments/${pending!.id}`, sa)).json().refund_due, false, 'open request: nothing to refund');

      const rej = await move(r.id, { to: 'Rejected', reason: 'The proof of residency is for another barangay.' });
      assert.equal(rej.statusCode, 200, rej.body);
      assert.deepEqual(
        [rej.json().payment.paid, rej.json().payment.refund_due, rej.json().payment.refund_payment_ids],
        [true, true, [pending!.id]],
      );
      const notes = rej
        .json()
        .history.slice(-2)
        .map((h: { status: string; kind: string; remarks: string }) => [h.status, h.kind, h.remarks]);
      assert.deepEqual(notes, [
        ['Rejected', 'step', 'The proof of residency is for another barangay.'],
        [
          'Rejected',
          'note',
          `Payment ${pending!.ref} is to be refunded at the Barangay Matanglad Treasurer's Office: ₱50.00. The request closed (Rejected) after it was paid.`,
        ],
      ]);
      const payment = (await call('GET', `/staff/payments?request=${r.id}`, sa)).json().items[0];
      assert.deepEqual([payment.status, payment.refund_due, payment.request_status], ['paid', true, 'Rejected']);
      const dto = await mine(r.id);
      assert.deepEqual([dto.fee_status, dto.amount_due_centavos, dto.receipt.referenceNumber], ['paid', 0, pending!.ref]);

      tick();
      const refunded = await call('POST', `/staff/payments/${pending!.id}/refund`, sa, {
        reason: 'Request rejected: fee returned at the counter',
      });
      assert.equal(refunded.statusCode, 200, refunded.body);
      assert.deepEqual([refunded.json().status, refunded.json().refund_due], ['refunded', false]);
      assert.equal((await call('GET', `/staff/requests/${r.id}`, sa)).json().payment.refund_due, false);
    });

    it('a paid request the resident cancels is flagged refund due too', async () => {
      const r = await file({ payment_method: 'Onsite' });
      const [pending] = await paymentsOf(r.id);
      assert.equal((await call('POST', `/staff/payments/${pending!.id}/mark-paid`, sa)).statusCode, 200);
      tick();
      const c = await call('POST', `/citizen/requests/${r.id}/cancel`, perlita, {});
      assert.equal(c.statusCode, 200, c.body);
      assert.deepEqual(
        c
          .json()
          .statusHistory.slice(-1)
          .map((h: { kind: string; remarks: string }) => [h.kind, h.remarks]),
        [
          [
            'note',
            `Payment ${pending!.ref} is to be refunded at the Barangay Matanglad Treasurer's Office: ₱50.00. The request closed (Cancelled) after it was paid.`,
          ],
        ],
      );
      assert.equal((await call('GET', `/staff/payments/${pending!.id}`, sa)).json().refund_due, true);
      assert.equal((await call('GET', `/staff/requests/${r.id}`, sa)).json().payment.refund_due, true);
    });
  });

  it('1b. the payments.expire job voids a pending payment left on a request closed before BE-11', async () => {
    const r = await file({ payment_method: 'Onsite' });
    const [pending] = await paymentsOf(r.id);
    await app.deps.store.repo(C.requests).update(r.id, { status: 'Cancelled', closed_at: clock.now().toISOString() });
    const { expireStale } = await import('../../src/modules/payments/service.ts');
    assert.ok((await expireStale(app.deps)) >= 1);
    const row = await app.deps.store.repo(C.payments).require(pending!.id);
    assert.deepEqual([row.status, row.events.at(-1)!.type], ['expired', 'voided']);
  });

  describe('2. history steps and notes', () => {
    it('transitions are steps; payment and claim-code entries are notes; the citizen and staff DTOs agree', async () => {
      const r = await file({ payment_method: 'Onsite' });
      assert.equal((await move(r.id, { to: 'Under Verification' })).statusCode, 200);
      await tickAll(app, sa, r.id);
      tick();
      assert.equal((await call('POST', `/staff/requests/${r.id}/payment`, sa, { method: 'Onsite' })).statusCode, 200);
      assert.equal((await move(r.id, { to: 'Approved' })).statusCode, 200);
      assert.equal((await move(r.id, { to: 'Mark to Release' })).statusCode, 200);
      tick();
      const reissued = await call('POST', `/staff/requests/${r.id}/claim-code`, sa, {});
      assert.equal(reissued.statusCode, 200, reissued.body);
      const want = [
        ['Submitted', 'step'],
        ['Under Verification', 'step'],
        ['Under Verification', 'note'],
        ['Approved', 'step'],
        ['Mark to Release', 'step'],
        ['Mark to Release', 'note'],
      ];
      const citizen = (await mine(r.id)).statusHistory.map((h: { status: string; kind: string }) => [h.status, h.kind]);
      assert.deepEqual(citizen, want);
      const staffHistory = (await call('GET', `/staff/requests/${r.id}`, sa)).json().history;
      assert.deepEqual(
        staffHistory.map((h: { status: string; kind: string }) => [h.status, h.kind]),
        want,
      );
      assert.match(staffHistory[2].remarks, /^Payment PAY-2026-\d{4} received \(Onsite\)\.$/);
      assert.equal(staffHistory[5].remarks, 'Claim code reissued.');
    });

    it('entries saved before BE-11 (no kind) default: same status as the entry before is a note, else a step', async () => {
      const r = await file({ payment_method: 'Onsite' });
      const row = await app.deps.store.repo(C.requests).require(r.id);
      const at = (m: number) => new Date(Date.parse(row.submitted_at) + m * 60_000).toISOString();
      await app.deps.store.repo(C.requests).update(r.id, {
        status: 'Approved',
        status_history: [
          { status: 'Submitted', at: at(0), remarks: 'Request submitted via mobile app.', actor: 'Citizen', by_user_id: null },
          { status: 'Under Verification', at: at(1), remarks: null, actor: 'Sample officer', by_user_id: null },
          {
            status: 'Under Verification',
            at: at(2),
            remarks: 'Payment PAY-SAMPLE received (Onsite).',
            actor: 'Sample officer',
            by_user_id: null,
          },
          { status: 'Approved', at: at(3), remarks: null, actor: 'Sample officer', by_user_id: null },
        ],
      });
      const kinds = ['step', 'step', 'note', 'step'];
      assert.deepEqual(
        (await mine(r.id)).statusHistory.map((h: { kind: string }) => h.kind),
        kinds,
      );
      assert.deepEqual(
        (await call('GET', `/staff/requests/${r.id}`, sa)).json().history.map((h: { kind: string }) => h.kind),
        kinds,
      );
      const stored = await app.deps.store.repo(C.requests).require(r.id);
      assert.ok(
        stored.status_history.every((h) => h.kind === undefined),
        'read-time default: the stored rows are not rewritten',
      );
    });
  });

  describe('3. Dokyu says "request"; Tulong keeps "application"', () => {
    it('default rejection guidance and the resubmission note', async () => {
      const r = await file({ payment_method: 'Onsite' });
      const rej = await move(r.id, { to: 'Rejected', reason: 'The proof of residency is for another barangay.' });
      assert.equal(rej.json().request.rejectionGuidance, 'Submit a new Barangay Clearance request.');

      const again = await file({ payment_method: 'Onsite' });
      assert.equal((await move(again.id, { to: 'Under Verification' })).statusCode, 200);
      const flagged = await move(again.id, { to: 'Under Review', requirement: RESIDENCY, reason: 'The bill is unreadable.' });
      assert.equal(flagged.statusCode, 200, flagged.body);
      const flagId = flagged.json().request.flaggedRequirements[0].id as string;
      tick();
      assert.equal(
        (
          await call('POST', `/citizen/requests/${again.id}/requirements/${flagId}/replace`, perlita, {
            file_id: await uploadAs(app, perlita),
          })
        ).statusCode,
        200,
      );
      tick();
      const resubmitted = await call('POST', `/citizen/requests/${again.id}/resubmit`, perlita, {});
      assert.equal(resubmitted.statusCode, 200, resubmitted.body);
      assert.deepEqual(resubmitted.json().statusHistory.at(-1), {
        status: 'Resubmitted',
        at: clock.now().toISOString(),
        remarks: 'Request resubmitted for review.',
        actor: 'Citizen',
        kind: 'step',
      });

      const ana = await verifiedCitizen(app, { first: 'Anabel', last: 'Samplename', mobile: '09175550111', barangay: 'Matanglad' });
      tick();
      const aid = await call(
        'POST',
        '/citizen/requests',
        ana.h,
        await withRequiredFiles(app, ana.h, { client_uuid: randomUUID(), service_key: 'tulong_medical' }),
      );
      assert.equal(aid.statusCode, 201, aid.body);
      const aidRej = await move(aid.json().id, { to: 'Rejected', reason: 'The hospital bill is not in the applicant name.' });
      assert.equal(aidRej.statusCode, 200, aidRej.body);
      assert.equal(aidRej.json().request.rejectionGuidance, 'Submit a new Medical Assistance (AICS) application.');
    });
  });

  describe('4. mandatory requirement files', () => {
    it('the app filing needs a file for each mandatory document; the error names each missing requirement', async () => {
      tick();
      const none = await call('POST', '/citizen/requests', perlita, { client_uuid: randomUUID(), ...CLEARANCE, payment_method: 'Onsite' });
      assert.equal(none.statusCode, 400, none.body);
      const e = none.json().error;
      assert.equal(e.code, 'VALIDATION_FAILED');
      assert.equal(e.message, `Please attach: ${ID}, ${RESIDENCY}.`);
      assert.deepEqual(e.details, [
        { path: '/attachments', field: 'attachments', requirement: ID, message: `Please attach your ${ID}.` },
        { path: '/attachments', field: 'attachments', requirement: RESIDENCY, message: `Please attach your ${RESIDENCY}.` },
      ]);
      const oneOnly = await call('POST', '/citizen/requests', perlita, {
        client_uuid: randomUUID(),
        ...CLEARANCE,
        payment_method: 'Onsite',
        attachments: [{ requirement: ID, file_id: await uploadAs(app, perlita) }],
      });
      assert.deepEqual(
        [oneOnly.statusCode, oneOnly.json().error.message, oneOnly.json().error.details.map((d: { requirement: string }) => d.requirement)],
        [400, `Please attach your ${RESIDENCY}.`, [RESIDENCY]],
      );
      const both = await file({ payment_method: 'Onsite' });
      assert.deepEqual(
        (await mine(both.id)).attachments.map((a: { documentTypeLabel: string }) => a.documentTypeLabel),
        [ID, RESIDENCY],
        'with both files it is filed',
      );
    });

    it('record details written in Purpose, staff steps and lines optional by their wording need no file', async () => {
      tick();
      // "Details of the record being requested": written in Purpose, not uploaded.
      const birth = await call('POST', '/citizen/requests', perlita, {
        client_uuid: randomUUID(),
        service_key: 'mcro_live_birth',
        form_fields: {},
        purpose: 'Juan Sample, 1 May 2001, Milagros (synthetic)',
        payment_method: 'Onsite',
        attachments: [{ requirement: ID, file_id: await uploadAs(app, perlita) }],
      });
      assert.equal(birth.statusCode, 201, birth.body);
      tick();
      // "Proof of income … (if applicable)" is optional by its wording.
      const cedula = await call('POST', '/citizen/requests', perlita, {
        client_uuid: randomUUID(),
        service_key: 'dokyu_cedula',
        payment_method: 'Onsite',
        attachments: [{ requirement: ID, file_id: await uploadAs(app, perlita) }],
      });
      assert.equal(cedula.statusCode, 201, cedula.body);
      tick();
      // "Brief interview / case assessment…" is a staff step.
      const indigency = await call('POST', '/citizen/requests', perlita, {
        client_uuid: randomUUID(),
        service_key: 'dokyu_indigency',
        form_fields: { purpose: 'Medical Assistance' },
        attachments: [{ requirement: ID, file_id: await uploadAs(app, perlita) }],
      });
      assert.deepEqual(
        [indigency.statusCode, indigency.json().error.details.map((d: { requirement: string }) => d.requirement)],
        [400, ['Barangay Certification of Indigency']],
      );
    });

    it('a walk-in filed by staff at the counter still needs no upload', async () => {
      const user = await app.deps.store.repo(C.users).findOne({ email: PERLITA });
      const account = await app.deps.store.repo(C.residentAccounts).findOne({ user_id: user!.id });
      tick();
      const w = await call('POST', '/staff/requests/walk-in', sa, {
        resident_id: account!.resident_no,
        ...CLEARANCE,
        received: [ID, RESIDENCY],
      });
      assert.equal(w.statusCode, 201, w.body);
      assert.deepEqual(w.json().request.attachments, []);
    });
  });

  describe('5. a guest gets 401 before the body is checked', () => {
    it('citizen and staff routes that need a token; guest routes still validate', async () => {
      const filed = await app.inject({ method: 'POST', url: '/api/v1/citizen/requests', payload: { service_key: 7 } });
      assert.deepEqual([filed.statusCode, filed.json().error.code], [401, 'UNAUTHORIZED']);
      const cancel = await app.inject({ method: 'POST', url: '/api/v1/citizen/requests/x/cancel', payload: { reason: 'x'.repeat(400) } });
      assert.deepEqual([cancel.statusCode, cancel.json().error.code], [401, 'UNAUTHORIZED']);
      const staffList = await app.inject({ method: 'GET', url: '/api/v1/staff/payments?status=bogus' });
      assert.deepEqual([staffList.statusCode, staffList.json().error.code], [401, 'UNAUTHORIZED']);
      // Signed in, a bad body is still 400 VALIDATION_FAILED.
      const signedIn = await call('POST', '/citizen/requests', perlita, { service_key: 7 });
      assert.deepEqual([signedIn.statusCode, signedIn.json().error.code], [400, 'VALIDATION_FAILED']);
      // A route open to guests is validated as before.
      const posts = await app.inject({ method: 'GET', url: '/api/v1/posts?limit=abc' });
      assert.equal(posts.statusCode, 400, posts.body);
      assert.equal((await app.inject({ method: 'GET', url: '/api/v1/posts' })).statusCode, 200);
    });
  });
});
