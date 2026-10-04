import { C, type RequestRow } from '../data/collections.ts';
import type { Clock } from '../ports/clock.ts';
import type { DataStore } from '../ports/repository.ts';
import { definitionAt } from '../modules/catalog/service.ts';
import { fullName } from '../modules/identity/service.ts';

/**
 * The mobile app's six demo requests for Perlita (requests_service.dart `_seedDemoStatusSimulationsIfNeeded`, decision 8):
 * same ids (as client_uuid), SAMPLE references, statuses, actors and remarks. Filed 5 days before boot, last moved 1 day
 * before. Synthetic only; idempotent (skipped when the reference exists).
 */
interface DemoRequest {
  id: string; reference: string; service: string; purpose: string; status: string; actor: string; remarks: string;
  method?: 'GCash'; receipt?: string; adminRemarks?: string; guidance?: string;
}
const EDU_REASON = 'Submitted school enrollment document could not be verified for the current academic term. Please submit an updated Certificate of Enrollment or Registration issued by the school.';
export const DEMO_REQUESTS: DemoRequest[] = [
  { id: 'demo-dokyu-barangay-clearance', reference: 'SAMPLE-DOK-0014', service: 'dokyu_barangay_clearance', purpose: 'Proof of Residency', status: 'Approved', actor: 'Barangay Staff', remarks: 'Your Barangay Clearance request has been approved.', method: 'GCash', receipt: 'SAMPLE-PAY-0014' },
  { id: 'demo-dokyu-business-permit', reference: 'SAMPLE-DOK-0015', service: 'dokyu_business_new', purpose: 'New business registration', status: 'Under Verification', actor: 'Business Permits and Licensing Office Staff', remarks: 'Your Business Permit request is being verified.', method: 'GCash' },
  { id: 'demo-dokyu-certificate-indigency', reference: 'SAMPLE-DOK-0016', service: 'dokyu_indigency', purpose: 'Medical Assistance', status: 'Rejected', actor: 'Municipal Social Welfare and Development Office Staff', remarks: 'Your Certificate of Indigency request was rejected.', receipt: 'SAMPLE-PAY-0016', adminRemarks: 'Your Certificate of Indigency request was rejected.' },
  { id: 'demo-tulong-medical', reference: 'SAMPLE-TUL-0004', service: 'tulong_medical', purpose: 'Hospital bill assistance', status: 'Under Verification', actor: 'Municipal Social Welfare and Development Office Staff', remarks: 'Your Medical Assistance request is being verified.' },
  { id: 'demo-tulong-financial', reference: 'SAMPLE-TUL-0005', service: 'tulong_financial', purpose: 'Social case study assistance', status: 'Approved', actor: 'Municipal Social Welfare and Development Office Staff', remarks: 'Your Financial Assistance request has been approved.' },
  { id: 'demo-tulong-educational', reference: 'SAMPLE-TUL-0006', service: 'tulong_educational', purpose: 'Tuition and allowance support', status: 'Rejected', actor: 'Office of the Municipal Mayor Staff', remarks: EDU_REASON, adminRemarks: EDU_REASON, guidance: 'Upload an updated school document and submit a new Educational Assistance application.' },
];
export const DEMO_REQUEST_OWNER = 'perlita.quiambao@example.com';

export async function seedDemoRequests(store: DataStore, clock: Clock): Promise<number> {
  const user = await store.repo(C.users).findOne({ email: DEMO_REQUEST_OWNER });
  const account = user ? await store.repo(C.residentAccounts).findOne({ user_id: user.id }) : null;
  if (!user || !account) return 0;
  const now = clock.now().getTime();
  const daysAgo = (d: number) => new Date(now - d * 24 * 3600_000).toISOString();
  let n = 0;
  for (const d of DEMO_REQUESTS) {
    if (await store.repo(C.requests).findOne({ reference_no: d.reference })) continue;
    const svc = await store.repo(C.services).findOne({ key: d.service });
    if (!svc || svc.published_version === null) continue;
    const def = await definitionAt(store, svc.key, svc.published_version);
    const filed = daysAgo(5);
    const moved = daysAgo(1);
    const paid = def.kind === 'dokyu' && def.payment.required;
    const closed = d.status === 'Rejected' ? moved : null;
    const row: Omit<RequestRow, 'id' | 'version' | 'created_at' | 'updated_at'> = {
      client_uuid: d.id, reference_no: d.reference, kind: def.kind, service_key: def.key, service_version: svc.published_version, item: svc.item,
      type_name: def.name, office: def.office, handled_by: def.handledBy, barangay: account.barangay, barangay_id: account.barangay_id,
      applicant_user_id: user.id, applicant_account_id: account.id, applicant_name: fullName(account), purpose: d.purpose, form_fields: {},
      status: d.status,
      status_history: [
        { status: 'Submitted', at: filed, remarks: 'Request submitted via mobile app.', actor: 'Citizen', by_user_id: user.id },
        { status: d.status, at: moved, remarks: d.remarks, actor: d.actor, by_user_id: null },
      ],
      attachments: [], flagged_requirements: [], received_requirements: [], citizen_remarks: null, admin_remarks: d.adminRemarks ?? null,
      rejection_guidance: d.guidance ?? null, expected_days: def.days, requires_payment: paid, fee: def.fee, payment_method: paid ? (d.method ?? null) : null,
      receipt: def.kind === 'dokyu' && d.receipt
        ? { type: paid ? 'gcash' : 'free', amount: paid ? def.fee : 'Free', reference_number: d.receipt, date_time: filed, resident_name: fullName(account), service_name: def.name, request_reference_number: d.reference }
        : null,
      appeal: null, release: null, submitted_at: filed, closed_at: closed, rejected_at: closed, claimed_by_user_id: null, claimed_by_name: null,
      source: 'Mobile App', encoded_by_user_id: null, fee_assessed: false,
    };
    await store.run((tx) => tx.repo(C.requests).insert(row));
    n++;
  }
  return n;
}
