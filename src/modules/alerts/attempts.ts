/** The stored attempts to message a resident about an advisory: each change of one is kept in its history. */
import { C, type AlertDeliveryRow } from '../../data/collections.ts';
import type { Patch, RepositoryFactory } from '../../ports/repository.ts';

export const historyOf = (row: AlertDeliveryRow, at: string, action: string) => ({
  delivery_id: row.id,
  attempt_id: row.attempt_id,
  recorded_at: at,
  action,
  snapshot: row,
});
export async function change(tx: RepositoryFactory, row: AlertDeliveryRow, patch: Patch<AlertDeliveryRow>, at: string, action: string) {
  const saved = await tx.repo(C.alertDeliveries).update(row.id, patch, row.version);
  await tx.repo(C.alertDeliveryHistory).insert(historyOf(saved, at, action));
  return saved;
}
const CANCEL_AT_ONCE = 500;
/** The `error` of a message that was still waiting when its advisory was withdrawn or replaced: it is never sent. */
export const WITHDRAWN = 'Advisory withdrawn or superseded';
/**
 * Cancels the messages of a withdrawn or replaced advisory that are still waiting, up to CANCEL_AT_ONCE in one unit; how
 * many it did. The withdrawal does the first ones itself; the advisory's sending job finds it withdrawn and does the
 * rest, so none of them is sent and withdrawing answers at once however many were waiting.
 */
export async function cancelWaiting(tx: RepositoryFactory, advisoryId: string, at: string) {
  const rows = await tx.repo(C.alertDeliveries).find({ where: { advisory_id: advisoryId, state: 'queued' }, limit: CANCEL_AT_ONCE });
  for (const d of rows) await change(tx, d, { state: 'cancelled', retry_eligible: false, error: WITHDRAWN }, at, 'withdrawal_cancel');
  return rows.length;
}
