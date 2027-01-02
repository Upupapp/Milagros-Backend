import { pageAfterId } from '../../lib/pagination.ts';
import type { FastifyRequest } from 'fastify';
import { issueOnVerification, suspendOnRevocation } from '../residentid/service.ts';
import {
  C,
  VERIFY_CHECK_KEYS,
  type ResidentAccountRow,
  type VerificationStatus,
  type VerificationSubmissionRow,
  type VerifyChecks,
} from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange } from '../audit/no-change.ts';
import { inScope, type Person } from '../access/engine.ts';
import { assertCan, assertInScope, assertSub, requireStaff } from '../access/service.ts';
import { accessLevelOf, capabilitiesFor } from '../identity/access-level.ts';
import { fullName } from '../../lib/format-name.ts';
import { hasWords } from '../../lib/fold-text.ts';
import { assertCanRead, attachFile, signedFileUrl } from '../files/service.ts';
import { STATUS } from '../reference/data.ts';
import { ensureIndividual } from '../residents/profile.ts';
import { findResident, residentRecord } from '../residents/service.ts';
import { ageOn, isInSector, sectorsOf, type Sector } from '../registry/people.ts';
import { manilaDate } from '../../lib/time.ts';

/** The ID types the mobile register screen offers (register_screen.dart `_idTypes`). */
export const ID_TYPES = ['PhilSys', "Driver's license", 'UMID'] as const;

/** Standard rejection reasons (portal core/resident-store.ts VERIFY_REJECTIONS). The first is the app's own. */
export const VERIFY_REJECTIONS: { reason: string; fixes: string }[] = [
  {
    reason: 'Valid ID photo is unclear or cropped.',
    fixes: "Retake a sharp front photo of your PhilSys ID, driver's license or UMID. Keep all four corners in the frame, with no glare.",
  },
  {
    reason: 'The details typed do not match the ID.',
    fixes: 'Check your name and date of birth against your ID, correct them, and submit again.',
  },
  {
    reason: 'The address could not be confirmed.',
    fixes: 'Add your complete Sitio / Purok, or bring a proof of residency to your barangay hall.',
  },
  { reason: 'Not a resident of the barangay.', fixes: 'Choose the barangay where you live now and submit again.' },
  {
    reason: 'Duplicate of a verified account.',
    fixes: 'Sign in with your original account. Milagros allows one verified account per resident.',
  },
];

/** The six review checks (portal verify-review.ts), in review order. */
const VERIFY_CHECKS: { key: (typeof VERIFY_CHECK_KEYS)[number]; step: string; label: string }[] = [
  { key: 'details', step: 'Personal details', label: "The details are complete and read like a real person's" },
  { key: 'id_photo', step: 'Valid ID', label: 'The photo is sharp, with all four corners in view' },
  { key: 'id_matches', step: 'Valid ID', label: 'The name and date of birth on the ID match what was typed' },
  { key: 'face', step: 'Face check', label: 'The face matches the photo on the ID' },
  { key: 'residency', step: 'Residency', label: 'Lives in the barangay at this address' },
  { key: 'no_duplicate', step: 'Residency', label: 'No other account belongs to this person' },
];

const QUEUE_ITEM = 'Verification queue';
const OPEN: VerificationStatus[] = ['Pending Review', 'Resubmitted'];
export const isOpen = (s: VerificationSubmissionRow) => OPEN.includes(s.status);
const REVOKE_FIXES = 'Submit your verification again in the app, or visit your barangay hall.';

async function submissionsOf(tx: RepositoryFactory, accountId: string) {
  const rows = await tx.repo(C.verificationSubmissions).all({ account_id: accountId });
  return rows.sort((a, b) => a.attempt - b.attempt);
}
/** One higher than the highest so far, not how many there are: the daily clean-up may have taken the first ones. */
const nextAttempt = (subs: readonly VerificationSubmissionRow[]) => (subs.at(-1)?.attempt ?? 0) + 1;

/**
 * E2E 11 Dec 2026: revoking no longer writes over the approval, so a resident's history keeps "approved" beside
 * "revoked". decided_* stay the review decision on the submission (for a Revoked one, its approval) and revoked_* are
 * the revocation. A submission revoked before then kept only the revocation, in decided_*: it reads as revoked then,
 * with no approval on record.
 */
