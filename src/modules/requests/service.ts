import type { FastifyRequest } from 'fastify';
import { C, type RequestAttachment, type RequestReceipt, type RequestRow, type ResidentAccountRow, type ServiceRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { closedReason, ineligibleReason, type ServiceDefinition } from '../catalog/portal/service-def.ts';
import { definitionAt, liveDefinition, manilaDate, setHasRequests } from '../catalog/service.ts';
import { attachFile } from '../files/service.ts';
import { accessLevelOf, hasCapability } from '../identity/access-level.ts';
import { fullName } from '../identity/service.ts';
import { STATUS_LABELS } from '../reference/data.ts';
import { ageOn, ensureIndividual } from '../residents/profile.ts';
import { attachmentFrom, isOpenRequest, toMobileRequest } from './dto.ts';
import { validateAnswers } from './form.ts';

setHasRequests(async (tx, key) => (await tx.repo(C.requests).count({ service_key: key })) > 0);

const CANCELLABLE = new Set(STATUS_LABELS.filter((s) => s.kind === 'request' && s.allows_citizen_cancel).map((s) => s.label));
/** Tulong statuses that mean the help was received (mobile tulong_eligibility.dart). */
const RECEIVED = new Set(['Approved', 'Mark to Release', 'Released']);
const REAPPLY = new Set(['Rejected', 'Cancelled']);

export interface AttachmentInput { requirement: string; file_id: string; reuse?: boolean | undefined }
export interface SubmitInput {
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
export async function openRequestsFor(tx: RepositoryFactory, key: string) {
  return (await tx.repo(C.requests).all({ service_key: key })).filter(isOpenRequest).length;
}

export async function liveServiceFor(tx: RepositoryFactory, key: string): Promise<{ svc: ServiceRow; def: ServiceDefinition }> {
  const svc = await tx.repo(C.services).findOne({ key });
  const def = svc ? await liveDefinition(tx, svc) : null;
  if (!svc || !def || svc.status === 'Archived') throw new AppError(404, 'NOT_FOUND', `No service "${key}" in the catalogue`);
  return { svc, def };
}

/** Eligibility beyond being verified: the definition's rules, then the app's Tulong rule (one active or received application per program). */
async function assertEligible(tx: RepositoryFactory, def: ServiceDefinition, account: ResidentAccountRow, birthdate: string | null, now: Date) {
  const mine = (await tx.repo(C.requests).all({ applicant_account_id: account.id, service_key: def.key })).filter((r) => !REAPPLY.has(r.status));
  const year = manilaDate(now).slice(0, 4);
  const already = def.eligibility.oncePer === 'ever' ? mine.length > 0 : def.eligibility.oncePer === 'year' ? mine.some((r) => manilaDate(new Date(r.submitted_at)).startsWith(year)) : false;
  const why = ineligibleReason(def, { barangay: account.barangay, age: ageOn(birthdate, now), verified: accessLevelOf(account.status) === 'Verified', already });
  if (why) throw new AppError(409, 'NOT_ELIGIBLE', why);
  if (def.kind === 'tulong' && mine.length) {
    const latest = mine.sort((a, b) => b.submitted_at.localeCompare(a.submitted_at))[0]!;
    if (RECEIVED.has(latest.status)) throw new AppError(409, 'TULONG_RECEIVED', 'You have already received this assistance and cannot submit another application for the same assistance at this time.', { request_id: latest.id, reference: latest.reference_no });
    throw new AppError(409, 'TULONG_ACTIVE', 'You already have an active application for this assistance.', { request_id: latest.id, reference: latest.reference_no });
  }
}

/** Attaches uploads (purpose requirement) or reuses a file already on the resident's record (Master File). */
export async function collectAttachments(
  tx: RepositoryFactory, def: ServiceDefinition, inputs: AttachmentInput[], requestId: string, ownerUserId: string, at: string,
): Promise<RequestAttachment[]> {
  const out: RequestAttachment[] = [];
  for (const [i, a] of inputs.entries()) {
    if (!def.requirements.includes(a.requirement)) throw new AppError(400, 'UNKNOWN_REQUIREMENT', `"${a.requirement}" is not a requirement of ${def.name}`, { field: `attachments.${i}.requirement` });
    let file;
    if (a.reuse) {
      file = await tx.repo(C.files).get(a.file_id);
      if (!file || file.deleted_at || file.owner_user_id !== ownerUserId || !file.attached_to || !['requirement', 'id_scan'].includes(file.purpose)) {
        throw new AppError(400, 'FILE_INVALID', 'Only a requirement or ID you already submitted can be reused', { field: `attachments.${i}.file_id` });
      }
    } else {
      file = await attachFile(tx, a.file_id, { entity: 'request', entity_id: requestId }, { purposes: ['requirement'], ownerUserId, field: `attachments.${i}.file_id` });
    }
    out.push(attachmentFrom(file, a.requirement, at, a.reuse === true));
  }
  return out;
}

export function receiptFor(r: Pick<RequestRow, 'requires_payment' | 'fee' | 'applicant_name' | 'type_name' | 'reference_no'>, method: string | null, ref: string, at: string): RequestReceipt {
  const type = !r.requires_payment ? 'free' : method === 'GCash' ? 'gcash' : method === 'Maya' ? 'maya' : 'onsite';
  return { type, amount: r.requires_payment ? r.fee : 'Free', reference_number: ref, date_time: at, resident_name: r.applicant_name, service_name: r.type_name, request_reference_number: r.reference_no };
}

export async function submitRequest(req: FastifyRequest, body: SubmitInput): Promise<{ replay: boolean; request: ReturnType<typeof toMobileRequest> }> {
  const { account: signedIn, user } = await requireCitizen(req);
  const { store, clock, refs, events } = req.server.deps;
  return store.run(async (tx) => {
    const replay = await tx.repo(C.requests).findOne({ applicant_user_id: user.id, client_uuid: body.client_uuid });
    if (replay) return { replay: true, request: toMobileRequest(replay) };
    const account = await tx.repo(C.residentAccounts).require(signedIn.id);
    const { svc, def } = await liveServiceFor(tx, body.service_key);
    if (!hasCapability(account.status, def.kind)) throw new AppError(403, 'VERIFICATION_REQUIRED', 'Only verified residents can request Dokyu documents and Tulong assistance', { capability: def.kind });
    if (body.service_version !== undefined && body.service_version !== def.version) {
      throw new AppError(409, 'FORM_OUTDATED', `The form changed (now version ${def.version}). Refresh the catalogue and try again.`, { current_version: def.version });
    }
    const now = clock.now();
    const closed = closedReason(def, manilaDate(now), await openRequestsFor(tx, def.key));
    if (closed) throw new AppError(409, 'SERVICE_CLOSED', closed);
    const ind = await ensureIndividual(tx, account);
    await assertEligible(tx, def, account, ind.birthdate, now);
    const { answers, errors } = validateAnswers(def, body.form_fields ?? {}, now);
    if (Object.keys(errors).length) throw new AppError(400, 'FORM_INVALID', 'Some answers need attention', { fields: errors });
    const requiresPayment = def.kind === 'dokyu' && def.payment.required;
    let method: string | null = null;
    if (requiresPayment) {
      if (!body.payment_method || !def.payment.methods.includes(body.payment_method)) throw new AppError(400, 'PAYMENT_METHOD_REQUIRED', `Choose how to pay: ${def.payment.methods.join(', ')}`, { methods: def.payment.methods });
      method = body.payment_method;
    }
    const at = now.toISOString();
    const reference = await refs.next(def.kind === 'dokyu' ? 'DR' : 'AR');
    const base: Omit<RequestRow, 'id' | 'version' | 'created_at' | 'updated_at'> = {
      client_uuid: body.client_uuid, reference_no: reference, kind: def.kind, service_key: def.key, service_version: def.version, item: svc.item,
      type_name: def.name, office: def.office, handled_by: def.handledBy, barangay: account.barangay, barangay_id: account.barangay_id,
      applicant_user_id: user.id, applicant_account_id: account.id, applicant_name: fullName(account), purpose: (body.purpose ?? '').trim(),
      form_fields: answers, status: 'Submitted', status_history: [{ status: 'Submitted', at, remarks: 'Request submitted via mobile app.', actor: 'Citizen', by_user_id: user.id }],
      attachments: [], flagged_requirements: [], citizen_remarks: body.citizen_remarks?.trim() || null, admin_remarks: null, rejection_guidance: null,
      expected_days: def.days, requires_payment: requiresPayment, fee: def.fee, payment_method: method, receipt: null, appeal: null, release: null,
      submitted_at: at, closed_at: null, rejected_at: null, claimed_by_user_id: null, claimed_by_name: null, source: 'Mobile App', encoded_by_user_id: null,
    };
    let row = await tx.repo(C.requests).insert(base);
    const attachments = await collectAttachments(tx, def, body.attachments ?? [], row.id, user.id, at);
    // Every Dokyu request gets a receipt at submission, free or paid (mock payment: settled at once, as in the app).
    const receipt = def.kind === 'dokyu' ? receiptFor(base, method, await refs.next('PAY'), at) : null;
    row = await tx.repo(C.requests).update(row.id, { attachments, receipt });
    await events.emit(tx, { type: 'request.submitted', entity: 'request', entity_id: row.id, payload: { user_id: user.id, reference, type_name: def.name, kind: def.kind } }, { actor_user_id: user.id, request_id: req.id });
    return { replay: false, request: toMobileRequest(row) };
  });
}

async function myRequest(tx: RepositoryFactory, userId: string, id: string) {
  const repo = tx.repo(C.requests);
  const r = (await repo.get(id)) ?? (await repo.findOne({ reference_no: id }));
  if (!r || r.applicant_user_id !== userId) throw new AppError(404, 'NOT_FOUND', `No request "${id}"`);
  return r;
}

export async function listMyRequests(req: FastifyRequest, q: { kind?: 'dokyu' | 'tulong' | undefined; status?: string | undefined }) {
  const { user } = await requireCitizen(req);
  let rows = await req.server.deps.store.repo(C.requests).all({ applicant_user_id: user.id });
  if (q.kind) rows = rows.filter((r) => r.kind === q.kind);
  if (q.status) rows = rows.filter((r) => r.status === q.status);
  rows.sort((a, b) => b.submitted_at.localeCompare(a.submitted_at));
  return { items: rows.map(toMobileRequest) };
}

export async function getMyRequest(req: FastifyRequest, id: string) {
  const { user } = await requireCitizen(req);
  const store = req.server.deps.store;
  const r = await myRequest(store, user.id, id);
  return { ...toMobileRequest(r), form: (await definitionAt(store, r.service_key, r.service_version)).formSpec };
}

export async function cancelMyRequest(req: FastifyRequest, id: string, reason?: string) {
  const { user } = await requireCitizen(req);
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const r = await myRequest(tx, user.id, id);
    if (!CANCELLABLE.has(r.status)) throw new AppError(409, 'CANNOT_CANCEL', `A request that is ${r.status} can no longer be cancelled`, { status: r.status });
    const at = clock.now().toISOString();
    const updated = await tx.repo(C.requests).update(r.id, {
      status: 'Cancelled', closed_at: at,
      status_history: [...r.status_history, { status: 'Cancelled', at, remarks: reason?.trim() ? `Cancelled by citizen: ${reason.trim()}` : 'Cancelled by citizen.', actor: 'Citizen', by_user_id: user.id }],
    }, r.version);
    await events.emit(tx, { type: 'request.cancelled', entity: 'request', entity_id: r.id, payload: { user_id: user.id, reference: r.reference_no } }, { actor_user_id: user.id, request_id: req.id });
    return toMobileRequest(updated);
  });
}
