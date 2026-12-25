import type { FastifyRequest } from 'fastify';
import { optionalPageAfterId } from '../../lib/pagination.ts';
import type { Deps } from '../../container.ts';
import { C, type PaymentRow, type ReconciliationRow, type RequestRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { absoluteUrl } from '../../lib/public-url.ts';
import { WebhookSignatureError, type OnlineMethod, type ProviderEvent } from '../../ports/payments.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { visibleBarangays } from '../access/engine.ts';
import { assertCan, assertInScope, assertSub, requireStaff, scopeList, type StaffContext } from '../access/service.ts';
import { tabByKey } from '../access/portal/nav.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange } from '../audit/no-change.ts';
import { definitionAt } from '../catalog/service.ts';
import { parseFee } from '../catalog/seed.ts';
import { manilaDate } from '../../lib/time.ts';
import { OPEN_REQUEST_STATUSES, cashierOffice, isOpenRequest, payMethodOf } from '../requests/dto.ts';
import { receiptFor } from '../requests/service.ts';
import { assertCashierFor, isCashierFor } from './cashier.ts';
import {
  assertOrNumberFree,
  ensureCounterPayment,
  expirePayment,
  feeCentavos,
  insertPayment,
  paysFee,
  readWithReceipt,
  refundDue,
  storeReceipt,
} from './rows.ts';
import { formatPeso } from '../../lib/format-money.ts';
import { formatDate } from '../../lib/format-date.ts';
import { recordNoun } from '../../lib/display-words.ts';

const ONLINE: readonly OnlineMethod[] = ['GCash', 'Maya'];
const isOnline = (m: string): m is OnlineMethod => (ONLINE as readonly string[]).includes(m);
const assessed = (r: RequestRow) => r.fee === 'Assessed by the office' || !/\d/.test(r.fee);

/** v1.1.5: `checkout_url` is absolute (PUBLIC_BASE_URL, else the request's origin); the mock stores a relative path. */
function paymentDto(p: PaymentRow, req?: FastifyRequest) {
  const url = p.status === 'pending' ? p.checkout_url : null;
  return {
    id: p.id,
    ref: p.ref,
    request_id: p.request_id,
    request_reference: p.request_ref,
    method: p.method,
    provider: p.provider,
    amount_centavos: p.amount_centavos,
    amount: formatPeso(p.amount_centavos),
    currency: p.currency,
    status: p.status,
    checkout_url: req ? absoluteUrl(req, url) : url,
    expires_at: p.expires_at,
    paid_at: p.paid_at,
    refunded_centavos: p.refunded_centavos,
    created_at: p.created_at,
    or_number: p.or_number ?? null,
  };
}

/** The paid request's level and status (null when the request is gone). */
type RequestOf = Pick<RequestRow, 'handled_by' | 'status' | 'receipt' | 'requires_payment' | 'fee'> | null;

/**
 * `handled_by` is the paid request's level (`barangay` or `lgu`), the value the cashier rule (`cashier.ts`) checks, so
 * the portal can offer "Mark paid" and refunds only to the cashier the fee belongs to (a Barangay Treasurer never takes
 * a municipal fee). Null only if the request is gone.
 */
function staffPaymentDto(p: PaymentRow, r: RequestOf, req?: FastifyRequest) {
  return {
    ...paymentDto(p, req),
    barangay: p.barangay,
    handled_by: r?.handled_by ?? null,
    item: p.item,
    // BE-11: paid for a request that then closed undelivered, or paid twice: refund it (POST …/refund).
    refund_due: refundDue(p, r),
    request_status: r?.status ?? null,
    provider_ref: p.provider_ref,
    recorded_by_user_id: p.recorded_by_user_id,
    refunds: p.refunds,
    reconciliation_id: p.reconciliation_id,
    events: p.events,
    version: p.version,
  };
}

/**
 * Marks a payment paid and gives the request its receipt (the receipt's reference is the payment ref; `orNumber` is the
 * paper Official Receipt's, when the cashier typed one).
 */
async function settle(
  tx: RepositoryFactory,
  deps: Deps,
  p: PaymentRow,
  at: string,
  by: { actor: string; user_id: string | null },
  providerEventId: string | null,
  orNumber: string | null = null,
) {
  const r = await tx.repo(C.requests).require(p.request_id);
  await assertOrNumberFree(tx, r, orNumber);
  const paid = await tx.repo(C.payments).update(
    p.id,
    {
      status: 'paid',
      paid_at: at,
      recorded_by_user_id: by.user_id,
      or_number: orNumber,
      events: [...p.events, { type: 'paid', at, provider_event_id: providerEventId }],
    },
    p.version,
  );
  // An old checkout page can still take a fee the office has since corrected: that amount does not pay the request.
  const pays = isOpenRequest(r) && paysFee(p, r);
  // The fee is paid: nothing else may still be waiting for it (an open checkout page, or the counter payment).
  if (r.receipt || pays || !isOpenRequest(r))
    for (const other of await tx.repo(C.payments).all({ request_id: r.id })) {
      if (other.id !== p.id && other.status === 'pending') await expirePayment(tx, other, 'superseded', at);
    }
  const back = `It is to be refunded at the ${cashierOffice(r)}.`;
  if (r.receipt) {
    // Paid twice (cash at the counter while a checkout was open): the first receipt stands and this one is owed back.
    const note = `Payment ${p.ref} received (${p.method}), but payment ${r.receipt.reference_number} already paid this ${recordNoun(r.kind)}. ${back}`;
    await tx.repo(C.requests).update(
      r.id,
      {
        status_history: [
          ...r.status_history,
          { status: r.status, at, remarks: note, actor: by.actor, by_user_id: by.user_id ?? r.applicant_user_id, kind: 'note' },
        ],
      },
      r.version,
    );
  } else {
    const note = pays
      ? `Payment ${p.ref} received (${p.method}).`
      : isOpenRequest(r)
        ? `Payment ${p.ref} received (${p.method}) for ${formatPeso(p.amount_centavos)}, but the fee is now ${r.fee}. ${back}`
        : `Payment ${p.ref} received after the ${recordNoun(r.kind)} closed (${r.status}). ${back}`;
    await tx.repo(C.requests).update(
      r.id,
      {
        ...(pays
          ? {
              payment_method: p.method,
              receipt: { ...receiptFor(r, p.method, p.ref, at), official_receipt_number: orNumber },
            }
          : {}),
        status_history: [
          ...r.status_history,
          { status: r.status, at, remarks: note, actor: by.actor, by_user_id: by.user_id ?? r.applicant_user_id, kind: 'note' },
        ],
      },
      r.version,
    );
  }
  await deps.events.emit(
    tx,
    {
      type: 'payment.paid',
      entity: 'payment',
      entity_id: p.id,
      payload: { user_id: p.user_id, ref: p.ref, request_ref: p.request_ref, amount: formatPeso(p.amount_centavos), method: p.method },
    },
    { actor_user_id: by.user_id, request_id: null },
  );
  return paid;
}

// ---- Citizen

async function myRequestRow(tx: RepositoryFactory, userId: string, id: string) {
  const repo = tx.repo(C.requests);
  const r = (await repo.get(id)) ?? (await repo.findOne({ reference_no: id }));
  if (!r || r.applicant_user_id !== userId) throw new AppError(404, 'NOT_FOUND', `No request or application "${id}"`);
  return r;
}

/** Starts (or resumes) an online checkout for one of my requests. Idempotent while a pending checkout is still valid. */
export async function createIntent(req: FastifyRequest, requestId: string, method: OnlineMethod) {
  const { user } = await requireCitizen(req);
  const { store, clock, refs, payments } = req.server.deps;
  const minutes = req.server.config.PAYMENT_CHECKOUT_MINUTES;
  return store.run(async (tx) => {
    const r = await readWithReceipt(tx, await myRequestRow(tx, user.id, requestId));
    if (!r.requires_payment) throw new AppError(409, 'NO_FEE', `This ${recordNoun(r.kind)} has no fee`);
    if (r.receipt) throw new AppError(409, 'ALREADY_PAID', `This ${recordNoun(r.kind)} is already paid`);
    if (!isOpenRequest(r)) throw new AppError(409, 'REQUEST_CLOSED', `The ${recordNoun(r.kind)} is ${r.status}`);
    if (assessed(r) && !r.fee_assessed) throw new AppError(409, 'FEE_NOT_SET', 'The office has not set the fee yet');
    const def = await definitionAt(tx, r.service_key, r.service_version);
    if (!def.payment.methods.includes(method))
      throw new AppError(400, 'PAYMENT_METHOD_INVALID', `Choose one of: ${def.payment.methods.filter(isOnline).join(', ')}`, {
        methods: def.payment.methods,
      });
    const now = clock.now();
    const open = (await tx.repo(C.payments).all({ request_id: r.id })).filter((p) => p.status === 'pending');
    const reusable = open.find((p) => p.method === method && p.provider !== 'counter' && p.expires_at && p.expires_at > now.toISOString());
    if (reusable) return { replay: true, payment: paymentDto(reusable, req) };
    // Only one live checkout per request: a new method supersedes the old one.
    for (const p of open.filter((x) => x.provider !== 'counter')) {
      await tx
        .repo(C.payments)
        .update(
          p.id,
          { status: 'expired', events: [...p.events, { type: 'superseded', at: now.toISOString(), provider_event_id: null }] },
          p.version,
        );
    }
    const ref = await refs.next('PAY');
    const expires_at = new Date(now.getTime() + minutes * 60_000).toISOString();
    const amount = feeCentavos(r.fee);
    const checkout = await payments.createCheckout({
      payment_ref: ref,
      amount_centavos: amount,
      method,
      description: `${r.type_name} ${r.reference_no}`,
      expires_at,
    });
    const row = await insertPayment(
      tx,
      r,
      {
        ref,
        method,
        provider: payments.name,
        status: 'pending',
        provider_ref: checkout.provider_ref,
        checkout_url: checkout.checkout_url,
        expires_at: checkout.expires_at,
      },
      now.toISOString(),
    );
    if (r.payment_method !== method) await tx.repo(C.requests).update(r.id, { payment_method: method }, r.version);
    return { replay: false, payment: paymentDto(row, req) };
  });
}

export async function myPayments(req: FastifyRequest) {
  const { user } = await requireCitizen(req);
  const { store } = req.server.deps;
  const rows = await store.repo(C.payments).all({ user_id: user.id });
  rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
  const ids = [...new Set(rows.filter((p) => p.status === 'paid').map((p) => p.request_id))];
  const found = ids.length
    ? await store.repo(C.requests).project({ in: { id: ids } }, ['id', 'status', 'receipt', 'requires_payment', 'fee'])
    : [];
  const requests = new Map(found.map((r) => [r.id, r]));
  return { items: rows.map((p) => ({ ...paymentDto(p, req), refund_due: refundDue(p, requests.get(p.request_id)) })) };
}

/** The mobile Receipt JSON for a paid payment of mine (by id or PAY reference). */
export async function myReceipt(req: FastifyRequest, id: string) {
  const { user } = await requireCitizen(req);
  const { store } = req.server.deps;
  const repo = store.repo(C.payments);
  const p = (await repo.get(id)) ?? (await repo.findOne({ ref: id }));
  if (!p || p.user_id !== user.id) throw new AppError(404, 'NOT_FOUND', `No receipt "${id}"`);
  if (p.status !== 'paid' && p.status !== 'refunded') throw new AppError(409, 'NOT_PAID', `Payment ${p.ref} is ${p.status}`);
  const r = await store.repo(C.requests).require(p.request_id);
  const rc = receiptFor(r, p.method, p.ref, p.paid_at ?? p.created_at);
  return {
    type: rc.type,
    amount: formatPeso(p.amount_centavos),
    referenceNumber: rc.reference_number,
    dateTime: rc.date_time,
    residentName: rc.resident_name,
    serviceName: rc.service_name,
    requestReferenceNumber: rc.request_reference_number,
    officialReceiptNumber: p.or_number ?? null,
    status: p.status,
    refundedCentavos: p.refunded_centavos,
  };
}

/**
 * BE-11: the dev mock gateway (checkout page, simulate) completes nothing for a closed request: 409 REQUEST_CLOSED, as
 * mark-paid, the counter payment and a new intent answer. A real gateway's webhook still records money that moved
 * (the late-payment path below: no receipt, the payment reads `refund_due`).
 */
export async function assertPayableRequest(store: RepositoryFactory, p: Pick<PaymentRow, 'request_id'>) {
  const r = await store.repo(C.requests).get(p.request_id);
  if (r && !isOpenRequest(r)) throw new AppError(409, 'REQUEST_CLOSED', `The ${recordNoun(r.kind)} is ${r.status}`, { status: r.status });
}

// ---- Webhooks

/** Verifies and applies a gateway webhook. A repeated event id is a no-op; an unknown provider is 404; a bad signature is 401. */
export async function handleWebhook(deps: Deps, provider: string, rawBody: string, headers: Record<string, string | string[] | undefined>) {
  if (provider !== deps.payments.name) throw new AppError(404, 'NOT_FOUND', `No payment provider "${provider}"`);
  let e: ProviderEvent;
  try {
    e = deps.payments.parseWebhook(rawBody, headers, deps.clock.now());
  } catch (err) {
    if (err instanceof WebhookSignatureError) throw new AppError(401, 'INVALID_SIGNATURE', err.message);
    throw new AppError(400, 'INVALID_WEBHOOK', 'Malformed webhook body');
  }
  return deps.store.run(async (tx) => {
    const seen = await tx.repo(C.paymentWebhookEvents).findOne({ provider, event_id: e.id });
    if (seen) return { received: true, duplicate: true, outcome: seen.outcome };
    const p = await tx.repo(C.payments).findOne({ provider_ref: e.provider_ref });
    const at = deps.clock.now().toISOString();
    let outcome: string;
    if (!p) outcome = 'unknown_payment';
    else if (e.type === 'payment.failed') {
      outcome = p.status === 'pending' ? 'failed' : `ignored_${p.status}`;
      if (p.status === 'pending')
        await tx
          .repo(C.payments)
          .update(p.id, { status: 'failed', events: [...p.events, { type: 'failed', at, provider_event_id: e.id }] }, p.version);
    } else if (p.status === 'paid' || p.status === 'refunded') outcome = 'already_paid';
    else if (e.amount_centavos !== p.amount_centavos) {
      outcome = 'amount_mismatch';
      await tx
        .repo(C.payments)
        .update(p.id, { events: [...p.events, { type: 'amount_mismatch', at, provider_event_id: e.id }] }, p.version);
    } else {
      // A late payment for an expired/failed checkout still counts: the money moved.
      await settle(tx, deps, p, e.occurred_at, { actor: 'Payment gateway', user_id: null }, e.id);
      outcome = 'paid';
    }
    await tx.repo(C.paymentWebhookEvents).insert({ provider, event_id: e.id, type: e.type, provider_ref: e.provider_ref, outcome });
    return { received: true, duplicate: false, outcome };
  });
}

/**
 * Expires online checkouts nobody paid in time (job `payments.expire`). BE-11: also voids a pending payment whose
 * request is already closed (one left from before BE-11, when closing a request did not void it).
 */
export async function expireStale(deps: Deps): Promise<number> {
  const now = deps.clock.now().toISOString();
  return deps.store.run(async (tx) => {
    const pending = await tx.repo(C.payments).all({ status: 'pending' });
    const ids = [...new Set(pending.map((p) => p.request_id))];
    const closed = new Set(
      (ids.length ? await tx.repo(C.requests).project({ in: { id: ids } }, ['id', 'status']) : [])
        .filter((r) => !isOpenRequest(r))
        .map((r) => r.id),
    );
    let n = 0;
    for (const p of pending) {
      const type = closed.has(p.request_id)
        ? 'voided'
        : p.provider !== 'counter' && p.expires_at !== null && p.expires_at <= now
          ? 'expired'
          : null;
      if (!type) continue;
      await tx
        .repo(C.payments)
        .update(p.id, { status: 'expired', events: [...p.events, { type, at: now, provider_event_id: null }] }, p.version);
      n++;
    }
    return n;
  });
}

// ---- Staff

const actor = (ctx: StaffContext) => ctx.actor.name;

async function paymentForStaff(tx: RepositoryFactory, ctx: StaffContext, id: string) {
  const repo = tx.repo(C.payments);
  const p = (await repo.get(id)) ?? (await repo.findOne({ ref: id }));
  if (!p) throw new AppError(404, 'NOT_FOUND', `No payment "${id}"`);
  assertInScope(ctx.person, 'payments', p.barangay);
  return p;
}

/** At most this many unpaid requests are listed for a search. */
const UNPAID_LIMIT = 20;

/**
 * PAY-01 (25 Dec 2026): the open requests a search finds whose fee is set and unpaid, with no payment waiting. The
 * resident chose GCash or Maya and never opened the payment page (or it ended), and now stands at the counter with cash.
 * The cashier records it with POST /staff/requests/{id}/payment.
 */
async function unpaidRequests(tx: RepositoryFactory, ctx: StaffContext, words: string[], barangay: string | undefined) {
  if (!words.length) return [];
  const found = (
    await tx.repo(C.requests).find({ where: { kind: 'dokyu', ...(barangay ? { barangay } : {}) }, in: { status: OPEN_REQUEST_STATUSES } })
  )
    .filter((r) => r.requires_payment && !r.receipt && parseFee(r.fee).amount !== null && isCashierFor(ctx.person, r))
    .filter((r) => {
      const text = [r.reference_no, r.applicant_name, r.type_name].join(' ').toLowerCase();
      return words.every((w) => text.includes(w));
    });
  const ids = found.map((r) => r.id);
  const waiting = new Set(
    (ids.length ? await tx.repo(C.payments).find({ where: { status: 'pending' }, in: { request_id: ids } }) : []).map((p) => p.request_id),
  );
  return found
    .filter((r) => !waiting.has(r.id))
    .sort((a, b) => b.submitted_at.localeCompare(a.submitted_at))
    .slice(0, UNPAID_LIMIT)
    .map((r) => ({
      request_id: r.id,
      request_reference: r.reference_no,
      applicant_name: r.applicant_name,
      type_name: r.type_name,
      item: r.item,
      barangay: r.barangay,
      handled_by: r.handled_by,
      method: payMethodOf(r),
      amount_centavos: feeCentavos(r.fee),
      amount: formatPeso(feeCentavos(r.fee)),
    }));
}

export async function staffPayments(
  req: FastifyRequest,
  q: {
    status?: string | undefined;
    method?: string | undefined;
    date?: string | undefined;
    request?: string | undefined;
    refund_due?: boolean | undefined;
    q?: string | undefined;
    barangay?: string | undefined;
    cursor?: string | undefined;
    limit?: number | undefined;
  },
) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'payments', 'Transactions');
  // v1.1.2: one barangay (resolved by the route); outside your scope → 403 OUT_OF_SCOPE.
  if (q.barangay) assertInScope(ctx.person, 'payments', q.barangay);
  let rows = scopeList(
    ctx.person,
    'payments',
    await req.server.deps.store.repo(C.payments).all(q.barangay ? { barangay: q.barangay } : {}),
    (p) => p.barangay,
  );
  if (q.status) rows = rows.filter((p) => p.status === q.status);
  if (q.method) rows = rows.filter((p) => p.method === q.method);
  if (q.date) rows = rows.filter((p) => manilaDate(new Date(p.paid_at ?? p.created_at)) === q.date);
  if (q.request) rows = rows.filter((p) => p.request_id === q.request || p.request_ref === q.request);
  const requestsOf = async (list: PaymentRow[]) => {
    const ids = [...new Set(list.map((p) => p.request_id))];
    const found = ids.length
      ? await req.server.deps.store
          .repo(C.requests)
          .project({ in: { id: ids } }, ['id', 'handled_by', 'status', 'receipt', 'requires_payment', 'fee', 'applicant_name', 'type_name'])
      : [];
    return new Map(found.map((r) => [r.id, r]));
  };
  if (q.refund_due) {
    rows = rows.filter((p) => p.status === 'paid');
    const of = await requestsOf(rows);
    rows = rows.filter((p) => refundDue(p, of.get(p.request_id)));
  }
  const words = (q.q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length) {
    const of = await requestsOf(rows);
    rows = rows.filter((p) => {
      const r = of.get(p.request_id);
      const text = [p.ref, p.or_number, p.request_ref, r?.applicant_name, r?.type_name].filter(Boolean).join(' ').toLowerCase();
      return words.every((w) => text.includes(w));
    });
  }
  rows.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
  const page = optionalPageAfterId(rows, q.cursor, q.limit);
  const requests = await requestsOf(page.items);
  return {
    items: page.items.map((p) => staffPaymentDto(p, requests.get(p.request_id) ?? null, req)),
    total: rows.length,
    paid_centavos: rows.filter((p) => p.status === 'paid').reduce((n, p) => n + p.amount_centavos - p.refunded_centavos, 0),
    // On the first page only, and only where an unpaid fee belongs: the whole list or the pending one.
    unpaid_requests:
      q.cursor || q.date || q.refund_due || (q.status && q.status !== 'pending')
        ? []
        : (await unpaidRequests(req.server.deps.store, ctx, words, q.barangay)).filter((r) => !q.method || r.method === q.method),
    next_cursor: page.next_cursor,
  };
}

