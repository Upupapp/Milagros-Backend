import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { escapeHtml as esc, testCheckoutPage } from './test-checkout-page.ts';
import { staffGuard } from '../access/service.ts';
import { barangayFilter } from '../reference/barangay-ref.ts';
import { formatPeso } from '../../lib/format-money.ts';
import {
  assertPayableRequest,
  createIntent,
  handleWebhook,
  markPaid,
  myPayments,
  myReceipt,
  noteDiscrepancy,
  reconcile,
  reconciliationPreview,
  refund,
  staffPayment,
  staffPayments,
} from './service.ts';

const bearer = [{ bearerAuth: [] }];
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** The paper Official Receipt's number, typed by the cashier (Kim, 25 Dec 2026). Optional: older portals don't send it. */
export const OrNumber = z.string().trim().min(3).max(40).meta({
  description: 'The number on the paper Official Receipt handed to the resident (3 to 40 characters); shown on their receipt in the app',
});
const Payment = z
  .object({
    id: z.string(),
    ref: z.string(),
    request_id: z.string(),
    request_reference: z.string(),
    method: z.enum(['GCash', 'Maya', 'Onsite']),
    provider: z.string(),
    amount_centavos: z.number().int(),
    amount: z.string(),
    currency: z.literal('PHP'),
    status: z.enum(['pending', 'paid', 'failed', 'expired', 'refunded']).meta({
      description:
        'BE-11: `expired` also covers a payment voided because its request closed (Cancelled or Rejected) before it was paid (event `voided`)',
    }),
    checkout_url: z.string().nullable().meta({
      description:
        'Pending online payments only. v1.1.5: an absolute URL (PUBLIC_BASE_URL, else the origin the request came in on, e.g. the LAN address under dev:lan); it was a server-relative path for the mock gateway.',
    }),
    expires_at: z.string().nullable(),
    paid_at: z.string().nullable(),
    refunded_centavos: z.number().int(),
    created_at: z.string(),
    or_number: z.string().nullable().meta({
      description: 'The paper Official Receipt number the cashier recorded; null when none was (and for online payments)',
    }),
  })
  .meta({ id: 'Payment', description: 'A payment for a request. Amounts are integer centavos; `amount` is the display label.' });
const MyPayment = Payment.extend({
  refund_due: z.boolean().meta({
    description:
      'true while this money is owed back to the resident: the request closed undelivered, another payment already paid it, or the fee was corrected after this was paid',
  }),
}).meta({ id: 'MyPayment' });
const StaffPayment = Payment.extend({
  barangay: z.string(),
  handled_by: z.enum(['barangay', 'lgu']).nullable().meta({
    description:
      "Sakuna v2 (E2E QA): the paid request's level, as the cashier rule uses it: a `lgu` (municipal) fee is taken and refunded only by the municipal Treasurer's Office, never a Barangay Treasurer (403 WRONG_LEVEL). Null only if the request no longer exists.",
  }),
  item: z.string(),
  provider_ref: z.string().nullable(),
  recorded_by_user_id: z.string().nullable(),
  refunds: z.array(
    z.object({ refund_ref: z.string(), amount_centavos: z.number().int(), reason: z.string(), by: z.string(), at: z.string() }),
  ),
  reconciliation_id: z.string().nullable(),
  events: z.array(z.object({ type: z.string(), at: z.string(), provider_event_id: z.string().nullable() })),
  version: z.number().int(),
  refund_due: z.boolean().meta({
    description:
      'BE-11: true while the payment is paid (not fully refunded) and its request closed undelivered (Cancelled or Rejected, final or not), another payment already paid the request, or it was for a fee the office has since corrected: a cashier refunds it with POST /staff/payments/{id}/refund. The request history carries a note saying so.',
  }),
  request_status: z
    .string()
    .nullable()
    .meta({ description: "BE-11: the paid request's current status (null only if the request no longer exists)" }),
}).meta({ id: 'StaffPayment' });
const UnpaidRequest = z
  .object({
    request_id: z.string(),
    request_reference: z.string(),
    applicant_name: z.string(),
    type_name: z.string(),
    item: z.string(),
    barangay: z.string(),
    handled_by: z.enum(['barangay', 'lgu']),
    method: z.string().nullable().meta({ description: 'How the resident chose to pay' }),
    amount_centavos: z.number().int(),
    amount: z.string(),
  })
  .meta({ id: 'UnpaidRequest', description: 'An open request with a fee to pay and no payment waiting' });
