import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { pageAfterId } from '../../lib/pagination.ts';
import { can, canOpenSub, inScope } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import type { Person } from '../access/portal/types.ts';
import { activeStaff, notifyStaff } from '../staff-notices/service.ts';
import { assertCan, assertSub, loadPerson } from '../access/service.ts';
import { findTarget, giveView } from '../access/admin.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { item as profileItem } from '../centres/service.ts';
import { item as configurationItem } from '../centre-config/service.ts';
import { hash } from '../damage/service.ts';
import { fullName } from '../../lib/format-name.ts';
import {
  access,
  centreScope,
  savedScope,
  openingBasis,
  blockers,
  unmetNeeds,
  bounded,
  counterData,
  counterMatches,
  item,
  type Context,
} from './basis.ts';
import { approvalHolds, standing } from './in-force.ts';
import {
  Receipt,
  type ReceiptType,
  type DeclarationType,
  type BasisType,
  type SaveBody,
  type SubmitBody,
  type DecideBody,
  type AssignBody,
  type TeamBody,
} from './schemas.ts';
const time = (req: FastifyRequest) => req.server.deps.clock.now().toISOString();
const fail = (code: string, message: string) => new AppError(409, code, message);
const permitted = (ctx: Context, a: string) => can(ctx.person, 'sakuna', item, a);
async function assignment(tx: RepositoryFactory, ctx: Context, id: string) {
  return tx.repo(C.readinessAssignments).findOne({ centre_id: id, person_id: ctx.person.id });
}
async function requireRole(req: FastifyRequest, tx: RepositoryFactory, id: string, action: string, kind: 'prepare' | 'approve' | 'assign') {
  const ctx = await access(req, tx, action, true);
  const centre = await centreScope(tx, ctx, id);
  if (!centre.managed_profile || !centre.profile_state) throw new AppError(404, 'READINESS_MANAGED_REQUIRED', 'Managed center required');
  if (kind === 'assign') {
    assertSub(ctx.person, 'access', 'Permissions');
    assertCan(ctx.person, 'access', 'Permissions', 'View');
    if (!can(ctx.person, 'access', 'Permissions', 'Grant') && !can(ctx.person, 'access', 'Permissions', 'Revoke'))
      assertCan(ctx.person, 'access', 'Permissions', 'Grant');
    return ctx;
  }
  assertCan(ctx.person, 'sakuna', item, 'View readiness private');
  const a = await assignment(tx, ctx, id);
  if (!a || (kind === 'prepare' && !a.manager && !a.mdrrmo) || (kind === 'approve' && !a.mdrrmo))
    throw new AppError(
      403,
      'READINESS_ASSIGNMENT_REQUIRED',
      'Current explicit center assignment required; role labels and administrator status confer none',
    );
  if (a.mdrrmo && (kind === 'approve' || !a.manager)) {
    const office = await tx.repo(C.offices).require(a.mdrrmo_office_id!);
    if (office.key !== 'mdrrmo') throw new AppError(403, 'READINESS_DESIGNATION_CHANGED', 'Current designated MDRRMO office required');
  }
  return ctx;
}
async function historyScope(tx: RepositoryFactory, ctx: Context, id: string, row?: DeclarationType | null) {
  if (row) await savedScope(tx, ctx, row.material_basis);
  const rows = await tx.repo(C.readinessHistory).find({ where: { centre_id: id }, limit: 501 });
  bounded(rows.length);
  for (const h of rows) await savedScope(tx, ctx, h.snapshot.material_basis);
  return rows;
}
/** Names beside `basis`, not in it: the basis is hashed into the approval, so a renamed family would undo it. */
async function familiesInside(tx: RepositoryFactory, basis: BasisType | null) {
  const inside = new Map((basis?.present ?? []).map((p) => [p.family_id, p.aggregate_id]));
  if (!inside.size) return [];
  const ids = [...inside.keys()],
    families = await tx.repo(C.families).find({ in: { id: ids } });
  const [registered, heads, members] = await Promise.all([
    tx.repo(C.evacuationFamilies).find({ in: { family_id: ids } }),
    tx
      .repo(C.individuals)
      .project({ in: { id: families.map((f) => f.head_individual_id) } }, ['id', 'first_name', 'middle_name', 'last_name', 'suffix']),
    tx.repo(C.familyMembers).project({ in: { family_id: ids } }, ['id', 'family_id', 'full_name']),
  ]);
  return families.map((f) => {
    const people = [
      ...heads.filter((h) => h.id === f.head_individual_id).map((h) => ({ id: h.id, name: fullName(h) })),
      ...members.filter((m) => m.family_id === f.id).map((m) => ({ id: m.id, name: m.full_name })),
    ];
    // Whoever is at a center, on the way to one or expected at one can't be checked in: the arrival's own rule.
    const state = registered.find((r) => r.family_id === f.id)?.state,
      placed = new Set([
        ...(state?.stays ?? []).filter((s) => s.state !== 'departed').map((s) => s.member_id),
        ...(state?.transfers ?? []).filter((t) => ['reserved', 'in_transit'].includes(t.state)).flatMap((t) => t.member_ids),
      ]);
    return {
      aggregate_id: inside.get(f.id)!,
      family_id: f.id,
      family_name: f.family_name,
      members: people.length,
      not_checked_in: people.filter((p) => !placed.has(p.id)).map((p) => p.name),
    };
  });
}
/**
 * Whether what was sent for approval still stands: its own facts, and the center's profile and setup. Who is inside, their
 * needs and the count are not part of it. People keep leaving a center in use while it waits, and all of that is checked
 * again on whoever is inside when it is approved (25 Dec 2026).
 */
