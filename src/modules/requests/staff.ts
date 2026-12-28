import { idCheckLabel, type IdCheck, type ReleaseIdType } from './id-check.ts';
import { hasWords } from '../../lib/fold-text.ts';
import { pageAfterId } from '../../lib/pagination.ts';
import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { C, type RequestRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { DataStore, RepositoryFactory } from '../../ports/repository.ts';
import { allowAuditRows, appendAudit } from '../audit/audit.ts';
import { can, canOpenSub, inScope, type Person } from '../access/engine.ts';
import { addHandBack } from '../access/less-access.ts';
import { subSlug } from '../access/portal/nav.ts';
import { roleByKey } from '../access/portal/roles.ts';
import { systemAudit } from '../access/role-rulings.ts';
import {
  assertCan,
  assertInScope,
  assertSub,
  denyMissingAction,
  loadPerson,
  requireStaff,
  scopeList,
  type StaffContext,
} from '../access/service.ts';
import type { ServiceDefinition } from '../catalog/portal/service-def.ts';
import { KIND_SUBS, definitionAt, optionalAt } from '../catalog/service.ts';
import { switchedOff } from '../catalog/dokyu-offer.ts';
import { hasCapability } from '../identity/access-level.ts';
import { findResident } from '../residents/service.ts';
import { recordCounterPayment } from '../payments/service.ts';
import { assertCashierFor } from '../payments/cashier.ts';
import { closeRequestPayments, ensureCounterPayment, readWithReceipt, refundDue, storeReceipt, withReceipt } from '../payments/rows.ts';
import { answerOf, historyWithKinds, isOpenRequest, liveClaimCode, OPEN_REQUEST_STATUSES, payMethodOf, wasWithdrawn } from './dto.ts';
import { CASE_EVENTS } from '../notifications/case-notices.ts';
import { nextSteps, stageOf, type Step } from './portal/workflow.ts';
import {
  announcePaidAtFiling,
  checkFiling,
  createRequest,
  isAssessedFee,
  liveServiceFor,
  mobileRequest,
  paymentsOf,
  type AttachmentInput,
} from './service.ts';
import { splitContact } from './form.ts';
import { formatPesoAmount } from '../../lib/format-money.ts';
import { aRecord, recordNoun } from '../../lib/display-words.ts';

export type Kind = 'dokyu' | 'tulong';
/** Where documents wait for pickup (Dokyu) and approved aid waits for payout (Tulong). */
export const PICKUP_SUBS: Record<Kind, string> = { dokyu: 'Release & pickup', tulong: 'Payouts' };
/** Statuses in which staff tick requirements as received (portal request-page canTick). */
const TICKABLE = new Set(['Submitted', 'Pending Review', 'Resubmitted', 'Under Verification', 'Under Review']);
/** The statuses a request is new or back in, from which Start verification moves it (and claims it when nobody holds it). */
const STARTS_VERIFICATION = new Set(['Submitted', 'Pending Review', 'Resubmitted']);

/** The name written into history and audit: the real actor, also while viewing as someone. */
const actorName = (ctx: StaffContext) => ctx.actor.name;

/**
 * A service the municipal office handles is not worked by barangay staff, who can still follow it
 * (portal request-page wrongLevel: what counts is a Barangay role, not the barangays assigned).
 */
export function wrongLevel(p: Person, r: Pick<RequestRow, 'handled_by'>): boolean {
  return r.handled_by === 'lgu' && !p.superAdmin && roleByKey(p.roleKey ?? '')?.group === 'Barangay';
}

export interface StepView extends Step {
  danger: boolean;
  allowed: boolean;
  blocked: string;
}

const openFlags = (r: RequestRow) => r.flagged_requirements.filter((f) => !f.resolved_at);
const needsFee = (r: RequestRow) => r.requires_payment && isAssessedFee(r.fee) && !r.fee_assessed;
const isPaid = (r: RequestRow) => !r.requires_payment || r.receipt !== null;

/** What staff can ask the resident to correct: not a step the office does itself (an interview, a case study). */
const flaggable = (def: ServiceDefinition) => def.requirements.filter((q) => answerOf(q) !== 'office');

/** Why a step cannot be taken yet ('' when it can), as the portal shows it. */
function blockedReason(r: RequestRow, def: ServiceDefinition, s: Step, optional: string[]): string {
  // Only mandatory requirements gate approval (decision 7: mandatory unless the office marked them optional).
  if (s.to === 'Approved' && def.requirements.some((q) => !optional.includes(q) && !r.received_requirements.includes(q)))
    return 'Tick every mandatory requirement as received first.';
  if (s.to === 'Mark to Release' && !isPaid(r))
    return needsFee(r) ? 'Set the fee and record the payment first.' : 'Record the payment first.';
  // Its fee was refunded while it waited for pickup: nothing leaves the office unpaid.
  if (s.to === 'Released' && r.requires_payment && !isPaid(r)) return 'The payment was refunded. Record the payment before releasing it.';
  if (s.to === 'Under Review' && !flaggable(def).some((q) => !openFlags(r).some((f) => f.requirement_label === q))) {
    return flaggable(def).length ? 'Every requirement is already flagged.' : 'This service has no requirements to flag.';
  }
  return '';
}

/** Extra steps owned by later modules (appeals, Sprint 15) are plugged in here. */
interface StepCtx {
  actor: string;
  actorUserId: string;
  now: Date;
}
type StepSource = (p: Person, r: RequestRow, ctx: StepCtx) => StepView[] | null;
const stepSources: StepSource[] = [];
export function addStepSource(s: StepSource) {
  stepSources.push(s);
}

function stepsFor(p: Person, r: RequestRow, def: ServiceDefinition, ctx: StepCtx, optional: string[] = []): StepView[] {
  // Historical imports: a past record is kept as it was imported; it takes no further steps.
  if (r.source === 'Imported') return [];
  for (const src of stepSources) {
    const out = src(p, r, ctx);
    if (out) return out;
  }
  const level = wrongLevel(p, r);
  return nextSteps(r.kind, r.status).map((s) => ({
    ...s,
    danger: s.danger ?? false,
    allowed: !level && can(p, r.kind, r.item, s.action),
    blocked: blockedReason(r, def, s, optional),
  }));
}

async function findRequest(tx: RepositoryFactory, id: string): Promise<RequestRow> {
  const repo = tx.repo(C.requests);
  const r = (await repo.get(id)) ?? (await repo.findOne({ reference_no: id }));
  if (!r) throw new AppError(404, 'NOT_FOUND', `No request or application "${id}"`);
  return r;
}

/** Loads a request the person may open: queue sub, View on its item, its barangay in scope. */
export async function requestForStaff(tx: RepositoryFactory, p: Person, id: string): Promise<RequestRow> {
  const r = await findRequest(tx, id);
  // The queue, or the pickup/payout list, opens it.
  if (!canOpenSub(p, r.kind, subSlug(PICKUP_SUBS[r.kind]))) assertSub(p, r.kind, KIND_SUBS[r.kind].queue);
  assertCan(p, r.kind, r.item, 'View');
  assertInScope(p, r.kind, r.barangay);
  return r;
}

/** The person may work it: not a municipal service for a barangay role, and holds the action on the item. */
export function assertWork(p: Person, r: RequestRow, action: string) {
  if (wrongLevel(p, r))
    throw new AppError(
      403,
      'WRONG_LEVEL',
      `${r.type_name} is handled by the municipal office; barangay staff can follow it but not work it`,
      { handled_by: r.handled_by },
    );
  if (!can(p, r.kind, r.item, action)) throw denyMissingAction(r.kind, r.item, action);
}

/** `off`: the request's Dokyu service has been switched off (DOKYU-TWO-SERVICES.md); the request is still worked. */
function queueRow(p: Person, r: RequestRow, off = false) {
  return {
    id: r.id,
    reference_no: r.reference_no,
    kind: r.kind,
    service_key: r.service_key,
    item: r.item,
    type_name: r.type_name,
    applicant_name: r.applicant_name,
    applicant_account_id: r.applicant_account_id,
    barangay: r.barangay,
    barangay_id: r.barangay_id,
    status: r.status,
    stage: stageOf(r.status),
    submitted_at: r.submitted_at,
    source: r.source,
    handled_by: r.handled_by,
    claimed_by_user_id: r.claimed_by_user_id,
    claimed_by_name: r.claimed_by_name,
    open_flags: openFlags(r).length,
    requires_payment: r.requires_payment,
    paid: isPaid(r),
    appeal_state: r.appeal?.state ?? null,
    can_work: !wrongLevel(p, r) && can(p, r.kind, r.item, 'Process'),
    imported:
      r.source === 'Imported' && r.imported && r.import_id
        ? {
            import_id: r.import_id,
            import_ref: r.imported.import_ref,
            filename: r.imported.filename,
            file_row: r.imported.file_row,
            name_in_file: r.imported.name_in_file,
            birthdate: r.imported.birthdate,
            barangay: r.imported.barangay,
            reference: r.imported.reference,
            remarks: r.imported.remarks,
            amount_centavos: r.imported.amount_centavos,
            linked: r.applicant_account_id !== null,
          }
        : null,
    service_switched_off: off,
    version: r.version,
  };
}

interface QueueQuery {
  kind: Kind;
  status?: string | undefined;
  item?: string | undefined;
  q?: string | undefined;
  mine?: boolean | undefined;
  source?: string | undefined;
  appeal?: 'open' | 'decided' | 'any' | 'none' | undefined;
  cursor?: string | undefined;
  limit: number;
}

export async function staffQueue(req: FastifyRequest, q: QueueQuery, brgy: string | undefined) {
  const { person, user } = await requireStaff(req);
  assertSub(person, q.kind, KIND_SUBS[q.kind].queue);
  let rows = scopeList(
    person,
    q.kind,
    await req.server.deps.store.repo(C.requests).all({ kind: q.kind }),
    (r) => r.barangay,
    (r) => r.item,
  );
  // v1.1.2: with an `appeal` filter and no `status`, every status is searched (a denied appeal is a closed request).
  const status = q.status ?? (q.appeal ? 'all' : 'open');
  if (status === 'open') rows = rows.filter(isOpenRequest);
  else if (status !== 'all') rows = rows.filter((r) => r.status === status);
  if (brgy) rows = rows.filter((r) => r.barangay === brgy);
  if (q.item) rows = rows.filter((r) => r.item === q.item);
  if (q.source) rows = rows.filter((r) => r.source === q.source);
  if (q.mine) rows = rows.filter((r) => r.claimed_by_user_id === user.id);
  if (q.appeal === 'open') rows = rows.filter((r) => r.appeal?.state === 'open');
  else if (q.appeal === 'decided') rows = rows.filter((r) => r.appeal?.state === 'granted' || r.appeal?.state === 'denied');
  else if (q.appeal === 'any') rows = rows.filter((r) => r.appeal !== null && r.appeal !== undefined);
  else if (q.appeal === 'none') rows = rows.filter((r) => !r.appeal);
  if (q.q) {
    const needle = q.q.toLowerCase();
    rows = rows.filter((r) => [r.reference_no, r.applicant_name, r.type_name].some((v) => hasWords(v, needle)));
  }
  // Oldest first: the queue is worked in the order it came in.
  rows.sort((a, b) => a.submitted_at.localeCompare(b.submitted_at) || a.reference_no.localeCompare(b.reference_no));
  const page = pageAfterId(rows, q.cursor, q.limit);
  const off = new Set((await req.server.deps.store.repo(C.services).all({ kind: q.kind })).filter(switchedOff).map((s) => s.key));
  // One read for the page: a request that a payment already pays reads paid, also before its receipt is stored.
  const payments = await paymentsOf(
    req.server.deps.store,
    page.items.filter((r) => !isPaid(r) && isOpenRequest(r)),
  );
  const items = page.items.map((r) => queueRow(person, withReceipt(r, payments.get(r.id) ?? []), off.has(r.service_key)));
  return { items, total: rows.length, next_cursor: page.next_cursor };
}

/** The labelled answers, in form order (hidden or unanswered questions left out). */
function labelledAnswers(def: ServiceDefinition, answers: Record<string, unknown>) {
  return def.formSpec.steps.flatMap((s) =>
    s.fields.filter((f) => f.key in answers).map((f) => ({ step: s.label, key: f.key, label: f.label, value: answers[f.key] })),
  );
}

export async function staffDetailDto(tx: RepositoryFactory, ctx: StaffContext, row: RequestRow, now: Date) {
  const payments = row.requires_payment ? await tx.repo(C.payments).all({ request_id: row.id }) : [];
  const r = withReceipt(row, payments);
  const def = await definitionAt(tx, r.service_key, r.service_version);
  const optional = await optionalAt(tx, r.service_key, r.service_version);
  const svc = await tx.repo(C.services).findOne({ key: r.service_key });
  const steps = stepsFor(ctx.person, r, def, { actor: actorName(ctx), actorUserId: ctx.user.id, now }, optional);
  // BE-11: a payment made for a request that then closed undelivered, or a second payment, is owed back until refunded.
  const owed = payments.filter((p) => refundDue(p, r));
  return {
    ...queueRow(ctx.person, r, !!svc && switchedOff(svc)),
    // Staff never see the claim code: the resident shows it at pickup.
    request: { ...(await mobileRequest(tx, r)), claim_code: null },
    contact: r.contact ?? null,
    answers: labelledAnswers(def, r.form_fields),
    requirements: def.requirements.map((label) => {
      const flag = openFlags(r).find((f) => f.requirement_label === label) ?? null;
      return {
        label,
        mandatory: !optional.includes(label),
        answer: answerOf(label),
        received: r.received_requirements.includes(label),
        flag: flag ? { id: flag.id, reason: flag.reason, flagged_at: flag.flagged_at } : null,
        file_ids: r.attachments.filter((a) => a.requirement_label === label).map((a) => a.file_id),
      };
    }),
    payment: {
      required: r.requires_payment,
      fee: r.fee,
      needs_fee: needsFee(r),
      paid: isPaid(r),
      method: payMethodOf(r),
      reference: r.receipt?.reference_number ?? null,
      or_number: r.receipt?.official_receipt_number ?? null,
      refund_due: owed.length > 0,
      refund_payment_ids: owed.map((p) => p.id),
    },
    history: historyWithKinds(r.status_history),
    steps,
    missing_actions: [...new Set(steps.filter((s) => !s.allowed).map((s) => s.action))],
    wrong_level: wrongLevel(ctx.person, r),
    appeal: r.appeal,
    release: r.release
      ? {
          expires_at: r.release.expires_at,
          marked_at: r.release.marked_at,
          released_at: r.release.released_at,
          released_by: r.release.released_by,
          released_to: r.release.released_to,
          pickup: r.release.pickup,
          method: r.release.method,
          id_check: r.release.id_check ? { ...r.release.id_check, label: idCheckLabel(r.release.id_check as IdCheck) } : null,
        }
      : null,
    rejection: r.status === 'Rejected' ? { reason: r.admin_remarks, guidance: r.rejection_guidance, rejected_at: r.rejected_at } : null,
  };
}

export async function staffRequestDetail(req: FastifyRequest, id: string) {
  const ctx = await requireStaff(req);
  const { store, clock } = req.server.deps;
  const r = await requestForStaff(store, ctx.person, id);
  return staffDetailDto(store, ctx, r, clock.now());
}

export interface TransitionInput {
  to: string;
  payout?:
    | { form?: 'Cash' | 'Goods' | 'Service' | undefined; amount_centavos?: number | null | undefined; description?: string | undefined }
    | undefined;
  remarks?: string | undefined;
  reason?: string | undefined;
  guidance?: string | undefined;
  requirement?: string | undefined;
  released_to?: string | undefined;
  claim_code?: string | undefined;
  id_checked?: boolean | undefined;
  id_type?: ReleaseIdType | undefined;
  last4?: string | undefined;
  grounds?: string | undefined;
  amount_approved_centavos?: number | undefined;
  version?: number | undefined;
}

/** Extra handling for a target status, owned by later modules (release, Sprint 15). Returns the patch and remarks. */
type TransitionHook = (
  tx: RepositoryFactory,
  r: RequestRow,
  body: TransitionInput,
  at: string,
  ctx: StaffContext,
  req: FastifyRequest,
) => Promise<{ patch: Partial<RequestRow>; remarks?: string } | null>;
const hooks: TransitionHook[] = [];
export function addTransitionHook(h: TransitionHook) {
  hooks.push(h);
}

const STATUS_EVENT = 'request.status_changed';

/** Moves a request one step along the portal workflow (nextSteps). Illegal → 409, missing action → 403, blocked → 409. */
export async function transitionRequest(req: FastifyRequest, id: string, body: TransitionInput) {
  const ctx = await requireStaff(req);
  return req.server.deps.store.run(async (tx) => (await transitionIn(tx, req, ctx, id, body)).dto);
}

/** Hooks that run after a transition is written, inside the same unit of work (Sprint 18: Tulong payouts). Return extra audit fields. */
type AfterTransitionHook = (
  tx: RepositoryFactory,
  before: RequestRow,
  after: RequestRow,
  body: TransitionInput,
  ctx: StaffContext,
  req: FastifyRequest,
) => Promise<Record<string, unknown> | null>;
const afterHooks: AfterTransitionHook[] = [];
export function addAfterTransitionHook(h: AfterTransitionHook) {
  afterHooks.push(h);
}

/** The transition inside the caller's unit of work (one audit row). */
export async function transitionIn(tx: RepositoryFactory, req: FastifyRequest, ctx: StaffContext, id: string, body: TransitionInput) {
  const { clock, events } = req.server.deps;
  {
    const found = await requestForStaff(tx, ctx.person, id);
    // v1.1.5: 409 VERSION_CONFLICT (was STALE) like every other versioned write. `details.legacy_code: "STALE"` and
    // `details.version` keep older readers working until v1.2.0, which drops them.
    if (body.version !== undefined && body.version !== found.version) {
      throw new AppError(409, 'VERSION_CONFLICT', `Someone else changed this ${recordNoun(found.kind)}; reload it`, {
        expected: body.version,
        actual: found.version,
        version: found.version,
        legacy_code: 'STALE',
      });
    }
    const now = clock.now();
    const at = now.toISOString();
    const r = await storeReceipt(tx, found, at);
    const def = await definitionAt(tx, r.service_key, r.service_version);
    const actor = actorName(ctx);
    const steps = stepsFor(
      ctx.person,
      r,
      def,
      { actor, actorUserId: ctx.user.id, now },
      await optionalAt(tx, r.service_key, r.service_version),
    );
    const step = steps.find((s) => s.to === body.to);
    if (!step)
      throw new AppError(409, 'ILLEGAL_TRANSITION', `${aRecord(r.kind)} that is ${r.status} cannot move to ${body.to}`, {
        status: r.status,
        allowed: steps.map((s) => s.to),
      });
    assertWork(ctx.person, r, step.action);
    if (!step.allowed) throw denyMissingAction(r.kind, r.item, step.action);
    if (step.blocked) throw new AppError(409, 'STEP_BLOCKED', step.blocked, { to: body.to });
    const amountApproved = body.amount_approved_centavos ?? null;
    if (amountApproved !== null && (r.kind !== 'tulong' || body.to !== 'Approved'))
      throw new AppError(400, 'AMOUNT_NOT_ALLOWED', 'An approved amount is recorded only when a Tulong application is approved', {
        field: 'amount_approved_centavos',
      });
    let patch: Partial<RequestRow> = {};
    let remarks = body.remarks?.trim() || '';
    let custom = null;
    for (const h of hooks) {
      custom = await h(tx, r, body, at, ctx, req);
      if (custom) break;
    }
    if (custom) {
      patch = custom.patch;
      if (custom.remarks !== undefined) remarks = custom.remarks;
    } else if (body.to === 'Approved') {
      // Approved again (after an appeal) keeps only the new decision's amount.
      if (r.kind === 'tulong') patch = { amount_approved_centavos: amountApproved };
    } else if (body.to === 'Rejected') {
      const reason = body.reason?.trim() ?? '';
      if (reason.length < 10)
        throw new AppError(
          400,
          'REASON_REQUIRED',
          `Give the reason for ${['Approved', 'Mark to Release'].includes(r.status) ? 'withdrawing the approval' : 'rejecting'} (at least 10 characters)`,
          { field: 'reason' },
        );
      // BE-11: a Dokyu request is a request; Tulong keeps "application" (the app's wording for both).
      const guidance = body.guidance?.trim() || `Submit a new ${r.type_name} ${r.kind === 'dokyu' ? 'request' : 'application'}.`;
      patch = { admin_remarks: reason, rejection_guidance: guidance, rejected_at: at, closed_at: at };
      remarks = reason;
    } else if (body.to === 'Under Review') {
      const label = body.requirement ?? '';
      const reason = body.reason?.trim() ?? '';
      if (!def.requirements.includes(label))
        throw new AppError(400, 'UNKNOWN_REQUIREMENT', `Choose one of the requirements of ${def.name} to flag`, {
          field: 'requirement',
          requirements: flaggable(def),
        });
      if (answerOf(label) === 'office')
        throw new AppError(400, 'OFFICE_REQUIREMENT', 'The office does this step, so there is nothing for the resident to correct.', {
          field: 'requirement',
          requirements: flaggable(def),
        });
      if (openFlags(r).some((f) => f.requirement_label === label))
        throw new AppError(409, 'ALREADY_FLAGGED', `"${label}" is already flagged`);
      if (reason.length < 5)
        throw new AppError(400, 'REASON_REQUIRED', 'Say what is wrong with the requirement (at least 5 characters)', { field: 'reason' });
      patch = {
        flagged_requirements: [
          ...r.flagged_requirements,
          { id: randomUUID(), requirement_label: label, reason, flagged_at: at, resolved_at: null, flagged_by: actor },
        ],
        received_requirements: r.received_requirements.filter((q) => q !== label),
      };
      remarks = `${label}: ${reason}`;
    } else if (body.to === 'Resubmitted') {
      // Staff record that the resident brought the corrected papers: every flag is resolved and ticked.
      const labels = openFlags(r).map((f) => f.requirement_label);
      patch = {
        flagged_requirements: r.flagged_requirements.map((f) => (f.resolved_at ? f : { ...f, resolved_at: at })),
        received_requirements: def.requirements.filter((q) => r.received_requirements.includes(q) || labels.includes(q)),
      };
      remarks ||= 'Resident sent the corrected requirement.';
    }
    // E2E 24 Dec 2026 (process gap): starting verification on a request nobody holds also claims it for whoever started,
    // so the page and the queues show who is handling it without a separate Claim it. A request someone holds stays theirs.
    if (body.to === 'Under Verification' && STARTS_VERIFICATION.has(r.status) && !r.claimed_by_user_id && !patch.claimed_by_user_id) {
      patch = { ...patch, claimed_by_user_id: ctx.user.id, claimed_by_name: actor };
    }
    // BE-11: rejecting (final or not) voids pending payments; a payment already made is flagged to refund.
    const notes = body.to === 'Rejected' ? await closeRequestPayments(tx, r, body.to, at, { actor, user_id: ctx.user.id }) : [];
    let updated = await tx.repo(C.requests).update(
      r.id,
      {
        ...patch,
        status: body.to,
        status_history: [
          ...r.status_history,
          { status: body.to, at, remarks: remarks || null, actor, by_user_id: ctx.user.id, kind: 'step' },
          ...notes,
        ],
      },
      r.version,
    );
    // An appeal reopened it: the fee waits at the counter again.
    if (!isOpenRequest(r) && isOpenRequest(updated)) updated = await ensureCounterPayment(tx, req.server.deps.refs, updated, at);
    // A release names who handed it over and how the claimant was checked (never the claim code itself).
    const release =
      updated.status === 'Released' && updated.release
        ? {
            released_by: updated.release.released_by,
            released_to: updated.release.released_to,
            method: updated.release.method,
            id_checked: updated.release.method === 'id_checked',
          }
        : undefined;
    let extra: Record<string, unknown> = {};
    for (const h of afterHooks) extra = { ...extra, ...((await h(tx, r, updated, body, ctx, req)) ?? {}) };
    await appendAudit(tx, req, {
      action: 'request.transition',
      entity: 'request',
      entity_id: r.id,
      before: { status: r.status },
      after: {
        status: body.to,
        // The history says who collected it ("Released to …"); the audit log keeps that it was handed over, not to whom.
        remarks: (release ? remarks.replace(`Released to ${release.released_to}`, 'Released') : remarks) || null,
        ...(amountApproved !== null ? { amount_approved_centavos: amountApproved } : {}),
        ...(release ? { release } : {}),
        ...extra,
      },
    });
    await events.emit(
      tx,
      { type: STATUS_EVENT, entity: 'request', entity_id: r.id, payload: statusPayload(updated, remarks) },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
    return { row: updated, dto: await staffDetailDto(tx, ctx, updated, now) };
  }
}

export function statusPayload(r: RequestRow, remarks: string) {
  const flag = r.status === 'Under Review' ? openFlags(r).at(-1) : undefined;
  return {
    user_id: r.applicant_user_id,
    reference: r.reference_no,
    type_name: r.type_name,
    kind: r.kind,
    status: r.status,
    remarks,
    guidance: r.rejection_guidance,
    withdrawn: r.status === 'Rejected' && wasWithdrawn(r),
    appeal_state: r.appeal?.state ?? null,
    flag: flag ? `${flag.requirement_label}: ${flag.reason}` : null,
    claim_code: liveClaimCode(r),
  };
}

/** Writes into history without moving the status (portal RequestStore.note). */
function noted(r: RequestRow, actor: string, userId: string, remarks: string, at: string) {
  return [...r.status_history, { status: r.status, at, remarks, actor, by_user_id: userId, kind: 'note' as const }];
}

export async function tickRequirement(req: FastifyRequest, id: string, body: { requirement: string; received: boolean }) {
  const ctx = await requireStaff(req);
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const r = await requestForStaff(tx, ctx.person, id);
    assertWork(ctx.person, r, 'Process');
    if (!TICKABLE.has(r.status))
      throw new AppError(
        409,
        'NOT_TICKABLE',
        `Requirements are ticked while the ${recordNoun(r.kind)} is being checked, not when it is ${r.status}`,
      );
    const def = await definitionAt(tx, r.service_key, r.service_version);
    if (!def.requirements.includes(body.requirement))
      throw new AppError(400, 'UNKNOWN_REQUIREMENT', `"${body.requirement}" is not a requirement of ${def.name}`, { field: 'requirement' });
    if (openFlags(r).some((f) => f.requirement_label === body.requirement))
      throw new AppError(409, 'ALREADY_FLAGGED', 'A flagged requirement waits for the resident');
    const set = new Set(r.received_requirements);
    if (body.received) set.add(body.requirement);
    else set.delete(body.requirement);
    const updated = await tx
      .repo(C.requests)
      .update(r.id, { received_requirements: def.requirements.filter((q) => set.has(q)) }, r.version);
    await appendAudit(tx, req, {
      action: 'request.requirement',
      entity: 'request',
      entity_id: r.id,
      before: { received: r.received_requirements },
      after: { received: updated.received_requirements },
    });
    return staffDetailDto(tx, ctx, updated, clock.now());
  });
}

