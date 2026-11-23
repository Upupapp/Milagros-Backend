import { AppError } from '../lib/errors.ts';
import type { RepositoryFactory } from './repository.ts';
export type ReliefOperation =
  | 'receive_stock'
  | 'adjust_stock'
  | 'submit'
  | 'approve'
  | 'reserve'
  | 'cancel'
  | 'expire_reservation'
  | 'issue'
  | 'distribute'
  | 'receipt'
  | 'return_stock';
export interface ReliefAuthorization {
  revision: string;
  precision: number;
  reservation_seconds: number;
  separate_issuer: boolean;
  separate_receiver: boolean;
  coverage_keys: string[];
  allow_unknown_expiry: boolean;
}
/** Accepted policy/source must join same transaction as ledger/reservation/coverage/confirmation/history/audit.
 * An external eligibility or stock authority requires a separately approved durable protocol, not HTTP200.
 */
export interface ReliefAuthority {
  readonly kind: 'unavailable' | 'test_only';
  authorize(
    tx: RepositoryFactory,
    input: {
      operation: ReliefOperation;
      actor_user_id: string;
      acting_person_id: string;
      warehouse_id: string;
      item_id: string;
      cycle_id: string | null;
      family_id: string | null;
      centre_id: string | null;
      person_keys: string[];
      request_id: string | null;
    },
  ): Promise<ReliefAuthorization>;
  assertCentreScope(tx: RepositoryFactory, input: { actor_user_id: string; acting_person_id: string; centre_ids: string[] }): Promise<void>;
}
export class UnavailableReliefAuthority implements ReliefAuthority {
  readonly kind = 'unavailable' as const;
  async authorize(_tx: RepositoryFactory, _input: Parameters<ReliefAuthority['authorize']>[1]): Promise<never> {
    throw new AppError(
      503,
      'RELIEF_POLICY_UNAVAILABLE',
      'Accepted unit/eligibility/cycle/overlap/physical-actor/reservation/return policy is unavailable',
    );
  }
  async assertCentreScope(_tx: RepositoryFactory, input: Parameters<ReliefAuthority['assertCentreScope']>[1]): Promise<void> {
    if (input.centre_ids.length)
      throw new AppError(
        503,
        'RELIEF_CENTRE_DEPENDENCY_UNAVAILABLE',
        'Centre and coverage details are not available right now. Try again shortly.',
      );
  }
}
