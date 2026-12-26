// E2E regression fixes for Dokyu (E2E-FINDINGS.md, E2E-2): the claim code ends with the request (E2E2-06), the
// fee-assessed notice is emitted (E2E2-07, still off unless enabled: Q-06), and the mock GCash/Maya checkout opened
// from the app can be finished in a browser (E2E2-10, server part). Synthetic residents only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { setEnabledCaseNotices } from '../../src/modules/notifications/case-notices.ts';
import { bearer, buildDemoApp, signIn, reopenDokyu } from '../helpers.ts';
import { caller, staff, uploadAs, verifiedCitizen, type H, withRequiredFiles } from '../request-helpers.ts';

describe('Dokyu E2E-2 fixes', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let tawad1: H;
  let ben: Awaited<ReturnType<typeof verifiedCitizen>>;
  beforeEach(async () => {
    app = await buildDemoApp({ PAYMENT_CONFIRM_ON_SUBMIT: 'false' });
    await reopenDokyu(app);
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    ben = await verifiedCitizen(app, { first: 'Sample', last: 'Resident', mobile: '09171239901', barangay: 'Tawad' });
  });
  afterEach(() => app.close());

  const mine = async (id: string) => {
    const r = await call('GET', `/citizen/requests/${id}`, ben.h);
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const move = async (h: H, id: string, body: Record<string, unknown>) => {
    const r = await call('POST', `/staff/requests/${id}/transition`, h, body);
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  /** A free barangay document taken to Mark to Release, as in the release tests. */
  async function marked() {
    const r = await call(
      'POST',
      '/citizen/requests',
      ben.h,
      await withRequiredFiles(app, ben.h, {
        client_uuid: randomUUID(),
        service_key: 'dokyu_indigency',
        form_fields: { purpose: 'Medical Assistance' },
      }),
    );
    assert.equal(r.statusCode, 201, r.body);
    const id = r.json().id as string;
    for (const req of [
      'One (1) valid government-issued ID',
      'Barangay Certification of Indigency',
      'Brief interview / case assessment with the Municipal Social Welfare and Development Office',
    ]) {
      await call('POST', `/staff/requests/${id}/requirements`, tawad1, { requirement: req, received: true });
    }
    await move(tawad1, id, { to: 'Under Verification' });
    await move(sa, id, { to: 'Approved' });
    await move(tawad1, id, { to: 'Mark to Release' });
    return id;
  }

  describe('E2E2-06: the claim code ends with the request', () => {
    it('is returned only while the request waits at Mark to Release, never after Released', async () => {
      const id = await marked();
      const waiting = await mine(id);
      assert.match(waiting.claim_code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
      assert.ok(waiting.claim_code_expires_at);
      await move(tawad1, id, { to: 'Released', released_to: 'Sample Resident', claim_code: waiting.claim_code });
      const done = await mine(id);
      assert.equal(done.status, 'Released');
      assert.equal(done.claim_code, null);
      assert.equal(done.claim_code_expires_at, null);
      const listed = (await call('GET', '/citizen/requests', ben.h)).json();
      const row = (listed.items ?? listed).find((x: { id: string }) => x.id === id);
      assert.equal(row.claim_code, null, 'the list does not carry it either');
      await app.deps.background.drain();
      const released = (await app.deps.store.repo(C.notifications).all({ user_id: ben.userId })).filter((n) => n.kind !== 'request.ready');
      for (const n of released) assert.ok(!n.body.includes(waiting.claim_code), `no later notice repeats the code: ${n.kind}`);
    });

    it('is not returned after the request is Rejected at Mark to Release', async () => {
      const id = await marked();
      assert.ok((await mine(id)).claim_code);
      await move(sa, id, {
        to: 'Rejected',
        reason: 'Synthetic: the document was issued in error.',
        guidance: 'Synthetic: file a new request.',
      });
      const r = await mine(id);
      assert.equal(r.status, 'Rejected');
      assert.equal(r.claim_code, null);
      assert.equal(r.claim_code_expires_at, null);
    });
  });

  describe('E2E2-07: the fee-assessed notice', () => {
    async function cedula() {
      const r = await call(
        'POST',
        '/citizen/requests',
        ben.h,
        await withRequiredFiles(app, ben.h, { client_uuid: randomUUID(), service_key: 'dokyu_cedula', payment_method: 'Onsite' }),
      );
      assert.equal(r.statusCode, 201, r.body);
      return r.json() as { id: string; reference_no: string };
    }
    const notes = async () => {
      await app.deps.background.drain();
      return (await app.deps.store.repo(C.notifications).all({ user_id: ben.userId })).filter(
        (n) => n.kind === 'case.request.fee_assessed',
      );
    };

    it('is emitted when the office sets the fee, and stays off while the deployment lists it off (Q-06)', async () => {
      await app.deps.store.run((tx) => setEnabledCaseNotices(tx, []));
      const r = await cedula();
      assert.equal((await call('POST', `/staff/requests/${r.id}/fee`, sa, { amount: 1250 })).statusCode, 200);
      const events = await app.deps.store.repo(C.outboxEvents).find({ where: { type: 'request.fee_assessed', entity_id: r.id } });
      assert.equal(events.length, 1, 'the event is emitted');
      const shown = await mine(r.id);
      assert.deepEqual(
        { ...events[0]!.payload },
        {
          user_id: ben.userId,
          reference: shown.referenceNumber,
          type_name: shown.typeName,
          kind: (await app.deps.store.repo(C.requests).get(r.id))!.kind,
          fee: '₱1,250.00',
          corrected: false,
        },
      );
      assert.deepEqual(await notes(), [], 'off when the setting does not list it');
    });

    it('reaches the resident out of the box (owner ruling of 18 Nov 2026), and says when a fee was changed', async () => {
      const r = await cedula();
      assert.equal((await call('POST', `/staff/requests/${r.id}/fee`, sa, { amount: 1250 })).statusCode, 200);
      let n = await notes();
      assert.equal(n.length, 1);
      // BE-22 wording: the title names the request and what changed; the body the service, the amount, what to do.
      assert.equal(n[0]!.title, `Fee to pay · ${(await mine(r.id)).referenceNumber}`);
      assert.match(n[0]!.body, /: the fee is ₱1,250\.00\. Open the request to see how to pay\.$/);
      assert.equal(n[0]!.deep_link, `milagros://requests/${r.id}`);
      assert.equal(n[0]!.data['service'], (await app.deps.store.repo(C.requests).get(r.id))!.kind, 'the app labels it by service (BE-15)');
      assert.equal((await call('POST', `/staff/requests/${r.id}/fee`, sa, { amount: 1300 })).statusCode, 200);
      n = await notes();
      assert.equal(n.length, 2);
      const ref = (await mine(r.id)).referenceNumber;
      assert.ok(n.some((x) => x.title === `Fee changed · ${ref}` && /the fee is now ₱1,300\.00\./.test(x.body)));
    });
  });

  describe('QA: payments carry the fee level the cashier rule uses (handled_by)', () => {
    it('the staff payment list and detail say barangay or lgu, as the request does', async () => {
      const pay = async (body: Record<string, unknown>, fee?: number) => {
        const r = await call(
          'POST',
          '/citizen/requests',
          ben.h,
          await withRequiredFiles(app, ben.h, { client_uuid: randomUUID(), payment_method: 'GCash', ...body }),
        );
        assert.equal(r.statusCode, 201, r.body);
        if (fee) assert.equal((await call('POST', `/staff/requests/${r.json().id}/fee`, sa, { amount: fee })).statusCode, 200);
        const intent = (await call('POST', `/citizen/payments/${r.json().id}/intent`, ben.h, { method: 'GCash' })).json();
        const done = await app.inject({
          method: 'POST',
          url: `${new URL(intent.payment.checkout_url).pathname}/complete`,
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          payload: 'outcome=paid',
        });
        assert.equal(done.statusCode, 200);
        return { request: r.json().id as string, payment: intent.payment.id as string };
      };
      const municipal = await pay({ service_key: 'dokyu_cedula' }, 300);
      const barangay = await pay({
        service_key: 'dokyu_barangay_certification',
        form_fields: { purpose: 'Synthetic scholarship application' },
        attachments: [{ requirement: 'One (1) valid government-issued ID', file_id: await uploadAs(app, ben.h) }],
      });
      const level = async (id: string) => (await app.deps.store.repo(C.requests).require(id)).handled_by;
      assert.equal(await level(municipal.request), 'lgu');
      assert.equal(await level(barangay.request), 'barangay');
      const list = (await call('GET', '/staff/payments?limit=50', sa)).json();
      const byId = new Map(list.items.map((p: { id: string; handled_by: string }) => [p.id, p.handled_by]));
      assert.equal(byId.get(municipal.payment), 'lgu');
      assert.equal(byId.get(barangay.payment), 'barangay');
      assert.equal((await call('GET', `/staff/payments/${municipal.payment}`, sa)).json().handled_by, 'lgu');
      assert.equal((await call('GET', `/staff/payments/${barangay.payment}`, sa)).json().handled_by, 'barangay');
      // The citizen's own payment view does not change shape.
      assert.ok(!('handled_by' in (await call('GET', '/citizen/payments', ben.h)).json().items[0]));
    });
  });

  describe('E2E2-10: the mock checkout opened from the app can be finished in a browser', () => {
    it('serves a page with Pay and Cancel, completes the payment through the signed webhook, and keeps the JSON for API clients', async () => {
      const r = (
        await call(
          'POST',
          '/citizen/requests',
          ben.h,
          await withRequiredFiles(app, ben.h, { client_uuid: randomUUID(), service_key: 'dokyu_cedula', payment_method: 'GCash' }),
        )
      ).json();
      assert.equal((await call('POST', `/staff/requests/${r.id}/fee`, sa, { amount: 1250 })).statusCode, 200);
      const intent = await call('POST', `/citizen/payments/${r.id}/intent`, ben.h, { method: 'GCash' });
      assert.equal(intent.statusCode, 201, intent.body);
      const path = new URL(intent.json().payment.checkout_url).pathname;
      // API client: unchanged JSON.
      const json = await app.inject({ method: 'GET', url: path });
      assert.equal(json.json().status, 'pending');
      // Browser: a page with plain forms (the CSP allows no script).
      const html = await app.inject({ method: 'GET', url: path, headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } });
      assert.equal(html.statusCode, 200);
      assert.match(String(html.headers['content-type']), /^text\/html/);
      assert.match(html.body, /TEST PAYMENT ONLY/);
      assert.match(html.body, /<form method="post" action="mock_[^"]+\/complete">/);
      assert.match(html.body, /Pay ₱1,250\.00 \(test only\)/);
      assert.ok(!/<script/i.test(html.body));
      // Submitting the form (urlencoded) completes the checkout: the request gets its receipt.
      const done = await app.inject({
        method: 'POST',
        url: `${path}/complete`,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'outcome=paid',
      });
      assert.equal(done.statusCode, 200, done.body);
      assert.match(done.body, /No real money was charged/);
      assert.match(done.body, /return to the Milagros app/);
      const after = await mine(r.id);
      assert.ok(after.receipt, 'the request now has its receipt');
      // A second submit does not pay twice.
      const again = await app.inject({
        method: 'POST',
        url: `${path}/complete`,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'outcome=paid',
      });
      assert.match(again.body, /already paid/);
      // Cancel leaves the request unpaid.
      const r2 = (
        await call(
          'POST',
          '/citizen/requests',
          ben.h,
          await withRequiredFiles(app, ben.h, { client_uuid: randomUUID(), service_key: 'dokyu_cedula', payment_method: 'GCash' }),
        )
      ).json();
      await call('POST', `/staff/requests/${r2.id}/fee`, sa, { amount: 500 });
      const p2 = new URL((await call('POST', `/citizen/payments/${r2.id}/intent`, ben.h, { method: 'GCash' })).json().payment.checkout_url)
        .pathname;
      const cancelled = await app.inject({
        method: 'POST',
        url: `${p2}/complete`,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'outcome=failed',
      });
      assert.match(cancelled.body, /not completed/);
      assert.equal((await mine(r2.id)).receipt, null);
      assert.equal(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/dev/payment-checkouts/mock_nope/complete',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            payload: 'outcome=paid',
          })
        ).statusCode,
        404,
      );
    });
  });
});