const Receipt = z
  .object({
    type: z.enum(['free', 'gcash', 'maya', 'onsite']),
    amount: z.string(),
    referenceNumber: z.string(),
    dateTime: z.string(),
    residentName: z.string(),
    serviceName: z.string(),
    requestReferenceNumber: z.string(),
    officialReceiptNumber: z.string().nullable().meta({ description: 'The paper Official Receipt number, when the cashier recorded one' }),
    status: z.enum(['paid', 'refunded']),
    refundedCentavos: z.number().int(),
  })
  .meta({ id: 'PaymentReceipt', description: 'The mobile Receipt JSON (camelCase, as Receipt.fromJson reads it) plus refund state.' });
const Reconciliation = z
  .object({
    date: z.string(),
    totals: z.array(z.object({ method: z.string(), count: z.number().int(), amount_centavos: z.number().int() })),
    matched: z.number().int(),
    discrepancies: z.array(
      z.object({
        provider_ref: z.string().nullable(),
        payment_ref: z.string().nullable(),
        kind: z.enum(['missing_at_provider', 'missing_here', 'amount_mismatch']),
        ours: z.number().int().nullable(),
        theirs: z.number().int().nullable(),
        note: z
          .object({ text: z.string(), by: z.string(), at: z.string() })
          .nullable()
          .meta({ description: 'v1.1.2: what staff recorded the unmatched payment to be (POST /staff/reconciliation/notes)' }),
      }),
    ),
    reconciled: z
      .object({ id: z.string(), by: z.string(), at: z.string(), matched: z.number().int(), discrepancies: z.number().int() })
      .nullable(),
  })
  .meta({ id: 'Reconciliation' });

