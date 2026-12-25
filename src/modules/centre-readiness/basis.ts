import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { assertInScope, requireStaff, assertCan, assertSub } from '../access/service.ts';
import { inScope } from '../access/engine.ts';
import { isSessionRevoked } from '../identity/sessions.ts';
import { evacuationFamily } from '../evacuees/identity.ts';
import { validateState } from '../evacuees/transitions.ts';
import { hash } from '../damage/service.ts';
import type { BasisType, CounterType, MaterialType } from './schemas.ts';
import { assertWithin } from '../../lib/row-limits.ts';
export const item = 'Centre readiness';
export const actions = [
  'View',
  'View readiness private',
  'Prepare centre readiness',
  'Submit centre readiness',
  'Approve centre readiness',
  'View readiness history',
];
export function bounded(n: number, max = 500) {
  assertWithin(n, max, 'readiness records', {
    message: 'Narrow the local scope; no silent truncation',
    legacy: { code: 'READINESS_LOCAL_LIMIT', status: 503 },
  });
}
export async function access(req: FastifyRequest, tx: RepositoryFactory, action = 'View', actual = false) {
  req.staffCtx = undefined;
  const ctx = await requireStaff(req),
    u = await tx.repo(C.users).require(ctx.user.id),
    s = req.auth?.session;
  if (
    u.disabled_at ||
    u.token_version !== ctx.user.token_version ||
    (s && (s.expiresAt <= req.server.deps.clock.now() || (s.key && (await isSessionRevoked(tx, s.key)))))
  )
    throw new AppError(401, 'SESSION_REVOKED', 'Current authenticated session required');
  assertSub(ctx.person, 'sakuna', item);
  assertCan(ctx.person, 'sakuna', item, 'View');
  assertCan(ctx.person, 'sakuna', item, action);
  if (actual && ctx.viewingAs) throw new AppError(403, 'READINESS_ACTUAL_ACTOR', 'Use the actual authenticated staff actor');
  return ctx;
}
export type Context = Awaited<ReturnType<typeof access>>;
export async function centreScope(tx: RepositoryFactory, ctx: Context, id: string) {
  const row = await tx.repo(C.evacuationCentres).require(id);
  assertInScope(ctx.person, 'sakuna', row.barangay);
  const history = await tx.repo(C.centreHistory).find({ where: { centre_id: id }, limit: 501 });
  bounded(history.length);
  for (const h of history) assertInScope(ctx.person, 'sakuna', h.snapshot.barangay);
  return row;
}
/**
 * Scope over a saved basis. `full` (the default) is for callers that may expose the saved people: every saved centre,
 * barangay and family must be in the actor's scope. `counts` is for callers that only bind to the saved source and
 * never return its people (arrival, transfer and checkout authority): the saved centre stays scope-checked and every
 * other saved reference must still resolve, but other families' barangays and stay histories are not the actor's scope.
 */
/**
 * Count-only centre check: the centre must exist and its history keeps the same 500-row bound as `centreScope`, but an
 * out-of-scope barangay answers false instead of refusing. `cache` avoids reading the same centre twice.
 */
