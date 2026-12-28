import type { FastifyRequest } from 'fastify';
import {
  C,
  type AdvisoryRow,
  type AlertRow,
  type CommandCaseRow,
  type IncidentRow,
  type VulnerabilityRow,
} from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { DAY_MS, manilaDate, manilaDays } from '../../lib/time.ts';
import type { Person } from '../access/engine.ts';
import { can, canOpenSub, inScope, tabByKey, visibleBarangays } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { requireStaff, scopeIn, scopeList } from '../access/service.ts';
import { viewableFilters } from '../command/access.ts';
import { reviewedNoTeam } from '../command/work.ts';
import { access as alertAccess, visibleIds } from '../alerts/access.ts';
import { standing } from '../alerts/audience.ts';
import { access as readinessAccess, bounded as readinessBounded } from '../centre-readiness/basis.ts';
import { centres as readinessCentres, view as readinessView } from '../centre-readiness/service.ts';
import { access as evacuationAccess } from '../evacuees/service.ts';
import { access as profileAccess } from '../centres/service.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import {
  canCommand,
  canLegacy,
  channelOf,
  checkType,
  filterBarangay,
  loadCommand,
  loadLegacy,
  receivedDecided,
  sourceMatches,
  type RegisterFilters,
  type SourceBlock,
} from './register.ts';
import { advisorySummary, centreSummary, incidentSummary } from '../overview/summary.ts';
import { canExportOverview } from '../overview/policy.ts';
import { SERIES_MIN_N, endOfDay, firstDayOf, medianPerDay, perDay, shiftDay, type Spark } from '../overview/series.ts';
import {
  ANALYTICS_LIMIT,
  available,
  compareHead,
  comparedBlock,
  denied,
  figures,
  guarded,
  previousRange,
  rangeOf as envelopeRange,
  testData,
  type Compared,
  type Range,
} from '../overview/envelope.ts';
import { assertWithin } from '../../lib/row-limits.ts';

/**
 * Sakuna v2 §3: analytics from stored records only. Each data source is its own block (available / denied /
 * unavailable); a denied block carries no figures, an unavailable one says why, and nothing missing becomes zero.
 * Times are server-recorded unless a field says otherwise.
 */
const WEEKLY_AFTER_DAYS = 92;
/** Calendar months above two years (Kim, 20 Nov 2026: ranges up to ten years), so a chart has at most ~120 points. */
const MONTHLY_AFTER_DAYS = 731;

/** Days analytics cover when no range is given: the same as the register (and so the Incident reports page). */
const ANALYTICS_DEFAULT_DAYS = 90;
/** Kim 20 Nov 2026: historical imports go back years, so Sakuna figures take ranges of up to 10 years (still row-bounded by ANALYTICS_LIMIT). */
const ANALYTICS_MAX_DAYS = 3660;
/** The requested range, or the last 90 Manila days ending today; at most 3660 days. */
export function rangeOf(req: FastifyRequest, q: { from?: string | undefined; to?: string | undefined }, basis: string): Range {
  return envelopeRange(req, q, basis, ANALYTICS_DEFAULT_DAYS, ANALYTICS_MAX_DAYS);
}

/** Day buckets (Monday-start weeks above 92 days, calendar months above 731) covering the range, each starting at zero. */
export function buckets(range: Range) {
  const days = Math.round((Date.parse(range.to) - Date.parse(range.from)) / DAY_MS) + 1;
  const bucket: 'day' | 'week' | 'month' = days > MONTHLY_AFTER_DAYS ? 'month' : days > WEEKLY_AFTER_DAYS ? 'week' : 'day';
  const startOf = (day: string) => {
    if (bucket === 'day') return day;
    if (bucket === 'month') return day.slice(0, 7) + '-01';
    const d = new Date(`${day}T00:00:00Z`);
    return new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY_MS).toISOString().slice(0, 10);
  };
  const starts: string[] = [];
  if (bucket === 'month') {
    for (let d = new Date(`${startOf(range.from)}T00:00:00Z`); d.toISOString().slice(0, 10) <= range.to; d.setUTCMonth(d.getUTCMonth() + 1))
      starts.push(d.toISOString().slice(0, 10));
    return { bucket, starts, startOf };
  }
  for (
    let t = Date.parse(`${startOf(range.from)}T00:00:00Z`);
    t <= Date.parse(`${range.to}T00:00:00Z`);
    t += (bucket === 'day' ? 1 : 7) * DAY_MS
  )
    starts.push(new Date(t).toISOString().slice(0, 10));
  return { bucket, starts, startOf };
}
function trend<T, K extends string = 'count'>(
  range: Range,
  rows: T[],
  instant: (r: T) => string | null,
  fields: Record<K, (r: T) => number> = { count: () => 1 } as Record<K, (r: T) => number>,
) {
  const b = buckets(range);
  const points = b.starts.map((start) => ({ start, ...Object.fromEntries(Object.keys(fields).map((k) => [k, 0])) })) as Array<
    { start: string } & Record<K, number>
  >;
  const at = new Map(points.map((p) => [p.start, p]));
  for (const r of rows) {
    const t = instant(r);
    if (!t) continue;
    const day = manilaDate(new Date(t));
    if (day < range.from || day > range.to) continue;
    const p = at.get(b.startOf(day));
    if (!p) continue;
    for (const [k, f] of Object.entries(fields) as Array<[K, (r: T) => number]>) (p as Record<K, number>)[k] += f(r);
  }
  return { bucket: b.bucket, points };
}
const tally = <T>(rows: T[], key: (r: T) => string | null | undefined, seed: readonly string[] = []) => {
  const out: Record<string, number> = Object.fromEntries(seed.map((k) => [k, 0]));
  for (const r of rows) {
    const k = key(r);
    if (k !== null && k !== undefined) out[k] = (out[k] ?? 0) + 1;
  }
  return out;
};

/** Median and p90 (nearest rank) in whole minutes, with n; null figures when n is 0. Never estimated. */
export function timing(minutes: number[], basis: string) {
  const v = [...minutes].sort((a, b) => a - b);
  const rank = (p: number) => v[Math.max(0, Math.ceil(p * v.length) - 1)]!;
  return {
    n: v.length,
    median_minutes: v.length ? Math.round(rank(0.5)) : null,
    p90_minutes: v.length ? Math.round(rank(0.9)) : null,
    basis,
  };
}
const minutesBetween = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 60_000;

// ---------------------------------------------------------------- incidents
const ACTIVE = ['received', 'validated', 'dispatched', 'responding', 'closure_review'];
/** First server-recorded time the case's phase timeline reached `phase` (public_updates is written with every change). */
const firstPhase = (c: CommandCaseRow, phase: string) => c.public_updates.find((u) => u.phase === phase)?.recorded_at ?? null;

/** DB-11: the command steps, each from the first time the case reached `from` to the first time after that it reached `to`. */
const STEPS = [
  ['received', 'validated'],
  ['validated', 'dispatched'],
  ['dispatched', 'responding'],
  ['responding', 'closure_review'],
  ['closure_review', 'closed'],
] as const;
/** Below this many cases a step's median and p90 are null (API-DASHBOARDS §1.3). */
export const STEP_MIN_N = 5;
export function stepTimings(cases: Array<{ received_at: string; public_updates: Array<{ phase: string; recorded_at: string }> }>) {
  return STEPS.map(([from, to]) => {
    const minutes: number[] = [];
    for (const c of cases) {
      const start = from === 'received' ? c.received_at : c.public_updates.find((u) => u.phase === from)?.recorded_at;
      const end = start ? c.public_updates.find((u) => u.phase === to && u.recorded_at >= start)?.recorded_at : undefined;
      if (start && end) minutes.push(minutesBetween(start, end));
    }
    const t = timing(minutes, 'server_recorded_at');
    return {
      step: `${from}_to_${to}`,
      from_phase: from,
      to_phase: to,
      ...t,
      ...(t.n < STEP_MIN_N ? { median_minutes: null, p90_minutes: null } : {}),
    };
  });
}