function decisionOf(s: VerificationSubmissionRow) {
  if (s.status === 'Revoked' && !s.revoked_at)
    return { decided_at: null, decided_by: null, revoked_at: s.decided_at, revoked_by: s.decided_by_name };
  return {
    decided_at: s.decided_at,
    decided_by: s.decided_by_name,
    revoked_at: s.revoked_at ?? null,
    revoked_by: s.revoked_by_name ?? null,
  };
}

/** When the submission's rejection was recorded: the revocation for a Revoked one, else the decision. */
const rejectedAt = (s: VerificationSubmissionRow) => decisionOf(s).revoked_at ?? s.decided_at ?? s.updated_at;

function submissionDto(s: VerificationSubmissionRow) {
  return {
    id: s.id,
    attempt: s.attempt,
    status: s.status,
    id_type: s.id_type,
    id_scan_file_id: s.id_scan_file_id,
    selfie_file_id: s.selfie_file_id,
    submitted_at: s.submitted_at,
    ...decisionOf(s),
    checks: s.checks,
    rejection: s.rejection ? { ...s.rejection, when: rejectedAt(s) } : null,
    source: s.source,
    info_request: s.info_request ?? null,
    response: s.response ?? null,
  };
}

/** v1.1.1: the latest submission is a closed request for more information the resident has not answered yet. */
const openInfoRequest = (latest: VerificationSubmissionRow | null, account: ResidentAccountRow) =>
  latest && latest.status === 'Rejected' && latest.info_request && !account.blocked ? latest : null;

function citizenView(account: ResidentAccountRow, subs: VerificationSubmissionRow[], now: Date) {
  const latest = subs.at(-1) ?? null;
  const level = accessLevelOf(account.status);
  const open = latest !== null && isOpen(latest);
  const closedRejection = latest && (latest.status === 'Rejected' || latest.status === 'Revoked') ? latest : null;
  return {
    status: account.status,
    access_level: level,
    capabilities: capabilitiesFor(level),
    blocked: account.blocked,
    can_submit: !account.blocked && level !== 'Verified' && !open,
    /** What a submission now becomes: the first one is Pending Review, any later one Resubmitted. */
    next_status: (subs.length === 0 ? 'Pending Review' : 'Resubmitted') as VerificationStatus & ('Pending Review' | 'Resubmitted'),
    waiting_days: open ? Math.max(0, Math.floor((now.getTime() - Date.parse(latest.submitted_at)) / 86_400_000)) : null,
    rejection: closedRejection?.rejection ? { ...closedRejection.rejection, when: rejectedAt(closedRejection) } : null,
    current: latest ? submissionDto(latest) : null,
    info_request: openInfoRequest(latest, account)?.info_request ?? null,
    can_respond: openInfoRequest(latest, account) !== null && level !== 'Verified',
    attempts: subs.length,
    id_types: [...ID_TYPES],
  };
}

export async function citizenVerification(req: FastifyRequest) {
  const { account } = await requireCitizen(req);
  const { store, clock } = req.server.deps;
  const fresh = (await store.repo(C.residentAccounts).get(account.id)) ?? account;
  return citizenView(fresh, await submissionsOf(store, account.id), clock.now());
}

export async function submitVerification(req: FastifyRequest, body: { id_type: string; id_scan_file_id: string; selfie_file_id: string }) {
  const { account: signedIn, user } = await requireCitizen(req);
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const account = await tx.repo(C.residentAccounts).require(signedIn.id);
    if (account.blocked)
      throw new AppError(
        409,
        'VERIFICATION_BLOCKED',
        'This account was confirmed as a second account of a verified resident and cannot be verified',
      );
    if (accessLevelOf(account.status) === 'Verified') throw new AppError(409, 'ALREADY_VERIFIED', 'Your account is already verified');
    const subs = await submissionsOf(tx, account.id);
    const latest = subs.at(-1);
    if (latest && isOpen(latest)) throw new AppError(409, 'VERIFICATION_OPEN', 'Your verification is already waiting for review');
    const now = clock.now().toISOString();
    const status: VerificationStatus = subs.length === 0 ? 'Pending Review' : 'Resubmitted';
    const row = await tx.repo(C.verificationSubmissions).insert({
      account_id: account.id,
      user_id: user.id,
      barangay: account.barangay,
      barangay_id: account.barangay_id,
      attempt: nextAttempt(subs),
      id_type: body.id_type,
      id_scan_file_id: body.id_scan_file_id,
      selfie_file_id: body.selfie_file_id,
      terms_accepted_at: now,
      status,
      submitted_at: now,
      checks: null,
      decided_at: null,
      decided_by_user_id: null,
      decided_by_name: null,
      rejection: null,
      source: 'app',
    });
    const to = { entity: 'verification_submission', entity_id: row.id };
    await attachFile(tx, body.id_scan_file_id, to, { purposes: ['id_scan'], ownerUserId: user.id, field: 'id_scan_file_id' });
    await attachFile(tx, body.selfie_file_id, to, { purposes: ['selfie'], ownerUserId: user.id, field: 'selfie_file_id' });
    const updated = await tx.repo(C.residentAccounts).update(account.id, { status, terms_accepted_at: account.terms_accepted_at ?? now });
    await events.emit(
      tx,
      {
        type: 'verification.submitted',
        entity: 'verification_submission',
        entity_id: row.id,
        payload: { user_id: user.id, status, attempt: row.attempt, barangay: account.barangay },
      },
      { actor_user_id: user.id, request_id: req.id },
    );
    return citizenView(updated, [...subs, row], clock.now());
  });
}

