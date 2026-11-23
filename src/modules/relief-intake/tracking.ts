import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';

/** Called in the same transaction as a citizen-visible change, including future physical/variance-only updates.
 * Legacy A rows use their durable intake revision as a read-only baseline until the next actual write.
 */
export async function advancePublicTracking(tx: RepositoryFactory, intakeId: string, baseline: number) {
  const row = await tx.repo(C.reliefTrackingRevisions).findOne({ intake_id: intakeId }),
    version = (row?.public_version ?? baseline) + 1;
  if (!Number.isSafeInteger(version) || version < 1)
    throw new AppError(503, 'TRACKING_REVISION_UNAVAILABLE', 'The public status cannot be shown right now. Try again shortly.');
  if (row) await tx.repo(C.reliefTrackingRevisions).update(row.id, { public_version: version }, row.version);
  else await tx.repo(C.reliefTrackingRevisions).insert({ intake_id: intakeId, public_version: version });
  return version;
}
export async function publicTrackingRevision(tx: RepositoryFactory, intakeId: string, baseline: number) {
  return (await tx.repo(C.reliefTrackingRevisions).findOne({ intake_id: intakeId }))?.public_version ?? baseline;
}
