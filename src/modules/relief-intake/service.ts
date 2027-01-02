import { ownPhysical } from '../relief-physical/own.ts';
import { noticeAccessChanged } from '../staff-notices/service.ts';
import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C, type HouseholdRow, type IndividualRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { foldText, hasWords } from '../../lib/fold-text.ts';
import { anchorCursor, anchorId, listChanged, pageAfterId, scanPage } from '../../lib/pagination.ts';
import { cursorAfter, NotFoundError, type RepositoryFactory, type Row } from '../../ports/repository.ts';
import { requireUser } from '../../plugins/auth.ts';
import { isSessionRevoked } from '../identity/sessions.ts';
import { loadPerson, assertSub, assertCan, assertInScope, type StaffContext as AccessContext } from '../access/service.ts';
import { can, canOpenSub, inScope } from '../access/engine.ts';
import { assertEditable, findTarget } from '../access/admin.ts';
import { canonicalFamily, familyRecordFault, recordBarangays } from '../evacuees/identity.ts';
import { barangayFilter } from '../reference/barangay-ref.ts';
import { advancePublicTracking } from './tracking.ts';
import { liveDefinition } from '../catalog/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import * as S from './schemas.ts';
import { assertWithin } from '../../lib/row-limits.ts';
import { manilaDate } from '../../lib/time.ts';
import { allowanceFor, inEvacuationCentre } from '../relief-coverage/allowance.ts';
import { operationEnded } from '../relief-rules/holds.ts';
import { currentHousehold, homeOf } from '../residents/households.ts';
import { recipientAliases } from '../residents/identity-aliases.ts';
import { displayName, fullName } from '../../lib/format-name.ts';
import { APPROVED_STAGES, GIVEN_OUT_STAGES } from './stages.ts';

type Intake = S.IntakeData & Row;
type Binding = S.AssignmentData & Row;
const now = (req: FastifyRequest) => req.server.deps.clock.now().toISOString();
const limit = (n: number) => {
  assertWithin(n, 500, 'intake records', { message: 'Narrow the current scope; complete results unavailable' });
};
/** V6 hashes parsed dispatch JSON before any schema normalization. */
export function bodyHash(value: unknown): string {
  const canonical = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canonical)
      : v !== null && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([k, x]) => [k, canonical(x)]),
          )
        : v;
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');
}
declare module 'fastify' {
  interface FastifyRequest {
    intakeBodyHash?: string;
  }
}
/** Requests that are still open: the family can't send another one until it is collected, declined or cancelled. */
export const OPEN_STAGES: z.infer<typeof S.OwnIntake>['stage'][] = [
  'requested',
  'under_review',
  'waiting',
  'make_up_pending',
  'appeal_under_review',
  'approved',
  'reserved',
  'released',
  'delivery_recorded',
];
/** Relief plan 4.8 (D7): the last day to appeal a decline (Manila date, inclusive), 30 days after it, as other appeals. */
export function reliefAppealLastDay(declinedAt: string) {
  const day = new Date(Date.parse(declinedAt) + 8 * 3600_000);
  day.setUTCDate(day.getUTCDate() + 30);
  return day.toISOString().slice(0, 10);
}
/**
 * Relief plan 4.5 (D1, 18 Dec 2026): a waiting request goes back to review by itself on its next pack date. It is read
 * that way (no write on a read): from that Manila day it shows, lists and is decided as Under review. The row comes from
 * `withWaitingDay`, so that the day is the one that holds now.
 */
export function effectiveStage(row: { stage: z.infer<typeof S.OwnIntake>['stage']; eligible_from?: string | null }, at: Date) {
  return row.stage === 'waiting' && row.eligible_from && manilaDate(at) >= row.eligible_from ? 'under_review' : row.stage;
}
/**
 * NS-1 (25 Dec 2026): the day a waiting request comes back follows the family into an evacuation center, where packs may
 * come more often (D3), and out of it again. It was fixed when the request was put on the list, so a family that moved into
 * a center stayed hidden until the later day. The day only says when staff look at the request again: what the family can
 * get is checked when they decide. One read for any number of rows; no write.
 */
export async function withWaitingDay<T extends Pick<Intake, 'stage' | 'family_id' | 'eligible_from' | 'eligible_days'>>(
  tx: RepositoryFactory,
  rows: T[],
): Promise<T[]> {
  const families = rows.filter((r) => r.stage === 'waiting' && r.eligible_days).map((r) => r.family_id);
  if (!families.length) return rows;
  const inside = await inEvacuationCentre(tx, [...new Set(families)]);
  return rows.map((r) => {
    const days = r.stage === 'waiting' ? r.eligible_days : null;
    return days ? { ...r, eligible_from: inside.has(r.family_id) ? days.in_centre : days.elsewhere } : r;
  });
}
/**
 * Whether staff can choose the program (step 2) and check past relief (step 3), again if need be: while the request is under
 * review, a waiting one whose date has come included, and while the appeal of a decline is (relief plan 4.8).
 */
export function reviewOpen(row: Parameters<typeof effectiveStage>[0], at: Date) {
  return ['under_review', 'appeal_under_review'].includes(effectiveStage(row, at));
}
export async function currentUser(req: FastifyRequest, tx: RepositoryFactory) {
  const issued = requireUser(req),
    user = await tx.repo(C.users).require(issued.id);
  if (
    user.disabled_at ||
    user.token_version !== issued.token_version ||
    (req.auth?.session && req.auth.session.expiresAt <= req.server.deps.clock.now()) ||
    (req.auth?.session?.key && (await isSessionRevoked(tx, req.auth.session.key)))
  )
    throw new AppError(401, 'TOKEN_REVOKED', 'Current session is unavailable');
  return user;
}
async function citizen(req: FastifyRequest, tx: RepositoryFactory) {
  const user = await currentUser(req, tx);
  req.staffCtx = undefined;
  if (user.kind !== 'citizen') throw new AppError(403, 'CITIZEN_ONLY', 'Resident account required');
  const account = await tx.repo(C.residentAccounts).findOne({ user_id: user.id });
  if (!account || account.blocked) throw new AppError(403, 'ACCOUNT_BLOCKED', 'Current resident account unavailable');
  return { user, account };
}
async function owner(req: FastifyRequest, tx: RepositoryFactory) {
  const who = await citizen(req, tx),
    family = await tx.repo(C.families).findOne({ owner_account_id: who.account.id });
  if (!family) throw new AppError(409, 'INTAKE_FAMILY_UNAVAILABLE', 'Complete or correct your household before creating a need request');
  const identity = await canonicalFamily(tx, family.id);
  if (identity.owner_user_id !== who.user.id || identity.owner_account_id !== who.account.id)
    throw new AppError(409, 'INTAKE_FAMILY_UNAVAILABLE', 'Your family record needs to be corrected first. Contact your barangay.');
  return { ...who, identity };
}
/**
 * Somebody whose household was combined into another one (2 Jan 2027) asks for nothing new: the head there does. Requests sent
 * before stay theirs to read, and so does the one appeal. Answers what the app can tell them, or null while the household is their own.
 */
