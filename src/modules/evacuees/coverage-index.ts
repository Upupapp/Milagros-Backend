import { C, type EvacuationRow } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { evacuationFamily } from './identity.ts';

/** Additive lineage recorded with the normal history write. Never backfills unknown historical identity.
 * Departed aliases remain here even when the live placement index moves to another family.
 */
export async function recordCoverageLineage(tx: RepositoryFactory, row: EvacuationRow, registration = false) {
  const identity = await evacuationFamily(tx, row.family_id),
    prior = await tx.repo(C.evacuationCoverageHeads).findOne({ aggregate_id: row.id });
  const complete = prior
    ? prior.complete_from_registration && [row.version, row.version - 1].includes(prior.aggregate_version)
    : registration && row.version === 1;
  const data = {
    aggregate_id: row.id,
    aggregate_version: row.version,
    history_count: (prior?.history_count ?? 0) + 1,
    complete_from_registration: complete,
    identity_fingerprint: identity.fingerprint,
  };
  if (prior) await tx.repo(C.evacuationCoverageHeads).update(prior.id, data, prior.version);
  else await tx.repo(C.evacuationCoverageHeads).insert(data);
  for (const member_id of identity.member_ids) {
    const member_key = identity.member_keys[member_id]!;
    if (!(await tx.repo(C.evacuationCoverageMembers).findOne({ aggregate_id: row.id, member_key, member_id })))
      await tx.repo(C.evacuationCoverageMembers).insert({ aggregate_id: row.id, member_key, member_id });
  }
}