/** Sets the fee for a service whose fee the office assesses per request: ₱1 to ₱1,000,000, centavos allowed, not once paid. */
export async function assessFee(req: FastifyRequest, id: string, amount: number) {
  const ctx = await requireStaff(req);
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const r = await readWithReceipt(tx, await requestForStaff(tx, ctx.person, id));
    assertWork(ctx.person, r, 'Process');
    if (!r.requires_payment || !(isAssessedFee(r.fee) || r.fee_assessed))
      throw new AppError(409, 'FEE_FIXED', `This ${recordNoun(r.kind)} has a fixed fee; only a fee the office assesses can be set`);
    if (r.receipt) throw new AppError(409, 'ALREADY_PAID', 'The fee cannot change once it is paid');
    if (!isOpenRequest(r)) throw new AppError(409, 'REQUEST_CLOSED', `The ${recordNoun(r.kind)} is ${r.status}`, { status: r.status });
    const fee = formatPesoAmount(amount);
    const at = clock.now().toISOString();
    const changed = await tx.repo(C.requests).update(
      r.id,
      {
        fee,
        fee_assessed: true,
        status_history: noted(r, actorName(ctx), ctx.user.id, `${r.fee_assessed ? 'Fee corrected to ' : 'Fee assessed at '}${fee}.`, at),
      },
      r.version,
    );
    const updated = await ensureCounterPayment(tx, req.server.deps.refs, changed, at);
    await appendAudit(tx, req, { action: 'request.fee', entity: 'request', entity_id: r.id, before: { fee: r.fee }, after: { fee } });
    // E2E2-07: tell the resident there is a fee to pay. The notice is a case notice, on by owner ruling of 18 Nov 2026
    // (case-notice-rulings.ts `fee_and_relief_notices`). Walk-in requests have no resident account to notify.
    if (r.applicant_user_id) {
      await req.server.deps.events.emit(
        tx,
        {
          type: CASE_EVENTS.fee,
          entity: 'request',
          entity_id: r.id,
          payload: {
            user_id: r.applicant_user_id,
            reference: r.reference_no,
            type_name: r.type_name,
            kind: r.kind,
            fee,
            corrected: r.fee_assessed,
          },
        },
        { actor_user_id: ctx.user.id, request_id: req.id },
      );
    }
    return staffDetailDto(tx, ctx, updated, clock.now());
  });
}