export async function staffPayment(req: FastifyRequest, id: string) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'payments', 'Transactions');
  const p = await paymentForStaff(req.server.deps.store, ctx, id);
  return staffPaymentDto(p, await req.server.deps.store.repo(C.requests).get(p.request_id), req);
}

/**
 * Cash taken at the counter for a request (used by POST /staff/requests/:id/payment): settles the pending counter payment,
 * or records a new paid one. The caller has checked Process on the item and writes the audit row.
 */
export async function recordCounterPayment(
  tx: RepositoryFactory,
  deps: Deps,
  ctx: StaffContext,
  r: RequestRow,
  method: string,
  orNumber: string | null = null,
): Promise<PaymentRow> {
  const at = deps.clock.now().toISOString();
  const pending = (await tx.repo(C.payments).all({ request_id: r.id })).find((p) => p.status === 'pending' && p.provider === 'counter');
  if (pending && pending.method === method && pending.amount_centavos === feeCentavos(r.fee)) {
    return settle(tx, deps, pending, at, { actor: actor(ctx), user_id: ctx.user.id }, null, orNumber);
  }
  if (pending)
    await tx
      .repo(C.payments)
      .update(
        pending.id,
        { status: 'expired', events: [...pending.events, { type: 'superseded', at, provider_event_id: null }] },
        pending.version,
      );
  const row = await insertPayment(
    tx,
    r,
    { ref: await deps.refs.next('PAY'), method: method as 'Onsite', provider: 'counter', status: 'pending' },
    at,
  );
  return settle(tx, deps, row, at, { actor: actor(ctx), user_id: ctx.user.id }, null, orNumber);
}

