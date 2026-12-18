import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { bodyHash } from '../relief-intake/service.ts';
import { ineligibleReason } from '../catalog/portal/service-def.ts';
import { applyOverride, windowReason } from '../tulong/windows.ts';
import { ageOn } from '../residents/profile.ts';
import { manilaDate } from '../../lib/time.ts';
import { atoms } from '../relief/quantity.ts';
import { Evaluation } from '../relief-rules/schemas.ts';
import { can } from '../access/engine.ts';
import { advancePublicTracking } from '../relief-intake/tracking.ts';
import { effectiveStage } from '../relief-intake/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { authority, bounded } from './authority.ts';
import { operationOpen, publicationHolds } from '../relief-rules/holds.ts';
import { allowanceFor, type AllowanceResult } from './allowance.ts';
import { command, remember } from './service.ts';
import * as S from './schemas.ts';

type Authority = Awaited<ReturnType<typeof authority>>;
async function evaluate(req: FastifyRequest, tx: RepositoryFactory, a: Authority) {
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
  const programmeClaims = await tx.repo(C.reliefCoverageClaims).find({ where: { program_key: m.program.key }, limit: 501 });
  bounded(programmeClaims.length);
  const statuses = await tx.repo(C.requests).countBy('status', { where: { service_key: m.program.key } }),
    existing =
      Object.entries(statuses).reduce((n, [status, count]) => n + (['Cancelled', 'Rejected'].includes(status) ? 0 : count), 0) +
      programmeClaims.filter((r) => r.claim.state !== 'cancelled').length;
  const closed = windowReason(def, a.p.window, manilaDate(at), existing);
  if (closed) reasons.push({ code: 'PROGRAMME_WINDOW_CLOSED', detail: closed });
  const recipientClaims = await tx
    .repo(C.reliefCoverageClaimMembers)
    .find({ where: { program_key: m.program.key }, in: { member_key: a.membershipKeys }, limit: 501 });
  bounded(recipientClaims.length);
  const recipientClaimIds = new Set(recipientClaims.map((r) => r.claim_id));
  if (
    programmeClaims.some(
      (r) =>
        recipientClaimIds.has(r.id) &&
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
    item.version === m.line.item.version &&
    operationOpen(cycle, at.toISOString()) &&
    item.active &&
    a.policy.eligibility.service_version === a.p.svc.published_version &&
    a.policy.eligibility.window_version === (a.p.window?.version ?? 0) &&
    m.eligibility.source_hash === bodyHash({ definition: a.p.def, window: a.p.window }) &&
    m.identity_fingerprint === a.d.identity.fingerprint;
  const sourceCurrent =
    [cycle, item].every((r) => Date.parse(r.provenance.checked_at) <= at.getTime() && Date.parse(r.provenance.expires_at) > at.getTime()) &&
    at.getTime() >= Date.parse(cycle.opens_at) &&
    at.getTime() <= Date.parse(cycle.closes_at);
  if (!current || !sourceCurrent)
    reasons.push({ code: 'MAPPING_OR_PUBLICATION_CHANGED', detail: 'Map a current active publication, cycle, unit and recipient' });
  const quantities = new Map<string, bigint>();
  for (const e of a.entries.filter((e) => e.state === 'current' && bodyHash(e.unit) === bodyHash(m.line.item.unit))) {
    const n = atoms(e.quantity, e.unit.precision);
    quantities.set(e.assistance_key, n > (quantities.get(e.assistance_key) ?? 0n) ? n : quantities.get(e.assistance_key)!);
  }
  let consumed = [...quantities.values()].reduce((x, y) => x + y, 0n);
  for (const row of a.claims)
    if (row.claim.state !== 'cancelled' && bodyHash(row.claim.unit) === bodyHash(m.line.item.unit))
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
    if (allowance.reason_code !== 'OK' && allowance.reason_code !== 'RELIEF_OPERATION_CLOSED')
      reasons.push({ code: allowance.reason_code, detail: 'The family allowance does not allow another pack yet' });
    const extra = allowance.extra_amount ? atoms(allowance.extra_amount, item.precision) : 0n;
    if (quantity > maximum + extra)
      reasons.push({ code: 'COVERAGE_ALREADY_ALLOCATED', detail: 'The amount is more than the allowance gives this family' });
  } else if ((a.policy.coverage.repeat === 'once_per_cycle' && consumed > 0n) || consumed + quantity > maximum)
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
  const validUntil = new Date(
    Math.min(
      Date.parse(cycle.closes_at),
      Date.parse(cycle.provenance.expires_at),
      Date.parse(item.provenance.expires_at),
      (Math.floor(at.getTime() / 60000) + 1) * 60000,
    ),
  ).toISOString();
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
          programmeClaims,
          window: a.p.window,
          active,
          cycle,
          item,
          valid_until: validUntil,
        })
      : null;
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
    { allowance },
  );
}
export async function detail(req: FastifyRequest, tx: RepositoryFactory, id: string, a?: Authority) {
  a ??= await authority(req, tx, id);
  const saved = (await tx.repo(C.reliefDecisions).findOne({ intake_id: id }))?.decision ?? null,
    manual = saved && !can(req.staffCtx!.person, 'sakuna', 'Relief & logistics', 'View relief notes') ? { ...saved, note: null } : saved,
    stage = effectiveStage(a.d.row, req.server.deps.clock.now()),
    ev = stage === 'under_review' ? await evaluate(req, tx, a) : null;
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
  return S.Detail.parse({
    contract: S.DECISION,
    actor: a.p.actor,
    intake: { id, version: a.d.row.version, stage, need: a.d.row.need, family_label: a.d.detail.family.family_name },
    operation: { id: a.op.id, version: a.op.version },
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
    allowance: ev?.allowance ?? null,
    manual_decision: manual,
    capabilities: {
      approve: cap(!manual && stage === 'under_review' && ev?.status === 'eligible'),
      decline: cap(!manual && stage === 'under_review' && ev !== null && ev.status !== 'needs_configuration'),
    },
    stock_effect: 'none',
    server_time: a.server_time,
  });
}
export async function decide(req: FastifyRequest, tx: RepositoryFactory, id: string, b: z.infer<typeof S.Decide>) {
  const a = await authority(req, tx, id),
    cmd = await command(req, tx, a, b, S.DECISION, b.decision);
  if (cmd.prior) return S.DecisionOutcome.parse({ original: cmd.prior.original, current: await detail(req, tx, id, a) });
  const m = a.op.mapping;
  if (
    effectiveStage(a.d.row, req.server.deps.clock.now()) !== 'under_review' ||
    (await tx.repo(C.reliefDecisions).findOne({ intake_id: id }))
  )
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
  const evaluation = await evaluate(req, tx, a);
  if (evaluation.status === 'needs_configuration')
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
    const claimId = req.server.deps.ids.uuid();
    claim = S.Claim.parse({
      id: claimId,
      version: 1,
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
    });
    await tx.repo(C.reliefCoverageClaims).insert({ id: claimId, scope_id: a.scope.id, intake_id: id, program_key: m.program.key, claim });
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
  });
  await tx.repo(C.reliefDecisions).insert({ id: decisionId, intake_id: id, decision });
  const row = await tx.repo(C.reliefIntakes).update(id, { stage: b.decision === 'approve' ? 'approved' : 'declined' }, a.d.row.version),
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
  // Resident case update (P1-MSW-03); on by owner ruling of 18 Nov 2026 (case-notice-rulings.ts). `program` names the request in the notice.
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
 * itself (`effectiveStage`). Only when the allowance says "not yet": a pending pack or a used-up operation is decided.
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
  const ev = await evaluate(req, tx, a),
    next = ev.allowance?.reason_code === 'RELIEF_NOT_YET_ELIGIBLE' ? ev.allowance.next_pack_date : null;
  if (!next)
    throw new AppError(409, 'RELIEF_WAITING_NOT_NEEDED', 'This family can get a pack now, or the request must be decided', {
      reason: ev.allowance?.reason_code ?? null,
    });
  const at = a.server_time,
    row = await tx.repo(C.reliefIntakes).update(id, { stage: 'waiting', eligible_from: next }, a.d.row.version);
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
