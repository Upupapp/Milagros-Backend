import { recipientAliases } from '../residents/identity-aliases.ts';
import type { FastifyRequest } from 'fastify';
import {
  C,
  type PaymentRow,
  type RequestAttachment,
  type RequestContact,
  type RequestReceipt,
  type RequestRow,
  type ResidentAccountRow,
  type ServiceRow,
} from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { ineligibleReason, type ServiceDefinition } from '../catalog/portal/service-def.ts';
import { definitionAt, liveDefinition, optionalAt, setHasRequests } from '../catalog/service.ts';
import { manilaDate } from '../../lib/time.ts';
import { attachFile } from '../files/service.ts';
import { accessLevelOf, hasCapability } from '../identity/access-level.ts';
import { fullName } from '../../lib/format-name.ts';
import { STATUS_LABELS } from '../reference/data.ts';
import { residentStatusLabel } from '../../lib/status-labels.ts';
import { ageOn, ensureIndividual } from '../residents/profile.ts';
import { answerOf, attachmentFrom, toMobileRequest, type ReleasedPayout } from './dto.ts';
import type { ReferenceSequences } from '../reference/sequences.ts';
import type { Deps } from '../../container.ts';
import { formatPeso } from '../../lib/format-money.ts';
import { splitContact, validateAnswers } from './form.ts';
import { rememberRequestFiles } from '../masterfile/service.ts';
import { parseFee } from '../catalog/seed.ts';
import { canonicalServiceKey } from '../catalog/keys.ts';
import { assertDokyuOffered } from '../catalog/dokyu-offer.ts';
import { assertOrNumberFree, closeRequestPayments, ensureCounterPayment, insertPayment } from '../payments/rows.ts';
import { claimSlot, slotsTaken, windowReason, windowRowFor } from '../tulong/windows.ts';
import { aRecord, recordNoun } from '../../lib/display-words.ts';

setHasRequests(async (tx, key) => (await tx.repo(C.requests).count({ service_key: key })) > 0);

const CANCELLABLE = new Set(STATUS_LABELS.filter((s) => s.kind === 'request' && s.allows_citizen_cancel).map((s) => s.label));
/** Tulong statuses that mean the help was received (mobile tulong_eligibility.dart). */
const RECEIVED = new Set(['Released', 'Completed']);
/** Approved but not yet released: still an active application, not help received. */
const APPROVED_PENDING_RELEASE = new Set(['Approved', 'Mark to Release']);
const REAPPLY = new Set(['Rejected', 'Cancelled']);

export interface AttachmentInput {
  requirement: string;
  file_id: string;
  reuse?: boolean | undefined;
}
interface SubmitInput {
  client_uuid: string;
  service_key: string;
  service_version?: number | undefined;
  purpose?: string | undefined;
  form_fields?: Record<string, unknown> | undefined;
  attachments?: AttachmentInput[] | undefined;
  payment_method?: 'GCash' | 'Maya' | 'Onsite' | undefined;
  citizen_remarks?: string | undefined;
}

/** Requests the service currently holds a slot for (portal closedReason: open requests count against `window.slots`). */
export async function liveServiceFor(tx: RepositoryFactory, key: string): Promise<{ svc: ServiceRow; def: ServiceDefinition }> {
  const svc = await tx.repo(C.services).findOne({ key: canonicalServiceKey(key) });
  const def = svc ? await liveDefinition(tx, svc) : null;
  // DOKYU-TWO-SERVICES.md: a switched-off Dokyu service (published once, now Archived) answers 409 with a plain reason.
  if (svc && def) assertDokyuOffered(svc, def.name);
  if (!svc || !def || svc.status === 'Archived') throw new AppError(404, 'NOT_FOUND', `No service "${key}" in the catalog`);
  return { svc, def };
}

