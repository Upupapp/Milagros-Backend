import type { FileRow, PaymentRow, RequestAttachment, RequestHistoryEntry, RequestRow, TulongPayoutRow } from '../../data/collections.ts';
import { MIME } from '../files/purposes.ts';
import { parseFee } from '../catalog/seed.ts';
import { STATUS_LABELS } from '../reference/data.ts';
import { refundDue, withReceipt } from '../payments/rows.ts';
import { formatPeso } from '../../lib/format-money.ts';

/** Days a resident has to appeal a rejection, counted from the day it was rejected (owner ruling, 3 October 2026). */
export const APPEAL_DAYS = 30;

/** The last day to appeal (Manila date, inclusive), from the rejection date (portal appealDeadline, mobile appealDeadline). */
export function appealDeadline(r: Pick<RequestRow, 'rejected_at' | 'status_history'>): string | null {
  const at = r.rejected_at ?? [...r.status_history].reverse().find((h) => h.status === 'Rejected')?.at ?? null;
  if (!at) return null;
  const day = new Date(new Date(at).getTime() + 8 * 3600_000);
  day.setUTCDate(day.getUTCDate() + APPEAL_DAYS);
  return day.toISOString().slice(0, 10);
}

export const DONE_STATUSES = new Set(['Rejected', 'Released', 'Completed', 'Cancelled', 'Archived']);
export const isOpenRequest = (r: Pick<RequestRow, 'status'>) => !DONE_STATUSES.has(r.status);
/** BE-11: closed without the document or help being given: a fee paid for it is owed back, a pending one is void. */
export const UNDELIVERED_STATUSES: ReadonlySet<string> = new Set(['Rejected', 'Cancelled']);

/**
 * BE-11: every history entry with its `kind`. Entries written since BE-11 carry it; older ones get the default: an
 * entry whose status equals the previous entry's status is a note (written without moving the status), else a step.
 */
export function historyWithKinds<T extends RequestHistoryEntry>(entries: readonly T[]): (T & { kind: 'step' | 'note' })[] {
  return entries.map((h, i) => ({ ...h, kind: h.kind ?? (i > 0 && entries[i - 1]!.status === h.status ? 'note' : 'step') }));
}
const APPROVED_STEPS = new Set(['Approved', 'Mark to Release']);
/**
 * Whether the latest rejection took an approval back ("Withdraw approval", Kim, 28 Dec 2026). The status stays Rejected;
 * this is read from the history: Rejected straight after an approval, still so while it is appealed (Under Review) and
 * once that is denied, no longer once the checks start again. A note repeats the status it was written in. The portal
 * (`core/withdrawn.ts`) and the app (`models/service_request.dart`) read it the same way.
 */
export function wasWithdrawn(r: Pick<RequestRow, 'status_history'>): boolean {
  const steps = r.status_history.map((h) => h.status);
  let i = steps.lastIndexOf('Rejected');
  while (i >= 0 && (steps[i] === 'Rejected' || steps[i] === 'Under Review')) i--;
  return i >= 0 && APPROVED_STEPS.has(steps[i]!);
}
/** Every canonical request status that is still open (an indexed `status IN (…)` for queues and counts). */
export const OPEN_REQUEST_STATUSES: readonly string[] = STATUS_LABELS.filter(
  (s) => s.kind === 'request' && !DONE_STATUSES.has(s.label),
).map((s) => s.label);

export function attachmentCategory(mime: string): RequestAttachment['category'] {
  if (mime.startsWith('image/')) return 'image';
  if (mime === MIME.pdf) return 'pdf';
  if (mime === MIME.docx) return 'docx';
  if (mime === MIME.mp4) return 'video';
  return 'other';
}

export function attachmentFrom(
  file: FileRow,
  label: string,
  at: string,
  reused: boolean,
  replaces: string | null = null,
): RequestAttachment {
  return {
    file_id: file.id,
    requirement_label: label,
    file_name: file.original_name ?? `${label}.${file.key.split('.').pop() ?? 'bin'}`,
    category: attachmentCategory(file.mime),
    size_bytes: file.size,
    added_at: at,
    reused,
    replaces_file_id: replaces,
  };
}

