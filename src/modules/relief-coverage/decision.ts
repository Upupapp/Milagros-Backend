import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { bodyHash } from '../relief-intake/service.ts';
import { ineligibleReason } from '../catalog/portal/service-def.ts';
import { liveDefinition } from '../catalog/service.ts';
import { tellNext, type Waits } from '../next-person/people.ts';
import { canonicalFamily } from '../evacuees/identity.ts';
import { resolveOfficeLabel } from '../reference/offices.ts';
import { applyOverride, slotsTaken, termsVersion, windowReason } from '../tulong/windows.ts';
import { ageOn } from '../residents/profile.ts';
import { recipientAliases } from '../residents/identity-aliases.ts';
import { program, reliefDeciders } from '../relief-rules/service.ts';
import { manilaDate } from '../../lib/time.ts';
import { atoms, sameUnit } from '../relief/quantity.ts';
import { Evaluation } from '../relief-rules/schemas.ts';
import { can, inScope } from '../access/engine.ts';
import type { Person } from '../access/portal/types.ts';
import { advancePublicTracking } from '../relief-intake/tracking.ts';
import { effectiveStage } from '../relief-intake/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { authority, bounded, evacuationRecords } from './authority.ts';
import { operationEnded, operationOpen, programHolds, publicationHolds } from '../relief-rules/holds.ts';
import { allowanceFor, type AllowanceResult } from './allowance.ts';
import { headOf } from './recipient.ts';
import { command, remember } from './service.ts';
import * as S from './schemas.ts';

