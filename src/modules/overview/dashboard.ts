import { C, type IncidentRow, type RequestRow, type VerificationSubmissionRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { DAY_MS, manilaDate } from '../../lib/time.ts';
import { canOpenSub, canOpenTab, type Person } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { scopeIn } from '../access/service.ts';
import { viewableFilters } from '../command/access.ts';
import { reviewedNoTeam } from '../command/work.ts';
import { OPEN_REQUEST_STATUSES } from '../requests/dto.ts';
import { PICKUP_SUBS } from '../requests/staff.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { ANALYTICS_BOUND, ANALYTICS_LIMIT } from './envelope.ts';
import { isOverdue, sinceOf, targetsFor, workingDaysBetween } from './service-analytics.ts';
import { hoursBetween } from './summary.ts';
import { tooManyRecords } from '../../lib/row-limits.ts';

/**
 * DB-40 and Q-47 (API-DASHBOARDS §4): what the Merged dashboard adds to /staff/dashboard. Every item comes from a
 * source the person's own cards read (the same tab, sub and scope); a Dokyu-only person never gets an incident.
 * Ranking (Q-47): 1 safety (incident or SOS reports not yet validated), 2 overdue (past the service's published
 * processing time, Q-48/Q-58), 3 ready for pickup (Mark to Release), 4 the oldest open queue item; ties oldest first.
 */
type Kind = 'dokyu' | 'tulong';
const KINDS: Kind[] = ['dokyu', 'tulong'];
const QUEUE: Record<Kind, string> = { dokyu: 'Request queue', tulong: 'Applications' };
interface Item {
  kind: string;
  id: string;
  ref: string;
  title: string;
  barangay: string | null;
  status: string;
  since: string;
  days_waiting: number;
  hours_waiting: number;
  link: string;
  /** Incidents: the stored type ("sos", "flood", …); null otherwise. The SOS wording reads this, never the title (QA1-14). */
  incident_type: string | null;
  /** Overdue requests: the published processing time and the working days since filing (QA2-09); null otherwise. */
  target_working_days: number | null;
  working_days_waiting: number | null;
}
type Category = 'safety' | 'overdue' | 'pickup' | 'oldest_open';
const RANK: Category[] = ['safety', 'overdue', 'pickup', 'oldest_open'];
const WHY: Record<Category, (i: Item) => string> = {
  safety: (i) =>
    i.incident_type === 'sos' ? 'An SOS report has not been validated yet.' : 'An emergency report has not been validated yet.',
  overdue: (i) =>
    `This request is past its published processing time of ${i.target_working_days} working day${i.target_working_days === 1 ? '' : 's'}.`,
  pickup: () => 'This is ready for pickup and has waited the longest.',
  oldest_open: () => 'This is the oldest open item in your queue.',
};
const days = (since: string, now: Date) => Math.round(((now.getTime() - Date.parse(since)) / DAY_MS) * 10) / 10;
const oldestFirst = (a: Item, b: Item) => a.since.localeCompare(b.since) || a.ref.localeCompare(b.ref);
const tooMany = () => tooManyRecords(ANALYTICS_LIMIT, 'records', { legacy: ANALYTICS_BOUND, message: 'Too many records to rank here' });
type SourceState = 'available' | 'denied' | 'unavailable';
const extra = { incident_type: null, target_working_days: null, working_days_waiting: null };

async function openRequests(tx: RepositoryFactory, p: Person, kind: Kind, statuses: readonly string[]) {
  const rows = await tx.repo(C.requests).project(
    {
      where: { kind },
      in: { ...scopeIn<RequestRow>(p, kind, { barangay: 'barangay', item: 'item' }), status: [...statuses] } as never,
      limit: ANALYTICS_LIMIT + 1,
    },
    ['id', 'reference_no', 'kind', 'service_key', 'type_name', 'barangay', 'status', 'status_history', 'submitted_at', 'release'],
  );
  if (rows.length > ANALYTICS_LIMIT) throw tooMany();
  return rows;
}
const requestItem = (r: Awaited<ReturnType<typeof openRequests>>[number], since: string, now: Date, sub: string): Item => ({
  kind: r.kind,
  id: r.id,
  ref: r.reference_no,
  title: r.type_name,
  barangay: r.barangay,
  status: r.status,
  since,
  days_waiting: days(since, now),
  hours_waiting: hoursBetween(since, now),
  link: `/${r.kind}/${subSlug(sub)}?open=${r.reference_no}`,
  ...extra,
});

/**
 * Incident reports not yet validated: legacy New reports (Incident reports) and command cases still received (Command & response),
 * without the ones already reviewed as a duplicate or not actionable, which wait to be closed.
 */
async function unvalidated(tx: RepositoryFactory, p: Person, now: Date): Promise<Item[] | null> {
  if (!canOpenTab(p, 'sakuna')) return null;
  const out: Item[] = [];
  let readable = false;
  if (canOpenSub(p, 'sakuna', subSlug('Incident reports'))) {
    readable = true;
    const rows = await tx.repo(C.incidents).project(
      {
        in: { status: ['New'], ...scopeIn<IncidentRow>(p, 'sakuna'), command_managed: [false, undefined] } as never,
        limit: ANALYTICS_LIMIT + 1,
      },
      ['id', 'ref', 'title', 'type_key', 'barangay', 'status', 'created_at'],
    );
    if (rows.length > ANALYTICS_LIMIT) throw tooMany();
    for (const r of rows)
      out.push({
        kind: 'incident',
        id: r.id,
        ref: r.ref,
        title: r.title,
        barangay: r.barangay,
        status: r.status,
        since: r.created_at,
        days_waiting: days(r.created_at, now),
        hours_waiting: hoursBetween(r.created_at, now),
        link: `/sakuna/incident-reports?open=${r.ref}`,
        ...extra,
        incident_type: r.type_key,
      });
  }
  const filters = await viewableFilters(p, tx);
  if (filters) {
    readable = true;
    const rows = await tx
      .repo(C.commandCases)
      .project({ in: { ...filters, phase: ['received'] }, limit: ANALYTICS_LIMIT + 1 }, [
        'id',
        'ref',
        'assessment',
        'barangay',
        'phase',
        'triage',
        'created_at',
      ]);
    if (rows.length > ANALYTICS_LIMIT) throw tooMany();
    for (const r of rows.filter((c) => !reviewedNoTeam(c)))
      out.push({
        kind: 'command_incident',
        id: r.id,
        ref: r.ref,
        title: r.assessment.title,
        barangay: r.barangay,
        status: r.phase,
        since: r.created_at,
        days_waiting: days(r.created_at, now),
        hours_waiting: hoursBetween(r.created_at, now),
        link: `/sakuna/command-and-response/incident/${r.id}`,
        ...extra,
        incident_type: r.assessment.type,
      });
  }
  return readable ? out.sort(oldestFirst) : null;
}

export async function dashboardExtras(tx: RepositoryFactory, p: Person, now: Date) {
  const today = manilaDate(now);
  const sources: Record<Category, SourceState> = { safety: 'denied', overdue: 'denied', pickup: 'denied', oldest_open: 'denied' };
  const pools: Record<Category, Item[]> = { safety: [], overdue: [], pickup: [], oldest_open: [] };
  const limited = (e: unknown) => e instanceof AppError && (e.statusCode === 409 || e.statusCode === 503);
  const read = async (cats: Category[], fn: () => Promise<boolean>) => {
    try {
      if (await fn()) for (const c of cats) sources[c] = sources[c] === 'unavailable' ? 'unavailable' : 'available';
    } catch (e) {
      // A bound reached while reading a source the person has makes it unavailable, never denied (QA1-18).
      if (limited(e)) {
        for (const c of cats) sources[c] = 'unavailable';
        return;
      }
      throw e;
    }
  };
  // Incidents
  let incidents = null as { oldest_unvalidated: Item | null; newest_unvalidated: Item | null; unvalidated: number } | null;
  await read(['safety'], async () => {
    const list = await unvalidated(tx, p, now);
    if (!list) return false;
    incidents = { oldest_unvalidated: list[0] ?? null, newest_unvalidated: list.at(-1) ?? null, unvalidated: list.length };
    pools.safety.push(...list);
    return true;
  });
  // Requests per kind: the open queue, overdue against a target, and pickup.
  const kinds: Record<
    string,
    {
      mark_to_release: number | null;
      oldest_mark_to_release: Item | null;
      overdue: { count: number | null; reason: string | null; oldest: Item | null } | null;
      oldest_open: Item | null;
    }
  > = {};
  for (const kind of KINDS) {
    if (!canOpenTab(p, kind)) continue;
    const queue = canOpenSub(p, kind, subSlug(QUEUE[kind])),
      pickup = canOpenSub(p, kind, subSlug(PICKUP_SUBS[kind]));
    const k: (typeof kinds)[string] = { mark_to_release: null, oldest_mark_to_release: null, overdue: null, oldest_open: null };
    kinds[kind] = k;
    if (queue) {
      // One read feeds both the open queue and overdue: when it can't be made, both are unavailable (QA1-18).
      await read(['oldest_open', 'overdue'], async () => {
        const open = await openRequests(tx, p, kind, OPEN_REQUEST_STATUSES);
        const items = open.map((r) => requestItem(r, r.submitted_at, now, QUEUE[kind])).sort(oldestFirst);
        k.oldest_open = items[0] ?? null;
        // A Draft is open on the list (figure = list), but nobody can act on it yet, so it never reaches the banner (QA1-20).
        pools.oldest_open.push(...items.filter((i) => i.status !== 'Draft').slice(0, 20));
        const targets = await targetsFor(tx, [...new Set(open.map((r) => r.service_key))]);
        const anyTarget = [...targets.values()].some((t) => t !== null && t !== undefined);
        const late = open
          .filter((r) => isOverdue(r, targets.get(r.service_key), today))
          .map((r) => ({
            ...requestItem(r, r.submitted_at, now, QUEUE[kind]),
            target_working_days: targets.get(r.service_key)!,
            working_days_waiting: workingDaysBetween(manilaDate(new Date(r.submitted_at)), today),
          }))
          .sort(oldestFirst);
        k.overdue = anyTarget
          ? { count: late.length, reason: null, oldest: late[0] ?? null }
          : { count: null, reason: 'NO_PUBLISHED_TIME', oldest: null };
        pools.overdue.push(...late.slice(0, 20));
        return true;
      });
    }
    if (pickup) {
      await read(['pickup'], async () => {
        const rows = await openRequests(tx, p, kind, ['Mark to Release']);
        const items = rows.map((r) => requestItem(r, r.release?.marked_at ?? sinceOf(r), now, PICKUP_SUBS[kind])).sort(oldestFirst);
        k.mark_to_release = items.length;
        k.oldest_mark_to_release = items[0] ?? null;
        pools.pickup.push(...items.slice(0, 20));
        return true;
      });
    }
  }
  // The verification queue is a queue too (rank 4).
  let verification = null as Item | null;
  if (canOpenTab(p, 'residents') && canOpenSub(p, 'residents', subSlug('Verification queue'))) {
    await read(['oldest_open'], async () => {
      const rows = await tx.repo(C.verificationSubmissions).project(
        {
          in: { status: ['Pending Review', 'Resubmitted'], ...scopeIn<VerificationSubmissionRow>(p, 'residents') } as never,
          limit: ANALYTICS_LIMIT + 1,
        },
        ['id', 'account_id', 'barangay', 'status', 'submitted_at'],
      );
      if (rows.length > ANALYTICS_LIMIT) throw tooMany();
      // The reference is the resident number staff search by, not the submission id (QA1-21).
      const accounts = new Map(
        (rows.length
          ? await tx
              .repo(C.residentAccounts)
              .project({ in: { id: [...new Set(rows.map((r) => r.account_id))] } }, ['id', 'resident_no', 'blocked'])
          : []
        ).map((a) => [a.id, a]),
      );
      const items = rows
        .filter((r) => !accounts.get(r.account_id)?.blocked)
        .map((r): Item => ({
          kind: 'verification',
          id: r.id,
          ref: accounts.get(r.account_id)?.resident_no ?? r.id,
          title: 'Verify a resident',
          barangay: r.barangay,
          status: r.status,
          since: r.submitted_at,
          days_waiting: days(r.submitted_at, now),
          hours_waiting: hoursBetween(r.submitted_at, now),
          link: `/residents/verification-queue?open=${r.id}`,
          ...extra,
        }))
        .sort(oldestFirst);
      verification = items[0] ?? null;
      pools.oldest_open.push(...items.slice(0, 20));
      return true;
    });
  }
  // Rank: category order, then oldest first. An item appears once, under its highest category.
  const seen = new Set<string>();
  const candidates: Array<Item & { rank: number; category: Category; why: string }> = [];
  for (const cat of RANK) {
    for (const item of pools[cat].sort(oldestFirst)) {
      const key = `${item.kind}:${item.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({ ...item, rank: candidates.length + 1, category: cat, why: WHY[cat](item) });
    }
  }
  const any = Object.values(sources).some((s) => s !== 'denied');
  return {
    incidents,
    requests: kinds,
    verification: { oldest_waiting: verification },
    urgent: {
      rule: 'safety_then_overdue_then_pickup_then_oldest_open' as const,
      // No source open to the person: the banner is left out. All open and nothing found: the all-clear state.
      state: !any
        ? ('no_sources' as const)
        : candidates.length
          ? ('has_tasks' as const)
          : Object.values(sources).includes('unavailable')
            ? ('partial' as const)
            : ('all_clear' as const),
      sources,
      candidates: candidates.slice(0, 10),
    },
  };
}