/** Where a counter fee is paid and refunded: only the Treasurer's offices take money (payments/cashier.ts). */
export const cashierOffice = (r: Pick<RequestRow, 'handled_by' | 'barangay'>) =>
  r.handled_by === 'barangay' ? `Barangay ${r.barangay} Treasurer's Office` : "Municipal Treasurer's Office";

/** How the fee is paid. A walk-in filed unpaid before 25 Dec 2026 has no method: it is paid at the counter, like one filed now. */
export const payMethodOf = (r: Pick<RequestRow, 'requires_payment' | 'payment_method'>) =>
  r.requires_payment ? (r.payment_method ?? 'Onsite') : r.payment_method;

type PayableRequestOf = NonNullable<Parameters<typeof refundDue>[1]>;
type RefundOf = PayableRequestOf & Pick<RequestRow, 'handled_by' | 'barangay' | 'given_back'>;

const refundOf = (r: RefundOf, state: 'due' | 'partial' | 'refunded', centavos: number, reference: string, at: string | null) => ({
  state,
  amount_centavos: centavos,
  amount: formatPeso(centavos),
  reference,
  office: cashierOffice(r),
  at,
});

/** What a cashier gave back last, of these payments. */
function givenBack(r: RefundOf, payments: readonly PaymentRow[]) {
  const back = payments
    .filter((p) => p.refunded_centavos > 0)
    .map((p) => ({ p, at: p.refunds.at(-1)?.at ?? p.updated_at }))
    .sort((x, y) => y.at.localeCompare(x.at))[0];
  if (!back) return null;
  const { p, at } = back;
  return refundOf(r, p.refunded_centavos < p.amount_centavos ? 'partial' : 'refunded', p.refunded_centavos, p.ref, at);
}

const owedOn = (r: RefundOf, payments: readonly PaymentRow[]) =>
  payments.filter((p) => refundDue(p, r)).sort((x, y) => x.ref.localeCompare(y.ref));
const leftOf = (payments: readonly PaymentRow[]) => payments.reduce((t, p) => t + p.amount_centavos - p.refunded_centavos, 0);

/**
 * The fee is paid, and another payment of the request is owed back or was given back (paid twice, or an old amount paid
 * before the fee was corrected). What `refund` already counts, once the request closed undelivered, is left out.
 */
export function otherRefundView(r: RefundOf, payments: readonly PaymentRow[]) {
  if (!r.receipt) return null;
  const others = payments.filter((p) => p.ref !== r.receipt!.reference_number);
  const due = owedOn(r, others);
  if (due.length && !UNDELIVERED_STATUSES.has(r.status)) return refundOf(r, 'due', leftOf(due), due[0]!.ref, null);
  return givenBack(
    r,
    others.filter((p) => !due.includes(p)),
  );
}

/**
 * E2E 25 Dec 2026: money going back to the resident, read from the request's own payments, so refunds made before the
 * request said so read the same. `due`: they paid and the request then closed undelivered, or the payment is for an amount
 * that is no longer the fee (nothing given back yet); `partial` and `refunded`: what a cashier gave back. Null when there
 * is nothing to say: also while a receipt stands on a request that was not closed undelivered, for any other payment.
 */
export function refundView(r: RefundOf, payments: readonly PaymentRow[]) {
  const receipt = r.receipt;
  const own = payments.find((p) => p.ref === receipt?.reference_number);
  const undelivered = UNDELIVERED_STATUSES.has(r.status);
  const due = receipt && !undelivered ? [] : owedOn(r, payments);
  // A receipt with no payment row behind it (filed before payments were kept) is owed back in full, unless the payment was
  // given back and deleted since under its retention rule: the request says so itself.
  const noted = receipt && !own ? r.given_back : null;
  const unlisted = undelivered && receipt && !own && !noted ? Math.round((parseFee(receipt.amount).amount ?? 0) * 100) : 0;
  const owed = unlisted + leftOf(due);
  if (owed > 0) return refundOf(r, 'due', owed, (due.find((p) => p === own) ?? due[0])?.ref ?? receipt!.reference_number, null);
  if (receipt && noted) {
    const paid = Math.round((parseFee(receipt.amount).amount ?? 0) * 100);
    const state = paid > noted.amount_centavos ? 'partial' : 'refunded';
    return refundOf(r, state, noted.amount_centavos, receipt.reference_number, noted.at);
  }
  return givenBack(r, receipt ? (own ? [own] : []) : payments);
}