/** Eligibility beyond being verified: the definition's rules, then the app's Tulong rule (one active or received application per program). */
async function assertEligible(
  tx: RepositoryFactory,
  def: ServiceDefinition,
  account: ResidentAccountRow,
  birthdate: string | null,
  now: Date,
) {
  if (def.kind === 'tulong') {
    const aliases = await recipientAliases(tx, [`account:${account.id}`]);
    if (aliases.ambiguous)
      throw new AppError(
        409,
        'IDENTITY_ALIAS_AMBIGUOUS',
        'This resident is recorded more than once. Correct the resident record before filing.',
      );
    const related = await tx
      .repo(C.reliefCoverageClaimMembers)
      .find({ where: { program_key: def.key }, in: { member_key: aliases.keys }, limit: 501 });
    if (related.length > 500)
      throw new AppError(
        503,
        'PROGRAMME_CLAIM_LIMIT',
        "The resident's full assistance history is needed and is not available. Try again shortly.",
      );
    for (const id of new Set(related.map((r) => r.claim_id))) {
      const row = await tx.repo(C.reliefCoverageClaims).require(id);
      if (row.claim.state !== 'cancelled')
        throw new AppError(409, 'TULONG_ACTIVE', 'This resident already has approved or received help from this program.');
    }
  }
  const mine = (await tx.repo(C.requests).all({ applicant_account_id: account.id, service_key: def.key })).filter(
    (r) => !REAPPLY.has(r.status),
  );
  const year = manilaDate(now).slice(0, 4);
  const already =
    def.eligibility.oncePer === 'ever'
      ? mine.length > 0
      : def.eligibility.oncePer === 'year'
        ? mine.some((r) => manilaDate(new Date(r.submitted_at)).startsWith(year))
        : false;
  const why = ineligibleReason(def, {
    barangay: account.barangay,
    age: ageOn(birthdate, now),
    verified: accessLevelOf(account.status) === 'Verified',
    already,
  });
  if (why) throw new AppError(409, 'NOT_ELIGIBLE', why);
  if (def.kind === 'tulong' && mine.length) {
    const latest = mine.sort((a, b) => b.submitted_at.localeCompare(a.submitted_at))[0]!;
    if (RECEIVED.has(latest.status))
      throw new AppError(
        409,
        'TULONG_RECEIVED',
        'You have already received this assistance and cannot submit another application for the same assistance at this time.',
        { request_id: latest.id, reference: latest.reference_no },
      );
    if (APPROVED_PENDING_RELEASE.has(latest.status))
      throw new AppError(409, 'TULONG_ACTIVE_APPLICATION', 'You already have an active application for this assistance.', {
        request_id: latest.id,
        reference: latest.reference_no,
      });
    throw new AppError(409, 'TULONG_ACTIVE', 'You already have an active application for this assistance.', {
      request_id: latest.id,
      reference: latest.reference_no,
    });
  }
}

/** Attaches uploads (purpose requirement) or reuses a file already on the resident's record (Master File). */
async function collectAttachments(
  tx: RepositoryFactory,
  def: ServiceDefinition,
  inputs: AttachmentInput[],
  requestId: string,
  ownerUserId: string,
  at: string,
): Promise<RequestAttachment[]> {
  const out: RequestAttachment[] = [];
  for (const [i, a] of inputs.entries()) {
    if (!def.requirements.includes(a.requirement))
      throw new AppError(400, 'UNKNOWN_REQUIREMENT', `"${a.requirement}" is not a requirement of ${def.name}`, {
        field: `attachments.${i}.requirement`,
      });
    let file;
    if (a.reuse) {
      file = await tx.repo(C.files).get(a.file_id);
      if (
        !file ||
        file.deleted_at ||
        file.owner_user_id !== ownerUserId ||
        !file.attached_to ||
        !['requirement', 'id_scan'].includes(file.purpose)
      ) {
        throw new AppError(400, 'FILE_INVALID', 'Only a requirement or ID you already submitted can be reused', {
          field: `attachments.${i}.file_id`,
        });
      }
    } else {
      file = await attachFile(
        tx,
        a.file_id,
        { entity: 'request', entity_id: requestId },
        { purposes: ['requirement'], ownerUserId, field: `attachments.${i}.file_id` },
      );
    }
    out.push(attachmentFrom(file, a.requirement, at, a.reuse === true));
  }
  return out;
}

export function receiptFor(
  r: Pick<RequestRow, 'requires_payment' | 'fee' | 'applicant_name' | 'type_name' | 'reference_no'>,
  method: string | null,
  ref: string,
  at: string,
): RequestReceipt {
  const type = !r.requires_payment ? 'free' : method === 'GCash' ? 'gcash' : method === 'Maya' ? 'maya' : 'onsite';
  return {
    type,
    amount: r.requires_payment ? r.fee : 'Free',
    reference_number: ref,
    date_time: at,
    resident_name: r.applicant_name,
    service_name: r.type_name,
    request_reference_number: r.reference_no,
  };
}

