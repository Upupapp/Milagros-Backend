import { DAY_MS, manilaDate } from '../../lib/time.ts';
import type { Range } from './envelope.ts';

/**
 * GF-20 to GF-26 (GRAPH-FIDELITY.md §10, API-DASHBOARDS §6): daily series for the board charts, from stored records only.
 * A day with no record is a real 0 for counts; a figure that cannot be known for a day is null (before its source was
 * recorded, after today, or a median with fewer than SERIES_MIN_N cases). Nothing is interpolated or estimated.
 */
export const SERIES_MIN_N = 5;
const OFFSET_MS = 8 * 3_600_000;

/** The Manila calendar days of a range, oldest first. */
export function daysOf(range: Pick<Range, 'from' | 'to'>): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${range.from}T00:00:00Z`); t <= Date.parse(`${range.to}T00:00:00Z`); t += DAY_MS)
    out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}
/** The instant a Manila day ends (the next day's 00:00 Manila), in epoch ms: a record is "by the end of `day`" when before it. */
export const endOfDayMs = (day: string) => Date.parse(`${day}T00:00:00Z`) + DAY_MS - OFFSET_MS;
export const dayOf = (iso: string) => manilaDate(new Date(iso));
export const shiftDay = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

export interface Point {
  date: string;
  value: number | null;
  n?: number;
  matched?: number | null;
  discrepancies?: number | null;
  share?: number | null;
}
export type SeriesKind = 'end_of_day' | 'per_day' | 'median_per_day' | 'share_per_day' | 'cumulative';
export interface Spark {
  card: string;
  kind: SeriesKind;
  unit: string;
  basis: string;
  points: Point[];
  /** End-of-day figures only: the same figure at the end of the day 7 and 30 days before today (null before data). */
  value_7d_ago: number | null;
  value_30d_ago: number | null;
  /** Why some points are null (empty when none is). */
  null_reasons: string[];
}

interface Window {
  today: string;
  firstDay: string | null;
}
const known = (w: Window, d: string) => d <= w.today && (w.firstDay === null || d >= w.firstDay);
const noteNulls = (w: Window, days: string[]) => {
  const r: string[] = [];
  if (days.some((d) => d > w.today)) r.push('AFTER_TODAY');
  if (w.firstDay !== null && days.some((d) => d < w.firstDay!)) r.push('BEFORE_FIRST_RECORD');
  return r;
};

/** A point-in-time figure at the end of each day (`at` = the end-of-day instant), plus its value 7 and 30 days ago. */
export function endOfDay(
  card: string,
  unit: string,
  basis: string,
  range: Pick<Range, 'from' | 'to'>,
  w: Window,
  at: (endMs: number) => number | null,
): Spark {
  const days = daysOf(range);
  const value = (d: string) => (known(w, d) ? at(endOfDayMs(d)) : null);
  return {
    card,
    kind: 'end_of_day',
    unit,
    basis,
    points: days.map((date) => ({ date, value: value(date) })),
    value_7d_ago: value(shiftDay(w.today, -7)),
    value_30d_ago: value(shiftDay(w.today, -30)),
    null_reasons: noteNulls(w, days),
  };
}

/** Events per day (count, or a weight such as centavos), by the Manila day of each instant. */
export function perDay(
  card: string,
  unit: string,
  basis: string,
  range: Pick<Range, 'from' | 'to'>,
  w: Window,
  items: Array<{ at: string; weight?: number }>,
): Spark {
  const days = daysOf(range);
  const sums = new Map(days.map((d) => [d, 0]));
  for (const i of items) {
    const d = dayOf(i.at);
    if (sums.has(d)) sums.set(d, sums.get(d)! + (i.weight ?? 1));
  }
  return {
    card,
    kind: 'per_day',
    unit,
    basis,
    points: days.map((date) => ({ date, value: known(w, date) ? sums.get(date)! : null })),
    value_7d_ago: null,
    value_30d_ago: null,
    null_reasons: noteNulls(w, days),
  };
}

/** Median (nearest rank) of the values ending each day, with n; null when n < SERIES_MIN_N (a gap, never a guess). */
export function medianPerDay(
  card: string,
  unit: string,
  basis: string,
  range: Pick<Range, 'from' | 'to'>,
  w: Window,
  items: Array<{ at: string; value: number }>,
  digits = (n: number) => Math.round(n * 10) / 10,
): Spark {
  const days = daysOf(range);
  const by = new Map<string, number[]>(days.map((d) => [d, []]));
  for (const i of items) by.get(dayOf(i.at))?.push(i.value);
  const points = days.map((date) => {
    if (!known(w, date)) return { date, value: null, n: 0 };
    const v = by.get(date)!.sort((a, b) => a - b);
    return { date, value: v.length >= SERIES_MIN_N ? digits(v[Math.max(0, Math.ceil(0.5 * v.length) - 1)]!) : null, n: v.length };
  });
  const reasons = noteNulls(w, days);
  if (points.some((p) => p.n > 0 && p.n < SERIES_MIN_N) || points.some((p) => p.n === 0 && known(w, p.date)))
    reasons.push('FEWER_THAN_5_CASES');
  return { card, kind: 'median_per_day', unit, basis, points, value_7d_ago: null, value_30d_ago: null, null_reasons: reasons };
}

/** A share per day: part ÷ whole of that day's items, in percent with one decimal; null on a day with no whole. */
export function sharePerDay(
  card: string,
  basis: string,
  range: Pick<Range, 'from' | 'to'>,
  w: Window,
  items: Array<{ at: string; part: number; whole: number }>,
): Spark {
  const days = daysOf(range);
  const sums = new Map(days.map((d) => [d, { part: 0, whole: 0 }]));
  for (const i of items) {
    const s = sums.get(dayOf(i.at));
    if (s) {
      s.part += i.part;
      s.whole += i.whole;
    }
  }
  const points = days.map((date) => {
    const s = sums.get(date)!;
    return { date, value: known(w, date) && s.whole > 0 ? Math.round((s.part / s.whole) * 1000) / 10 : null };
  });
  const reasons = noteNulls(w, days);
  if (days.some((d) => known(w, d) && sums.get(d)!.whole === 0)) reasons.push('NOTHING_ON_THE_DAY');
  return { card, kind: 'share_per_day', unit: 'percent', basis, points, value_7d_ago: null, value_30d_ago: null, null_reasons: reasons };
}

/** The status a record had at an instant, from its own history (`at` ISO times, oldest first); null before it existed. */
export function statusAt(history: Array<{ status: string; at: string }>, endMs: number): string | null {
  let s: string | null = null;
  for (const h of history) {
    if (Date.parse(h.at) < endMs) s = h.status;
    else break;
  }
  return s;
}

/** The earliest day of a set of instants (the day a source's records start), or null when there are none. */
export const firstDayOf = (instants: Array<string | null | undefined>) => {
  let min: string | null = null;
  for (const i of instants) if (i && (min === null || i < min)) min = i;
  return min ? dayOf(min) : null;
};

/** The six Monday-start weeks ending with the week of `today` (GF-21), and the counts per weekday. */
export function weekdayWeeks(today: string, instants: string[]) {
  const t = Date.parse(`${today}T00:00:00Z`);
  const monday = new Date(t - ((new Date(t).getUTCDay() + 6) % 7) * DAY_MS).toISOString().slice(0, 10);
  const starts = Array.from({ length: 6 }, (_, i) => shiftDay(monday, (i - 5) * 7));
  const weeks = starts.map((start) => ({
    start,
    days: Array.from({ length: 7 }, (_, i) => ({ date: shiftDay(start, i), weekday: i + 1, count: 0 as number | null })),
  }));
  const at = new Map(weeks.flatMap((wk) => wk.days.map((d) => [d.date, d])));
  for (const i of instants) {
    const d = at.get(dayOf(i));
    if (d && d.count !== null) d.count++;
  }
  for (const wk of weeks) for (const d of wk.days) if (d.date > today) d.count = null;
  return {
    basis: 'submitted_at' as const,
    from: starts[0]!,
    to: today,
    weeks,
    weekdays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
    not_filtered_by_dates: true as const,
  };
}