/** The cashier marks an Onsite (counter) payment as paid (v1.1.6: Treasurer roles and the Super Admin, see cashier.ts). */
export async function markPaid(req: FastifyRequest, id: string, orNumber: string | null = null) {
  const ctx = await requireStaff(req);
  const deps = req.server.deps;
  return deps.store.run(async (tx) => {
    const p = await paymentForStaff(tx, ctx, id);
    const r = await readWithReceipt(tx, await tx.repo(C.requests).require(p.request_id));
    assertCashierFor(ctx.person, r);
    // BE-11: as POST /staff/requests/{id}/payment: a closed request takes no payment (its pending one was voided).
    if (!isOpenRequest(r)) throw new AppError(409, 'REQUEST_CLOSED', `The ${recordNoun(r.kind)} is ${r.status}`, { status: r.status });
    if (p.status !== 'pending') throw new AppError(409, 'PAYMENT_NOT_PENDING', `Payment ${p.ref} is ${p.status}`);
    if (p.provider !== 'counter') throw new AppError(409, 'ONLINE_PAYMENT', 'Online payments are confirmed by the gateway, not by staff');
    if (r.receipt) throw new AppError(409, 'ALREADY_PAID', `This ${recordNoun(r.kind)} is already paid`);
    const paid = await settle(tx, deps, p, deps.clock.now().toISOString(), { actor: actor(ctx), user_id: ctx.user.id }, null, orNumber);
    await appendAudit(tx, req, {
      action: 'payment.mark_paid',
      entity: 'payment',
      entity_id: p.id,
      before: { status: p.status },
      after: { status: 'paid', ref: p.ref, request: r.reference_no, or_number: orNumber },
    });
    return staffPaymentDto(paid, await tx.repo(C.requests).require(r.id), req);
  });
}

