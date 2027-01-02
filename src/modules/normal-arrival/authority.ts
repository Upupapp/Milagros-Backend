import type { FastifyRequest } from 'fastify';
import { C, type EvacuationRow } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import type { EvacuationAuthority } from '../../ports/evacuation-authority.ts';
import { AppError } from '../../lib/errors.ts';
import { assertInScope, loadPerson } from '../access/service.ts';
import { openingCounts, centreScope, savedScope, bounded, counterData, counterMatches } from '../centre-readiness/basis.ts';
import { standing } from '../centre-readiness/in-force.ts';
import { evacuationFamily, refuseCombined } from '../evacuees/identity.ts';
import { arrive, type Placement } from '../evacuees/transitions.ts';
import { hash } from '../damage/service.ts';
import { SourceBinding, Selection, type SelectionType } from './schemas.ts';
import type { access } from '../evacuees/service.ts';
type Context = Awaited<ReturnType<typeof access>>;
const unavailable = (code: string, message: string) => new AppError(409, code, message);
/** Only recorded normal placement scope is supplied here. Generic physical execution stays unavailable. */
export class NormalRecordedScope implements EvacuationAuthority {
  readonly kind = 'unavailable' as const;
  async assertScope(tx: RepositoryFactory, input: Parameters<EvacuationAuthority['assertScope']>[1]) {
    if (!input.placements.length) return;
    const actor = await tx.repo(C.staffProfiles).findOne({ user_id: input.actor_user_id }),
      profile = await tx.repo(C.staffProfiles).findOne({ person_id: input.acting_person_id });
    if (!actor || !profile || (actor.person_id !== profile.person_id && !actor.super_admin))
      throw new AppError(403, 'EVAC_SCOPE', 'Current staff context required');
    const person = await loadPerson(tx, profile);
    for (const id of new Set(input.placements.map((p) => p.centre_id))) {
      const c = await tx.repo(C.evacuationCentres).get(id);
      if (!c?.managed_profile || (await tx.repo(C.arrivalSources).findOne({ centre_id: id })))
        throw new AppError(503, 'EVAC_CENTRE_AUTHORITY_UNAVAILABLE', 'No recorded normal center scope');
      assertInScope(person, 'sakuna', c.barangay);
      const history = await tx.repo(C.centreHistory).find({ where: { centre_id: id }, limit: 501 });
      bounded(history.length);
      for (const h of history) assertInScope(person, 'sakuna', h.snapshot.barangay);
    }
  }
  async apply(): Promise<never> {
    throw new AppError(
      503,
      'EVAC_CENTRE_AUTHORITY_UNAVAILABLE',
      'Use the separately versioned normal arrival command; other physical operations remain unavailable',
    );
  }
}
/**
 * Placement authority for one centre. It needs capacity and occupancy only, so it uses the count-only opening and the
 * count-only saved scope: another office's family in the centre is counted and integrity-checked, never returned, and
 * does not need the actor's scope. The centre itself, its approval and its counter must still be current. A newer version that
 * waits for approval leaves the last approval in force (28 Dec 2026): `declaration` is that one, with its limits as they count now.
 */
