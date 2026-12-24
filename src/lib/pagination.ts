import type { ListQuery, Repository, Row } from '../ports/repository.ts';
import { AppError } from './errors.ts';

/**
 * Shared page slicing for read models built in memory (queues, inboxes, feeds). The repository's own `page()`
 * covers plain collection pages; these cover lists that are filtered or sorted by derived fields first.
 * Cursor formats are unchanged from the per-module versions they replace, so cursors issued before still work.
 */
interface Slice<T> {
  items: T[];
  next_cursor: string | null;
}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const unb64 = (s: string) => Buffer.from(s, 'base64url').toString('utf8');

/** An anchor cursor: the id of the last row returned, optionally prefixed (`pageAfterId`, `scanPage`). */
export const anchorCursor = (id: string, prefix = '') => b64(prefix + id);
/** The id an anchor cursor names, or '' when it was made for something else (another prefix: other filters or access). */
export function anchorId(cursor: string, prefix = ''): string {
  const raw = unb64(cursor);
  return raw.startsWith(prefix) ? raw.slice(prefix.length) : '';
}
export const listChanged = () => new AppError(400, 'INVALID_CURSOR', 'The list changed since it was loaded. Reload it and try again.');

/**
 * Anchor cursor: the id of the last row returned (optionally prefixed). `rows` must already be in page order.
 * An id that is not in the list is a 400 INVALID_CURSOR.
 */
export function pageAfterId<T extends { id: string }>(
  rows: readonly T[],
  cursor: string | undefined,
  limit: number,
  prefix = '',
): Slice<T> {
  let start = 0;
  if (cursor) {
    const id = anchorId(cursor, prefix);
    start = rows.findIndex((r) => r.id === id) + 1;
    if (start === 0) throw listChanged();
  }
  const items = rows.slice(start, start + limit);
  const last = items.at(-1);
  return { items, next_cursor: start + limit < rows.length && last ? anchorCursor(last.id, prefix) : null };
}

/** Rows `scanPage` reads at a time once the first, page-sized read did not fill the page. */
const SCAN_CHUNK = 500;
/**
 * One page of a list whose rows are checked one by one (who may see it, a filter the database cannot apply), whatever
 * the size of the list (edge check X3 and X4, 25 Dec 2026: two such lists read every row first and refused past 500).
 * It walks the collection in its own order, (created_at, id), from `cursor`, and stops at the first row past the page.
 *
 * `narrow` is the cheap check of a whole batch (batched reads); `read` is the full check of one row and what the list
 * shows for it, or null when the row is not on the list. `after` is the row the next page starts after, null at the
 * true end of the list. One request reads at most `budget` rows: past it the page is given as it is, short or empty,
 * with `after` set, so nothing is ever left out without a next page.
 */
export async function scanPage<T extends Row, V>(
  repo: Repository<T>,
  query: Pick<ListQuery<T>, 'in' | 'where' | 'range'>,
  page: { limit: number; cursor: string | null; budget: number },
  narrow: (rows: T[]) => Promise<T[]>,
  read: (row: T) => Promise<V | null>,
): Promise<{ items: V[]; after: T | null }> {
  const items: V[] = [];
  let last: T | null = null;
  let at = page.cursor;
  let left = page.budget;
  let size = page.limit + 1;
  for (;;) {
    const got = await repo.list({ ...query, limit: Math.min(size, left), cursor: at });
    for (const row of await narrow(got.items)) {
      const value = await read(row);
      if (value === null) continue;
      if (items.length === page.limit) return { items, after: last };
      items.push(value);
      last = row;
    }
    at = got.next_cursor;
    left -= got.items.length;
    if (!at) return { items, after: null };
    if (left <= 0) return { items, after: got.items.at(-1) ?? null };
    size = SCAN_CHUNK;
  }
}

/**
 * Opt-in paging for lists that always returned everything: with neither `limit` nor `cursor` the whole list comes back
 * (next_cursor null) as before; otherwise it is pageAfterId with a default limit of 50 (v1.1.1 duplicates, v1.1.2 lists).
 */
export function optionalPageAfterId<T extends { id: string }>(
  rows: readonly T[],
  cursor: string | undefined,
  limit: number | undefined,
): Slice<T> {
  return limit !== undefined || cursor ? pageAfterId(rows, cursor, limit ?? 50) : { items: [...rows], next_cursor: null };
}

/**
 * Keyset cursor `<key>|<id>` over rows sorted newest first by (key desc, id desc); the next page starts after it.
 * `onMalformed: 'error'` answers a cursor without a separator with 400 VALIDATION_FAILED; 'empty' gives an empty page.
 */
export function keysetPageDesc<T extends { id: string }>(
  sortedDesc: readonly T[],
  key: (r: T) => string,
  cursor: string | undefined,
  limit: number,
  onMalformed: 'error' | 'empty',
): Slice<T> {
  let start = 0;
  if (cursor) {
    const raw = unb64(cursor);
    const i = raw.lastIndexOf('|');
    if (i < 1) {
      if (onMalformed === 'error')
        throw new AppError(400, 'VALIDATION_FAILED', 'The list changed since it was loaded. Reload it and try again.', { field: 'cursor' });
      return { items: [], next_cursor: null };
    }
    const at = raw.slice(0, i);
    const id = raw.slice(i + 1);
    start = sortedDesc.findIndex((r) => key(r) < at || (key(r) === at && r.id < id));
    if (start < 0) return { items: [], next_cursor: null };
  }
  const items = sortedDesc.slice(start, start + limit);
  const last = items.at(-1);
  return { items, next_cursor: start + limit < sortedDesc.length && last ? b64(`${key(last)}|${last.id}`) : null };
}

/** Newest first by (key desc, id desc). */
export const byKeyDesc =
  <T extends { id: string }>(key: (r: T) => string) =>
  (a: T, b: T) =>
    key(b).localeCompare(key(a)) || b.id.localeCompare(a.id);