async function combinedWith(tx: RepositoryFactory, own: HouseholdRow | null): Promise<string | null> {
  if (!own?.combined_into) return null;
  const { head } = await homeOf(tx, await currentHousehold(tx, own));
  return `Your household was combined with the household of ${fullName(head)}, who is now the head. The head asks for relief.`;
}
/** The code stays the one that the installed app has words for; what it is about stands in `reason`. */
async function refuseCombined(tx: RepositoryFactory, householdId: string): Promise<void> {
  const why = await combinedWith(tx, await tx.repo(C.households).require(householdId));
  if (why) throw new AppError(409, 'INTAKE_FAMILY_UNAVAILABLE', why, { reason: 'HOUSEHOLD_COMBINED' });
}
async function staff(req: FastifyRequest, tx: RepositoryFactory): Promise<AccessContext> {
  const user = await currentUser(req, tx);
  if (user.kind !== 'staff') throw new AppError(403, 'STAFF_ONLY', 'Staff account required');
  const profile = await tx.repo(C.staffProfiles).findOne({ user_id: user.id });
  if (!profile) throw new AppError(403, 'NO_ACCESS', 'Current staff profile required');
  if (req.headers['x-view-as'] && req.headers['x-view-as'] !== profile.person_id)
    throw new AppError(403, 'INTAKE_ACTUAL_ACTOR_REQUIRED', 'Actual staff session required');
  const person = await loadPerson(tx, profile),
    ctx = { user, profile, person, actor: person, viewingAs: null };
  req.staffCtx = ctx;
  return ctx;
}
const familyName = (head: Pick<IndividualRow, 'first_name' | 'middle_name' | 'last_name' | 'suffix'>) => `${displayName(head)} family`;
const actor = (ctx: AccessContext) => ({ user_id: ctx.user.id, person_id: ctx.person.id });
const capability = (allowed: boolean, code = 'INTAKE_PERMISSION_REQUIRED', detail = 'Current assignment and action required') => ({
  allowed,
  reasons: allowed ? [] : [{ code, detail }],
});
async function programs(tx: RepositoryFactory) {
  const rows = await tx.repo(C.services).find({ where: { kind: 'tulong' }, limit: 501 });
  limit(rows.length);
  const out = [];
  for (const row of rows) {
    if (row.published_version === null || row.status === 'Archived') continue;
    const def = await liveDefinition(tx, row);
    if (!def) throw new AppError(503, 'INTAKE_CATALOGUE_INCOMPLETE', 'Published program definition unavailable');
    out.push({
      id: row.id,
      key: row.key,
      label: def.name,
      label_source: 'current_lookup' as const,
      catalogue_version: row.published_version,
    });
  }
  return out;
}
async function programLabel(tx: RepositoryFactory, key: string | null, label: string | null) {
  if (!key) return null;
  const svc = await tx.repo(C.services).findOne({ key, kind: 'tulong' }),
    def = svc && svc.published_version !== null && svc.status !== 'Archived' ? await liveDefinition(tx, svc) : null;
  return { key, label: def?.name ?? label ?? key, label_source: def ? ('current_lookup' as const) : ('recorded_snapshot' as const) };
}
async function bindingDto(tx: RepositoryFactory, row: Binding) {
  return {
    id: row.id,
    version: row.version,
    scope: row.program_key
      ? { kind: 'program' as const, program: (await programLabel(tx, row.program_key, row.program_label))! }
      : { kind: 'tulong_overall' as const },
  };
}
async function bindings(tx: RepositoryFactory, person: string) {
  const rows = await tx.repo(C.reliefIntakeAssignments).find({ where: { person_id: person, active: true }, limit: 501 });
  limit(rows.length);
  return rows;
}
async function owned(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const signed = await citizen(req, tx),
    row = await tx.repo(C.reliefIntakes).get(id);
  if (!row || row.owner_user_id !== signed.user.id || row.owner_account_id !== signed.account.id)
    throw new AppError(404, 'NOT_FOUND', 'No visible own intake');
  const who = await owner(req, tx);
  if (row.family_id !== who.identity.family_id) throw new AppError(404, 'NOT_FOUND', 'No visible own intake');
  return { ...who, row };
}
async function view(req: FastifyRequest, tx: RepositoryFactory, saved: Intake, own = true) {
  const row = (await withWaitingDay(tx, [saved]))[0]!,
    history = await tx.repo(C.reliefIntakeHistory).find({ where: { intake_id: row.id }, limit: 501 });
  limit(history.length);
  history.sort((a, b) => a.intake_version - b.intake_version);
  if (history.length !== row.version || history.some((h, i) => h.intake_version !== i + 1))
    throw new AppError(503, 'INTAKE_HISTORY_INCOMPLETE', 'Intake history requires verification');
  const p = await programLabel(tx, row.program_key, row.program_label);
  // An approval keeps the program and item it was given for. A decline gives nothing, and when it is appealed the program can
  // be chosen again (R3, 25 Dec 2026).
  const manual = (await tx.repo(C.reliefDecisions).findOne({ intake_id: row.id }))?.decision ?? null,
    given = manual?.kind === 'approve' ? manual : null,
    op = given ? await tx.repo(C.reliefOperations).findOne({ intake_id: row.id }) : null;
  if (given && (!op || op.mapping.version !== given.mapping_version || op.mapping.publication.id !== given.publication.id))
    throw new AppError(
      503,
      'INTAKE_DECISION_LINEAGE_UNAVAILABLE',
      'The decision and its mapped items cannot be confirmed right now. Try again shortly.',
    );
  // NS-2 (25 Dec 2026): a make-up pack is not given until the second person approves it, so the resident sees no decision, item
  // or amount before that. The app said "approve" and how much, and the pack could still be refused.
  const told = own && row.stage === 'make_up_pending' ? null : manual,
    item =
      told?.line && op
        ? { label: op.mapping.line.item.label, unit_code: told.line.unit.unit_code, precision: told.line.unit.precision }
        : null;
  const program = p ? { key: p.key, label: p.label } : null;
  const physical = ['reserved', 'released', 'delivery_recorded', 'received'].includes(row.stage);
  const safePhysical = await ownPhysical(tx, { id: row.id, item });
  return S.OwnIntake.parse({
    contract: S.OWN,
    id: row.id,
    version: row.version,
    need: row.need,
    program,
    stage: own && row.stage === 'make_up_pending' ? whileMakeUpWaits(row) : effectiveStage(row, req.server.deps.clock.now()),
    capabilities: { edit: own && row.stage === 'draft', submit: own && row.stage === 'draft' },
    item,
    requested_quantity: null,
    approved_quantity: told?.line?.quantity ?? null,
    released_quantity: null,
    received_quantity: null,
    variance: null,
    decision: told ? { kind: told.kind, recorded_at: told.recorded_at, citizen_reason: told.citizen_reason } : null,
    eligible_from: effectiveStage(row, req.server.deps.clock.now()) === 'waiting' ? (row.eligible_from ?? null) : null,
    appeal: appealView(req, row, manual, manual?.kind === 'decline' && !!(await endedOperation(req, tx, row.id))),
    dependency: {
      status: physical ? 'needs_verification' : 'available',
      reasons: physical ? ['Verified physical tracking is pending'] : [],
    },
    history_complete: true,
    // The resident's app knows no make-up stage: its history reads Under review too, as the stage does (24 Dec 2026:
    // a raw make_up_pending entry stopped the app reading the request at all).
    history: history.map((h) => ({
      id: h.id,
      version: h.intake_version,
      kind: own && h.stage === 'make_up_pending' ? 'under_review' : h.stage,
      recorded_at: h.recorded_at,
    })),
    ...(safePhysical?.v1 ?? {}),
    server_time: now(req),
  });
}
/**
 * What the resident reads while a make-up pack waits for its second approval: Under review, or still their appeal when the pack
 * answers one (26 Dec 2026: "Staff are looking at your appeal" had gone from the app meanwhile).
 */