/**
 * Refunds all or part of a paid payment (Refund on payments, and v1.1.6: a cashier role, see cashier.ts). A full
 * refund before release takes the receipt back. When that money was taken at the counter and the request is still open,
 * the fee waits at the counter again as a new pending payment, as at filing: without it no cashier could record it.
 */
export async function refund(req: FastifyRequest, id: string, body: { reason: string; amount_centavos?: number | undefined }) {
  const ctx = await requireStaff(req);
  const deps = req.server.deps;
  assertSub(ctx.person, 'payments', 'Transactions');
  assertCan(ctx.person, 'payments', 'Transactions', 'Refund');
  return deps.store.run(async (tx) => {
    const p = await paymentForStaff(tx, ctx, id);
    const found = await tx.repo(C.requests).require(p.request_id);
    assertCashierFor(ctx.person, found);
    if (p.status !== 'paid') throw new AppError(409, 'NOT_REFUNDABLE', `Payment ${p.ref} is ${p.status}`);
    const left = p.amount_centavos - p.refunded_centavos;
    const amount = body.amount_centavos ?? left;
    if (amount > left) throw new AppError(400, 'REFUND_TOO_LARGE', `At most ${formatPeso(left)} can be refunded`, { max_centavos: left });
    const at = deps.clock.now().toISOString();
    const r = await storeReceipt(tx, found, at);
    // Cash and the app's instant mock payment are refunded at the counter; the gateway refunds its own payments.
    const refund_ref =
      p.provider === deps.payments.name && p.provider_ref
        ? (await deps.payments.refund({ provider_ref: p.provider_ref, amount_centavos: amount, reason: body.reason })).refund_ref
        : `${p.ref}-R${p.refunds.length + 1}`;
    const refunded = p.refunded_centavos + amount;
    const full = refunded === p.amount_centavos;
    const updated = await tx.repo(C.payments).update(
      p.id,
      {
        refunded_centavos: refunded,
        status: full ? 'refunded' : 'paid',
        refunds: [...p.refunds, { refund_ref, amount_centavos: amount, reason: body.reason, by: actor(ctx), at }],
        events: [...p.events, { type: full ? 'refunded' : 'partially_refunded', at, provider_event_id: null }],
      },
      p.version,
    );
    const takeBack = full && r.receipt?.reference_number === p.ref && r.status !== 'Released';
    // Paid twice: refunding the payment the receipt names leaves the other one, so the receipt moves to it.
    const other = takeBack
      ? (await tx.repo(C.payments).all({ request_id: r.id })).find(
          (x) => x.id !== p.id && x.status === 'paid' && x.refunded_centavos === 0 && paysFee(x, r),
        )
      : undefined;
    const after = await tx.repo(C.requests).update(
      r.id,
      {
        ...(other
          ? {
              payment_method: other.method,
              receipt: {
                ...receiptFor(r, other.method, other.ref, other.paid_at ?? at),
                official_receipt_number: other.or_number ?? null,
              },
            }
          : takeBack
            ? { receipt: null }
            : {}),
        status_history: [
          ...r.status_history,
          {
            status: r.status,
            at,
            remarks: `${full ? 'Refunded' : 'Partly refunded'} ${formatPeso(amount)} of payment ${p.ref}: ${body.reason}`,
            actor: actor(ctx),
            by_user_id: ctx.user.id,
            kind: 'note',
          },
        ],
      },
      r.version,
    );
    if (takeBack && p.provider === 'counter') await ensureCounterPayment(tx, deps.refs, { ...after, payment_method: 'Onsite' }, at);
    await appendAudit(tx, req, {
      action: 'payment.refund',
      entity: 'payment',
      entity_id: p.id,
      before: { status: p.status, refunded_centavos: p.refunded_centavos },
      after: { status: updated.status, ref: p.ref, refunded_centavos: refunded, refund_ref, reason: body.reason },
    });
    await deps.events.emit(
      tx,
      {
        type: 'payment.refunded',
        entity: 'payment',
        entity_id: p.id,
        payload: { user_id: p.user_id, ref: p.ref, amount: formatPeso(amount), request_ref: p.request_ref },
      },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
    return staffPaymentDto(updated, r, req);
  });
}

// ---- Reconciliation (LGU-wide: the Treasurer/Accountant compare our books with the gateway's settlement report)

function assertLguWide(ctx: StaffContext) {
  if (visibleBarangays(ctx.person, tabByKey('payments')) !== null)
    throw new AppError(403, 'LGU_SCOPE_REQUIRED', 'Reconciliation covers the whole LGU');
}

async function compare(tx: RepositoryFactory, deps: Deps, date: string) {
  const paidThatDay = (await tx.repo(C.payments).all()).filter(
    (p) => p.paid_at && manilaDate(new Date(p.paid_at)) === date && (p.status === 'paid' || p.status === 'refunded'),
  );
  const totals = new Map<string, { method: string; count: number; amount_centavos: number }>();
  for (const p of paidThatDay) {
    const t = totals.get(p.method) ?? { method: p.method, count: 0, amount_centavos: 0 };
    t.count += 1;
    t.amount_centavos += p.amount_centavos;
    totals.set(p.method, t);
  }
  const ours = paidThatDay.filter((p) => p.provider === deps.payments.name);
  const theirs = await deps.payments.settlementReport(date);
  const discrepancies: ReconciliationRow['discrepancies'] = [];
  let matched = 0;
  const matchedIds: string[] = [];
  for (const p of ours) {
    const line = theirs.find((l) => l.provider_ref === p.provider_ref);
    if (!line)
      discrepancies.push({
        provider_ref: p.provider_ref,
        payment_ref: p.ref,
        kind: 'missing_at_provider',
        ours: p.amount_centavos,
        theirs: null,
      });
    else if (line.amount_centavos !== p.amount_centavos)
      discrepancies.push({
        provider_ref: p.provider_ref,
        payment_ref: p.ref,
        kind: 'amount_mismatch',
        ours: p.amount_centavos,
        theirs: line.amount_centavos,
      });
    else {
      matched += 1;
      matchedIds.push(p.id);
    }
  }
  for (const l of theirs) {
    if (!ours.some((p) => p.provider_ref === l.provider_ref)) {
      const elsewhere = await tx.repo(C.payments).findOne({ provider_ref: l.provider_ref });
      discrepancies.push({
        provider_ref: l.provider_ref,
        payment_ref: elsewhere?.ref ?? null,
        kind: 'missing_here',
        ours: null,
        theirs: l.amount_centavos,
      });
    }
  }
  return { totals: [...totals.values()].sort((a, b) => a.method.localeCompare(b.method)), matched, matchedIds, discrepancies };
}

const discrepancyKey = (d: { provider_ref: string | null; payment_ref: string | null }) => d.provider_ref ?? d.payment_ref ?? '';
const reconDto = (date: string, c: Awaited<ReturnType<typeof compare>>, saved: ReconciliationRow | null) => ({
  date,
  totals: c.totals,
  matched: c.matched,
  discrepancies: c.discrepancies.map((d) => {
    const n = saved?.notes?.find((x) => x.key === discrepancyKey(d));
    return { ...d, note: n ? { text: n.note, by: n.by, at: n.at } : null };
  }),
  reconciled: saved
    ? { id: saved.id, by: saved.by, at: saved.created_at, matched: saved.matched, discrepancies: saved.discrepancies.length }
    : null,
});

export async function reconciliationPreview(req: FastifyRequest, date: string | undefined) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'payments', 'Reconciliation');
  assertLguWide(ctx);
  const deps = req.server.deps;
  const day = date ?? manilaDate(deps.clock.now());
  const c = await compare(deps.store, deps, day);
  return reconDto(day, c, await deps.store.repo(C.reconciliations).findOne({ date: day }));
}