/**
 * Records a payment taken at the counter (mock: no money moves). Issues the receipt with a PAY reference.
 * v1.1.6: a cashier function (Treasurer roles and the Super Admin, `payments/cashier.ts`), so the request does not have
 * to be in the cashier's own Dokyu items: the Treasurer takes every fee in their scope.
 */
export async function recordPayment(req: FastifyRequest, id: string, method: string, orNumber: string | null = null) {
  const ctx = await requireStaff(req);
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const r = await readWithReceipt(tx, await findRequest(tx, id));
    assertCashierFor(ctx.person, r);
    if (!r.requires_payment) throw new AppError(409, 'NO_FEE', `This ${recordNoun(r.kind)} has no fee`);
    if (r.receipt) throw new AppError(409, 'ALREADY_PAID', `This ${recordNoun(r.kind)} is already paid`);
    if (!isOpenRequest(r)) throw new AppError(409, 'REQUEST_CLOSED', `The ${recordNoun(r.kind)} is ${r.status}`);
    if (needsFee(r)) throw new AppError(409, 'FEE_NOT_SET', 'Set the fee first');
    const def = await definitionAt(tx, r.service_key, r.service_version);
    if (!def.payment.methods.includes(method as 'Onsite'))
      throw new AppError(400, 'PAYMENT_METHOD_INVALID', `Choose one of: ${def.payment.methods.join(', ')}`, {
        methods: def.payment.methods,
      });
    // Sprint 17: goes through the payments ledger (settles the pending counter payment or records a paid one).
    const payment = await recordCounterPayment(tx, req.server.deps, ctx, r, method, orNumber);
    await appendAudit(tx, req, {
      action: 'request.payment',
      entity: 'request',
      entity_id: r.id,
      before: { receipt: null },
      after: { reference: payment.ref, method, payment_id: payment.id, or_number: orNumber },
    });
    return staffDetailDto(tx, ctx, await tx.repo(C.requests).require(r.id), clock.now());
  });
}