const whileMakeUpWaits = (row: Intake) => (row.appeal ? 'appeal_under_review' : 'under_review');
function appealView(req: FastifyRequest, row: Intake, manual: { kind: string; recorded_at: string } | null, ended: boolean) {
  if (row.appeal)
    return {
      allowed: false,
      last_day: reliefAppealLastDay(row.appeal.declined_at),
      sent_at: row.appeal.sent_at,
      reason: row.appeal.reason,
      operation_ended: ended,
    };
  if (row.stage !== 'declined' || manual?.kind !== 'decline') return null;
  const last = reliefAppealLastDay(manual.recorded_at);
  return {
    allowed: manilaDate(req.server.deps.clock.now()) <= last,
    last_day: last,
    sent_at: null,
    reason: null,
    operation_ended: ended,
  };
}
/**
 * Live test 24 Dec 2026 (G2.8): the relief operation a decided request was mapped to, when it has ended. An appeal of
 * such a request could never be approved, so none is taken (staff can still answer one already sent).
 */
async function endedOperation(req: FastifyRequest, tx: RepositoryFactory, intakeId: string) {
  const op = await tx.repo(C.reliefOperations).findOne({ intake_id: intakeId }),
    cycle = op ? await tx.repo(C.reliefCycles).get(op.mapping.cycle.id) : null;
  return cycle && operationEnded(cycle, now(req)) ? cycle : null;
}
/**
 * Relief plan 4.8 (owner's decision D7, 18 Dec 2026): the resident appeals a decline once, within 30 days, with a
 * reason. The request goes back to staff as Appeal under review; the app shows Under Review, as other appeals do.
 */
