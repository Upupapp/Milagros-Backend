import { C, type RequestRow } from '../data/collections.ts';
import type { Clock } from '../ports/clock.ts';
import type { DataStore, RepositoryFactory } from '../ports/repository.ts';
import { definitionAt } from '../modules/catalog/service.ts';
import type { EventBus } from '../modules/events/bus.ts';
import { fullName } from '../modules/identity/service.ts';
import { statusPayload } from '../modules/requests/staff.ts';

/**
 * The mobile app's six demo requests for Perlita (requests_service.dart `_seedDemoStatusSimulationsIfNeeded`, decision 8):
 * same SAMPLE references and statuses; the three Dokyu ones use the two offered documents (BE-12), the Tulong ones keep
 * the app's ids (as client_uuid), actors and remarks. Filed 5 days before boot, last moved 1 day
 * before. Synthetic only; idempotent (skipped when the reference exists).
 *
 * BE-09: each seeded request also emits the domain events a real one does (`request.submitted` as the resident files it,
 * `request.status_changed` for the status it is in), so the resident's inbox gets the same notices through the same
 * handlers (wiring/domain-handlers.ts) and templates. A request seeded without them (an older seed, or `npm run seed`,
 * which has no event bus) gets them on the next demo boot while it is still as seeded and has no notice yet.
 */
interface DemoRequest {
  id: string; reference: string; service: string; purpose: string; status: string; actor: string; remarks: string;
  method?: 'GCash'; receipt?: string; adminRemarks?: string; guidance?: string;
}
/** The app's sample rejection reason for the live-birth copy (mock_catalog.dart `demoRejectionReason`). */
const BIRTH_REASON = 'The record details you provided did not match the civil registry entry on file. Please verify the exact registered name and date, then resubmit your request.';
/**
 * BE-12 (owner, 17 Nov 2026): Dokyu offers only the live-birth and death certificate copies, so the seeded Dokyu stories use
 * those two (the app's Barangay Clearance, Business Permit and Indigency samples are switched off). The issuing office stays
 * the Civil Registrar on the resident's screens, also where MSWDO staff process the request.
 */
const CIVIL_REGISTRAR_STAFF = 'Office of the Municipal Civil Registrar Staff';
const EDU_REASON = 'Submitted school enrollment document could not be verified for the current academic term. Please submit an updated Certificate of Enrollment or Registration issued by the school.';
export const DEMO_REQUESTS: DemoRequest[] = [
  { id: 'demo-dokyu-live-birth', reference: 'SAMPLE-DOK-0014', service: 'dokyu_mcro_live_birth', purpose: 'For submission as a scholarship and school enrollment requirement.', status: 'Approved', actor: CIVIL_REGISTRAR_STAFF, remarks: 'Your Certificate of Live Birth request has been approved.', method: 'GCash', receipt: 'SAMPLE-PAY-0014' },
  { id: 'demo-dokyu-death-certificate', reference: 'SAMPLE-DOK-0015', service: 'dokyu_mcro_death_certificate', purpose: 'Insurance claim requirement', status: 'Under Verification', actor: CIVIL_REGISTRAR_STAFF, remarks: 'Your Death Certificate request is being verified.', method: 'GCash' },
  { id: 'demo-dokyu-live-birth-rejected', reference: 'SAMPLE-DOK-0016', service: 'dokyu_mcro_live_birth', purpose: 'Passport application', status: 'Rejected', actor: CIVIL_REGISTRAR_STAFF, remarks: BIRTH_REASON, adminRemarks: BIRTH_REASON },
  { id: 'demo-tulong-medical', reference: 'SAMPLE-TUL-0004', service: 'tulong_medical', purpose: 'Hospital bill assistance', status: 'Under Verification', actor: 'Municipal Social Welfare and Development Office Staff', remarks: 'Your Medical Assistance request is being verified.' },
  { id: 'demo-tulong-financial', reference: 'SAMPLE-TUL-0005', service: 'tulong_financial', purpose: 'Social case study assistance', status: 'Approved', actor: 'Municipal Social Welfare and Development Office Staff', remarks: 'Your Financial Assistance request has been approved.' },
  { id: 'demo-tulong-educational', reference: 'SAMPLE-TUL-0006', service: 'tulong_educational', purpose: 'Tuition and allowance support', status: 'Rejected', actor: 'Office of the Municipal Mayor Staff', remarks: EDU_REASON, adminRemarks: EDU_REASON, guidance: 'Upload an updated school document and submit a new Educational Assistance application.' },
];
const DEMO_REQUEST_OWNER = 'perlita.quiambao@example.com';

type Emit = Pick<EventBus, 'emit'>;

/** The events a resident filing the request and staff moving it would have emitted (same payloads). */
async function emitAsFiled(tx: RepositoryFactory, events: Emit, row: RequestRow, remarks: string) {
  await events.emit(tx, { type: 'request.submitted', entity: 'request', entity_id: row.id, payload: { user_id: row.applicant_user_id, reference: row.reference_no, type_name: row.type_name, kind: row.kind } }, { actor_user_id: row.applicant_user_id });
  await events.emit(tx, { type: 'request.status_changed', entity: 'request', entity_id: row.id, payload: statusPayload(row, remarks) }, { actor_user_id: null });
}

/** Still exactly as seeded (nobody moved it) and nothing told the resident about it yet, sent or waiting to be sent. */
async function needsNotices(tx: RepositoryFactory, row: RequestRow, d: DemoRequest) {
  const asSeeded = row.status === d.status && row.status_history.length === 2 && row.status_history[0]?.status === 'Submitted' && row.status_history[1]?.status === d.status;
  if (!asSeeded) return false;
  const notices = await tx.repo(C.notifications).all({ user_id: row.applicant_user_id });
  if (notices.some((n) => n.data['request_id'] === row.id)) return false;
  const pending = await tx.repo(C.outboxEvents).all({ dispatched_at: null });
  return !pending.some((e) => e.entity === 'request' && e.entity_id === row.id);
}

/** `events` (the app's bus) also writes the resident's notices; without it only the requests are seeded. */
export async function seedDemoRequests(store: DataStore, clock: Clock, events?: Emit): Promise<number> {
  const user = await store.repo(C.users).findOne({ email: DEMO_REQUEST_OWNER });
  const account = user ? await store.repo(C.residentAccounts).findOne({ user_id: user.id }) : null;
  if (!user || !account) return 0;
  const now = clock.now().getTime();
  const daysAgo = (d: number) => new Date(now - d * 24 * 3600_000).toISOString();
  let n = 0;
  for (const d of DEMO_REQUESTS) {
    const existing = await store.repo(C.requests).findOne({ reference_no: d.reference });
    if (existing) {
      if (events && existing.applicant_user_id === user.id) {
        await store.run(async (tx) => {
          const row = await tx.repo(C.requests).get(existing.id);
          if (row && await needsNotices(tx, row, d)) await emitAsFiled(tx, events, row, d.remarks);
        });
      }
      continue;
    }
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
    await store.run(async (tx) => {
      const saved = await tx.repo(C.requests).insert(row);
      if (events) await emitAsFiled(tx, events, saved, d.remarks);
    });
    n++;
  }
  return n;
}