/** Command cases active now in the caller's scope, with the non-date filters; null past the bound (never a cut count). */
async function activeNow(tx: RepositoryFactory, person: Person, f: RegisterFilters, barangay: string | undefined) {
  const filters = await viewableFilters(person, tx);
  if (!filters) return null;
  const rows = await tx.repo(C.commandCases).project(
    {
      // Sakuna step 8 (Kim, 20 Nov 2026): event_id "none" is the reports not linked to a disaster, as on the register.
      in: { ...filters, phase: ACTIVE, ...(barangay ? { barangay: [barangay] } : {}) } as never,
      ...(f.event_id ? { where: { event_id: f.event_id === 'none' ? null : f.event_id } } : {}),
      limit: ANALYTICS_LIMIT + 1,
    },
    ['id', 'ref', 'event_id', 'assessment', 'intake_source', 'barangay', 'phase', 'triage', 'updated_at'],
  );
  if (rows.length > ANALYTICS_LIMIT) return null;
  return rows.filter((c) => (!f.type || c.assessment.type === f.type) && sourceMatches(f.source, channelOf(c).channel));
}
type ActiveCase = NonNullable<Awaited<ReturnType<typeof activeNow>>>[number];

/** Sakuna dashboard additions (owner, 30 Nov 2026): at most this many active incidents are listed for the map. */
const ACTIVE_ITEMS_MAX = 200;
/**
 * The active command cases now (the same set as `active_now`: the caller's command office, event and barangay scope,
 * with the page's non-date filters), newest update first. Every case listed is one the caller can open, so each carries
 * its reported coordinates. Older-app reports are not listed: they have no command phase.
 */
function activeMap(rows: ActiveCase[]) {
  const located = (c: ActiveCase) => c.assessment.location.lat !== null && c.assessment.location.lng !== null;
  const sorted = [...rows].sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id));
  return {
    total: rows.length,
    with_location: rows.filter(located).length,
    // Counted over every active case, not only the ones listed, as `by_phase.received` is.
    awaiting_validation: rows.filter((c) => c.phase === 'received' && !reviewedNoTeam(c)).length,
    items: sorted.slice(0, ACTIVE_ITEMS_MAX).map((c) => ({
      id: c.id,
      reference_no: c.ref,
      type: c.assessment.type,
      barangay: c.barangay,
      // activeNow reads only the active phases.
      phase: c.phase as Exclude<ActiveCase['phase'], 'closed' | 'legacy_closed'>,
      decision: c.triage?.decision ?? null,
      lat: located(c) ? c.assessment.location.lat : null,
      lng: located(c) ? c.assessment.location.lng : null,
      updated_at: c.updated_at,
      sos: c.assessment.type === 'sos',
    })),
  };
}
/** Older-app reports still open now (New or Acknowledged), in scope, with the non-date filters; counted in the query. */
async function legacyOpenNow(tx: RepositoryFactory, person: Person, f: RegisterFilters, barangay: string | undefined) {
  const by = await tx.repo(C.incidents).countBy('status', {
    in: {
      command_managed: [false, undefined],
      status: ['New', 'Acknowledged'],
      ...scopeIn<IncidentRow>(person, 'sakuna'),
      ...(barangay ? { barangay: [barangay] } : {}),
    } as never,
    ...(f.type ? { where: { type_key: f.type } } : {}),
  });
  return (by['New'] ?? 0) + (by['Acknowledged'] ?? 0);
}

async function commandIncidentStats(
  tx: RepositoryFactory,
  person: Person,
  f: RegisterFilters,
  barangay: string | undefined,
  range: Range,
  onActive?: (rows: ActiveCase[] | null) => void,
) {
  const got = await loadCommand(tx, person, { ...f, from: range.from, to: range.to }, barangay, ANALYTICS_LIMIT);
  if (!got) return null;
  const { cases, received } = got;
  // Adopted legacy cases went through another workflow first, so their timings would mix two processes: excluded.
  // Imported past reports (Sakuna step 8) have no steps here at all: excluded too.
  const timed = cases.filter((c) => !c.legacy_origin && channelOf(c).channel !== 'imported');
  const since = (c: CommandCaseRow, t: string | null) => (t ? [minutesBetween(received.get(c.id)!, t)] : []);
  const ids = timed.map((c) => c.id);
  const arrivals = ids.length
    ? await tx.repo(C.commandHistory).project({ in: { incident_id: ids, action: ['response:arrived'] } }, ['incident_id', 'occurred_at'])
    : [];
  const firstArrival = new Map<string, string>();
  for (const a of arrivals)
    if (!firstArrival.has(a.incident_id) || a.occurred_at < firstArrival.get(a.incident_id)!)
      firstArrival.set(a.incident_id, a.occurred_at);
  const barangays = new Map<string, { barangay_id: string; barangay: string; count: number }>();
  for (const c of cases) {
    const b = barangays.get(c.barangay_id) ?? { barangay_id: c.barangay_id, barangay: c.barangay, count: 0 };
    b.count++;
    barangays.set(c.barangay_id, b);
  }
  // QA3-B02: "active" is now, not "received in the range": every case in scope active at generation time, with the
  // page's other filters. Events have no stored active state, so an event is active while it has an active case.
  const now = await activeNow(tx, person, f, barangay);
  onActive?.(now);
  const eventIds = now ? [...new Set(now.flatMap((c) => (c.event_id ? [c.event_id] : [])))] : [];
  const events = eventIds.length ? await tx.repo(C.damageEvents).find({ in: { id: eventIds } }) : [];
  const activeEvents = now
    ? events
        .map((e) => ({
          event_id: e.id,
          name: e.name,
          started_on: e.started_on,
          active_cases: now.filter((c) => c.event_id === e.id).length,
        }))
        .sort((a, b) => b.started_on.localeCompare(a.started_on) || a.name.localeCompare(b.name))
    : [];
  return {
    active_now: now ? now.length : null,
    active_now_reason: now ? null : ('ANALYTICS_LOCAL_LIMIT' as const),
    active_events: activeEvents,
    total: cases.length,
    by_phase: tally(
      cases.filter((c) => !reviewedNoTeam(c)),
      (c) => c.phase,
      ['received', 'validated', 'dispatched', 'responding', 'closure_review', 'closed', 'legacy_closed'],
    ),
    received_decided: receivedDecided(cases),
    by_type: tally(cases, (c) => c.assessment.type),
    by_barangay: [...barangays.values()].sort((a, b) => b.count - a.count || a.barangay.localeCompare(b.barangay)),
    by_source: tally(cases, (c) => channelOf(c).channel, ['resident_app', 'staff_intake', 'legacy_adopted', 'imported']),
    by_staff_channel: tally(
      cases.filter((c) => channelOf(c).channel === 'staff_intake'),
      (c) => c.intake_source,
    ),
    by_reported_urgency: tally(cases, (c) => c.assessment.reported_urgency, ['critical', 'high', 'moderate', 'low', 'unknown']),
    by_reviewed_severity: tally(cases, (c) => c.triage?.severity ?? 'not_triaged', [
      'critical',
      'high',
      'moderate',
      'low',
      'unknown',
      'not_triaged',
    ]),
    resolution: {
      active: cases.filter((c) => ACTIVE.includes(c.phase)).length,
      closed_resolved: cases.filter((c) => c.phase === 'closed' && c.closure?.outcome === 'resolved').length,
      closed_referred: cases.filter((c) => c.phase === 'closed' && c.closure?.outcome === 'referred').length,
      closed_unable_to_complete: cases.filter((c) => c.phase === 'closed' && c.closure?.outcome === 'unable_to_complete').length,
      legacy_closed: cases.filter((c) => c.phase === 'legacy_closed').length,
    },
    trend: trend(range, cases, (c) => received.get(c.id)!),
    timings: {
      to_first_validation: timing(
        timed.flatMap((c) => since(c, firstPhase(c, 'validated'))),
        'server_recorded_at',
      ),
      to_first_dispatch: timing(
        timed.flatMap((c) => since(c, firstPhase(c, 'dispatched'))),
        'server_recorded_at',
      ),
      // GF-24: report to the first server-recorded Responding, the same rules as to_first_dispatch.
      to_first_responding: timing(
        timed.flatMap((c) => since(c, firstPhase(c, 'responding'))),
        'server_recorded_at',
      ),
      to_closure_approved: timing(
        timed.flatMap((c) => since(c, firstPhase(c, 'closed'))),
        'server_recorded_at',
      ),
      to_reported_arrival: timing(
        timed.flatMap((c) => since(c, firstArrival.get(c.id) ?? null)),
        'staff_reported_occurred_at',
      ),
      excluded_adopted_legacy: cases.filter((c) => c.legacy_origin).length,
    },
    step_timings: stepTimings(timed.map((c) => ({ received_at: received.get(c.id)!, public_updates: c.public_updates }))),
    step_timings_min_n: STEP_MIN_N,
  };
}