export async function reconcile(req: FastifyRequest, date: string) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'payments', 'Reconciliation');
  assertCan(ctx.person, 'payments', 'Reconciliation', 'Reconcile');
  assertLguWide(ctx);
  const deps = req.server.deps;
  if (date >= manilaDate(deps.clock.now())) throw new AppError(409, 'DAY_NOT_OVER', 'Reconcile a day once it has ended (Manila time)');
  return deps.store.run(async (tx) => {
    if (await tx.repo(C.reconciliations).findOne({ date }))
      throw new AppError(409, 'ALREADY_RECONCILED', `${formatDate(date)} is already reconciled`);
    const c = await compare(tx, deps, date);
    const saved = await tx
      .repo(C.reconciliations)
      .insert({ date, by_user_id: ctx.user.id, by: actor(ctx), totals: c.totals, matched: c.matched, discrepancies: c.discrepancies });
    for (const id of c.matchedIds) await tx.repo(C.payments).update(id, { reconciliation_id: saved.id });
    await appendAudit(tx, req, {
      action: 'payment.reconcile',
      entity: 'reconciliation',
      entity_id: saved.id,
      before: null,
      after: { date, matched: c.matched, discrepancies: c.discrepancies.length },
    });
    return reconDto(date, c, saved);
  });
}