/** Checks shared by app submissions and walk-ins: window/slots, eligibility, answers. Returns the validated answers. `forResident` words a closed service for the resident. */
export async function checkFiling(
  tx: RepositoryFactory,
  def: ServiceDefinition,
  account: ResidentAccountRow,
  formFields: Record<string, unknown>,
  now: Date,
  forResident = false,
) {
  const closed = windowReason(def, await windowRowFor(tx, def.key), manilaDate(now), await slotsTaken(tx, def.key), forResident);
  if (closed) throw new AppError(409, 'SERVICE_CLOSED', closed);
  const ind = await ensureIndividual(tx, account);
  await assertEligible(tx, def, account, ind.birthdate, now);
  const { answers, errors } = validateAnswers(def, formFields, now);
  if (Object.keys(errors).length) throw new AppError(400, 'FORM_INVALID', 'Some answers need attention', { fields: errors });
  await claimSlot(tx, def, now.toISOString());
  return answers;
}

/** Requirement lines the app marks optional by their wording (mobile requirement_document_type.dart `_optionalPhrasing`). */
const OPTIONAL_PHRASING = /if applicable|if available|if any/i;

/**
 * BE-11: the requirements a resident must attach a file for when filing in the app, as the app's wizard enforces them:
 * mandatory (not marked optional by the office, decision 7), not optional by wording, and an actual document.
 */
export function uploadRequired(def: Pick<ServiceDefinition, 'requirements'>, optional: readonly string[]): string[] {
  return def.requirements.filter((label) => !optional.includes(label) && !OPTIONAL_PHRASING.test(label) && answerOf(label) === 'file');
}

/** 400 VALIDATION_FAILED naming each mandatory requirement with no file (`details[]`: path, field, requirement, message). */
async function assertRequiredUploads(tx: RepositoryFactory, def: ServiceDefinition, attachments: readonly AttachmentInput[]) {
  // A requirement the service does not have is answered first, as before (400 UNKNOWN_REQUIREMENT in createRequest).
  if (attachments.some((a) => !def.requirements.includes(a.requirement))) return;
  const given = new Set(attachments.map((a) => a.requirement));
  const missing = uploadRequired(def, await optionalAt(tx, def.key, def.version)).filter((label) => !given.has(label));
  if (!missing.length) return;
  const message = missing.length === 1 ? `Please attach your ${missing[0]}.` : `Please attach: ${missing.join(', ')}.`;
  throw new AppError(
    400,
    'VALIDATION_FAILED',
    message,
    missing.map((label) => ({ path: '/attachments', field: 'attachments', requirement: label, message: `Please attach your ${label}.` })),
  );
}

/** A fee the office puts an amount on per request: "Assessed by the office" (portal) or a variable app fee ("₱500.00 and up …"). */
export const isAssessedFee = (fee: string) => fee === 'Assessed by the office' || parseFee(fee).amount === null;

interface NewRequest {
  svc: ServiceRow;
  def: ServiceDefinition;
  account: ResidentAccountRow;
  answers: Record<string, unknown>;
  contact: RequestContact | null;
  client_uuid: string | null;
  purpose: string;
  citizen_remarks: string | null;
  attachments: AttachmentInput[];
  /** Who uploaded the attached files (the resident in the app, the encoder for a walk-in). */
  attachOwner: string;
  method: string | null;
  /** True: settle the payment now (mock payment, as in the app); false: record it later at the counter. */
  payNow: boolean;
  /** Payment row provider when settled at filing: 'instant' (app mock payment) or 'counter' (cash at a walk-in). */
  payProvider?: 'instant' | 'counter';
  /** The paper Official Receipt number of cash taken while filing a walk-in. */
  orNumber?: string | null;
  source: RequestRow['source'];
  encodedBy: string | null;
  history: { actor: string; remarks: string; by_user_id: string };
  /** Requirements ticked as received at filing (a walk-in: staff have the papers in hand). Undefined = none: staff open and tick
   * each file the resident sent (E2E 24 Dec 2026; before, every attached file started ticked). */
  received?: string[] | undefined;
  at: string;
}

