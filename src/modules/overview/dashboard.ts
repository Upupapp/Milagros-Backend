import { C, type IncidentRow, type RequestRow, type VerificationSubmissionRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { DAY_MS, manilaDate } from '../../lib/time.ts';
import { canOpenSub, canOpenTab, type Person } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { scopeIn } from '../access/service.ts';
import { viewableFilters } from '../command/access.ts';
import { OPEN_REQUEST_STATUSES } from '../requests/dto.ts';
import { PICKUP_SUBS } from '../requests/staff.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { ANALYTICS_LIMIT } from './envelope.ts';
import { isOverdue, sinceOf, targetsFor } from './service-analytics.ts';

/**
 * DB-40 and Q-47 (API-DASHBOARDS §4): what the Merged dashboard adds to /staff/dashboard. Every item comes from a
 * source the person's own cards read (the same tab, sub and scope); a Dokyu-only person never gets an incident.
 * Ranking (Q-47): 1 safety (incident or SOS reports not yet validated), 2 overdue (past the service's published
 * processing time, Q-48/Q-58), 3 ready for pickup (Mark to Release), 4 the oldest open queue item; ties oldest first.
 */
type Kind = 'dokyu' | 'tulong';
const KINDS: Kind[] = ['dokyu', 'tulong'];
const QUEUE: Record<Kind, string> = { dokyu: 'Request queue', tulong: 'Applications' };
export interface Item { kind: string; id: string; ref: string; title: string; barangay: string | null; status: string; since: string; days_waiting: number; link: string }
type Category = 'safety' | 'overdue' | 'pickup' | 'oldest_open';
const RANK: Category[] = ['safety', 'overdue', 'pickup', 'oldest_open'];
const WHY: Record<Category, (i: Item, extra?: number) => string> = {
  safety: (i) => (i.kind === 'command_incident' && i.title.toLowerCase().includes('sos') ? 'An SOS report has not been validated yet.' : 'An emergency report has not been validated yet.'),
  overdue: (_i, target) => `This request is past its published processing time of ${target} working day${target === 1 ? '' : 's'}.`,
  pickup: () => 'This is ready for pickup and has waited the longest.',
  oldest_open: () => 'This is the oldest open item in your queue.',
};
const days = (since: string, now: Date) => Math.round(((now.getTime() - Date.parse(since)) / DAY_MS) * 10) / 10;
const oldestFirst = (a: Item, b: Item) => a.since.localeCompare(b.since) || a.ref.localeCompare(b.ref);
const tooMany = () => new AppError(409, 'ANALYTICS_LOCAL_LIMIT', 'Too many records to rank here');
type SourceState = 'available' | 'denied' | 'unavailable';

async function openRequests(tx: RepositoryFactory, p: Person, kind: Kind, statuses: readonly string[]) {
  const rows = await tx.repo(C.requests).project({ where: { kind }, in: { ...scopeIn<RequestRow>(p, kind, { barangay: 'barangay', item: 'item' }), status: [...statuses] } as never, limit: ANALYTICS_LIMIT + 1 },
    ['id', 'reference_no', 'kind', 'service_key', 'type_name', 'barangay', 'status', 'status_history', 'submitted_at', 'release']);
  if (rows.length > ANALYTICS_LIMIT) throw tooMany();
  return rows;
}
const requestItem = (r: Awaited<ReturnType<typeof openRequests>>[number], since: string, now: Date, sub: string): Item => ({
  kind: r.kind, id: r.id, ref: r.reference_no, title: r.type_name, barangay: r.barangay, status: r.status, since, days_waiting: days(since, now), link: `/${r.kind}/${subSlug(sub)}?open=${r.reference_no}`,
});

/** Incident reports not yet validated: legacy New reports (Incident reports) and command cases still received (Command & response). */
async function unvalidated(tx: RepositoryFactory, p: Person, now: Date): Promise<Item[] | null> {
  if (!canOpenTab(p, 'sakuna')) return null;
  const out: Item[] = [];
  let readable = false;
  if (canOpenSub(p, 'sakuna', subSlug('Incident reports'))) {
    readable = true;
    const rows = await tx.repo(C.incidents).project({ in: { status: ['New'], ...scopeIn<IncidentRow>(p, 'sakuna'), command_managed: [false, undefined] } as never, limit: ANALYTICS_LIMIT + 1 }, ['id', 'ref', 'title', 'type_key', 'barangay', 'status', 'created_at']);
    if (rows.length > ANALYTICS_LIMIT) throw tooMany();
    for (const r of rows) out.push({ kind: 'incident', id: r.id, ref: r.ref, title: r.title, barangay: r.barangay, status: r.status, since: r.created_at, days_waiting: days(r.created_at, now), link: `/sakuna/incident-reports?open=${r.ref}` });
  }
  const filters = await viewableFilters(p, tx);
  if (filters) {
    readable = true;
    const rows = await tx.repo(C.commandCases).project({ in: { ...filters, phase: ['received'] }, limit: ANALYTICS_LIMIT + 1 }, ['id', 'ref', 'assessment', 'barangay', 'phase', 'created_at']);
    if (rows.length > ANALYTICS_LIMIT) throw tooMany();
    for (const r of rows) out.push({ kind: 'command_incident', id: r.id, ref: r.ref, title: r.assessment.type === 'sos' ? `SOS: ${r.assessment.title}` : r.assessment.title, barangay: r.barangay, status: r.phase, since: r.created_at, days_waiting: days(r.created_at, now), link: `/sakuna/command-and-response/incident/${r.id}` });
  }
  return readable ? out.sort(oldestFirst) : null;
}

export async function dashboardExtras(tx: RepositoryFactory, p: Person, now: Date) {
  const today = manilaDate(now);
  const sources: Record<Category, SourceState> = { safety: 'denied', overdue: 'denied', pickup: 'denied', oldest_open: 'denied' };
  const pools: Record<Category, Array<{ item: Item; target?: number }>> = { safety: [], overdue: [], pickup: [], oldest_open: [] };
  const read = async (cat: Category, fn: () => Promise<boolean>) => {
    try { if (await fn()) sources[cat] = sources[cat] === 'unavailable' ? 'unavailable' : 'available'; } catch (e) {
      if (e instanceof AppError && (e.statusCode === 409 || e.statusCode === 503)) { sources[cat] = 'unavailable'; return; }
      throw e;
    }
  };
  // Incidents
  let incidents = null as { oldest_unvalidated: Item | null; newest_unvalidated: Item | null; unvalidated: number } | null;
  await read('safety', async () => {
    const list = await unvalidated(tx, p, now);
    if (!list) return false;
    incidents = { oldest_unvalidated: list[0] ?? null, newest_unvalidated: list.at(-1) ?? null, unvalidated: list.length };
    pools.safety.push(...list.map((item) => ({ item })));
    return true;
  });
  // Requests per kind: the open queue, overdue against a target, and pickup.
  const kinds: Record<string, { mark_to_release: number | null; oldest_mark_to_release: Item | null; overdue: { count: number | null; reason: string | null; oldest: Item | null } | null; oldest_open: Item | null }> = {};
  for (const kind of KINDS) {
    if (!canOpenTab(p, kind)) continue;
    const queue = canOpenSub(p, kind, subSlug(QUEUE[kind])), pickup = canOpenSub(p, kind, subSlug(PICKUP_SUBS[kind]));
    const k: (typeof kinds)[string] = { mark_to_release: null, oldest_mark_to_release: null, overdue: null, oldest_open: null };
    kinds[kind] = k;
    if (queue) {
      await read('oldest_open', async () => {
        const open = await openRequests(tx, p, kind, OPEN_REQUEST_STATUSES);
        const items = open.map((r) => requestItem(r, r.submitted_at, now, QUEUE[kind])).sort(oldestFirst);
        k.oldest_open = items[0] ?? null;
        pools.oldest_open.push(...items.slice(0, 20).map((item) => ({ item })));
        await read('overdue', async () => {
          const targets = await targetsFor(tx, [...new Set(open.map((r) => r.service_key))]);
          const anyTarget = [...targets.values()].some((t) => t !== null && t !== undefined);
          const late = open.filter((r) => isOverdue(r, targets.get(r.service_key), today)).map((r) => ({ item: requestItem(r, r.submitted_at, now, QUEUE[kind]), target: targets.get(r.service_key)! })).sort((a, b) => oldestFirst(a.item, b.item));
          k.overdue = anyTarget ? { count: late.length, reason: null, oldest: late[0]?.item ?? null } : { count: null, reason: 'NO_PUBLISHED_TIME', oldest: null };
          pools.overdue.push(...late.slice(0, 20));
          return true;
        });
        return true;
      });
    }
    if (pickup) {
      await read('pickup', async () => {
        const rows = await openRequests(tx, p, kind, ['Mark to Release']);
        const items = rows.map((r) => requestItem(r, r.release?.marked_at ?? sinceOf(r), now, PICKUP_SUBS[kind])).sort(oldestFirst);
        k.mark_to_release = items.length;
        k.oldest_mark_to_release = items[0] ?? null;
        pools.pickup.push(...items.slice(0, 20).map((item) => ({ item })));
        return true;
      });
    }
  }
  // The verification queue is a queue too (rank 4).
  let verification = null as Item | null;
  if (canOpenTab(p, 'residents') && canOpenSub(p, 'residents', subSlug('Verification queue'))) {
    await read('oldest_open', async () => {
      const rows = await tx.repo(C.verificationSubmissions).project({ in: { status: ['Pending Review', 'Resubmitted'], ...scopeIn<VerificationSubmissionRow>(p, 'residents') } as never, limit: ANALYTICS_LIMIT + 1 }, ['id', 'account_id', 'barangay', 'status', 'submitted_at']);
      if (rows.length > ANALYTICS_LIMIT) throw tooMany();
      const items = rows.map((r): Item => ({ kind: 'verification', id: r.id, ref: r.id, title: 'Verify a resident', barangay: r.barangay, status: r.status, since: r.submitted_at, days_waiting: days(r.submitted_at, now), link: `/residents/verification-queue?open=${r.id}` })).sort(oldestFirst);
      verification = items[0] ?? null;
      pools.oldest_open.push(...items.slice(0, 20).map((item) => ({ item })));
      return true;
    });
  }
  // Rank: category order, then oldest first. An item appears once, under its highest category.
  const seen = new Set<string>();
  const candidates: Array<Item & { rank: number; category: Category; why: string }> = [];
  for (const cat of RANK) {
    for (const { item, target } of pools[cat].sort((a, b) => oldestFirst(a.item, b.item))) {
      const key = `${item.kind}:${item.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({ ...item, rank: candidates.length + 1, category: cat, why: WHY[cat](item, target) });
    }
  }
  const any = Object.values(sources).some((s) => s !== 'denied');
  return {
    incidents, requests: kinds, verification: { oldest_waiting: verification },
    urgent: {
      rule: 'safety_then_overdue_then_pickup_then_oldest_open' as const,
      // No source open to the person: the banner is left out. All open and nothing found: the all-clear state.
      state: !any ? 'no_sources' as const : candidates.length ? 'has_tasks' as const : Object.values(sources).includes('unavailable') ? 'partial' as const : 'all_clear' as const,
      sources, candidates: candidates.slice(0, 10),
    },
  };
}
