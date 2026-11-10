import type { FastifyRequest } from 'fastify';
import { C, type PaymentRow, type RequestRow, type TulongPayoutRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { DAY_MS, manilaDate, manilaDays } from '../../lib/time.ts';
import { canOpenSub, canOpenTab, visibleBarangays, visibleItems, tabByKey, type Person } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { assertInScope, requireStaff, scopeIn } from '../access/service.ts';
import { KIND_SUBS } from '../catalog/service.ts';
import { DONE_STATUSES, OPEN_REQUEST_STATUSES } from '../requests/dto.ts';
import { PICKUP_SUBS } from '../requests/staff.ts';
import { CLASSES } from '../residents/options.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { ANALYTICS_LIMIT, available, compareHead, comparedBlock, denied, figures, guarded, previousRange, rangeOf, testData, type Compared, type Range, type SourceBlock } from './envelope.ts';

/**
 * DB-20, DB-21 (API-DASHBOARDS §2): the Dokyu and Tulong overview figures, from each request's own status history and
 * the payouts and payments, under the same scope as GET /staff/requests (barangays and items). Every block has its own
 * sub; a figure that is not stored is null with its reason, never 0.
 */
export type Kind = 'dokyu' | 'tulong';
const DEFAULT_DAYS = 30;
const REQUEST_FIELDS = ['id', 'reference_no', 'kind', 'service_key', 'item', 'type_name', 'barangay', 'barangay_id', 'status', 'status_history', 'submitted_at', 'applicant_name', 'applicant_account_id', 'flagged_requirements', 'release'] as const;
type Req = Pick<RequestRow, (typeof REQUEST_FIELDS)[number]>;
/** What a resolution counts as per kind: Tulong may also end Completed. */
const RELEASED: Record<Kind, string[]> = { dokyu: ['Released'], tulong: ['Released', 'Completed'] };
const DECIDED = ['Approved', 'Rejected'];
/** The classes the Tulong board shows (decision: Senior Citizen, PWD, Solo Parent and 4Ps only). */
const SECTOR_CLASSES = ['Senior Citizen', 'Person with Disability (PWD)', 'Solo Parent', '4Ps Beneficiary'] as const;

// ---------------------------------------------------------------- pure helpers (unit-tested)
/** Weekdays (Mon–Fri) after `from` up to and including `to`; the same day is 0. Holidays are not stored. */
export function workingDaysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`), b = Date.parse(`${to}T00:00:00Z`);
  if (b <= a) return 0;
  const days = Math.round((b - a) / DAY_MS);
  const weeks = Math.floor(days / 7);
  let n = weeks * 5;
  for (let i = weeks * 7 + 1; i <= days; i++) { const d = new Date(a + i * DAY_MS).getUTCDay(); if (d !== 0 && d !== 6) n++; }
  return n;
}
const day = (iso: string) => manilaDate(new Date(iso));
const inRange = (iso: string | null | undefined, r: Range) => { if (!iso) return false; const d = day(iso); return d >= r.from && d <= r.to; };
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
/** When the request entered its current status (the last history entry), else its submission. */
export const sinceOf = (r: Pick<Req, 'status_history' | 'submitted_at' | 'status'>) => [...r.status_history].reverse().find((h) => h.status === r.status)?.at ?? r.submitted_at;

/** Each completed stay in a status: from entering it to the next history entry (the stay ends at that entry). */
export function stays(r: Pick<Req, 'status_history'>) {
  const out: Array<{ status: string; start: string; end: string }> = [];
  for (let i = 0; i + 1 < r.status_history.length; i++) out.push({ status: r.status_history[i]!.status, start: r.status_history[i]!.at, end: r.status_history[i + 1]!.at });
  return out;
}

/** Open requests past their service's published processing time (working days since filing > target). */
export function isOverdue(r: Pick<Req, 'submitted_at' | 'status'>, target: number | null | undefined, today: string) {
  return target !== null && target !== undefined && !DONE_STATUSES.has(r.status) && workingDaysBetween(day(r.submitted_at), today) > target;
}

// ---------------------------------------------------------------- reads
interface Scope { person: Person; kind: Kind; barangay: string | undefined; serviceKey: string | undefined }
const requestIn = (s: Scope) => ({ ...scopeIn<RequestRow>(s.person, s.kind, { barangay: 'barangay', item: 'item' }), ...(s.barangay ? { barangay: [s.barangay] } : {}), ...(s.serviceKey ? { service_key: [s.serviceKey] } : {}) });
const tooMany = (what: string) => new AppError(409, 'ANALYTICS_LOCAL_LIMIT', `Too many ${what} to count here; narrow the range or filters`);
async function requestRows(tx: RepositoryFactory, s: Scope, extra: { in?: Record<string, readonly unknown[]>; range?: { field: 'submitted_at' | 'updated_at'; gte?: string; lt?: string } } = {}) {
  const rows = await tx.repo(C.requests).project({ where: { kind: s.kind }, in: { ...requestIn(s), ...(extra.in ?? {}) } as never, ...(extra.range ? { range: extra.range as never } : {}), limit: ANALYTICS_LIMIT + 1 }, REQUEST_FIELDS);
  if (rows.length > ANALYTICS_LIMIT) throw tooMany('requests');
  return rows as Req[];
}
/** Requests with any history entry possibly in the range (their last update is on or after the range start). */
const touchedSince = (tx: RepositoryFactory, s: Scope, r: Range) => requestRows(tx, s, { range: { field: 'updated_at', ...manilaDays(r.from, null) } });

export async function targetsFor(tx: RepositoryFactory, keys: string[]) {
  const rows = keys.length ? await tx.repo(C.serviceTargets).find({ in: { service_key: keys } }) : [];
  return new Map(rows.map((t) => [t.service_key, t.processing_days_max]));
}

/** The queue block: counts now, flow in range, stage times and the per-service table. */
export async function queueFigures(req: FastifyRequest, tx: RepositoryFactory, s: Scope, range: Range) {
  const today = manilaDate(req.server.deps.clock.now());
  const byStatus = await tx.repo(C.requests).countBy('status', { where: { kind: s.kind }, in: requestIn(s) as never });
  const open = await requestRows(tx, s, { in: { status: OPEN_REQUEST_STATUSES } });
  const filed = await requestRows(tx, s, { range: { field: 'submitted_at', ...manilaDays(range.from, range.to) } });
  const touched = await touchedSince(tx, s, range);
  const services = (await tx.repo(C.services).find({ where: { kind: s.kind } })).filter((x) => {
    const items = visibleItems(s.person, s.kind);
    return (items === null || items.includes(x.item)) && (!s.serviceKey || x.key === s.serviceKey);
  });
  const targets = await targetsFor(tx, services.map((x) => x.key));
  // Flow in range, each from the request's own history (server times).
  const decided = touched.map((r) => ({ r, h: firstAt(r, DECIDED) })).filter((x) => x.h && inRange(x.h.at, range));
  const released = touched.map((r) => ({ r, h: firstAt(r, RELEASED[s.kind]) })).filter((x) => x.h && inRange(x.h.at, range));
  const turnaround = released.map(({ r, h }) => ({ r, days: daysBetween(r.submitted_at, h!.at), working: workingDaysBetween(day(r.submitted_at), day(h!.at)) }));
  // Stays in each status that ended in range.
  const stayDays = new Map<string, number[]>();
  for (const r of touched) for (const st of stays(r)) if (inRange(st.end, range)) { const a = stayDays.get(st.status) ?? []; a.push(daysBetween(st.start, st.end)); stayDays.set(st.status, a); }
  const openBy = new Map<string, Req[]>();
  for (const r of open) { const a = openBy.get(r.status) ?? []; a.push(r); openBy.set(r.status, a); }
  const oldest = (rows: Req[]) => {
    const o = [...rows].sort((a, b) => sinceOf(a).localeCompare(sinceOf(b)) || a.reference_no.localeCompare(b.reference_no))[0];
    return o ? { id: o.id, reference_no: o.reference_no, type_name: o.type_name, barangay: o.barangay, since: sinceOf(o), days_waiting: round1(daysBetween(sinceOf(o), req.server.deps.clock.now().toISOString())) } : null;
  };
  const stages = OPEN_REQUEST_STATUSES.filter((st) => (byStatus[st] ?? 0) > 0 || stayDays.has(st) || ['Submitted', 'Under Verification', 'Under Review', 'Approved', 'Mark to Release'].includes(st)).map((status) => {
    const t = spread(stayDays.get(status) ?? []);
    return { status, open: byStatus[status] ?? 0, days_in_stage: { basis: 'stays_ended_in_range', n: t.n, median_days: t.median, p90_days: t.p90 }, oldest: oldest(openBy.get(status) ?? []) };
  });
  const openOf = (key: string) => open.filter((r) => r.service_key === key);
  const serviceRows = services.map((x) => {
    const done = turnaround.filter((t) => t.r.service_key === x.key);
    const target = targets.get(x.key) ?? null;
    const w = spread(done.map((d) => d.working), (n) => n);
    const within = target === null ? null : { n: done.length, count: done.filter((d) => d.working <= target).length };
    const o = openOf(x.key);
    return {
      service_key: x.key, item: x.item, status: x.status, open: o.length, open_with_flags: o.filter((r) => r.flagged_requirements.some((f) => !f.resolved_at)).length,
      released_in_range: done.length, median_working_days: w.median, p90_working_days: w.p90,
      target_working_days: target, within_target: within, overdue_open: target === null ? null : o.filter((r) => isOverdue(r, target, today)).length,
    };
  }).sort((a, b) => b.open - a.open || a.item.localeCompare(b.item));
  const targeted = turnaround.filter((t) => targets.get(t.r.service_key) !== null && targets.get(t.r.service_key) !== undefined);
  const decidedOut = { total: decided.length, approved: decided.filter((d) => d.h!.status === 'Approved').length, rejected: decided.filter((d) => d.h!.status === 'Rejected').length };
  const decide = spread(decided.map(({ r, h }) => daysBetween(r.submitted_at, h!.at)));
  const cal = spread(turnaround.map((t) => t.days));
  const work = spread(turnaround.map((t) => t.working), (n) => n);
  const buckets = Array.from({ length: 11 }, (_, i) => ({ working_days: String(i), count: turnaround.filter((t) => t.working === i).length }));
  buckets.push({ working_days: '11+', count: turnaround.filter((t) => t.working > 10).length });
  const filedPoints = new Map<string, number>();
  for (let t = Date.parse(`${range.from}T00:00:00Z`); t <= Date.parse(`${range.to}T00:00:00Z`); t += DAY_MS) filedPoints.set(new Date(t).toISOString().slice(0, 10), 0);
  for (const r of filed) { const d = day(r.submitted_at); filedPoints.set(d, (filedPoints.get(d) ?? 0) + 1); }
  return {
    by_status: byStatus, open: open.length, total: Object.values(byStatus).reduce((a, b) => a + b, 0),
    filed_in_range: filed.length, filed_trend: { bucket: 'day' as const, points: [...filedPoints].map(([start, count]) => ({ start, count })) },
    decided_in_range: decidedOut,
    time_to_decide: { basis: 'submitted_to_first_decision', n: decide.n, median_days: decide.median, p90_days: decide.p90 },
    released_in_range: released.length,
    turnaround: { basis: 'submitted_to_released', n: cal.n, median_days: cal.median, p90_days: cal.p90, median_working_days: work.median, p90_working_days: work.p90, distribution_working_days: buckets },
    within_published_time: targeted.length ? { n: targeted.length, count: targeted.filter((t) => t.working <= targets.get(t.r.service_key)!).length, services_with_target: services.filter((x) => (targets.get(x.key) ?? null) !== null).length } : null,
    overdue_open: services.some((x) => (targets.get(x.key) ?? null) !== null) ? open.filter((r) => isOverdue(r, targets.get(r.service_key), today)).length : null,
    stages, services: serviceRows, oldest_open: oldest(open),
    working_days_note: 'weekends_excluded_holidays_not_counted' as const,
  };
}

/** Waiting at Mark to Release (pickup or payout), oldest first: the person's Release & pickup / Payouts view. */
async function pickupFigures(req: FastifyRequest, tx: RepositoryFactory, s: Scope) {
  const rows = await requestRows(tx, s, { in: { status: ['Mark to Release'] } });
  const now = req.server.deps.clock.now().toISOString();
  const items = rows.map((r) => ({ id: r.id, reference_no: r.reference_no, type_name: r.type_name, barangay: r.barangay, since: r.release?.marked_at ?? sinceOf(r) }))
    .sort((a, b) => a.since.localeCompare(b.since) || a.reference_no.localeCompare(b.reference_no))
    .map((x) => ({ ...x, days_waiting: round1(daysBetween(x.since, now)) }));
  return { waiting: items.length, oldest: items.slice(0, 20) };
}

/** DB-21: Dokyu fees paid in range, net of refunds, from the payments the person's Transactions page lists. Test payments only (Q-20). */
async function feeFigures(tx: RepositoryFactory, s: Scope, range: Range) {
  const rows = (await tx.repo(C.payments).find({ in: { status: ['paid', 'refunded'], ...scopeIn<PaymentRow>(s.person, 'payments'), ...(s.barangay ? { barangay: [s.barangay] } : {}) } as never, range: { field: 'paid_at', ...manilaDays(range.from, range.to) } as never, limit: ANALYTICS_LIMIT + 1 }));
  if (rows.length > ANALYTICS_LIMIT) throw tooMany('payments');
  const ids = [...new Set(rows.map((p) => p.request_id))];
  const kinds = new Map((ids.length ? await tx.repo(C.requests).project({ in: { id: ids } }, ['id', 'kind', 'service_key']) : []).map((r) => [r.id, r]));
  const mine = rows.filter((p) => kinds.get(p.request_id)?.kind === 'dokyu' && (!s.serviceKey || kinds.get(p.request_id)?.service_key === s.serviceKey));
  const gross = mine.reduce((t, p) => t + p.amount_centavos, 0), refunded = mine.reduce((t, p) => t + p.refunded_centavos, 0);
  return { basis: 'paid_at' as const, authority: 'test_payments' as const, payments: mine.length, gross_centavos: gross, refunded_centavos: refunded, net_centavos: gross - refunded };
}

/** Tulong cash released in range (Cash payouts with an amount); goods and services have no peso value and are counted apart. */
async function cashFigures(tx: RepositoryFactory, s: Scope, range: Range) {
  const rows = await tx.repo(C.tulongPayouts).find({ in: { ...scopeIn<TulongPayoutRow>(s.person, 'tulong', { barangay: 'barangay', item: 'item' }), ...(s.barangay ? { barangay: [s.barangay] } : {}), ...(s.serviceKey ? { service_key: [s.serviceKey] } : {}) } as never, range: { field: 'paid_at', ...manilaDays(range.from, range.to) }, limit: ANALYTICS_LIMIT + 1 });
  if (rows.length > ANALYTICS_LIMIT) throw tooMany('payouts');
  const cash = rows.filter((p) => p.form === 'Cash');
  return {
    basis: 'paid_at' as const, cash_released_centavos: cash.reduce((t, p) => t + (p.amount_centavos ?? 0), 0), cash_payouts: cash.length,
    cash_payouts_without_amount: cash.filter((p) => p.amount_centavos === null).length,
    goods_payouts: rows.filter((p) => p.form === 'Goods').length, service_payouts: rows.filter((p) => p.form === 'Service').length,
  };
}

/** Approved applicants in range by sector class. One person can be in several classes, so these are not shares of a whole. */
async function classFigures(tx: RepositoryFactory, s: Scope, range: Range) {
  const touched = await touchedSince(tx, s, range);
  const accounts = [...new Set(touched.filter((r) => { const h = firstAt(r, ['Approved']); return h && inRange(h.at, range); }).map((r) => r.applicant_account_id))];
  const people = accounts.length ? await tx.repo(C.individuals).find({ in: { account_id: accounts } }) : [];
  const by: Record<string, number> = Object.fromEntries(SECTOR_CLASSES.map((c) => [c, 0]));
  let none = 0;
  for (const p of people) {
    const has = SECTOR_CLASSES.filter((c) => p[CLASSES[c]] === true);
    for (const c of has) by[c]!++;
    if (!has.length) none++;
  }
  return { basis: 'first_approved_in_range' as const, approved_applicants: accounts.length, by_class: by, with_none_of_these: none, profile_not_found: accounts.length - people.length, note: 'a_person_may_be_in_more_than_one' as const };
}

/** Q-49: the optional budget per programme, cash released in its period, set aside (not stored) and remaining. */
async function budgetFigures(tx: RepositoryFactory, s: Scope, range: Range) {
  const items = visibleItems(s.person, 'tulong');
  const programmes = (await tx.repo(C.services).find({ where: { kind: 'tulong' } })).filter((x) => (items === null || items.includes(x.item)) && (!s.serviceKey || x.key === s.serviceKey));
  const wholeLgu = visibleBarangays(s.person, tabByKey('tulong')) === null && !s.barangay;
  const out = [];
  for (const p of programmes.sort((a, b) => a.item.localeCompare(b.item))) {
    const budgets = await tx.repo(C.programmeBudgets).find({ where: { service_key: p.key } });
    const b = budgets.filter((x) => x.period_from <= range.to && x.period_to >= range.to).sort((x, y) => y.period_from.localeCompare(x.period_from))[0] ?? null;
    if (!b) { out.push({ service_key: p.key, item: p.item, budget: null, reason: 'NO_BUDGET_ENTERED' as const }); continue; }
    const payouts = (await tx.repo(C.tulongPayouts).find({ where: { service_key: p.key, form: 'Cash' }, in: scopeIn<TulongPayoutRow>(s.person, 'tulong', { barangay: 'barangay' }) as never, limit: ANALYTICS_LIMIT + 1 }))
      .filter((x) => { const d = day(x.paid_at); return d >= b.period_from && d <= b.period_to && (!s.barangay || x.barangay === s.barangay); });
    if (payouts.length > ANALYTICS_LIMIT) throw tooMany('payouts');
    const released = payouts.reduce((t, x) => t + (x.amount_centavos ?? 0), 0);
    out.push({
      service_key: p.key, item: p.item, reason: null,
      budget: {
        id: b.id, version: b.version, amount_centavos: b.amount_centavos, period: { from: b.period_from, to: b.period_to }, set_by: b.set_by, updated_at: b.updated_at,
        cash_released_centavos: released, cash_released_scope: wholeLgu ? 'whole_lgu' as const : 'your_barangays' as const,
        set_aside_centavos: null, set_aside_reason: 'APPROVED_AMOUNTS_NOT_STORED' as const,
        // Only against the whole programme: a scoped person's released total is part of it, so "remaining" would mislead.
        remaining_centavos: wholeLgu ? b.amount_centavos - released : null, remaining_reason: wholeLgu ? null : 'SCOPED_TO_BARANGAYS' as const,
      },
    });
  }
  return { programmes: out };
}

// ---------------------------------------------------------------- the endpoint
export interface ServiceQuery { kind: Kind; from?: string | undefined; to?: string | undefined; barangay_id?: string | undefined; service_key?: string | undefined; compare?: 'previous' | undefined }

export async function resolveBarangay(tx: RepositoryFactory, p: Person, tab: string, id: string | undefined) {
  if (!id) return undefined;
  const b = await tx.repo(C.barangays).get(id);
  if (!b) throw new AppError(400, 'VALIDATION_FAILED', 'Unknown barangay', { field: 'barangay_id' });
  assertInScope(p, tab, b.name);
  return b.name;
}

const QUEUE_COMPARED = (d: Awaited<ReturnType<typeof queueFigures>>) => ({
  filed_in_range: d.filed_in_range, 'decided_in_range.total': d.decided_in_range.total, 'decided_in_range.approved': d.decided_in_range.approved, 'decided_in_range.rejected': d.decided_in_range.rejected,
  released_in_range: d.released_in_range, 'time_to_decide.median_days': d.time_to_decide.median_days, 'turnaround.median_days': d.turnaround.median_days, 'turnaround.median_working_days': d.turnaround.median_working_days,
  'within_published_time.count': d.within_published_time?.count ?? null, 'within_published_time.n': d.within_published_time?.n ?? null,
});

export async function serviceAnalytics(req: FastifyRequest, q: ServiceQuery) {
  const { person } = await requireStaff(req);
  const kind = q.kind;
  if (!canOpenTab(person, kind)) throw new AppError(403, 'NO_ACCESS', `No access to ${kind === 'dokyu' ? 'Dokyu' : 'Tulong'}`);
  const range = rangeOf(req, q, 'history_recorded_at', DEFAULT_DAYS);
  const { store, clock } = req.server.deps;
  const at = clock.now().toISOString();
  const s: Scope = { person, kind, barangay: await resolveBarangay(store, person, kind, q.barangay_id), serviceKey: q.service_key };
  const sub = (tab: string, label: string) => canOpenSub(person, tab, subSlug(label));
  const gate = async <T>(allowed: boolean, read: () => Promise<T>): Promise<SourceBlock<T>> => (allowed ? guarded(at, async () => available(at, await read())) : denied<T>(at));
  const blocks = async (r: Range) => ({
    queue: await gate(sub(kind, KIND_SUBS[kind].queue), () => queueFigures(req, store, s, r)),
    ...(kind === 'dokyu'
      ? { fees: await gate(sub('payments', 'Transactions'), () => feeFigures(store, s, r)) }
      : { cash: await gate(sub('tulong', PICKUP_SUBS.tulong), () => cashFigures(store, s, r)), classes: await gate(sub('tulong', KIND_SUBS.tulong.queue), () => classFigures(store, s, r)) }),
  });
  const now = await blocks(range);
  const pickup = await gate(sub(kind, PICKUP_SUBS[kind]), () => pickupFigures(req, store, s));
  const budgets = kind === 'tulong' ? await gate(sub('tulong', KIND_SUBS.tulong.home), () => budgetFigures(store, s, range)) : undefined;
  let compare: Compared | null = null;
  if (q.compare === 'previous') {
    const prev = previousRange(range);
    const p = await blocks(prev);
    compare = compareHead(prev, {
      queue: comparedBlock(p.queue, QUEUE_COMPARED),
      ...('fees' in p && p.fees ? { fees: comparedBlock(p.fees, (d) => figures(d)) } : {}),
      ...('cash' in p && p.cash ? { cash: comparedBlock(p.cash, (d) => figures(d)), classes: comparedBlock(p.classes!, (d) => figures(d)) } : {}),
    });
  }
  const showsPayments = 'fees' in now && now.fees?.data;
  return {
    contract: 'service-analytics-v1' as const, kind, generated_at: at, timezone: 'Asia/Manila' as const, range,
    filters: { barangay_id: q.barangay_id ?? null, service_key: q.service_key ?? null },
    ...testData(req, showsPayments ? ['MOCK_PAYMENTS'] : []), compare,
    ...now, pickup, ...(budgets ? { budgets } : {}),
    not_available: [
      { metric: 'holidays', reason: 'Holidays are not stored: working days exclude weekends only' },
      ...(kind === 'tulong' ? [
        { metric: 'set_aside', reason: 'An approval stores no amount; the amount is fixed only when the payout is recorded' },
        { metric: 'goods_and_services_value', reason: 'Goods and service payouts have no peso value' },
        { metric: 'other_sectors', reason: 'Only Senior Citizen, PWD, Solo Parent and 4Ps are recorded classes' },
      ] : [{ metric: 'pickup_reminder', reason: 'A reminder to every resident waiting is a bulk message, held for the notification decision (Q-06)' }]),
    ],
  };
}

export { DECIDED, RELEASED };