type Authority = Awaited<ReturnType<typeof authority>>;
async function evaluate(req: FastifyRequest, tx: RepositoryFactory, a: Authority, makeUp = false) {
  const m = a.op.mapping,
    reasons: { code: string; detail: string }[] = [],
    at = req.server.deps.clock.now(),
    active = (await tx.repo(C.reliefRuleHeads).findOne({ program_key: m.program.key }))?.active;
  const cycle = await tx.repo(C.reliefCycles).require(m.cycle.id),
    item = await tx.repo(C.reliefItems).require(m.line.item.id),
    account = await tx.repo(C.residentAccounts).require(a.d.identity.owner_account_id),
    owner = await tx.repo(C.individuals).require(a.d.identity.member_ids[0]!);
  const def = applyOverride(a.p.def, a.p.window),
    requests = await tx.repo(C.requests).find({ where: { applicant_account_id: account.id, service_key: m.program.key }, limit: 501 });
  bounded(requests.length);
  const relevant = requests.filter((r) => !['Rejected', 'Cancelled'].includes(r.status)),
    year = manilaDate(at).slice(0, 4),
    already =
      def.eligibility.oncePer === 'ever'
        ? relevant.length > 0
        : def.eligibility.oncePer === 'year'
          ? relevant.some((r) => manilaDate(new Date(r.submitted_at)).startsWith(year))
          : false;
  // A configured age boundary needs a real calendar date and a non-future canonical applicant.
  // ageOn alone accepts normalized impossible dates; missing evidence must not issue approval authority.
  const age = owner.birthdate && z.iso.date().safeParse(owner.birthdate).success ? ageOn(owner.birthdate, at) : null;
  const ageKnown = age !== null && Number.isSafeInteger(age) && age >= 0,
    ageRequired = def.eligibility.minAge !== null || def.eligibility.maxAge !== null;
  const ageUnverified = ageRequired && !ageKnown;
  if (ageUnverified)
    reasons.push({
      code: 'APPLICANT_AGE_VERIFICATION_REQUIRED',
      detail: 'Verify the canonical applicant date of birth before approving this age-constrained program',
    });
  const why = ineligibleReason(def, {
    barangay: account.barangay,
    age: ageKnown ? age : null,
    verified: a.d.identity.identity === 'verified_account',
    already,
  });
  if (why) reasons.push({ code: 'PROGRAMME_INELIGIBLE', detail: why });
  if (relevant.length)
    reasons.push({
      code: 'PROGRAMME_APPLICATION_EXISTS',
      detail: 'The canonical recipient already has an active or received program application',
    });
  // Closed or full is checked here, in the unit that saves the approval: units run one at a time, so the last slot goes to
  // one family or application only.
  const closed = windowReason(def, a.p.window, manilaDate(at), await slotsTaken(tx, m.program.key));
  if (closed) reasons.push({ code: 'PROGRAMME_WINDOW_CLOSED', detail: closed });
  const recipientClaims = await tx
    .repo(C.reliefCoverageClaimMembers)
    .find({ where: { program_key: m.program.key }, in: { member_key: a.membershipKeys }, limit: 501 });
  bounded(recipientClaims.length);
  // Only this family's own earlier approvals are read; the program's are counted (25 Dec 2026).
  const earlier = await tx
    .repo(C.reliefCoverageClaims)
    .find({ where: { program_key: m.program.key }, in: { id: [...new Set(recipientClaims.map((r) => r.claim_id))] } });
  if (
    earlier.some(
      (r) =>
        r.claim.state !== 'cancelled' &&
        (def.eligibility.oncePer === 'ever' ||
          (def.eligibility.oncePer === 'year' && manilaDate(new Date(r.claim.recorded_at)).startsWith(year))),
    )
  )
    reasons.push({
      code: 'PROGRAMME_RECIPIENT_LIMIT',
      detail: 'The published recipient repeat limit includes previous normal relief approvals',
    });
  // Relief plan 4.2: a request mapped under an earlier publication keeps its mapping while its operation is open and the
  // active rule gives the same item in the same unit; only an item or unit change needs the program chosen again.
  const current =
    publicationHolds(active, m.publication, a.policy) &&
    sameUnit(item, m.line.item.unit) &&
    operationOpen(cycle, at.toISOString()) &&
    item.active &&
    a.p.svc.status === 'Published' &&
    programHolds(a.policy, a.p.svc, a.p.window) &&
    m.identity_fingerprint === a.d.identity.fingerprint;
  const sourceCurrent =
    // Decided 26 Dec 2026: a passed "Check again by" (provenance.expires_at) is a reminder on Upkeep and stops nothing. The
    // operation's own dates, and the expiry date of the goods themselves, still do.
    [cycle, item].every((r) => Date.parse(r.provenance.checked_at) <= at.getTime()) &&
    at.getTime() >= Date.parse(cycle.opens_at) &&
    at.getTime() <= Date.parse(cycle.closes_at);
  // 26 Dec 2026: an archived or paused program is named, so staff know what to do next.
  if (!current || !sourceCurrent)
    reasons.push(
      archived(a)
        ? { code: 'RELIEF_PROGRAM_ARCHIVED', detail: 'This program was archived: match the request to another program, or decline it' }
        : a.p.svc.status === 'Paused'
          ? { code: 'RELIEF_PROGRAM_PAUSED', detail: 'This program is paused: nothing can be approved from it until it is resumed' }
          : { code: 'MAPPING_OR_PUBLICATION_CHANGED', detail: 'Map a current active publication, cycle, unit and recipient' },
    );
  const quantities = new Map<string, bigint>();
  for (const e of a.entries.filter((e) => e.state === 'current' && sameUnit(e.unit, m.line.item.unit))) {
    const n = atoms(e.quantity, e.unit.precision),
      before = quantities.get(e.assistance_key) ?? 0n;
    quantities.set(e.assistance_key, n > before ? n : before);
  }
  let consumed = [...quantities.values()].reduce((x, y) => x + y, 0n);
  for (const row of a.claims)
    if (row.claim.state !== 'cancelled' && sameUnit(row.claim.unit, m.line.item.unit))
      consumed += atoms(row.claim.quantity, row.claim.unit.precision);
  const quantity = atoms(m.line.quantity, item.precision),
    maximum = atoms(a.policy.items[0].quantity_rule.amount, item.precision);
  // Relief plan 4.3 (D1–D5): a rule with an allowance is checked against the family's own clock; the request's own
  // pack is the one being decided. A rule without one keeps "once per round" and its quantity cap.
  const rulePolicy = current && active && active.material.coverage.allowance ? active.material : a.policy;
  let allowance: AllowanceResult | null = null;
  if (rulePolicy.coverage.allowance) {
    allowance = await allowanceFor(tx, {
      policy: rulePolicy,
      programKey: m.program.key,
      cycle,
      memberKeys: a.membershipKeys,
      familyId: a.d.identity.family_id,
      memberCount: a.d.identity.member_ids.length,
      itemLabel: m.line.item.label,
      excludeIntakeId: a.d.row.id,
      at,
    });
    // Relief plan 4.6 (D6): a make-up pack skips the allowance, except a pack not yet collected, and is one per period.
    if (makeUp) {
      if (allowance.reason_code === 'RELIEF_PENDING_PACK')
        reasons.push({ code: allowance.reason_code, detail: 'Hand out the pack already approved first' });
      if (allowance.make_up_this_period > 0)
        reasons.push({ code: 'RELIEF_MAKEUP_LIMIT', detail: 'This family already had a make-up pack this period' });
    } else if (allowance.reason_code !== 'OK' && allowance.reason_code !== 'RELIEF_OPERATION_CLOSED')
      reasons.push({ code: allowance.reason_code, detail: 'The family allowance does not allow another pack yet' });
    const extra = allowance.extra_amount ? atoms(allowance.extra_amount, item.precision) : 0n;
    if (quantity > maximum + extra)
      reasons.push({ code: 'COVERAGE_ALREADY_ALLOCATED', detail: 'The amount is more than the allowance gives this family' });
  } else if (!makeUp && ((a.policy.coverage.repeat === 'once_per_cycle' && consumed > 0n) || consumed + quantity > maximum))
    reasons.push({
      code: 'COVERAGE_ALREADY_ALLOCATED',
      detail: 'Shared canonical recipient coverage would exceed the published repeat or quantity rule',
    });
  const configured = current && sourceCurrent,
    status = !configured
      ? 'needs_configuration'
      : a.gaps.length || ageUnverified
        ? 'needs_verification'
        : reasons.length
          ? 'ineligible'
          : 'eligible';
  const validUntil = new Date(Math.min(Date.parse(cycle.closes_at), (Math.floor(at.getTime() / 60000) + 1) * 60000)).toISOString();
  const binding =
    status === 'eligible'
      ? bodyHash({
          actor: a.p.actor,
          person: req.staffCtx!.person,
          assignment: a.p.assignment,
          intake: { id: a.d.row.id, version: a.d.row.version },
          operation: a.op,
          scope: a.scope,
          generation: a.generation,
          account,
          owner,
          requests,
          // This family's own approvals only: another family's must not put this decision back to the start.
          earlier,
          // Not the whole row: another family's application must not send this decision back. A full program is refused above.
          terms: termsVersion(a.p.window),
          active,
          cycle,
          item,
          valid_until: validUntil,
          make_up: makeUp,
        })
      : null;
  // Live test 24 Dec 2026 (G2.8): an ended operation approves nothing, but its requests can still be declined.
  const operation_ended = operationEnded(cycle, at.toISOString());
  return Object.assign(
    Evaluation.parse({
      status,
      intake_id: a.d.row.id,
      intake_version: a.d.row.version,
      operation_version: a.op.version,
      mapping_version: m.version,
      publication_id: m.publication.id,
      publication_revision: m.publication.revision,
      material_hash: m.publication.material_hash,
      identity_fingerprint: a.d.identity.fingerprint,
      coverage_generation: a.generation,
      binding,
      reasons: [...reasons, ...a.gaps.map((g) => ({ code: g.code, detail: g.detail }))],
      evaluated_at: at.toISOString(),
      valid_until: status === 'eligible' ? validUntil : null,
      manual_approval_recorded: false,
      stock_effect: 'none',
    }),
    { allowance, operation_ended },
  );
}
const archived = (a: Authority) => a.p.svc.status === 'Archived';
/**
 * A request can be decided while Under review with no decision yet, and, after the resident appeals a decline (relief
 * plan 4.8, D7), while Appeal under review: "Approve on appeal" runs the normal checks, "Keep the decline" needs a reason.
 * Live test 24 Dec 2026 (G2.8): once the request's relief operation has ended, its mapping is no longer current, so
 * nothing can be approved; a decline (or keeping the decline of an appeal) is still taken, so no request or appeal is
 * left waiting for good and the family can send a new one.
 * R3 (25 Dec 2026): an appeal can always be answered with "Keep the decline", whatever changed since the decline (the
 * family's address or members, the program): it gives nothing. To approve it, the program is chosen again first.
 * The same for a program archived meanwhile: it approves nothing, and its requests can be declined or matched to another.
 */