export async function appealOwn(req: FastifyRequest, tx: RepositoryFactory, id: string, b: z.infer<typeof S.Appeal>) {
  const who = await owned(req, tx, id),
    cmd = await replay(req, tx, who.user.id, null, b, S.INTAKE, 'appeal', id);
  if (cmd.old) return { original: S.IntakeOriginal.parse(cmd.old.result), current: await ownDetail(req, tx, cmd.old.resource_id) };
  const current = who.row;
  assertVersion('relief_intake', current, b.expected_version);
  if (current.appeal) throw new AppError(409, 'RELIEF_APPEAL_ALREADY_USED', 'This decision was already appealed once');
  const manual = (await tx.repo(C.reliefDecisions).findOne({ intake_id: id }))?.decision ?? null;
  if (current.stage !== 'declined' || manual?.kind !== 'decline')
    throw new AppError(409, 'DECISION_STAGE_REQUIRED', 'Only a declined request can be appealed');
  const last = reliefAppealLastDay(manual.recorded_at);
  if (manilaDate(req.server.deps.clock.now()) > last)
    throw new AppError(409, 'RELIEF_APPEAL_WINDOW_CLOSED', 'The 30 days to appeal have ended', { last_day: last });
  // The owner's ruling (3 Oct 2026): a decline can be appealed once within 30 days, even after its operation has ended;
  // staff can then answer it (24 Dec 2026, live test G2.8). Whether to stop appeals once an operation ends is the
  // owner's call: appeal.operation_ended tells the app and the portal, and nothing is refused for it.
  const row = await tx
    .repo(C.reliefIntakes)
    .update(
      id,
      { stage: 'appeal_under_review', appeal: { reason: b.reason, sent_at: now(req), declined_at: manual.recorded_at } },
      current.version,
    );
  await history(req, tx, row, who.user.id, null);
  const original = S.IntakeOriginal.parse({
    namespace: S.INTAKE,
    client_uuid: b.client_uuid,
    attempt_id: b.attempt_id,
    actor_user_id: who.user.id,
    kind: 'appeal',
    intake_id: row.id,
    intake_version: row.version,
    recorded_at: now(req),
  });
  await remember(tx, who.user.id, null, b.client_uuid, S.INTAKE, 'appeal', row.id, cmd.digest, original);
  return { original, current: await view(req, tx, row) };
}
export async function ownContext(req: FastifyRequest, tx: RepositoryFactory): Promise<z.infer<typeof S.OwnContext>> {
  const who = await citizen(req, tx);
  const unavailable = (...reasons: { code: string; detail: string }[]): z.infer<typeof S.OwnContext> => ({
    contract: S.INTAKE,
    actor: { user_id: who.user.id },
    availability: 'family_unavailable',
    family: null,
    can_create: false,
    reasons,
    server_time: now(req),
  });
  const combined = await combinedWith(tx, await tx.repo(C.households).findOne({ owner_account_id: who.account.id }));
  // The older app knows only the second code; the newer one says what the first one means.
  if (combined)
    return unavailable(
      { code: 'HOUSEHOLD_COMBINED', detail: combined },
      { code: 'INTAKE_FAMILY_UNAVAILABLE', detail: 'The head of your household asks for relief' },
    );
  try {
    const o = await owner(req, tx),
      f = await tx.repo(C.families).require(o.identity.family_id),
      head = await tx.repo(C.individuals).require(f.head_individual_id);
    return {
      contract: S.INTAKE,
      actor: { user_id: who.user.id },
      availability: 'available',
      // Relief plan 6.2: the family size the app shows above the form ("Your family: 6 members").
      family: { id: f.id, label: familyName(head), members: o.identity.member_ids.length },
      can_create: true,
      reasons: [],
      server_time: now(req),
    };
  } catch (e) {
    if (
      e instanceof NotFoundError ||
      (e instanceof AppError && ['INTAKE_FAMILY_UNAVAILABLE', 'EVAC_IDENTITY_INCONSISTENT'].includes(e.code))
    )
      return unavailable({ code: 'INTAKE_FAMILY_UNAVAILABLE', detail: 'Complete or correct your household' });
    throw e;
  }
}
export async function ownDetail(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  return view(req, tx, (await owned(req, tx, id)).row);
}
export async function ownList(
  req: FastifyRequest,
  tx: RepositoryFactory,
  q: z.infer<typeof S.OwnQuery>,
): Promise<z.infer<typeof S.OwnList>> {
  const who = await owner(req, tx),
    rows = await tx
      .repo(C.reliefIntakes)
      .find({ where: { owner_user_id: who.user.id, owner_account_id: who.account.id, family_id: who.identity.family_id }, limit: 501 });
  limit(rows.length);
  const page = pageAfterId(rows, q.cursor, q.limit, bodyHash({ user: who.user.id, family: who.identity.fingerprint }) + ':');
  return {
    contract: S.OWN,
    ...page,
    items: await Promise.all(page.items.map((r) => view(req, tx, r))),
    complete_page: true,
    server_time: now(req),
  };
}
export async function catalogue(
  req: FastifyRequest,
  tx: RepositoryFactory,
  q: z.infer<typeof S.IntakeQuery>,
): Promise<z.infer<typeof S.Catalogue>> {
  const who = await citizen(req, tx),
    rows = await programs(tx),
    page = pageAfterId(rows, q.cursor, q.limit, bodyHash({ actor: who.user.id, programs: rows }) + ':');
  return {
    contract: S.INTAKE,
    ...page,
    items: page.items.map((p) => ({ key: p.key, label: p.label, catalogue_version: p.catalogue_version, choices: [] })),
    complete_page: true,
    server_time: now(req),
  };
}
async function prior(tx: RepositoryFactory, user: string, uuid: string) {
  return tx.repo(C.reliefIntakeCommands).findOne({ actor_user_id: user, client_uuid: uuid });
}
async function replay(
  req: FastifyRequest,
  tx: RepositoryFactory,
  user: string,
  person: string | null,
  b: { client_uuid: string },
  namespace: string,
  kind: string,
  resource: string,
) {
  const digest = bodyHash({ body_hash: req.intakeBodyHash, path: req.routeOptions.url, resource, person }),
    old = await prior(tx, user, b.client_uuid);
  if (
    (await tx.repo(C.reliefPhysicalCommands).findOne({ actor_user_id: user, client_uuid: b.client_uuid })) ||
    (await tx.repo(C.reliefCoverageCommands).findOne({ actor_user_id: user, client_uuid: b.client_uuid }))
  )
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for coverage or a decision. Start again from the page.');
  if (
    (await tx.repo(C.reliefCommands).findOne({ actor_user_id: user, client_uuid: b.client_uuid })) ||
    (await tx.repo(C.reliefRuleCommands).findOne({ actor_user_id: user, client_uuid: b.client_uuid }))
  )
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a relief action. Start again from the page.');
  if (old && (old.digest !== digest || old.namespace !== namespace || old.kind !== kind))
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a different action. Start again from the page.');
  if (old) markNoChange(req);
  return { old, digest };
}
async function remember(
  tx: RepositoryFactory,
  user: string,
  person: string | null,
  uuid: string,
  namespace: string,
  kind: string,
  resource: string,
  digest: string,
  result: unknown,
) {
  await tx
    .repo(C.reliefIntakeCommands)
    .insert({ actor_user_id: user, acting_person_id: person, client_uuid: uuid, namespace, kind, resource_id: resource, digest, result });
}
async function history(req: FastifyRequest, tx: RepositoryFactory, row: Intake, user: string, person: string | null) {
  limit(row.version);
  await tx.repo(C.reliefIntakeHistory).insert({
    intake_id: row.id,
    intake_version: row.version,
    stage: row.stage,
    recorded_at: now(req),
    actor_user_id: user,
    acting_person_id: person,
  });
  await advancePublicTracking(tx, row.id, row.version - 1);
}
export async function writeOwn(
  req: FastifyRequest,
  tx: RepositoryFactory,
  kind: 'create' | 'edit' | 'submit',
  id: string | null,
  b: z.infer<typeof S.Create> | z.infer<typeof S.Edit> | z.infer<typeof S.Submit>,
) {
  const who = id ? await owned(req, tx, id) : await owner(req, tx),
    cmd = await replay(req, tx, who.user.id, null, b, S.INTAKE, kind, id ?? 'create');
  if (cmd.old) return { original: S.IntakeOriginal.parse(cmd.old.result), current: await ownDetail(req, tx, cmd.old.resource_id) };
  if (kind !== 'edit') await refuseCombined(tx, who.identity.household_id);
  let row: Intake;
  if (kind === 'create') {
    const body = S.Create.parse(b);
    let label: string | null = null;
    if (body.program_key) {
      const p = (await programs(tx)).find((p) => p.key === body.program_key);
      if (!p) throw new AppError(422, 'INTAKE_PROGRAM_UNAVAILABLE', 'Select a current published program or state your need without one');
      label = p.label;
    }
    if (body.catalogue_choice)
      throw new AppError(409, 'INTAKE_CATALOGUE_CHOICE_UNAVAILABLE', 'No published relief item choices; state your need without an item');
    limit((await tx.repo(C.reliefIntakes).count({ owner_user_id: who.user.id })) + 1);
    row = await tx.repo(C.reliefIntakes).insert({
      owner_user_id: who.user.id,
      owner_account_id: who.account.id,
      family_id: who.identity.family_id,
      barangay_id: who.identity.barangay_id,
      need: body.need,
      program_key: body.program_key,
      program_label: label,
      catalogue_choice: body.catalogue_choice,
      stage: 'draft',
      assessment: null,
    });
  } else {
    const current = (await owned(req, tx, id!)).row,
      body = kind === 'edit' ? S.Edit.parse(b) : S.Submit.parse(b);
    assertVersion('relief_intake', current, body.expected_version);
    if (current.stage !== 'draft') throw new AppError(409, 'INTAKE_NOT_DRAFT', 'Only own drafts can be edited or submitted');
    if (kind === 'submit') {
      // Relief plan 4.5 (D1): one open request per family (per program when the resident chose one).
      const open = await tx.repo(C.reliefIntakes).find({ in: { stage: OPEN_STAGES }, where: { family_id: current.family_id }, limit: 501 });
      limit(open.length);
      const other = open.find(
        (r) => r.id !== current.id && (!r.program_key || !current.program_key || r.program_key === current.program_key),
      );
      if (other)
        throw new AppError(409, 'RELIEF_REQUEST_ALREADY_OPEN', 'This family already has a relief request open', {
          existing_intake_id: other.id,
        });
    }
    row = await tx
      .repo(C.reliefIntakes)
      .update(
        current.id,
        kind === 'edit' ? { need: S.Edit.parse(b).need } : { stage: 'requested', barangay_id: who.identity.barangay_id },
        current.version,
      );
  }
  await history(req, tx, row, who.user.id, null);
  const original = S.IntakeOriginal.parse({
    namespace: S.INTAKE,
    client_uuid: b.client_uuid,
    attempt_id: b.attempt_id,
    actor_user_id: who.user.id,
    kind,
    intake_id: row.id,
    intake_version: row.version,
    recorded_at: now(req),
  });
  await remember(tx, who.user.id, null, b.client_uuid, S.INTAKE, kind, row.id, cmd.digest, original);
  return { original, current: await view(req, tx, row) };
}
export async function recoverOwn(req: FastifyRequest, tx: RepositoryFactory, uuid: string) {
  const who = await citizen(req, tx),
    cmd = await prior(tx, who.user.id, uuid);
  if (!cmd || cmd.namespace !== S.INTAKE)
    throw new AppError(
      404,
      'INTAKE_COMMAND_UNRESOLVED',
      'Your earlier request has no result yet. Keep the page open and check again shortly; do not send it again.',
    );
  return { original: S.IntakeOriginal.parse(cmd.result), current: await ownDetail(req, tx, cmd.resource_id) };
}