/** Takes the request into my work queue. Someone else's claim needs the Super Admin (`force`). */
export async function claimRequest(req: FastifyRequest, id: string, claim: boolean, force = false) {
  const ctx = await requireStaff(req);
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const r = await requestForStaff(tx, ctx.person, id);
    assertWork(ctx.person, r, 'Process');
    if (!isOpenRequest(r)) throw new AppError(409, 'REQUEST_CLOSED', `The ${recordNoun(r.kind)} is ${r.status}`);
    const other = r.claimed_by_user_id && r.claimed_by_user_id !== ctx.user.id;
    if (other && !(force && ctx.actor.superAdmin))
      throw new AppError(409, 'ALREADY_CLAIMED', `${r.claimed_by_name ?? 'Someone'} is working on this ${recordNoun(r.kind)}`, {
        claimed_by: r.claimed_by_name,
      });
    const patch = claim
      ? { claimed_by_user_id: ctx.user.id, claimed_by_name: actorName(ctx) }
      : { claimed_by_user_id: null, claimed_by_name: null };
    const updated = await tx.repo(C.requests).update(r.id, patch, r.version);
    await appendAudit(tx, req, {
      action: claim ? 'request.claim' : 'request.unclaim',
      entity: 'request',
      entity_id: r.id,
      before: { claimed_by: r.claimed_by_name },
      after: { claimed_by: updated.claimed_by_name },
    });
    return staffDetailDto(tx, ctx, updated, clock.now());
  });
}