/**
 * v1.1.1: the resident answers a request for more information. A new attempt opens as `Resubmitted` with the
 * message; the ID photo and selfie are the new uploads when given, else the ones from the asked submission.
 */
export async function respondToInfoRequest(
  req: FastifyRequest,
  body: { message?: string | undefined; id_scan_file_id?: string | undefined; selfie_file_id?: string | undefined },
) {
  const { account: signedIn, user } = await requireCitizen(req);
  const { store, clock, events } = req.server.deps;
  // v1.1.5: a message is needed only when no new photo is attached.
  const message = body.message?.trim() ?? '';
  if (!message && !body.id_scan_file_id && !body.selfie_file_id)
    throw new AppError(400, 'MESSAGE_REQUIRED', 'Write a message, or attach a new ID photo or selfie', { field: 'message' });
  return store.run(async (tx) => {
    const account = await tx.repo(C.residentAccounts).require(signedIn.id);
    if (account.blocked)
      throw new AppError(
        409,
        'VERIFICATION_BLOCKED',
        'This account was confirmed as a second account of a verified resident and cannot be verified',
      );
    if (accessLevelOf(account.status) === 'Verified') throw new AppError(409, 'ALREADY_VERIFIED', 'Your account is already verified');
    const subs = await submissionsOf(tx, account.id);
    const asked = openInfoRequest(subs.at(-1) ?? null, account);
    if (!asked)
      throw new AppError(409, 'NO_INFO_REQUEST', 'Your barangay has not asked you for more information; submit your verification instead');
    const now = clock.now().toISOString();
    const row = await tx.repo(C.verificationSubmissions).insert({
      account_id: account.id,
      user_id: user.id,
      barangay: account.barangay,
      barangay_id: account.barangay_id,
      attempt: nextAttempt(subs),
      id_type: asked.id_type,
      id_scan_file_id: body.id_scan_file_id ?? asked.id_scan_file_id,
      selfie_file_id: body.selfie_file_id ?? asked.selfie_file_id,
      terms_accepted_at: asked.terms_accepted_at,
      status: 'Resubmitted',
      submitted_at: now,
      checks: null,
      decided_at: null,
      decided_by_user_id: null,
      decided_by_name: null,
      rejection: null,
      source: 'app',
      response: { message, at: now, to_submission_id: asked.id },
    });
    const to = { entity: 'verification_submission', entity_id: row.id };
    if (body.id_scan_file_id)
      await attachFile(tx, body.id_scan_file_id, to, { purposes: ['id_scan'], ownerUserId: user.id, field: 'id_scan_file_id' });
    if (body.selfie_file_id)
      await attachFile(tx, body.selfie_file_id, to, { purposes: ['selfie'], ownerUserId: user.id, field: 'selfie_file_id' });
    const updated = await tx.repo(C.residentAccounts).update(account.id, { status: 'Resubmitted' });
    await events.emit(
      tx,
      {
        type: 'verification.submitted',
        entity: 'verification_submission',
        entity_id: row.id,
        payload: { user_id: user.id, status: 'Resubmitted', attempt: row.attempt, barangay: account.barangay, responded: true },
      },
      { actor_user_id: user.id, request_id: req.id },
    );
    return citizenView(updated, [...subs, row], clock.now());
  });
}

