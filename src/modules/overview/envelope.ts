import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../lib/errors.ts';
import { DAY_MS, manilaDate } from '../../lib/time.ts';

/**
 * Dashboard conventions (API-DASHBOARDS.md §0): the Source<> envelope, the range, compare=previous and test_data,
 * shared by the Sakuna analytics and the section overviews. A denied, partial or unavailable block is never a zero.
 */
export interface SourceBlock<T> {
  status: 'available' | 'partial' | 'denied' | 'unavailable';
  reasons: string[];
  complete: boolean;
  checked_at: string;
  data: T | null;
}

export const denied = <T>(at: string, code = 'NO_ACCESS'): SourceBlock<T> => ({
  status: 'denied',
  reasons: [code],
  complete: false,
  checked_at: at,
  data: null,
});
const unavailable = <T>(at: string, code: string): SourceBlock<T> => ({
  status: 'unavailable',
  reasons: [code],
  complete: false,
  checked_at: at,
  data: null,
});
export const available = <T>(at: string, data: T, reasons: string[] = []): SourceBlock<T> => ({
  status: reasons.length ? 'partial' : 'available',
  reasons,
  complete: !reasons.length,
  checked_at: at,
  data,
});

/** Runs one block's read; a permission refusal becomes `denied`, a local bound or a failed source `unavailable`. */
export async function guarded<T>(at: string, read: () => Promise<SourceBlock<T>>): Promise<SourceBlock<T>> {
  try {
    return await read();
  } catch (e) {
    if (e instanceof AppError && e.statusCode === 403) return denied(at, e.code);
    if (e instanceof AppError && (e.statusCode === 409 || e.statusCode === 503))
      return unavailable(at, e.code === 'REGISTER_LOCAL_LIMIT' ? 'ANALYTICS_LOCAL_LIMIT' : e.code);
    throw e;
  }
}

/** Rows one source may read for one figure set before the caller must narrow the range; never truncated. */
export const ANALYTICS_LIMIT = 5000;
/** The code the Admin Portal reads for an analytics bound (lib/row-limits.ts keeps it rather than TOO_MANY_RECORDS). */
export const ANALYTICS_BOUND = { code: 'ANALYTICS_LOCAL_LIMIT', status: 409 } as const;
const MAX_RANGE_DAYS = 366;

export interface Range {
  from: string;
  to: string;
  basis: string;
}

/** The requested inclusive Manila range, or the last `defaultDays` days ending today; at most `maxDays` (default 366) days. */
export function rangeOf(
  req: FastifyRequest,
  q: { from?: string | undefined; to?: string | undefined },
  basis: string,
  defaultDays: number,
  maxDays = MAX_RANGE_DAYS,
): Range {
  const today = manilaDate(req.server.deps.clock.now());
  const to = q.to ?? (q.from && q.from > today ? q.from : today);
  const from = q.from ?? shiftDay(to, -(defaultDays - 1));
  if (from > to) throw new AppError(400, 'VALIDATION_FAILED', '`from` is after `to`', { field: 'from' });
  if (daysIn({ from, to }) > maxDays)
    throw new AppError(400, 'VALIDATION_FAILED', `Choose a range of at most ${maxDays} days`, { field: 'to' });
  return { from, to, basis };
}
const shiftDay = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const daysIn = (r: { from: string; to: string }) => Math.round((Date.parse(r.to) - Date.parse(r.from)) / DAY_MS) + 1;
/** The same number of days, ending the day before `from` (§0.3). */
export function previousRange(r: Range): Range {
  const to = shiftDay(r.from, -1);
  return { from: shiftDay(to, -(daysIn(r) - 1)), to, basis: r.basis };
}

/** Why a reply holds test data (§0.4). Server configuration and the data's own authority marks only. */
export function testDataReasons(req: FastifyRequest, extra: string[] = []): string[] {
  const c = req.server.config;
  if (c.TEST_DATA_LABELS === 'hidden') return []; // demo staging only; refused in production (config/env.ts)
  const out: string[] = [];
  if (c.NODE_ENV !== 'production') out.push('NON_PRODUCTION');
  if (c.AUTH_PROVIDER === 'mock') out.push('MOCK_SIGN_IN');
  for (const x of extra) if (!out.includes(x)) out.push(x);
  return out;
}
export const testData = (req: FastifyRequest, extra: string[] = []) => {
  const reasons = testDataReasons(req, extra);
  return { test_data: reasons.length > 0, test_data_reasons: reasons };
};

/**
 * The numeric figures of a block as dot paths (`by_type.sos`, `timings.to_first_dispatch.median_minutes`). Arrays are
 * entered only through `arrays` (an array of `{key, …}` objects becomes `<path>.<key>.<field>`); `skip` drops a path
 * prefix. Nulls are kept: a null figure has no change.
 */
export function figures(data: unknown, opts: { skip?: string[]; arrays?: Record<string, string> } = {}): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  const walk = (v: unknown, path: string) => {
    if (path && opts.skip?.some((s) => path === s || path.startsWith(`${s}.`))) return;
    if (typeof v === 'number' || v === null) {
      if (path) out[path] = v;
      return;
    }
    if (Array.isArray(v)) {
      const key = opts.arrays?.[path];
      if (!key) return;
      for (const x of v)
        if (x && typeof x === 'object') {
          const k = (x as Record<string, unknown>)[key];
          if (typeof k === 'string') for (const [f, y] of Object.entries(x)) if (f !== key) walk(y, `${path}.${k}.${f}`);
        }
      return;
    }
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
  };
  walk(data, '');
  return out;
}
/** The previous-period copy of a block: the same status, and only its compared figures. */
export function comparedBlock<T>(
  b: SourceBlock<T>,
  pick: (data: T) => Record<string, number | null>,
): SourceBlock<Record<string, number | null>> {
  return b.data === null ? { ...b, data: null } : { ...b, data: pick(b.data) };
}

export interface Compared {
  basis: 'previous_period';
  range: { from: string; to: string };
  blocks: Record<string, SourceBlock<Record<string, number | null>>>;
}
export const compareHead = (r: Range, blocks: Compared['blocks']): Compared => ({
  basis: 'previous_period',
  range: { from: r.from, to: r.to },
  blocks,
});

// ---------------------------------------------------------------- schemas (OpenAPI)
export const block = <T extends z.ZodType>(data: T) =>
  z.object({
    status: z.enum(['available', 'partial', 'denied', 'unavailable']),
    reasons: z.array(z.string()),
    complete: z.boolean(),
    checked_at: z.string(),
    data: data.nullable(),
  });
export const CompareOut = z
  .object({
    basis: z.literal('previous_period'),
    range: z.object({ from: z.string(), to: z.string() }),
    blocks: z.record(z.string(), block(z.record(z.string(), z.number().nullable()))),
  })
  .nullable()
  .meta({
    description:
      'compare=previous: the same range-based figures for the previous period of equal length (API-DASHBOARDS §0.3); null without it',
  });
export const TestDataOut = {
  test_data: z.boolean().meta({ description: 'True when any figure comes from test or synthetic data (API-DASHBOARDS §0.4)' }),
  test_data_reasons: z.array(z.string()).meta({ description: 'NON_PRODUCTION, MOCK_SIGN_IN, MOCK_PAYMENTS, TEST_STOCK' }),
};
export const CompareQuery = z
  .enum(['previous'])
  .optional()
  .meta({ description: 'previous: also return the previous period of equal length (API-DASHBOARDS §0.3)' });