async function centreVisible(tx: RepositoryFactory, ctx: Context, id: string, cache?: Map<string, boolean>) {
  const known = cache?.get(id);
  if (known !== undefined) return known;
  const row = await tx.repo(C.evacuationCentres).require(id),
    history = await tx.repo(C.centreHistory).find({ where: { centre_id: id }, limit: 501 });
  bounded(history.length);
  const ok = [row.barangay, ...history.map((h) => h.snapshot.barangay)].every((b) => inScope(ctx.person, 'sakuna', b));
  cache?.set(id, ok);
  return ok;
}
/** Whether the actor's own scope covers a family: the same office, barangay and stay-history centre checks as the full basis. */
async function familyVisible(
  tx: RepositoryFactory,
  ctx: Context,
  officeId: string,
  bars: Set<string>,
  centres: Set<string>,
  cache: Map<string, boolean>,
) {
  const acl = await tx.repo(C.evacuationAccess).findOne({ person_id: ctx.person.id });
  if (!ctx.person.superAdmin && !acl?.office_ids.includes(officeId)) return false;
  for (const id of bars) if (!inScope(ctx.person, 'sakuna', (await tx.repo(C.barangays).require(id)).name)) return false;
  for (const id of centres) if (!(await centreVisible(tx, ctx, id, cache))) return false;
  return true;
}
export async function savedScope(tx: RepositoryFactory, ctx: Context, b: BasisType, view: 'full' | 'counts' = 'full') {
  if (view === 'counts') {
    await centreScope(tx, ctx, b.centre_id);
    for (const id of b.scope_centre_ids) await centreVisible(tx, ctx, id);
    for (const id of b.scope_barangay_ids) await tx.repo(C.barangays).require(id);
    for (const family_id of new Set([...b.present, ...b.reservations].map((p) => p.family_id)))
      await tx.repo(C.families).require(family_id);
    return;
  }
  for (const id of b.scope_centre_ids) await centreScope(tx, ctx, id);
  for (const id of b.scope_barangay_ids) assertInScope(ctx.person, 'sakuna', (await tx.repo(C.barangays).require(id)).name);
  for (const family_id of new Set([...b.present, ...b.reservations].map((p) => p.family_id))) {
    const family = await tx.repo(C.families).require(family_id);
    assertInScope(ctx.person, 'sakuna', (await tx.repo(C.barangays).require(family.barangay_id)).name);
  }
}
/**
 * One room's distinct support-need combinations among present and reserved people: no member, family or label.
 * `restricted` marks a combination held only by families outside the actor's scope: `blockers` then reports the generic
 * ROOM_SUPPORT_REVIEW_REQUIRED instead of PERSON_NEEDS_UNKNOWN or PERSON_SUPPORT_UNAVAILABLE, so a small room cannot tie
 * a health-need fact to another office's identifiable household.
 */
type RoomSupport = {
  room_id: string;
  mobility: BasisType['present'][number]['mobility'];
  medical: BasisType['present'][number]['medical'];
  assisted: BasisType['present'][number]['assisted'];
  restricted?: boolean;
};
/**
 * Count-only opening: the same source binding, hashes and room/centre counts as `openingBasis`, built from the whole
 * canonical population with every integrity check (index hash, projections, identity, overlap, bounds), but with no
 * person rows and no scope over other families. `support` keeps only what `blockers` needs.
 */
type CountBasis = Omit<BasisType, 'present' | 'reservations' | 'scope_centre_ids' | 'scope_barangay_ids'> & {
  view: 'counts';
  support: RoomSupport[];
};
/**
 * Full private opening, including each present and reserved person's label and support needs. Requires scope over every
 * family in it (office and barangay) and every centre in their histories; a missing scope is a 403, never an omission.
 * Use it only where people are shown or a readiness decision is bound (S05).
 */
export async function openingBasis(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  centreId: string,
  exit = false,
): Promise<BasisType> {
  return (await build(req, tx, ctx, centreId, exit, 'full')) as BasisType;
}
/**
 * Count-only opening for placement steps (arrival options and commands, transfer, checkout) that need capacity and
 * occupancy, not identities. Another office's or barangay's family is counted and integrity-checked but neither
 * returned nor scope-checked, so it cannot block an actor who is authorised for their own family. The centre itself is
 * still scope-checked, and anything inconsistent still refuses: no assumed zero, no silent truncation.
 */