const declinable = (a: Authority, ev: { status: string; operation_ended: boolean } | null, stage: string) =>
  ev !== null && (ev.status !== 'needs_configuration' || ev.operation_ended || archived(a) || stage === 'appeal_under_review');
function decidable(stage: string, saved: { kind: string } | null) {
  return (stage === 'under_review' && !saved) || (stage === 'appeal_under_review' && saved?.kind === 'decline');
}
export async function detail(req: FastifyRequest, tx: RepositoryFactory, id: string, a?: Authority) {
  a ??= await authority(req, tx, id);
  const saved = (await tx.repo(C.reliefDecisions).findOne({ intake_id: id }))?.decision ?? null,
    manual = saved && !can(req.staffCtx!.person, 'sakuna', 'Relief & logistics', 'View relief notes') ? { ...saved, note: null } : saved,
    stage = effectiveStage(a.d.row, req.server.deps.clock.now()),
    open = decidable(stage, manual),
    ev = open ? await evaluate(req, tx, a) : null,
    // A make-up pack is offered when the allowance is what stops the pack (relief plan 4.6).
    makeUp = ev?.status === 'ineligible' && ev.allowance && !ev.allowance.can_get_now ? await evaluate(req, tx, a, true) : null;
  const cap = (allowed: boolean) => ({
    allowed,
    reasons: allowed
      ? []
      : [
          {
            code: 'MANUAL_DECISION_UNAVAILABLE',
            detail: 'Current Under review mapping is required; approval additionally requires an eligible binding',
          },
        ],
  });
  // Live test 24 Dec 2026 (G1.7): the same two checks as backToReview, so the portal offers "Take it off the waiting
  // list" only when the server will take it.
  const approver = can(req.staffCtx!.person, 'sakuna', 'Relief & logistics', 'Approve relief'),
    offList = {
      allowed: stage === 'waiting' && approver,
      reasons: [
        ...(stage === 'waiting'
          ? []
          : [{ code: 'DECISION_STAGE_REQUIRED', detail: 'Only a request on the waiting list can be taken off it' }]),
        ...(approver ? [] : [{ code: 'MISSING_ACTION', detail: 'Approve relief is needed to take a request off the waiting list' }]),
      ],
    };
  return S.Detail.parse({
    contract: S.DECISION,
    actor: a.p.actor,
    intake: { id, version: a.d.row.version, stage, need: a.d.row.need, family_label: a.d.detail.family.family_name },
    operation: { id: a.op.id, version: a.op.version, ...(ev ? { ended: ev.operation_ended } : {}) },
    applicable_assignment: a.p.assignment,
    identity: {
      status: a.d.identity.identity === 'verified_account' ? 'current' : 'needs_verification',
      source_label: 'Canonical resident household',
      fingerprint: a.d.identity.fingerprint,
      checked_at: a.server_time,
      reasons:
        a.d.identity.identity === 'verified_account'
          ? []
          : [{ code: 'IDENTITY_VERIFICATION_REQUIRED', detail: 'Current identity requires verification' }],
    },
    coverage: { scope: a.scope, generation: a.generation, status: a.gaps.length ? 'needs_verification' : 'current', gaps: a.gaps },
    mapping: a.op.mapping,
    evaluation: ev,
    // An archived program has no next pack to wait for, so the waiting list isn't offered either.
    allowance: ev && !archived(a) ? ev.allowance : null,
    make_up_evaluation: makeUp,
    manual_decision: manual,
    appeal: a.d.row.appeal
      ? { reason: a.d.row.appeal.reason, sent_at: a.d.row.appeal.sent_at, declined_at: a.d.row.appeal.declined_at }
      : null,
    capabilities: {
      approve: cap(open && ev?.status === 'eligible'),
      decline: cap(open && declinable(a, ev, stage)),
      back_to_review: offList,
    },
    stock_effect: 'none',
    server_time: a.server_time,
  });
}
export async function decide(req: FastifyRequest, tx: RepositoryFactory, id: string, b: z.infer<typeof S.Decide>) {
  const a = await authority(req, tx, id),
    cmd = await command(req, tx, a, b, S.DECISION, b.decision);
  if (cmd.prior) return S.DecisionOutcome.parse({ original: cmd.prior.original, current: await detail(req, tx, id, a) });
  const m = a.op.mapping,
    stage = effectiveStage(a.d.row, req.server.deps.clock.now()),
    earlier = await tx.repo(C.reliefDecisions).findOne({ intake_id: id });
  if (!decidable(stage, earlier?.decision ?? null))
    throw new AppError(409, 'DECISION_STAGE_REQUIRED', 'A single manual decision requires Under review');
  if (b.note && !can(req.staffCtx!.person, 'sakuna', 'Relief & logistics', 'View relief notes'))
    throw new AppError(403, 'RELIEF_NOTE_PERMISSION', 'Current View relief notes permission required for a private decision note');
  if (
    b.expected_intake_version !== a.d.row.version ||
    b.expected_operation_version !== a.op.version ||
    b.expected_mapping_version !== m.version ||
    b.expected_publication_id !== m.publication.id ||
    b.expected_rule_revision !== m.publication.revision ||
    b.expected_material_hash !== m.publication.material_hash ||
    b.expected_identity_fingerprint !== a.d.identity.fingerprint ||
    b.expected_coverage_generation !== a.generation ||
    b.expected_scope_version !== a.scope.version
  )
    throw new AppError(409, 'DECISION_CHANGED', 'Refresh the exact current decision basis');
  const makeUp = b.decision === 'approve' ? (b.make_up ?? null) : null;
  if (makeUp?.reason_code === 'other' && !makeUp.note)
    throw new AppError(400, 'VALIDATION_FAILED', 'Say why the family needs a make-up pack', { field: 'make_up.note' });
  const evaluation = await evaluate(req, tx, a, !!makeUp);
  if (evaluation.status === 'needs_configuration' && !(b.decision === 'decline' && declinable(a, evaluation, stage)))
    throw new AppError(
      409,
      'DECISION_CONFIGURATION_CHANGED',
      'A current active mapped publication and source configuration are required for either manual decision',
    );
  let claim: z.infer<typeof S.Claim> | null = null;
  const decisionId = req.server.deps.ids.uuid();
  if (b.decision === 'approve') {
    const line = b.lines[0];
    if (evaluation.status !== 'eligible' || !evaluation.binding || evaluation.binding !== b.evaluation_binding)
      throw new AppError(409, 'DECISION_BINDING_CHANGED', 'Obtain and use a current eligible evaluation binding');
    if (
      line.item_id !== m.line.item.id ||
      bodyHash(line.unit) !== bodyHash(m.line.item.unit) ||
      atoms(line.quantity, line.unit.precision) !== atoms(m.line.quantity, line.unit.precision)
    )
      throw new AppError(422, 'DECISION_LINE_CHANGED', 'Approve exactly the current mapped item, unit and quantity');
    if (!(await tx.repo(C.reliefCoverageScopes).findOne({ scope_key: a.key })))
      await tx
        .repo(C.reliefCoverageScopes)
        .insert({ id: a.scope.id, scope_key: a.key, scope: a.scope, membership_keys: a.membershipKeys, generation_sequence: 0 });
    // A refused make-up pack leaves its claim, cancelled, and a request has one claim: when the family appealed and is
    // approved after all (R3, 25 Dec 2026), that claim is taken up again. A second one could not be saved.
    const before = await tx.repo(C.reliefCoverageClaims).findOne({ intake_id: id }),
      cancelled = before?.claim.state === 'cancelled' ? before : null,
      claimId = cancelled?.id ?? req.server.deps.ids.uuid();
    claim = S.Claim.parse({
      id: claimId,
      version: (cancelled?.claim.version ?? 0) + 1,
      scope_id: a.scope.id,
      target: a.scope.target,
      program_key: m.program.key,
      cycle_id: m.cycle.id,
      item_id: line.item_id,
      unit: line.unit,
      quantity: line.quantity,
      state: 'approved',
      decision_id: decisionId,
      recorded_at: a.server_time,
      ...(makeUp ? { make_up: { reason_code: makeUp.reason_code, note: makeUp.note } } : {}),
    });
    const saved = { scope_id: a.scope.id, intake_id: id, program_key: m.program.key, claim, approved_head: headOf(a.d.identity) };
    if (cancelled) {
      await tx.repo(C.reliefCoverageClaims).update(cancelled.id, saved, cancelled.version);
      const links = await tx.repo(C.reliefCoverageClaimMembers).find({ where: { claim_id: claimId } });
      for (const link of links) await tx.repo(C.reliefCoverageClaimMembers).delete(link.id);
    } else await tx.repo(C.reliefCoverageClaims).insert({ id: claimId, ...saved });
    for (const member_key of a.membershipKeys)
      await tx
        .repo(C.reliefCoverageClaimMembers)
        .insert({ claim_id: claimId, member_key, program_key: m.program.key, cycle_id: m.cycle.id, item_id: line.item_id });
  }
  const decision = S.ManualDecision.parse({
    id: decisionId,
    version: 1,
    kind: b.decision,
    actor: a.p.actor,
    assignment_id: a.p.assignment.id,
    assignment_version: a.p.assignment.version,
    mapping_version: m.version,
    publication: m.publication,
    identity_fingerprint: a.d.identity.fingerprint,
    coverage_generation: a.generation,
    line: b.decision === 'approve' ? b.lines[0] : null,
    claim,
    citizen_reason: b.citizen_reason,
    note: b.note,
    supporting_reference: b.supporting_reference,
    recorded_at: a.server_time,
    ...(makeUp ? { make_up: { reason_code: makeUp.reason_code, note: makeUp.note, approval: null } } : {}),
  });
  // Relief plan 4.8: an appeal's decision replaces the decline it answers; the decline is kept beside it.
  if (earlier)
    await tx
      .repo(C.reliefDecisions)
      .update(earlier.id, { decision, earlier: [...(earlier.earlier ?? []), earlier.decision] }, earlier.version);
  else await tx.repo(C.reliefDecisions).insert({ id: decisionId, intake_id: id, decision });
  const row = await tx
      .repo(C.reliefIntakes)
      .update(id, { stage: makeUp ? 'make_up_pending' : b.decision === 'approve' ? 'approved' : 'declined' }, a.d.row.version),
    op = await tx.repo(C.reliefOperations).update(a.op.id, { mapping: m }, a.op.version);
  await tx.repo(C.reliefIntakeHistory).insert({
    intake_id: id,
    intake_version: row.version,
    stage: row.stage,
    recorded_at: a.server_time,
    actor_user_id: a.p.actor.user_id,
    acting_person_id: a.p.actor.person_id,
  });
  await advancePublicTracking(tx, id, a.d.row.version);
  // A make-up pack: whoever can be its second person hears that it waits for them (28 Dec 2026).
  if (makeUp)
    await tellNext(
      tx,
      await requestWaits(req, tx, id),
      { user_id: a.p.actor.user_id },
      {
        category: 'sakuna',
        level: 'info',
        title: 'A make-up pack waits for your approval',
        detail: `${row.program_label ?? 'Relief'}. A second person has to approve it before it can be handed out.`,
        link: `/sakuna/relief-and-logistics/needs/${id}`,
        link_label: 'Open the request',
        key: `relief-request:${id}:make-up:${row.version}`,
      },
    );
  // Resident case update (P1-MSW-03); on by owner ruling of 18 Nov 2026 (case-notice-rulings.ts). `program` names the request in the notice.
  // A make-up pack is told to the family once the second person approves it.
  if (!makeUp)
    await req.server.deps.events.emit(
      tx,
      {
        type: 'relief.tracking_changed',
        entity: 'relief_intake',
        entity_id: id,
        payload: { user_id: row.owner_user_id, intake_id: id, change: b.decision, program: row.program_label ?? '' },
      },
      { actor_user_id: a.p.actor.user_id, request_id: req.id },
    );
  const original = S.DecisionOriginal.parse({
    namespace: S.DECISION,
    kind: b.decision,
    client_uuid: b.client_uuid,
    attempt_id: b.attempt_id,
    actor_user_id: a.p.actor.user_id,
    acting_person_id: a.p.actor.person_id,
    intake_id: id,
    before_intake_version: a.d.row.version,
    intake_version: row.version,
    before_operation_version: a.op.version,
    operation_version: op.version,
    decision_id: decision.id,
    decision_version: decision.version,
    claim_id: claim?.id ?? null,
    claim_version: claim?.version ?? null,
    recorded_at: a.server_time,
  });
  await remember(req, tx, a, b, S.DECISION, b.decision, cmd.digest, original);
  return S.DecisionOutcome.parse({ original, current: await detail(req, tx, id) });
}