/**
 * v1.1.5: what the resident owes. `fee_centavos` is the fee as it stands (the office's assessed amount once set; null
 * while a fee "Assessed by the office" is not set yet, and for free requests). `amount_due_centavos` is what is still
 * to pay: null while the fee is not set, 0 when nothing is due (free, or already receipted).
 */
function feeView(r: RequestRow) {
  const amount = r.requires_payment ? parseFee(r.fee).amount : null;
  const feeCentavos = amount === null ? null : Math.round(amount * 100);
  // BE-11: a closed request is not paid any more (its pending payment is void), so nothing is due on it.
  const closed = !isOpenRequest(r) && !r.receipt;
  const due = !r.requires_payment || r.receipt || closed ? 0 : feeCentavos;
  return {
    fee_assessed: r.fee_assessed,
    fee_centavos: feeCentavos,
    amount_due_centavos: due,
    amount_due: due === null ? null : formatPeso(due),
    payment_instructions:
      r.requires_payment && !r.receipt && !closed && payMethodOf(r) === 'Onsite'
        ? feeCentavos === null
          ? `The ${r.office} will set the fee. You will be notified; then pay it at the ${cashierOffice(r)} and show reference ${r.reference_no}. Your receipt is issued when staff record the payment.`
          : `Pay ${formatPeso(feeCentavos)} at the ${cashierOffice(r)} and show reference ${r.reference_no}. Your receipt is issued when staff record the payment.`
        : null,
    fee_status: !r.requires_payment
      ? ('free' as const)
      : r.receipt
        ? ('paid' as const)
        : closed
          ? ('closed' as const)
          : feeCentavos === null
            ? ('awaiting_assessment' as const)
            : ('due' as const),
  };
}

/** The claim code while the request waits at Mark to Release (not yet released), else null (E2E2-06). */
export function liveClaimCode(r: Pick<RequestRow, 'status' | 'release'>): string | null {
  return r.status === 'Mark to Release' && r.release && !r.release.released_at ? (r.release.claim_code ?? null) : null;
}

/** Tulong: the approved amount while the approval stands (a later rejection hides it), else null. */
export function amountApproved(r: Pick<RequestRow, 'status' | 'amount_approved_centavos'>): number | null {
  return ['Approved', 'Mark to Release', 'Released', 'Completed'].includes(r.status) ? (r.amount_approved_centavos ?? null) : null;
}

/** The record details the resident writes in Purpose instead of attaching a file ("Details of the record being requested"). */
const TEXT_ANSWER = /details of the record being requested/i;
/** Requirement lines the office does itself (mobile `_notResidentUploadedPhrasing`): "Brief interview / case assessment…". */
const OFFICE_STEP = /brief interview|case study|case assessment/i;
/** How a requirement is met: by a file, by what the resident typed in Purpose (X05, 25 Dec 2026), or by the office itself. */
export const answerOf = (requirement: string): 'file' | 'text' | 'office' =>
  TEXT_ANSWER.test(requirement) ? 'text' : OFFICE_STEP.test(requirement) ? 'office' : 'file';

/**
 * What cleared a flag: a granted appeal (it clears every open flag at the moment it is decided; no new file came in), or
 * the resident's correction, sent in the app or brought to the office. Null while the flag is open.
 */
const clearedBy = (r: Pick<RequestRow, 'appeal'>, resolvedAt: string | null) =>
  resolvedAt === null
    ? null
    : r.appeal?.state === 'granted' && r.appeal.decided_at === resolvedAt
      ? ('appeal' as const)
      : ('replacement' as const);

