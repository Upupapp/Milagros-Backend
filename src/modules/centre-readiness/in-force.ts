import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { C } from '../../data/collections.ts';
import { blockers, bounded, type CountBasis } from './basis.ts';
import type { BasisType, CounterType, DeclarationType, MaterialType } from './schemas.ts';

/**
 * 28 Dec 2026: the approval check-in goes by. An open center's staff sent its readiness again on a disaster night, and every
 * next family was refused at the door until another person approved it. The last approved readiness now counts until the
 * next one is approved: while a newer version is a draft, waits or was returned, and while the setup changes. Whatever
 * changed since can only make it stricter (`standing`), and a center that was never approved stays closed.
 */
type Approved = DeclarationType & { decision: NonNullable<DeclarationType['decision']> };
const isApproved = (d: DeclarationType): d is Approved => d.state === 'approved' && d.decision?.kind === 'approved';

/** The version approved last: the declaration itself, or the one its history kept when a newer version was saved over it. */
export async function approvedLast(tx: RepositoryFactory, d: DeclarationType): Promise<Approved | null> {
  if (isApproved(d)) return d;
  const rows = await tx.repo(C.readinessHistory).find({ where: { centre_id: d.centre_id }, limit: 501 });
  bounded(rows.length);
  return (
    rows
      .map((h) => h.snapshot)
      .filter(isApproved)
      .sort((a, b) => b.version - a.version)[0] ?? null
  );
}

/** The setup as it was when this version was approved, or null when it can't be found: then nothing can be compared. */
async function setupThen(tx: RepositoryFactory, d: Approved, b: BasisType | CountBasis) {
  if (d.material_basis.configuration_id !== b.configuration_id) return null;
  const rows = await tx.repo(C.centreConfigHistory).find({ where: { configuration_id: b.configuration_id }, limit: 501 });
  bounded(rows.length);
  return rows.find((h) => h.snapshot.version === d.material_basis.configuration_version)?.snapshot ?? null;
}

/** Too many people inside for a limit: check-in opens again by itself, without a new approval. */
const PASSING = ['CENTRE_OVER_CAPACITY', 'ROOM_OVER_CAPACITY'];

export interface Standing {
  approval: Approved;
  /** What was approved, made stricter by what changed since. A room that can't be used until the next approval is `ready: 'no'`. */
  material: MaterialType;
  /** Why nobody can be checked in now; empty while the approval holds. */
  reasons: string[];
  /** The approval no longer holds, so only a new one opens the center again. */
  ended: boolean;
  /** The setup is no longer the one that was approved. */
  setup_changed: boolean;
}

/**
 * The approval in force with its numbers as they count now, or null when the center was never approved.
 *
 * It ends when its own dates do, when evidence it was approved with is withdrawn or out of date, when the profile changed (another
 * address or barangay is another place), when an assessment got worse, and when a newer draft says the center isn't ready.
 * Everything else narrows it: a room taken out of use, given a new restriction or left out of the newer version isn't used, the
 * lowest limit counts, and help a room no longer gives isn't promised. A new room or a higher limit waits for the approval.
 * A version that was returned changes nothing.
 */
