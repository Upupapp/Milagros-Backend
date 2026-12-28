import type { FastifyRequest } from 'fastify';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { C, type EvacuationCentreRow } from '../../data/collections.ts';
import { activeRooms, blockers, bounded, sourceHash, type Facts } from './basis.ts';
import type { CounterType, DeclarationType, MaterialType } from './schemas.ts';

/**
 * 28 Dec 2026: the approval check-in goes by. An open center's staff sent its readiness again on a disaster night, and every
 * next family was refused at the door until another person approved it. While only a newer version of the readiness is a draft,
 * waits or was returned, the last approved one goes on, made stricter by that version. A changed profile or setup ends it, as
 * before, and a center that was never approved stays closed.
 */
type Approved = DeclarationType & { decision: NonNullable<DeclarationType['decision']> };
const isApproved = (d: DeclarationType): d is Approved => d.state === 'approved' && d.decision?.kind === 'approved';

/** The declaration as it is and, unless that is the approved one, every earlier state of it. */
async function versions(tx: RepositoryFactory, newest: DeclarationType): Promise<DeclarationType[]> {
  if (isApproved(newest)) return [newest];
  const rows = await tx.repo(C.readinessHistory).find({ where: { centre_id: newest.centre_id }, limit: 501 });
  bounded(rows.length);
  return [newest, ...rows.map((h) => h.snapshot)];
}

/** The approved facts, made stricter by a newer version. What that one leaves blank or unknown says nothing. */
function stricter(said: MaterialType, next: MaterialType): MaterialType {
  const least = (a: number | null, b: number | null | undefined) => (a === null ? a : Math.min(a, b ?? a));
  const ends = [said.expires, next.expires].filter((x) => x !== null).sort((a, b) => Date.parse(a) - Date.parse(b));
  return {
    ...said,
    expires: ends[0] ?? null,
    centre_limit: least(said.centre_limit, next.centre_limit),
    rooms: said.rooms.map((r): MaterialType['rooms'][number] => {
      const sent = next.rooms.find((x) => x.room_id === r.room_id);
      return {
        ...r,
        ready: !sent || sent.ready === 'no' ? 'no' : r.ready,
        limit: least(r.limit, sent?.limit),
        accessible: sent?.accessible === 'no' ? 'no' : r.accessible,
        medical: sent?.medical === 'no' ? 'no' : r.medical,
        // Whoever needs help can't use a room that is hard to get into.
        assisted: sent?.assisted === 'no' || sent?.accessible === 'no' ? 'no' : r.assisted,
      };
    }),
  };
}

/** Too many people inside for a limit: check-in opens again by itself when somebody leaves, without a new approval. */
const PASSING = ['CENTRE_OVER_CAPACITY', 'ROOM_OVER_CAPACITY'];

export interface Standing {
  approval: Approved;
  /** What was approved, made stricter by the newest version. A room that takes nobody new is `ready: 'no'`. */
  material: MaterialType;
  /** Why nobody can be checked in now; empty while the approval holds. */
  reasons: string[];
  /** The approval no longer holds, so only a new one opens the center again. */
  ended: boolean;
}

/**
 * The approval in force with its numbers as they count now, or null when the center was never approved.
 *
 * It ends as it always did: by its own dates, by evidence that ran out, and by any change of the profile or setup. It also ends
 * once a newer version said the center isn't ready, and stays ended when that version is sent again or returned. Otherwise the
 * newest version, returned or not, only lowers it. A room with more people than such a lowered limit takes nobody new, which the
 * check of the free places does; the other rooms go on.
 */
export async function standing(
  req: FastifyRequest,
  tx: RepositoryFactory,
  b: Facts,
  newest: DeclarationType | null,
): Promise<Standing | null> {
  if (!newest) return null;
  const all = await versions(tx, newest),
    approval = all.filter(isApproved).sort((x, y) => y.version - x.version)[0];
  if (!approval) return null;
  const reasons = await blockers(req, tx, b, approval.material);
  if (approval.decision.material_version !== approval.material_version || approval.decision.source_hash !== b.source_hash)
    reasons.push('APPROVED_MATERIAL_CHANGED');
  let material = approval.material;
  if (newest !== approval) {
    material = stricter(material, newest.material);
    const { expires, centre_limit, rooms } = material;
    if (all.some((d) => d.version > approval.version && d.material.ready === 'no')) reasons.push('CENTRE_FACTS_UNKNOWN_OR_NOT_READY');
    if (expires && Date.parse(expires) <= req.server.deps.clock.now().getTime()) reasons.push('SOURCE_ENDED');
    if (!rooms.some((r) => r.ready === 'yes')) reasons.push('ACTIVE_ROOM_REQUIRED');
    if (centre_limit !== null && b.counts.present + b.counts.reserved > centre_limit) reasons.push('CENTRE_OVER_CAPACITY');
  }
  return { approval, material, reasons: [...new Set(reasons)], ended: reasons.some((r) => !PASSING.includes(r)) };
}

/**
 * Whether check-in goes by an approval now, for staff who aren't shown the private details: worked out from the setup and the saved
 * count, without reading who is inside. Until 28 Dec 2026 they read "open" at a center whose approval had ended.
 */
export async function approvalHolds(
  req: FastifyRequest,
  tx: RepositoryFactory,
  centre: EvacuationCentreRow,
  newest: DeclarationType | null,
  counter: CounterType | null,
) {
  const cfg = await tx.repo(C.centreConfigurations).findOne({ centre_id: centre.id }),
    profile_revision = centre.profile_state?.content_revision;
  if (!cfg || !counter || !profile_revision || cfg.profile_revision !== profile_revision) return false;
  if (await tx.repo(C.arrivalSources).findOne({ centre_id: centre.id })) return false;
  const rooms = activeRooms(cfg),
    nobody = { present: 0, present_families: 0, reserved: 0, reserved_families: 0 };
  const force = await standing(
    req,
    tx,
    {
      configuration_id: cfg.id,
      profile_revision,
      inventory_revision: cfg.inventory_revision,
      policy_revision: cfg.policy_revision,
      source_hash: sourceHash(profile_revision, cfg),
      rooms,
      counts: {
        ...counter.counts,
        rooms: rooms.map(({ room_id }) => counter.counts.rooms.find((r) => r.room_id === room_id) ?? { room_id, ...nobody }),
      },
    },
    newest,
  );
  return !!force && !force.ended && force.approval.decision.opening_generation === counter.generation;
}