/** v1.1.1: the resident's own ID photos and selfies across their submissions, each with a short-lived signed URL. */
export async function citizenVerificationFiles(req: FastifyRequest) {
  const { account } = await requireCitizen(req);
  const { store } = req.server.deps;
  const items = [];
  for (const s of await submissionsOf(store, account.id)) {
    for (const [kind, id] of [
      ['id_scan', s.id_scan_file_id],
      ['selfie', s.selfie_file_id],
    ] as const) {
      if (!id) continue;
      const file = await store.repo(C.files).get(id);
      if (!file || file.deleted_at) continue;
      await assertCanRead(req, file);
      items.push({
        submission_id: s.id,
        attempt: s.attempt,
        status: s.status,
        kind,
        file_id: file.id,
        mime: file.mime,
        size: file.size,
        ...signedFileUrl(req, file.id),
      });
    }
  }
  return { items };
}

// ---- staff

async function queueRow(tx: RepositoryFactory, s: VerificationSubmissionRow, now: Date) {
  const a = await tx.repo(C.residentAccounts).require(s.account_id);
  // Sectors filter (owner, 7 Dec 2026): the resident's sectors by the registry's rule, for staff to check against the papers.
  const ind = await tx.repo(C.individuals).findOne({ account_id: a.id });
  // E2E 10 Dec 2026: the portal listed an old Rejected attempt as "waiting for the resident" after a later attempt was
  // approved. The resident's latest attempt, by the same rule as residentFlags, lets a row say whether it is current.
  let latest: VerificationSubmissionRow | undefined;
  for (const x of await tx.repo(C.verificationSubmissions).find({ where: { account_id: a.id } }))
    if (!latest || x.attempt > latest.attempt || (x.attempt === latest.attempt && x.created_at > latest.created_at)) latest = x;
  return {
    ...submissionDto(s),
    latest_attempt: latest?.id === s.id,
    latest_verification_status: latest?.status ?? null,
    resident_id: a.id,
    resident_no: a.resident_no,
    name: fullName(a),
    barangay: s.barangay,
    barangay_id: s.barangay_id,
    account_status: a.status,
    blocked: a.blocked,
    waiting_days: isOpen(s) ? Math.max(0, Math.floor((now.getTime() - Date.parse(s.submitted_at)) / 86_400_000)) : null,
    can_review: isOpen(s) && !a.blocked,
    sectors: sectorsOf(ind ?? {}, ageOn(ind?.birthdate ?? a.birthdate, manilaDate(now))),
  };
}

export async function verificationQueue(
  req: FastifyRequest,
  q: { status?: string; barangay?: string; q?: string; cursor?: string; limit: number; sector?: Sector },
  brgy: string | undefined,
) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'residents', QUEUE_ITEM);
  const { store, clock } = req.server.deps;
  let rows = await store.repo(C.verificationSubmissions).all(brgy ? { barangay: brgy } : {});
  // Scope: the person's barangays and the "Verification queue" item.
  rows = rows.filter((r) => scopeOk(ctx.person, r.barangay));
  const status = q.status ?? 'open';
  if (status === 'open') rows = rows.filter(isOpen);
  else if (status !== 'all') rows = rows.filter((r) => r.status === status);
  // Sectors filter (owner, 7 Dec 2026): only residents in the sector, by the registry's rule (as the Residents overview).
  if (q.sector && rows.length) {
    const ids = [...new Set(rows.map((r) => r.account_id))];
    const records = new Map((await store.repo(C.individuals).find({ in: { account_id: ids } })).map((r) => [r.account_id, r]));
    const today = manilaDate(clock.now());
    const sector = q.sector;
    const keep = new Set(
      (await store.repo(C.residentAccounts).find({ in: { id: ids } }))
        .filter((a) => isInSector(records.get(a.id) ?? {}, records.get(a.id)?.birthdate ?? a.birthdate, sector, today))
        .map((a) => a.id),
    );
    rows = rows.filter((r) => keep.has(r.account_id));
  }
  const items = [];
  for (const r of rows) items.push(await queueRow(store, r, clock.now()));
  let list = items;
  // A closed or blocked account can't be reviewed any more, so it is not waiting (desk-X05, 25 Dec 2026).
  if (status === 'open') list = list.filter((r) => !r.blocked);
  if (q.q) {
    const typed = q.q;
    // By any of their names, in any order (2 Jan 2027: "Keith Rosero" did not find a person who has a middle name).
    list = list.filter((r) => hasWords(r.name, typed) || hasWords(r.resident_no, typed));
  }
  // Oldest first (first come, first served), as the portal queue.
  list.sort((x, y) => x.submitted_at.localeCompare(y.submitted_at) || x.id.localeCompare(y.id));
  return { ...pageAfterId(list, q.cursor, q.limit), total: list.length };
}

function scopeOk(p: Person, barangay: string) {
  return inScope(p, 'residents', barangay);
}