/** Inserts a request with its attachments and receipt (joins the caller's unit of work). */
export async function createRequest(tx: RepositoryFactory, refs: Pick<ReferenceSequences, 'next'>, n: NewRequest): Promise<RequestRow> {
  const { def, svc, account, at } = n;
  // Every new request goes through here: none for a switched-off Dokyu service (DOKYU-TWO-SERVICES.md).
  assertDokyuOffered(svc, def.name);
  const requiresPayment = def.kind === 'dokyu' && def.payment.required;
  const reference = await refs.next(def.kind === 'dokyu' ? 'DR' : 'AR');
  const base: Omit<RequestRow, 'id' | 'version' | 'created_at' | 'updated_at'> = {
    client_uuid: n.client_uuid,
    reference_no: reference,
    kind: def.kind,
    service_key: def.key,
    service_version: def.version,
    item: svc.item,
    type_name: def.name,
    office: def.office,
    handled_by: def.handledBy,
    barangay: account.barangay,
    barangay_id: account.barangay_id,
    applicant_user_id: account.user_id,
    applicant_account_id: account.id,
    applicant_name: fullName(account),
    purpose: n.purpose,
    form_fields: n.answers,
    contact: n.contact,
    status: 'Submitted',
    status_history: [
      { status: 'Submitted', at, remarks: n.history.remarks, actor: n.history.actor, by_user_id: n.history.by_user_id, kind: 'step' },
    ],
    attachments: [],
    flagged_requirements: [],
    received_requirements: [],
    citizen_remarks: n.citizen_remarks,
    admin_remarks: null,
    rejection_guidance: null,
    expected_days: def.days,
    requires_payment: requiresPayment,
    fee: def.fee,
    payment_method: requiresPayment ? n.method : null,
    receipt: null,
    appeal: null,
    release: null,
    submitted_at: at,
    closed_at: null,
    rejected_at: null,
    claimed_by_user_id: null,
    claimed_by_name: null,
    source: n.source,
    encoded_by_user_id: n.encodedBy,
    fee_assessed: false,
  };
  const row = await tx.repo(C.requests).insert(base);
  const attachments = await collectAttachments(tx, def, n.attachments, row.id, n.attachOwner, at);
  const received = n.received ?? [];
  for (const label of received) {
    if (!def.requirements.includes(label))
      throw new AppError(400, 'UNKNOWN_REQUIREMENT', `"${label}" is not a requirement of ${def.name}`, { field: 'received' });
  }
  // Every Dokyu request settled now gets a receipt, free or paid (mock payment: settled at once, as in the app).
  const settle = def.kind === 'dokyu' && (!requiresPayment || (n.payNow && n.method !== null));
  const payRef = settle ? await refs.next('PAY') : null;
  if (payRef) await assertOrNumberFree(tx, base, n.orNumber ?? null);
  const receipt = payRef ? { ...receiptFor(base, n.method, payRef, at), official_receipt_number: n.orNumber ?? null } : null;
  const saved = await tx
    .repo(C.requests)
    .update(row.id, { attachments, receipt, received_requirements: def.requirements.filter((r) => received.includes(r)) });
  // Sprint 17: paid requests carry a payment row (the receipt's reference); an Onsite fee not yet paid waits as a pending counter payment.
  if (requiresPayment && payRef && n.method) {
    await insertPayment(
      tx,
      saved,
      {
        ref: payRef,
        method: n.method as 'Onsite',
        provider: n.payProvider ?? 'instant',
        status: 'paid',
        paid_at: at,
        recorded_by_user_id: n.encodedBy,
        or_number: n.orNumber ?? null,
      },
      at,
    );
  } else await ensureCounterPayment(tx, refs, saved, at);
  return saved;
}

/** A fee paid while filing sends the same "payment received" notice as one paid later. */
export async function announcePaidAtFiling(
  tx: RepositoryFactory,
  events: Deps['events'],
  r: RequestRow,
  meta: { actor_user_id: string | null; request_id: string | null },
) {
  if (!r.requires_payment || !r.receipt) return;
  const p = await tx.repo(C.payments).findOne({ ref: r.receipt.reference_number });
  if (!p) return;
  await events.emit(
    tx,
    {
      type: 'payment.paid',
      entity: 'payment',
      entity_id: p.id,
      payload: { user_id: p.user_id, ref: p.ref, request_ref: p.request_ref, amount: formatPeso(p.amount_centavos), method: p.method },
    },
    meta,
  );
}