/** Whether somebody can still work on a request in their name: what `claimRequest` asks of whoever takes one. */
const canHold = (p: Person, r: RequestRow) =>
  (canOpenSub(p, r.kind, subSlug(PICKUP_SUBS[r.kind])) || canOpenSub(p, r.kind, subSlug(KIND_SUBS[r.kind].queue))) &&
  can(p, r.kind, r.item, 'Process') &&
  inScope(p, r.kind, r.barangay) &&
  !wrongLevel(p, r);

/**
 * The open requests in somebody's name that they can't work on any more (`person` null: none at all) go back to their
 * colleagues. Kept, each stood in nobody's work list and only the Super Admin could take it over. Returns them as they were.
 */
async function releaseClaims(tx: RepositoryFactory, userId: string, person: Person | null): Promise<RequestRow[]> {
  const repo = tx.repo(C.requests);
  const held = await repo.find({ where: { claimed_by_user_id: userId }, in: { status: OPEN_REQUEST_STATUSES } });
  const back = held.filter((r) => !person || !canHold(person, r));
  for (const r of back) await repo.update(r.id, { claimed_by_user_id: null, claimed_by_name: null }, r.version);
  return back;
}
/** The audit log says for each request who had it, and why it went back: the account is off, or their access changed. */
const releasedAudit = (r: RequestRow, person: Person | null) =>
  [{ claimed_by: r.claimed_by_name }, { claimed_by: null, because: person ? 'access_changed' : 'account_off' }] as const;

