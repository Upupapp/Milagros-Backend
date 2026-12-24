import { C, type RequestRow, type ResidentAccountRow, type UserRow } from '../data/collections.ts';
import type { Clock } from '../ports/clock.ts';
import type { DataStore, RepositoryFactory } from '../ports/repository.ts';
import { definitionAt } from '../modules/catalog/service.ts';
import type { EventBus } from '../modules/events/bus.ts';
import { fullName } from '../lib/format-name.ts';
import { statusPayload } from '../modules/requests/staff.ts';
import { parseFee } from '../modules/catalog/seed.ts';
import { insertPayment } from '../modules/payments/rows.ts';
import { reserveReference } from '../modules/reference/sequences.ts';

/**
 * The mobile app's six demo requests for Perlita (requests_service.dart `_seedDemoStatusSimulationsIfNeeded`, decision 8):
 * same reference numbers and statuses; the three Dokyu ones use the two offered documents (BE-12), the Tulong ones keep
 * the app's ids (as client_uuid), actors and remarks. Filed 5 days before boot, last moved 1 day
 * before. Synthetic only; idempotent (skipped when the reference exists).
 *
 * Owner decision (24 Nov 2026): Dokyu and Tulong references read DOK and TUL only (SAMPLE-DOK-00xx and SAMPLE-TUL-000x
 * before, then DOK-00xx and TUL-000x). Standards batch 4 (owner, 6 Dec 2026): every number of ours reads PREFIX-YYYY-####,
 * so the demo requests are DOK-2026-00xx and TUL-2026-000x and the paid one's receipt PAY-2026-0014 (was SAMPLE-PAY-0014).
 * The ids (`client_uuid`) are unchanged, and a request seeded under an older number is renumbered on the next boot
 * (`renumberSeeded`), not filed again. The counters of 2026 move past the demo numbers (`reserveReference`), so a request
 * filed later never takes one of them.
 *
 * BE-09: each seeded request also emits the domain events a real one does (`request.submitted` as the resident files it,
 * `request.status_changed` for the status it is in), so the resident's inbox gets the same notices through the same
 * handlers (wiring/domain-handlers.ts) and templates. A request seeded without them (an older seed, or `npm run seed`,
 * which has no event bus) gets them on the next demo boot while it is still as seeded and has no notice yet.
 */
interface DemoRequest {
  id: string;
  reference: string;
  service: string;
  purpose: string;
  status: string;
  actor: string;
  remarks: string;
  method?: 'GCash';
  receipt?: string;
  adminRemarks?: string;
  guidance?: string;
  /** The demo resident who filed it (email); Perlita (`DEMO_REQUEST_OWNER`) when absent. */
  owner?: string;
}
/** The app's sample rejection reason for the live-birth copy (mock_catalog.dart `demoRejectionReason`). */
const BIRTH_REASON =
  'The record details you provided did not match the civil registry entry on file. Please verify the exact registered name and date, then resubmit your request.';
/**
 * BE-12 (owner, 17 Nov 2026): Dokyu offers only the live-birth and death certificate copies, so the seeded Dokyu stories use
 * those two (the app's Barangay Clearance, Business Permit and Indigency samples are switched off). The issuing office stays
 * the Civil Registrar on the resident's screens, also where MSWDO staff process the request.
 * BE-18 (owner, 18 Nov 2026): the step history names who moved the request, the office that handles it: MSWDO staff, as on
 * the Tulong stories (the request's `office` stays the Civil Registrar).
 * Kim (25 Dec 2026) reversed BE-12: the Civil Registrar documents are the Municipal Civil Registrar's, not the MSWDO's, so the
 * Dokyu stories are moved by the Civil Registrar staff; Educational Assistance is handled by the MSWDO.
 */
const MSWDO_STAFF = 'Municipal Social Welfare and Development Office Staff';
const MCR_STAFF = "Municipal Civil Registrar's Office Staff";
const EDU_REASON =
  'Submitted school enrollment document could not be verified for the current academic term. Please submit an updated Certificate of Enrollment or Registration issued by the school.';