async function legacyIncidentStats(tx: RepositoryFactory, person: Person, f: RegisterFilters, barangay: string | undefined, range: Range) {
  const rows = await loadLegacy(tx, person, { ...f, from: range.from, to: range.to }, barangay, ANALYTICS_LIMIT);
  if (!rows) return null;
  const first = (r: IncidentRow, s: string) => r.history.find((h) => h.status === s)?.at ?? null;
  const since = (r: IncidentRow, t: string | null) => (t ? [minutesBetween(r.created_at, t)] : []);
  const barangays = new Map<string, number>();
  for (const r of rows) barangays.set(r.barangay, (barangays.get(r.barangay) ?? 0) + 1);
  return {
    open_now: await legacyOpenNow(tx, person, f, barangay),
    total: rows.length,
    by_status: tally(rows, (r) => r.status, ['New', 'Acknowledged', 'Closed']),
    by_type: tally(rows, (r) => r.type_key),
    by_barangay: [...barangays]
      .map(([barangay, count]) => ({ barangay, count }))
      .sort((a, b) => b.count - a.count || a.barangay.localeCompare(b.barangay)),
    trend: trend(range, rows, (r) => r.created_at),
    timings: {
      to_acknowledge: timing(
        rows.flatMap((r) => since(r, first(r, 'Acknowledged'))),
        'server_recorded_at',
      ),
      to_close: timing(
        rows.flatMap((r) => since(r, first(r, 'Closed'))),
        'server_recorded_at',
      ),
    },
  };
}

/** compare=previous figures of a block (API-DASHBOARDS §1.1): the range-based numbers only, never trends or lists. */
const pickFigures =
  (skip: string[], arrays: Record<string, string> = {}) =>
  (d: unknown) =>
    d && typeof d === 'object' && 'excluded_by_filter' in d ? {} : figures(d, { skip, arrays });
const COMMAND_FIGURES = pickFigures(['by_barangay', 'trend', 'step_timings_min_n', 'active_now', 'active_events'], {
  step_timings: 'step',
});
const LEGACY_FIGURES = pickFigures(['by_barangay', 'trend', 'open_now']);
/**
 * Tallies list only the keys that occur (by_type, by_status, …). In the previous period's figures, a tally key the
 * current period has is added as 0 when the previous one has none of it: zero is a real count there, so the change
 * from 0 can be shown. Only tally keys (by_…) are filled; a missing median stays missing.
 */
function withZeros(
  prev: SourceBlock<Record<string, number | null>>,
  current: SourceBlock<unknown>,
  pick: (d: unknown) => Record<string, number | null>,
): SourceBlock<Record<string, number | null>> {
  if (prev.data === null || current.data === null) return prev;
  const out = { ...prev.data };
  for (const k of Object.keys(pick(current.data))) if (/^by_[a-z_]+\./.test(k) && !(k in out)) out[k] = 0;
  return { ...prev, data: out };
}

export async function incidentAnalytics(req: FastifyRequest, q: RegisterFilters & { compare?: 'previous' | undefined }) {
  const { person } = await requireStaff(req);
  const command = canCommand(person),
    legacy = canLegacy(person);
  if (!command && !legacy) throw new AppError(403, 'NO_ACCESS', 'No access to Incident reports or Command & response');
  checkType(q.type);
  const range = rangeOf(req, q, 'server_received_at');
  const { store, clock } = req.server.deps;
  const at = clock.now().toISOString();
  const barangay = await filterBarangay(store, person, q.barangay_id);
  const block = async <T>(allowed: boolean, read: () => Promise<T | null>): Promise<SourceBlock<T | { excluded_by_filter: true }>> =>
    !allowed
      ? denied(at)
      : guarded(at, async () => {
          const data = await read();
          return available(at, data ?? { excluded_by_filter: true as const });
        });
  // Owner, 30 Nov 2026: the active incidents for the map, read with the command figures (null when they are not).
  const side: { active: ReturnType<typeof activeMap> | null } = { active: null };
  const blocks = async (r: Range, current = false) => ({
    command: await block(command, () =>
      commandIncidentStats(store, person, q, barangay, r, current ? (rows) => (side.active = rows && activeMap(rows)) : undefined),
    ),
    legacy: await block(legacy, () => legacyIncidentStats(store, person, q, barangay, r)),
  });
  const now = await blocks(range, true);
  const active = now.command.data === null ? null : side.active;
  let compare: Compared | null = null;
  if (q.compare === 'previous') {
    const prev = previousRange(range);
    const p = await blocks(prev);
    // QA-5 S-k2: a count that is 0 in the previous period is still listed (0), so a change from zero shows.
    compare = compareHead(prev, {
      command: withZeros(comparedBlock(p.command, COMMAND_FIGURES), now.command, COMMAND_FIGURES),
      legacy: withZeros(comparedBlock(p.legacy, LEGACY_FIGURES), now.legacy, LEGACY_FIGURES),
    });
  }
  return {
    contract: 'sakuna-analytics-incidents-v1' as const,
    generated_at: at,
    timezone: 'Asia/Manila' as const,
    range,
    can_export: await canExportOverview(store, person, 'sakuna'),
    filters: { barangay_id: q.barangay_id ?? null, event_id: q.event_id ?? null, type: q.type ?? null, source: q.source ?? null },
    ...testData(req),
    compare,
    ...now,
    active,
    summary: incidentSummary(now, { barangay, other: !!(q.event_id || q.type || q.source) }),
    // GF-20: the daily series for the figure cards, each under its block gate (API-DASHBOARDS §6).
    series: await incidentSeries(req, store, person, q, barangay, range, now.command, now.legacy),
    not_available: [
      {
        metric: 'incident_occurred_at',
        reason: 'Only the time the report was received is stored; when the incident happened is not recorded',
      },
      { metric: 'arrival_server_time', reason: '"Arrived" times are entered by staff, not recorded automatically' },
    ],
  };
}

// ---------------------------------------------------------------- evacuation centres
async function syntheticCentres(tx: RepositoryFactory) {
  return new Set((await tx.repo(C.arrivalSources).find({ limit: 1001 })).map((s) => s.centre_id));
}

export async function centreListing(tx: RepositoryFactory, person: Person, barangay: string | undefined) {
  if (!canOpenSub(person, 'sakuna', subSlug('Evacuation centres'))) throw new AppError(403, 'NO_ACCESS', 'No access to Evacuation centers');
  let rows = scopeList(
    person,
    'sakuna',
    await tx.repo(C.evacuationCentres).find({ in: { managed_profile: [false, undefined] }, limit: 1001 }),
    (r) => r.barangay,
  );
  assertWithin(rows.length, 1000, 'records', {
    message: 'Too many legacy centers',
    legacy: { code: 'ANALYTICS_LOCAL_LIMIT', status: 409 },
  });
  if (barangay) rows = rows.filter((r) => r.barangay === barangay);
  rows.sort((a, b) => a.name.localeCompare(b.name));
  return {
    total: rows.length,
    sample: rows.filter((r) => r.is_sample).length,
    by_reported_status: tally(rows, (r) => r.status, ['Standby', 'Open', 'Full', 'Closed']),
    manual_occupancy: {
      label: 'reported_manual_not_admissions' as const,
      items: rows.map((r) => ({
        centre_id: r.id,
        name: r.name,
        barangay: r.barangay,
        capacity: r.total_capacity,
        reported_occupancy: r.current_occupancy,
        reported_status: r.status,
        is_sample: r.is_sample,
      })),
    },
  };
}