addHandBack(async (tx, req, userId, person) => {
  const back = await releaseClaims(tx, userId, person);
  if (!back.length) return;
  for (const r of back) {
    const [before, after] = releasedAudit(r, person);
    await appendAudit(tx, req, { action: 'request.unclaim', entity: 'request', entity_id: r.id, before, after });
  }
  allowAuditRows(req, back.length);
});

/**
 * At start: a request still in the name of somebody who can't work on it any more goes back to the list as well (they left
 * or lost the access before 26 Dec 2026, or an owner ruling took it just now). Idempotent. Returns how many.
 */
export async function releaseStrandedClaims(store: DataStore): Promise<number> {
  return store.run(async (tx) => {
    const open = await tx.repo(C.requests).project({ in: { status: OPEN_REQUEST_STATUSES } }, ['claimed_by_user_id']);
    let released = 0;
    for (const userId of new Set(open.map((r) => r.claimed_by_user_id))) {
      if (!userId) continue;
      const profile = await tx.repo(C.staffProfiles).findOne({ user_id: userId });
      const working = !!profile && !(await tx.repo(C.users).get(userId))?.disabled_at;
      const person = working ? await loadPerson(tx, profile) : null;
      const back = await releaseClaims(tx, userId, person);
      for (const r of back) await systemAudit(tx, 'request.unclaim', 'request', r.id, ...releasedAudit(r, person));
      released += back.length;
    }
    return released;
  });
}

