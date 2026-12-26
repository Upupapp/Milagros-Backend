/**
 * Reading the audit log for GET /staff/audit-log (26 Dec 2026): one page, newest first, asked of the database with a
 * limit. Before, every page read the whole log. Rows are written by audit.ts; what they may say is in policy.ts, which
 * record they are about in records.ts.
 */
import { C, type AuditLogRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { anchorCursor, anchorId, listChanged } from '../../lib/pagination.ts';
import { manilaDays } from '../../lib/time.ts';
import type { FindQuery, RepositoryFactory } from '../../ports/repository.ts';
import { isLook } from './policy.ts';
import { byNumber, findRecord, recordsOf, type RecordRows } from './records.ts';

const FIELDS = ['id', 'created_at', 'action', 'actor_user_id'] as const;
/** As much of a row as its place in the log and `keep` need. */
type Slim = Pick<AuditLogRow, (typeof FIELDS)[number]>;
type Match = Pick<FindQuery<AuditLogRow>, 'where' | 'in'>;

interface Question {
  /** Rows that match any of these. */
  any: Match[];
  /** Half-open range of UTC time. */
  time: { gte?: string; lt?: string };
  /** What the database can't be asked: rows are read and sorted out here. */
  keep?: ((r: Slim) => boolean) | undefined;
}

/** What staff can ask of the log. Everything given applies. */
interface LogFilter {
  entity?: string | undefined;
  entity_id?: string | undefined;
  actor_person_id?: string | undefined;
  action?: string | undefined;
  /** Whole days in Manila, both included. */
  from?: string | undefined;
  to?: string | undefined;
  kind?: 'changes' | 'looks' | undefined;
  actor?: 'resident' | 'system' | undefined;
  /** With `entity` and `entity_id`: every row of that record, under whatever kind and id it is filed. */
  related?: '1' | undefined;
  /** The same for the record that has this number. */
  number?: string | undefined;
}

/** The new questions this server understands, sent with every answer so the portal knows what it may ask. */
export const LOG_FILTERS = ['from', 'to', 'kind', 'actor', 'entities', 'related', 'number'] as const;

const listed = (v = '') => [...new Set(v.split(',').map((s) => s.trim()))].filter(Boolean);

function logQuestion(f: LogFilter, record: RecordRows | null): Question {
  if (f.from && f.to && f.to < f.from)
    throw new AppError(400, 'VALIDATION_FAILED', 'The last day is before the first day. Choose a later last day.', { field: 'to' });
  const where: Partial<AuditLogRow> = {};
  const ins: NonNullable<Match['in']> = {};
  if (f.actor_person_id) where.actor_person_id = f.actor_person_id;
  if (f.action) where.action = f.action;
  // Nobody of the staff signed in: a resident in the app, or the system by itself (then no user either).
  if (f.actor) ins.actor_person_id = [null];
  if (f.actor === 'system') ins.actor_user_id = [null];
  const checks: ((r: Slim) => boolean)[] = [];
  if (f.actor === 'resident') checks.push((r) => r.actor_user_id !== null);
  if (f.kind) checks.push((r) => isLook(r.action) === (f.kind === 'looks'));
  const any: Match[] = [];
  if (record) {
    any.push({ where, in: { ...ins, entity: record.kinds, entity_id: record.ids } });
    if (record.own) any.push({ where: { ...where, actor_user_id: record.own.user }, in: { ...ins, entity: record.own.kinds } });
  } else {
    const kinds = listed(f.entity);
    if (kinds.length === 1) where.entity = kinds[0]!;
    if (kinds.length > 1) ins.entity = kinds;
    if (f.entity_id) where.entity_id = f.entity_id;
    any.push({ where, in: ins });
  }
  return {
    any,
    time: manilaDays(f.from, f.to),
    keep: checks.length ? (r) => checks.every((c) => c(r)) : undefined,
  };
}

const newestFirst = (a: Slim, b: Slim) => (a.created_at === b.created_at ? (a.id < b.id ? 1 : -1) : a.created_at < b.created_at ? 1 : -1);

type Read = (query: FindQuery<AuditLogRow>) => Promise<Slim[]>;

/** The `n` newest rows that come after `after`: first the others of the very same moment, then the older ones. */
async function next(read: Read, q: Question, after: Slim | null, n: number): Promise<Slim[]> {
  const { gte, lt } = q.time;
  const at = after?.created_at;
  const older = at !== undefined && (lt === undefined || at < lt) ? at : lt;
  const got = new Map<string, Slim>();
  for (const { where, in: ins } of q.any) {
    const same =
      after && older === at && (gte === undefined || after.created_at >= gte)
        ? await read({ where: { ...where, created_at: after.created_at }, in: ins, range: { field: 'id', lt: after.id }, limit: n })
        : [];
    const rest =
      same.length < n ? await read({ where, in: ins, range: { field: 'created_at', gte, lt: older }, limit: n - same.length }) : [];
    for (const r of [...same, ...rest]) got.set(r.id, r);
  }
  const rows = [...got.values()];
  return q.any.length > 1 ? rows.sort(newestFirst).slice(0, n) : rows;
}

const MARK = 'a:';
/** Rows read at a time, and at most for one page, when they have to be sorted out here. */
const BLOCK = 500;
const BUDGET = 5_000;

/**
 * One page, newest first. The page mark names the last row read, so rows that arrive meanwhile never move a page. A page
 * without `keep` reads `limit` + 1 rows. With it the page can be short or empty while there is more: only a missing mark
 * is the end.
 */
async function logPage(tx: RepositoryFactory, q: Question, limit: number, cursor: string | undefined) {
  const repo = tx.repo(C.auditLog);
  const read: Read = (query) => (q.keep ? repo.project({ ...query, order: 'desc' }, FIELDS) : repo.find({ ...query, order: 'desc' }));
  let after: Slim | null = null;
  if (cursor) {
    const id = anchorId(cursor, MARK);
    after = id ? await repo.get(id) : null;
    if (!after) throw listChanged();
  }
  const found: Slim[] = [];
  let mark: string | null = null;
  for (let size = limit + 1, left = BUDGET; ; size = BLOCK) {
    const most = Math.min(size, left);
    const got = await next(read, q, after, most);
    found.push(...(q.keep ? got.filter(q.keep) : got));
    if (found.length > limit) mark = found[limit - 1]!.id;
    if (mark || got.length < most) break;
    after = got[got.length - 1]!;
    left -= got.length;
    if (left <= 0) {
      mark = after.id;
      break;
    }
  }
  const page = found.slice(0, limit);
  return {
    rows: q.keep ? await repo.find({ in: { id: page.map((r) => r.id) }, order: 'desc' }) : (page as AuditLogRow[]),
    next_cursor: mark && anchorCursor(mark, MARK),
  };
}

/** One page of the log. `about`: the record that was asked for, by its kind and id or by its number, also without rows. */
export async function readLog(tx: RepositoryFactory, f: LogFilter, limit: number, cursor: string | undefined) {
  const kinds = listed(f.entity);
  const asked =
    f.number !== undefined
      ? await byNumber(tx, f.number)
      : kinds.length === 1 && f.entity_id
        ? { entity: kinds[0]!, id: f.entity_id }
        : null;
  // Without this the answer would be the whole log, as if it were that record's.
  if (f.related && !asked && f.number === undefined)
    throw new AppError(400, 'VALIDATION_FAILED', 'Say which record: one kind and its id, or its number.', { field: 'entity_id' });
  const record = asked && (await findRecord(tx, asked, f.related !== undefined || f.number !== undefined));
  const unknown = f.number !== undefined && !record;
  const page: Awaited<ReturnType<typeof logPage>> = unknown
    ? { rows: [], next_cursor: null }
    : await logPage(tx, logQuestion(f, record?.rows ?? null), limit, cursor);
  const about = await recordsOf(tx, page.rows);
  const rows = page.rows.map((row, i) => ({ row, ...about[i]! }));
  // A record that is gone is named by its own rows, as in each of them.
  const named = rows.find((r) => r.record?.label && r.record.entity === record?.about.entity && r.record.id === record.about.id);
  return {
    rows,
    next_cursor: page.next_cursor,
    about: record && { ...record.about, label: record.about.label ?? named?.record?.label ?? null },
  };
}