export async function openingCounts(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  centreId: string,
  exit = false,
): Promise<CountBasis> {
  return (await build(req, tx, ctx, centreId, exit, 'counts')) as CountBasis;
}
async function build(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  centreId: string,
  exit: boolean,
  view: 'full' | 'counts',
): Promise<BasisType | CountBasis> {
  const centre = await centreScope(tx, ctx, centreId);
  if (!centre.managed_profile || !centre.profile_state)
    throw new AppError(404, 'READINESS_MANAGED_REQUIRED', 'This center has no managed profile yet. Create its profile first.');
  const cfg = await tx.repo(C.centreConfigurations).findOne({ centre_id: centreId });
  if (!cfg) throw new AppError(409, 'READINESS_CONFIGURATION_REQUIRED', 'Current center configuration required');
  if (!exit && cfg.profile_revision !== centre.profile_state.content_revision)
    throw new AppError(409, 'READINESS_SOURCE_CHANGED', 'Rebind the configuration to its current profile');
  if (await tx.repo(C.arrivalSources).findOne({ centre_id: centreId }))
    throw new AppError(
      409,
      'READINESS_SYNTHETIC_SOURCE',
      "Sample opening and capacity figures cannot be used as the center's real figures.",
    );
  if ((await tx.repo(C.evacuationFamilies).count()) !== (await tx.repo(C.evacuationStateIndex).count()))
    throw new AppError(
      409,
      'READINESS_INDEX_INCOMPLETE',
      "The center's counts need to be checked and matched before they can be shown. Missing counts are not treated as zero.",
    );
  const refs = await tx.repo(C.evacuationCentreRefs).find({ where: { centre_id: centreId }, limit: 501 });
  bounded(refs.length);
  const established = exit ? await tx.repo(C.readinessCounters).findOne({ centre_id: centreId }) : null;
  // On the way out the rooms are the ones the saved count has, archived since or not: nobody can be in any other. A room
  // added to the setup meanwhile isn't in that count until the next approval, and must not hold people inside till then.
  const rooms = cfg.inventory.rooms
    .filter((r) =>
      established
        ? established.counts.rooms.some((c) => c.room_id === r.id)
        : !r.archived && cfg.inventory.zones.some((z) => z.id === r.zone_id && !z.archived),
    )
    .map((r) => ({ room_id: r.id, zone_id: r.zone_id, name: r.name }))
    .sort((a, b) => a.room_id.localeCompare(b.room_id));
  const present: BasisType['present'] = [],
    reservations: BasisType['reservations'] = [],
    memberships: unknown[] = [],
    states: unknown[] = [],
    needsBindings: unknown[] = [],
    centres = new Set([centreId]),
    bars = new Set<string>(),
    hidden = new Set<string>(),
    seen = new Map<string, boolean>();
  refs.sort((a, b) => a.aggregate_id.localeCompare(b.aggregate_id));
  for (const ref of refs) {
    assertSub(ctx.person, 'sakuna', 'Evacuee monitoring');
    assertCan(ctx.person, 'sakuna', 'Evacuee monitoring', 'View');
    assertCan(ctx.person, 'sakuna', 'Evacuee monitoring', 'View evacuee needs');
    const agg = await tx.repo(C.evacuationFamilies).require(ref.aggregate_id),
      index = await tx.repo(C.evacuationStateIndex).findOne({ aggregate_id: agg.id });
    if (!index || index.state_hash !== hash(agg.state))
      throw new AppError(
        409,
        'READINESS_INDEX_INCONSISTENT',
        'The room placements need to be checked and matched first. Contact the system administrator.',
      );
    validateState(agg.state);
    if (agg.state.stays.some((s) => s.family_id !== agg.family_id) || agg.state.transfers.some((t) => t.family_id !== agg.family_id))
      throw new AppError(409, 'READINESS_IDENTITY_CHANGED', 'Aggregate family ownership mismatch');
    if (view === 'full') {
      const acl = await tx.repo(C.evacuationAccess).findOne({ person_id: ctx.person.id });
      if (!ctx.person.superAdmin && !acl?.office_ids.includes(agg.office_id))
        throw new AppError(403, 'READINESS_MEMBER_SCOPE', 'Current family office scope required');
    }
    // Whoever is inside is counted, whatever became of their account since: only counting, it gives the family nothing.
    const identity = await evacuationFamily(tx, agg.family_id, { closedAccount: true });
    if (
      identity.owner_user_id !== agg.owner_user_id ||
      identity.owner_account_id !== agg.owner_account_id ||
      identity.household_id !== agg.household_id
    )
      throw new AppError(
        409,
        'READINESS_IDENTITY_CHANGED',
        "The family's owner or household changed. Reload the family and check it again.",
      );
    const famBars = new Set([agg.barangay_id, identity.barangay_id]),
      famCentres = new Set<string>();
    const histories = await tx.repo(C.evacuationHistory).find({ where: { aggregate_id: agg.id }, limit: 1001 });
    bounded(histories.length, 1000);
    for (const state of [agg.state, ...histories.map((h) => h.snapshot.state)]) {
      for (const s of state.stays) if (s.placement) famCentres.add(s.placement.centre_id);
      for (const t of state.transfers) {
        famCentres.add(t.source.centre_id);
        famCentres.add(t.destination.centre_id);
      }
    }
    for (const h of histories) famBars.add(h.snapshot.barangay_id);
    for (const id of famBars) bars.add(id);
    for (const id of famCentres) centres.add(id);
    if (view === 'counts' && !(await familyVisible(tx, ctx, agg.office_id, famBars, famCentres, seen))) hidden.add(agg.family_id);
    const needs = await tx.repo(C.vulnerability).findOne({ family_id: agg.family_id });
    needsBindings.push({ family_id: agg.family_id, revision: needs?.dependency_revision ?? 0, members: needs?.members ?? [] });
    states.push([agg.id, agg.family_id, index.state_hash]);
    memberships.push({ aggregate_id: agg.id, family_id: agg.family_id, identity: identity.fingerprint, state: index.state_hash });
    const person = async (memberId: string, roomId: string) => {
      if (!identity.member_ids.includes(memberId))
        throw new AppError(
          409,
          'READINESS_IDENTITY_CHANGED',
          'Only members of this family can be matched. Check the family members and try again.',
        );
      if (!rooms.some((r) => r.room_id === roomId))
        throw new AppError(409, 'READINESS_ROOM_UNAVAILABLE', 'Current opening refers to an inactive or missing room');
      const label = identity.display.members.find((m) => m.member_id === memberId)!.name,
        support = needs?.members.find((m) => m.individual_id === memberId);
      return {
        member_id: memberId,
        family_id: agg.family_id,
        aggregate_id: agg.id,
        room_id: roomId,
        label,
        barangay_id: identity.barangay_id,
        identity_key: identity.member_keys[memberId]!,
        mobility: support?.mobility.status ?? ('unknown' as const),
        medical: support?.medical.status ?? ('unknown' as const),
        assisted: support?.assisted.status ?? ('unknown' as const),
      };
    };
    for (const s of agg.state.stays) {
      if (s.state === 'departed') continue;
      const projection = await tx.repo(C.evacuationMembers).findOne({ member_id: s.member_id });
      if (
        !projection ||
        projection.aggregate_id !== agg.id ||
        projection.family_id !== agg.family_id ||
        projection.state !== s.state ||
        projection.identity_key !== identity.member_keys[s.member_id] ||
        projection.centre_id !== (s.placement?.centre_id ?? null) ||
        projection.room_id !== (s.placement?.room_id ?? null)
      )
        throw new AppError(
          409,
          'READINESS_PROJECTION_MISMATCH',
          "The family's member list changed. Reload the family and check the members again.",
        );
      if (s.state === 'present' && s.placement?.centre_id === centreId) present.push(await person(s.member_id, s.placement.room_id));
    }
    for (const t of agg.state.transfers)
      if (['reserved', 'in_transit'].includes(t.state) && t.destination.centre_id === centreId)
        for (const id of t.member_ids) reservations.push({ ...(await person(id, t.destination.room_id)), transfer_id: t.id });
  }
  if (view === 'full') {
    for (const id of centres) await centreScope(tx, ctx, id);
    for (const id of bars) assertInScope(ctx.person, 'sakuna', (await tx.repo(C.barangays).require(id)).name);
  } else {
    for (const id of centres) await centreVisible(tx, ctx, id, seen);
    for (const id of bars) await tx.repo(C.barangays).require(id);
  }
  const all = [...present, ...reservations];
  if (new Set(all.map((p) => p.member_id)).size !== all.length || new Set(all.map((p) => p.identity_key)).size !== all.length)
    throw new AppError(
      409,
      'READINESS_OVERLAP',
      "People present and reservations overlap, so no free place can be worked out. Check the center's records.",
    );
  present.sort((a, b) => a.member_id.localeCompare(b.member_id));
  reservations.sort((a, b) => a.member_id.localeCompare(b.member_id));
  const totals = (room?: string) => {
    const p = present.filter((m) => !room || m.room_id === room),
      r = reservations.filter((m) => !room || m.room_id === room);
    return {
      present: p.length,
      present_families: new Set(p.map((m) => m.family_id)).size,
      reserved: r.length,
      reserved_families: new Set(r.map((m) => m.family_id)).size,
    };
  };
  const counts = { ...totals(), rooms: rooms.map((r) => ({ room_id: r.room_id, ...totals(r.room_id) })) },
    counter = await tx.repo(C.readinessCounters).findOne({ centre_id: centreId });
  const source_hash = hash({ profile: centre.profile_state.content_revision, configuration: cfg }),
    membership_hash = hash(memberships),
    needs_hash = hash(needsBindings),
    population_hash = hash({ membership_hash, needs_hash, present, reservations }),
    placed = (p: BasisType['present'][number]) => [p.aggregate_id, p.family_id, p.member_id, p.identity_key, p.room_id],
    placement_hash = hash({
      states,
      present: present.map(placed),
      reservations: reservations.map((p) => [...placed(p), p.transfer_id]),
    });
  const now = req.server.deps.clock.now().getTime(),
    evidence = cfg.evidence.map((e) => {
      const reasons: string[] = [];
      if (e.withdrawn) reasons.push('EVIDENCE_WITHDRAWN');
      if (
        e.bindings.profile_revision !== centre.profile_state!.content_revision ||
        e.bindings.inventory_revision !== cfg.inventory_revision ||
        e.bindings.policy_revision !== cfg.policy_revision
      )
        reasons.push('EVIDENCE_BINDING_CHANGED');
      if (e.effective && Date.parse(e.effective) > now) reasons.push('EVIDENCE_NOT_EFFECTIVE');
      if (e.expires && Date.parse(e.expires) <= now) reasons.push('EVIDENCE_ENDED');
      return {
        id: e.id,
        version: e.version,
        kind: e.kind,
        room_id: e.room_id,
        subject: e.subject,
        status: e.status,
        source: e.source,
        source_revision: e.source_revision,
        effective: e.effective,
        expires: e.expires,
        withdrawn: e.withdrawn,
        bindings: e.bindings,
        authorization: 'unverified' as const,
        current: reasons.length === 0,
        reasons,
      };
    });
  const common = {
    centre_id: centreId,
    configuration_id: cfg.id,
    profile_revision: centre.profile_state.content_revision,
    configuration_version: cfg.version,
    inventory_revision: cfg.inventory_revision,
    dependency_revision: cfg.dependency_revision,
    policy_revision: cfg.policy_revision,
    source_hash,
    membership_hash,
    needs_hash,
    population_hash,
    placement_hash,
    basis_hash: hash({
      source_hash,
      population_hash,
      counter_version: counter?.version ?? 0,
      opening_generation: counter?.generation ?? 0,
    }),
    counter_version: counter?.version ?? 0,
    opening_generation: counter?.generation ?? 0,
    rooms,
    evidence,
    counts,
    checked_at: req.server.deps.clock.now().toISOString(),
  };
  if (view === 'full')
    return { ...common, present, reservations, scope_centre_ids: [...centres].sort(), scope_barangay_ids: [...bars].sort() };
  const support = new Map<string, RoomSupport>();
  for (const p of [...present, ...reservations]) {
    const restricted = hidden.has(p.family_id);
    support.set(JSON.stringify([p.room_id, p.mobility, p.medical, p.assisted, restricted]), {
      room_id: p.room_id,
      mobility: p.mobility,
      medical: p.medical,
      assisted: p.assisted,
      restricted,
    });
  }
  return { ...common, view: 'counts', support: [...support.values()] };
}
/**
 * Whether a center's saved count still describes the people placed there. It compares who is in which room, not their
 * needs or household details: saving a need or a phone number for someone inside moves nobody, so it must not stop
 * arrivals and check-outs for the whole center. Needs are checked against the rooms by `blockers` on every arrival. A
 * count saved before `placement_hash` existed is still matched on the whole population.
 */