function sentStands(d: Pick<DeclarationType, 'material' | 'material_basis' | 'submission'>, basis: BasisType) {
  return d.material_basis.source_hash === basis.source_hash && d.submission?.material_hash === hash(d.material);
}
export async function view(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const ctx = await access(req, tx),
    c = await centreScope(tx, ctx, id);
  if (!c.managed_profile || !c.profile_state) throw new AppError(404, 'READINESS_MANAGED_REQUIRED', 'Managed center required');
  const a = await assignment(tx, ctx, id),
    d = await tx.repo(C.readinessDeclarations).findOne({ centre_id: id }),
    counter = await tx.repo(C.readinessCounters).findOne({ centre_id: id }),
    privateView = permitted(ctx, 'View readiness private');
  const designation = !!a?.mdrrmo && !!a.mdrrmo_office_id && (await tx.repo(C.offices).get(a.mdrrmo_office_id))?.key === 'mdrrmo';
  if (privateView) await historyScope(tx, ctx, id, d);
  let basis: BasisType | null = null;
  const reasons: string[] = [];
  if (privateView) {
    try {
      basis = await openingBasis(req, tx, ctx, id);
    } catch (e) {
      if (e instanceof AppError && [409, 503].includes(e.statusCode)) reasons.push(e.code);
      else throw e;
    }
  } else reasons.push('READINESS_PRIVATE_REQUIRED');
  // The approval in force, which a newer version that waits doesn't end (28 Dec 2026, in-force.ts). What a draft or a sent
  // version still lacks is said apart from it: that closes nothing.
  const force = basis && (await standing(req, tx, basis, d)),
    newer_reasons = d && basis && d.state !== 'approved' ? await blockers(req, tx, basis, d.material) : null;
  if (basis && force) {
    if (force.ended && d?.state !== 'approved') reasons.push('EXPLICIT_MDRRMO_APPROVAL_REQUIRED');
    reasons.push(...force.reasons);
    if (!counter || counter.generation !== force.approval.decision.opening_generation) reasons.push('OPENING_GENERATION_CHANGED');
    if (counter && !counterMatches(counter, basis)) reasons.push('CANONICAL_COUNTER_RECONCILIATION_REQUIRED');
  } else if (basis) reasons.push('EXPLICIT_MDRRMO_APPROVAL_REQUIRED', ...(newer_reasons ?? []));
  // Its records can't be read, or this person isn't shown them. The latter still learn whether check-in goes by an approval: open
  // behind a version that waits, and not open once the approval has ended, without being told why.
  else if (privateView ? d?.state !== 'approved' : !(await approvalHolds(req, tx, c, d, counter)))
    reasons.push('EXPLICIT_MDRRMO_APPROVAL_REQUIRED');
  // Not current either when the profile was edited after the setup was linked to it: nothing can be read until it follows.
  let submission_current: boolean | null = null;
  if (d?.state === 'submitted' && basis) submission_current = sentStands(d, basis);
  else if (d?.state === 'submitted' && reasons.includes('READINESS_SOURCE_CHANGED')) submission_current = false;
  const available = reasons.length === 0;
  const assign =
    can(ctx.person, 'access', 'Permissions', 'View') &&
    (can(ctx.person, 'access', 'Permissions', 'Grant') || can(ctx.person, 'access', 'Permissions', 'Revoke'));
  return {
    contract: 'S05-READINESS-1' as const,
    centre: {
      id: c.id,
      name: c.profile_state.profile.name,
      profile_revision: c.profile_state.content_revision,
      configuration_id: (await tx.repo(C.centreConfigurations).findOne({ centre_id: id }))?.id ?? null,
    },
    actor: { user_id: ctx.user.id, person_id: ctx.person.id, viewing_as: !!ctx.viewingAs },
    assignment: a,
    capabilities: {
      prepare: !ctx.viewingAs && privateView && !!(a?.manager || designation) && permitted(ctx, 'Prepare centre readiness'),
      submit: !ctx.viewingAs && privateView && !!(a?.manager || designation) && permitted(ctx, 'Submit centre readiness'),
      approve: !ctx.viewingAs && privateView && designation && permitted(ctx, 'Approve centre readiness'),
      view_private: privateView,
      view_history: permitted(ctx, 'View readiness history'),
      assign: !ctx.viewingAs && assign,
    },
    basis,
    families_inside: await familiesInside(tx, basis),
    declaration: d
      ? {
          ...d,
          material: privateView ? d.material : null,
          material_basis: privateView ? d.material_basis : null,
          submission: privateView ? d.submission : null,
          decision: privateView ? d.decision : null,
        }
      : null,
    submission_current,
    in_force:
      basis && force
        ? {
            approved_at: force.approval.decision.recorded_at,
            expires: force.material.expires,
            centre_limit: force.material.centre_limit,
            rooms: force.material.rooms.map((r) => ({
              room_id: r.room_id,
              name: force.approval.material_basis.rooms.find((x) => x.room_id === r.room_id)?.name ?? '',
              limit: r.limit,
              usable: r.ready === 'yes',
              accessible: r.accessible,
              medical: r.medical,
              assisted: r.assisted,
            })),
          }
        : null,
    newer_reasons,
    counter: privateView ? counter : null,
    applicability: {
      available,
      reasons: [...new Set(reasons)],
      attention: d && basis ? unmetNeeds(basis, force?.material ?? d.material) : [],
      source_authority: available ? ('approved_current' as const) : ('unavailable' as const),
      physical_execution: available ? ('arrival_only' as const) : ('unavailable' as const),
    },
    server_time: time(req),
  };
}
/**
 * The managed centers assigned to the caller. With `everyForLgu`, staff with LGU-wide Sakuna scope get every managed
 * center: the readiness list, the command overview and the reports, so all of them show the same figures (owner, 1 Dec
 * 2026; the dashboards apply the same rule themselves).
 */
