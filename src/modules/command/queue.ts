import { C, type CommandCaseRow } from '../../data/collections.ts';
import { InvalidCursorError, type ListQuery, type Page, type RepositoryFactory } from '../../ports/repository.ts';
import { Phase } from './schemas.ts';

const isClosed = (phase: CommandCaseRow['phase']) => phase === 'closed' || phase === 'legacy_closed';
const OPEN = Phase.options.filter((p) => !isClosed(p));
const CLOSED = Phase.options.filter(isClosed);

export interface QueueQuery {
  limit: number;
  cursor?: string | undefined;
  phase?: CommandCaseRow['phase'] | undefined;
  event_id?: string | undefined;
  open_only?: 'true' | undefined;
  order?: 'received' | 'open_first' | undefined;
}

/**
 * The staff incident queue, oldest first by when a report was received. `open_first` reads the open reports to their end
 * and then the closed ones, each part by the store's own (created_at, id) cursor, so no page skips or repeats a report
 * whose step did not change. Its cursor names the part it is in ("open." or "closed."), so it is refused in the other
 * order, and the other order's cursor is refused here (400 INVALID_CURSOR). `tx` is one read unit: a page can hold the
 * end of the open part and the start of the closed one, and a report closed between the two reads would be in both.
 */
export async function incidentQueue(
  tx: RepositoryFactory,
  q: QueueQuery,
  scope: NonNullable<ListQuery<CommandCaseRow>['in']>,
): Promise<Page<CommandCaseRow>> {
  const cases = tx.repo(C.commandCases);
  const where: Partial<CommandCaseRow> = {
    ...(q.phase ? { phase: q.phase } : {}),
    ...(q.event_id ? { event_id: q.event_id === 'none' ? null : q.event_id } : {}),
  };
  if (q.order !== 'open_first')
    return cases.list({ limit: q.limit, cursor: q.cursor ?? null, where, in: q.open_only ? { ...scope, phase: OPEN } : scope });

  const at = /^(open|closed)\.(.*)$/.exec(q.cursor ?? 'open.');
  if (!at) throw new InvalidCursorError('not a cursor of the open_first order');
  const closed = (limit: number, cursor: string | null) => cases.list({ limit, cursor, where, in: { ...scope, phase: CLOSED } });
  const next = (part: 'open' | 'closed', cursor: string | null) => (cursor ? `${part}.${cursor}` : null);
  if (at[1] === 'closed') {
    if (q.open_only) return { items: [], next_cursor: null };
    const page = await closed(q.limit, at[2] || null);
    return { items: page.items, next_cursor: next('closed', page.next_cursor) };
  }
  const open = await cases.list({ limit: q.limit, cursor: at[2] || null, where, in: { ...scope, phase: OPEN } });
  if (open.next_cursor || q.open_only) return { items: open.items, next_cursor: next('open', open.next_cursor) };
  const left = q.limit - open.items.length;
  // The open part ended exactly at the page's end: the closed part, if there is one, starts the next page.
  if (left === 0) return { items: open.items, next_cursor: (await closed(1, null)).items.length ? 'closed.' : null };
  const rest = await closed(left, null);
  return { items: [...open.items, ...rest.items], next_cursor: next('closed', rest.next_cursor) };
}