const reliefView = (ctx: AccessContext) =>
  canOpenSub(ctx.person, 'sakuna', 'relief-and-logistics') && can(ctx.person, 'sakuna', 'Relief & logistics', 'View');
export async function staffContext(req: FastifyRequest, tx: RepositoryFactory): Promise<z.infer<typeof S.StaffContext>> {
  const ctx = await staff(req, tx),
    rows = await bindings(tx, ctx.person.id),
    allowed = reliefView(ctx) && rows.length > 0;
  return {
    contract: S.ASSESS,
    actor: actor(ctx),
    assignments: await Promise.all(rows.map((r) => bindingDto(tx, r))),
    capabilities: {
      view_queue: capability(allowed),
      start_assessment: capability(allowed && can(ctx.person, 'sakuna', 'Relief & logistics', 'Approve relief')),
    },
    server_time: now(req),
  };
}
/**
 * 22 Dec 2026: each request's current step-2 mapping (one per request, replaced on a remap), by request id. The
 * mapping names the operation of the rule it was made from. One read for any number of requests.
 */
async function mappings(tx: RepositoryFactory, ids: readonly string[]) {
  const rows = ids.length ? await tx.repo(C.reliefOperations).project({ in: { intake_id: [...ids] } }, ['intake_id', 'mapping']) : [];
  return new Map(rows.flatMap((r) => (r.mapping ? [[r.intake_id, r.mapping.cycle.id] as const] : [])));
}
/** The relief operation each request is mapped into, `{ id, code, name }`: two reads for a page, whatever its size. */
async function mappedOperations(tx: RepositoryFactory, ids: readonly string[]) {
  const cycleOf = await mappings(tx, ids),
    cycleIds = [...new Set(cycleOf.values())],
    cycles = cycleIds.length ? await tx.repo(C.reliefCycles).project({ in: { id: cycleIds } }, ['id', 'code', 'name']) : [],
    byId = new Map(cycles.map((c) => [c.id, { id: c.id, code: c.code, name: c.name }]));
  return new Map([...cycleOf].flatMap(([intake, cycle]) => (byId.has(cycle) ? [[intake, byId.get(cycle)!] as const] : [])));
}
/** The assignment a request is reviewed under: an overall one, or one for its program. */
const bindingFor = (rows: Binding[], row: Intake) =>
  rows.find((a) => a.program_key === null || (row.program_key !== null && a.program_key === row.program_key));
/** `operation: false` leaves `operation` null for the caller to fill in (the queue reads it for its page only). */
async function scoped(req: FastifyRequest, tx: RepositoryFactory, id: string, approve = false, operation = true) {
  const ctx = await staff(req, tx);
  assertSub(ctx.person, 'sakuna', 'Relief & logistics');
  assertCan(ctx.person, 'sakuna', 'Relief & logistics', 'View');
  if (approve) assertCan(ctx.person, 'sakuna', 'Relief & logistics', 'Approve relief');
  const row = await tx.repo(C.reliefIntakes).get(id);
  if (!row || row.stage === 'draft') throw new AppError(404, 'NOT_FOUND', 'No visible submitted intake');
  const binding = bindingFor(await bindings(tx, ctx.person.id), row);
  if (!binding) throw new AppError(403, 'INTAKE_ASSIGNMENT_REQUIRED', 'Current program or overall Tulong assignment required');
  const identity = await canonicalFamily(tx, row.family_id);
  if (identity.owner_user_id !== row.owner_user_id || identity.owner_account_id !== row.owner_account_id)
    throw new AppError(409, 'INTAKE_FAMILY_CHANGED', "The intake's owner needs to be checked first. Reload the intake.");
  const barangay = await tx.repo(C.barangays).require(identity.barangay_id);
  assertInScope(ctx.person, 'sakuna', barangay.name);
  const f = await tx.repo(C.families).require(row.family_id),
    head = await tx.repo(C.individuals).require(f.head_individual_id),
    members = await tx.repo(C.familyMembers).find({ where: { family_id: f.id }, limit: 501 });
  limit(members.length);
  const family = {
    family_id: f.id,
    family_name: familyName(head),
    members: [
      { member_id: head.id, name: displayName(head), is_head: true },
      ...members.map((m) => ({ member_id: m.id, name: m.full_name, is_head: false })),
    ],
    barangay: barangay.name,
    barangay_id: barangay.id,
  };
  return {
    ctx,
    row,
    binding,
    value: S.StaffDetail.parse({
      contract: S.ASSESS,
      actor: actor(ctx),
      intake: await view(req, tx, row, false),
      family,
      program: await programLabel(tx, row.program_key, row.program_label),
      operation: operation ? ((await mappedOperations(tx, [row.id])).get(row.id) ?? null) : null,
      applicable_assignment: await bindingDto(tx, binding),
      assessment: row.assessment,
      capabilities: {
        start_assessment: capability(
          row.stage === 'requested' && can(ctx.person, 'sakuna', 'Relief & logistics', 'Approve relief'),
          'INTAKE_START_UNAVAILABLE',
          'Requested stage and current Approve relief action required',
        ),
      },
      rules_evaluated: false,
      stock_effect: 'none',
      server_time: now(req),
    }),
  };
}
/**
 * Edge check X5 (25 Dec 2026): a request in the list whose family's household record can't be read as it stands. It made
 * the whole list fail, for every reviewer. It is listed with what the request itself holds (its need, stage, program and
 * the barangay it was sent from), no name or members, and why; opening it gives the same reason. Null, so not listed, for
 * a person who doesn't cover every barangay the parts of that record name.
 */