export const paymentRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/citizen/payments/:requestId/intent',
    {
      schema: {
        tags: ['payments'],
        operationId: 'createPaymentIntent',
        summary: 'Start (or resume) an online checkout for my request',
        description:
          'Returns a `checkout_url` to open. The gateway confirms by webhook; the request gets its receipt then. Repeating the call while the checkout is valid returns the same payment (200, `replay: true`).',
        security: bearer,
        params: z.object({ requestId: z.string().min(1) }),
        body: z.object({ method: z.enum(['GCash', 'Maya']) }),
        response: {
          200: z.object({ replay: z.boolean(), payment: Payment }),
          201: z.object({ replay: z.boolean(), payment: Payment }),
          ...errorResponses(400, 401, 403, 404, 409),
        },
      },
    },
    async (req, reply) => {
      const out = await createIntent(req, req.params.requestId, req.body.method);
      return reply.code(out.replay ? 200 : 201).send(out);
    },
  );

  app.get(
    '/citizen/payments',
    {
      schema: {
        tags: ['payments'],
        operationId: 'listMyPayments',
        summary: 'My payments, newest first',
        security: bearer,
        response: { 200: z.object({ items: z.array(MyPayment) }), ...errorResponses(401, 403) },
      },
    },
    async (req) => myPayments(req),
  );

  app.get(
    '/citizen/receipts/:id',
    {
      schema: {
        tags: ['payments'],
        operationId: 'getMyReceipt',
        summary: 'Receipt for one of my paid payments (payment id or PAY reference)',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        response: { 200: Receipt, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => myReceipt(req, req.params.id),
  );

  app.get(
    '/staff/payments',
    {
      preHandler: staffGuard({ tab: 'payments', sub: 'Transactions' }),
      schema: {
        tags: ['payments'],
        operationId: 'listPayments',
        summary: 'Payments in my barangays (Payments → Transactions)',
        security: bearer,
        querystring: z.object({
          status: z.enum(['pending', 'paid', 'failed', 'expired', 'refunded']).optional(),
          method: z.enum(['GCash', 'Maya', 'Onsite']).optional(),
          date: Day.optional(),
          request: z.string().optional(),
          refund_due: z.stringbool().optional().meta({ description: 'true: only payments owed back to the resident' }),
          q: z.string().max(100).optional().meta({
            description: 'Words found in the payment, request or Official Receipt number, the resident or the service (all of them)',
          }),
          barangay: z.string().optional().meta({ description: 'v1.1.2: one barangay by name; 403 OUT_OF_SCOPE outside your barangays' }),
          barangay_id: z.uuid().optional().meta({ description: 'v1.1.2: one barangay by id (same rules as `barangay`)' }),
          cursor: z.string().optional(),
          limit: z.coerce
            .number()
            .int()
            .min(1)
            .max(200)
            .optional()
            .meta({ description: 'v1.1.2: opt-in paging; without `limit` or `cursor` the whole list comes back as before' }),
        }),
        response: {
          200: z.object({
            items: z.array(StaffPayment),
            total: z.number().int().meta({ description: 'v1.1.2: the full filtered count' }),
            paid_centavos: z.number().int().meta({ description: 'Paid, less refunds, over the full filtered list (not only this page)' }),
            unpaid_requests: z.array(UnpaidRequest).meta({
              description:
                'With `q`, for a cashier: open requests found whose fee is set and unpaid with no payment waiting (GCash or Maya chosen, never started). Cash for one is recorded with POST /staff/requests/{id}/payment. At most 20.',
            }),
            next_cursor: z.string().nullable().meta({ description: 'v1.1.2: null on the last page (always null without paging)' }),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => {
      const { barangay, barangay_id, ...q } = req.query;
      return staffPayments(req, { ...q, barangay: await barangayFilter(app.deps.store, { barangay, barangay_id }) });
    },
  );

  app.get(
    '/staff/payments/:id',
    {
      preHandler: staffGuard({ tab: 'payments', sub: 'Transactions' }),
      schema: {
        tags: ['payments'],
        operationId: 'getPayment',
        summary: 'One payment (id or PAY reference)',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        response: { 200: StaffPayment, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => staffPayment(req, req.params.id),
  );

  app.post(
    '/staff/payments/:id/mark-paid',
    {
      schema: {
        tags: ['payments'],
        operationId: 'markPaymentPaid',
        summary: 'Mark an Onsite payment as paid (cash at the counter)',
        description:
          'v1.1.6: cashier only: the Treasurer roles (`treasurer`, `treasurer-staff`; `barangay-treasurer` for barangay-handled fees in their barangays) and the Super Admin. Anyone else: 403 `CASHIER_ROLE_REQUIRED`. Online payments are confirmed by the gateway only. BE-11: 409 `REQUEST_CLOSED` (`details.status`) when the request is closed (Cancelled, Rejected, Released…); its pending payment was voided (`expired`, event `voided`) when it closed. The body is optional.',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        body: z.object({ or_number: OrNumber.optional() }).nullish(),
        response: { 200: StaffPayment, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => markPaid(req, req.params.id, req.body?.or_number ?? null),
  );

  app.post(
    '/staff/payments/:id/refund',
    {
      schema: {
        tags: ['payments'],
        operationId: 'refundPayment',
        summary: 'Refund all or part of a payment (Refund on payments)',
        description:
          "Omit `amount_centavos` for a full refund. A full refund before release takes the request's receipt back (it needs paying again). v1.1.6: also a cashier role (Treasurer roles or the Super Admin), else 403 `CASHIER_ROLE_REQUIRED`.",
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        body: z.object({ reason: z.string().trim().min(5).max(500), amount_centavos: z.number().int().positive().optional() }),
        response: { 200: StaffPayment, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => refund(req, req.params.id, req.body),
  );

  app.get(
    '/staff/reconciliation',
    {
      schema: {
        tags: ['payments'],
        operationId: 'getReconciliation',
        summary: "Compare a day's payments with the gateway settlement report (Manila day)",
        security: bearer,
        querystring: z.object({ date: Day.optional() }),
        response: { 200: Reconciliation, ...errorResponses(401, 403) },
      },
    },
    async (req) => reconciliationPreview(req, req.query.date),
  );

  app.post(
    '/staff/reconciliation',
    {
      schema: {
        tags: ['payments'],
        operationId: 'reconcileDay',
        summary: "Close a past day's reconciliation (Reconcile on payments; once per day)",
        security: bearer,
        body: z.object({ date: Day }),
        response: { 200: Reconciliation, ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req) => reconcile(req, req.body.date),
  );

  app.post(
    '/staff/reconciliation/notes',
    {
      schema: {
        tags: ['payments'],
        operationId: 'noteReconciliationDiscrepancy',
        summary: 'Record what an unmatched payment was (v1.1.2; Reconcile on payments)',
        description:
          'For a reconciled day. Name the discrepancy by `provider_ref` (or `payment_ref` when it has none). One note per discrepancy: writing again replaces it (the same text is a no-op). 409 NOT_RECONCILED, 404 for an unknown discrepancy. Audited.',
        security: bearer,
        body: z.object({
          date: Day,
          provider_ref: z.string().min(1).optional(),
          payment_ref: z.string().min(1).optional(),
          note: z.string().trim().min(5).max(500),
        }),
        response: { 200: Reconciliation, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => noteDiscrepancy(req, req.body),
  );
};

/** Gateway webhooks: the signature is over the exact bytes, so this plugin keeps the JSON body as a raw string. */
export const paymentWebhookRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));
  app.post(
    '/webhooks/payments/:provider',
    {
      schema: {
        tags: ['payments'],
        operationId: 'paymentWebhook',
        summary: 'Payment gateway webhook (signed; a repeated event is a no-op)',
        description: 'Mock provider: header `x-mock-signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">`, 5-minute window.',
        params: z.object({ provider: z.string().min(1) }),
        response: {
          200: z.object({ received: z.boolean(), duplicate: z.boolean(), outcome: z.string() }),
          ...errorResponses(400, 401, 404),
        },
      },
    },
    async (req) =>
      handleWebhook(
        req.server.deps,
        req.params.provider,
        typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}),
        req.headers,
      ),
  );
};

const RETURN_TEXT = 'You can close this page and return to the Milagros app.';
/** True when a browser asks for a page: text/html accepted and JSON not asked for. */
const wantsHtml = (accept: string | undefined) => !!accept && /text\/html/.test(accept) && !/application\/json/.test(accept);

/**
 * The mock gateway's checkout page: what "Open GCash/Maya" in the app leads to while every online payment is a test.
 * Served with demo sign-in and on staging with Firebase sign-in, and never in production. The link holds
 * a random reference that only the payer is given; paying still goes through the signed webhook and its checks.
 */
export const testCheckoutRoutes: FastifyPluginAsyncZod = async (app) => {
  // E2E2-10: a browser opening the checkout link (the app's "Open GCash/Maya") gets a page it can finish, not raw
  // JSON. Plain HTML forms only (the API's CSP allows no script or style); API clients still get the JSON.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) =>
    done(null, Object.fromEntries(new URLSearchParams(String(body)))),
  );
  app.get(
    '/dev/payment-checkouts/:providerRef',
    {
      schema: {
        tags: ['dev'],
        operationId: 'devMockCheckout',
        summary: 'Mock gateway checkout page (dev)',
        description:
          'JSON for API clients. A browser (Accept: text/html, without application/json) gets a plain page, marked as a test payment, with "Pay (test only)" and "Cancel" buttons that complete the checkout through the signed mock webhook (E2E2-10).',
        params: z.object({ providerRef: z.string().min(1) }),
        response: {
          200: z.object({
            provider_ref: z.string(),
            payment_ref: z.string(),
            amount: z.string(),
            status: z.string(),
            simulate: z.string(),
          }),
          ...errorResponses(404),
        },
      },
    },
    async (req, reply) => {
      const p = await req.server.deps.store.repo(C.payments).findOne({ provider_ref: req.params.providerRef });
      if (!p) throw new AppError(404, 'NOT_FOUND', 'No such checkout');
      const amount = formatPeso(p.amount_centavos);
      if (wantsHtml(req.headers.accept)) {
        const r = await req.server.deps.store.repo(C.requests).get(p.request_id);
        // Relative to this page's own URL (…/dev/payment-checkouts/<ref>), so it works behind any prefix or proxy.
        const action = `${encodeURIComponent(req.params.providerRef)}/complete`;
        const body =
          p.status === 'pending'
            ? `<p>This stands in for the ${esc(p.method)} page while online payments are being tested.</p><dl><dt>Amount</dt><dd>${esc(amount)}</dd><dt>For</dt><dd>${esc(r ? `${r.type_name} · ${r.reference_no}` : p.ref)}</dd><dt>Payment reference</dt><dd>${esc(p.ref)}</dd></dl>` +
              `<form method="post" action="${esc(action)}"><input type="hidden" name="outcome" value="paid"><button type="submit" class="pay">Pay ${esc(amount)} (test only)</button></form>` +
              `<form method="post" action="${esc(action)}"><input type="hidden" name="outcome" value="failed"><button type="submit">Cancel payment</button></form>`
            : `<p>This checkout is ${esc(p.status)}. ${RETURN_TEXT}</p>`;
        // An HTML page for browsers; the JSON schema above describes the API answer.
        return reply.type('text/html; charset=utf-8').send(testCheckoutPage(body) as never);
      }
      return {
        provider_ref: req.params.providerRef,
        payment_ref: p.ref,
        amount,
        status: p.status,
        simulate: `POST /api/v1/dev/payments/${p.id}/simulate {"outcome":"paid"|"failed"}`,
      };
    },
  );

  app.post(
    '/dev/payment-checkouts/:providerRef/complete',
    {
      schema: {
        tags: ['dev'],
        operationId: 'devCompleteMockCheckout',
        summary: 'Finish the mock checkout page (dev): sends the signed webhook and shows the result',
        description:
          'Form post from the dev checkout page (`outcome=paid|failed`). Answers an HTML page saying what happened and to return to the app.',
        params: z.object({ providerRef: z.string().min(1) }),
        body: z.object({ outcome: z.enum(['paid', 'failed']) }),
        response: { 200: z.string().meta({ description: 'An HTML page' }), ...errorResponses(400, 404, 409) },
      },
    },
    async (req, reply) => {
      const { deps } = req.server;
      const p = await deps.store.repo(C.payments).findOne({ provider_ref: req.params.providerRef });
      if (!p || !p.provider_ref) throw new AppError(404, 'NOT_FOUND', 'No such checkout');
      if (!deps.payments.signedEvent) throw new AppError(409, 'NOT_MOCK', 'Only test payments can be completed from this page.');
      if (req.body.outcome === 'paid') await assertPayableRequest(deps.store, p);
      let text: string;
      if (p.status !== 'pending') text = `This checkout is already ${p.status}.`;
      else {
        const { body, headers } = deps.payments.signedEvent(p.provider_ref, req.body.outcome, p.amount_centavos, deps.clock.now());
        const result = await handleWebhook(deps, deps.payments.name, body, headers);
        const after = await deps.store.repo(C.payments).require(p.id);
        text =
          after.status === 'paid'
            ? `Test payment ${p.ref} is recorded. No real money was charged. Your request now shows the receipt.`
            : `The payment was not completed (${result.outcome}). You can try again from the app.`;
      }
      return reply.type('text/html; charset=utf-8').send(testCheckoutPage(`<p>${esc(text)}</p><p>${RETURN_TEXT}</p>`));
    },
  );
};

/** Dev only: any pending online payment, by its id or PAY- number, gets the outcome asked for. */
export const paymentDevRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/dev/payments/:id/simulate',
    {
      schema: {
        tags: ['dev'],
        operationId: 'devSimulatePayment',
        summary: 'Simulate the gateway outcome for a pending checkout (sends a signed webhook)',
        params: z.object({ id: z.string().min(1) }),
        body: z.object({ outcome: z.enum(['paid', 'failed']), amount_centavos: z.number().int().positive().optional() }),
        response: {
          200: z.object({ received: z.boolean(), duplicate: z.boolean(), outcome: z.string() }),
          ...errorResponses(400, 404, 409),
        },
      },
    },
    async (req) => {
      const { deps } = req.server;
      const repo = deps.store.repo(C.payments);
      const p = (await repo.get(req.params.id)) ?? (await repo.findOne({ ref: req.params.id }));
      if (!p || !p.provider_ref) throw new AppError(404, 'NOT_FOUND', 'No online payment with that id');
      if (!deps.payments.signedEvent) throw new AppError(409, 'NOT_MOCK', 'Only test payments can be completed from this page.');
      if (req.body.outcome === 'paid') await assertPayableRequest(deps.store, p);
      const { body, headers } = deps.payments.signedEvent(
        p.provider_ref,
        req.body.outcome,
        req.body.amount_centavos ?? p.amount_centavos,
        deps.clock.now(),
      );
      return handleWebhook(deps, deps.payments.name, body, headers);
    },
  );
};
