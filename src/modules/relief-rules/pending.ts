/**
 * Sakuna live test S7.11 (25 Dec 2026): a program's allowance saved as a draft but never published. Starting the next
 * round saved the program's allowance with the new operation and was left before the publish, so the program still
 * gave relief in the old round, the new round had no program, and closing the old round left no open operation taking
 * app requests. This tells the pages (and the close) that the change is unfinished.
 *
 * Pending means both: the draft was saved after the last publish (its version is newer than the draft version the last
 * publish recorded in the history), and what it saved differs from what is published (a different material hash, or an
 * unfinished draft with none). A draft published as it is, or saved back to the published settings, is not pending.
 */
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { assertWithin } from '../../lib/row-limits.ts';
import type { HeadData } from './schemas.ts';

const isId = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export async function pendingDraft(tx: RepositoryFactory, head: Pick<HeadData, 'program_key' | 'active' | 'draft'> | null) {
  const draft = head?.draft;
  if (!head || !draft) return null;
  if (head.active && draft.preview.material_hash === head.active.material_hash) return null;
  const published = await tx
    .repo(C.reliefRuleHistory)
    .project({ where: { program_key: head.program_key, action: 'publish' }, limit: 501 }, ['draft_version']);
  assertWithin(published.length, 500, 'rule history', { message: 'Too many allowance changes to check here' });
  const last = Math.max(0, ...published.map((r) => r.draft_version ?? 0));
  if (last >= draft.version) return null;
  const cycle = isId(draft.form.cycle_id) ? draft.form.cycle_id : null;
  return {
    draft_version: draft.version,
    saved_at: draft.updated_at,
    cycle_id: cycle,
    /** The draft names another operation than the published allowance: an unfinished move. */
    moves_operation: !!head.active && !!cycle && cycle !== head.active.material.cycle_id,
  };
}