/**
 * v1.1.2: records what an unmatched payment of a reconciled day was (portal Reconciliation record page, Reconcile).
 * One note per discrepancy (provider_ref, else payment_ref); writing again replaces it, the same text is a no-op.
 */
export async function noteDiscrepancy(
  req: FastifyRequest,
  body: { date: string; provider_ref?: string | undefined; payment_ref?: string | undefined; note: string },
) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'payments', 'Reconciliation');
  assertCan(ctx.person, 'payments', 'Reconciliation', 'Reconcile');
  assertLguWide(ctx);
  const deps = req.server.deps;
  const key = body.provider_ref ?? body.payment_ref;
  if (!key)
    throw new AppError(400, 'VALIDATION_FAILED', 'Say which payment the note is for: its provider reference or its payment reference.', {
      field: 'provider_ref',
    });
  const note = body.note.trim();
  return deps.store.run(async (tx) => {
    const saved = await tx.repo(C.reconciliations).findOne({ date: body.date });
    if (!saved) throw new AppError(409, 'NOT_RECONCILED', `Reconcile ${formatDate(body.date)} first`);
    const d = saved.discrepancies.find((x) =>
      body.provider_ref ? x.provider_ref === body.provider_ref : x.payment_ref === body.payment_ref,
    );
    if (!d) throw new AppError(404, 'NOT_FOUND', `No discrepancy ${key} on ${formatDate(body.date)}`);
    const k = discrepancyKey(d);
    const notes = saved.notes ?? [];
    const prev = notes.find((n) => n.key === k);
    let row = saved;
    if (prev?.note === note) markNoChange(req);
    else {
      const entry = { key: k, note, by: actor(ctx), by_user_id: ctx.user.id, at: deps.clock.now().toISOString() };
      row = await tx.repo(C.reconciliations).update(saved.id, { notes: [...notes.filter((n) => n.key !== k), entry] }, saved.version);
      await appendAudit(tx, req, {
        action: 'payment.reconcile_note',
        entity: 'reconciliation',
        entity_id: saved.id,
        before: prev ?? null,
        after: entry,
      });
    }
    return reconDto(body.date, await compare(tx, deps, body.date), row);
  });
}
