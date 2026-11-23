import { C, type PaymentRow, type RequestHistoryEntry, type RequestRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { parseFee } from '../catalog/seed.ts';

/** Integer centavos for a fee label ("₱50.00" → 5000). Never floats past this point. */
export function feeCentavos(fee: string): number {
  const amount = parseFee(fee).amount;
  if (amount === null) throw new AppError(409, 'FEE_NOT_SET', 'Set the fee first');
  return Math.round(amount * 100);
}

export const pesos = (centavos: number) =>
  `₱${(centavos / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

type NewPayment = Pick<PaymentRow, 'ref' | 'method' | 'provider' | 'status'> &
  Partial<Pick<PaymentRow, 'provider_ref' | 'checkout_url' | 'expires_at' | 'paid_at' | 'recorded_by_user_id'>>;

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
    refunded_centavos: 0,
    refunds: [],
    reconciliation_id: null,
    events: [{ type: p.status === 'paid' ? 'paid' : 'created', at, provider_event_id: null }],
  });
}

/** BE-11: a paid payment whose request closed undelivered (Cancelled or Rejected) and that is not fully refunded yet. */
export const refundDue = (
  p: Pick<PaymentRow, 'status' | 'amount_centavos' | 'refunded_centavos'>,
  requestStatus: string | null | undefined,
) => p.status === 'paid' && p.refunded_centavos < p.amount_centavos && (requestStatus === 'Rejected' || requestStatus === 'Cancelled');

/**
 * BE-11: the request is closing as `status` (Cancelled or Rejected, final or not). Its pending payments (counter or
 * online checkout) can no longer be paid: they become `expired` with a `voided` event. A payment already made stays
 * paid and is owed back: the returned history notes say so (the caller appends them after its own step), and the
 * payment reads `refund_due` until a cashier refunds it (POST /staff/payments/{id}/refund).
 */
export async function closeRequestPayments(
  tx: RepositoryFactory,
  r: Pick<RequestRow, 'id'>,
  status: string,
  at: string,
  by: { actor: string; user_id: string | null },
): Promise<RequestHistoryEntry[]> {
  const notes: RequestHistoryEntry[] = [];
  for (const p of await tx.repo(C.payments).all({ request_id: r.id })) {
    if (p.status === 'pending') {
      await tx
        .repo(C.payments)
        .update(p.id, { status: 'expired', events: [...p.events, { type: 'voided', at, provider_event_id: null }] }, p.version);
    } else if (refundDue(p, status)) {
      notes.push({
        status,
        at,
        remarks: `Payment ${p.ref} was made before the request closed (${status}): refund it.`,
        actor: by.actor,
        by_user_id: by.user_id,
        kind: 'note',
      });
    }
  }
  return notes;
}