/** Managed centre profiles as reported (Centre profiles View: the sub behind the Evacuation centres page). */
export async function centreProfiles(req: FastifyRequest, tx: RepositoryFactory, barangay: string | undefined) {
  req.staffCtx = undefined;
  const ctx = await profileAccess(req, tx);
  const rows = scopeList(
    ctx.person,
    'sakuna',
    await tx.repo(C.evacuationCentres).find({ where: { managed_profile: true }, limit: 1001 }),
    (r) => r.barangay,
  ).filter((r) => r.profile_state && (!barangay || r.barangay === barangay));
  assertWithin(rows.length, 1000, 'records', {
    message: 'Too many center profiles',
    legacy: { code: 'ANALYTICS_LOCAL_LIMIT', status: 409 },
  });
  const synthetic = await syntheticCentres(tx);
  const real = rows.filter((r) => !synthetic.has(r.id));
  return {
    total: real.length,
    sample_origin: real.filter((r) => r.profile_state!.sample_origin).length,
    by_reported_status: tally(real, (r) => r.profile_state!.profile.reported_status, ['Standby', 'Open', 'Full', 'Closed']),
    reported_capacity: {
      label: 'reported_not_approved' as const,
      people: real.some((r) => r.profile_state!.profile.reported_capacity === null)
        ? null
        : real.reduce((s, r) => s + (r.profile_state!.profile.reported_capacity ?? 0), 0),
      unknown_centres: real.filter((r) => r.profile_state!.profile.reported_capacity === null).length,
    },
    excluded_synthetic: rows.length - real.length,
  };
}

/**
 * Sakuna dashboard additions (owner, 30 Nov 2026): the recorded support needs of the families checked in now, from each
 * family's household vulnerability record (any member). Only what the record holds: the infant, senior and disability
 * flags when "yes", and the medical, mobility and assisted-evacuation support when "required". Pregnancy and nursing
 * are not recorded anywhere, so there is no such need. Keys are stable; labels are the app's own words.
 */
const NEEDS = [
  { key: 'infant', label: 'Infant', has: (m: VulnerabilityRow['members'][number]) => m.infant === 'yes' },
  { key: 'senior', label: 'Senior citizen', has: (m: VulnerabilityRow['members'][number]) => m.senior === 'yes' },
  { key: 'pwd', label: 'Person with disability', has: (m: VulnerabilityRow['members'][number]) => m.pwd === 'yes' },
  {
    key: 'medical',
    label: 'Medical support during evacuation',
    has: (m: VulnerabilityRow['members'][number]) => m.medical.status === 'required',
  },
  {
    key: 'mobility',
    label: 'Help with walking or moving',
    has: (m: VulnerabilityRow['members'][number]) => m.mobility.status === 'required',
  },
  {
    key: 'assisted_evacuation',
    label: 'Help to evacuate',
    has: (m: VulnerabilityRow['members'][number]) => m.assisted.status === 'required',
  },
] as const;
type Sheltered = { open_centres: number; families_sheltered: number; byCentre: Map<string, Set<string>>; familyOf: Map<string, string> };

/** The needs of the families sheltered now (the roster's families), per need and per centre; a family counts once per need. */
async function supportNeeds(tx: RepositoryFactory, s: Sheltered) {
  const ids = [...new Set(s.familyOf.values())];
  const records = new Map((ids.length ? await tx.repo(C.vulnerability).find({ in: { family_id: ids } }) : []).map((r) => [r.family_id, r]));
  const needsOf = (aggregate: string) => {
    const r = records.get(s.familyOf.get(aggregate)!);
    return new Set(r ? NEEDS.filter((n) => r.members.some(n.has)).map((n) => n.key) : []);
  };
  const all = [...new Set([...s.byCentre.values()].flatMap((f) => [...f]))];
  const per = new Map(all.map((a) => [a, needsOf(a)]));
  const count = (families: string[]) =>
    Object.fromEntries(NEEDS.map((n) => [n.key, families.filter((a) => per.get(a)!.has(n.key)).length])) as Record<
      (typeof NEEDS)[number]['key'],
      number
    >;
  const totals = count(all);
  return {
    families_sheltered: all.length,
    families_with_record: all.filter((a) => records.has(s.familyOf.get(a)!)).length,
    needs: NEEDS.map((n) => ({ key: n.key, label: n.label, families: totals[n.key]! })),
    by_centre: [...s.byCentre].map(([centre_id, families]) => ({ centre_id, needs: count([...families]) })),
  };
}

/** People recorded present per centre, within the caller's evacuation office and barangay scope only. */
async function presentRoster(
  req: FastifyRequest,
  tx: RepositoryFactory,
  barangay: string | undefined,
  onSheltered?: (s: Sheltered) => void,
) {
  req.staffCtx = undefined;
  const ctx = await evacuationAccess(req, tx);
  if (ctx.offices && ctx.offices.length === 0) throw new AppError(403, 'EVAC_OFFICE_UNASSIGNED', 'No evacuation office is assigned to you');
  const families = await tx
    .repo(C.evacuationFamilies)
    .project({ ...(ctx.offices ? { in: { office_id: ctx.offices } } : {}), limit: ANALYTICS_LIMIT + 1 }, [
      'id',
      'barangay_id',
      'family_id',
    ]);
  assertWithin(families.length, ANALYTICS_LIMIT, 'records', {
    message: 'Too many evacuee families in scope',
    legacy: { code: 'ANALYTICS_LOCAL_LIMIT', status: 409 },
  });
  const names = new Map((await tx.repo(C.barangays).find({})).map((b) => [b.id, b.name]));
  const visible = families
    .filter((f) => {
      const n = names.get(f.barangay_id);
      return !!n && inScope(ctx.person, 'sakuna', n) && (!barangay || n === barangay);
    })
    .map((f) => f.id);
  const members = visible.length
    ? await tx
        .repo(C.evacuationMembers)
        .project({ in: { aggregate_id: visible }, where: { state: 'present' } }, ['centre_id', 'aggregate_id'])
    : [];
  const synthetic = await syntheticCentres(tx);
  const by = new Map<string, { people: number; families: Set<string> }>();
  for (const m of members) {
    if (!m.centre_id || synthetic.has(m.centre_id)) continue;
    const b = by.get(m.centre_id) ?? { people: 0, families: new Set() };
    b.people++;
    b.families.add(m.aggregate_id);
    by.set(m.centre_id, b);
  }
  const centres = by.size ? await tx.repo(C.evacuationCentres).find({ in: { id: [...by.keys()] } }) : [];
  const label = new Map(centres.map((c) => [c.id, c.profile_state?.profile.name ?? c.name]));
  const byCentre = [...by]
    .map(([centre_id, b]) => ({
      centre_id,
      name: label.get(centre_id) ?? null,
      present_people: b.people,
      present_families: b.families.size,
    }))
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));
  onSheltered?.({
    open_centres: byCentre.length,
    families_sheltered: new Set([...by.values()].flatMap((b) => [...b.families])).size,
    byCentre: new Map(byCentre.map((c) => [c.centre_id, by.get(c.centre_id)!.families])),
    familyOf: new Map(families.map((f) => [f.id, f.family_id])),
  });
  return {
    scope: 'your_evacuation_offices_and_barangays' as const,
    present_people: members.filter((m) => m.centre_id && !synthetic.has(m.centre_id)).length,
    by_centre: byCentre,
  };
}

/**
 * The managed centres whose readiness occupancy the caller reads. LGU-wide authority (a Super Admin, or staff holding
 * "View readiness private" with a whole-LGU Sakuna scope, e.g. the MDRRMO Head) reads every managed centre in the
 * barangay filter without a per-centre assignment (owner, 1 Dec 2026). Anyone narrower reads only the centres assigned
 * to them, and none assigned is a 403, as before. Each centre is still read through the readiness view, so its own
 * scope checks and exclusion reasons apply either way.
 */
async function occupancyCentres(req: FastifyRequest, tx: RepositoryFactory, person: Person, barangay: string | undefined) {
  if (visibleBarangays(person, tabByKey('sakuna')) === null) {
    const rows = await tx.repo(C.evacuationCentres).find({
      where: barangay ? { managed_profile: true, barangay } : { managed_profile: true },
      limit: 501,
    });
    readinessBounded(rows.length);
    const items = rows.flatMap((r) => (r.profile_state ? [{ id: r.id, name: r.profile_state.profile.name }] : []));
    items.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    return { basis: 'lgu_wide' as const, items };
  }
  const list = await readinessCentres(req, tx, { limit: 500 });
  // No assigned readiness centre: nothing can be read, so say so instead of "available, 0".
  if (!list.items.length) throw new AppError(403, 'READINESS_CENTRE_UNASSIGNED', 'No readiness center is assigned to you');
  return { basis: 'assigned' as const, items: list.items };
}