export async function centres(
  req: FastifyRequest,
  tx: RepositoryFactory,
  q: { limit: number; cursor?: string; query?: string },
  everyForLgu = false,
) {
  const ctx = await access(req, tx),
    rows = await tx.repo(C.readinessAssignments).find({ where: { person_id: ctx.person.id }, limit: 501 });
  bounded(rows.length);
  const ids = new Set(rows.filter((a) => a.manager || a.mdrrmo).map((a) => a.centre_id));
  // Sakuna review (23 Dec 2026): on the readiness list, staff with LGU-wide Sakuna scope (inScope with no barangay is
  // true only for them) see every managed center, so they can open its readiness. Acting still needs an assignment.
  if (everyForLgu && inScope(ctx.person, 'sakuna', null)) {
    const all = await tx.repo(C.evacuationCentres).find({ where: { managed_profile: true }, limit: 501 });
    bounded(all.length);
    for (const c of all) ids.add(c.id);
  }
  const items = [];
  for (const id of ids) {
    let c;
    try {
      c = await centreScope(tx, ctx, id);
    } catch (e) {
      if (e instanceof AppError && e.statusCode === 403) continue;
      throw e;
    }
    if (!c.managed_profile || !c.profile_state) continue;
    if (q.query && !c.profile_state.profile.name.toLowerCase().includes(q.query.trim().toLowerCase())) continue;
    items.push({ id: c.id, name: c.profile_state.profile.name, barangay: c.barangay, profile_revision: c.profile_state.content_revision });
  }
  items.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return pageAfterId(
    items,
    q.cursor,
    q.limit,
    hash({ user: ctx.user.id, person: ctx.person.id, scope: ctx.person.scope, query: q.query ?? '' }) + ':',
  );
}
async function existing(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  id: string,
  uuid: string,
  kind: ReceiptType['kind'],
  payload: unknown,
) {
  const digest = hash({ path: req.routeOptions.url, params: req.params, actor: ctx.person.id, payload }),
    prior = await tx.repo(C.readinessCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid });
  if (prior && (prior.digest !== digest || prior.kind !== kind || prior.centre_id !== id || prior.acting_person_id !== ctx.person.id))
    throw fail('IDEMPOTENCY_CONFLICT', 'UUID is bound to another readiness command/body/resource');
  return { digest, prior };
}
async function remember(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  id: string,
  uuid: string,
  digest: string,
  kind: ReceiptType['kind'],
  requiredActions: string[],
  requiredRole: 'prepare' | 'approve' | 'assign',
  target: string | null = null,
) {
  const d = await tx.repo(C.readinessDeclarations).findOne({ centre_id: id }),
    counter = await tx.repo(C.readinessCounters).findOne({ centre_id: id }),
    a = target ? await tx.repo(C.readinessAssignments).findOne({ centre_id: id, person_id: target }) : null;
  const original = Receipt.parse({
    namespace: 'S05-READINESS-1',
    client_uuid: uuid,
    kind,
    centre_id: id,
    declaration_id: d?.id ?? null,
    declaration_version: d?.version ?? 0,
    material_version: d?.material_version ?? 0,
    assignment_target: target,
    assignment_version: a?.version ?? 0,
    decision_id: kind === 'decision' ? (d?.decision?.id ?? null) : null,
    opening_generation: counter?.generation ?? 0,
    counter_version: counter?.version ?? 0,
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    recorded_at: time(req),
  });
  await tx.repo(C.readinessCommands).insert({
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    client_uuid: uuid,
    centre_id: id,
    kind,
    digest,
    required_actions: requiredActions,
    required_role: requiredRole,
    result: original,
  });
  return { original, current: await view(req, tx, id) };
}
async function event(req: FastifyRequest, tx: RepositoryFactory, ctx: Context, row: DeclarationType, action: string) {
  bounded((await tx.repo(C.readinessHistory).count({ centre_id: row.centre_id })) + 1);
  await tx
    .repo(C.readinessHistory)
    .insert({ centre_id: row.centre_id, action, actor_user_id: ctx.user.id, acting_person_id: ctx.person.id, snapshot: row });
  await appendAudit(tx, req, {
    action: 'readiness.' + action,
    entity: 'centre_readiness',
    entity_id: row.centre_id,
    after: {
      declaration_id: row.id,
      version: row.version,
      material_version: row.material_version,
      state: row.state,
      decision_id: row.decision?.id ?? null,
    },
  });
}
function check(row: DeclarationType | null, version: number, material: number) {
  if (row) {
    assertVersion('centre_readiness', row, version);
    if (row.material_version !== material) throw fail('READINESS_MATERIAL_CONFLICT', 'Material revision changed');
  } else if (version !== 0 || material !== 0) throw fail('VERSION_CONFLICT', 'Declaration not yet established');
}
export async function save(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof SaveBody>) {
  const action = 'Prepare centre readiness',
    ctx = await requireRole(req, tx, id, action, 'prepare'),
    cmd = await existing(req, tx, ctx, id, body.client_uuid, 'material', body);
  if (cmd.prior) {
    await historyScope(tx, ctx, id);
    markNoChange(req);
    return { original: cmd.prior.result, current: await view(req, tx, id) };
  }
  const old = await tx.repo(C.readinessDeclarations).findOne({ centre_id: id });
  await historyScope(tx, ctx, id, old);
  check(old, body.expected_version, body.expected_material_version);
  const basis = await openingBasis(req, tx, ctx, id);
  if (basis.basis_hash !== body.expected_basis_hash)
    throw fail('READINESS_BASIS_CHANGED', 'Read and deliberately rebind current source/opening basis');
  const cfg = await tx.repo(C.centreConfigurations).require(basis.configuration_id);
  if (
    new Set(body.material.evidence.map((e) => e.id)).size !== body.material.evidence.length ||
    body.material.evidence.some((e) => !cfg.evidence.some((v) => v.id === e.id && v.version === e.version))
  )
    throw new AppError(
      422,
      'READINESS_EVIDENCE_REFERENCE',
      'Some attached evidence changed or was removed. Reload the page and attach the current evidence.',
    );
  // 28 Dec 2026: such a room was offered to people who need help to get in. What was saved before stays as it is.
  const shut = body.material.rooms.find((r) => r.accessible === 'no' && r.assisted === 'yes');
  if (shut)
    throw new AppError(
      422,
      'READINESS_ROOM_NOT_ACCESSIBLE',
      `${basis.rooms.find((r) => r.room_id === shut.room_id)?.name ?? 'A room'} is not accessible, so it can’t be ready for people who need help. Change it in Setup if this is wrong.`,
    );
  const data = {
    centre_id: id,
    material_version: (old?.material_version ?? 0) + 1,
    material: body.material,
    material_basis: basis,
    state: 'draft' as const,
    submission: null,
    decision: old?.decision ?? null,
  };
  const row = old
    ? await tx.repo(C.readinessDeclarations).update(old.id, data, old.version)
    : await tx.repo(C.readinessDeclarations).insert(data);
  await event(req, tx, ctx, row, 'material');
  return remember(req, tx, ctx, id, body.client_uuid, cmd.digest, 'material', [action, 'View readiness private'], 'prepare');
}
export async function submit(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof SubmitBody>) {
  const action = 'Submit centre readiness',
    ctx = await requireRole(req, tx, id, action, 'prepare'),
    cmd = await existing(req, tx, ctx, id, body.client_uuid, 'submit', body);
  if (cmd.prior) {
    await historyScope(tx, ctx, id);
    markNoChange(req);
    return { original: cmd.prior.result, current: await view(req, tx, id) };
  }
  const row = await tx.repo(C.readinessDeclarations).findOne({ centre_id: id });
  if (!row) throw fail('READINESS_DECLARATION_REQUIRED', 'Save sourced material first');
  await historyScope(tx, ctx, id, row);
  check(row, body.expected_version, body.expected_material_version);
  if (row.state !== 'draft') throw fail('READINESS_RESUBMISSION_REQUIRED', 'Save an explicitly revised material before submission');
  const basis = await openingBasis(req, tx, ctx, id);
  // Check-in goes on while a draft is written (28 Dec 2026), so who is inside may differ from when it was saved. The facts are
  // checked on whoever is inside now, as on approval; the profile and setup must still be those of the draft.
  if (basis.basis_hash !== body.expected_basis_hash || basis.source_hash !== row.material_basis.source_hash)
    throw fail('READINESS_BASIS_CHANGED', 'Current material/opening source binding changed');
  const reasons = await blockers(req, tx, basis, row.material);
  if (reasons.length) throw new AppError(409, 'READINESS_NOT_APPLICABLE', 'Complete sourced facts/reconciliation required', { reasons });
  const a = (await assignment(tx, ctx, id))!;
  const updated = await tx.repo(C.readinessDeclarations).update(
    row.id,
    {
      state: 'submitted',
      submission: {
        id: req.server.deps.ids.uuid(),
        material_version: row.material_version,
        material_hash: hash(row.material),
        basis_hash: basis.basis_hash,
        preparer_user_id: ctx.user.id,
        preparer_person_id: ctx.person.id,
        assignment_id: a.id,
        assignment_version: a.version,
        recorded_at: time(req),
      },
    },
    row.version,
  );
  await event(req, tx, ctx, updated, 'submit');
  const force = await standing(req, tx, basis, updated);
  await noticeSubmitted(tx, ctx, id, updated, !!force && !force.ended);
  return remember(req, tx, ctx, id, body.client_uuid, cmd.digest, 'submit', [action, 'View readiness private'], 'prepare');
}
export async function decide(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof DecideBody>) {
  const action = 'Approve centre readiness',
    ctx = await requireRole(req, tx, id, action, 'approve'),
    cmd = await existing(req, tx, ctx, id, body.client_uuid, 'decision', body);
  if (cmd.prior) {
    await historyScope(tx, ctx, id);
    markNoChange(req);
    return { original: cmd.prior.result, current: await view(req, tx, id) };
  }
  const row = await tx.repo(C.readinessDeclarations).findOne({ centre_id: id });
  if (!row) throw fail('READINESS_DECLARATION_REQUIRED', 'Submitted declaration required');
  await historyScope(tx, ctx, id, row);
  check(row, body.expected_version, body.expected_material_version);
  if (row.state !== 'submitted' || !row.submission || row.submission.id !== body.submission_id)
    throw fail('READINESS_SUBMISSION_CHANGED', 'Exact immutable submitted revision required');
  // Sakuna data review (24 Dec 2026): no one decides their own submission, approving or asking for changes; another
  // assigned approver does (the portal already says so). This replaces S05-READINESS-1's "a duly designated preparer may
  // also approve their own submission". Matched by acting person or by signed-in account. The preparer can still change
  // a sent center by saving a new revision.
  if (row.submission.preparer_person_id === ctx.person.id || row.submission.preparer_user_id === ctx.user.id)
    throw new AppError(
      403,
      'READINESS_SELF_DECISION',
      'You sent this center for approval, so another assigned approver must approve it or ask for changes.',
    );
  const basis = await openingBasis(req, tx, ctx, id);
  if (basis.basis_hash !== body.expected_basis_hash)
    throw fail(
      'READINESS_BASIS_CHANGED',
      'The center changed since you opened this: someone was checked in or out, a need was saved or its setup changed. Read it again, then decide.',
    );
  let counter = await tx.repo(C.readinessCounters).findOne({ centre_id: id });
  if (body.decision === 'approved') {
    if (!sentStands(row, basis))
      throw fail(
        'READINESS_BASIS_CHANGED',
        "The center's profile or setup changed after this was sent, so it can't be approved as it is. Ask for changes, so its manager sends it again.",
      );
    const preparer = await tx.repo(C.readinessAssignments).require(row.submission.assignment_id),
      profile = await tx.repo(C.staffProfiles).findOne({ person_id: row.submission.preparer_person_id });
    if (
      preparer.centre_id !== id ||
      preparer.person_id !== row.submission.preparer_person_id ||
      preparer.version !== row.submission.assignment_version ||
      (!preparer.manager && !preparer.mdrrmo) ||
      !profile ||
      profile.user_id !== row.submission.preparer_user_id
    )
      throw fail('READINESS_PREPARER_CHANGED', 'Preparer assignment/current authority changed; submit an explicitly reviewed revision');
    const preparerUser = await tx.repo(C.users).require(profile.user_id),
      preparerPerson = await loadPerson(tx, profile);
    if (preparerUser.disabled_at) throw fail('READINESS_PREPARER_CHANGED', 'Preparer account is disabled');
    assertSub(preparerPerson, 'sakuna', item);
    for (const action of ['View', 'View readiness private', 'Submit centre readiness']) assertCan(preparerPerson, 'sakuna', item, action);
    if (!preparer.manager && (!preparer.mdrrmo_office_id || (await tx.repo(C.offices).get(preparer.mdrrmo_office_id))?.key !== 'mdrrmo'))
      throw fail('READINESS_PREPARER_CHANGED', 'Current preparer designation changed');
    const preparerContext = { ...ctx, user: preparerUser, profile, actor: preparerPerson, person: preparerPerson, viewingAs: null };
    await historyScope(tx, preparerContext, id, row);
    await openingBasis(req, tx, preparerContext, id);
    const reasons = await blockers(req, tx, basis, row.material);
    if (reasons.length)
      throw new AppError(409, 'READINESS_NOT_APPLICABLE', 'Unknown/unsupported/unreconciled opening is unavailable', { reasons });
    const intent = row.material.opening.intent;
    if (intent === 'establish' && counter) throw fail('READINESS_OPENING_EXISTS', 'Opening is already established');
    if (intent !== 'establish' && !counter) throw fail('READINESS_OPENING_UNKNOWN', 'Explicit initial opening declaration required');
    if (intent === 'preserve' && counter && !counterMatches(counter, basis))
      throw fail('READINESS_RECONCILIATION_REQUIRED', 'Explicit sourced opening reconciliation and approval required');
    if (intent !== 'preserve') {
      const data = {
        centre_id: id,
        generation: (counter?.generation ?? 0) + 1,
        ...counterData(basis),
      };
      counter = counter
        ? await tx.repo(C.readinessCounters).update(counter.id, data, counter.version)
        : await tx.repo(C.readinessCounters).insert(data);
    }
  }
  const a = (await assignment(tx, ctx, id))!;
  const decision = {
    id: req.server.deps.ids.uuid(),
    submission_id: row.submission.id,
    kind: body.decision,
    reason: body.reason,
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    assignment_id: a.id,
    assignment_version: a.version,
    material_version: row.material_version,
    source_hash: basis.source_hash,
    opening_generation: counter?.generation ?? 0,
    counter_version: counter?.version ?? 0,
    recorded_at: time(req),
  };
  const updated = await tx.repo(C.readinessDeclarations).update(row.id, { state: body.decision, decision }, row.version);
  await event(req, tx, ctx, updated, 'decision');
  return remember(req, tx, ctx, id, body.client_uuid, cmd.digest, 'decision', [action, 'View readiness private'], 'approve');
}
export async function assign(req: FastifyRequest, tx: RepositoryFactory, id: string, targetId: string, body: z.infer<typeof AssignBody>) {
  const ctx = await requireRole(req, tx, id, 'View', 'assign'),
    target = await findTarget(tx, targetId);
  if (target.profile.person_id === ctx.actor.id)
    throw new AppError(403, 'READINESS_SELF_ASSIGNMENT', 'Assignment administration cannot escalate the current actor');
  await centreScope(tx, { ...ctx, person: target.person }, id);
  if ((body.manager || body.mdrrmo) && target.user.disabled_at)
    throw new AppError(403, 'ACCOUNT_DISABLED', 'Active staff assignment required');
  const old = await tx.repo(C.readinessAssignments).findOne({ centre_id: id, person_id: target.profile.person_id });
  const added =
      (body.manager && !old?.manager) || (body.mdrrmo && !old?.mdrrmo) || (body.mdrrmo && body.mdrrmo_office_id !== old?.mdrrmo_office_id),
    removed =
      !!old &&
      ((old.manager && !body.manager) || (old.mdrrmo && !body.mdrrmo) || (old.mdrrmo && old.mdrrmo_office_id !== body.mdrrmo_office_id));
  const required: string[] = [];
  if (added) {
    assertCan(ctx.person, 'access', 'Permissions', 'Grant');
    required.push('Grant');
  }
  if (removed) {
    assertCan(ctx.person, 'access', 'Permissions', 'Revoke');
    required.push('Revoke');
  }
  if (!required.length) required.push(can(ctx.person, 'access', 'Permissions', 'Grant') ? 'Grant' : 'Revoke');
  if (body.mdrrmo) {
    const office = await tx.repo(C.offices).require(body.mdrrmo_office_id ?? '');
    if (office.key !== 'mdrrmo')
      throw new AppError(
        422,
        'READINESS_MDRRMO_OFFICE',
        'This needs the MDRRMO office to be set for Command & response. Ask an administrator.',
      );
  } else if (body.mdrrmo_office_id !== null)
    throw new AppError(422, 'READINESS_MDRRMO_OFFICE', 'You have no office assignment for this. Ask an administrator to assign you.');
  const cmd = await existing(req, tx, ctx, id, body.client_uuid, 'assignment', { target: target.profile.person_id, ...body });
  if (cmd.prior) {
    for (const a of cmd.prior.required_actions) assertCan(ctx.person, 'access', 'Permissions', a);
    markNoChange(req);
    return { original: cmd.prior.result, current: await view(req, tx, id) };
  }
  if (old) assertVersion('readiness_assignment', old, body.expected_version);
  else if (body.expected_version !== 0) throw fail('VERSION_CONFLICT', 'Assignment does not yet exist');
  const data = {
    centre_id: id,
    person_id: target.profile.person_id,
    manager: body.manager,
    mdrrmo: body.mdrrmo,
    mdrrmo_office_id: body.mdrrmo_office_id,
  };
  const row = old
    ? await tx.repo(C.readinessAssignments).update(old.id, data, old.version)
    : await tx.repo(C.readinessAssignments).insert(data);
  await appendAudit(tx, req, {
    action: 'readiness.assignment',
    entity: 'readiness_assignment',
    entity_id: row.id,
    after: { centre_id: id, person_id: target.profile.person_id, version: row.version, manager: row.manager, mdrrmo: row.mdrrmo },
  });
  return remember(req, tx, ctx, id, body.client_uuid, cmd.digest, 'assignment', required, 'assign', target.profile.person_id);
}
/**
 * Where this person sends or approves the center: its page, or Center readiness when their access stops short of the
 * page (naming someone asks for Center readiness only, so that one always opens). Each address starts with the sub
 * function it needs: the portal shows a notice's link only when the person can open that.
 */
