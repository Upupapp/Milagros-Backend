import type { Delta, Placement } from '../modules/evacuees/transitions.ts';
import type { RepositoryFactory } from './repository.ts';
import { AppError } from '../lib/errors.ts';

/** Proposed S05 integration boundary; requires acceptance before any runtime adapter can enable admissions.
 * No remote side effect may be hidden in this port: changes must join the SAME transaction as S06 state,
 * command ledger, consumed physical confirmations, history and audit. A remote authority needs a separately
 * designed durable reservation/outbox protocol; a successful HTTP call is not an atomic local commit.
 */
export interface EvacuationAuthority {
  apply(tx: RepositoryFactory, input: {
    actor_user_id: string; acting_person_id: string;
    centre_versions: Record<string, number>;
    /** Canonical current needs revision, not unchecked client accessibility booleans. */
    family_id: string; needs_revision: number;
    destinations: Placement[]; deltas: Delta[];
  }): Promise<void>;
}

/** Not wired into app dependencies. Deliberately cannot turn legacy/sample occupancy into admission authority. */
export class UnavailableEvacuationAuthority implements EvacuationAuthority {
  async apply(_tx: RepositoryFactory, _input: Parameters<EvacuationAuthority['apply']>[1]): Promise<never> {
    throw new AppError(503, 'EVAC_CENTRE_AUTHORITY_UNAVAILABLE', 'S05 centre, room, capacity and accessibility authority is not available');
  }
}
