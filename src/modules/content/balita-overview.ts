import type { FastifyRequest } from 'fastify';
import { C, isClaimed, type EventRow, type PostCommentRow, type PostRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { DAY_MS, manilaDate } from '../../lib/time.ts';
import { canOpenSub } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { assertCan, assertSub, requireStaff } from '../access/service.ts';
import { resolveBarangayRef } from '../reference/barangay-ref.ts';
import { available, denied, guarded, testData, type SourceBlock } from '../overview/envelope.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';

/**
 * Balita redesign B0 (BALITA-SPEC §11, API-BALITA.md): the posts page's filters, its figure cards and the audience line.
 * Every figure is counted from stored records; past days are rebuilt from each record's own times and the audit log
 * (archive and delete times), never estimated.
 */
const TAB = 'balita';
export const SUB = { posts: 'Balita posts', events: 'Events', categories: 'Categories & tags' } as const;
const DAYS = 30;
const OFFSET_MS = 8 * 3_600_000;

/** The posts filters (BL-01): barangay is a barangay name or `whole_lgu`; category a key or `none`. */
export interface PostFilters {
  barangay?: string | undefined;
  kind?: PostRow['kind'] | undefined;
  category?: string | undefined;
}
interface ResolvedFilters {
  barangay: string | null | undefined;
  kind: PostRow['kind'] | undefined;
  category: string | null | undefined;
}

export async function resolveFilters(tx: RepositoryFactory, f: PostFilters): Promise<ResolvedFilters> {
  let barangay: string | null | undefined;
  if (f.barangay === 'whole_lgu') barangay = null;
  else if (f.barangay) {
    try {
      barangay = (await resolveBarangayRef(tx, { barangay: f.barangay })).name;
    } catch {
      throw new AppError(400, 'VALIDATION_FAILED', `Unknown barangay "${f.barangay}"`, { field: 'barangay' });
    }
  }
  let category: string | null | undefined;
  if (f.category === 'none') category = null;
  else if (f.category) {
    const k = f.category.trim().toLowerCase();
    const hit = (await tx.repo(C.postCategories).all()).find((c) => c.key === k || c.name.toLowerCase() === k);
    if (!hit) throw new AppError(400, 'VALIDATION_FAILED', `Unknown category "${f.category}"`, { field: 'category' });
    category = hit.key;
  }
  return { barangay, kind: f.kind, category };
}
type Filterable = Pick<PostRow, 'barangay' | 'kind' | 'category_key'>;
export const matches = (p: Filterable, f: ResolvedFilters, skip: Array<'barangay' | 'kind' | 'category'> = []) =>
  (skip.includes('barangay') || f.barangay === undefined || p.barangay === f.barangay) &&
  (skip.includes('kind') || f.kind === undefined || p.kind === f.kind) &&
  (skip.includes('category') || f.category === undefined || p.category_key === f.category);

/** Every reply by the LGU to one comment, oldest first. */
export const repliesOf = (c: Pick<PostCommentRow, 'reply' | 'replies'>) => c.replies ?? (c.reply ? [c.reply] : []);
/** Kim, 26 Dec 2026: the LGU's replies count as comments, for staff and for residents. */
export const commentTotal = (rows: PostCommentRow[]) => rows.reduce((n, c) => n + 1 + repliesOf(c).length, 0);

/** Visible comments with their replies, likes, shares and views per post (StaffPost counts, BL-01). */
export async function postCounts(tx: RepositoryFactory, ids: string[]) {
  const out = new Map(ids.map((id) => [id, { comment_count: 0, like_count: 0, view_count: 0, share_count: 0 }]));
  if (!ids.length) return out;
  for (const c of await tx.repo(C.postComments).find({ where: { status: 'Visible' }, in: { post_id: ids } }))
    out.get(c.post_id)!.comment_count += 1 + repliesOf(c).length;
  for (const l of await tx.repo(C.postLikes).find({ in: { post_id: ids } })) out.get(l.post_id)!.like_count++;
  for (const v of await tx.repo(C.postViews).find({ in: { post_id: ids } })) {
    out.get(v.post_id)!.view_count += v.count;
    out.get(v.post_id)!.share_count += v.shares ?? 0;
  }
  return out;
}

// ---------------------------------------------------------------- the daily rebuild
const endOf = (day: string) => Date.parse(`${day}T00:00:00Z`) + DAY_MS - OFFSET_MS;
const shift = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const lastDays = (today: string) => Array.from({ length: DAYS }, (_, i) => shift(today, i - DAYS + 1));
const t = (iso: string | null | undefined) => (iso ? Date.parse(iso) : null);

/** When each post or event was archived or deleted, from its audit rows (the only place those times are kept). */
async function endings(tx: RepositoryFactory, entity: 'post' | 'event') {
  const rows = await tx.repo(C.auditLog).find({ where: { entity }, in: { action: [`${entity}.archive`, `${entity}.delete`] } });
  const archived = new Map<string, number>(),
    deleted: Array<{ at: number; before: Record<string, unknown> }> = [];
  for (const r of rows) {
    if (!r.entity_id) continue;
    if (r.action.endsWith('.archive')) archived.set(r.entity_id, Math.max(archived.get(r.entity_id) ?? 0, Date.parse(r.created_at)));
    else if (r.before && typeof r.before === 'object')
      deleted.push({ at: Date.parse(r.created_at), before: r.before as Record<string, unknown> });
  }
  return { archived, deleted };
}
/** A figure now, its value at the end of the day 30 days ago, and its end-of-day value for each of the last 30 days. */
function series(today: string, at: (end: number) => number) {
  return {
    now: null as number | null,
    then_30d: at(endOf(shift(today, -DAYS))),
    daily: lastDays(today).map((date) => ({ date, value: at(endOf(date)) })),
  };
}

export async function balitaSummary(req: FastifyRequest, q: PostFilters) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, SUB.posts);
  const { store, clock } = req.server.deps;
  const now = clock.now();
  const nowMs = now.getTime();
  const at = now.toISOString();
  const today = manilaDate(now);
  const f = await resolveFilters(store, q);
  const posts = await store.repo(C.posts).all();
  const { archived, deleted } = await endings(store, 'post');
  const archivedAt = (p: PostRow) => archived.get(p.id) ?? (p.status === 'Archived' ? Date.parse(p.updated_at) : null);
  const mine = posts.filter((p) => matches(p, f));
  const live = (p: PostRow, end: number) => {
    const pub = t(p.published_at);
    const arc = archivedAt(p);
    return pub !== null && pub < end && (arc === null || arc >= end);
  };
  const draftAt = (p: PostRow, end: number) => {
    const pub = t(p.published_at);
    const arc = archivedAt(p);
    return Date.parse(p.created_at) < end && (pub === null || pub >= end) && (arc === null || arc >= end);
  };
  // Deleted drafts still counted as drafts on the days they existed (their last copy is in the delete audit row).
  const gone = deleted.filter((d) =>
    matches(
      {
        barangay: (d.before['barangay'] as string | null) ?? null,
        kind: d.before['kind'] as PostRow['kind'],
        category_key: (d.before['category'] as string | null) ?? null,
      },
      f,
    ),
  );
  const goneDraftAt = (end: number) =>
    gone.filter((d) => typeof d.before['created_at'] === 'string' && Date.parse(d.before['created_at'] as string) < end && d.at >= end)
      .length;

  const block = async <T>(read: () => Promise<T>): Promise<SourceBlock<T>> => guarded(at, async () => available(at, await read()));
  const published = await block(async () => {
    const s = series(today, (end) => mine.filter((p) => live(p, end)).length);
    s.now = mine.filter((p) => p.status === 'Published').length;
    return { ...s, basis: 'published_at_and_archive_audit' as const };
  });
  const drafts = await block(async () => {
    const s = series(today, (end) => mine.filter((p) => draftAt(p, end)).length + goneDraftAt(end));
    const current = mine.filter((p) => p.status === 'Draft');
    s.now = current.length;
    return {
      ...s,
      scheduled: current.filter((p) => !!p.scheduled_at).length,
      basis: 'created_at_published_at_and_archive_delete_audit' as const,
    };
  });
  const comments = await block(async () => {
    const ids = new Set(mine.map((p) => p.id));
    const rows = (await store.repo(C.postComments).all({ status: 'Visible' }))
      .filter((c: PostCommentRow) => ids.has(c.post_id))
      .flatMap((c) => [c.created_at, ...repliesOf(c).map((r) => r.at)]);
    const within = (from: number, to: number) =>
      rows.filter((c) => {
        const x = Date.parse(c);
        return x > from && x <= to;
      }).length;
    const perDay = new Map(lastDays(today).map((d) => [d, 0]));
    for (const c of rows) {
      const d = manilaDate(new Date(c));
      if (perDay.has(d)) perDay.set(d, perDay.get(d)! + 1);
    }
    return {
      last_24h: within(nowMs - DAY_MS, nowMs),
      previous_24h: within(nowMs - 2 * DAY_MS, nowMs - DAY_MS),
      daily: [...perDay].map(([date, value]) => ({ date, value })),
      basis: 'created_at_visible_now' as const,
    };
  });
  // Upcoming events: Events View; Barangay and Category apply, Kind does not (spec §2.2).
  const upcoming_events = canOpenSub(ctx.person, TAB, subSlug(SUB.events))
    ? await block(async () => {
        const events = (await store.repo(C.calendarEvents).all()).filter(
          (e: EventRow) =>
            (f.barangay === undefined || e.barangay === f.barangay) && (f.category === undefined || e.category_key === f.category),
        );
        const ev = await endings(store, 'event');
        const upcomingAt = (e: EventRow, end: number, day: string) => {
          const pub = t(e.published_at);
          const arc = ev.archived.get(e.id) ?? (e.status === 'Archived' ? Date.parse(e.updated_at) : null);
          return pub !== null && pub < end && (arc === null || arc >= end) && (e.ends_on ?? e.starts_on) >= day;
        };
        return {
          now: events.filter((e) => e.status === 'Published' && (e.ends_on ?? e.starts_on) >= today).length,
          then_30d: events.filter((e) => upcomingAt(e, endOf(shift(today, -DAYS)), shift(today, -DAYS))).length,
          daily: lastDays(today).map((date) => ({ date, value: events.filter((e) => upcomingAt(e, endOf(date), date)).length })),
          basis: 'published_events_dated_that_day_or_later' as const,
          kind_filter_applies: false as const,
        };
      })
    : denied<{
        now: number;
        then_30d: number;
        daily: Array<{ date: string; value: number }>;
        basis: 'published_events_dated_that_day_or_later';
        kind_filter_applies: false;
      }>(at);
  // Published by category: Barangay and Kind apply, Category does not.
  const by_category = await block(async () => {
    const cats = await store.repo(C.postCategories).all();
    const counts = new Map<string | null, number>();
    for (const p of posts.filter((x) => x.status === 'Published' && matches(x, f, ['category'])))
      counts.set(p.category_key, (counts.get(p.category_key) ?? 0) + 1);
    return [...counts]
      .map(([key, count]) => {
        const c = cats.find((x) => x.key === key);
        return { key, name: key === null ? 'No category' : (c?.name ?? key), hidden: c ? c.status === 'Hidden' : false, count };
      })
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  });
  return {
    contract: 'balita-summary-v1' as const,
    generated_at: at,
    timezone: 'Asia/Manila' as const,
    today,
    filters: { barangay: q.barangay ?? null, kind: q.kind ?? null, category: q.category ?? null },
    ...testData(req),
    published,
    drafts,
    comments,
    upcoming_events,
    by_category,
  };
}

/** BL-04: who a post for this scope reaches: resident accounts (not blocked) and those with Balita notifications on. */
export async function postAudience(req: FastifyRequest, barangay: string | undefined) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, SUB.posts);
  assertCan(ctx.person, TAB, SUB.posts, 'Write');
  const { store } = req.server.deps;
  const f = await resolveFilters(store, { barangay });
  const accounts = (await store.repo(C.residentAccounts).find(f.barangay ? { in: { barangay: [f.barangay] } } : {})).filter(
    (a) => !a.blocked,
  );
  const ids = accounts.filter(isClaimed).map((a) => a.user_id);
  const prefs = ids.length ? await store.repo(C.notificationPreferences).find({ in: { user_id: ids } }) : [];
  return {
    barangay: f.barangay ?? null,
    scope: f.barangay ? ('barangay' as const) : ('whole_lgu' as const),
    registered: accounts.length,
    notify_on: prefs.filter((p) => p.channels?.balita === true).length,
    basis: 'resident_accounts_not_blocked' as const,
    notify_basis: 'balita_notifications_on_opt_in' as const,
  };
}