const centrePath = (p: Person, id: string) =>
  (canOpenSub(p, 'sakuna', subSlug(profileItem)) ? '/sakuna/centre-profiles/profile/' : '/sakuna/centre-readiness/') + id;
/**
 * Kim, 16 Dec 2026: the approver hears that a center waits for them, once per submission; never whoever sent it. When nobody
 * is chosen yet, or nobody who was chosen can approve it, the Super Admins hear that somebody has to be, or it would wait for nobody.
 */
async function noticeSubmitted(tx: RepositoryFactory, ctx: Context, id: string, row: DeclarationType, inForce: boolean) {
  const approvers = (await tx.repo(C.readinessAssignments).find({ where: { centre_id: id } }))
    .filter((a) => a.mdrrmo)
    .map((a) => a.person_id);
  const centre = await tx.repo(C.evacuationCentres).require(id),
    name = centre.profile_state?.profile.name ?? centre.name,
    staff = await activeStaff(tx);
  // Whoever is still here: one approver whose account was deleted stopped the sending of this center for good.
  const to = staff.filter((t) => approvers.includes(t.person.id) && t.user_id !== ctx.user.id && canApprove(t.person));
  for (const { user_id, person } of to)
    await notifyStaff(tx, [user_id], {
      category: 'sakuna',
      level: 'warning',
      title: `Waiting for your approval: ${name}`,
      detail: `Sent by ${ctx.person.role.trim() || 'its manager'}. ${
        inForce ? 'Until you decide, check-in goes on with what was approved last.' : 'People can be checked in once you approve it.'
      }`,
      link: centrePath(person, id),
      link_label: 'Open the center',
      key: `readiness:${id}:submitted:${row.submission!.id}`,
    });
  if (to.length) return;
  for (const { user_id, person } of staff.filter((t) => t.person.superAdmin))
    await notifyStaff(tx, [user_id], {
      category: 'sakuna',
      level: 'warning',
      title: `Nobody can approve ${name} now`,
      detail:
        (approvers.length
          ? 'It was sent for approval, but whoever was chosen to approve it can’t: their account is turned off, their access changed, or they sent it themselves. Choose another approver on its page, so that '
          : 'It was sent for approval, but no approver is chosen for it yet. Choose one on its page, so that ') +
        (inForce ? 'its new version counts. Until then check-in goes on with what was approved last.' : 'people can be checked in.'),
      link: centrePath(person, id),
      link_label: 'Open the center',
      key: `readiness:${id}:submitted:${row.submission!.id}:nobody`,
    });
}
/**
 * Kim, 16 Dec 2026: what naming someone also gives them, to look only. The manager reads the setup, which the short send
 * form is filled from; the approver gets My work queue, which shows the bell where they hear a center waits for them.
 */