export async function submitRequest(
  req: FastifyRequest,
  body: SubmitInput,
): Promise<{ replay: boolean; request: ReturnType<typeof toMobileRequest> }> {
  const { account: signedIn, user } = await requireCitizen(req);
  const { store, clock, refs, events } = req.server.deps;
  return store.run(async (tx) => {
    const replay = await tx.repo(C.requests).findOne({ applicant_user_id: user.id, client_uuid: body.client_uuid });
    if (replay) return { replay: true, request: await mobileRequest(tx, replay) };
    const account = await tx.repo(C.residentAccounts).require(signedIn.id);
    const { svc, def } = await liveServiceFor(tx, body.service_key);
    if (!hasCapability(account.status, def.kind))
      throw new AppError(403, 'VERIFICATION_REQUIRED', 'Only verified residents can make Dokyu requests and Tulong applications', {
        capability: def.kind,
      });
    if (body.service_version !== undefined && body.service_version !== def.version) {
      throw new AppError(409, 'FORM_OUTDATED', `The form changed (now version ${def.version}). Refresh the catalog and try again.`, {
        current_version: def.version,
      });
    }
    const now = clock.now();
    const { contact, fields } = splitContact(def, body.form_fields ?? {});
    const answers = await checkFiling(tx, def, account, fields, now, true);
    // BE-11: the app will not send a request without its mandatory files; neither does the API (walk-ins may: staff
    // see the papers at the counter and tick them as received).
    await assertRequiredUploads(tx, def, body.attachments ?? []);
    const requiresPayment = def.kind === 'dokyu' && def.payment.required;
    // v1.1.5 fix: Onsite is never settled at filing (spec: staff record counter payments). It waits as a pending counter
    // payment, and the receipt is issued when staff record it (POST /staff/requests/:id/payment or …/payments/:id/mark-paid).
    // PAYMENT_CONFIRM_ON_SUBMIT still settles GCash/Maya at once (the app's simulated payment).
    let method: string | null = null;
    if (requiresPayment) {
      if (!body.payment_method || !def.payment.methods.includes(body.payment_method))
        throw new AppError(400, 'PAYMENT_METHOD_REQUIRED', `Choose how to pay: ${def.payment.methods.join(', ')}`, {
          methods: def.payment.methods,
        });
      method = body.payment_method;
    }
    const row = await createRequest(tx, refs, {
      svc,
      def,
      account,
      answers,
      contact,
      client_uuid: body.client_uuid,
      purpose: (body.purpose ?? '').trim(),
      citizen_remarks: body.citizen_remarks?.trim() || null,
      attachments: body.attachments ?? [],
      attachOwner: user.id,
      method,
      payNow: req.server.config.PAYMENT_CONFIRM_ON_SUBMIT && method !== 'Onsite' && !(requiresPayment && isAssessedFee(def.fee)),
      source: 'Mobile App',
      encodedBy: null,
      history: { actor: 'Citizen', remarks: 'Request submitted via mobile app.', by_user_id: user.id },
      at: now.toISOString(),
    });
    await events.emit(
      tx,
      {
        type: 'request.submitted',
        entity: 'request',
        entity_id: row.id,
        payload: { user_id: user.id, reference: row.reference_no, type_name: def.name, kind: def.kind },
      },
      { actor_user_id: user.id, request_id: req.id },
    );
    await announcePaidAtFiling(tx, events, row, { actor_user_id: user.id, request_id: req.id });
    return { replay: false, request: await mobileRequest(tx, row) };
  });
}

export async function myRequest(tx: RepositoryFactory, userId: string, id: string) {
  const repo = tx.repo(C.requests);
  const r = (await repo.get(id)) ?? (await repo.findOne({ reference_no: id }));
  if (!r || r.applicant_user_id !== userId) throw new AppError(404, 'NOT_FOUND', `No request or application "${id}"`);
  return r;
}

/** What was handed over for each released application (Tulong), by request id. */
async function payoutsOf(tx: RepositoryFactory, rows: readonly RequestRow[]): Promise<Map<string, ReleasedPayout>> {
  const ids = rows.filter((r) => r.kind === 'tulong' && RECEIVED.has(r.status)).map((r) => r.id);
  if (!ids.length) return new Map();
  return new Map((await tx.repo(C.tulongPayouts).find({ in: { request_id: ids } })).map((p) => [p.request_id, p]));
}

/** The payments of each request with a fee, by request id. One indexed read for the whole list. */
export async function paymentsOf(tx: RepositoryFactory, rows: readonly RequestRow[]): Promise<Map<string, PaymentRow[]>> {
  const out = new Map<string, PaymentRow[]>();
  const ids = rows.filter((r) => r.requires_payment).map((r) => r.id);
  if (!ids.length) return out;
  for (const p of await tx.repo(C.payments).find({ in: { request_id: ids } })) out.set(p.request_id, [...(out.get(p.request_id) ?? []), p]);
  return out;
}