/**
 * Relief plan 4.5 (owner's decision D1, 18 Dec 2026): a family that can't get its next pack yet is put on the waiting
 * list instead of being declined. The request reads Waiting until its next pack date, then goes back to review by
 * itself (`effectiveStage`), on the earlier day once the family is in an evacuation center (`withWaitingDay`). Only when
 * the allowance says "not yet": a pending pack or a used-up operation is decided.
 */
export async function waitingList(req: FastifyRequest, tx: RepositoryFactory, id: string, b: z.infer<typeof S.WaitingList>) {
  const a = await authority(req, tx, id);
  if (!can(req.staffCtx!.person, 'sakuna', 'Relief & logistics', 'Approve relief'))
    throw new AppError(403, 'MISSING_ACTION', 'Approve relief is needed to put a request on the waiting list', {
      action: 'Approve relief',
    });
  if (
    effectiveStage(a.d.row, req.server.deps.clock.now()) !== 'under_review' ||
    (await tx.repo(C.reliefDecisions).findOne({ intake_id: id }))
  )
    throw new AppError(409, 'DECISION_STAGE_REQUIRED', 'Only a request under review can go on the waiting list');
  if (b.expected_intake_version !== a.d.row.version) throw new AppError(409, 'DECISION_CHANGED', 'Refresh the request first');
  // The family is told a date for its next pack: not from a program that was archived.
  await program(req, tx, a.op.mapping.program.key, 'relief');
  const ev = await evaluate(req, tx, a),
    next = ev.allowance?.reason_code === 'RELIEF_NOT_YET_ELIGIBLE' ? ev.allowance.next_pack_date : null;
  if (!next)
    throw new AppError(409, 'RELIEF_WAITING_NOT_NEEDED', 'This family can get a pack now, or the request must be decided', {
      reason: ev.allowance?.reason_code ?? null,
    });
  const at = a.server_time,
    row = await tx
      .repo(C.reliefIntakes)
      .update(id, { stage: 'waiting', eligible_from: next, eligible_days: ev.allowance?.next_pack_days ?? null }, a.d.row.version);
  await tx.repo(C.reliefIntakeHistory).insert({
    intake_id: id,
    intake_version: row.version,
    stage: 'waiting',
    recorded_at: at,
    actor_user_id: a.p.actor.user_id,
    acting_person_id: a.p.actor.person_id,
  });
  await advancePublicTracking(tx, id, a.d.row.version);
  await appendAudit(tx, req, {
    action: 'relief_decision.waiting_list',
    entity: 'relief_intake',
    entity_id: id,
    after: { stage: 'waiting', eligible_from: next, intake_version: row.version, note: b.note ? 'recorded' : null },
  });
  await req.server.deps.events.emit(
    tx,
    {
      type: 'relief.tracking_changed',
      entity: 'relief_intake',
      entity_id: id,
      payload: { user_id: row.owner_user_id, intake_id: id, change: 'waiting', program: row.program_label ?? '', date: next },
    },
    { actor_user_id: a.p.actor.user_id, request_id: req.id },
  );
  return S.WaitingOutcome.parse({
    contract: S.DECISION,
    intake_id: id,
    intake_version: row.version,
    stage: 'waiting',
    eligible_from: next,
    recorded_at: at,
  });
}

