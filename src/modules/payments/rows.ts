import { C, type PaymentRow, type RequestHistoryEntry, type RequestRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { parseFee } from '../catalog/seed.ts';
import { formatPeso } from '../../lib/format-money.ts';
import type { ReferenceSequences } from '../reference/sequences.ts';
import { cashierOffice, isOpenRequest, payMethodOf } from '../requests/dto.ts';
import { receiptFor } from '../requests/service.ts';
import { recordNoun } from '../../lib/display-words.ts';

/** Integer centavos for a fee label ("₱50.00" → 5000). Never floats past this point. */
export function feeCentavos(fee: string): number {
  const amount = parseFee(fee).amount;
  if (amount === null) throw new AppError(409, 'FEE_NOT_SET', 'Set the fee first');
  return Math.round(amount * 100);
}

/** The payment is for the fee as it stands (the office can correct a fee while an old checkout page is still open). */
export const paysFee = (p: Pick<PaymentRow, 'amount_centavos'>, r: Pick<RequestRow, 'fee'>) =>
  parseFee(r.fee).amount !== null && p.amount_centavos === feeCentavos(r.fee);

type NewPayment = Pick<PaymentRow, 'ref' | 'method' | 'provider' | 'status'> &
  Partial<Pick<PaymentRow, 'provider_ref' | 'checkout_url' | 'expires_at' | 'paid_at' | 'recorded_by_user_id' | 'or_number'>>;

/** Inserts a payment row for a request (joins the caller's unit of work). */
export function insertPayment(tx: RepositoryFactory, r: RequestRow, p: NewPayment, at: string): Promise<PaymentRow> {
  return tx.repo(C.payments).insert({
    ref: p.ref,
    request_id: r.id,
    request_ref: r.reference_no,
    user_id: r.applicant_user_id,
    account_id: r.applicant_account_id!, // payments are only for filed requests, which have an account
    barangay: r.barangay,
    barangay_id: r.barangay_id,
    item: r.item,
    amount_centavos: feeCentavos(r.fee),
    currency: 'PHP',
    method: p.method,
    provider: p.provider,
    provider_ref: p.provider_ref ?? null,
    checkout_url: p.checkout_url ?? null,
    expires_at: p.expires_at ?? null,
    status: p.status,
    paid_at: p.paid_at ?? null,
    recorded_by_user_id: p.recorded_by_user_id ?? null,
    ...(p.or_number ? { or_number: p.or_number } : {}),
    refunded_centavos: 0,
    refunds: [],
    reconciliation_id: null,
    events: [{ type: p.status === 'paid' ? 'paid' : 'created', at, provider_event_id: null }],
  });
}

type PayableRequest = Pick<RequestRow, 'status' | 'receipt' | 'requires_payment' | 'fee'>;

/**
 * This payment pays an open request that carries no receipt: paid, nothing given back, exactly the fee as it stands. A
 * double payment refunded before 25 Dec 2026 left requests like this (the receipt went with the refunded payment).
 */
const paysOnFile = (p: Pick<PaymentRow, 'status' | 'amount_centavos' | 'refunded_centavos'>, r: PayableRequest) =>
  r.requires_payment && !r.receipt && isOpenRequest(r) && p.status === 'paid' && p.refunded_centavos === 0 && paysFee(p, r);

const payerOf = (r: RequestRow, payments: readonly PaymentRow[]) =>
  payments.filter((p) => paysOnFile(p, r)).sort((a, b) => a.ref.localeCompare(b.ref))[0];

const paidWith = (r: RequestRow, p: PaymentRow) => ({
  payment_method: p.method,
  receipt: { ...receiptFor(r, p.method, p.ref, p.paid_at ?? p.updated_at), official_receipt_number: p.or_number ?? null },
});

/** The request as it reads: with the receipt of a payment that already pays it (paysOnFile). Nothing is stored. */
export function withReceipt(r: RequestRow, payments: readonly PaymentRow[]): RequestRow {
  const p = payerOf(r, payments);
  return p ? { ...r, ...paidWith(r, p) } : r;
}

/** withReceipt, reading the request's own payments when it may need them. */
export async function readWithReceipt(tx: RepositoryFactory, r: RequestRow): Promise<RequestRow> {
  if (!r.requires_payment || r.receipt || !isOpenRequest(r)) return r;
  return withReceipt(r, await tx.repo(C.payments).all({ request_id: r.id }));
}

/** Staff act on a request that a payment already pays (paysOnFile): stores its receipt and ends what still waits for the fee. */
export async function storeReceipt(tx: RepositoryFactory, r: RequestRow, at: string): Promise<RequestRow> {
  if (!r.requires_payment || r.receipt || !isOpenRequest(r)) return r;
  const payments = await tx.repo(C.payments).all({ request_id: r.id });
  const paid = payerOf(r, payments);
  if (!paid) return r;
  for (const p of payments) if (p.status === 'pending') await expirePayment(tx, p, 'superseded', at);
  return tx.repo(C.requests).update(
    r.id,
    {
      ...paidWith(r, paid),
      status_history: [
        ...r.status_history,
        {
          status: r.status,
          at,
          remarks: `Payment ${paid.ref} pays this ${recordNoun(r.kind)}. No refund is needed.`,
          actor: 'System',
          by_user_id: null,
          kind: 'note',
        },
      ],
    },
    r.version,
  );
}

/**
 * BE-11: a paid payment, not fully refunded yet, that is owed back: its request closed undelivered (Cancelled or
 * Rejected), or (E2E 25 Dec 2026) the request does not carry its receipt: another payment already paid it, or this one
 * was for an amount that is no longer the fee. A payment that pays a request with no receipt (paysOnFile) is not.
 */
export const refundDue = (
  p: Pick<PaymentRow, 'ref' | 'status' | 'amount_centavos' | 'refunded_centavos'>,
  r: PayableRequest | null | undefined,
) =>
  p.status === 'paid' &&
  p.refunded_centavos < p.amount_centavos &&
  !!r &&
  !paysOnFile(p, r) &&
  (r.status === 'Rejected' || r.status === 'Cancelled' || r.receipt?.reference_number !== p.ref);

/** Ends a payment nobody can pay any more. A gateway that still takes the money is recorded all the same (settle). */
export const expirePayment = (tx: RepositoryFactory, p: PaymentRow, type: 'superseded' | 'voided', at: string) =>
  tx.repo(C.payments).update(p.id, { status: 'expired', events: [...p.events, { type, at, provider_event_id: null }] }, p.version);

/**
 * E2E 25 Dec 2026: an unpaid counter fee is always one pending payment with the fee as it stands, or no cashier can
 * record it: at filing, once the office sets or corrects the fee, after a refund, and when an appeal reopens the request.
 * Any other pending payment with an old amount ends. Does nothing while the fee is not set, and for a resident who
 * pays online (the app starts that payment). A payment of this fee that is already here and not given back (an online one
 * that arrived after the request closed) pays it instead: the resident is never asked twice. Returns the request as it is now.
 */
export async function ensureCounterPayment(
  tx: RepositoryFactory,
  refs: Pick<ReferenceSequences, 'next'>,
  r: RequestRow,
  at: string,
): Promise<RequestRow> {
  if (!r.requires_payment || r.receipt || !isOpenRequest(r) || parseFee(r.fee).amount === null) return r;
  const settled = await storeReceipt(tx, r, at);
  if (settled.receipt) return settled;
  const amount = feeCentavos(r.fee);
  const payments = await tx.repo(C.payments).all({ request_id: r.id });
  const pending = payments.filter((p) => p.status === 'pending');
  for (const p of pending.filter((x) => x.amount_centavos !== amount)) await expirePayment(tx, p, 'superseded', at);
  if (payMethodOf(r) !== 'Onsite' || pending.some((p) => p.provider === 'counter' && p.amount_centavos === amount)) return r;
  await insertPayment(tx, r, { ref: await refs.next('PAY'), method: 'Onsite', provider: 'counter', status: 'pending' }, at);
  return r;
}

/**
 * A paper Official Receipt number is used once: 409 when any payment already has it, the same resident's too (Kim, 27 Dec 2026),
 * and also when that one was refunded. "OR 1234567", "1234-567" and "1234567" are one number. A barangay's receipt booklet is
 * its own series.
 */
export async function assertOrNumberFree(tx: RepositoryFactory, r: Pick<RequestRow, 'handled_by' | 'barangay'>, orNumber: string | null) {
  if (!orNumber) return;
  const norm = (s: string) => {
    const bare = s.toUpperCase().replace(/[^\p{L}\p{N}]/gu, '');
    return bare.replace(/^OR(NO|NUMBER)?(?=\d)/, '') || s.trim();
  };
  const rows = (await tx.repo(C.payments).all({})).filter((p) => p.or_number && norm(p.or_number) === norm(orNumber));
  for (const p of rows) {
    const other = await tx.repo(C.requests).get(p.request_id);
    if (!other || other.handled_by !== r.handled_by || (r.handled_by === 'barangay' && other.barangay !== r.barangay)) continue;
    throw new AppError(409, 'OR_NUMBER_USED', `Official Receipt no. ${orNumber} is already on payment ${p.ref} (${p.request_ref})`, {
      field: 'or_number',
      payment_ref: p.ref,
    });
  }
}

/**
 * BE-11: the request is closing as `status` (Cancelled or Rejected, final or not). Its pending payments (counter or
 * online checkout) can no longer be paid: they become `expired` with a `voided` event. A payment already made stays
 * paid and is owed back: the returned history notes say so (the caller appends them after its own step), and the
 * payment reads `refund_due` until a cashier refunds it (POST /staff/payments/{id}/refund).
 */
export async function closeRequestPayments(
  tx: RepositoryFactory,
  r: PayableRequest & Pick<RequestRow, 'id' | 'handled_by' | 'barangay'>,
  status: string,
  at: string,
  by: { actor: string; user_id: string | null },
): Promise<RequestHistoryEntry[]> {
  const notes: RequestHistoryEntry[] = [];
  for (const p of await tx.repo(C.payments).all({ request_id: r.id })) {
    if (p.status === 'pending') {
      await expirePayment(tx, p, 'voided', at);
    } else if (refundDue(p, { ...r, status })) {
      notes.push({
        status,
        at,
        remarks: `Payment ${p.ref} is to be refunded at the ${cashierOffice(r)}: ${formatPeso(p.amount_centavos - p.refunded_centavos)}. The request closed (${status}) after it was paid.`,
        actor: by.actor,
        by_user_id: by.user_id,
        kind: 'note',
      });
    }
  }
  return notes;
}
