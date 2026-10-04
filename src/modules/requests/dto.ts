import type { FileRow, RequestAttachment, RequestRow } from '../../data/collections.ts';
import { MIME } from '../files/purposes.ts';

export const DONE_STATUSES = new Set(['Rejected', 'Released', 'Completed', 'Cancelled', 'Archived']);
export const isOpenRequest = (r: Pick<RequestRow, 'status'>) => !DONE_STATUSES.has(r.status);

export function attachmentCategory(mime: string): RequestAttachment['category'] {
  if (mime.startsWith('image/')) return 'image';
  if (mime === MIME.pdf) return 'pdf';
  if (mime === MIME.docx) return 'docx';
  if (mime === MIME.mp4) return 'video';
  return 'other';
}

export function attachmentFrom(file: FileRow, label: string, at: string, reused: boolean, replaces: string | null = null): RequestAttachment {
  return {
    file_id: file.id, requirement_label: label, file_name: file.original_name ?? `${label}.${file.key.split('.').pop() ?? 'bin'}`,
    category: attachmentCategory(file.mime), size_bytes: file.size, added_at: at, reused, replaces_file_id: replaces,
  };
}

/** The mobile ServiceRequest JSON (ServiceRequest.fromJson keys), plus server fields (snake_case) the app may ignore. */
export function toMobileRequest(r: RequestRow) {
  return {
    id: r.id,
    referenceNumber: r.reference_no,
    applicantId: r.applicant_account_id,
    applicantName: r.applicant_name,
    typeName: r.type_name,
    category: r.kind,
    office: r.office,
    purpose: r.purpose,
    submittedAt: r.submitted_at,
    status: r.status,
    statusHistory: r.status_history.map((h) => ({ status: h.status, at: h.at, remarks: h.remarks, actor: h.actor })),
    attachments: r.attachments.map((a) => ({
      id: a.file_id, fileName: a.file_name, category: a.category, sizeBytes: a.size_bytes, localPath: null, remoteUrl: null,
      addedAt: a.added_at, documentTypeLabel: a.requirement_label,
    })),
    citizenRemarks: r.citizen_remarks,
    adminRemarks: r.admin_remarks,
    rejectionGuidance: r.rejection_guidance,
    flaggedRequirements: r.flagged_requirements.map((f) => ({ id: f.id, requirementLabel: f.requirement_label, reason: f.reason, flaggedAt: f.flagged_at, resolvedAt: f.resolved_at })),
    expectedDays: r.expected_days,
    formFields: r.form_fields,
    requiresPayment: r.requires_payment,
    fee: r.fee,
    paymentMethod: r.payment_method,
    receipt: r.receipt
      ? { type: r.receipt.type, amount: r.receipt.amount, referenceNumber: r.receipt.reference_number, dateTime: r.receipt.date_time, residentName: r.receipt.resident_name, serviceName: r.receipt.service_name, requestReferenceNumber: r.receipt.request_reference_number }
      : null,
    appeal: r.appeal ? { grounds: r.appeal.grounds, filedAt: r.appeal.filed_at, state: r.appeal.state, decision: r.appeal.decision, decidedAt: r.appeal.decided_at } : null,
    // server extras
    service_key: r.service_key,
    service_version: r.service_version,
    item: r.item,
    barangay: r.barangay,
    barangay_id: r.barangay_id,
    source: r.source,
    claim_code: r.release?.claim_code ?? null,
    version: r.version,
  };
}