async function loadForStaff(tx: RepositoryFactory, p: Person, id: string) {
  const s = await tx.repo(C.verificationSubmissions).get(id);
  if (!s) throw new AppError(404, 'NOT_FOUND', `No verification "${id}"`);
  assertInScope(p, 'residents', s.barangay);
  return s;
}

export async function verificationDetail(req: FastifyRequest, id: string) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'residents', QUEUE_ITEM);
  const { store, clock } = req.server.deps;
  const s = await loadForStaff(store, ctx.person, id);
  const account = await store.repo(C.residentAccounts).require(s.account_id);
  const ind = await store.run((tx) => ensureIndividual(tx, account));
  return {
    submission: await queueRow(store, s, clock.now()),
    resident: residentRecord(account, ind, clock.now()),
    history: (await submissionsOf(store, account.id)).map(submissionDto),
    checks: VERIFY_CHECKS,
    rejections: VERIFY_REJECTIONS,
  };
}

type Decision =
  | { decision: 'approve'; checks: VerifyChecks }
  | { decision: 'reject'; reason: string; fixes: string; checks?: Partial<VerifyChecks> | undefined }
  | { decision: 'request_info'; reason: string; message: string; checks?: Partial<VerifyChecks> | undefined };

const DECISION_EVENT = {
  approve: 'verification.approved',
  reject: 'verification.rejected',
  request_info: 'verification.info_requested',
} as const;

/** Whether a closed submission already holds exactly this decision, made by this user (see decideVerification). */
function sameDecision(s: VerificationSubmissionRow, body: Decision, userId: string): boolean {
  if (s.decided_by_user_id !== userId) return false;
  if (body.decision === 'approve') return s.status === 'Approved';
  if (s.status !== 'Rejected') return false;
  if (body.decision === 'reject')
    return !s.info_request && s.rejection?.reason === body.reason.trim() && s.rejection.fixes === body.fixes.trim();
  return s.info_request?.reason === body.reason.trim() && s.info_request.message === body.message.trim();
}

export async function decideVerification(req: FastifyRequest, id: string, body: Decision) {
  const ctx = await requireStaff(req);
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const s = await loadForStaff(tx, ctx.person, id);
    assertCan(ctx.person, 'residents', QUEUE_ITEM, 'Verify');
    const account = await tx.repo(C.residentAccounts).require(s.account_id);
    if (account.blocked)
      throw new AppError(
        409,
        'VERIFICATION_BLOCKED',
        'This account was confirmed as a second account of a verified resident and cannot be verified',
      );
    if (!isOpen(s)) {
      // E2E 10 Dec 2026: the same decision sent again by the same person (a double click, a retry after a lost reply)
      // answers with the decision already recorded, and records nothing more. Anything else stays 409 NOT_OPEN.
      if (sameDecision(s, body, ctx.user.id)) {
        markNoChange(req);
        const ind = await ensureIndividual(tx, account);
        return { submission: await queueRow(tx, s, clock.now()), resident: residentRecord(account, ind, clock.now()) };
      }
      throw new AppError(409, 'NOT_OPEN', `This verification is already ${s.status}`, { status: s.status });
    }
    const now = clock.now().toISOString();
    const by = { decided_at: now, decided_by_user_id: ctx.user.id, decided_by_name: ctx.actor.name };
    const before = { submission: submissionDto(s), account_status: account.status };
    let updated: VerificationSubmissionRow;
    let accountStatus: string;
    if (body.decision === 'approve') {
      const missing = VERIFY_CHECK_KEYS.filter((k) => body.checks[k] !== true);
      if (missing.length) throw new AppError(422, 'CHECKS_INCOMPLETE', 'Approve opens only when all six checks are ticked', { missing });
      updated = await tx
        .repo(C.verificationSubmissions)
        .update(s.id, { status: 'Approved', checks: { ...body.checks }, rejection: null, ...by });
      accountStatus = STATUS.approved!;
    } else if (body.decision === 'reject') {
      const checks = Object.fromEntries(VERIFY_CHECK_KEYS.map((k) => [k, body.checks?.[k] === true])) as VerifyChecks;
      updated = await tx
        .repo(C.verificationSubmissions)
        .update(s.id, { status: 'Rejected', checks, rejection: { reason: body.reason.trim(), fixes: body.fixes.trim() }, ...by });
      accountStatus = STATUS.rejected!;
    } else {
      // v1.1.1 "Request more info": closes this submission with the existing Rejected label (no new status label),
      // marked as an info request; the resident answers (POST /citizen/verification/respond) or resubmits → Resubmitted.
      const checks = Object.fromEntries(VERIFY_CHECK_KEYS.map((k) => [k, body.checks?.[k] === true])) as VerifyChecks;
      const reason = body.reason.trim();
      const message = body.message.trim();
      updated = await tx.repo(C.verificationSubmissions).update(s.id, {
        status: 'Rejected',
        checks,
        rejection: { reason, fixes: message },
        info_request: { reason, message, requested_at: now, requested_by: ctx.actor.name },
        ...by,
      });
      accountStatus = STATUS.rejected!;
    }
    const fresh = await tx.repo(C.residentAccounts).update(account.id, { status: accountStatus });
    // Sprint 19: verification issues the Resident ID (number = resident no).
    if (body.decision === 'approve') await issueOnVerification(tx, fresh, now, req.server.config.RESIDENT_ID_YEARS);
    await events.emit(
      tx,
      {
        type: DECISION_EVENT[body.decision],
        entity: 'verification_submission',
        entity_id: s.id,
        payload: {
          user_id: s.user_id,
          resident_no: account.resident_no,
          ...(updated.rejection ?? {}),
          ...(updated.info_request ? { message: updated.info_request.message } : {}),
        },
      },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
    await appendAudit(tx, req, {
      action: `verification.${body.decision}`,
      entity: 'verification_submission',
      entity_id: s.id,
      before,
      after: { submission: submissionDto(updated), account_status: fresh.status },
    });
    const ind = await ensureIndividual(tx, fresh);
    return { submission: await queueRow(tx, updated, clock.now()), resident: residentRecord(fresh, ind, clock.now()) };
  });
}

