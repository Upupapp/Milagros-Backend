/**
 * What relief keeps under a program's key, for when the program itself is deleted (catalog/service.ts). A program made later
 * under the same name gets the same key.
 */
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';

/**
 * Whether families' relief requests belong to it: they chose it, or a request that named no program was approved under it.
 * One that was never sent is no request yet.
 */
export async function hasReliefRequests(tx: RepositoryFactory, programKey: string): Promise<boolean> {
  const stages = await tx.repo(C.reliefIntakes).countBy('stage', { where: { program_key: programKey } });
  if (Object.keys(stages).some((stage) => stage !== 'draft')) return true;
  return (await tx.repo(C.reliefCoverageClaims).count({ program_key: programKey })) > 0;
}

/**
 * The people who review its relief requests stop with it, or a later program of the same name would start with them. Their
 * rows stay, not active, with their history. Returns whose they were.
 */
export async function endProgramReviews(
  tx: RepositoryFactory,
  programKey: string,
  by: { user_id: string; person_id: string; at: string },
): Promise<string[]> {
  const repo = tx.repo(C.reliefIntakeAssignments);
  const ended: string[] = [];
  for (const was of await repo.all({ program_key: programKey, active: true })) {
    const snapshot = {
      person_id: was.person_id,
      scope_key: was.scope_key,
      program_key: was.program_key,
      program_label: was.program_label,
      active: false,
      recorded_at: by.at,
    };
    const row = await repo.update(was.id, snapshot, was.version);
    await tx.repo(C.reliefIntakeAssignmentHistory).insert({
      assignment_id: row.id,
      assignment_version: row.version,
      actor_user_id: by.user_id,
      acting_person_id: by.person_id,
      snapshot,
    });
    ended.push(was.person_id);
  }
  return ended;
}