/** The request JSON of each row, with what was handed over and the money going back. */
async function mobileRequests(tx: RepositoryFactory, rows: readonly RequestRow[]) {
  const payouts = await payoutsOf(tx, rows);
  const payments = await paymentsOf(tx, rows);
  return rows.map((r) => toMobileRequest(r, payouts.get(r.id) ?? null, payments.get(r.id) ?? []));
}
export const mobileRequest = async (tx: RepositoryFactory, r: RequestRow) => (await mobileRequests(tx, [r]))[0]!;

export async function listMyRequests(req: FastifyRequest, q: { kind?: 'dokyu' | 'tulong' | undefined; status?: string | undefined }) {
  const { user } = await requireCitizen(req);
  let rows = await req.server.deps.store.repo(C.requests).all({ applicant_user_id: user.id });
  if (q.kind) rows = rows.filter((r) => r.kind === q.kind);
  if (q.status) rows = rows.filter((r) => r.status === q.status);
  rows.sort((a, b) => b.submitted_at.localeCompare(a.submitted_at));
  return { items: await mobileRequests(req.server.deps.store, rows) };
}

export async function getMyRequest(req: FastifyRequest, id: string) {
  const { user } = await requireCitizen(req);
  const store = req.server.deps.store;
  const r = await myRequest(store, user.id, id);
  return {
    ...(await mobileRequest(store, r)),
    form: (await definitionAt(store, r.service_key, r.service_version)).formSpec,
  };
}

export async function cancelMyRequest(req: FastifyRequest, id: string, reason?: string) {
  const { user } = await requireCitizen(req);
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const r = await myRequest(tx, user.id, id);
    if (!CANCELLABLE.has(r.status))
      throw new AppError(409, 'CANNOT_CANCEL', `${aRecord(r.kind)} that is ${residentStatusLabel(r.status)} can no longer be cancelled`, {
        status: r.status,
      });
    const at = clock.now().toISOString();
    // BE-11: a pending payment can no longer be paid; one already made is owed back (a refund-due note follows the step).
    const notes = await closeRequestPayments(tx, r, 'Cancelled', at, { actor: 'Citizen', user_id: user.id });
    const updated = await tx.repo(C.requests).update(
      r.id,
      {
        status: 'Cancelled',
        closed_at: at,
        status_history: [
          ...r.status_history,
          {
            status: 'Cancelled',
            at,
            remarks: reason?.trim() ? `Cancelled by resident: ${reason.trim()}` : 'Cancelled by resident.',
            actor: 'Citizen',
            by_user_id: user.id,
            kind: 'step',
          },
          ...notes,
        ],
      },
      r.version,
    );
    await events.emit(
      tx,
      {
        type: 'request.cancelled',
        entity: 'request',
        entity_id: r.id,
        payload: { user_id: user.id, reference: r.reference_no, kind: r.kind },
      },
      { actor_user_id: user.id, request_id: req.id },
    );
    return mobileRequest(tx, updated);
  });
}

/**
 * Replaces the document for one flagged requirement (mobile replaceFlaggedRequirement): the attachment for that
 * requirement is swapped and the flag resolved. The status does not move; the resident resubmits once all are replaced.
 */
export async function replaceFlagged(req: FastifyRequest, id: string, flagId: string, fileId: string) {
  const { user } = await requireCitizen(req);
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const r = await myRequest(tx, user.id, id);
    const flag = r.flagged_requirements.find((f) => f.id === flagId);
    if (!flag) throw new AppError(404, 'NOT_FOUND', `No flagged requirement "${flagId}" on this ${recordNoun(r.kind)}`);
    if (flag.resolved_at) throw new AppError(409, 'ALREADY_RESOLVED', 'That requirement was already replaced');
    if (r.status !== 'Under Review')
      throw new AppError(409, 'NOT_UNDER_REVIEW', `${aRecord(r.kind)} that is ${residentStatusLabel(r.status)} takes no replacements`);
    const at = clock.now().toISOString();
    const file = await attachFile(tx, fileId, { entity: 'request', entity_id: r.id }, { purposes: ['requirement'], ownerUserId: user.id });
    const i = r.attachments.findIndex((a) => a.requirement_label === flag.requirement_label);
    const next = attachmentFrom(file, flag.requirement_label, at, false, i === -1 ? null : r.attachments[i]!.file_id);
    const attachments = i === -1 ? [...r.attachments, next] : r.attachments.map((a, j) => (j === i ? next : a));
    const updated = await tx.repo(C.requests).update(
      r.id,
      {
        attachments,
        flagged_requirements: r.flagged_requirements.map((f) => (f.id === flagId ? { ...f, resolved_at: at } : f)),
      },
      r.version,
    );
    // The new file is also the resident's current copy, so the refused one is not offered on the next form (T36, 25 Dec 2026).
    await rememberRequestFiles(tx, { ...updated, attachments: [next] });
    return mobileRequest(tx, updated);
  });
}