/** Tulong: what was handed over at release (the payout), as the request shows it. */
export type ReleasedPayout = Pick<TulongPayoutRow, 'form' | 'amount_centavos'>;

/** The mobile ServiceRequest JSON (ServiceRequest.fromJson keys), plus server fields (snake_case) the app may ignore. */
export function toMobileRequest(row: RequestRow, payout: ReleasedPayout | null, payments: readonly PaymentRow[]) {
  const r = withReceipt(row, payments);
  const approved = amountApproved(r);
  const released = payout?.amount_centavos ?? null;
  return {
    id: r.id,
    referenceNumber: r.reference_no,
    // The app reads a string; an imported past record with no resident linked has none.
    applicantId: r.applicant_account_id ?? '',
    applicantName: r.applicant_name,
    typeName: r.type_name,
    category: r.kind,
    office: r.office,
    purpose: r.purpose,
    // Only on an application the clean-up went over: what was written and uploaded is gone, who got the help stays.
    ...(r.cleared_at ? { cleared_at: r.cleared_at } : {}),
    submittedAt: r.submitted_at,
    status: r.status,
    statusHistory: historyWithKinds(r.status_history).map((h) => ({
      status: h.status,
      at: h.at,
      remarks: h.remarks,
      actor: h.actor,
      kind: h.kind,
    })),
    attachments: r.attachments.map((a) => ({
      id: a.file_id,
      fileName: a.file_name,
      category: a.category,
      sizeBytes: a.size_bytes,
      localPath: null,
      remoteUrl: null,
      addedAt: a.added_at,
      documentTypeLabel: a.requirement_label,
    })),
    citizenRemarks: r.citizen_remarks,
    adminRemarks: r.admin_remarks,
    rejectionGuidance: r.rejection_guidance,
    flaggedRequirements: r.flagged_requirements.map((f) => ({
      id: f.id,
      requirementLabel: f.requirement_label,
      answer: answerOf(f.requirement_label),
      reason: f.reason,
      flaggedAt: f.flagged_at,
      resolvedAt: f.resolved_at,
      cleared_by: clearedBy(r, f.resolved_at),
    })),
    expectedDays: r.expected_days,
    formFields: r.form_fields,
    requiresPayment: r.requires_payment,
    fee: r.fee,
    paymentMethod: payMethodOf(r),
    receipt: r.receipt
      ? {
          type: r.receipt.type,
          amount: r.receipt.amount,
          referenceNumber: r.receipt.reference_number,
          dateTime: r.receipt.date_time,
          residentName: r.receipt.resident_name,
          serviceName: r.receipt.service_name,
          requestReferenceNumber: r.receipt.request_reference_number,
          officialReceiptNumber: r.receipt.official_receipt_number ?? null,
        }
      : null,
    appeal: r.appeal
      ? {
          grounds: r.appeal.grounds,
          filedAt: r.appeal.filed_at,
          state: r.appeal.state,
          decision: r.appeal.decision,
          decidedAt: r.appeal.decided_at,
        }
      : null,
    // server extras
    refund: refundView(r, payments),
    other_refund: otherRefundView(r, payments),
    service_key: r.service_key,
    service_version: r.service_version,
    item: r.item,
    barangay: r.barangay,
    barangay_id: r.barangay_id,
    source: r.source,
    // E2E2-06: the claim code is shown only while the document waits at Mark to Release; once the request is Released
    // or Rejected it no longer opens anything, so it is not returned.
    claim_code: liveClaimCode(r),
    pickup: r.release?.pickup ?? null,
    claim_code_expires_at: liveClaimCode(r) ? r.release!.expires_at : null,
    appeal_until: r.status === 'Rejected' && !r.appeal ? appealDeadline(r) : null,
    ...feeView(r),
    amount_approved_centavos: approved,
    amount_approved: approved === null ? null : formatPeso(approved),
    amount_released_centavos: released,
    amount_released: released === null ? null : formatPeso(released),
    released_as: payout?.form ?? null,
    version: r.version,
  };
}
