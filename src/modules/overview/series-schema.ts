import { z } from 'zod';

/** API-DASHBOARDS §6 (GF-20 to GF-26): the response shapes of the board series. */
const n = z.number().int();
export const SeriesPoint = z
  .object({
    date: z.string().meta({ description: 'Asia/Manila calendar day' }),
    value: z.number().nullable().meta({ description: 'null: not known for that day (see null_reasons); never 0 by default' }),
    n: n.optional().meta({ description: 'median series only: the cases that day (value null when n < 5)' }),
    matched: n
      .nullable()
      .optional()
      .meta({ description: 'matched_share only: payments matched with the provider records that day (null when not reconciled)' }),
    discrepancies: n
      .nullable()
      .optional()
      .meta({ description: 'matched_share only: discrepancies found that day (null when not reconciled)' }),
    share: z
      .number()
      .nullable()
      .optional()
      .meta({ description: 'matched_share only: matched ÷ (matched + discrepancies), percent with one decimal (= value)' }),
  })
  .meta({ id: 'SeriesPoint' });
export const Spark = z
  .object({
    card: z.string().meta({ description: 'The board figure card (GRAPH-FIDELITY.md), e.g. D-k1' }),
    kind: z.enum(['end_of_day', 'per_day', 'median_per_day', 'share_per_day', 'cumulative']),
    unit: z.string(),
    basis: z.string(),
    points: z.array(SeriesPoint).meta({ description: 'One per day of the range, oldest first' }),
    value_7d_ago: z
      .number()
      .nullable()
      .meta({ description: 'end_of_day only: the figure at the end of the day 7 days before today (null otherwise or before data)' }),
    value_30d_ago: z.number().nullable(),
    null_reasons: z.array(z.string()).meta({
      description: 'Why some points are null: AFTER_TODAY, BEFORE_FIRST_RECORD, BEFORE_RECORDING, FEWER_THAN_5_CASES, NOTHING_ON_THE_DAY',
    }),
  })
  .meta({ id: 'SeriesSparkline' });
/** A series under its block's gate: denied or unavailable carry no data, never zeros. */
export const gated = <T extends z.ZodType>(data: T) =>
  z.object({
    status: z.enum(['available', 'partial', 'denied', 'unavailable']),
    reasons: z.array(z.string()),
    data: data.nullable(),
  });
export const SeriesHead = {
  bucket: z.literal('day'),
  today: z.string().meta({ description: 'Asia/Manila today: value_7d_ago and value_30d_ago count back from it' }),
  min_n: n,
};
export const Cards = (keys: readonly string[]) => z.object(Object.fromEntries(keys.map((k) => [k, gated(Spark)]))).partial();