async function toCheck(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: AccessContext,
  row: Intake,
  binding: Binding,
  fault: NonNullable<ReturnType<typeof familyRecordFault>>,
  barangays: ReadonlyMap<string, string>,
) {
  if (!(await recordBarangays(tx, row)).every((id) => inScope(ctx.person, 'sakuna', barangays.get(id)))) return null;
  return S.StaffDetail.parse({
    contract: S.ASSESS,
    actor: actor(ctx),
    intake: await view(req, tx, row, false),
    family: {
      family_id: row.family_id,
      family_name: 'Family record needs checking',
      members: [],
      barangay: barangays.get(row.barangay_id),
      barangay_id: row.barangay_id,
    },
    family_check: fault,
    program: await programLabel(tx, row.program_key, row.program_label),
    operation: null,
    applicable_assignment: await bindingDto(tx, binding),
    assessment: row.assessment,
    capabilities: { start_assessment: capability(false, 'INTAKE_FAMILY_CHECK', 'Correct the household record first') },
    rules_evaluated: false,
    stock_effect: 'none',
    server_time: now(req),
  });
}
export async function staffDetail(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  return (await scoped(req, tx, id)).value;
}
/** The stages each staff list filter covers. A resident's unsent draft is never listed. */
type IntakeStage = z.infer<typeof S.OwnIntake>['stage'];
const QUEUE_STAGES: Record<NonNullable<z.infer<typeof S.QueueQuery>['stage']>, IntakeStage[]> = {
  requested: ['requested'],
  under_review: ['under_review', 'waiting'],
  // Relief plan 4.5: To review includes waiting requests whose next pack date has come (filtered below).
  open: ['requested', 'under_review', 'waiting', 'make_up_pending', 'appeal_under_review'],
  waiting: ['waiting'],
  approved: [...APPROVED_STAGES],
  given_out: [...GIVEN_OUT_STAGES],
  closed: ['declined', 'cancelled'],
  all: [
    'requested',
    'under_review',
    'waiting',
    'make_up_pending',
    'appeal_under_review',
    'approved',
    'reserved',
    'released',
    'delivery_recorded',
    'received',
    'declined',
    'cancelled',
  ],
};
/** Requests one page of the staff list reads at most. */
export const QUEUE_READS = 10_000;
/**
 * The staff list, oldest first, a page at a time at any size (edge check X4, 25 Dec 2026: it read every request of the
 * group first and refused past 500, and Handed out and Closed only grow). Every filter comes before the page; each
 * request on it still passes the full check (`scoped`).
 */