export async function managedCentres(req: FastifyRequest, tx: RepositoryFactory, barangay: string | undefined) {
  req.staffCtx = undefined;
  const ctx = await readinessAccess(req, tx, 'View readiness private');
  const list = await occupancyCentres(req, tx, ctx.person, barangay);
  const synthetic = await syntheticCentres(tx);
  const out = {
    basis: list.basis,
    assigned_centres: 0,
    evaluated_centres: 0,
    reported_open_centres: 0,
    current_approved_centres: 0,
    unknown_centres: 0,
    present_people: null as number | null,
    present_families: null as number | null,
    reserved_people: null as number | null,
    approved_capacity_people: null as number | null,
    capacity_residual_people: null as number | null,
    by_centre: [] as Array<{
      centre_id: string;
      name: string;
      barangay: string;
      reported_status: string | null;
      present: number;
      present_families: number;
      reserved: number;
      capacity: number;
      residual: number;
      rooms: Array<{ room_id: string; label: string | null; present: number; reserved: number; limit: number | null }>;
    }>,
    /** Left out of the totals: nothing there is an approved place. People may well be inside, so their number is said. */
    excluded: [] as Array<{
      centre_id: string;
      label: string;
      reasons: string[];
      present: number | null;
      present_families: number | null;
    }>,
  };
  const add = (
    k: 'present_people' | 'present_families' | 'reserved_people' | 'approved_capacity_people' | 'capacity_residual_people',
    n: number,
  ) => {
    out[k] = (out[k] ?? 0) + n;
  };
  for (const c of list.items) {
    const row = await tx.repo(C.evacuationCentres).require(c.id);
    if (barangay && row.barangay !== barangay) continue;
    out.assigned_centres++;
    if (synthetic.has(c.id)) {
      out.unknown_centres++;
      out.excluded.push({ centre_id: c.id, label: c.name, reasons: ['SYNTHETIC_SOURCE'], present: null, present_families: null });
      continue;
    }
    try {
      const v = await readinessView(req, tx, c.id);
      out.evaluated_centres++;
      const reported = row.profile_state?.profile.reported_status ?? null;
      if (reported === 'Open') out.reported_open_centres++;
      // The approval in force: a newer version that waits doesn't count yet.
      const limit = v.in_force?.centre_limit,
        counts = v.counter?.counts;
      // Who is recorded there now, or the last saved count when the records can't be read as they stand.
      const recorded = v.basis?.counts ?? counts;
      const inside = { present: recorded?.present ?? null, present_families: recorded?.present_families ?? null };
      if (!v.applicability.available || limit === null || limit === undefined || !counts) {
        out.unknown_centres++;
        out.excluded.push({
          centre_id: c.id,
          label: c.name,
          reasons: v.applicability.reasons.length ? v.applicability.reasons : ['READINESS_SOURCE_UNAVAILABLE'],
          ...inside,
        });
        continue;
      }
      const residual = limit - counts.present - counts.reserved;
      if (residual < 0) {
        out.unknown_centres++;
        out.excluded.push({ centre_id: c.id, label: c.name, reasons: ['CAPACITY_COUNTER_INCONSISTENT'], ...inside });
        continue;
      }
      out.current_approved_centres++;
      add('present_people', counts.present);
      add('present_families', counts.present_families);
      add('reserved_people', counts.reserved);
      add('approved_capacity_people', limit);
      add('capacity_residual_people', residual);
      const labels = new Map([...(v.in_force?.rooms ?? []), ...(v.basis?.rooms ?? [])].map((r) => [r.room_id, r.name]));
      const limits = new Map((v.in_force?.rooms ?? []).map((r) => [r.room_id, r.usable ? r.limit : null]));
      out.by_centre.push({
        centre_id: c.id,
        name: c.name,
        barangay: row.barangay,
        reported_status: reported,
        present: counts.present,
        present_families: counts.present_families,
        reserved: counts.reserved,
        capacity: limit,
        residual,
        rooms: counts.rooms.map((r) => ({
          room_id: r.room_id,
          label: labels.get(r.room_id) ?? null,
          present: r.present,
          reserved: r.reserved,
          limit: limits.get(r.room_id) ?? null,
        })),
      });
    } catch (e) {
      if (e instanceof AppError && [403, 409, 503].includes(e.statusCode)) {
        out.unknown_centres++;
        out.excluded.push({ centre_id: c.id, label: c.name, reasons: [e.code], present: null, present_families: null });
        continue;
      }
      throw e;
    }
  }
  return out;
}

async function evacueeFlows(req: FastifyRequest, tx: RepositoryFactory, barangay: string | undefined, range: Range) {
  req.staffCtx = undefined;
  const ctx = await evacuationAccess(req, tx);
  if (ctx.offices && ctx.offices.length === 0) throw new AppError(403, 'EVAC_OFFICE_UNASSIGNED', 'No evacuation office is assigned to you');
  const rows = await tx.repo(C.evacuationHistory).find({
    in: { action: ['arrive', 'checkout', 'depart', 'receive'] },
    range: { field: 'created_at', ...manilaDays(range.from, range.to) },
    limit: ANALYTICS_LIMIT + 1,
  });
  assertWithin(rows.length, ANALYTICS_LIMIT, 'records', {
    message: 'Too many evacuation events in range; narrow it',
    legacy: { code: 'ANALYTICS_LOCAL_LIMIT', status: 409 },
  });
  const barangays = new Map((await tx.repo(C.barangays).find({})).map((b) => [b.id, b.name]));
  const synthetic = await syntheticCentres(tx);
  const visible = rows.filter((h) => {
    const name = barangays.get(h.snapshot.barangay_id);
    if (!name || !inScope(ctx.person, 'sakuna', name) || (barangay && name !== barangay)) return false;
    if (ctx.offices && !ctx.offices.includes(h.snapshot.office_id)) return false;
    // Synthetic-arrival baselines are test fixtures, never operational flows.
    const centres = h.snapshot.state.stays
      .filter((s) => h.detail?.member_ids.includes(s.member_id))
      .flatMap((s) => (s.placement ? [s.placement.centre_id] : []));
    return !centres.some((c) => synthetic.has(c));
  });
  const people = (action: string) => (h: (typeof rows)[number]) => (h.action === action ? (h.detail?.member_ids.length ?? 0) : 0);
  const series = trend(range, visible, (h) => h.created_at, {
    arrived_people: people('arrive'),
    checked_out_people: people('checkout'),
    transfer_departed_people: people('depart'),
    transfer_received_people: people('receive'),
  });
  const sum = (k: 'arrived_people' | 'checked_out_people' | 'transfer_departed_people' | 'transfer_received_people') =>
    series.points.reduce((s, p) => s + p[k], 0);
  return {
    ...series,
    basis: 'server_recorded_history' as const,
    totals: {
      arrived_people: sum('arrived_people'),
      checked_out_people: sum('checked_out_people'),
      transfer_departed_people: sum('transfer_departed_people'),
      transfer_received_people: sum('transfer_received_people'),
    },
  };
}

