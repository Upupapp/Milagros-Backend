import { C, type PaymentRow, type RequestRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { parseFee } from '../catalog/seed.ts';

/** Integer centavos for a fee label ("₱50.00" → 5000). Never floats past this point. */
export function feeCentavos(fee: string): number {
  const amount = parseFee(fee).amount;
  if (amount === null) throw new AppError(409, 'FEE_NOT_SET', 'Set the fee first');
  return Math.round(amount * 100);
}

export const pesos = (centavos: number) => `₱${(centavos / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

type NewPayment = Pick<PaymentRow, 'ref' | 'method' | 'provider' | 'status'> & Partial<Pick<PaymentRow, 'provider_ref' | 'checkout_url' | 'expires_at' | 'paid_at' | 'recorded_by_user_id'>>;

/** Inserts a payment row for a request (joins the caller's unit of work). */
export function insertPayment(tx: RepositoryFactory, r: RequestRow, p: NewPayment, at: string): Promise<PaymentRow> {
  return tx.repo(C.payments).insert({
    ref: p.ref, request_id: r.id, request_ref: r.reference_no, user_id: r.applicant_user_id, account_id: r.applicant_account_id,
    barangay: r.barangay, barangay_id: r.barangay_id, item: r.item, amount_centavos: feeCentavos(r.fee), currency: 'PHP',
    method: p.method, provider: p.provider, provider_ref: p.provider_ref ?? null, checkout_url: p.checkout_url ?? null, expires_at: p.expires_at ?? null,
    status: p.status, paid_at: p.paid_at ?? null, recorded_by_user_id: p.recorded_by_user_id ?? null, refunded_centavos: 0, refunds: [],
    reconciliation_id: null, events: [{ type: p.status === 'paid' ? 'paid' : 'created', at, provider_event_id: null }],
  });
}