export function counterMatches(counter: CounterType, basis: BasisType | CountBasis) {
  return (
    isDeepStrictEqual(counter.counts, basis.counts) &&
    (counter.placement_hash ? counter.placement_hash === basis.placement_hash : counter.population_hash === basis.population_hash)
  );
}
/** What a counter saves from the population it was just worked out from. */
export function counterData(basis: BasisType | CountBasis) {
  return { population_hash: basis.population_hash, placement_hash: basis.placement_hash, counts: basis.counts };
}
export async function blockers(req: FastifyRequest, tx: RepositoryFactory, b: BasisType | CountBasis, m: MaterialType) {
  const people: RoomSupport[] = 'support' in b ? b.support : [...b.present, ...b.reservations];
  const reasons: string[] = [],
    cfg = await tx.repo(C.centreConfigurations).require(b.configuration_id),
    now = req.server.deps.clock.now().getTime();
  if (Date.parse(m.effective) > now) reasons.push('SOURCE_NOT_EFFECTIVE');
  if (m.expires && (Date.parse(m.expires) <= now || Date.parse(m.expires) <= Date.parse(m.effective))) reasons.push('SOURCE_ENDED');
  if (new Set(m.evidence.map((e) => e.id)).size !== m.evidence.length) reasons.push('DUPLICATE_EVIDENCE');
  for (const e of m.evidence) {
    const current = cfg.evidence.find((v) => v.id === e.id);
    if (
      !current ||
      current.version !== e.version ||
      current.withdrawn ||
      current.bindings.profile_revision !== b.profile_revision ||
      current.bindings.inventory_revision !== b.inventory_revision ||
      current.bindings.policy_revision !== b.policy_revision ||
      (current.effective && Date.parse(current.effective) > now) ||
      (current.expires && Date.parse(current.expires) <= now)
    )
      reasons.push('EVIDENCE_NOT_CURRENT');
  }
  if (m.ready !== 'yes' || m.centre_limit === null) reasons.push('CENTRE_FACTS_UNKNOWN_OR_NOT_READY');
  if (!m.opening.basis_reviewed || !m.opening.non_overlap || m.opening.remaining_present !== 0 || m.opening.remaining_reserved !== 0)
    reasons.push('OPENING_NOT_FULLY_RECONCILED');
  if (!b.rooms.length) reasons.push('ACTIVE_ROOM_REQUIRED');
  if (
    new Set(m.rooms.map((r) => r.room_id)).size !== m.rooms.length ||
    m.rooms.length !== b.rooms.length ||
    m.rooms.some((r) => !b.rooms.some((v) => v.room_id === r.room_id))
  )
    reasons.push('ROOM_SET_CHANGED');
  if (m.centre_limit !== null && b.counts.present + b.counts.reserved > m.centre_limit) reasons.push('CENTRE_OVER_CAPACITY');
  for (const room of b.rooms) {
    const facts = m.rooms.find((r) => r.room_id === room.room_id),
      count = b.counts.rooms.find((r) => r.room_id === room.room_id)!;
    if (!facts || facts.limit === null || facts.ready !== 'yes' || [facts.accessible, facts.medical, facts.assisted].includes('unknown')) {
      reasons.push('ROOM_FACTS_UNKNOWN_OR_NOT_READY');
      continue;
    }
    if (count.present + count.reserved > facts.limit) reasons.push('ROOM_OVER_CAPACITY');
    for (const p of people.filter((p) => p.room_id === room.room_id)) {
      const unknown = [p.mobility, p.medical, p.assisted].includes('unknown'),
        unmet =
          (p.mobility === 'required' && facts.accessible !== 'yes') ||
          (p.medical === 'required' && facts.medical !== 'yes') ||
          (p.assisted === 'required' && facts.assisted !== 'yes');
      if (p.restricted) {
        if (unknown || unmet) reasons.push('ROOM_SUPPORT_REVIEW_REQUIRED');
        continue;
      }
      if (unknown) reasons.push('PERSON_NEEDS_UNKNOWN');
      if (unmet) reasons.push('PERSON_SUPPORT_UNAVAILABLE');
    }
  }
  return [...new Set(reasons)];
}
