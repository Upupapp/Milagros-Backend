import type { FindQuery, Repository, Row } from '../ports/repository.ts';
import { AppError } from './errors.ts';

/**
 * "Too many records for one answer" (round 2, item 8, owner-approved 23 Nov 2026).
 *
 * A list, figure or check that has to see every matching record either sees them all or refuses: it never answers from
 * the first N rows as if they were all of them. Every such bound throws this one error, `409 TOO_MANY_RECORDS` with
 * `details: {max, what}`, and its message tells the person to narrow what they asked for. (Before, about twenty
 * module-specific `*_LOCAL_LIMIT` codes did this, at 409 or 503, and a few reads cut at 500 rows without saying so.)
 *
 * A code a client already reads keeps its code and status (`LegacyCode`); everything else uses the shared one.
 */
export const TOO_MANY_RECORDS = 'TOO_MANY_RECORDS';

/**
 * The older codes a client reads (Admin Portal: overview and Sakuna analytics, the incident register, command overview
 * and centre readiness copy). They stay as they were; new bounds never use them.
 */
type LegacyCode =
  | 'ANALYTICS_LOCAL_LIMIT'
  | 'REGISTER_LOCAL_LIMIT'
  | 'READINESS_LOCAL_LIMIT'
  | 'COMMAND_ACTIVE_LOCAL_LIMIT'
  | 'OVERVIEW_STOCK_LOCAL_LIMIT'
  | 'RELIEF_LOCAL_LIMIT';

interface LimitOptions {
  /** A code a client already reads (with the status it always had); default `TOO_MANY_RECORDS` (409). */
  legacy?: { code: LegacyCode; status: 409 | 503 };
  /** The sentence the person sees; default names `what` and `max` and asks them to narrow it. */
  message?: string;
}

/** The error for more than `max` `what` (e.g. "evacuation centres"). */
export function tooManyRecords(max: number, what: string, opts: LimitOptions = {}): AppError {
  return new AppError(
    opts.legacy?.status ?? 409,
    opts.legacy?.code ?? TOO_MANY_RECORDS,
    opts.message ?? `There are more than ${max} ${what} to show at once. Narrow the search or filters and try again.`,
    { max, what },
  );
}

/** Throws `tooManyRecords` when `n` is over `max`. */
export function assertWithin(n: number, max: number, what: string, opts?: LimitOptions): void {
  if (n > max) throw tooManyRecords(max, what, opts);
}

/** `rows` when there are at most `max` (read them with `limit: max + 1`), else `tooManyRecords`. */
export function within<T>(rows: T[], max: number, what: string, opts?: LimitOptions): T[] {
  assertWithin(rows.length, max, what, opts);
  return rows;
}

/** Every row the query matches, or `tooManyRecords` when more than `max` do (one read of `max + 1` rows). */
export async function findWithin<T extends Row>(
  repo: Repository<T>,
  query: Omit<FindQuery<T>, 'limit'>,
  max: number,
  what: string,
  opts?: LimitOptions,
): Promise<T[]> {
  return within(await repo.find({ ...query, limit: max + 1 }), max, what, opts);
}

/** `findWithin` for a projection: only `fields` of every matching row, or `tooManyRecords` past `max`. */
export async function projectWithin<T extends Row, K extends keyof T & string>(
  repo: Repository<T>,
  query: Omit<FindQuery<T>, 'limit'>,
  fields: readonly K[],
  max: number,
  what: string,
  opts?: LimitOptions,
): Promise<Array<Pick<T, K>>> {
  return within(await repo.project({ ...query, limit: max + 1 }, fields), max, what, opts);
}
