/** Complete synthetic rows for the tests of what the daily clean-up deletes and what it keeps (26 Dec 2026). */
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  C,
  type FileRow,
  type IncidentRow,
  type PaymentRow,
  type RequestAttachment,
  type RequestReceipt,
  type RequestRow,
  type VerificationSubmissionRow,
} from '../src/data/collections.ts';
import { RETENTION_RECORDS, type SavedRules } from '../src/modules/retention/rules.ts';
import type { CollectionSpec, Row } from '../src/ports/repository.ts';

export const DAY = 86_400_000;
/** The moment `days` after `at` (before it with a minus), and `ms` later again. */
export const shift = (at: string, days: number, ms = 0) => new Date(Date.parse(at) + days * DAY + ms).toISOString();

const base = (created_at: string) => ({ id: randomUUID(), version: 1, created_at, updated_at: created_at });
const PLACE = { barangay: 'Tawad', barangay_id: 'synthetic-tawad' };
const NAME = 'Synthetic Resident';

/** A request filed on one day and, unless `ended` is null, ended with this status on another. */
export function requestRow(status: string, filed: string, ended: string | null, over: Partial<RequestRow> = {}): RequestRow {
  const row = base(filed);
  const step = (to: string, at: string) => ({ status: to, at, remarks: null, actor: 'Synthetic Staff', by_user_id: null });
  return {
    ...row,
    client_uuid: null,
    reference_no: `TST-REQ-${row.id}`,
    kind: 'dokyu',
    service_key: 'synthetic',
    service_version: 1,
    item: 'Synthetic item',
    type_name: 'Synthetic document',
    office: 'Synthetic office',
    handled_by: 'lgu',
    ...PLACE,
    applicant_user_id: null,
    applicant_account_id: null,
    applicant_name: NAME,
    purpose: 'Synthetic purpose',
    form_fields: {},
    status,
    status_history: [step('Pending Review', filed), ...(ended ? [step(status, ended)] : [])],
    attachments: [],
    flagged_requirements: [],
    received_requirements: [],
    citizen_remarks: null,
    admin_remarks: null,
    rejection_guidance: null,
    expected_days: '3 working days',
    requires_payment: false,
    fee: 'Free',
    payment_method: null,
    receipt: null,
    appeal: null,
    release: null,
    submitted_at: filed,
    closed_at: ended,
    rejected_at: status === 'Rejected' ? ended : null,
    claimed_by_user_id: null,
    claimed_by_name: null,
    source: 'Mobile App',
    encoded_by_user_id: null,
    fee_assessed: false,
    ...over,
  };
}

/** A counter payment of ₱50.00 whose last event was at `at`. Its request does not exist, unless one is given. */
export function paymentRow(status: PaymentRow['status'], at: string, over: Partial<PaymentRow> = {}): PaymentRow {
  const row = base(at);
  const settled = status === 'paid' || status === 'refunded';
  return {
    ...row,
    ref: `TST-PAY-${row.id}`,
    request_id: randomUUID(),
    request_ref: 'TST-REQ',
    user_id: null,
    account_id: 'synthetic-account',
    ...PLACE,
    item: 'Synthetic item',
    amount_centavos: 5000,
    currency: 'PHP',
    method: 'Onsite',
    provider: 'counter',
    provider_ref: null,
    checkout_url: null,
    expires_at: null,
    status,
    paid_at: settled ? at : null,
    recorded_by_user_id: null,
    refunded_centavos: status === 'refunded' ? 5000 : 0,
    refunds: [],
    reconciliation_id: null,
    events: [{ type: status, at, provider_event_id: null }],
    ...over,
  };
}
/** The receipt on a request that this payment pays. */
export const receiptOf = (p: PaymentRow): RequestReceipt => ({
  type: 'onsite',
  amount: '₱50.00',
  reference_number: p.ref,
  date_time: p.paid_at ?? p.created_at,
  resident_name: NAME,
  service_name: 'Synthetic document',
  request_reference_number: p.request_ref,
});
/** What a payment reads like once all of it was given back at `at`. */
export const refunded = (p: PaymentRow, at: string) => ({
  status: 'refunded' as const,
  refunded_centavos: p.amount_centavos,
  refunds: [{ refund_ref: `${p.ref}-R1`, amount_centavos: p.amount_centavos, reason: 'Synthetic refund', by: 'Synthetic Staff', at }],
  events: [...p.events, { type: 'refunded', at, provider_event_id: null }],
});