export const DEMO_REQUESTS: DemoRequest[] = [
  {
    id: 'demo-dokyu-live-birth',
    reference: 'DOK-2026-0014',
    service: 'dokyu_mcro_live_birth',
    purpose: 'For submission as a scholarship and school enrollment requirement.',
    status: 'Approved',
    actor: MCR_STAFF,
    remarks: 'Your Certificate of Live Birth (Certified Copy) request has been approved.',
    method: 'GCash',
    receipt: 'PAY-2026-0014',
  },
  {
    id: 'demo-dokyu-death-certificate',
    reference: 'DOK-2026-0015',
    service: 'dokyu_mcro_death_certificate',
    purpose: 'Insurance claim requirement',
    status: 'Under Verification',
    actor: MCR_STAFF,
    remarks: 'Your Death Certificate (Certified Copy) request is being verified.',
    method: 'GCash',
  },
  {
    id: 'demo-dokyu-live-birth-rejected',
    reference: 'DOK-2026-0016',
    service: 'dokyu_mcro_live_birth',
    purpose: 'Passport application',
    status: 'Rejected',
    actor: MCR_STAFF,
    remarks: BIRTH_REASON,
    adminRemarks: BIRTH_REASON,
  },
  // BE-18 (owner, 18 Nov 2026): a Dokyu request filed from Tawad, so not every demo request is Perlita's (Matanglad).
  {
    id: 'demo-dokyu-live-birth-tawad',
    reference: 'DOK-2026-0017',
    service: 'dokyu_mcro_live_birth',
    purpose: 'School enrollment requirement for a child (sample).',
    status: 'Under Verification',
    actor: MCR_STAFF,
    remarks: 'Your Certificate of Live Birth (Certified Copy) request is being verified.',
    owner: 'rosario.villanueva@example.com',
  },
  {
    id: 'demo-tulong-medical',
    reference: 'TUL-2026-0004',
    service: 'tulong_medical',
    purpose: 'Hospital bill assistance',
    status: 'Under Verification',
    actor: MSWDO_STAFF,
    remarks: 'Your Medical Assistance (AICS) application is being verified.',
  },
  {
    id: 'demo-tulong-financial',
    reference: 'TUL-2026-0005',
    service: 'tulong_financial',
    purpose: 'Social case study assistance',
    status: 'Approved',
    actor: MSWDO_STAFF,
    remarks: 'Your Financial Assistance (AICS) application has been approved.',
  },
  {
    id: 'demo-tulong-educational',
    reference: 'TUL-2026-0006',
    service: 'tulong_educational',
    purpose: 'Tuition and allowance support',
    status: 'Rejected',
    actor: MSWDO_STAFF,
    remarks: EDU_REASON,
    adminRemarks: EDU_REASON,
    guidance: 'Upload an updated school document and submit a new Educational Assistance application.',
  },
];
const DEMO_REQUEST_OWNER = 'perlita.quiambao@example.com';

type Emit = Pick<EventBus, 'emit'>;

/** The events a resident filing the request and staff moving it would have emitted (same payloads). */
async function emitAsFiled(tx: RepositoryFactory, events: Emit, row: RequestRow, remarks: string) {
  await events.emit(
    tx,
    {
      type: 'request.submitted',
      entity: 'request',
      entity_id: row.id,
      payload: { user_id: row.applicant_user_id, reference: row.reference_no, type_name: row.type_name, kind: row.kind },
    },
    { actor_user_id: row.applicant_user_id },
  );
  await events.emit(
    tx,
    { type: 'request.status_changed', entity: 'request', entity_id: row.id, payload: statusPayload(row, remarks) },
    { actor_user_id: null },
  );
}

/** Still exactly as seeded (nobody moved it) and nothing told the resident about it yet, sent or waiting to be sent. */
async function needsNotices(tx: RepositoryFactory, row: RequestRow, d: DemoRequest) {
  const asSeeded =
    row.status === d.status &&
    row.status_history.length === 2 &&
    row.status_history[0]?.status === 'Submitted' &&
    row.status_history[1]?.status === d.status;
  if (!asSeeded || !row.applicant_user_id) return false;
  const notices = await tx.repo(C.notifications).all({ user_id: row.applicant_user_id });
  if (notices.some((n) => n.data['request_id'] === row.id)) return false;
  const pending = await tx.repo(C.outboxEvents).all({ dispatched_at: null });
  return !pending.some((e) => e.entity === 'request' && e.entity_id === row.id);
}