export async function queue(
  req: FastifyRequest,
  tx: RepositoryFactory,
  q: z.infer<typeof S.QueueQuery>,
): Promise<z.infer<typeof S.StaffQueue>> {
  const ctx = await staff(req, tx);
  assertSub(ctx.person, 'sakuna', 'Relief & logistics');
  assertCan(ctx.person, 'sakuna', 'Relief & logistics', 'View');
  const assignments = await bindings(tx, ctx.person.id);
  if (!assignments.length) throw new AppError(403, 'INTAKE_ASSIGNMENT_REQUIRED', 'Current assignment required');
  const overall = assignments.some((a) => a.program_key === null),
    keys = assignments.flatMap((a) => (a.program_key ? [a.program_key] : []));
  if ((q.unassigned_only && !overall) || (q.program_key && !overall && !keys.includes(q.program_key)))
    throw new AppError(403, 'INTAKE_ASSIGNMENT_REQUIRED', 'Filter outside current assignments');
  // Live test 24 Dec 2026 (M11): one barangay's requests; a barangay the person may not see is refused, not emptied.
  const barangay = await barangayFilter(tx, { barangay: q.barangay, barangay_id: q.barangay_id });
  if (barangay !== undefined) assertInScope(ctx.person, 'sakuna', barangay);
  const { cursor, ...filters } = q,
    prefix = bodyHash({ actor: actor(ctx), person: ctx.person, assignments, filters }) + ':';
  // The cursor names the last request of the page before; the next page goes on from its place in the queue, even when
  // that request has moved to another list since.
  const last = cursor ? anchorId(cursor, prefix) : '',
    from = last ? await tx.repo(C.reliefIntakes).get(last) : null;
  if (cursor && !from) throw listChanged();
  const names = new Map((await tx.repo(C.barangays).find({})).map((b) => [b.id, b.name])),
    mine = (id: string | undefined) => inScope(ctx.person, 'sakuna', id && names.get(id)),
    listed = (id: string | undefined) => barangay === undefined || (!!id && names.get(id) === barangay),
    text = foldText(q.q ?? ''),
    holds = (...x: string[]) => !text || x.some((v) => hasWords(v, text)),
    group = q.stage ?? 'open';
  const page = await scanPage(
    tx.repo(C.reliefIntakes),
    {
      in: { stage: QUEUE_STAGES[group], ...(!overall ? { program_key: keys } : {}) },
      ...(q.program_key ? { where: { program_key: q.program_key } } : q.unassigned_only ? { where: { program_key: null } } : {}),
    },
    { limit: q.limit, cursor: from && cursorAfter(from), budget: QUEUE_READS },
    async (rows) => {
      // A waiting request belongs to To review (and Under review) only once its date has come, and to Waiting until then.
      let left = (await withWaitingDay(tx, rows)).filter((row) => {
        if (row.stage !== 'waiting') return true;
        const due = effectiveStage(row, req.server.deps.clock.now()) !== 'waiting';
        return group === 'waiting' ? !due : due || !['open', 'under_review'].includes(group);
      });
      // 22 Dec 2026: by relief operation, through each request's current mapping.
      if (q.cycle_id) {
        const mapped = await mappings(
          tx,
          left.map((r) => r.id),
        );
        left = left.filter((r) => mapped.get(r.id) === q.cycle_id);
      }
      if (!left.length) return left;
      const families = await tx
        .repo(C.families)
        .project({ in: { id: [...new Set(left.map((r) => r.family_id))] } }, ['id', 'barangay_id', 'head_individual_id']);
      const heads = text
        ? await tx
            .repo(C.individuals)
            .project({ in: { id: families.map((f) => f.head_individual_id) } }, ['id', 'first_name', 'middle_name', 'last_name', 'suffix'])
        : [];
      const familyOf = new Map(families.map((f) => [f.id, f])),
        nameOf = new Map(heads.map((h) => [h.id, familyName(h)]));
      return left.filter((row) => {
        const family = familyOf.get(row.family_id);
        return (
          mine(family?.barangay_id ?? row.barangay_id) &&
          (listed(family?.barangay_id) || listed(row.barangay_id)) &&
          holds(row.id, row.need, (family && nameOf.get(family.head_individual_id)) ?? '')
        );
      });
    },
    async (row) => {
      let value;
      try {
        value = (await scoped(req, tx, row.id, false, false)).value;
      } catch (e) {
        if (e instanceof AppError && e.statusCode === 403) return null;
        const fault = familyRecordFault(e, ['EVAC_IDENTITY_INCONSISTENT', 'INTAKE_FAMILY_CHANGED']);
        if (!fault) throw e;
        return listed(row.barangay_id) ? toCheck(req, tx, ctx, row, bindingFor(assignments, row)!, fault, names) : null;
      }
      return listed(value.family.barangay_id) ? value : null;
    },
  );
  const operations = await mappedOperations(
    tx,
    page.items.map((d) => d.intake.id),
  );
  return {
    contract: S.ASSESS,
    actor: actor(ctx),
    items: page.items.map((d) => ({ ...d, operation: operations.get(d.intake.id) ?? null })),
    next_cursor: page.after && anchorCursor(page.after.id, prefix),
    complete_page: true,
    server_time: now(req),
    stages: QUEUE_STAGES[q.stage ?? 'open'],
  };
}
export async function start(req: FastifyRequest, tx: RepositoryFactory, id: string, b: z.infer<typeof S.Start>) {
  const d = await scoped(req, tx, id, true),
    cmd = await replay(req, tx, d.ctx.user.id, d.ctx.person.id, b, S.ASSESS, 'start_assessment', id);
  if (cmd.old) return { original: S.AssessmentOriginal.parse(cmd.old.result), current: d.value };
  assertVersion('relief_intake', d.row, b.expected_version);
  if (d.row.stage !== 'requested') throw new AppError(409, 'INTAKE_NOT_REQUESTED', 'Assessment can start only once on a submitted request');
  const assessment = {
    started_at: now(req),
    actor_user_id: d.ctx.user.id,
    acting_person_id: d.ctx.person.id,
    assignment_id: d.binding.id,
    assignment_version: d.binding.version,
  };
  const row = await tx.repo(C.reliefIntakes).update(id, { stage: 'under_review', assessment }, d.row.version);
  await history(req, tx, row, d.ctx.user.id, d.ctx.person.id);
  const original = S.AssessmentOriginal.parse({
    namespace: S.ASSESS,
    client_uuid: b.client_uuid,
    attempt_id: b.attempt_id,
    kind: 'start_assessment',
    actor_user_id: d.ctx.user.id,
    acting_person_id: d.ctx.person.id,
    intake_id: id,
    before_version: d.row.version,
    intake_version: row.version,
    program_key: row.program_key,
    assignment_id: d.binding.id,
    assignment_version: d.binding.version,
    stage: 'under_review',
    rule_revision: null,
    stock_effect: 'none',
    recorded_at: now(req),
  });
  await remember(tx, d.ctx.user.id, d.ctx.person.id, b.client_uuid, S.ASSESS, 'start_assessment', id, cmd.digest, original);
  await appendAudit(tx, req, { action: 'relief_intake.start_assessment', entity: 'relief_intake', entity_id: id, after: original });
  return { original, current: await staffDetail(req, tx, id) };
}
export async function recoverAssessment(req: FastifyRequest, tx: RepositoryFactory, uuid: string) {
  const ctx = await staff(req, tx),
    cmd = await prior(tx, ctx.user.id, uuid);
  if (!cmd || cmd.namespace !== S.ASSESS || cmd.acting_person_id !== ctx.person.id)
    throw new AppError(
      404,
      'ASSESSMENT_COMMAND_UNRESOLVED',
      'Your earlier request has no result yet. Keep the page open and check again shortly; do not send it again.',
    );
  return { original: S.AssessmentOriginal.parse(cmd.result), current: (await scoped(req, tx, cmd.resource_id, true)).value };
}

/**
 * Who may change someone's relief review assignments: the access rules (nobody edits the Super Admin, nobody edits
 * their own access), with one exception: the Super Admin may give themselves one, so they can see and act on every
 * relief request (owner, 15 Dec 2026). It is an ordinary recorded assignment and is revoked the same way.
 */