export async function standing(
  req: FastifyRequest,
  tx: RepositoryFactory,
  b: BasisType | CountBasis,
  newest: DeclarationType | null,
): Promise<Standing | null> {
  const approval = newest && (await approvedLast(tx, newest));
  if (!newest || !approval) return null;
  const said = approval.material,
    next = newest.state === 'draft' || newest.state === 'submitted' ? newest.material : null,
    setup_changed = approval.decision.source_hash !== b.source_hash,
    reasons: string[] = [];
  if (approval.decision.material_version !== approval.material_version) reasons.push('APPROVED_MATERIAL_CHANGED');
  const cfg = await tx.repo(C.centreConfigurations).require(b.configuration_id),
    sameProfile = approval.material_basis.profile_revision === b.profile_revision,
    before = !setup_changed ? cfg : sameProfile ? await setupThen(tx, approval, b) : null,
    now = req.server.deps.clock.now().getTime();
  type Evidence = (typeof cfg.evidence)[number];
  const inDate = (e: Evidence) =>
      !e.withdrawn && !(e.effective && Date.parse(e.effective) > now) && !(e.expires && Date.parse(e.expires) <= now),
    was = (e: Evidence) => before?.evidence.find((x) => x.id === e.id);
  if (!setup_changed) reasons.push(...(await blockers(req, tx, b, said)));
  else {
    if (!before) reasons.push('APPROVED_MATERIAL_CHANGED');
    if (Date.parse(said.effective) > now) reasons.push('SOURCE_NOT_EFFECTIVE');
    if (said.expires && Date.parse(said.expires) <= now) reasons.push('SOURCE_ENDED');
    // Evidence saved again for the new setup keeps its id. Only its own dates and its withdrawal end the approval.
    if (
      said.evidence.some(({ id }) => {
        const current = cfg.evidence.find((e) => e.id === id);
        return !current || !inDate(current);
      })
    )
      reasons.push('EVIDENCE_NOT_CURRENT');
    // A service that is down (water, power) is told on the center's page; it turns no family away.
    if (
      cfg.evidence.some(
        (e) =>
          e.kind !== 'service' &&
          ['Attention', 'Unavailable'].includes(e.status) &&
          inDate(e) &&
          (was(e)?.status !== e.status || !!was(e)?.withdrawn),
      )
    )
      reasons.push('ASSESSMENT_GOT_WORSE');
  }
  /** Limits written down since in capacity evidence, for one room or (null) for the whole center. */
  const evidenceLimits = (room: string | null) =>
    cfg.evidence.filter((e) => e.kind === 'capacity' && e.room_id === room && inDate(e) && was(e)?.limit !== e.limit).map((e) => e.limit);
  const least = (...limits: (number | null | undefined)[]) => Math.min(...limits.filter((x): x is number => x !== null && x !== undefined));
  const rooms = said.rooms.map((r) => {
    const sent = next?.rooms.find((x) => x.room_id === r.room_id),
      room = cfg.inventory.rooms.find((x) => x.id === r.room_id),
      old = before?.inventory.rooms.find((x) => x.id === r.room_id),
      inUse = !!room && !room.archived && cfg.inventory.zones.some((z) => z.id === room.zone_id && !z.archived),
      limitChanged = room?.people !== old?.people,
      usable =
        inUse &&
        r.ready === 'yes' &&
        !(next && !sent) &&
        sent?.ready !== 'no' &&
        !(limitChanged && room?.people === null) &&
        !(room?.restrictions !== old?.restrictions && !!room?.restrictions.trim()),
      accessLost = !!room && room.accessible !== old?.accessible && room.accessible !== 'Yes';
    return {
      ...r,
      ready: usable ? r.ready : ('no' as const),
      limit: least(r.limit ?? 0, sent?.limit, limitChanged ? room?.people : null, ...evidenceLimits(r.room_id)),
      accessible: accessLost || sent?.accessible === 'no' ? ('no' as const) : r.accessible,
      medical: sent?.medical === 'no' ? ('no' as const) : r.medical,
      assisted: sent?.assisted === 'no' ? ('no' as const) : r.assisted,
    };
  });
  const people = (id: string) => {
    const c = b.counts.rooms.find((x) => x.room_id === id);
    return (c?.present ?? 0) + (c?.reserved ?? 0);
  };
  const taking = rooms.filter((r) => r.ready === 'yes'),
    narrowed = rooms.some((r, i) => r.ready !== said.rooms[i]!.ready || r.limit !== said.rooms[i]!.limit);
  let centre_limit = least(said.centre_limit ?? 0, next?.centre_limit, ...evidenceLimits(null));
  // Fewer places in the rooms are fewer places in the center. Whoever is still in a room that takes nobody new stays counted.
  if (narrowed)
    centre_limit = Math.min(
      centre_limit,
      rooms.reduce((n, r) => n + (r.ready === 'yes' ? r.limit : people(r.room_id)), 0),
    );
  if (next?.ready === 'no') reasons.push('CENTRE_FACTS_UNKNOWN_OR_NOT_READY');
  if (!taking.length) reasons.push('ACTIVE_ROOM_REQUIRED');
  if (b.counts.present + b.counts.reserved > centre_limit) reasons.push('CENTRE_OVER_CAPACITY');
  if (taking.some((r) => people(r.room_id) > r.limit)) reasons.push('ROOM_OVER_CAPACITY');
  return {
    approval,
    material: { ...said, centre_limit, rooms },
    reasons: [...new Set(reasons)],
    ended: reasons.some((r) => !PASSING.includes(r)),
    setup_changed,
  };
}

/**
 * The count in the rooms of the saved one. A room added to the setup since, or taken out of use, has nobody in it (`build` in
 * basis.ts refuses otherwise), and joins or leaves the saved count with the next approval, not by itself.
 */
function inSavedRooms(counter: CounterType, basis: BasisType | CountBasis): CounterType['counts'] {
  const now = new Map(basis.counts.rooms.map((r) => [r.room_id, r]));
  return {
    ...basis.counts,
    rooms: counter.counts.rooms.map(
      ({ room_id }) => now.get(room_id) ?? { room_id, present: 0, present_families: 0, reserved: 0, reserved_families: 0 },
    ),
  };
}
/** Whether the saved count still describes who is placed where, whatever rooms the setup has gained or lost since. */
export function countStands(counter: CounterType, basis: BasisType | CountBasis) {
  return (
    isDeepStrictEqual(counter.counts, inSavedRooms(counter, basis)) &&
    (counter.placement_hash ? counter.placement_hash === basis.placement_hash : counter.population_hash === basis.population_hash)
  );
}
/** What a counter saves after someone was checked in: the new count, in the rooms that were approved. */
export function countedAgain(counter: CounterType, basis: BasisType | CountBasis) {
  return {
    population_hash: basis.population_hash,
    placement_hash: basis.placement_hash,
    counts: inSavedRooms(counter, basis),
  };
}
