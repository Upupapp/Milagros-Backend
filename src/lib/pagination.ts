import { AppError } from './errors.ts';

/**
 * Shared page slicing for read models built in memory (queues, inboxes, feeds). The repository's own `page()`
 * covers plain collection pages; these cover lists that are filtered or sorted by derived fields first.
 * Cursor formats are unchanged from the per-module versions they replace, so cursors issued before still work.
 */
export interface Slice<T> {
  items: T[];
  next_cursor: string | null;
}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const unb64 = (s: string) => Buffer.from(s, 'base64url').toString('utf8');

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
    const raw = unb64(cursor);
    const id = raw.startsWith(prefix) ? raw.slice(prefix.length) : '';
    start = rows.findIndex((r) => r.id === id) + 1;
    if (start === 0) throw new AppError(400, 'INVALID_CURSOR', 'The list changed since it was loaded. Reload it and try again.');
  }
  const items = rows.slice(start, start + limit);
  const last = items.at(-1);
  return { items, next_cursor: start + limit < rows.length && last ? b64(prefix + last.id) : null };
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