/** The numbers a demo request had before: DOK-2026-0014 was DOK-0014 (batch 4) and SAMPLE-DOK-0014 (before 24 Nov 2026). */
const legacyReferences = (reference: string) => {
  const yearless = reference.replace(/-\d{4}-/, '-');
  return [yearless, `SAMPLE-${yearless}`];
};
/** The paid demo request's receipt before batch 4. */
const LEGACY_RECEIPTS: Record<string, string> = { 'PAY-2026-0014': 'SAMPLE-PAY-0014' };

/**
 * A store seeded earlier holds this demo request (same owner, same `client_uuid`) under an older number. Filing it again
 * would break the (applicant, client_uuid) key and stop the boot, so the seeded row takes the new number, with the copies
 * of it the seed wrote: the receipt, its payment's `request_ref` and the words of the resident's notices about it. The
 * seeded receipt number (SAMPLE-PAY-0014) is renumbered the same way, on the request and its payment row. Only those exact
 * old numbers are renumbered; a row moved since keeps its history, just the number changes. When the new number is
 * already someone else's (a store that filed real requests under it), the row keeps its old number.
 */
async function renumberSeeded(store: DataStore, id: string, from: string[], to: string, receipt?: string): Promise<RequestRow | null> {
  return store.run(async (tx) => {
    const row = await tx.repo(C.requests).get(id);
    if (!row || !from.includes(row.reference_no)) return row;
    if (await tx.repo(C.requests).findOne({ reference_no: to })) return row;
    const old = row.reference_no;
    const oldReceipt = receipt ? LEGACY_RECEIPTS[receipt] : undefined;
    const receiptMoves =
      !!receipt && !!oldReceipt && row.receipt?.reference_number === oldReceipt && !(await tx.repo(C.payments).findOne({ ref: receipt }));
    const swap = (s: string) => {
      const t = s.split(old).join(to);
      return receiptMoves ? t.split(oldReceipt!).join(receipt!) : t;
    };
    for (const p of await tx.repo(C.payments).all({ request_id: row.id }))
      if (p.request_ref === old || (receiptMoves && p.ref === oldReceipt))
        await tx.repo(C.payments).update(p.id, {
          request_ref: p.request_ref === old ? to : p.request_ref,
          ...(receiptMoves && p.ref === oldReceipt ? { ref: receipt! } : {}),
        });
    if (row.applicant_user_id)
      for (const n of await tx.repo(C.notifications).all({ user_id: row.applicant_user_id })) {
        if (n.data['request_id'] !== row.id) continue;
        const data = Object.fromEntries(Object.entries(n.data).map(([k, v]) => [k, swap(v)]));
        await tx.repo(C.notifications).update(n.id, { title: swap(n.title), body: swap(n.body), data });
      }
    const r = row.receipt;
    return tx.repo(C.requests).update(row.id, {
      reference_no: to,
      receipt: r
        ? {
            ...r,
            request_reference_number: r.request_reference_number === old ? to : r.request_reference_number,
            reference_number: receiptMoves ? receipt! : r.reference_number,
          }
        : r,
    });
  });
}

/** Moves this year's counters past the demo numbers (request and receipt), so a later request never collides with one. */
async function reserveDemoNumbers(store: DataStore, d: DemoRequest, kind: 'dokyu' | 'tulong') {
  await store.run(async (tx) => {
    await reserveReference(tx, kind === 'tulong' ? 'AR' : 'DR', d.reference);
    if (d.receipt) await reserveReference(tx, 'PAY', d.receipt);
  });
}

/** `events` (the app's bus) also writes the resident's notices; without it only the requests are seeded. */
/**
 * BE-18: a seeded request paid at filing has its payment row, as a request paid in the app does (requests/service.ts), so
 * Payments › Transactions lists the same payment the request shows (`receipt.reference_number`). Added once, also to a
 * request seeded before this (idempotent by reference).
 */
async function ensureDemoPayment(tx: RepositoryFactory, row: RequestRow) {
  const ref = row.receipt?.reference_number;
  if (!ref || !row.requires_payment || row.receipt?.type === 'free' || parseFee(row.fee).amount === null) return;
  if (await tx.repo(C.payments).findOne({ ref })) return;
  await insertPayment(
    tx,
    row,
    { ref, method: (row.payment_method ?? 'GCash') as 'GCash', provider: 'instant', status: 'paid', paid_at: row.receipt!.date_time },
    row.receipt!.date_time,
  );
}