/**
 * Live test 24 Dec 2026 (G1.7): a family put on the waiting list by mistake, or whose need changed (food spoiled), had to
 * wait until its next pack date: no decision takes a waiting request. Staff with Approve relief, as for putting it on the
 * list, now take it off the list: it goes back to review at once, where it is approved (a make-up pack when the allowance
 * still says not yet) or declined as any other. Same checks and records as the waiting list.
 */
export async function backToReview(req: FastifyRequest, tx: RepositoryFactory, id: string, b: z.infer<typeof S.WaitingList>) {
  const a = await authority(req, tx, id);
  if (!can(req.staffCtx!.person, 'sakuna', 'Relief & logistics', 'Approve relief'))
    throw new AppError(403, 'MISSING_ACTION', 'Approve relief is needed to take a request off the waiting list', {
      action: 'Approve relief',
    });
  if (effectiveStage(a.d.row, req.server.deps.clock.now()) !== 'waiting')
    throw new AppError(409, 'DECISION_STAGE_REQUIRED', 'Only a request on the waiting list can be taken off it');
  if (b.expected_intake_version !== a.d.row.version) throw new AppError(409, 'DECISION_CHANGED', 'Refresh the request first');
  const at = a.server_time,
    row = await tx.repo(C.reliefIntakes).update(id, { stage: 'under_review', eligible_from: null, eligible_days: null }, a.d.row.version);
  await tx.repo(C.reliefIntakeHistory).insert({
    intake_id: id,
    intake_version: row.version,
    stage: 'under_review',
    recorded_at: at,
    actor_user_id: a.p.actor.user_id,
    acting_person_id: a.p.actor.person_id,
  });
  await advancePublicTracking(tx, id, a.d.row.version);
  await appendAudit(tx, req, {
    action: 'relief_decision.waiting_list_removed',
    entity: 'relief_intake',
    entity_id: id,
    before: { stage: 'waiting', eligible_from: a.d.row.eligible_from ?? null },
    after: { stage: 'under_review', intake_version: row.version, note: b.note ? 'recorded' : null },
  });
  return S.BackToReviewOutcome.parse({
    contract: S.DECISION,
    intake_id: id,
    intake_version: row.version,
    stage: 'under_review',
    recorded_at: at,
  });
}

