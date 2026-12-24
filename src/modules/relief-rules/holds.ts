import type { z } from 'zod';
import type { ProgramWindowRow } from '../../data/collections.ts';
import { bodyHash } from '../relief-intake/service.ts';
import { termsVersion } from '../tulong/windows.ts';
import type { Material, Publication } from './schemas.ts';

type Pub = z.infer<typeof Publication>;
type Mat = z.infer<typeof Material>;
interface CycleLike {
  active: boolean;
  opens_at: string;
  closes_at: string;
  closed_at?: string | null;
  archived_at?: string | null | undefined;
  /** Stage C (21 Dec 2026): a draft operation is never open and holds nothing. */
  draft?: boolean | undefined;
}

/**
 * Live test 24 Dec 2026 (G2.8): a relief operation that has ended, as its status reads closed or archived
 * (relief/catalogue.ts presentCycle): closed or archived, or, once out of draft, made inactive or past its closing time.
 * A draft or a scheduled operation has not ended.
 */
export function operationEnded(cycle: CycleLike, at: string) {
  if (cycle.archived_at || cycle.closed_at) return true;
  return !cycle.draft && (!cycle.active || Date.parse(cycle.closes_at) < Date.parse(at));
}

/**
 * Whether a rule was published for the program as it is now: the same published version of the service, and the same terms
 * (`termsVersion`). Applications to the program do not change it.
 */
export const programHolds = (policy: Mat, svc: { published_version: number | null }, window: ProgramWindowRow | null) =>
  policy.eligibility.service_version === svc.published_version && policy.eligibility.window_version === termsVersion(window);

/**
 * Relief plan 4.2 (owner's decision D1, 18 Dec 2026): an approval is not stranded when the program's rule is published
 * again, for a new relief operation or a new allowance. It still holds while the rule is not stopped ("Stop giving
 * relief now" is the revoke) and the active rule gives the same item in the same unit. The amount, the period or the
 * operation may change; an approval keeps what it approved.
 */
export function publicationHolds(
  active: Pub | null | undefined,
  approved: { id: string; revision: number; material_hash: string },
  policy: Mat,
) {
  if (!active) return false;
  if (active.id === approved.id) return active.material_hash === approved.material_hash && active.revision === approved.revision;
  const now = active.material.items[0],
    then = policy.items[0];
  return now.item_id === then.item_id && bodyHash(now.unit) === bodyHash(then.unit);
}

/** A relief operation (cycle) takes new work while it is open: not a draft, active, started, and not past its end. */
export function operationOpen(cycle: CycleLike, at: string) {
  const t = Date.parse(at);
  return !cycle.draft && cycle.active && t >= Date.parse(cycle.opens_at) && t <= Date.parse(cycle.closes_at);
}

/**
 * After an operation closes, approved packs can still be handed out until their hold ends (plan 3.4.2 rule 9): a
 * reservation that has not run out, or, before any reservation, the rule's hold time counted from the close (no limit
 * when the rule keeps stock reserved until it is handed out).
 */
export function closedButHeld(
  cycle: CycleLike,
  at: string,
  policy: Mat,
  reservation: { state: string; expires_at: string | null } | null | undefined,
) {
  if (cycle.draft) return false;
  if (operationOpen(cycle, at)) return true;
  if (Date.parse(at) < Date.parse(cycle.opens_at)) return false;
  if (reservation && reservation.state === 'active')
    return reservation.expires_at === null || Date.parse(at) < Date.parse(reservation.expires_at);
  const validity = policy.reservation.validity;
  if (validity.kind === 'no_auto_expiry') return true;
  const closed = Date.parse(cycle.closed_at ?? cycle.closes_at);
  return Date.parse(at) < Math.min(closed, Date.parse(cycle.closes_at)) + validity.seconds * 1000;
}