export async function seedDemoRequests(store: DataStore, clock: Clock, events?: Emit): Promise<number> {
  const owners = new Map<string, { user: UserRow; account: ResidentAccountRow } | null>();
  const ownerOf = async (email: string) => {
    if (!owners.has(email)) {
      const user = await store.repo(C.users).findOne({ email });
      const account = user ? await store.repo(C.residentAccounts).findOne({ user_id: user.id }) : null;
      owners.set(email, user && account ? { user, account } : null);
    }
    return owners.get(email)!;
  };
  if (!(await ownerOf(DEMO_REQUEST_OWNER))) return 0;
  const now = clock.now().getTime();
  const daysAgo = (d: number) => new Date(now - d * 24 * 3600_000).toISOString();
  let n = 0;
  for (const d of DEMO_REQUESTS) {
    const owner = await ownerOf(d.owner ?? DEMO_REQUEST_OWNER);
    if (!owner) continue;
    const { user, account } = owner;
    let existing = await store.repo(C.requests).findOne({ reference_no: d.reference });
    if (!existing) {
      // Seeded earlier under SAMPLE-DOK-00xx or DOK-00xx (and its SAMPLE-PAY- receipt): renumber it rather than file it twice.
      const seeded = await store.repo(C.requests).findOne({ applicant_user_id: user.id, client_uuid: d.id });
      if (seeded) existing = await renumberSeeded(store, seeded.id, legacyReferences(d.reference), d.reference, d.receipt);
    }
    if (existing) {
      if (existing.applicant_user_id === user.id && existing.reference_no === d.reference)
        await reserveDemoNumbers(store, d, existing.kind);
      if (existing.applicant_user_id === user.id) {
        await store.run(async (tx) => {
          const row = await tx.repo(C.requests).get(existing.id);
          if (!row) return;
          await ensureDemoPayment(tx, row);
          if (events && (await needsNotices(tx, row, d))) await emitAsFiled(tx, events, row, d.remarks);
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
      client_uuid: d.id,
      reference_no: d.reference,
      kind: def.kind,
      service_key: def.key,
      service_version: svc.published_version,
      item: svc.item,
      type_name: def.name,
      office: def.office,
      handled_by: def.handledBy,
      barangay: account.barangay,
      barangay_id: account.barangay_id,
      applicant_user_id: user.id,
      applicant_account_id: account.id,
      applicant_name: fullName(account),
      purpose: d.purpose,
      form_fields: {},
      status: d.status,
      status_history: [
        { status: 'Submitted', at: filed, remarks: 'Request submitted via mobile app.', actor: 'Citizen', by_user_id: user.id },
        { status: d.status, at: moved, remarks: d.remarks, actor: d.actor, by_user_id: null },
      ],
      attachments: [],
      flagged_requirements: [],
      received_requirements: [],
      citizen_remarks: null,
      admin_remarks: d.adminRemarks ?? null,
      rejection_guidance: d.guidance ?? null,
      expected_days: def.days,
      requires_payment: paid,
      fee: def.fee,
      payment_method: paid ? (d.method ?? null) : null,
      receipt:
        def.kind === 'dokyu' && d.receipt
          ? {
              type: paid ? 'gcash' : 'free',
              amount: paid ? def.fee : 'Free',
              reference_number: d.receipt,
              date_time: filed,
              resident_name: fullName(account),
              service_name: def.name,
              request_reference_number: d.reference,
            }
          : null,
      appeal: null,
      release: null,
      submitted_at: filed,
      closed_at: closed,
      rejected_at: closed,
      claimed_by_user_id: null,
      claimed_by_name: null,
      source: 'Mobile App',
      encoded_by_user_id: null,
      fee_assessed: false,
    };
    await store.run(async (tx) => {
      const saved = await tx.repo(C.requests).insert(row);
      await ensureDemoPayment(tx, saved);
      if (events) await emitAsFiled(tx, events, saved, d.remarks);
    });
    await reserveDemoNumbers(store, d, def.kind);
    n++;
  }
  return n;
}