/**
 * Who may see the family's stays in a center, as the decision asks (authority.ts): an evacuation office of each stay, and its
 * barangay. Every office's stays for a Super Admin. A family that can't be read is refused by the decision itself, for everybody.
 */
async function seesStays(tx: RepositoryFactory, family_id: string, headOnly: boolean): Promise<(p: Person) => boolean> {
  try {
    const family = await canonicalFamily(tx, family_id),
      members = headOnly ? family.member_ids.slice(0, 1) : family.member_ids,
      { keys } = await recipientAliases(
        tx,
        members.map((id) => family.member_keys[id]!),
      ),
      ids = await evacuationRecords(tx, keys, family_id);
    if (!ids.length) return () => true;
    const stays = await tx.repo(C.evacuationFamilies).find({ in: { id: ids } }),
      places = new Map(
        (await tx.repo(C.barangays).find({ in: { id: [...new Set(stays.map((s) => s.barangay_id))] } })).map((b) => [b.id, b.name]),
      ),
      offices = new Map((await tx.repo(C.evacuationAccess).find({})).map((a) => [a.person_id, a.office_ids]));
    return (p) =>
      stays.every(
        (s) => inScope(p, 'sakuna', places.get(s.barangay_id) ?? '') && (p.superAdmin || !!offices.get(p.id)?.includes(s.office_id)),
      );
  } catch (e) {
    if (e instanceof AppError) return () => true;
    throw e;
  }
}
/** Who decides this request now: whoever approves relief for its program, and for a make-up pack a second person with that right. */
export async function requestWaits(req: FastifyRequest, tx: RepositoryFactory, id: string): Promise<Waits> {
  const row = await tx.repo(C.reliefIntakes).require(id),
    op = await tx.repo(C.reliefOperations).findOne({ intake_id: id }),
    stage = effectiveStage(row, req.server.deps.clock.now()),
    makeUp = stage === 'make_up_pending',
    asked = makeUp ? (await tx.repo(C.reliefDecisions).findOne({ intake_id: id }))?.decision.actor.user_id : undefined,
    svc = op ? await tx.repo(C.services).findOne({ kind: 'tulong', key: op.mapping.program.key }) : null,
    def = svc ? await liveDefinition(tx, svc) : null,
    office = def ? await resolveOfficeLabel(tx, def.office) : null,
    barangay = await tx.repo(C.barangays).require((await tx.repo(C.families).require(row.family_id)).barangay_id),
    actions = makeUp ? ['Approve relief', 'Approve make-up packs'] : ['Approve relief'],
    decides = await reliefDeciders(tx, op?.mapping.program.key ?? row.program_key, office?.id ?? null, actions),
    rule = op ? await tx.repo(C.reliefRulePublications).get(op.mapping.publication.id) : null,
    sees = await seesStays(tx, row.family_id, rule?.material.material.coverage.unit === 'canonical_person');
  return {
    waiting: ['requested', 'under_review', 'make_up_pending', 'appeal_under_review'].includes(stage),
    needs: { item: 'Relief & logistics', action: actions.at(-1)! },
    may: (p) => decides(p) && inScope(p, 'sakuna', barangay.name) && sees(p),
    did: (m) => m.user_id === asked,
  };
}
/**
 * Relief plan 4.6 (owner's decision D6, 18 Dec 2026): a make-up pack is handed out only after a second person approves
 * it, with Approve make-up packs; never the person who asked for it. Refusing it declines the request with a reason
 * the family reads (and may appeal).
 */