const ROLE_VIEWS = {
  manager: [{ tab: 'sakuna', item: configurationItem }],
  mdrrmo: [{ tab: 'dashboard', item: 'My work queue' }],
} as const;
const hasViews = (p: Person, role: keyof typeof ROLE_VIEWS) =>
  ROLE_VIEWS[role].every((v) => canOpenSub(p, v.tab, subSlug(v.item)) && can(p, v.tab, v.item, 'View'));
/** What a person's own access must already allow before they are named: naming someone never grants an action that changes something. */
const readinessActions = (p: Person, act: string) =>
  canOpenSub(p, 'sakuna', subSlug(item)) && ['View', 'View readiness private', act].every((a) => can(p, 'sakuna', item, a));
const canManage = (p: Person) => readinessActions(p, 'Submit centre readiness') && can(p, 'sakuna', item, 'Prepare centre readiness');
const canApprove = (p: Person) => readinessActions(p, 'Approve centre readiness');
/**
 * Who could read the center's people, which sending and approving both need (`openingBasis`): every family recorded there
 * must be in their own evacuation offices and barangays. An empty center asks for nothing.
 */
async function seesInside(tx: RepositoryFactory, id: string): Promise<(p: Person) => boolean> {
  const refs = await tx.repo(C.evacuationCentreRefs).find({ where: { centre_id: id }, limit: 501 });
  bounded(refs.length);
  if (!refs.length) return () => true;
  const families = await tx.repo(C.evacuationFamilies).find({ in: { id: refs.map((r) => r.aggregate_id) } }),
    offices = new Set(families.map((f) => f.office_id)),
    barangays = (await tx.repo(C.barangays).find({ in: { id: [...new Set(families.map((f) => f.barangay_id))] } })).map((b) => b.name),
    access = new Map((await tx.repo(C.evacuationAccess).find({})).map((a) => [a.person_id, new Set(a.office_ids)]));
  return (p) =>
    canOpenSub(p, 'sakuna', subSlug('Evacuee monitoring')) &&
    ['View', 'View evacuee needs'].every((a) => can(p, 'sakuna', 'Evacuee monitoring', a)) &&
    barangays.every((b) => inScope(p, 'sakuna', b)) &&
    (p.superAdmin || [...offices].every((o) => access.get(p.id)?.has(o)));
}
const mayAssign = (p: Person) =>
  can(p, 'access', 'Permissions', 'View') && (can(p, 'access', 'Permissions', 'Grant') || can(p, 'access', 'Permissions', 'Revoke'));