export async function centreAnalytics(
  req: FastifyRequest,
  q: { barangay_id?: string | undefined; from?: string | undefined; to?: string | undefined; compare?: 'previous' | undefined },
) {
  const { person } = await requireStaff(req);
  // 403 only for someone who can open none of the sources; an empty assignment is a denied block with its reason.
  if (
    !['Evacuation centres', 'Centre profiles', 'Centre readiness', 'Evacuee monitoring'].some((sub) =>
      canOpenSub(person, 'sakuna', subSlug(sub)),
    )
  )
    throw new AppError(403, 'NO_ACCESS', 'No access to evacuation center figures');
  const range = rangeOf(req, q, 'server_recorded_history');
  const { store, clock } = req.server.deps;
  const at = clock.now().toISOString();
  const barangay = await filterBarangay(store, person, q.barangay_id);
  const listing = await guarded(at, async () => available(at, await centreListing(store, person, barangay)));
  const profiles = await guarded(at, async () => available(at, await centreProfiles(req, store, barangay)));
  const side: { sheltered: Sheltered | null } = { sheltered: null };
  const roster = await guarded(at, async () => available(at, await presentRoster(req, store, barangay, (s) => (side.sheltered = s))));
  // Owner, 30 Nov 2026: open centres and families sheltered come with the roster (Evacuee monitoring, office and
  // barangay scope); their recorded needs only with "View evacuee needs", the action that opens a family's needs.
  const sheltered = roster.data === null ? null : side.sheltered;
  const needs =
    sheltered && can(person, 'sakuna', 'Evacuee monitoring', 'View evacuee needs') ? await supportNeeds(store, sheltered) : null;
  const managed = await guarded(at, async () => {
    const d = await managedCentres(req, store, barangay);
    return available(at, d, d.unknown_centres ? ['SOME_CENTRES_UNKNOWN'] : []);
  });
  const flows = await guarded(at, async () => available(at, await evacueeFlows(req, store, barangay, range)));
  let compare: Compared | null = null;
  if (q.compare === 'previous') {
    // Only the flows are range-based; the other centre blocks are point-in-time and are not compared.
    const prev = previousRange(range);
    const p = await guarded(at, async () => available(at, await evacueeFlows(req, store, barangay, prev)));
    compare = compareHead(prev, { flows: comparedBlock(p, (d) => figures({ totals: d.totals })) });
  }
  req.staffCtx = undefined;
  return {
    contract: 'sakuna-analytics-centres-v1' as const,
    generated_at: at,
    timezone: 'Asia/Manila' as const,
    range,
    filters: { barangay_id: q.barangay_id ?? null },
    can_export: await canExportOverview(store, person, 'sakuna'),
    ...testData(req),
    compare,
    listing,
    profiles,
    roster,
    managed,
    flows,
    open_centres: sheltered ? sheltered.open_centres : null,
    families_sheltered: sheltered ? sheltered.families_sheltered : null,
    support_needs: needs,
    support_needs_reason: !sheltered ? ('ROSTER_NOT_AVAILABLE' as const) : needs ? null : ('NEEDS_NOT_GRANTED' as const),
    summary: centreSummary({ roster, listing }, { barangay }),
    // GF-20: the daily series for the figure cards (API-DASHBOARDS §6).
    series: await centreSeries(req, store, barangay, range, roster, managed),
    not_available: [
      {
        metric: 'historical_capacity_series',
        reason:
          "Approved capacity and reservations are not kept day by day; people present per day is worked out from today's count and the recorded arrivals and departures",
      },
      {
        metric: 'legacy_occupancy_as_admissions',
        reason: 'Occupancy in the older center list and the sample centers is typed in by hand, not counted from admissions',
      },
    ],
  };
}

// ---------------------------------------------------------------- advisories
export async function managedAdvisoryStats(
  req: FastifyRequest,
  tx: RepositoryFactory,
  q: { office_id?: string | undefined; level?: AlertRow['content']['level'] | undefined },
  range: Range,
  onInEffect?: (rows: AlertRow[]) => void,
) {
  req.staffCtx = undefined;
  const ctx = await alertAccess(req, tx);
  if (ctx.offices && ctx.offices.length === 0)
    throw new AppError(
      403,
      'ALERT_OFFICE_UNASSIGNED',
      'You have no office in Advisories & alerts yet. Ask the Super Admin to give you one.',
    );
  req.staffCtx = undefined;
  const ids = await visibleIds(req, tx, { ...(q.office_id ? { office_id: q.office_id } : {}), ...(q.level ? { level: q.level } : {}) });
  const rows = ids.length ? await tx.repo(C.alertAdvisories).find({ in: { id: ids } }) : [];
  const now = req.server.deps.clock.now().toISOString();
  const inRange = (t: string | null) => !!t && manilaDate(new Date(t)) >= range.from && manilaDate(new Date(t)) <= range.to;
  const created = rows.filter((a) => inRange(a.created_at));
  let expired = 0;
  const inEffect: typeof rows = [];
  for (const a of rows.filter((x) => x.state === 'Published')) {
    if (a.content.expires_at <= now) {
      expired++;
      continue;
    }
    if ((await standing(tx, a, now)).approved) inEffect.push(a);
  }
  const published = rows.filter((a) => inRange(a.published_at));
  onInEffect?.(inEffect);
  return {
    created_in_range: created.length,
    by_state: tally(created, (a) => a.state, ['Draft', 'In_review', 'Approved', 'Published', 'Withdrawn', 'Superseded']),
    by_level: tally(created, (a) => a.content.level, ['info', 'warning', 'danger']),
    by_audience: tally(created, (a) => a.content.audience, ['communities', 'municipality_public']),
    in_effect_now: inEffect.length,
    in_effect_by_level: tally(inEffect, (a) => a.content.level, ['info', 'warning', 'danger']),
    expired_published: expired,
    published_in_range: published.length,
    published_trend: trend(range, published, (a) => a.published_at),
  };
}

async function legacyAdvisoryStats(
  req: FastifyRequest,
  tx: RepositoryFactory,
  person: Person,
  q: { level?: AdvisoryRow['level'] | undefined },
  range: Range,
) {
  if (!canOpenSub(person, 'sakuna', subSlug('Advisories & alerts')))
    throw new AppError(403, 'NO_ACCESS', 'No access to Advisories & alerts');
  const all = await tx
    .repo(C.advisories)
    .find({ in: { alert_managed: [false, undefined] }, ...(q.level ? { where: { level: q.level } } : {}), limit: ANALYTICS_LIMIT + 1 });
  assertWithin(all.length, ANALYTICS_LIMIT, 'records', {
    message: 'Too many legacy advisories',
    legacy: { code: 'ANALYTICS_LOCAL_LIMIT', status: 409 },
  });
  const rows = all.filter((a) => a.audience_barangays.length === 0 || a.audience_barangays.some((b) => inScope(person, 'sakuna', b)));
  const now = req.server.deps.clock.now().toISOString();
  const inRange = (t: string | null) => !!t && manilaDate(new Date(t)) >= range.from && manilaDate(new Date(t)) <= range.to;
  const created = rows.filter((a) => inRange(a.created_at));
  const current = rows.filter((a) => a.status === 'Published' && (!a.expires_at || a.expires_at > now));
  const published = rows.filter((a) => inRange(a.published_at));
  return {
    created_in_range: created.length,
    by_status: tally(created, (a) => a.status, ['Draft', 'Published', 'Archived']),
    by_level: tally(created, (a) => a.level, ['info', 'warning', 'danger']),
    in_effect_now: current.length,
    in_effect_by_level: tally(current, (a) => a.level, ['info', 'warning', 'danger']),
    notices_addressed: published.reduce((s, a) => s + a.notified, 0),
    published_in_range: published.length,
    published_trend: trend(range, published, (a) => a.published_at),
  };
}

// ---------------------------------------------------------------- GF-20: series for the Sakuna figure cards

type Gate = { status: SourceBlock<unknown>['status']; reasons: string[]; data: Spark | null };
const shut = (b: { status: SourceBlock<unknown>['status']; reasons: string[] }): Gate => ({
  status: b.status,
  reasons: b.reasons,
  data: null,
});
const tooManyGate = (): Gate => ({ status: 'unavailable', reasons: ['ANALYTICS_LOCAL_LIMIT'], data: null });
const isLimit = (e: unknown) => e instanceof AppError && (e.code === 'ANALYTICS_LOCAL_LIMIT' || e.code === 'REGISTER_LOCAL_LIMIT');

/**
 * S-k1 active (end of day, from each case's phase timeline), S-k2 SOS per day (command, and older-app reports apart),
 * S-k6 median report-to-dispatch per day of dispatch (n < 5: null). The page's other filters apply, as on the figures.
 */