/** An ID check sent on one day and, unless `decided` is null, decided on another. */
export function verificationRow(
  status: VerificationSubmissionRow['status'],
  filed: string,
  decided: string | null,
  over: Partial<VerificationSubmissionRow> = {},
): VerificationSubmissionRow {
  return {
    ...base(filed),
    account_id: 'synthetic-account',
    user_id: 'synthetic-user',
    ...PLACE,
    attempt: 1,
    id_type: 'PhilSys',
    id_scan_file_id: null,
    selfie_file_id: null,
    terms_accepted_at: filed,
    status,
    submitted_at: filed,
    checks: null,
    decided_at: decided,
    decided_by_user_id: null,
    decided_by_name: decided ? 'Synthetic Staff' : null,
    rejection: null,
    source: 'app',
    ...over,
  };
}

/** An incident report sent on one day and, unless `closed` is null, brought to this status on another. */
export function incidentRow(
  status: IncidentRow['status'],
  filed: string,
  closed: string | null,
  over: Partial<IncidentRow> = {},
): IncidentRow {
  const row = base(filed);
  const step = (to: IncidentRow['status'], at: string) => ({ status: to, by: 'Synthetic Staff', at, remarks: null });
  return {
    ...row,
    ref: `TST-INC-${row.id}`,
    client_uuid: randomUUID(),
    user_id: 'synthetic-user',
    account_id: 'synthetic-account',
    reporter_name: NAME,
    reporter_mobile: null,
    type_key: 'flood',
    type: 'Flooding',
    title: 'Synthetic report',
    severity: null,
    barangay: PLACE.barangay,
    sitio: null,
    description: 'Synthetic report',
    lat: null,
    lng: null,
    photo_file_id: null,
    status,
    source: 'Mobile App',
    history: [step('New', filed), ...(closed ? [step(status, closed)] : [])],
    ...over,
  };
}

/** An upload of this person that hangs on a record (null: on nothing). */
export function fileRow(owner_user_id: string, at: string, attached_to: FileRow['attached_to'], over: Partial<FileRow> = {}): FileRow {
  const row = base(at);
  return {
    ...row,
    owner_user_id,
    subject_user_id: owner_user_id,
    ...PLACE,
    purpose: 'requirement',
    key: `test/${row.id}.png`,
    mime: 'image/png',
    size: 100,
    sha256: row.id,
    width: null,
    height: null,
    original_name: 'paper.png',
    scan_status: 'skipped',
    attached_to,
    retention_until: null,
    deleted_at: null,
    ...over,
  };
}
/** How a request names this upload. */
export const attachmentOf = (f: FileRow, over: Partial<RequestAttachment> = {}): RequestAttachment => ({
  file_id: f.id,
  requirement_label: 'Synthetic paper',
  file_name: 'paper.png',
  category: 'image',
  size_bytes: f.size,
  added_at: f.created_at,
  reused: false,
  replaces_file_id: null,
  ...over,
});

/** Stores a row with the day it came in. */
export const put = <T extends Row>(app: FastifyInstance, spec: CollectionSpec<T>, row: T): Promise<T> =>
  app.deps.store.repo(spec).insert(row as never, { created_at: row.created_at });

/**
 * Rules that count since long ago: delete after so many days, or keep (null). They replace what was set. With `before` they
 * are stored as the server before 26 Dec 2026 stored them.
 */
export async function setRules(app: FastifyInstance, days: Record<string, number | null>, { before = false } = {}): Promise<void> {
  const value: SavedRules = {};
  for (const [record, keep_days] of Object.entries(days))
    value[record] = {
      record,
      label: RETENTION_RECORDS[record]!,
      keep_days,
      action: keep_days === null ? 'keep' : 'delete',
      basis: 'Synthetic test rule',
      status: 'Set',
      set_by: 'Synthetic Staff',
      set_at: '2020-01-01T00:00:00.000Z',
      version: 1,
      ...(before ? {} : { next: null }),
    };
  const repo = app.deps.store.repo(C.systemSettings);
  const cur = await repo.findOne({ key: 'retention' });
  if (cur) await repo.update(cur.id, { value });
  else await repo.insert({ key: 'retention', value });
}
