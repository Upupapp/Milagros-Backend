import type { RepositoryFactory } from './repository.ts';
import { AppError } from '../lib/errors.ts';
/** A physical place in a centre. Same shape as the evacuees module's own Placement. */
export interface Placement {
  centre_id: string;
  room_id: string;
}
/** A change in a placement's counts. Same shape as the evacuees module's own Delta. */
export interface Delta {
  placement: Placement;
  present: number;
  reserved: number;
}

/** Proposed S05 integration boundary; requires acceptance before any runtime adapter can enable admissions.
 * No remote side effect may be hidden in this port: changes must join the SAME transaction as S06 state,
 * command ledger, consumed physical confirmations, history and audit. A remote authority needs a separately
 * designed durable reservation/outbox protocol; a successful HTTP call is not an atomic local commit.
 */
export interface EvacuationAuthority {
  readonly kind: 'unavailable' | 'test_only';
  /** Recheck current full scope for recorded current AND historical centre references before reads/replay/paging.
   * This is not a readiness/capacity assertion. Empty identity-only registries need no centre authority.
   */
  assertScope(tx: RepositoryFactory, input: { actor_user_id: string; acting_person_id: string; placements: Placement[] }): Promise<void>;
  apply(
    tx: RepositoryFactory,
    input: {
      actor_user_id: string;
      acting_person_id: string;
      centre_versions: Record<string, number>;
      /** Canonical current needs revision, not unchecked client accessibility booleans. */
      family_id: string;
      needs_revision: number;
      /** Every active affected centre/room (including unchanged source placements) requires current full scope.
       * Positive admission/reservation additionally needs authoritative current readiness, room capacity and
       * accessibility/needs policy. Negative releases must not fabricate physical return or receiving acknowledgement.
       */
      destinations: Placement[];
      deltas: Delta[];
    },
  ): Promise<void>;
}

/** Runtime default: deliberately cannot turn legacy/sample occupancy into admission authority. */
export class UnavailableEvacuationAuthority implements EvacuationAuthority {
  readonly kind = 'unavailable' as const;
  async assertScope(_tx: RepositoryFactory, input: Parameters<EvacuationAuthority['assertScope']>[1]): Promise<void> {
    if (input.placements.length)
      throw new AppError(
        503,
        'EVAC_CENTRE_AUTHORITY_UNAVAILABLE',
        'Your center assignments cannot be checked right now, so earlier private results are hidden. Try again shortly.',
      );
  }
  async apply(_tx: RepositoryFactory, _input: Parameters<EvacuationAuthority['apply']>[1]): Promise<never> {
    throw new AppError(
      503,
      'EVAC_CENTRE_AUTHORITY_UNAVAILABLE',
      'Center, room, capacity and accessibility details are not available right now. Try again shortly.',
    );
  }
}