export async function centreAuthority(req: FastifyRequest, tx: RepositoryFactory, ctx: Context, id: string, matchCounter = true) {
  const basis = await openingCounts(req, tx, ctx, id),
    d = await tx.repo(C.readinessDeclarations).findOne({ centre_id: id }),
    counter = await tx.repo(C.readinessCounters).findOne({ centre_id: id });
  const force = await standing(req, tx, basis, d);
  if (!d || !force || !counter || (force.ended && d.state !== 'approved'))
    throw unavailable('ARRIVAL_APPROVAL_REQUIRED', 'Current approved source and established normal opening required');
  const { approval } = force;
  await savedScope(tx, ctx, d.material_basis, 'counts');
  const histories = await tx.repo(C.readinessHistory).find({ where: { centre_id: id }, limit: 501 });
  bounded(histories.length);
  for (const h of histories) await savedScope(tx, ctx, h.snapshot.material_basis, 'counts');
  if (force.reasons.includes('APPROVED_MATERIAL_CHANGED') || approval.decision.opening_generation !== counter.generation)
    throw unavailable('ARRIVAL_SOURCE_CHANGED', 'Approved material/source/opening changed');
  if (force.reasons.length)
    throw new AppError(409, 'ARRIVAL_UNAVAILABLE', "The center's suitability cannot be checked right now. Try again shortly.", {
      reasons: force.reasons,
    });
  if (matchCounter && !counterMatches(counter, basis))
    throw unavailable('ARRIVAL_COUNTER_RECONCILIATION', 'Canonical population and opening counter must match');
  const binding = SourceBinding.parse({
    centre_id: id,
    configuration_id: basis.configuration_id,
    profile_revision: basis.profile_revision,
    configuration_version: basis.configuration_version,
    inventory_revision: basis.inventory_revision,
    dependency_revision: basis.dependency_revision,
    policy_revision: basis.policy_revision,
    declaration_id: approval.id,
    declaration_version: approval.version,
    material_version: approval.material_version,
    decision_id: approval.decision.id,
    source_hash: basis.source_hash,
    opening_generation: counter.generation,
    counter_id: counter.id,
    counter_version: counter.version,
    population_hash: basis.population_hash,
  });
  return { basis, declaration: { ...approval, material: force.material }, counter, binding };
}
export async function selection(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  row: EvacuationRow,
  memberIds: string[],
  placement: Placement,
): Promise<SelectionType> {
  await refuseCombined(tx, row.family_id);
  const identity = await evacuationFamily(tx, row.family_id);
  if (
    identity.owner_user_id !== row.owner_user_id ||
    identity.owner_account_id !== row.owner_account_id ||
    identity.household_id !== row.household_id ||
    memberIds.some((id) => !identity.member_ids.includes(id))
  )
    throw unavailable('EVAC_MEMBER_IDENTITY_CHANGED', 'Current canonical identity required');
  const ids = [...memberIds].sort();
  arrive(row.state, row.family_id, ids, placement);
  const needs = await tx.repo(C.vulnerability).findOne({ family_id: row.family_id });
  if (!needs || needs.owner_account_id !== identity.owner_account_id || needs.household_id !== identity.household_id)
    throw unavailable('ARRIVAL_NEEDS_UNKNOWN', 'Current canonical needs required');
  const selected = ids.map((id) => {
    const need = needs.members.filter((m) => m.individual_id === id);
    if (need.length !== 1 || [need[0]!.medical.status, need[0]!.mobility.status, need[0]!.assisted.status].includes('unknown'))
      throw unavailable('ARRIVAL_NEEDS_UNKNOWN', 'Selected member needs must be known');
    return need[0]!;
  });
  const affected = [
    ...new Set([
      placement.centre_id,
      ...row.state.stays.flatMap((s) => (s.placement ? [s.placement.centre_id] : [])),
      ...row.state.transfers
        .filter((t) => ['reserved', 'in_transit'].includes(t.state))
        .flatMap((t) => [t.source.centre_id, t.destination.centre_id]),
    ]),
  ].sort();
  bounded(affected.length, 100);
  const sources = [];
  let target: Awaited<ReturnType<typeof centreAuthority>> | undefined;
  for (const id of affected) {
    const a = await centreAuthority(req, tx, ctx, id);
    sources.push(a.binding);
    if (id === placement.centre_id) target = a;
  }
  if (!target) throw unavailable('ARRIVAL_ROOM_UNAVAILABLE', 'Destination source unavailable');
  const facts = target.declaration.material.rooms.find((r) => r.room_id === placement.room_id),
    room = target.basis.rooms.find((r) => r.room_id === placement.room_id),
    counts = target.counter.counts.rooms.find((r) => r.room_id === placement.room_id);
  if (!facts || !room || !counts || facts.ready !== 'yes' || facts.limit === null)
    throw unavailable('ARRIVAL_ROOM_UNAVAILABLE', 'Active known ready room required');
  if (
    target.counter.counts.present + target.counter.counts.reserved + ids.length > target.declaration.material.centre_limit! ||
    counts.present + counts.reserved + ids.length > facts.limit
  )
    throw unavailable('ARRIVAL_CAPACITY', 'Selected people exceed sourced room/centre capacity');
  if (
    selected.some(
      (m) =>
        (m.mobility.status === 'required' && facts.accessible !== 'yes') ||
        (m.medical.status === 'required' && facts.medical !== 'yes') ||
        (m.assisted.status === 'required' && facts.assisted !== 'yes'),
    )
  )
    throw unavailable('ARRIVAL_SUPPORT', 'Selected person support unavailable');
  for (const id of ids) {
    const key = identity.member_keys[id]!,
      member = await tx.repo(C.evacuationMembers).findOne({ member_id: id }),
      alias = await tx.repo(C.evacuationMembers).findOne({ identity_key: key });
    if ((member && member.state !== 'departed') || (alias && alias.state !== 'departed'))
      throw unavailable('EVAC_ALREADY_ACTIVE', 'Selected or linked person already active');
  }
  const c = await centreScope(tx, ctx, placement.centre_id);
  return Selection.parse({
    aggregate_id: row.id,
    aggregate_version: row.version,
    family_id: row.family_id,
    family_barangay_id: identity.barangay_id,
    identity_fingerprint: identity.fingerprint,
    needs_revision: needs.dependency_revision,
    member_ids: ids,
    members: ids.map((id) => ({ member_id: id, label: identity.display.members.find((m) => m.member_id === id)!.name })),
    placement,
    centre_label: c.profile_state!.profile.name,
    room_label: room.name,
    sources,
  });
}
export function selectionHash(value: SelectionType) {
  return hash(Selection.parse(value));
}
export async function refreshCounters(req: FastifyRequest, tx: RepositoryFactory, ctx: Context, selected: SelectionType) {
  const results = [];
  for (const before of selected.sources) {
    const after = await centreAuthority(req, tx, ctx, before.centre_id, false);
    if (
      after.counter.id !== before.counter_id ||
      after.counter.version !== before.counter_version ||
      after.counter.generation !== before.opening_generation ||
      after.binding.source_hash !== before.source_hash ||
      after.binding.decision_id !== before.decision_id
    )
      throw unavailable('ARRIVAL_SOURCE_CHANGED', 'Affected authority changed before counter publication');
    const row = await tx.repo(C.readinessCounters).update(after.counter.id, counterData(after.basis), before.counter_version);
    results.push({ centre_id: before.centre_id, opening_generation: row.generation, counter_version: row.version, counts: row.counts });
  }
  for (const source of selected.sources) await centreAuthority(req, tx, ctx, source.centre_id);
  return results;
}