interface WalkInInput {
  resident_id: string;
  service_key: string;
  purpose?: string | undefined;
  form_fields?: Record<string, unknown> | undefined;
  attachments?: AttachmentInput[] | undefined;
  received?: string[] | undefined;
  pay_now?: 'GCash' | 'Maya' | 'Onsite' | undefined;
  or_number?: string | undefined;
  remarks?: string | undefined;
}

/** A walk-in filed by staff at the counter (portal walk-in.ts): verified residents in my barangays, Process on the item. */
export async function fileWalkIn(req: FastifyRequest, body: WalkInInput) {
  const ctx = await requireStaff(req);
  const { store, clock, refs, events } = req.server.deps;
  return store.run(async (tx) => {
    const { svc, def } = await liveServiceFor(tx, body.service_key);
    assertSub(ctx.person, def.kind, KIND_SUBS[def.kind].queue);
    const probe = { handled_by: def.handledBy } as RequestRow;
    if (wrongLevel(ctx.person, probe))
      throw new AppError(403, 'WRONG_LEVEL', `${def.name} is handled by the municipal office`, { handled_by: def.handledBy });
    if (!can(ctx.person, def.kind, svc.item, 'Process')) throw denyMissingAction(def.kind, svc.item, 'Process');
    const account = await findResident(tx, body.resident_id);
    assertInScope(ctx.person, def.kind, account.barangay);
    if (!hasCapability(account.status, def.kind))
      throw new AppError(409, 'RESIDENT_NOT_VERIFIED', 'Only verified residents can be filed for at the counter', {
        status: account.status,
      });
    const now = clock.now();
    const { contact, fields } = splitContact(def, body.form_fields ?? {});
    const answers = await checkFiling(tx, def, account, fields, now);
    // The record details are typed, not brought: without them nobody can find the record (D06, 25 Dec 2026).
    const typed = def.requirements.find((q) => answerOf(q) === 'text');
    if (typed && !body.purpose?.trim())
      throw new AppError(400, 'RECORD_DETAILS_REQUIRED', 'Write whose record it is, with the date and place.', {
        field: 'purpose',
        requirement: typed,
      });
    const requiresPayment = def.kind === 'dokyu' && def.payment.required;
    if (requiresPayment && body.pay_now && isAssessedFee(def.fee))
      throw new AppError(
        409,
        'FEE_NOT_SET',
        'The fee for this document is not set yet. File the request without the payment, then set the fee.',
        { field: 'pay_now' },
      );
    const pay = requiresPayment && body.pay_now ? body.pay_now : null;
    if (pay && !def.payment.methods.includes(pay))
      throw new AppError(400, 'PAYMENT_METHOD_INVALID', `Choose one of: ${def.payment.methods.join(', ')}`, {
        methods: def.payment.methods,
      });
    // v1.1.6: taking the money now is the cashier's; anyone else files without `pay_now` and the Treasurer records it.
    if (pay) assertCashierFor(ctx.person, { handled_by: def.handledBy, barangay: account.barangay });
    // Not paid now: the fee waits at the counter, where the Treasurer records it.
    const later = requiresPayment && def.payment.methods.includes('Onsite') ? 'Onsite' : null;
    const row = await createRequest(tx, refs, {
      svc,
      def,
      account,
      answers,
      contact,
      client_uuid: null,
      purpose: (body.purpose ?? '').trim(),
      citizen_remarks: null,
      attachments: body.attachments ?? [],
      attachOwner: ctx.user.id,
      method: pay ?? later,
      orNumber: pay ? (body.or_number ?? null) : null,
      payNow: !requiresPayment || pay !== null,
      payProvider: 'counter',
      source: 'Barangay Encoder',
      encodedBy: ctx.user.id,
      received: body.received ?? [],
      history: {
        actor: actorName(ctx),
        remarks: body.remarks?.trim() || 'Filed at the counter for a walk-in resident.',
        by_user_id: ctx.user.id,
      },
      at: now.toISOString(),
    });
    // Files the encoder uploaded now belong to the resident's record (read access follows the resident's barangay).
    for (const a of row.attachments) {
      await tx
        .repo(C.files)
        .update(a.file_id, { subject_user_id: account.user_id, barangay: account.barangay, barangay_id: account.barangay_id });
    }
    await appendAudit(tx, req, {
      action: 'request.walk_in',
      entity: 'request',
      entity_id: row.id,
      before: null,
      after: { reference: row.reference_no, service_key: def.key, resident: account.resident_no },
    });
    await events.emit(
      tx,
      {
        type: 'request.submitted',
        entity: 'request',
        entity_id: row.id,
        payload: { user_id: account.user_id, reference: row.reference_no, type_name: def.name, kind: def.kind, source: 'Barangay Encoder' },
      },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
    await announcePaidAtFiling(tx, events, row, { actor_user_id: ctx.user.id, request_id: req.id });
    return staffDetailDto(tx, ctx, row, now);
  });
}