/** Revoking a verification (docs/RESIDENTS_AND_ID.md): the resident becomes unverified with the reason on record and may submit again. */
export async function revokeVerification(req: FastifyRequest, residentId: string, reason: string) {
  const ctx = await requireStaff(req);
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const account = await findResident(tx, residentId);
    assertInScope(ctx.person, 'residents', account.barangay);
    assertCan(ctx.person, 'residents', QUEUE_ITEM, 'Verify');
    if (accessLevelOf(account.status) !== 'Verified')
      throw new AppError(409, 'NOT_VERIFIED', 'Only a verified resident can have the verification revoked');
    if (!account.user_id)
      throw new AppError(409, 'NO_RESIDENT_ACCOUNT', 'This registry record was imported and has no resident account yet.');
    const now = clock.now().toISOString();
    const rejection = { reason: `Verification revoked: ${reason.trim()}`, fixes: REVOKE_FIXES };
    const subs = await submissionsOf(tx, account.id);
    const approved = [...subs].reverse().find((s) => s.status === 'Approved');
    // E2E 11 Dec 2026: recorded beside the approval (decided_*), never over it.
    const by = { revoked_at: now, revoked_by_user_id: ctx.user.id, revoked_by_name: ctx.actor.name };
    const row = approved
      ? await tx.repo(C.verificationSubmissions).update(approved.id, { status: 'Revoked', rejection, ...by })
      : await tx.repo(C.verificationSubmissions).insert({
          account_id: account.id,
          user_id: account.user_id,
          barangay: account.barangay,
          barangay_id: account.barangay_id,
          attempt: nextAttempt(subs),
          id_type: 'Unknown',
          id_scan_file_id: null,
          selfie_file_id: null,
          terms_accepted_at: account.terms_accepted_at ?? now,
          status: 'Revoked',
          submitted_at: account.created_at,
          checks: null,
          rejection,
          source: 'seed',
          // No approval was recorded for this resident (verified by a seed or import).
          decided_at: null,
          decided_by_user_id: null,
          decided_by_name: null,
          ...by,
        });
    const fresh = await tx.repo(C.residentAccounts).update(account.id, { status: STATUS.rejected! });
    await suspendOnRevocation(tx, account.id, now);
    await events.emit(
      tx,
      {
        type: 'verification.revoked',
        entity: 'verification_submission',
        entity_id: row.id,
        payload: { user_id: account.user_id, ...rejection },
      },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
    await appendAudit(tx, req, {
      action: 'verification.revoke',
      entity: 'resident',
      entity_id: account.id,
      before: { account_status: account.status },
      after: { account_status: fresh.status, reason: rejection.reason },
    });
    const ind = await ensureIndividual(tx, fresh);
    return { submission: submissionDto(row), resident: residentRecord(fresh, ind, clock.now()) };
  });
}