async function assignments(tx: RepositoryFactory, id: string) {
  const rows = await tx.repo(C.readinessAssignments).find({ where: { centre_id: id }, limit: 501 });
  bounded(rows.length);
  return rows;
}
const teamRevision = (rows: Awaited<ReturnType<typeof assignments>>) =>
  hash(rows.map((r) => r.person_id + ':' + r.version).sort((a, b) => (a < b ? -1 : 1)));
/** Who sends this center for approval and who approves it, by name; for someone who may assign, also who can be chosen. */
export async function team(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const ctx = await access(req, tx);
  const centre = await centreScope(tx, ctx, id);
  if (!centre.managed_profile || !centre.profile_state) throw new AppError(404, 'READINESS_MANAGED_REQUIRED', 'Managed center required');
  const rows = await assignments(tx, id),
    can_assign = !ctx.viewingAs && mayAssign(ctx.person),
    places = new Set([
      centre.barangay,
      ...(await tx.repo(C.centreHistory).find({ where: { centre_id: id }, limit: 501 })).map((h) => h.snapshot.barangay),
    ]);
  const staff = new Map((await activeStaff(tx)).map((m) => [m.person.id, m.person])),
    sees = await seesInside(tx, id);
  const named = (role: 'manager' | 'mdrrmo') =>
    rows
      .filter((r) => r[role])
      .map((r) => ({
        person_id: r.person_id,
        name: staff.get(r.person_id)?.name ?? 'Account turned off',
        role: staff.get(r.person_id)?.role ?? '',
        version: r.version,
        sees_inside: staff.has(r.person_id) && sees(staff.get(r.person_id)!),
        has_access: staff.has(r.person_id) && hasViews(staff.get(r.person_id)!, role),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  const candidates = can_assign
    ? [...staff.values()]
        .filter((p) => [...places].every((b) => inScope(p, 'sakuna', b)))
        .map((p) => ({
          person_id: p.id,
          name: p.name,
          role: p.role,
          can_manage: canManage(p),
          can_approve: canApprove(p),
          sees_inside: sees(p),
          self: p.id === ctx.actor.id,
        }))
        .filter((p) => p.can_manage || p.can_approve)
        .sort((a, b) => a.name.localeCompare(b.name))
    : [];
  return { managers: named('manager'), approvers: named('mdrrmo'), candidates, can_assign, revision: teamRevision(rows) };
}
/**
 * Kim, 16 Dec 2026: the manager and the approver of a center, chosen together on its page. They must be two people, so
 * nobody approves what they sent. The rules are those of `assign`: Grant to add, Revoke to take away, no role for
 * oneself, and the person's own access must already allow it. Anyone else who held either role here loses it.
 * Saving also gives each of the two the pages their part needs (`ROLE_VIEWS`), someone named before this included; taking
 * a role away leaves that access, which Access control can remove.
 */
export async function setTeam(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof TeamBody>) {
  const ctx = await requireRole(req, tx, id, 'View', 'assign');
  const cmd = await existing(req, tx, ctx, id, body.client_uuid, 'assignment', body);
  if (cmd.prior) {
    markNoChange(req);
    return team(req, tx, id);
  }
  if (body.manager_person_id && body.manager_person_id === body.approver_person_id)
    throw new AppError(422, 'READINESS_SAME_PERSON', 'Choose two different people: nobody approves what they sent.');
  const rows = await assignments(tx, id);
  if (teamRevision(rows) !== body.expected_revision)
    throw fail('VERSION_CONFLICT', 'Someone else changed who manages or approves this center. Check it, then choose again.');
  const before = new Map(rows.map((r) => [r.person_id, r])),
    office = await tx.repo(C.offices).findOne({ key: 'mdrrmo' });
  const people = new Set([...rows.filter((r) => r.manager || r.mdrrmo).map((r) => r.person_id)]);
  for (const p of [body.manager_person_id, body.approver_person_id]) if (p) people.add(p);
  const centre = await tx.repo(C.evacuationCentres).require(id),
    name = centre.profile_state!.profile.name,
    sees = await seesInside(tx, id),
    required = new Set<string>();
  // Sent already, by the manager who stays (`decide` needs the sender's part unchanged): a new approver can decide it now.
  const declared = await tx.repo(C.readinessDeclarations).findOne({ centre_id: id }),
    sender = declared?.state === 'submitted' ? before.get(declared.submission?.preparer_person_id ?? '') : undefined,
    waits = !!sender?.manager && !sender.mdrrmo && sender.person_id === body.manager_person_id;
  const people_changed: { person_id: string; version: number; manager: boolean; mdrrmo: boolean }[] = [];
  const access_given: { person_id: string; added: string[] }[] = [];
  for (const personId of [...people].sort()) {
    const old = before.get(personId),
      manager = personId === body.manager_person_id,
      mdrrmo = personId === body.approver_person_id;
    const addsManager = manager && !old?.manager,
      addsApprover = mdrrmo && (!old?.mdrrmo || old.mdrrmo_office_id !== office?.id),
      removes = !!old && ((old.manager && !manager) || (old.mdrrmo && !mdrrmo));
    // Someone who keeps their part gets what it needs too, when whoever saves may give it.
    const give = async () => {
      const views = [...(manager ? ROLE_VIEWS.manager : []), ...(mdrrmo ? ROLE_VIEWS.mdrrmo : [])];
      if (!views.length || personId === ctx.actor.id || !can(ctx.person, 'access', 'Permissions', 'Grant')) return;
      // Someone deleted since keeps the part until somebody else is chosen, and has no access to give anything to.
      if (!(await tx.repo(C.staffProfiles).findOne({ person_id: personId }))) return;
      const given = await giveView(tx, ctx, personId, views);
      if (given) access_given.push(given);
    };
    if (!addsManager && !addsApprover && !removes) {
      await give();
      continue;
    }
    if (removes) required.add('Revoke');
    if (addsManager || addsApprover) {
      required.add('Grant');
      const target = await findTarget(tx, personId);
      if (personId !== target.profile.person_id || target.user.disabled_at)
        throw new AppError(403, 'ACCOUNT_DISABLED', 'This person’s account is turned off. Choose someone else.');
      if (personId === ctx.actor.id)
        throw new AppError(403, 'READINESS_SELF_ASSIGNMENT', 'You can’t choose yourself. Ask another administrator to do it.');
      await centreScope(tx, { ...ctx, person: target.person }, id);
      if ((addsManager && !canManage(target.person)) || (addsApprover && !canApprove(target.person)))
        throw new AppError(
          422,
          'READINESS_PERSON_ACCESS',
          `${target.person.name} can’t do this yet. First give them ${addsApprover ? 'Approve' : 'Prepare and Submit'} on Center readiness: Access control › Admin users › ${target.person.name} › What they can do.`,
        );
      if (!sees(target.person))
        throw new AppError(
          422,
          'READINESS_PERSON_ACCESS',
          `${target.person.name} can’t see every family recorded at this center, so they couldn’t ${addsApprover ? 'approve' : 'send'} it. Give them that office first: Access control › Admin users › ${target.person.name} › Offices › Evacuees.`,
        );
      if (addsApprover && !office)
        throw new AppError(422, 'READINESS_MDRRMO_OFFICE', 'The MDRRMO isn’t in the office directory yet. Add it there first.');
      const version = (old?.version ?? 0) + 1,
        approves = waits ? 'approve it now: it was sent already' : 'approve it when it’s sent',
        does = [...(addsManager ? ['send it for approval'] : []), ...(addsApprover ? [approves] : [])].join(' and ');
      await notifyStaff(tx, [target.user.id], {
        category: 'sakuna',
        level: 'info',
        title: `You are now the ${addsApprover ? 'approver' : 'manager'} of ${name}`,
        detail: `You can ${does}. Set by ${ctx.actor.role.trim() || 'an administrator'}.`,
        link: centrePath(target.person, id),
        link_label: 'Open the center',
        key: `readiness:${id}:role:${personId}:${version}`,
      });
    }
    const data = { centre_id: id, person_id: personId, manager, mdrrmo, mdrrmo_office_id: mdrrmo ? office!.id : null };
    const row = old
      ? await tx.repo(C.readinessAssignments).update(old.id, data, old.version)
      : await tx.repo(C.readinessAssignments).insert(data);
    people_changed.push({ person_id: personId, version: row.version, manager, mdrrmo });
    await give();
  }
  for (const a of required) assertCan(ctx.person, 'access', 'Permissions', a);
  if (!people_changed.length && !access_given.length) {
    markNoChange(req);
    return team(req, tx, id);
  }
  // One save, one audit entry, naming everyone whose role changed and the access it gave.
  await appendAudit(tx, req, {
    action: 'readiness.assignment',
    entity: 'evacuation_centre',
    entity_id: id,
    after: { centre_id: id, people: people_changed, ...(access_given.length ? { access_given } : {}) },
  });
  await remember(req, tx, ctx, id, body.client_uuid, cmd.digest, 'assignment', [...required], 'assign');
  return team(req, tx, id);
}
export async function recover(req: FastifyRequest, tx: RepositoryFactory, uuid: string) {
  const ctx = await access(req, tx, 'View', true),
    cmd = await tx.repo(C.readinessCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid });
  if (!cmd || cmd.acting_person_id !== ctx.person.id)
    throw new AppError(404, 'READINESS_COMMAND_NOT_FOUND', 'No completed own command; absence is not proof of non-execution');
  if (cmd.required_role === 'assign') {
    await requireRole(req, tx, cmd.centre_id, 'View', 'assign');
    for (const a of cmd.required_actions) assertCan(ctx.person, 'access', 'Permissions', a);
  } else {
    for (const a of cmd.required_actions) await requireRole(req, tx, cmd.centre_id, a, cmd.required_role);
  }
  return { original: cmd.result, current: await view(req, tx, cmd.centre_id) };
}
export async function history(req: FastifyRequest, tx: RepositoryFactory, id: string, q: { limit: number; cursor?: string }) {
  const ctx = await access(req, tx, 'View readiness history');
  await centreScope(tx, ctx, id);
  const privateView = permitted(ctx, 'View readiness private'),
    rows = await historyScope(tx, ctx, id);
  rows.sort((a, b) => b.snapshot.version - a.snapshot.version || b.id.localeCompare(a.id));
  const page = pageAfterId(rows, q.cursor, q.limit, hash({ user: ctx.user.id, person: ctx.person.id, scope: ctx.person.scope, id }) + ':');
  return {
    ...page,
    items: page.items.map((h) => ({
      id: h.id,
      action: h.action,
      recorded_at: h.created_at,
      actor_user_id: privateView ? h.actor_user_id : null,
      acting_person_id: privateView ? h.acting_person_id : null,
      snapshot: {
        ...h.snapshot,
        material: privateView ? h.snapshot.material : null,
        material_basis: privateView ? h.snapshot.material_basis : null,
        submission: privateView ? h.snapshot.submission : null,
        decision: privateView ? h.snapshot.decision : null,
      },
    })),
  };
}