async function incidentSeries(
  req: FastifyRequest,
  tx: RepositoryFactory,
  person: Person,
  f: RegisterFilters,
  barangay: string | undefined,
  range: Range,
  command: SourceBlock<unknown>,
  legacy: SourceBlock<unknown>,
) {
  const today = manilaDate(req.server.deps.clock.now());
  const w = { today, firstDay: null };
  const cards: Record<string, Gate> = {};
  const commandOn = command.data !== null && !('excluded_by_filter' in (command.data as object));
  if (!commandOn)
    for (const k of ['active', 'sos', 'median_to_dispatch'])
      cards[k] = command.data === null ? shut(command) : { status: 'unavailable', reasons: ['EXCLUDED_BY_FILTER'], data: null };
  else {
    try {
      // Every case received up to today (bounded): a case received long ago can still be active on a day of the range.
      const got = await loadCommand(tx, person, { ...f, from: undefined, to: today }, barangay, ANALYTICS_LIMIT);
      const cases = got?.cases ?? [];
      const received = got?.received ?? new Map<string, string>();
      const g = { status: command.status, reasons: command.reasons };
      const phaseAt = (c: CommandCaseRow, end: number) => {
        let p: string | null = Date.parse(received.get(c.id)!) < end ? 'received' : null;
        for (const u of c.public_updates) if (Date.parse(u.recorded_at) < end) p = u.phase;
        return p;
      };
      cards['active'] = {
        ...g,
        data: endOfDay(
          'S-k1',
          'cases',
          'phase_timeline_server_recorded',
          range,
          w,
          (end) =>
            cases.filter((c) => {
              const p = phaseAt(c, end);
              return p !== null && ACTIVE.includes(p);
            }).length,
        ),
      };
      cards['sos'] = {
        ...g,
        data: perDay(
          'S-k2',
          'cases',
          'server_received_at',
          range,
          w,
          cases.filter((c) => c.assessment.type === 'sos').map((c) => ({ at: received.get(c.id)! })),
        ),
      };
      const timed = cases
        .filter((c) => !c.legacy_origin && channelOf(c).channel !== 'imported')
        .flatMap((c) => {
          const d = firstPhase(c, 'dispatched');
          return d ? [{ at: d, value: Math.round(minutesBetween(received.get(c.id)!, d)) }] : [];
        });
      cards['median_to_dispatch'] = {
        ...g,
        data: medianPerDay('S-k6', 'minutes', 'server_received_to_first_dispatched', range, w, timed, (v) => v),
      };
    } catch (e) {
      if (!isLimit(e)) throw e;
      for (const k of ['active', 'sos', 'median_to_dispatch']) cards[k] = tooManyGate();
    }
  }
  const legacyOn = legacy.data !== null && !('excluded_by_filter' in (legacy.data as object));
  if (!legacyOn)
    for (const k of ['legacy_open', 'legacy_sos'])
      cards[k] = legacy.data === null ? shut(legacy) : { status: 'unavailable', reasons: ['EXCLUDED_BY_FILTER'], data: null };
  else {
    try {
      // Every older-app report up to today: one filed long ago can still be open on a day of the range.
      const rows = (await loadLegacy(tx, person, { ...f, from: undefined, to: today }, barangay, ANALYTICS_LIMIT)) ?? [];
      const g = { status: legacy.status, reasons: legacy.reasons };
      // S-k1 (QA-5): open (New or Acknowledged) at the end of each day, from each report's own status history.
      const statusAtEnd = (r: IncidentRow, end: number) => {
        let st: string | null = Date.parse(r.created_at) < end ? 'New' : null;
        for (const h of r.history ?? []) if (Date.parse(h.at) < end) st = h.status;
        return st;
      };
      cards['legacy_open'] = {
        ...g,
        data: endOfDay(
          'S-k1',
          'reports',
          'status_history',
          range,
          w,
          (end) =>
            rows.filter((r) => {
              const st = statusAtEnd(r, end);
              return st === 'New' || st === 'Acknowledged';
            }).length,
        ),
      };
      cards['legacy_sos'] = {
        ...g,
        data: perDay(
          'S-k2',
          'reports',
          'created_at',
          range,
          w,
          rows.filter((r) => r.type_key === 'sos').map((r) => ({ at: r.created_at })),
        ),
      };
    } catch (e) {
      if (!isLimit(e)) throw e;
      for (const k of ['legacy_open', 'legacy_sos']) cards[k] = tooManyGate();
    }
  }
  return { bucket: 'day' as const, today, min_n: SERIES_MIN_N, cards };
}

/**
 * S-k3 people present at the end of each day: the roster count now, less the recorded movements after that day (arrivals
 * and transfers received in, check-outs and transfers out), under the flows' scope. Days before the first recorded
 * movement are null. S-k4 capacity left: approved capacity and reservations have no day-by-day history, so it is
 * unavailable (CAPACITY_HISTORY_NOT_STORED), never estimated.
 */
async function centreSeries(
  req: FastifyRequest,
  tx: RepositoryFactory,
  barangay: string | undefined,
  range: Range,
  roster: SourceBlock<{ present_people: number }>,
  managed: SourceBlock<unknown>,
) {
  const today = manilaDate(req.server.deps.clock.now());
  const cards: Record<string, Gate> = {};
  cards['capacity_left'] =
    managed.data === null ? shut(managed) : { status: 'unavailable', reasons: ['CAPACITY_HISTORY_NOT_STORED'], data: null };
  if (roster.data === null) cards['present'] = shut(roster);
  else {
    try {
      req.staffCtx = undefined;
      const ctx = await evacuationAccess(req, tx);
      const earliest = [range.from, shiftDay(today, -30)].sort()[0]!;
      const rows = await tx.repo(C.evacuationHistory).find({
        in: { action: ['arrive', 'checkout', 'depart', 'receive'] },
        range: { field: 'created_at', ...manilaDays(earliest, null) },
        limit: ANALYTICS_LIMIT + 1,
      });
      assertWithin(rows.length, ANALYTICS_LIMIT, 'records', {
        message: 'Too many evacuation events',
        legacy: { code: 'ANALYTICS_LOCAL_LIMIT', status: 409 },
      });
      const first = await tx
        .repo(C.evacuationHistory)
        .find({ in: { action: ['arrive', 'checkout', 'depart', 'receive'] }, limit: ANALYTICS_LIMIT + 1 });
      const names = new Map((await tx.repo(C.barangays).find({})).map((b) => [b.id, b.name]));
      const synthetic = await syntheticCentres(tx);
      const visible = (h: (typeof rows)[number]) => {
        const name = names.get(h.snapshot.barangay_id);
        if (!name || !inScope(ctx.person, 'sakuna', name) || (barangay && name !== barangay)) return false;
        if (ctx.offices && !ctx.offices.includes(h.snapshot.office_id)) return false;
        const centres = h.snapshot.state.stays
          .filter((s) => h.detail?.member_ids.includes(s.member_id))
          .flatMap((s) => (s.placement ? [s.placement.centre_id] : []));
        return !centres.some((c) => synthetic.has(c));
      };
      const sign: Record<string, number> = { arrive: 1, receive: 1, checkout: -1, depart: -1 };
      const moves = rows
        .filter(visible)
        .map((h) => ({ at: Date.parse(h.created_at), delta: (sign[h.action] ?? 0) * (h.detail?.member_ids.length ?? 0) }));
      // Past the bound there is plenty of history (every day known); with no movement at all only today is known.
      const firstDay = first.length > ANALYTICS_LIMIT ? null : (firstDayOf(first.filter(visible).map((h) => h.created_at)) ?? today);
      const now = roster.data.present_people;
      const spark = endOfDay(
        'S-k3',
        'people',
        'present_now_less_recorded_movements_after_each_day',
        range,
        { today, firstDay },
        (end) => now - moves.filter((m) => m.at >= end).reduce((t, m) => t + m.delta, 0),
      );
      cards['present'] = { status: roster.status, reasons: roster.reasons, data: spark };
    } catch (e) {
      if (isLimit(e)) cards['present'] = tooManyGate();
      else if (e instanceof AppError && e.statusCode === 403) cards['present'] = { status: 'denied', reasons: [e.code], data: null };
      else throw e;
    } finally {
      req.staffCtx = undefined;
    }
  }
  return { bucket: 'day' as const, today, min_n: SERIES_MIN_N, cards };
}