export async function makeUpApproval(req: FastifyRequest, tx: RepositoryFactory, id: string, b: z.infer<typeof S.MakeUpApproval>) {
  const a = await authority(req, tx, id);
  if (!can(req.staffCtx!.person, 'sakuna', 'Relief & logistics', 'Approve make-up packs'))
    throw new AppError(403, 'MISSING_ACTION', 'Approve make-up packs is needed', { action: 'Approve make-up packs' });
  const saved = await tx.repo(C.reliefDecisions).findOne({ intake_id: id });
  if (a.d.row.stage !== 'make_up_pending' || !saved?.decision.make_up || saved.decision.make_up.approval)
    throw new AppError(409, 'DECISION_STAGE_REQUIRED', 'Only a make-up pack waiting for its second approval can be decided here');
  if (b.expected_intake_version !== a.d.row.version) throw new AppError(409, 'DECISION_CHANGED', 'Refresh the request first');
  if (saved.decision.actor.user_id === a.p.actor.user_id)
    throw new AppError(403, 'RELIEF_MAKEUP_SELF_APPROVAL', 'A second person must approve the make-up pack');
  if (!b.approve && !b.reason) throw new AppError(400, 'VALIDATION_FAILED', 'Say why the make-up pack is refused', { field: 'reason' });
  // A pack of an archived program could never be handed out: it can only be refused.
  if (b.approve && archived(a))
    throw new AppError(
      409,
      'RELIEF_PROGRAM_ARCHIVED',
      "This program was archived, so the pack can't be handed out. Refuse it with a reason, or restore the program first.",
    );
  const at = a.server_time,
    claim = saved.decision.claim ? await tx.repo(C.reliefCoverageClaims).findOne({ intake_id: id }) : null;
  const approval = { actor: a.p.actor, recorded_at: at };
  if (b.approve) {
    await tx
      .repo(C.reliefDecisions)
      .update(saved.id, { decision: { ...saved.decision, make_up: { ...saved.decision.make_up, approval } } }, saved.version);
  } else {
    if (claim) await tx.repo(C.reliefCoverageClaims).update(claim.id, { claim: { ...claim.claim, state: 'cancelled' } }, claim.version);
    await tx.repo(C.reliefDecisions).update(
      saved.id,
      {
        decision: {
          ...saved.decision,
          kind: 'decline',
          line: null,
          claim: null,
          citizen_reason: b.reason,
          actor: a.p.actor,
          recorded_at: at,
        },
        earlier: [...(saved.earlier ?? []), { ...saved.decision, make_up: { ...saved.decision.make_up, approval } }],
      },
      saved.version,
    );
  }
  const stage = b.approve ? 'approved' : 'declined',
    row = await tx.repo(C.reliefIntakes).update(id, { stage }, a.d.row.version);
  await tx.repo(C.reliefIntakeHistory).insert({
    intake_id: id,
    intake_version: row.version,
    stage,
    recorded_at: at,
    actor_user_id: a.p.actor.user_id,
    acting_person_id: a.p.actor.person_id,
  });
  await advancePublicTracking(tx, id, a.d.row.version);
  await appendAudit(tx, req, {
    action: b.approve ? 'relief_decision.make_up_approved' : 'relief_decision.make_up_refused',
    entity: 'relief_intake',
    entity_id: id,
    after: { stage, intake_version: row.version, reason_code: saved.decision.make_up.reason_code },
  });
  await req.server.deps.events.emit(
    tx,
    {
      type: 'relief.tracking_changed',
      entity: 'relief_intake',
      entity_id: id,
      payload: { user_id: row.owner_user_id, intake_id: id, change: b.approve ? 'approve' : 'decline', program: row.program_label ?? '' },
    },
    { actor_user_id: a.p.actor.user_id, request_id: req.id },
  );
  return detail(req, tx, id);
}