function assertAssignable(ctx: AccessContext, target: Awaited<ReturnType<typeof findTarget>>) {
  const self = target.profile.person_id === ctx.profile.person_id;
  if (self && ctx.profile.super_admin && target.profile.super_admin && !ctx.viewingAs) return;
  assertEditable(ctx, target);
}
async function control(req: FastifyRequest, tx: RepositoryFactory, person: string) {
  const ctx = await staff(req, tx);
  assertSub(ctx.person, 'access', 'Admin users');
  assertSub(ctx.person, 'access', 'Permissions');
  const target = await findTarget(tx, person);
  if (target.profile.person_id !== person) throw new AppError(404, 'NOT_FOUND', 'Choose the person from the list.');
  let editable = true;
  try {
    assertAssignable(ctx, target);
  } catch (e) {
    if (!(e instanceof AppError && e.statusCode === 403)) throw e;
    editable = false;
  }
  const rows = await tx.repo(C.reliefIntakeAssignments).find({ where: { person_id: person }, limit: 501 });
  limit(rows.length);
  return {
    ctx,
    target,
    value: S.AssignmentControl.parse({
      contract: S.ASSIGN,
      actor: actor(ctx),
      target: { user_id: target.user.id, person_id: person, label: target.profile.display_name, active: !target.user.disabled_at },
      capabilities: {
        grant: capability(editable && !target.user.disabled_at && can(ctx.person, 'access', 'Permissions', 'Grant')),
        revoke: capability(editable && can(ctx.person, 'access', 'Permissions', 'Revoke')),
      },
      assignments: await Promise.all(
        rows.map(async (r) => ({ ...(await bindingDto(tx, r)), person_id: person, active: r.active, recorded_at: r.recorded_at })),
      ),
      programs: (await programs(tx)).map(({ key, label, label_source }) => ({ key, label, label_source })),
      server_time: now(req),
    }),
  };
}
export async function assignmentControl(req: FastifyRequest, tx: RepositoryFactory, person: string) {
  return (await control(req, tx, person)).value;
}
export async function assign(req: FastifyRequest, tx: RepositoryFactory, person: string, b: z.infer<typeof S.AssignBody>) {
  const d = await control(req, tx, person);
  assertAssignable(d.ctx, d.target);
  assertCan(d.ctx.person, 'access', 'Permissions', b.active ? 'Grant' : 'Revoke');
  const cmd = await replay(req, tx, d.ctx.user.id, d.ctx.person.id, b, S.ASSIGN, b.active ? 'assign' : 'revoke', person);
  if (cmd.old) return { original: S.AssignmentOriginal.parse(cmd.old.result), current: d.value };
  if (b.active && d.target.user.disabled_at) throw new AppError(409, 'ASSIGNMENT_TARGET_DISABLED', 'Disabled staff cannot gain activation');
  const key = b.scope.kind === 'program' ? b.scope.program_key : null,
    scope_key = key === null ? 'overall' : 'program:' + key;
  const previous = await tx.repo(C.reliefIntakeAssignments).findOne({ person_id: person, scope_key });
  if (previous) assertVersion('relief_intake_assignment', previous, b.expected_version);
  else if (b.expected_version !== 0 || !b.active)
    throw new AppError(409, 'ASSIGNMENT_VERSION_CONFLICT', 'Only active version zero creates a new assignment');
  const p = key ? (await programs(tx)).find((p) => p.key === key) : null;
  if (key && b.active && !p) throw new AppError(422, 'ASSIGNMENT_PROGRAM_UNAVAILABLE', 'Current published program required');
  const data = {
    person_id: person,
    scope_key,
    program_key: key,
    program_label: p?.label ?? previous?.program_label ?? null,
    active: b.active,
    recorded_at: now(req),
  };
  const row = previous
    ? await tx.repo(C.reliefIntakeAssignments).update(previous.id, data, previous.version)
    : await tx.repo(C.reliefIntakeAssignments).insert(data);
  const record = { ...(await bindingDto(tx, row)), person_id: person, active: row.active, recorded_at: row.recorded_at };
  const original = S.AssignmentOriginal.parse({
    namespace: S.ASSIGN,
    client_uuid: b.client_uuid,
    attempt_id: b.attempt_id,
    kind: b.active ? 'assign' : 'revoke',
    actor_user_id: d.ctx.user.id,
    acting_person_id: d.ctx.person.id,
    target_person_id: person,
    before_version: previous?.version ?? 0,
    assignment: record,
    recorded_at: now(req),
  });
  await tx.repo(C.reliefIntakeAssignmentHistory).insert({
    assignment_id: row.id,
    assignment_version: row.version,
    actor_user_id: d.ctx.user.id,
    acting_person_id: d.ctx.person.id,
    snapshot: data,
  });
  await remember(tx, d.ctx.user.id, d.ctx.person.id, b.client_uuid, S.ASSIGN, original.kind, person, cmd.digest, original);
  await appendAudit(tx, req, {
    action: 'relief_intake.' + original.kind,
    entity: 'relief_intake_assignment',
    entity_id: row.id,
    after: original,
  });
  // Staff notices (owner, 27 Nov 2026): the person whose intake assignment someone else changed hears about it.
  await noticeAccessChanged(tx, {
    user_id: d.target.user.id,
    by: { user_id: d.ctx.user.id, role: d.ctx.actor.role },
    what: `Relief reviews: ${row.program_label ?? 'all programs'} ${row.active ? 'added' : 'taken away'}.`,
    key: `relief-intake:${row.id}:${row.version}`,
  });
  return { original, current: await assignmentControl(req, tx, person) };
}
export async function recoverAssignment(req: FastifyRequest, tx: RepositoryFactory, uuid: string) {
  const ctx = await staff(req, tx),
    cmd = await prior(tx, ctx.user.id, uuid);
  if (!cmd || cmd.namespace !== S.ASSIGN || cmd.acting_person_id !== ctx.person.id)
    throw new AppError(
      404,
      'ASSIGNMENT_COMMAND_UNRESOLVED',
      'Your earlier request has no result yet. Keep the page open and check again shortly; do not send it again.',
    );
  const original = S.AssignmentOriginal.parse(cmd.result),
    d = await control(req, tx, cmd.resource_id);
  assertAssignable(ctx, d.target);
  assertCan(ctx.person, 'access', 'Permissions', original.kind === 'assign' ? 'Grant' : 'Revoke');
  return { original, current: d.value };
}

/**
 * Relief plan 4.3 and 6.1 (owner's decisions, 18 Dec 2026): what the resident's family can get from each program that
 * gives relief now, before it asks ("You can get your next pack from 17 Dec"), and its open request if it has one.
 * Read only; the same allowance check staff see when they decide.
 */
export async function ownEligibility(req: FastifyRequest, tx: RepositoryFactory, q: z.infer<typeof S.EligibilityQuery>) {
  const who = await owner(req, tx),
    at = req.server.deps.clock.now(),
    family = who.identity,
    aliases = await recipientAliases(
      tx,
      family.member_ids.map((id) => family.member_keys[id]!),
    );
  const newest = (await tx.repo(C.reliefIntakes).find({ in: { stage: OPEN_STAGES }, where: { family_id: family.family_id }, limit: 501 }))
      .filter((r) => !q.program_key || !r.program_key || r.program_key === q.program_key)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, 1),
    open = (await withWaitingDay(tx, newest))[0];
  const out = [];
  // Nothing is promised to a household that was combined into another one: its head asks for relief.
  const combined = await combinedWith(tx, await tx.repo(C.households).findOne({ owner_account_id: who.account.id }));
  for (const p of combined ? [] : await programs(tx)) {
    if (q.program_key && p.key !== q.program_key) continue;
    const active = (await tx.repo(C.reliefRuleHeads).findOne({ program_key: p.key }))?.active;
    if (!active) continue;
    const policy = active.material,
      cycle = await tx.repo(C.reliefCycles).findOne({ id: policy.cycle_id }),
      item = await tx.repo(C.reliefItems).findOne({ id: policy.items[0].item_id });
    if (!cycle || !item) continue;
    const a = await allowanceFor(tx, {
      policy,
      programKey: p.key,
      cycle,
      memberKeys: aliases.keys,
      familyId: family.family_id,
      memberCount: family.member_ids.length,
      itemLabel: item.name,
      forResident: true,
      at,
    });
    out.push({
      program: { key: p.key, label: p.label },
      operation: { id: cycle.id, label: cycle.name },
      can_get_now: a.can_get_now,
      next_pack_date: a.next_pack_date,
      last_pack_date: a.last_pack?.date ?? null,
      allowance_text: a.allowance_text,
      reason_code: a.reason_code,
    });
  }
  return S.OwnEligibility.parse({
    contract: S.ELIGIBILITY,
    family_label: `${family.display.family_name}`,
    open_request: open
      ? {
          id: open.id,
          stage: effectiveStage(open, at) === 'make_up_pending' ? whileMakeUpWaits(open) : effectiveStage(open, at),
          eligible_from: open.eligible_from ?? null,
        }
      : null,
    programs: out,
    server_time: now(req),
  });
}