/**
 * S-k5 advisories in effect at the end of each day. S04: from each advisory's saved history (the state and expiry of
 * its last snapshot before the end of the day; whether its audience still applied is not replayed). Older advisories:
 * published, not yet expired, and not archived by then (archived at its last update, the only time stored).
 */
async function advisorySeries(
  req: FastifyRequest,
  tx: RepositoryFactory,
  person: Person,
  q: { office_id?: string | undefined; level?: AlertRow['content']['level'] | undefined },
  range: Range,
  managed: SourceBlock<unknown>,
  legacy: SourceBlock<unknown>,
) {
  const today = manilaDate(req.server.deps.clock.now());
  const w = { today, firstDay: null };
  const cards: Record<string, Gate> = {};
  if (managed.data === null) cards['in_effect'] = shut(managed);
  else {
    req.staffCtx = undefined;
    await alertAccess(req, tx);
    req.staffCtx = undefined;
    const ids = await visibleIds(req, tx, { ...(q.office_id ? { office_id: q.office_id } : {}), ...(q.level ? { level: q.level } : {}) });
    req.staffCtx = undefined;
    const history = ids.length ? await tx.repo(C.alertHistory).find({ in: { advisory_id: ids }, limit: ANALYTICS_LIMIT + 1 }) : [];
    if (history.length > ANALYTICS_LIMIT) cards['in_effect'] = tooManyGate();
    else {
      const by = new Map<string, Array<{ at: number; state: string; expires: number }>>();
      for (const h of history) {
        const a = by.get(h.advisory_id) ?? [];
        a.push({ at: Date.parse(h.recorded_at), state: h.snapshot.state, expires: Date.parse(h.snapshot.content.expires_at) });
        by.set(h.advisory_id, a);
      }
      for (const a of by.values()) a.sort((x, y) => x.at - y.at);
      cards['in_effect'] = {
        status: managed.status,
        reasons: managed.reasons,
        data: endOfDay(
          'S-k5',
          'advisories',
          'alert_history_state_and_expiry',
          range,
          w,
          (end) =>
            [...by.values()].filter((a) => {
              const last = a.filter((x) => x.at < end).pop();
              return !!last && last.state === 'Published' && last.expires > end;
            }).length,
        ),
      };
    }
  }
  if (legacy.data === null) cards['legacy_in_effect'] = shut(legacy);
  else {
    const all = await tx
      .repo(C.advisories)
      .find({ in: { alert_managed: [false, undefined] }, ...(q.level ? { where: { level: q.level } } : {}), limit: ANALYTICS_LIMIT + 1 });
    if (all.length > ANALYTICS_LIMIT) cards['legacy_in_effect'] = tooManyGate();
    else {
      const rows = all.filter((a) => a.audience_barangays.length === 0 || a.audience_barangays.some((b) => inScope(person, 'sakuna', b)));
      const live = (a: AdvisoryRow, end: number) =>
        !!a.published_at &&
        Date.parse(a.published_at) < end &&
        (!a.expires_at || Date.parse(a.expires_at) > end) &&
        (a.status === 'Published' || (a.status === 'Archived' && Date.parse(a.updated_at) >= end));
      cards['legacy_in_effect'] = {
        status: legacy.status,
        reasons: legacy.reasons,
        data: endOfDay(
          'S-k5',
          'advisories',
          'published_at_expires_at_archived_at_last_update',
          range,
          w,
          (end) => rows.filter((a) => live(a, end)).length,
        ),
      };
    }
  }
  return { bucket: 'day' as const, today, min_n: SERIES_MIN_N, cards };
}

const POINT_IN_TIME_ADVISORY = ['in_effect_now', 'in_effect_by_level', 'expired_published', 'published_trend'];

/** Sakuna dashboard additions (owner, 30 Nov 2026): at most this many advisories in effect are listed. */
const IN_EFFECT_ITEMS_MAX = 20;
/**
 * The S04 advisories in effect now that `in_effect_now` counts (the caller's advisory offices and barangays), newest
 * publication first. The area is the target communities by name, or the whole municipality. Advisories carry no
 * disaster link, so `event_id` is always null.
 */
async function inEffectItems(tx: RepositoryFactory, rows: AlertRow[]) {
  const sorted = [...rows]
    .sort((a, b) => (b.published_at ?? '').localeCompare(a.published_at ?? '') || b.id.localeCompare(a.id))
    .slice(0, IN_EFFECT_ITEMS_MAX);
  const ids = [...new Set(sorted.flatMap((a) => (a.content.audience === 'communities' ? a.content.community_ids : [])))];
  const names = new Map((ids.length ? await tx.repo(C.alertCommunities).find({ in: { id: ids } }) : []).map((c) => [c.id, c.name]));
  return sorted.map((a) => ({
    id: a.id,
    title: a.content.title,
    level: a.content.level,
    area_label:
      a.content.audience === 'municipality_public'
        ? 'Whole municipality'
        : a.content.community_ids
            .map((id) => names.get(id) ?? 'Unnamed community')
            .sort((x, y) => x.localeCompare(y, 'en'))
            .join(', '),
    published_at: a.published_at,
    event_id: null,
  }));
}

export async function advisoryAnalytics(
  req: FastifyRequest,
  q: {
    from?: string | undefined;
    to?: string | undefined;
    office_id?: string | undefined;
    level?: 'info' | 'warning' | 'danger' | undefined;
    compare?: 'previous' | undefined;
    event_id?: string | undefined;
  },
) {
  const { person } = await requireStaff(req);
  if (!canOpenSub(person, 'sakuna', subSlug('Advisories & alerts')))
    throw new AppError(403, 'NO_ACCESS', 'No access to Advisories & alerts');
  const range = rangeOf(req, q, 'created_at_and_published_at');
  const { store, clock } = req.server.deps;
  const at = clock.now().toISOString();
  const side: { inEffect: AlertRow[] | null } = { inEffect: null };
  const blocks = async (r: Range, current = false) => {
    const managed = can(person, 'sakuna', 'Advisories & alerts', 'View')
      ? await guarded(at, async () =>
          available(at, await managedAdvisoryStats(req, store, q, r, current ? (rows) => (side.inEffect = rows) : undefined)),
        )
      : denied<Awaited<ReturnType<typeof managedAdvisoryStats>>>(at);
    req.staffCtx = undefined;
    const legacy = await guarded(at, async () => available(at, await legacyAdvisoryStats(req, store, person, q, r)));
    return { managed, legacy };
  };
  const { managed, legacy } = await blocks(range, true);
  // Owner, 30 Nov 2026: the advisories in effect now, listed with the S04 figures (null when those are not readable).
  const inEffect = managed.data === null || side.inEffect === null ? null : await inEffectItems(store, side.inEffect);
  let compare: Compared | null = null;
  if (q.compare === 'previous') {
    const prev = previousRange(range);
    const p = await blocks(prev);
    const pick = (d: unknown) => figures(d, { skip: POINT_IN_TIME_ADVISORY });
    compare = compareHead(prev, { managed: comparedBlock(p.managed, pick), legacy: comparedBlock(p.legacy, pick) });
  }
  return {
    contract: 'sakuna-analytics-advisories-v1' as const,
    generated_at: at,
    timezone: 'Asia/Manila' as const,
    range,
    filters: { office_id: q.office_id ?? null, level: q.level ?? null },
    can_export: await canExportOverview(store, person, 'sakuna'),
    ...testData(req),
    compare,
    managed,
    legacy,
    in_effect_items: inEffect,
    summary: advisorySummary({ managed, legacy }, { level: q.level, other: !!q.office_id }),
    // GF-20: in effect at the end of each day (API-DASHBOARDS §6).
    series: await advisorySeries(req, store, person, q, range, managed, legacy),
    not_available: [
      { metric: 'scheduled', reason: 'No scheduled-publication state exists' },
      { metric: 'category', reason: 'No category field is stored; the figures by level and by audience are shown instead' },
      {
        metric: 'delivery',
        reason:
          'Text and push delivery are not switched on; "Inbox notices addressed" counts notices put in residents’ inboxes, not deliveries',
      },
      ...(q.event_id
        ? [
            {
              metric: 'event_id',
              reason: 'Advisories are not linked to a disaster, so the disaster filter does not apply: these figures cover every advisory',
            },
          ]
        : []),
    ],
  };
}
