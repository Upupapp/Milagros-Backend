import type { FastifyRequest } from 'fastify';
import { C, type PaymentRow, type RequestRow, type TulongPayoutRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { DAY_MS, manilaDate, manilaDays } from '../../lib/time.ts';
import { canOpenSub, canOpenTab, visibleBarangays, visibleItems, tabByKey, type Person } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { assertInScope, requireStaff, scopeIn } from '../access/service.ts';
import { KIND_SUBS } from '../catalog/service.ts';
import { switchedOff } from '../catalog/dokyu-offer.ts';
import { canExportOverview } from './policy.ts';
import { DONE_STATUSES, OPEN_REQUEST_STATUSES, historyWithKinds } from '../requests/dto.ts';
import { PICKUP_SUBS } from '../requests/staff.ts';
import { CLASSES } from '../residents/options.ts';
import { ageOn } from '../registry/people.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { dokyuSummary, hoursBetween, tulongSummary } from './summary.ts';
import { SERIES_MIN_N, endOfDay, medianPerDay, perDay, shiftDay, statusAt, weekdayWeeks, type Spark } from './series.ts';
import {
  ANALYTICS_BOUND,
  ANALYTICS_LIMIT,
  available,
  compareHead,
  comparedBlock,
  denied,
  figures,
  guarded,
  previousRange,
  rangeOf,
  testData,
  type Compared,
  type Range,
  type SourceBlock,
} from './envelope.ts';
import { tooManyRecords } from '../../lib/row-limits.ts';
import { TOO_FEW } from './suppress.ts';

/**
 * DB-20, DB-21 (API-DASHBOARDS §2): the Dokyu and Tulong overview figures, from each request's own status history and
 * the payouts and payments, under the same scope as GET /staff/requests (barangays and items). Every block has its own
 * sub; a figure that is not stored is null with its reason, never 0.
 */
type Kind = 'dokyu' | 'tulong';
const DEFAULT_DAYS = 30;
const REQUEST_FIELDS = [
  'id',
  'reference_no',
  'kind',
  'service_key',
  'item',
  'type_name',
  'barangay',
  'barangay_id',
  'status',
  'status_history',
  'submitted_at',
  'applicant_name',
  'applicant_account_id',
  'flagged_requirements',
  'release',
  'source',
  'amount_approved_centavos',
] as const;
type Req = Pick<RequestRow, (typeof REQUEST_FIELDS)[number]>;
/** What a resolution counts as per kind: Tulong may also end Completed. */
const RELEASED: Record<Kind, string[]> = { dokyu: ['Released'], tulong: ['Released', 'Completed'] };
const DECIDED = ['Approved', 'Rejected'];
/** The classes the Tulong board shows (decision: Senior Citizen, PWD, Solo Parent and 4Ps only). */
const SECTOR_CLASSES = ['Senior Citizen', 'Person with Disability (PWD)', 'Solo Parent', '4Ps Beneficiary'] as const;
/** People served by age (owner, 30 Nov 2026): age today (Manila) from the profile's birthdate; none recorded → not_recorded. */
export const TULONG_AGE_BANDS = ['0-17', '18-59', '60+', 'not_recorded'] as const;
/** Fewer people than this in a band is "<5"; fewer in the whole selection hides every band. */
const SMALL_N = 5;
export type TulongAgeBand = (typeof TULONG_AGE_BANDS)[number];
export function tulongAgeBand(birthdate: string | null | undefined, today: string): TulongAgeBand {
  const age = ageOn(birthdate, today);
  return age === null ? 'not_recorded' : age <= 17 ? '0-17' : age <= 59 ? '18-59' : '60+';
}

// ---------------------------------------------------------------- pure helpers (unit-tested)
/** Weekdays (Mon–Fri) after `from` up to and including `to`; the same day is 0. Holidays are not stored. */
export function workingDaysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`),
    b = Date.parse(`${to}T00:00:00Z`);
  if (b <= a) return 0;
  const days = Math.round((b - a) / DAY_MS);
  const weeks = Math.floor(days / 7);
  let n = weeks * 5;
  for (let i = weeks * 7 + 1; i <= days; i++) {
    const d = new Date(a + i * DAY_MS).getUTCDay();
    if (d !== 0 && d !== 6) n++;
  }
  return n;
}
const day = (iso: string) => manilaDate(new Date(iso));
const inRange = (iso: string | null | undefined, r: Range) => {
  if (!iso) return false;
  const d = day(iso);
  return d >= r.from && d <= r.to;
};
const daysBetween = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / DAY_MS;
const round1 = (n: number) => Math.round(n * 10) / 10;
/** Median and p90 (nearest rank) with n; null figures when n is 0. */
export function spread(values: number[], digits: (n: number) => number = round1) {
  const v = [...values].sort((a, b) => a - b);
  const rank = (p: number) => v[Math.max(0, Math.ceil(p * v.length) - 1)]!;
  return { n: v.length, median: v.length ? digits(rank(0.5)) : null, p90: v.length ? digits(rank(0.9)) : null };
}
/** The first history entry reaching one of `statuses`. */
const firstAt = (r: Pick<Req, 'status_history'>, statuses: string[]) => r.status_history.find((h) => statuses.includes(h.status)) ?? null;
/** When the request entered its current status (the last step; a note such as a fee being set moves nothing), else its submission. */
export const sinceOf = (r: Pick<Req, 'status_history' | 'submitted_at' | 'status'>) =>
  historyWithKinds(r.status_history)
    .reverse()
    .find((h) => h.status === r.status && h.kind === 'step')?.at ?? r.submitted_at;

/** Each completed stay in a status: from entering it to the next step (a note, such as a fee being set, ends no stay). */
export function stays(r: Pick<Req, 'status_history'>) {
  const out: Array<{ status: string; start: string; end: string }> = [];
  const steps = historyWithKinds(r.status_history).filter((h) => h.kind === 'step');
  for (let i = 0; i + 1 < steps.length; i++) out.push({ status: steps[i]!.status, start: steps[i]!.at, end: steps[i + 1]!.at });
  return out;
}

/**
 * QA1-05 (interim, waits on Kim, Q-47/Q-48): a service's processing time ends at Mark to Release, when the office's work
 * is done. So a request waiting for pickup or payout is never overdue; it ranks as ready for pickup instead.
 */
const READY = 'Mark to Release';
/** Open requests still being processed past their service's published processing time (working days since filing > target). */
export function isOverdue(r: Pick<Req, 'submitted_at' | 'status'>, target: number | null | undefined, today: string) {
  return (
    target !== null &&
    target !== undefined &&
    !DONE_STATUSES.has(r.status) &&
    r.status !== READY &&
    workingDaysBetween(day(r.submitted_at), today) > target
  );
}

/** Zero-filled trend buckets: daily, or Monday-start weeks above 92 days (§0.2) unless a bucket is forced (QA1-17). */
export function trendOf(range: Range, instants: string[], force?: 'week', weigh?: (i: number) => number) {
  const days = Math.round((Date.parse(range.to) - Date.parse(range.from)) / DAY_MS) + 1;
  const bucket: 'day' | 'week' = force ?? (days > 92 ? 'week' : 'day');
  const startOf = (d: string) => {
    if (bucket === 'day') return d;
    const t = Date.parse(`${d}T00:00:00Z`);
    return new Date(t - ((new Date(t).getUTCDay() + 6) % 7) * DAY_MS).toISOString().slice(0, 10);
  };
  const points = new Map<string, number>();
  for (
    let t = Date.parse(`${startOf(range.from)}T00:00:00Z`);
    t <= Date.parse(`${range.to}T00:00:00Z`);
    t += (bucket === 'day' ? 1 : 7) * DAY_MS
  )
    points.set(new Date(t).toISOString().slice(0, 10), 0);
  instants.forEach((iso, i) => {
    const d = day(iso);
    if (d < range.from || d > range.to) return;
    const k = startOf(d);
    points.set(k, (points.get(k) ?? 0) + (weigh ? weigh(i) : 1));
  });
  return { bucket, points: [...points].map(([start, count]) => ({ start, count })) };
}

// ---------------------------------------------------------------- reads
interface Scope {
  person: Person;
  kind: Kind;
  barangay: string | undefined;
  serviceKey: string | undefined;
}
const requestIn = (s: Scope) => ({
  ...scopeIn<RequestRow>(s.person, s.kind, { barangay: 'barangay', item: 'item' }),
  ...(s.barangay ? { barangay: [s.barangay] } : {}),
  ...(s.serviceKey ? { service_key: [s.serviceKey] } : {}),
});
const tooMany = (what: string) =>
  tooManyRecords(ANALYTICS_LIMIT, what, {
    legacy: ANALYTICS_BOUND,
    message: `Too many ${what} to count here; narrow the range or filters`,
  });
async function requestRows(
  tx: RepositoryFactory,
  s: Scope,
  extra: { in?: Record<string, readonly unknown[]>; range?: { field: 'submitted_at' | 'updated_at'; gte?: string; lt?: string } } = {},
) {
  const rows = await tx.repo(C.requests).project(
    {
      where: { kind: s.kind },
      in: { ...requestIn(s), ...(extra.in ?? {}) } as never,
      ...(extra.range ? { range: extra.range as never } : {}),
      limit: ANALYTICS_LIMIT + 1,
    },
    REQUEST_FIELDS,
  );
  if (rows.length > ANALYTICS_LIMIT) throw tooMany('requests');
  return rows as Req[];
}
/** Requests with any history entry possibly in the range (their last update is on or after the range start). */
const touchedSince = (tx: RepositoryFactory, s: Scope, r: Range) =>
  requestRows(tx, s, { range: { field: 'updated_at', ...manilaDays(r.from, null) } });

export async function targetsFor(tx: RepositoryFactory, keys: string[]) {
  const rows = keys.length ? await tx.repo(C.serviceTargets).find({ in: { service_key: keys } }) : [];
  return new Map(rows.map((t) => [t.service_key, t.processing_days_max]));
}

/** The queue block: counts now, flow in range, stage times and the per-service table. */
async function queueFigures(req: FastifyRequest, tx: RepositoryFactory, s: Scope, range: Range) {
  const today = manilaDate(req.server.deps.clock.now());
  const byStatus = await tx.repo(C.requests).countBy('status', { where: { kind: s.kind }, in: requestIn(s) as never });
  const open = await requestRows(tx, s, { in: { status: OPEN_REQUEST_STATUSES } });
  const filed = await requestRows(tx, s, { range: { field: 'submitted_at', ...manilaDays(range.from, range.to) } });
  const touched = await touchedSince(tx, s, range);
  // DOKYU-TWO-SERVICES.md: a switched-off Dokyu service is listed only while it has requests here (open now, or filed or
  // moved in range), marked `switched_off`; the others would be rows of zeros. Tulong is unchanged.
  const withHistory = new Set([...open, ...filed, ...touched].map((r) => r.service_key));
  const services = (await tx.repo(C.services).find({ where: { kind: s.kind } })).filter((x) => {
    const items = visibleItems(s.person, s.kind);
    return (
      (items === null || items.includes(x.item)) &&
      (!s.serviceKey || x.key === s.serviceKey) &&
      (!switchedOff(x) || withHistory.has(x.key) || x.key === s.serviceKey)
    );
  });
  const targets = await targetsFor(
    tx,
    services.map((x) => x.key),
  );
  // Flow in range, each from the request's own history (server times). Historical imports: imported past records count,
  // but they are left out of every time measure (their dates are what the file said, not the office's processing).
  const timed = touched.filter((r) => r.source !== 'Imported');
  const decided = touched.map((r) => ({ r, h: firstAt(r, DECIDED) })).filter((x) => x.h && inRange(x.h.at, range));
  const released = touched.map((r) => ({ r, h: firstAt(r, RELEASED[s.kind]) })).filter((x) => x.h && inRange(x.h.at, range));
  const turnaround = released
    .filter(({ r }) => r.source !== 'Imported')
    .map(({ r, h }) => ({ r, days: daysBetween(r.submitted_at, h!.at), working: workingDaysBetween(day(r.submitted_at), day(h!.at)) }));
  // The published processing time is measured to Mark to Release (or to the release, when it was released directly).
  const ready = timed
    .map((r) => ({ r, h: firstAt(r, [READY, ...RELEASED[s.kind]]) }))
    .filter((x) => x.h && inRange(x.h.at, range))
    .map(({ r, h }) => ({ r, working: workingDaysBetween(day(r.submitted_at), day(h!.at)) }));
  // Stays in each status that ended in range.
  const stayDays = new Map<string, number[]>();
  for (const r of timed)
    for (const st of stays(r))
      if (inRange(st.end, range)) {
        const a = stayDays.get(st.status) ?? [];
        a.push(daysBetween(st.start, st.end));
        stayDays.set(st.status, a);
      }
  const openBy = new Map<string, Req[]>();
  for (const r of open) {
    const a = openBy.get(r.status) ?? [];
    a.push(r);
    openBy.set(r.status, a);
  }
  const oldest = (rows: Req[]) => {
    const o = [...rows].sort((a, b) => sinceOf(a).localeCompare(sinceOf(b)) || a.reference_no.localeCompare(b.reference_no))[0];
    return o
      ? {
          id: o.id,
          reference_no: o.reference_no,
          type_name: o.type_name,
          barangay: o.barangay,
          since: sinceOf(o),
          days_waiting: round1(daysBetween(sinceOf(o), req.server.deps.clock.now().toISOString())),
          hours_waiting: hoursBetween(sinceOf(o), req.server.deps.clock.now()),
        }
      : null;
  };
  const stages = OPEN_REQUEST_STATUSES.filter(
    (st) =>
      (byStatus[st] ?? 0) > 0 ||
      stayDays.has(st) ||
      ['Submitted', 'Under Verification', 'Under Review', 'Approved', 'Mark to Release'].includes(st),
  ).map((status) => {
    const t = spread(stayDays.get(status) ?? []);
    return {
      status,
      open: byStatus[status] ?? 0,
      days_in_stage: { basis: 'stays_ended_in_range', n: t.n, median_days: t.median, p90_days: t.p90 },
      oldest: oldest(openBy.get(status) ?? []),
    };
  });
  const openOf = (key: string) => open.filter((r) => r.service_key === key);
  const serviceRows = services
    .map((x) => {
      const done = turnaround.filter((t) => t.r.service_key === x.key);
      const readied = ready.filter((t) => t.r.service_key === x.key);
      const target = targets.get(x.key) ?? null;
      const w = spread(
        done.map((d) => d.working),
        (n) => n,
      );
      const rw = spread(
        readied.map((d) => d.working),
        (n) => n,
      );
      const within = target === null ? null : { n: readied.length, count: readied.filter((d) => d.working <= target).length };
      const o = openOf(x.key);
      return {
        service_key: x.key,
        item: x.item,
        status: x.status,
        switched_off: switchedOff(x),
        open: o.length,
        open_with_flags: o.filter((r) => r.flagged_requirements.some((f) => !f.resolved_at)).length,
        released_in_range: done.length,
        median_working_days: w.median,
        p90_working_days: w.p90,
        ready_in_range: readied.length,
        median_working_days_to_ready: rw.median,
        target_working_days: target,
        within_target: within,
        overdue_open: target === null ? null : o.filter((r) => isOverdue(r, target, today)).length,
      };
    })
    .sort((a, b) => b.open - a.open || a.item.localeCompare(b.item));
  const withTarget = services.filter((x) => (targets.get(x.key) ?? null) !== null).length;
  const targeted = ready.filter((t) => targets.get(t.r.service_key) !== null && targets.get(t.r.service_key) !== undefined);
  const toReady = spread(
    ready.map((t) => t.working),
    (n) => n,
  );
  const filedBy: Record<string, number> = {};
  for (const r of filed) filedBy[r.status] = (filedBy[r.status] ?? 0) + 1;
  // Approved and waiting for release (B): Approved or Mark to Release, oldest approval first.
  const nowIso = req.server.deps.clock.now().toISOString();
  const awaiting = open
    .filter((r) => r.status === 'Approved' || r.status === READY)
    .map((r) => {
      const since = firstAt(r, ['Approved'])?.at ?? sinceOf(r);
      return {
        id: r.id,
        reference_no: r.reference_no,
        type_name: r.type_name,
        barangay: r.barangay,
        status: r.status,
        since,
        days_waiting: round1(daysBetween(since, nowIso)),
        hours_waiting: hoursBetween(since, nowIso),
        ...(s.kind === 'tulong' ? { amount_approved_centavos: r.amount_approved_centavos ?? null } : {}),
      };
    })
    .sort((a, b) => a.since.localeCompare(b.since) || a.reference_no.localeCompare(b.reference_no));
  const decidedOut = {
    total: decided.length,
    approved: decided.filter((d) => d.h!.status === 'Approved').length,
    rejected: decided.filter((d) => d.h!.status === 'Rejected').length,
  };
  const decide = spread(decided.filter(({ r }) => r.source !== 'Imported').map(({ r, h }) => daysBetween(r.submitted_at, h!.at)));
  const cal = spread(turnaround.map((t) => t.days));
  const work = spread(
    turnaround.map((t) => t.working),
    (n) => n,
  );
  // GF-22: each released request against its own service's published time, measured to Mark to Release as the target is
  // (QA1-05), or to the release when it went straight there; within + over + no_target = count in every bucket.
  const processing = (r: Req) => {
    const h = firstAt(r, [READY, ...RELEASED[s.kind]]);
    return h ? workingDaysBetween(day(r.submitted_at), day(h.at)) : null;
  };
  const split = (rows: typeof turnaround) => {
    let within = 0,
      over = 0,
      none = 0;
    for (const t of rows) {
      const target = targets.get(t.r.service_key) ?? null;
      const p = processing(t.r);
      if (target === null || p === null) none++;
      else if (p <= target) within++;
      else over++;
    }
    return { within, over, no_target: none };
  };
  const bucket = (label: string, rows: typeof turnaround) => ({ working_days: label, count: rows.length, ...split(rows) });
  const buckets = Array.from({ length: 11 }, (_, i) =>
    bucket(
      String(i),
      turnaround.filter((t) => t.working === i),
    ),
  );
  buckets.push(
    bucket(
      '11+',
      turnaround.filter((t) => t.working > 10),
    ),
  );
  return {
    by_status: byStatus,
    open: open.length,
    total: Object.values(byStatus).reduce((a, b) => a + b, 0),
    filed_in_range: filed.length,
    filed_by_status: filedBy,
    filed_trend: trendOf(
      range,
      filed.map((r) => r.submitted_at),
    ),
    decided_in_range: decidedOut,
    time_to_decide: { basis: 'submitted_to_first_decision', n: decide.n, median_days: decide.median, p90_days: decide.p90 },
    released_in_range: released.length,
    turnaround: {
      basis: 'submitted_to_released',
      n: cal.n,
      median_days: cal.median,
      p90_days: cal.p90,
      median_working_days: work.median,
      p90_working_days: work.p90,
      distribution_working_days: buckets,
    },
    ready_in_range: ready.length,
    to_ready: { basis: 'submitted_to_mark_to_release', n: toReady.n, median_working_days: toReady.median, p90_working_days: toReady.p90 },
    // Measured to Mark to Release (QA1-05); {n: 0} when a target exists but nothing became ready in range; null with no target.
    within_published_time: withTarget
      ? {
          basis: 'submitted_to_mark_to_release' as const,
          n: targeted.length,
          count: targeted.filter((t) => t.working <= targets.get(t.r.service_key)!).length,
          services_with_target: withTarget,
        }
      : null,
    overdue_open: withTarget ? open.filter((r) => isOverdue(r, targets.get(r.service_key), today)).length : null,
    awaiting_release: { statuses: ['Approved', READY], total: awaiting.length, items: awaiting.slice(0, 50) },
    stages,
    services: serviceRows,
    oldest_open: oldest(open),
    working_days_note: 'weekends_excluded_holidays_not_counted' as const,
  };
}

/** Waiting at Mark to Release (pickup or payout), oldest first: the person's Release & pickup / Payouts view. */
async function pickupFigures(req: FastifyRequest, tx: RepositoryFactory, s: Scope) {
  const rows = await requestRows(tx, s, { in: { status: ['Mark to Release'] } });
  const now = req.server.deps.clock.now().toISOString();
  const items = rows
    .map((r) => ({
      id: r.id,
      reference_no: r.reference_no,
      type_name: r.type_name,
      barangay: r.barangay,
      since: r.release?.marked_at ?? sinceOf(r),
    }))
    .sort((a, b) => a.since.localeCompare(b.since) || a.reference_no.localeCompare(b.reference_no))
    .map((x) => ({ ...x, days_waiting: round1(daysBetween(x.since, now)), hours_waiting: hoursBetween(x.since, now) }));
  return { waiting: items.length, oldest: items.slice(0, 50) };
}

/** DB-21: Dokyu fees paid in range, net of refunds, from the payments the person's Transactions page lists. Test payments only (Q-20). */
async function feeFigures(tx: RepositoryFactory, s: Scope, range: Range) {
  const rows = await tx.repo(C.payments).find({
    in: {
      status: ['paid', 'refunded'],
      ...scopeIn<PaymentRow>(s.person, 'payments'),
      ...(s.barangay ? { barangay: [s.barangay] } : {}),
    } as never,
    range: { field: 'paid_at', ...manilaDays(range.from, range.to) } as never,
    limit: ANALYTICS_LIMIT + 1,
  });
  if (rows.length > ANALYTICS_LIMIT) throw tooMany('payments');
  const ids = [...new Set(rows.map((p) => p.request_id))];
  const kinds = new Map(
    (ids.length ? await tx.repo(C.requests).project({ in: { id: ids } }, ['id', 'kind', 'service_key']) : []).map((r) => [r.id, r]),
  );
  const mine = rows.filter(
    (p) => kinds.get(p.request_id)?.kind === 'dokyu' && (!s.serviceKey || kinds.get(p.request_id)?.service_key === s.serviceKey),
  );
  const gross = mine.reduce((t, p) => t + p.amount_centavos, 0),
    refunded = mine.reduce((t, p) => t + p.refunded_centavos, 0);
  return {
    basis: 'paid_at' as const,
    authority: 'test_payments' as const,
    payments: mine.length,
    gross_centavos: gross,
    refunded_centavos: refunded,
    net_centavos: gross - refunded,
  };
}

/** Tulong cash released in range (Cash payouts with an amount); goods and services have no peso value and are counted apart. */
async function cashFigures(tx: RepositoryFactory, s: Scope, range: Range) {
  const rows = await tx.repo(C.tulongPayouts).find({
    in: {
      ...scopeIn<TulongPayoutRow>(s.person, 'tulong', { barangay: 'barangay', item: 'item' }),
      ...(s.barangay ? { barangay: [s.barangay] } : {}),
      ...(s.serviceKey ? { service_key: [s.serviceKey] } : {}),
    } as never,
    range: { field: 'paid_at', ...manilaDays(range.from, range.to) },
    limit: ANALYTICS_LIMIT + 1,
  });
  if (rows.length > ANALYTICS_LIMIT) throw tooMany('payouts');
  const cash = rows.filter((p) => p.form === 'Cash');
  return {
    basis: 'paid_at' as const,
    cash_released_centavos: cash.reduce((t, p) => t + (p.amount_centavos ?? 0), 0),
    cash_payouts: cash.length,
    cash_payouts_without_amount: cash.filter((p) => p.amount_centavos === null).length,
    goods_payouts: rows.filter((p) => p.form === 'Goods').length,
    service_payouts: rows.filter((p) => p.form === 'Service').length,
  };
}

/**
 * The age bands of the approved applicants under the owner's rule (30 Nov 2026), on the whole selection: under 5 people
 * in all, every band is hidden and the sentence says so; otherwise a band of 1 to 4 is marked under_5 ("<5", as the
 * shared Q-17 cell in suppress.ts marks it) and 0 or 5 and more show exactly.
 */
function ageBands(counts: number[]) {
  const total = counts.reduce((a, b) => a + b, 0);
  const hidden = total >= 1 && total < SMALL_N;
  return {
    by_age: TULONG_AGE_BANDS.map((band, i) => {
      const n = counts[i]!;
      if (hidden) return { band, count: null, display: 'hidden', suppressed: 'hidden' as const, range: { min: 0, max: total } };
      if (n >= 1 && n < SMALL_N) return { band, count: null, display: '<5', suppressed: 'under_5' as const, range: { min: 1, max: 4 } };
      return { band, count: n, display: String(n), suppressed: null, range: null };
    }),
    by_age_hidden_table: hidden,
    by_age_sentence: hidden ? TOO_FEW : null,
  };
}

/** Approved applicants in range by sector class and by age. One person can be in several classes, so these are not shares of a whole. */
async function classFigures(tx: RepositoryFactory, s: Scope, range: Range, today: string) {
  const touched = await touchedSince(tx, s, range);
  const accounts = [
    ...new Set(
      touched
        .filter((r) => {
          const h = firstAt(r, ['Approved']);
          return h && inRange(h.at, range);
        })
        .map((r) => r.applicant_account_id)
        .filter((id): id is string => !!id),
    ),
  ];
  const people = accounts.length ? await tx.repo(C.individuals).find({ in: { account_id: accounts } }) : [];
  const by: Record<string, number> = Object.fromEntries(SECTOR_CLASSES.map((c) => [c, 0]));
  let none = 0;
  for (const p of people) {
    const has = SECTOR_CLASSES.filter((c) => p[CLASSES[c]] === true);
    for (const c of has) by[c]!++;
    if (!has.length) none++;
  }
  const birthdates = new Map(people.map((p) => [p.account_id, p.birthdate]));
  const ages = TULONG_AGE_BANDS.map(() => 0);
  for (const id of accounts) ages[TULONG_AGE_BANDS.indexOf(tulongAgeBand(birthdates.get(id), today))]!++;
  return {
    basis: 'first_approved_in_range' as const,
    approved_applicants: accounts.length,
    by_class: by,
    with_none_of_these: none,
    profile_not_found: accounts.length - people.length,
    note: 'a_person_may_be_in_more_than_one' as const,
    ...ageBands(ages),
  };
}

/** Q-49: the optional budget per programme, cash released in its period, set aside (not stored) and remaining. */
async function budgetFigures(tx: RepositoryFactory, s: Scope, range: Range) {
  const items = visibleItems(s.person, 'tulong');
  const programmes = (await tx.repo(C.services).find({ where: { kind: 'tulong' } })).filter(
    (x) => (items === null || items.includes(x.item)) && (!s.serviceKey || x.key === s.serviceKey),
  );
  const wholeLgu = visibleBarangays(s.person, tabByKey('tulong')) === null && !s.barangay;
  const out = [];
  let incomplete = false;
  for (const p of programmes.sort((a, b) => a.item.localeCompare(b.item))) {
    const budgets = await tx.repo(C.programmeBudgets).find({ where: { service_key: p.key } });
    const b =
      budgets
        .filter((x) => x.period_from <= range.to && x.period_to >= range.to)
        .sort((x, y) => y.period_from.localeCompare(x.period_from))[0] ?? null;
    if (!b) {
      out.push({ service_key: p.key, item: p.item, budget: null, reason: 'NO_BUDGET_ENTERED' as const });
      continue;
    }
    // QA1-03: the period and the barangay scope are in the query, before the bound; a programme over it is left out, named.
    const payouts = await tx.repo(C.tulongPayouts).project(
      {
        where: { service_key: p.key, form: 'Cash' },
        in: {
          ...scopeIn<TulongPayoutRow>(s.person, 'tulong', { barangay: 'barangay' }),
          ...(s.barangay ? { barangay: [s.barangay] } : {}),
        } as never,
        range: { field: 'paid_at', ...manilaDays(b.period_from, b.period_to) },
        limit: ANALYTICS_LIMIT + 1,
      },
      ['amount_centavos'],
    );
    if (payouts.length > ANALYTICS_LIMIT) {
      incomplete = true;
      out.push({ service_key: p.key, item: p.item, budget: null, reason: 'ANALYTICS_LOCAL_LIMIT' as const });
      continue;
    }
    const released = payouts.reduce((t, x) => t + (x.amount_centavos ?? 0), 0);
    out.push({
      service_key: p.key,
      item: p.item,
      reason: null,
      budget: {
        id: b.id,
        version: b.version,
        amount_centavos: b.amount_centavos,
        period: { from: b.period_from, to: b.period_to },
        set_by: b.set_by,
        updated_at: b.updated_at,
        cash_released_centavos: released,
        cash_payouts_without_amount: payouts.filter((x) => x.amount_centavos === null).length,
        cash_released_scope: wholeLgu ? ('whole_lgu' as const) : ('your_barangays' as const),
        set_aside_centavos: null,
        set_aside_reason: 'APPROVED_AMOUNTS_NOT_STORED' as const,
        // Only against the whole programme: a scoped person's released total is part of it, so "remaining" would mislead.
        remaining_centavos: wholeLgu ? b.amount_centavos - released : null,
        remaining_reason: wholeLgu ? null : ('SCOPED_TO_BARANGAYS' as const),
      },
    });
  }
  return { programmes: out, incomplete };
}

// ---------------------------------------------------------------- GF-20, GF-21, GF-23: series for the board charts

/** A card's series under its block's gate: the same status and reasons, no points when the block is not readable. */
type Gated<T> = { status: SourceBlock<unknown>['status']; reasons: string[] } & ({ data: T } | { data: null });
const gatedBy = <T>(b: SourceBlock<unknown> | undefined, make: () => T): Gated<T> =>
  !b || b.data === null
    ? { status: b?.status ?? 'denied', reasons: b?.reasons ?? ['NO_ACCESS'], data: null }
    : { status: b.status, reasons: b.reasons, data: make() };

async function serviceSeries(
  req: FastifyRequest,
  tx: RepositoryFactory,
  s: Scope,
  range: Range,
  blocks: {
    queue: SourceBlock<unknown>;
    fees?: SourceBlock<unknown>;
    cash?: SourceBlock<unknown>;
    budgets?: SourceBlock<unknown> | undefined;
    pickup: SourceBlock<unknown>;
  },
) {
  const now = req.server.deps.clock.now();
  const today = manilaDate(now);
  const w = { today, firstDay: null };
  // Point-in-time figures need every request that could be open on a day of the range or 30 days before today.
  const earliest = [range.from, shiftDay(today, -30)].sort()[0]!;
  let rows: Req[] = [];
  let reason: string | null = null;
  if (blocks.queue.data !== null) {
    try {
      const byId = new Map<string, Req>();
      for (const r of [
        ...(await touchedSince(tx, s, { ...range, from: earliest })),
        ...(await requestRows(tx, s, { in: { status: OPEN_REQUEST_STATUSES } })),
      ])
        byId.set(r.id, r);
      rows = [...byId.values()];
    } catch (e) {
      if (!(e instanceof AppError && e.code === 'ANALYTICS_LOCAL_LIMIT')) throw e;
      reason = 'ANALYTICS_LOCAL_LIMIT';
    }
  }
  const history = (r: Req) => (r.status_history.length ? r.status_history : [{ status: 'Submitted', at: r.submitted_at }]);
  const countAt = (statuses: readonly string[]) => (end: number) =>
    rows.filter((r) => {
      const st = statusAt(history(r), end);
      return st !== null && statuses.includes(st);
    }).length;
  const queue = reason
    ? { status: 'unavailable' as const, reasons: [reason], data: null, complete: false, checked_at: blocks.queue.checked_at }
    : blocks.queue;
  const k = s.kind === 'dokyu' ? 'D' : 'T';
  const released = rows.flatMap((r) => {
    const h = firstAt(r, RELEASED[s.kind]);
    return h ? [{ r, at: h.at }] : [];
  });
  const decided = rows.flatMap((r) => {
    const h = firstAt(r, DECIDED);
    return h ? [{ r, at: h.at }] : [];
  });
  const cards: Record<string, Gated<Spark>> = {
    open: gatedBy(queue, () => endOfDay(`${k}-k1`, 'requests', 'status_history', range, w, countAt(OPEN_REQUEST_STATUSES))),
  };
  if (s.kind === 'dokyu') {
    cards['released'] = gatedBy(queue, () =>
      perDay(
        'D-k2',
        'requests',
        'first_released_at',
        range,
        w,
        released.map((x) => ({ at: x.at })),
      ),
    );
    cards['mark_to_release'] = gatedBy(blocks.pickup.data === null ? blocks.pickup : queue, () =>
      endOfDay('D-k3', 'requests', 'status_history', range, w, countAt([READY])),
    );
    cards['median_turnaround'] = gatedBy(queue, () =>
      medianPerDay(
        'D-k4',
        'working_days',
        'submitted_to_released',
        range,
        w,
        released.map((x) => ({ at: x.at, value: workingDaysBetween(day(x.r.submitted_at), day(x.at)) })),
        (v) => v,
      ),
    );
    cards['waiting_requirements'] = gatedBy(queue, () =>
      endOfDay(
        'D-k5',
        'requests',
        'flagged_requirements',
        range,
        w,
        (end) =>
          rows.filter((r) => {
            const st = statusAt(history(r), end);
            return (
              st !== null &&
              OPEN_REQUEST_STATUSES.includes(st as never) &&
              r.flagged_requirements.some((f) => Date.parse(f.flagged_at) < end && (!f.resolved_at || Date.parse(f.resolved_at) >= end))
            );
          }).length,
      ),
    );
    cards['fees'] = gatedBy(blocks.fees, () => perDay('D-k6', 'centavos', 'paid_at', range, w, []));
    if (cards['fees'].data)
      cards['fees'] = {
        ...cards['fees'],
        data: perDay('D-k6', 'centavos', 'paid_at_net_of_refunds', range, w, await feePayments(tx, s, range)),
      };
  } else {
    cards['decided'] = gatedBy(queue, () =>
      perDay(
        'T-k2',
        'applications',
        'first_decided_at',
        range,
        w,
        decided.map((x) => ({ at: x.at })),
      ),
    );
    cards['cash'] = gatedBy(blocks.cash, () => perDay('T-k3', 'centavos', 'paid_at', range, w, []));
    if (cards['cash'].data)
      cards['cash'] = {
        ...cards['cash'],
        data: perDay(
          'T-k3',
          'centavos',
          'paid_at',
          range,
          w,
          (await cashPayouts(tx, s, range)).map((p) => ({ at: p.paid_at, weight: p.amount_centavos ?? 0 })),
        ),
      };
    cards['budget_used'] = await budgetUsedSeries(tx, s, range, w, blocks.budgets);
    cards['median_to_decide'] = gatedBy(queue, () =>
      medianPerDay(
        'T-k5',
        'days',
        'submitted_to_first_decision',
        range,
        w,
        decided.filter((x) => x.r.source !== 'Imported').map((x) => ({ at: x.at, value: daysBetween(x.r.submitted_at, x.at) })),
      ),
    );
    // QA5-02: the card's own definition, Approved + Mark to Release (queue.data.awaiting_release.total); T-k6 and T-s3.
    cards['waiting'] = gatedBy(queue, () =>
      endOfDay('T-k6', 'applications', 'status_history_approved_or_mark_to_release', range, w, countAt(['Approved', READY])),
    );
  }
  // GF-21: the last six Monday-start weeks, whatever the dates above (the board's heat grid).
  let weekday: Gated<ReturnType<typeof weekdayWeeks>> = gatedBy(blocks.queue, () => weekdayWeeks(today, []));
  if (weekday.data) {
    try {
      const from = weekday.data.from;
      const filed = await requestRows(tx, s, { range: { field: 'submitted_at', ...manilaDays(from, today) } });
      weekday = {
        ...weekday,
        data: weekdayWeeks(
          today,
          filed.map((r) => r.submitted_at),
        ),
      };
    } catch (e) {
      if (!(e instanceof AppError && e.code === 'ANALYTICS_LOCAL_LIMIT')) throw e;
      weekday = { status: 'unavailable', reasons: ['ANALYTICS_LOCAL_LIMIT'], data: null };
    }
  }
  return {
    bucket: 'day' as const,
    today,
    min_n: SERIES_MIN_N,
    cards,
    filed_by_weekday_week: weekday,
    ...(s.kind === 'tulong' ? { budget_cash_by_month: await budgetMonths(tx, s, range, blocks.budgets) } : {}),
  };
}

/** The payments feeFigures counts, one per payment: Dokyu, in scope, paid in range, net of refunds (D-k6). */
async function feePayments(tx: RepositoryFactory, s: Scope, range: Range) {
  const rows = await tx.repo(C.payments).find({
    in: {
      status: ['paid', 'refunded'],
      ...scopeIn<PaymentRow>(s.person, 'payments'),
      ...(s.barangay ? { barangay: [s.barangay] } : {}),
    } as never,
    range: { field: 'paid_at', ...manilaDays(range.from, range.to) } as never,
    limit: ANALYTICS_LIMIT + 1,
  });
  if (rows.length > ANALYTICS_LIMIT) throw tooMany('payments');
  const ids = [...new Set(rows.map((p) => p.request_id))];
  const kinds = new Map(
    (ids.length ? await tx.repo(C.requests).project({ in: { id: ids } }, ['id', 'kind', 'service_key']) : []).map((r) => [r.id, r]),
  );
  return rows
    .filter((p) => kinds.get(p.request_id)?.kind === 'dokyu' && (!s.serviceKey || kinds.get(p.request_id)?.service_key === s.serviceKey))
    .map((p) => ({ at: p.paid_at!, weight: p.amount_centavos - p.refunded_centavos }));
}
/** Cash payouts in scope paid in a period (the cash block's rows). */
async function cashPayouts(tx: RepositoryFactory, s: Scope, period: { from: string; to: string }, serviceKey = s.serviceKey) {
  const rows = await tx.repo(C.tulongPayouts).find({
    where: { form: 'Cash' },
    in: {
      ...scopeIn<TulongPayoutRow>(s.person, 'tulong', { barangay: 'barangay', item: 'item' }),
      ...(s.barangay ? { barangay: [s.barangay] } : {}),
      ...(serviceKey ? { service_key: [serviceKey] } : {}),
    } as never,
    range: { field: 'paid_at', ...manilaDays(period.from, period.to) },
    limit: ANALYTICS_LIMIT + 1,
  });
  if (rows.length > ANALYTICS_LIMIT) throw tooMany('payouts');
  return rows;
}
type BudgetRow = {
  service_key: string;
  item: string;
  reason: string | null;
  budget: null | {
    amount_centavos: number;
    period: { from: string; to: string };
    cash_released_centavos: number;
    cash_released_scope: string;
  };
};
const budgetRowsOf = (b: SourceBlock<unknown> | undefined) =>
  ((b?.data as { programmes?: BudgetRow[] } | null)?.programmes ?? []).filter((p) => p.budget !== null);

/** T-k4: cash released in each shown budget's period up to the end of each day, over the budgets' total (percent, 1 decimal). */
async function budgetUsedSeries(
  tx: RepositoryFactory,
  s: Scope,
  range: Range,
  w: { today: string; firstDay: string | null },
  b: SourceBlock<unknown> | undefined,
): Promise<Gated<Spark>> {
  if (!b || b.data === null) return { status: b?.status ?? 'denied', reasons: b?.reasons ?? ['NO_ACCESS'], data: null };
  const rows = budgetRowsOf(b);
  if (!rows.length) return { status: 'unavailable', reasons: ['NO_BUDGET_ENTERED'], data: null };
  // Only against whole programmes: a barangay-scoped share of the cash over the whole budget would mislead (as `remaining`).
  if (rows.some((p) => p.budget!.cash_released_scope !== 'whole_lgu'))
    return { status: 'unavailable', reasons: ['SCOPED_TO_BARANGAYS'], data: null };
  const total = rows.reduce((t, p) => t + p.budget!.amount_centavos, 0);
  const paid: Array<{ at: number; amount: number }> = [];
  for (const p of rows)
    for (const x of await cashPayouts(tx, s, p.budget!.period, p.service_key))
      paid.push({ at: Date.parse(x.paid_at), amount: x.amount_centavos ?? 0 });
  const spark = endOfDay(
    'T-k4',
    'percent',
    'cash_released_in_budget_period_over_budget',
    range,
    w,
    (end) => Math.round((paid.filter((x) => x.at < end).reduce((t, x) => t + x.amount, 0) / total) * 1000) / 10,
  );
  return { status: b.status, reasons: b.reasons, data: spark };
}

/** GF-23: cash released per month of each shown budget period; the months add up to the budget's `cash_released_centavos`. */
async function budgetMonths(tx: RepositoryFactory, s: Scope, range: Range, b: SourceBlock<unknown> | undefined) {
  if (!b || b.data === null) return { status: b?.status ?? 'denied', reasons: b?.reasons ?? ['NO_ACCESS'], data: null };
  const out = [];
  for (const p of budgetRowsOf(b)) {
    const { from, to } = p.budget!.period;
    const months = new Map<string, number>();
    for (
      let m = from.slice(0, 7);
      m <= to.slice(0, 7);
      m = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 1)).toISOString().slice(0, 7)
    )
      months.set(m, 0);
    for (const x of await cashPayouts(tx, s, p.budget!.period, p.service_key)) {
      const m = day(x.paid_at).slice(0, 7);
      months.set(m, (months.get(m) ?? 0) + (x.amount_centavos ?? 0));
    }
    out.push({
      service_key: p.service_key,
      item: p.item,
      period: p.budget!.period,
      cash_released_scope: p.budget!.cash_released_scope,
      months: [...months].map(([month, cash]) => ({ month, cash_released_centavos: cash })),
    });
  }
  return { status: b.status, reasons: b.reasons, data: { basis: 'paid_at' as const, programmes: out, range_to: range.to } };
}

// ---------------------------------------------------------------- the endpoint
interface ServiceQuery {
  kind: Kind;
  from?: string | undefined;
  to?: string | undefined;
  barangay_id?: string | undefined;
  service_key?: string | undefined;
  compare?: 'previous' | undefined;
}

export async function resolveBarangay(tx: RepositoryFactory, p: Person, tab: string, id: string | undefined) {
  if (!id) return undefined;
  const b = await tx.repo(C.barangays).get(id);
  if (!b) throw new AppError(400, 'VALIDATION_FAILED', 'Unknown barangay', { field: 'barangay_id' });
  assertInScope(p, tab, b.name);
  return b.name;
}

const QUEUE_COMPARED = (d: Awaited<ReturnType<typeof queueFigures>>) => ({
  filed_in_range: d.filed_in_range,
  'decided_in_range.total': d.decided_in_range.total,
  'decided_in_range.approved': d.decided_in_range.approved,
  'decided_in_range.rejected': d.decided_in_range.rejected,
  released_in_range: d.released_in_range,
  ready_in_range: d.ready_in_range,
  'time_to_decide.median_days': d.time_to_decide.median_days,
  'time_to_decide.n': d.time_to_decide.n,
  'turnaround.median_days': d.turnaround.median_days,
  'turnaround.median_working_days': d.turnaround.median_working_days,
  'turnaround.n': d.turnaround.n,
  'to_ready.median_working_days': d.to_ready.median_working_days,
  'to_ready.n': d.to_ready.n,
  'within_published_time.count': d.within_published_time?.count ?? null,
  'within_published_time.n': d.within_published_time?.n ?? null,
});

/** QA1-07: a service filter must name a service of this kind (400) that the person can open (403 OUT_OF_SCOPE). */
async function checkService(tx: RepositoryFactory, p: Person, kind: Kind, key: string | undefined) {
  if (!key) return;
  const svc = await tx.repo(C.services).findOne({ key });
  if (!svc || svc.kind !== kind)
    throw new AppError(400, 'VALIDATION_FAILED', `No ${kind === 'dokyu' ? 'Dokyu service' : 'Tulong program'} "${key}"`, {
      field: 'service_key',
    });
  const items = visibleItems(p, kind);
  if (items !== null && !items.includes(svc.item))
    throw new AppError(403, 'OUT_OF_SCOPE', `${svc.item} is outside your access`, { service_key: key });
}

export async function serviceAnalytics(req: FastifyRequest, q: ServiceQuery) {
  const { person } = await requireStaff(req);
  const kind = q.kind;
  if (!canOpenTab(person, kind)) throw new AppError(403, 'NO_ACCESS', `No access to ${kind === 'dokyu' ? 'Dokyu' : 'Tulong'}`);
  const range = rangeOf(req, q, 'history_recorded_at', DEFAULT_DAYS);
  const { store, clock } = req.server.deps;
  const at = clock.now().toISOString();
  const today = manilaDate(clock.now());
  await checkService(store, person, kind, q.service_key);
  const s: Scope = { person, kind, barangay: await resolveBarangay(store, person, kind, q.barangay_id), serviceKey: q.service_key };
  const sub = (tab: string, label: string) => canOpenSub(person, tab, subSlug(label));
  const gate = async <T>(allowed: boolean, read: () => Promise<T>): Promise<SourceBlock<T>> =>
    allowed ? guarded(at, async () => available(at, await read())) : denied<T>(at);
  const blocks = async (r: Range) => ({
    queue: await gate(sub(kind, KIND_SUBS[kind].queue), () => queueFigures(req, store, s, r)),
    ...(kind === 'dokyu'
      ? { fees: await gate(sub('payments', 'Transactions'), () => feeFigures(store, s, r)) }
      : {
          cash: await gate(sub('tulong', PICKUP_SUBS.tulong), () => cashFigures(store, s, r)),
          classes: await gate(sub('tulong', KIND_SUBS.tulong.queue), () => classFigures(store, s, r, today)),
        }),
  });
  const now = await blocks(range);
  const pickup = await gate(sub(kind, PICKUP_SUBS[kind]), () => pickupFigures(req, store, s));
  const rawBudgets = kind === 'tulong' ? await gate(sub('tulong', KIND_SUBS.tulong.home), () => budgetFigures(store, s, range)) : undefined;
  // A programme whose payouts pass the bound is left out by name; the block then says it is partial (QA1-03).
  const budgets = rawBudgets?.data?.incomplete
    ? { ...rawBudgets, status: 'partial' as const, complete: false, reasons: ['SOME_PROGRAMMES_UNAVAILABLE'] }
    : rawBudgets;
  let compare: Compared | null = null;
  if (q.compare === 'previous') {
    const prev = previousRange(range);
    const p = await blocks(prev);
    compare = compareHead(prev, {
      queue: comparedBlock(p.queue, QUEUE_COMPARED),
      ...('fees' in p && p.fees ? { fees: comparedBlock(p.fees, (d) => figures(d)) } : {}),
      ...('cash' in p && p.cash
        ? { cash: comparedBlock(p.cash, (d) => figures(d)), classes: comparedBlock(p.classes!, (d) => figures(d)) }
        : {}),
    });
  }
  const showsPayments = 'fees' in now && now.fees?.data;
  const body = {
    contract: 'service-analytics-v1' as const,
    kind,
    generated_at: at,
    timezone: 'Asia/Manila' as const,
    range,
    can_export: await canExportOverview(store, person, kind),
    filters: { barangay_id: q.barangay_id ?? null, service_key: q.service_key ?? null },
    ...testData(req, showsPayments ? ['MOCK_PAYMENTS'] : []),
    compare,
    ...now,
    pickup,
    ...(budgets ? { budgets } : {}),
    // GF-20 to GF-23: the daily series for the board charts, each under its own block's gate (API-DASHBOARDS §6).
    series: await serviceSeries(req, store, s, range, {
      queue: now.queue,
      pickup,
      budgets,
      ...('fees' in now ? { fees: now.fees } : {}),
      ...('cash' in now ? { cash: now.cash } : {}),
    }),
    not_available: [
      { metric: 'holidays', reason: 'Holidays are not stored: working days exclude weekends only' },
      ...(kind === 'tulong'
        ? [
            {
              metric: 'set_aside',
              reason: 'Approved amounts are listed with the applications waiting for release, not taken off the budget',
            },
            { metric: 'goods_and_services_value', reason: 'Goods and service payouts have no peso value' },
            { metric: 'other_sectors', reason: 'Only the senior citizen, PWD, solo parent and 4Ps beneficiary classes are recorded' },
          ]
        : [
            {
              metric: 'pickup_reminder',
              reason: 'A reminder to every resident waiting would be a bulk message; it waits for the decision on notifications',
            },
          ]),
    ],
  };
  const sq = {
    barangay: s.barangay,
    service: q.service_key ? ((await store.repo(C.services).findOne({ key: q.service_key }))?.item ?? null) : null,
  };
  return { ...body, summary: kind === 'dokyu' ? dokyuSummary(body, sq) : tulongSummary(body, sq) };
}