/**
 * Corrects the record details typed in Purpose while staff have them flagged (X05, 25 Dec 2026): the new text replaces the
 * old one and the flag is resolved, as a replaced file does. The resident then resubmits.
 */
export async function correctMyDetails(req: FastifyRequest, id: string, body: { requirement: string; purpose: string }) {
  const { user } = await requireCitizen(req);
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const r = await myRequest(tx, user.id, id);
    if (answerOf(body.requirement) !== 'text')
      throw new AppError(400, 'NOT_TEXT', 'This requirement needs a file. Attach a new one instead.', { field: 'requirement' });
    if (r.status !== 'Under Review')
      throw new AppError(409, 'NOT_UNDER_REVIEW', `${aRecord(r.kind)} that is ${residentStatusLabel(r.status)} takes no corrections`);
    const open = r.flagged_requirements.filter((f) => f.requirement_label === body.requirement && !f.resolved_at);
    if (!open.length) throw new AppError(409, 'NOT_FLAGGED', 'The office did not ask for a change to these details');
    const at = clock.now().toISOString();
    const updated = await tx.repo(C.requests).update(
      r.id,
      {
        purpose: body.purpose,
        flagged_requirements: r.flagged_requirements.map((f) => (open.includes(f) ? { ...f, resolved_at: at } : f)),
      },
      r.version,
    );
    return mobileRequest(tx, updated);
  });
}

/** Resubmits once every flagged requirement is replaced (mobile resubmitApplication). Staff take it from Resubmitted. */
export async function resubmitMine(req: FastifyRequest, id: string) {
  const { user } = await requireCitizen(req);
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const r = await myRequest(tx, user.id, id);
    if (r.status !== 'Under Review')
      throw new AppError(409, 'NOT_UNDER_REVIEW', `${aRecord(r.kind)} that is ${residentStatusLabel(r.status)} cannot be resubmitted`);
    // A step the office does itself, flagged before that was refused, asks nothing of the resident: it never holds this back.
    const asked = r.flagged_requirements.filter((f) => f.resolved_at || answerOf(f.requirement_label) !== 'office');
    if (!asked.length)
      throw new AppError(409, 'NOTHING_FLAGGED', `Nothing was flagged; the office is still checking this ${recordNoun(r.kind)}`);
    if (asked.some((f) => !f.resolved_at)) throw new AppError(409, 'FLAGS_OPEN', 'Replace every flagged requirement first');
    const at = clock.now().toISOString();
    const updated = await tx.repo(C.requests).update(
      r.id,
      {
        status: 'Resubmitted',
        flagged_requirements: r.flagged_requirements.map((f) => (f.resolved_at ? f : { ...f, resolved_at: at })),
        // A replaced file stays unticked (flagging unticked it), like every file the resident sends: staff open the new copy and
        // tick it (E2E 24 Dec 2026; before, resubmitting ticked the replaced files).
        received_requirements: r.received_requirements,
        // BE-11: a Dokyu request is a request; a Tulong application keeps the app's wording.
        status_history: [
          ...r.status_history,
          {
            status: 'Resubmitted',
            at,
            remarks: `${r.kind === 'dokyu' ? 'Request' : 'Application'} resubmitted for review.`,
            actor: 'Citizen',
            by_user_id: user.id,
            kind: 'step',
          },
        ],
      },
      r.version,
    );
    await events.emit(
      tx,
      { type: 'request.resubmitted', entity: 'request', entity_id: r.id, payload: { user_id: user.id, reference: r.reference_no } },
      { actor_user_id: user.id, request_id: req.id },
    );
    return mobileRequest(tx, updated);
  });
}
