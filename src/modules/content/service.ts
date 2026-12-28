import { isDeepStrictEqual } from 'node:util';
import { definedOnly } from '../../lib/objects.ts';
import { byKeyDesc, keysetPageDesc } from '../../lib/pagination.ts';
import type { FastifyRequest } from 'fastify';
import {
  C,
  type ContentStatus,
  type EventRow,
  type PostCategoryRow,
  type PostCommentReply,
  type PostCommentRow,
  type PostMedia,
  type PostRow,
} from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { DataStore, NewRow, RepositoryFactory } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { assertCan, assertSub, requireStaff, type StaffContext } from '../access/service.ts';
import { roleByKey } from '../access/portal/roles.ts';
import { can, canOpenSub } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange, saveChange } from '../audit/no-change.ts';
import { optionalPageAfterId } from '../../lib/pagination.ts';
import { manilaDate } from '../../lib/time.ts';
import { attachFile } from '../files/service.ts';
import { publicFilePath } from '../appcontent/service.ts';
import { fullName } from '../../lib/format-name.ts';
import { activeStaff, notifyStaff } from '../staff-notices/service.ts';
import { resolveBarangayRef } from '../reference/barangay-ref.ts';
import { commentTotal, matches, postCounts, repliesOf, resolveFilters, type PostFilters } from './balita-overview.ts';
import { formatDateRange } from '../../lib/format-date.ts';

const TAB = 'balita';
const SUB = { posts: 'Balita posts', events: 'Events', categories: 'Categories & tags' } as const;
export const POST_KINDS = ['Abiso', 'Programa', 'Barangay'] as const;
const LGU = 'Milagros, Masbate LGU';

// ---------------------------------------------------------------- cursors
/** Newest first by (key desc, id desc), cursor after the last item returned. */
function page<T extends { id: string }>(rows: T[], key: (r: T) => string, cursor: string | undefined, limit: number) {
  return keysetPageDesc([...rows].sort(byKeyDesc(key)), key, cursor, limit, 'error');
}

// ---------------------------------------------------------------- helpers
function viewer(req: FastifyRequest): string | null {
  const u = req.auth?.user;
  return u && u.kind === 'citizen' ? u.id : null;
}
/** Stable token-free path (GET /public-files/:id serves it while the post or event is published). */
function mediaUrl(_req: FastifyRequest, fileId: string): string {
  return publicFilePath(fileId);
}
async function categoryKey(tx: RepositoryFactory, key: string | null | undefined): Promise<string | null | undefined> {
  if (key === undefined || key === null) return key;
  const k = key.trim().toLowerCase();
  const all = await tx.repo(C.postCategories).all();
  const hit = all.find((c) => c.key === k || c.name.toLowerCase() === k);
  if (!hit) throw new AppError(400, 'VALIDATION_FAILED', `Unknown category "${key}"`, { field: 'category' });
  return hit.key;
}
async function barangayName(tx: RepositoryFactory, b: string | null | undefined): Promise<string | null | undefined> {
  if (b === undefined || b === null) return b;
  return (await resolveBarangayRef(tx, { barangay: b })).name;
}
async function staffFor(req: FastifyRequest, sub: string, action: 'View' | 'Write' | 'Publish') {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, sub);
  if (action !== 'View') assertCan(ctx.person, TAB, sub, action);
  return ctx;
}

// ---------------------------------------------------------------- categories
const categoryDto = (c: PostCategoryRow) => ({ id: c.id, key: c.key, name: c.name, used_for: c.used_for, status: c.status, sort: c.sort });
export async function publicCategories(store: DataStore) {
  return {
    items: (await store.repo(C.postCategories).all({ status: 'Active' }))
      .sort((a, b) => a.sort - b.sort)
      .map((c) => ({ key: c.key, name: c.name })),
  };
}
export async function staffCategories(req: FastifyRequest) {
  // QA8-01: whoever may write Balita posts or events reads the list to pick a category (read only); editing it still
  // needs the Categories & tags page.
  const ctx = await requireStaff(req);
  const writes = (sub: string) => canOpenSub(ctx.person, TAB, subSlug(sub)) && can(ctx.person, TAB, sub, 'Write');
  if (!writes(SUB.posts) && !writes(SUB.events)) await staffFor(req, SUB.categories, 'View');
  const { store } = req.server.deps;
  const [cats, posts, events] = await Promise.all([
    store.repo(C.postCategories).all(),
    store.repo(C.posts).all(),
    store.repo(C.calendarEvents).all(),
  ]);
  return {
    items: cats
      .sort((a, b) => a.sort - b.sort)
      .map((c) => ({
        ...categoryDto(c),
        posts: posts.filter((p) => p.category_key === c.key).length,
        events: events.filter((e) => e.category_key === c.key).length,
      })),
  };
}
const categorySlug = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
/** The key for a category name; refuses a name with no letters or digits, or one another category already has (add and rename). */
async function freeCategoryKey(tx: RepositoryFactory, name: string, exceptId?: string): Promise<string> {
  const key = categorySlug(name);
  if (!key) {
    const message = 'Use letters or numbers in the name.';
    throw new AppError(400, 'VALIDATION_FAILED', message, [{ path: '/name', message }]);
  }
  const taken = (await tx.repo(C.postCategories).all()).some(
    (c) => c.id !== exceptId && ((!exceptId && c.key === key) || categorySlug(c.name) === key),
  );
  if (taken) throw new AppError(409, 'DUPLICATE', `Category "${name.trim()}" exists`, { field: 'name' });
  return key;
}
export async function createCategory(
  req: FastifyRequest,
  input: { name: string; used_for?: string | undefined; sort?: number | undefined },
) {
  await staffFor(req, SUB.categories, 'Write');
  return req.server.deps.store.run(async (tx) => {
    const key = await freeCategoryKey(tx, input.name);
    const saved = await tx
      .repo(C.postCategories)
      .insert({ key, name: input.name.trim(), used_for: input.used_for?.trim() ?? '', status: 'Active', sort: input.sort ?? 100 });
    await appendAudit(tx, req, {
      action: 'category.create',
      entity: 'post_category',
      entity_id: saved.id,
      before: null,
      after: categoryDto(saved),
    });
    return categoryDto(saved);
  });
}
export async function updateCategory(
  req: FastifyRequest,
  id: string,
  input: { name?: string | undefined; used_for?: string | undefined; status?: 'Active' | 'Hidden' | undefined; sort?: number | undefined },
) {
  await staffFor(req, SUB.categories, 'Write');
  return req.server.deps.store.run(async (tx) => {
    const c = (await tx.repo(C.postCategories).get(id)) ?? (await tx.repo(C.postCategories).findOne({ key: id }));
    if (!c) throw new AppError(404, 'NOT_FOUND', `No category "${id}"`);
    if (input.name !== undefined && input.name !== c.name) await freeCategoryKey(tx, input.name, c.id);
    const patch = definedOnly(input) as Partial<PostCategoryRow>;
    const { saved } = await saveChange(tx, req, tx.repo(C.postCategories), c, patch, {
      audit: (saved) => ({
        action: 'category.update',
        entity: 'post_category',
        entity_id: c.id,
        before: categoryDto(c),
        after: categoryDto(saved),
      }),
    });
    return categoryDto(saved);
  });
}

// ---------------------------------------------------------------- posts (public)
interface PostStats {
  likes: number;
  liked: boolean;
  saved: boolean;
  comments: PostCommentRow[];
  hidden: PostCommentRow[];
  views: number;
  shares: number;
}
async function postStats(tx: RepositoryFactory, posts: PostRow[], userId: string | null): Promise<Map<string, PostStats>> {
  const ids = new Set(posts.map((p) => p.id));
  const [likes, saves, comments, views] = await Promise.all([
    tx.repo(C.postLikes).all(),
    userId ? tx.repo(C.postSaves).all({ user_id: userId }) : [],
    tx.repo(C.postComments).all(),
    tx.repo(C.postViews).all(),
  ]);
  const m = new Map<string, PostStats>();
  for (const id of ids) m.set(id, { likes: 0, liked: false, saved: false, comments: [], hidden: [], views: 0, shares: 0 });
  for (const l of likes) {
    const s = m.get(l.post_id);
    if (s) {
      s.likes++;
      if (l.user_id === userId) s.liked = true;
    }
  }
  for (const v of saves) {
    const s = m.get(v.post_id);
    if (s) s.saved = true;
  }
  for (const c of comments) m.get(c.post_id)?.[c.status === 'Visible' ? 'comments' : 'hidden'].push(c);
  for (const v of views) {
    const s = m.get(v.post_id);
    if (s) {
      s.views += v.count;
      s.shares += v.shares ?? 0;
    }
  }
  return m;
}
/**
 * Q-76 (BL-33): a hidden comment keeps its place as `hidden: true` with no author and no text; its words never leave the
 * server. B14: the LGU's reply reads from the post's source, never from the staff member who wrote it, and is null
 * while the comment is hidden. `reply` is the first one, for apps from before 26 Dec 2026; `replies` has them all. A
 * comment by the LGU itself (`official`) reads from the post's source too.
 */
const commentDto = (c: PostCommentRow, p: PostRow) => {
  if (c.status !== 'Visible')
    return { id: c.id, author: '', body: '', time: c.created_at, hidden: true, official: false, reply: null, replies: [] };
  const lgu = publicSource(p).official || LGU;
  const replies = repliesOf(c).map((r) => ({ author: lgu, body: r.body, time: r.at }));
  return {
    id: c.id,
    author: c.by_lgu ? lgu : c.author_name,
    body: c.body,
    time: c.created_at,
    hidden: false,
    official: c.by_lgu ?? false,
    reply: replies[0] ?? null,
    replies,
  };
};

/**
 * BE-13 (QA-03 M4): residents never see a staff member's own name as a post's source. A post saved before BE-13 may
 * carry the name of the staff member who wrote, published or scheduled it (the portal pre-filled Author with it); the
 * app then reads the LGU instead. Other values (an office, the LGU, a barangay's own byline) are shown as stored.
 */
function publicSource(p: PostRow): { official: string; author: string } {
  const staff = new Set(
    [p.created_by, p.published_by, p.scheduled_by].filter((x): x is string => !!x && x !== 'Seed').map((x) => x.trim()),
  );
  const official = staff.has(p.official.trim()) ? LGU : p.official;
  const author = staff.has(p.author.trim()) ? official || LGU : p.author;
  return { official, author };
}

/** A video also has a picture of itself (GET /public-files/:id/poster). */
const posterOf = (m: { file_id: string; type: string }) => (m.type === 'video' ? { poster: `${publicFilePath(m.file_id)}/poster` } : {});

/** The app's `Announcement` keys (models/announcement.dart), plus `category`, `saved` and `publishedAt`. */
function publicPostDto(req: FastifyRequest, p: PostRow, s: PostStats) {
  // Documents go in their own list: an app from before them would draw one as a photo.
  const shown = p.media.filter((m): m is typeof m & { type: 'image' | 'video' } => m.type !== 'document');
  const first = shown[0];
  const sorted = [...s.comments, ...s.hidden].sort((a, b) => b.created_at.localeCompare(a.created_at));
  return {
    id: p.id,
    ...publicSource(p),
    barangay: p.barangay,
    title: p.title,
    kind: p.kind,
    body: p.body,
    time: p.published_at ?? p.created_at,
    media: first ? { path: mediaUrl(req, first.file_id), type: first.type, isAsset: false, fileName: null, ...posterOf(first) } : null,
    gallery: shown.map((m) => ({ path: mediaUrl(req, m.file_id), type: m.type, ...(m.name ? { name: m.name } : {}), ...posterOf(m) })),
    documents: p.media
      .filter((m) => m.type === 'document')
      .map((m) => ({ path: mediaUrl(req, m.file_id), name: m.name ?? 'Document', size: m.size ?? 0 })),
    likes: s.likes,
    liked: s.liked,
    shares: s.shares,
    viewCount: s.views,
    sample: p.is_sample,
    commentTotal: commentTotal(s.comments),
    comments: sorted.slice(0, 3).map((c) => commentDto(c, p)),
    category: p.category_key,
    saved: s.saved,
    publishedAt: p.published_at,
    // BL-23: residents may comment; when false the app shows "Comments are turned off for this post.".
    commentsAllowed: p.allow_comments ?? true,
  };
}

async function livePost(tx: RepositoryFactory, id: string, reader?: Reader): Promise<PostRow> {
  const p = await tx.repo(C.posts).get(id);
  if (!p || p.status !== 'Published' || (reader && !reaches(p, reader))) throw new AppError(404, 'NOT_FOUND', 'Post not found');
  return p;
}
/**
 * Q-76 (BL-33): a barangay post reaches only the signed-in residents of that barangay; guests (and staff tokens on the
 * public routes) see Whole LGU posts only. The resident's barangay is their account's.
 */
type Reader = { barangay: string | null };
async function readerOf(req: FastifyRequest, tx: RepositoryFactory): Promise<Reader> {
  const id = viewer(req);
  if (!id) return { barangay: null };
  return { barangay: (await tx.repo(C.residentAccounts).findOne({ user_id: id }))?.barangay ?? null };
}
const reaches = (p: Pick<PostRow, 'barangay'>, r: Reader) => p.barangay === null || p.barangay === r.barangay;

export async function feed(
  req: FastifyRequest,
  q: {
    cursor?: string | undefined;
    limit?: number | undefined;
    kind?: string | undefined;
    category?: string | undefined;
    barangay?: string | undefined;
    saved?: boolean | undefined;
  },
) {
  const { store } = req.server.deps;
  const userId = viewer(req);
  const reader = await readerOf(req, store);
  let rows = (await store.repo(C.posts).all({ status: 'Published' })).filter((p) => reaches(p, reader));
  if (q.kind && q.kind !== 'Lahat') rows = rows.filter((p) => p.kind === q.kind);
  if (q.category) {
    const k = await categoryKey(store, q.category);
    rows = rows.filter((p) => p.category_key === k);
  }
  if (q.barangay) {
    const b = await barangayName(store, q.barangay);
    rows = rows.filter((p) => p.barangay === null || p.barangay === b);
  }
  if (q.saved) {
    if (!userId) throw new AppError(401, 'UNAUTHORIZED', 'Sign in to see saved posts');
    const saved = new Set((await store.repo(C.postSaves).all({ user_id: userId })).map((s) => s.post_id));
    rows = rows.filter((p) => saved.has(p.id));
  }
  const pg = page(rows, (p) => p.published_at ?? '', q.cursor, q.limit ?? 20);
  const stats = await postStats(store, pg.items, userId);
  return { items: pg.items.map((p) => publicPostDto(req, p, stats.get(p.id)!)), next_cursor: pg.next_cursor };
}

export async function getPost(req: FastifyRequest, id: string) {
  const { store } = req.server.deps;
  const p = await livePost(store, id, await readerOf(req, store));
  return publicPostDto(req, p, (await postStats(store, [p], viewer(req))).get(p.id)!);
}

export async function listComments(req: FastifyRequest, id: string, q: { cursor?: string | undefined; limit?: number | undefined }) {
  const { store } = req.server.deps;
  const post = await livePost(store, id, await readerOf(req, store));
  // Q-76: hidden comments stay in the thread as placeholders ("Hidden by the LGU" in the app), without their text.
  const rows = await store.repo(C.postComments).all({ post_id: id });
  const pg = page(rows, (c) => c.created_at, q.cursor, q.limit ?? 20);
  const me = viewer(req);
  // BE-13 (QA-03 L10): the author's own hidden comment is `mine: true, hidden: true` (still no text), so the app can tell
  // them it was theirs; everyone else gets the same placeholder with `mine: false`.
  return { items: pg.items.map((c) => ({ ...commentDto(c, post), mine: me !== null && c.user_id === me })), next_cursor: pg.next_cursor };
}

// ---------------------------------------------------------------- engagement (signed-in residents; guests read only)
export async function setLike(req: FastifyRequest, id: string, on: boolean) {
  const { user } = await requireCitizen(req);
  const { store } = req.server.deps;
  return store.run(async (tx) => {
    await livePost(tx, id);
    const repo = tx.repo(C.postLikes);
    const have = await repo.findOne({ post_id: id, user_id: user.id });
    if (on && !have) await repo.insert({ post_id: id, user_id: user.id });
    if (!on && have) await repo.delete(have.id);
    return { liked: on, likes: await repo.count({ post_id: id }) };
  });
}
export async function setSave(req: FastifyRequest, id: string, on: boolean) {
  const { user } = await requireCitizen(req);
  const { store } = req.server.deps;
  return store.run(async (tx) => {
    await livePost(tx, id);
    const repo = tx.repo(C.postSaves);
    const have = await repo.findOne({ post_id: id, user_id: user.id });
    if (on && !have) await repo.insert({ post_id: id, user_id: user.id });
    if (!on && have) await repo.delete(have.id);
    return { saved: on };
  });
}
/** Counts a view: anonymous views always count; a signed-in resident counts once per post per Manila day. */
export async function recordView(req: FastifyRequest, id: string) {
  const { store, clock } = req.server.deps;
  const userId = viewer(req);
  const day = manilaDate(clock.now());
  return store.run(async (tx) => {
    await livePost(tx, id);
    let counted = true;
    if (userId) {
      if (await tx.repo(C.postViewers).findOne({ post_id: id, user_id: userId, day })) counted = false;
      else await tx.repo(C.postViewers).insert({ post_id: id, user_id: userId, day });
    }
    const row = await tx.repo(C.postViews).findOne({ post_id: id, day });
    if (counted) {
      if (row) await tx.repo(C.postViews).update(row.id, { count: row.count + 1 });
      else await tx.repo(C.postViews).insert({ post_id: id, day, count: 1 });
    }
    const total = (await tx.repo(C.postViews).all({ post_id: id })).reduce((n, v) => n + v.count, 0);
    return { counted, viewCount: total };
  });
}
/** Counts one share by a resident (the app sends it once the phone's share sheet was used). */
export async function recordShare(req: FastifyRequest, id: string) {
  await requireCitizen(req);
  const { store, clock } = req.server.deps;
  const day = manilaDate(clock.now());
  return store.run(async (tx) => {
    await livePost(tx, id, await readerOf(req, tx));
    const repo = tx.repo(C.postViews);
    const row = await repo.findOne({ post_id: id, day });
    if (row) await repo.update(row.id, { shares: (row.shares ?? 0) + 1 });
    else await repo.insert({ post_id: id, day, count: 0, shares: 1 });
    return { shares: (await repo.all({ post_id: id })).reduce((n, v) => n + (v.shares ?? 0), 0) };
  });
}
export async function addComment(req: FastifyRequest, id: string, body: string) {
  const { user, account } = await requireCitizen(req);
  const text = body.trim();
  if (text.length < 1) throw new AppError(400, 'VALIDATION_FAILED', 'Write something', { field: 'body' });
  const { store, events } = req.server.deps;
  return store.run(async (tx) => {
    const p = await livePost(tx, id, await readerOf(req, tx));
    if (p.allow_comments === false) throw new AppError(409, 'COMMENTS_OFF', 'Comments are turned off for this post.');
    const c = await tx.repo(C.postComments).insert({
      post_id: id,
      user_id: user.id,
      author_name: fullName(account),
      body: text,
      status: 'Visible',
      moderated_by: null,
      moderated_at: null,
      moderation_reason: null,
    });
    await events.emit(
      tx,
      { type: 'post.commented', entity: 'post', entity_id: id, payload: { comment_id: c.id, user_id: user.id } },
      { actor_user_id: user.id, request_id: req.id },
    );
    return { ...commentDto(c, p), mine: true };
  });
}
/**
 * Staff notice for a new comment (handler of post.commented), to the active staff who can hide comments. One unread
 * notice per post: nothing new for a person who has not read the last one yet.
 */
export async function noticeNewComment(store: DataStore, postId: string, commentId: string) {
  await store.run(async (tx) => {
    const p = await tx.repo(C.posts).get(postId);
    if (!p || p.status !== 'Published') return;
    const staff = await activeStaff(tx, (x) => canOpenSub(x, TAB, subSlug(SUB.posts)) && can(x, TAB, SUB.posts, 'Publish'));
    if (!staff.length) return;
    const link = `/balita/balita-posts/${p.id}`;
    const unread = await tx.repo(C.staffNotices).find({ where: { link, read_at: null }, in: { user_id: staff.map((m) => m.user_id) } });
    const waiting = new Set(unread.map((n) => n.user_id));
    await notifyStaff(
      tx,
      staff.map((m) => m.user_id).filter((id) => !waiting.has(id)),
      {
        category: 'system',
        level: 'info',
        title: `New comments on ${p.title}`,
        detail: 'Open the post to read them. You can reply or hide a comment there.',
        link,
        link_label: 'Open the post',
        key: `comments:${p.id}:${commentId}`,
      },
    );
  });
}
export async function deleteMyComment(req: FastifyRequest, id: string, commentId: string) {
  const { user } = await requireCitizen(req);
  return req.server.deps.store.run(async (tx) => {
    const c = await tx.repo(C.postComments).get(commentId);
    if (!c || c.post_id !== id) throw new AppError(404, 'NOT_FOUND', 'Comment not found');
    if (c.user_id !== user.id) throw new AppError(403, 'NOT_YOURS', 'You can only delete your own comment');
    await tx.repo(C.postComments).delete(c.id);
    return { deleted: true as const };
  });
}

// ---------------------------------------------------------------- posts (staff)
type Counts = { comment_count: number; like_count: number; view_count: number; share_count: number };
/** The post as stored (also the audit snapshot); replies add its counts (staffPostOut, the list). */
const staffPostDto = (p: PostRow) => ({
  id: p.id,
  kind: p.kind,
  title: p.title,
  body: p.body,
  official: p.official,
  author: p.author,
  barangay: p.barangay,
  category: p.category_key,
  media: p.media,
  status: p.status,
  published_at: p.published_at,
  published_by: p.published_by,
  created_by: p.created_by,
  is_sample: p.is_sample,
  created_at: p.created_at,
  updated_at: p.updated_at,
  version: p.version,
  // BL-23, BL-25: the comment switch and the schedule.
  allow_comments: p.allow_comments ?? true,
  scheduled_at: p.scheduled_at ?? null,
  scheduled_by: p.scheduled_by ?? null,
});
const withCounts = (p: PostRow, c: Counts | undefined) => ({
  ...staffPostDto(p),
  ...(c ?? { comment_count: 0, like_count: 0, view_count: 0, share_count: 0 }),
});
/** BL-01: a post with its visible comments, likes and views (every StaffPost reply). */
async function staffPostOut(tx: RepositoryFactory, p: PostRow) {
  return withCounts(p, (await postCounts(tx, [p.id])).get(p.id));
}
type Page = { limit?: number | undefined; cursor?: string | undefined };
/**
 * BL-01: barangay (a name or whole_lgu), kind and category (a key or none) filter the list and the status counts alike;
 * so does the search. `counts` is by status under every other filter (the tabs). `sort=created` (the redesign) orders by
 * the date each row shows: when a post was published, else its last change. The default stays the last change (v1.1).
 */
export async function staffPosts(
  req: FastifyRequest,
  q: { status?: ContentStatus | undefined; q?: string | undefined; sort?: 'updated' | 'created' | undefined } & PostFilters & Page,
) {
  await staffFor(req, SUB.posts, 'View');
  const { store } = req.server.deps;
  const f = await resolveFilters(store, q);
  let rows = (await store.repo(C.posts).all()).filter((r) => matches(r, f));
  if (q.q) {
    const n = q.q.toLowerCase();
    rows = rows.filter((r) => r.title.toLowerCase().includes(n) || r.body.toLowerCase().includes(n));
  }
  const counts = { Draft: 0, Published: 0, Archived: 0 };
  for (const r of rows) counts[r.status]++;
  if (q.status) rows = rows.filter((r) => r.status === q.status);
  const by =
    q.sort === 'created'
      ? (r: PostRow) => (r.status === 'Published' ? (r.published_at ?? r.created_at) : r.updated_at)
      : (r: PostRow) => r.updated_at;
  const page = optionalPageAfterId(
    rows.sort((a, b) => by(b).localeCompare(by(a)) || b.id.localeCompare(a.id)),
    q.cursor,
    q.limit,
  );
  const stats = await postCounts(
    store,
    page.items.map((p) => p.id),
  );
  return { items: page.items.map((p) => withCounts(p, stats.get(p.id))), counts, total: rows.length, next_cursor: page.next_cursor };
}
/** v1.1.3: one post, drafts and archive included (same access as the list). */
export async function staffGetPost(req: FastifyRequest, id: string) {
  await staffFor(req, SUB.posts, 'View');
  const { store } = req.server.deps;
  return staffPostOut(store, await staffPost(store, id));
}
interface PostInput {
  allow_comments?: boolean | undefined;
  kind?: PostRow['kind'] | undefined;
  title?: string | undefined;
  body?: string | undefined;
  official?: string | undefined;
  author?: string | undefined;
  barangay?: string | null | undefined;
  category?: string | null | undefined;
  media?: { file_id: string; type?: PostMedia['type'] | undefined }[] | undefined;
}
/**
 * BE-13 (QA-03 M4), the portal's `officeSource` (balita-data.ts, FE-21): the source a staff member's post defaults to is
 * their role's office when the LGU lists that office (core/roles.ts `listed`, LGU-wide), else the LGU itself. Never a
 * person's name. The Information office is not on the LGU's list, so MIO posts read "Milagros, Masbate LGU".
 */
function officeSource(ctx: StaffContext): string {
  const r = ctx.profile.role_key ? roleByKey(ctx.profile.role_key) : undefined;
  return r && r.listed && r.scope === 'lgu' ? r.office : LGU;
}
/** A source the client sent, trimmed; the signed-in staff member's own name counts as none (BE-13). */
function sentSource(ctx: StaffContext, v: string | undefined): string | undefined {
  const t = v?.trim();
  return t !== undefined && (t === ctx.actor.name.trim() || t === ctx.person.name.trim()) ? undefined : t;
}
async function attachMedia(tx: RepositoryFactory, postId: string, media: NonNullable<PostInput['media']>) {
  const out: PostRow['media'] = [];
  for (const m of media) {
    const f = await attachFile(tx, m.file_id, { entity: 'post', entity_id: postId }, { purposes: ['post_media'], field: 'media' });
    if (f.mime.startsWith('image/')) out.push({ file_id: f.id, type: 'image' });
    else {
      const type = f.mime.startsWith('video/') ? ('video' as const) : ('document' as const);
      out.push({ file_id: f.id, type, name: f.original_name ?? (type === 'video' ? 'Video' : 'Document'), size: f.size });
    }
  }
  return out;
}
export async function createPost(req: FastifyRequest, input: PostInput & { title: string; body: string }) {
  const ctx = await staffFor(req, SUB.posts, 'Write');
  return req.server.deps.store.run(async (tx) => {
    // BE-13: no official sent (or the writer's own name) → their office source; an empty official stays empty (the app
    // then shows the author). No author (empty, or the writer's name) → the official, else the office source.
    const official = sentSource(ctx, input.official) ?? officeSource(ctx);
    const saved = await tx.repo(C.posts).insert({
      kind: input.kind ?? 'Abiso',
      title: input.title.trim(),
      body: input.body.trim(),
      official,
      author: sentSource(ctx, input.author) || official || officeSource(ctx),
      barangay: (await barangayName(tx, input.barangay)) ?? null,
      category_key: (await categoryKey(tx, input.category)) ?? null,
      media: [],
      status: 'Draft',
      published_at: null,
      published_by: null,
      created_by: ctx.actor.name,
      is_sample: false,
      allow_comments: input.allow_comments ?? true,
      scheduled_at: null,
      scheduled_by: null,
    });
    const media = input.media?.length ? await attachMedia(tx, saved.id, input.media) : [];
    const row = media.length ? await tx.repo(C.posts).update(saved.id, { media }) : saved;
    await appendAudit(tx, req, { action: 'post.create', entity: 'post', entity_id: row.id, before: null, after: staffPostDto(row) });
    return staffPostOut(tx, row);
  });
}
async function staffPost(tx: RepositoryFactory, id: string) {
  const p = await tx.repo(C.posts).get(id);
  if (!p) throw new AppError(404, 'NOT_FOUND', `No post "${id}"`);
  return p;
}
/** Drafts need Write; changing a live post needs Publish (it changes what residents see at once). */
export async function updatePost(req: FastifyRequest, id: string, input: PostInput & { expected_version?: number | undefined }) {
  const ctx = await staffFor(req, SUB.posts, 'Write');
  return req.server.deps.store.run(async (tx) => {
    const p = await staffPost(tx, id);
    assertVersion('post', p, input.expected_version);
    if (p.status === 'Archived') throw new AppError(409, 'ARCHIVED', 'An archived post cannot be edited');
    if (p.status === 'Published') assertCan(ctx.person, TAB, SUB.posts, 'Publish');
    const patch: Partial<PostRow> = {};
    for (const k of ['kind', 'title', 'body'] as const)
      if (input[k] !== undefined) (patch as Record<string, unknown>)[k] = typeof input[k] === 'string' ? input[k]!.trim() : input[k];
    // BE-13: the editor's own name becomes their office source; an emptied author falls back to the official, else that.
    if (input.official !== undefined) patch.official = sentSource(ctx, input.official) ?? officeSource(ctx);
    if (input.author !== undefined) patch.author = sentSource(ctx, input.author) || (patch.official ?? p.official) || officeSource(ctx);
    if (input.barangay !== undefined) patch.barangay = (await barangayName(tx, input.barangay)) ?? null;
    if (input.category !== undefined) patch.category_key = (await categoryKey(tx, input.category)) ?? null;
    if (input.media !== undefined) patch.media = await attachMedia(tx, p.id, input.media);
    if (input.allow_comments !== undefined && input.allow_comments !== (p.allow_comments ?? true))
      patch.allow_comments = input.allow_comments;
    // BL-25: an edit by someone without Publish clears the schedule (the Publish holder set it for the text they saw).
    if (p.scheduled_at && Object.keys(patch).length && !can(ctx.person, TAB, SUB.posts, 'Publish')) {
      patch.scheduled_at = null;
      patch.scheduled_by = null;
    }
    const { saved } = await saveChange(tx, req, tx.repo(C.posts), p, patch, {
      meta: p.is_sample ? { is_sample: false } : undefined,
      audit: (saved) => ({ action: 'post.update', entity: 'post', entity_id: p.id, before: staffPostDto(p), after: staffPostDto(saved) }),
    });
    return staffPostOut(tx, saved);
  });
}
export async function setPostStatus(req: FastifyRequest, id: string, to: 'Published' | 'Archived', expectedVersion?: number) {
  const ctx = await staffFor(req, SUB.posts, 'Publish');
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const p = await staffPost(tx, id);
    assertVersion('post', p, expectedVersion);
    if (p.status === to) throw new AppError(409, 'INVALID_TRANSITION', `This post is already ${to}`);
    if (to === 'Published' && p.status !== 'Draft')
      throw new AppError(409, 'INVALID_TRANSITION', 'Only a draft can be published; archived posts stay archived');
    const at = clock.now().toISOString();
    const patch: Partial<PostRow> =
      to === 'Published'
        ? { status: to, published_at: at, published_by: ctx.actor.name, scheduled_at: null, scheduled_by: null }
        : { status: to, ...(p.scheduled_at ? { scheduled_at: null, scheduled_by: null } : {}) };
    const saved = await tx.repo(C.posts).update(p.id, patch, p.version);
    await appendAudit(tx, req, {
      action: to === 'Published' ? 'post.publish' : 'post.archive',
      entity: 'post',
      entity_id: p.id,
      before: { title: p.title, status: p.status },
      after: { title: p.title, status: to },
    });
    if (to === 'Published')
      await events.emit(
        tx,
        { type: 'post.published', entity: 'post', entity_id: p.id, payload: publishedPayload(p) },
        { actor_user_id: ctx.user.id, request_id: req.id },
      );
    return staffPostOut(tx, saved);
  });
}
/** The post.published event: what the notification needs (BL-34: "{kind}: {title}" and the first 90 characters). */
const publishedPayload = (p: Pick<PostRow, 'title' | 'kind' | 'barangay' | 'body'>) => ({
  title: p.title,
  kind: p.kind,
  barangay: p.barangay,
  body: p.body,
});
/** BL-34 (Q-74): the notification for a published post. Older events without `body` fall back to the title alone. */
export function balitaNotice(payload: Record<string, unknown>) {
  const title = String(payload['title'] ?? '');
  const kind = typeof payload['kind'] === 'string' ? payload['kind'] : null;
  const text = typeof payload['body'] === 'string' ? [...payload['body'].replace(/\s+/g, ' ').trim()].slice(0, 90).join('') : title;
  return { title: kind ? `${kind}: ${title}` : title, body: text };
}

// ---------------------------------------------------------------- BL-25 scheduling
const SCHEDULE_MIN_MS = 10 * 60_000;
const SCHEDULE_MAX_MS = 90 * 86_400_000;
/** Publish holders set a draft to publish at a time 10 minutes to 90 days ahead. */
export async function schedulePost(req: FastifyRequest, id: string, at: string, expectedVersion?: number) {
  const ctx = await staffFor(req, SUB.posts, 'Publish');
  const { store, clock } = req.server.deps;
  const when = Date.parse(at),
    now = clock.now().getTime();
  if (!Number.isFinite(when)) throw new AppError(400, 'VALIDATION_FAILED', 'Give a date and time', { field: 'at' });
  if (when < now + SCHEDULE_MIN_MS)
    throw new AppError(400, 'SCHEDULE_TOO_SOON', 'Schedule it at least 10 minutes from now', { field: 'at', min_minutes: 10 });
  if (when > now + SCHEDULE_MAX_MS)
    throw new AppError(400, 'SCHEDULE_TOO_FAR', 'Schedule it at most 90 days ahead', { field: 'at', max_days: 90 });
  return store.run(async (tx) => {
    const p = await staffPost(tx, id);
    assertVersion('post', p, expectedVersion);
    if (p.status !== 'Draft') throw new AppError(409, 'NOT_DRAFT', 'Only a draft can be scheduled');
    const iso = new Date(when).toISOString();
    if (p.scheduled_at === iso) {
      markNoChange(req);
      return staffPostOut(tx, p);
    }
    const saved = await tx.repo(C.posts).update(p.id, { scheduled_at: iso, scheduled_by: ctx.actor.name }, p.version);
    await appendAudit(tx, req, {
      action: 'post.schedule',
      entity: 'post',
      entity_id: p.id,
      before: { title: p.title, scheduled_at: p.scheduled_at ?? null },
      after: { title: p.title, scheduled_at: iso, scheduled_by: ctx.actor.name },
    });
    return staffPostOut(tx, saved);
  });
}
export async function unschedulePost(req: FastifyRequest, id: string, expectedVersion?: number) {
  await staffFor(req, SUB.posts, 'Publish');
  return req.server.deps.store.run(async (tx) => {
    const p = await staffPost(tx, id);
    assertVersion('post', p, expectedVersion);
    if (!p.scheduled_at) throw new AppError(409, 'NOT_SCHEDULED', 'This post is not scheduled');
    const saved = await tx.repo(C.posts).update(p.id, { scheduled_at: null, scheduled_by: null }, p.version);
    await appendAudit(tx, req, {
      action: 'post.unschedule',
      entity: 'post',
      entity_id: p.id,
      before: { title: p.title, scheduled_at: p.scheduled_at },
      after: { title: p.title, scheduled_at: null },
    });
    return staffPostOut(tx, saved);
  });
}
/**
 * Job (every minute): publishes each draft whose time has come, with published_at = its scheduled time and
 * published_by = who scheduled it, emits post.published then (so the notifications go out at that time), and leaves a
 * system audit row. Each post is its own unit of work.
 */
export async function publishDuePosts(deps: Pick<FastifyRequest['server']['deps'], 'store' | 'clock' | 'events'>): Promise<number> {
  const { store, clock, events } = deps;
  const now = clock.now().getTime();
  const due = (await store.repo(C.posts).all({ status: 'Draft' })).filter((p) => p.scheduled_at && Date.parse(p.scheduled_at) <= now);
  let n = 0;
  for (const d of due) {
    await store.run(async (tx) => {
      const p = await tx.repo(C.posts).get(d.id);
      if (!p || p.status !== 'Draft' || !p.scheduled_at || Date.parse(p.scheduled_at) > now) return;
      const saved = await tx.repo(C.posts).update(
        p.id,
        {
          status: 'Published',
          published_at: p.scheduled_at,
          published_by: p.scheduled_by ?? 'Scheduled',
          scheduled_at: null,
          scheduled_by: null,
        },
        p.version,
      );
      await tx.repo(C.auditLog).insert({
        actor_user_id: null,
        actor_person_id: null,
        actor_name: 'system',
        viewing_as_person_id: null,
        viewing_as_name: null,
        action: 'post.publish_scheduled',
        entity: 'post',
        entity_id: p.id,
        before: { title: p.title, status: 'Draft', scheduled_at: p.scheduled_at },
        after: { title: p.title, status: 'Published', published_at: saved.published_at, published_by: saved.published_by },
        request_id: null,
        ip: null,
      });
      await events.emit(
        tx,
        { type: 'post.published', entity: 'post', entity_id: p.id, payload: publishedPayload(p) },
        { actor_user_id: null, request_id: null },
      );
      n++;
    });
  }
  return n;
}

export async function deletePost(req: FastifyRequest, id: string, expectedVersion?: number) {
  await staffFor(req, SUB.posts, 'Write');
  return req.server.deps.store.run(async (tx) => {
    const p = await staffPost(tx, id);
    assertVersion('post', p, expectedVersion);
    if (p.status !== 'Draft') throw new AppError(409, 'NOT_DRAFT', 'Only a draft can be deleted; archive a published post');
    await tx.repo(C.posts).delete(p.id);
    for (const m of p.media) await tx.repo(C.files).update(m.file_id, { attached_to: null });
    await appendAudit(tx, req, { action: 'post.delete', entity: 'post', entity_id: p.id, before: staffPostDto(p), after: null });
    return { deleted: true as const };
  });
}

// ---------------------------------------------------------------- comments moderation
const staffReplyDto = (r: PostCommentReply) => ({
  id: r.id,
  body: r.body,
  by: r.by_name,
  at: r.at,
  edited_by: r.edited_by,
  edited_at: r.edited_at,
});
const staffCommentDto = (c: PostCommentRow, title: string) => ({
  id: c.id,
  post_id: c.post_id,
  post_title: title,
  author: c.author_name,
  body: c.body,
  status: c.status,
  created_at: c.created_at,
  moderated_by: c.moderated_by,
  moderated_at: c.moderated_at,
  moderation_reason: c.moderation_reason,
  version: c.version,
  by_lgu: c.by_lgu ?? false,
  edited_by: c.edited_by ?? null,
  edited_at: c.edited_at ?? null,
  reply: repliesOf(c).map(staffReplyDto)[0] ?? null,
  replies: repliesOf(c).map(staffReplyDto),
});
/**
 * BL-03: newest first by (created_at, id). With `limit` it pages with a keyset cursor, so comments arriving meanwhile
 * never shift a page; without it every comment is returned, as before. `since` keeps comments created at or after it.
 * Each item carries its post's status.
 */
export async function staffComments(
  req: FastifyRequest,
  q: { status?: PostCommentRow['status'] | undefined; post_id?: string | undefined; since?: string | undefined } & Page,
) {
  await staffFor(req, SUB.posts, 'View');
  const { store } = req.server.deps;
  let rows = await store.repo(C.postComments).all();
  if (q.status) rows = rows.filter((c) => c.status === q.status);
  if (q.post_id) rows = rows.filter((c) => c.post_id === q.post_id);
  if (q.since) {
    const s = Date.parse(q.since);
    rows = rows.filter((c) => Date.parse(c.created_at) >= s);
  }
  const posts = new Map((await store.repo(C.posts).all()).map((p) => [p.id, p]));
  const out = (c: PostCommentRow) => ({
    ...staffCommentDto(c, posts.get(c.post_id)?.title ?? ''),
    post_status: posts.get(c.post_id)?.status ?? null,
  });
  if (q.limit === undefined)
    return {
      items: rows.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id)).map(out),
      next_cursor: null,
      total: rows.length,
    };
  const pg = page(rows, (c) => c.created_at, q.cursor, q.limit);
  return { items: pg.items.map(out), next_cursor: pg.next_cursor, total: rows.length };
}
export async function moderateComment(req: FastifyRequest, id: string, body: { action: 'hide' | 'restore'; reason?: string | undefined }) {
  const ctx = await staffFor(req, SUB.posts, 'Publish');
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const c = await tx.repo(C.postComments).get(id);
    if (!c) throw new AppError(404, 'NOT_FOUND', `No comment "${id}"`);
    const to = body.action === 'hide' ? 'Hidden' : 'Visible';
    if (c.status === to) throw new AppError(409, 'INVALID_TRANSITION', `This comment is already ${to}`);
    const reason = body.reason?.trim() || null;
    if (to === 'Hidden' && (!reason || reason.length < 5))
      throw new AppError(400, 'REASON_REQUIRED', 'Say why the comment is hidden (at least 5 characters)', { field: 'reason' });
    const saved = await tx
      .repo(C.postComments)
      .update(
        c.id,
        { status: to, moderated_by: ctx.actor.name, moderated_at: clock.now().toISOString(), moderation_reason: reason },
        c.version,
      );
    const post_title = (await tx.repo(C.posts).get(c.post_id))?.title ?? '';
    await appendAudit(tx, req, {
      action: `comment.${body.action}`,
      entity: 'post_comment',
      entity_id: c.id,
      before: { post_title, status: c.status },
      after: { post_title, status: to, reason },
    });
    return staffCommentDto(saved, post_title);
  });
}

/** Characters of the reply printed in the resident's notice. */
const REPLY_NOTICE_CHARS = 120;
const cut = (text: string, max: number) => {
  const chars = [...text.replace(/\s+/g, ' ')];
  return chars.length <= max
    ? chars.join('')
    : `${chars
        .slice(0, max - 1)
        .join('')
        .trimEnd()}…`;
};
async function commentFor(tx: RepositoryFactory, id: string, expected: number) {
  const c = await tx.repo(C.postComments).get(id);
  if (!c) throw new AppError(404, 'NOT_FOUND', `No comment "${id}"`);
  assertVersion('post_comment', c, expected);
  return { c, post: await tx.repo(C.posts).get(c.post_id) };
}
/** The replies as stored: `reply` stays the first one, for readers that know only that. */
const withReplies = (replies: PostCommentReply[]) => ({ replies, reply: replies[0] ?? null });
const replyIn = (c: PostCommentRow, replyId: string) => {
  const r = repliesOf(c).find((x) => x.id === replyId);
  if (!r) throw new AppError(404, 'NOT_FOUND', 'This comment has no such reply');
  return r;
};
function assertAnswerable(c: PostCommentRow, post: PostRow | null) {
  if (c.status === 'Hidden') throw new AppError(409, 'COMMENT_HIDDEN', 'Restore the comment before you reply.');
  if (post?.status !== 'Published')
    throw new AppError(409, 'POST_NOT_PUBLISHED', 'This post is not in the app, so its comments cannot be answered.');
}
interface ReplyInput {
  body: string;
  expected_version: number;
}
type ReplyStep = { c: PostCommentRow; post: PostRow | null; ctx: StaffContext };

/**
 * B14, Kim 26 Dec 2026: one more reply by the LGU under a comment. Residents see it from the post's source. The author of
 * the comment hears of each new reply, whatever their Balita switch says: it answers them. The first reply keeps one
 * dedupe key, so a reply written again after it was removed tells nobody twice. Nobody is told when their account is
 * closed, and staff are not told of answers to the LGU's own comment.
 */
async function writeReply(tx: RepositoryFactory, req: FastifyRequest, { c, post, ctx }: ReplyStep, body: string) {
  const { clock, ids, notifier } = req.server.deps;
  assertAnswerable(c, post);
  const post_title = post?.title ?? '';
  const before = repliesOf(c);
  const reply: PostCommentReply = {
    id: ids.uuid(),
    body,
    by_user_id: ctx.user.id,
    by_name: ctx.actor.name,
    at: clock.now().toISOString(),
    edited_by_user_id: null,
    edited_by: null,
    edited_at: null,
  };
  const saved = await tx.repo(C.postComments).update(c.id, withReplies([...before, reply]), c.version);
  await appendAudit(tx, req, {
    action: 'comment.reply',
    entity: 'post_comment',
    entity_id: c.id,
    before: { post_title, reply: null },
    after: { post_title, reply: reply.body },
  });
  const author = c.by_lgu ? null : await tx.repo(C.users).get(c.user_id);
  if (author && !author.disabled_at)
    await notifier.notify(tx, {
      user_id: c.user_id,
      category: 'balita',
      kind: 'post.comment_replied',
      level: 'info',
      title: 'The LGU replied to your comment',
      body: `${post_title}: ${cut(reply.body, REPLY_NOTICE_CHARS)}`,
      deep_link: `milagros://balita/${c.post_id}`,
      data: { post_id: c.post_id, comment_id: c.id },
      dedupe_key: before.length ? `comment-reply:${c.id}:${reply.id}` : `comment-reply:${c.id}`,
      requested: true,
    });
  return staffCommentDto(saved, post_title);
}
async function changeReply(tx: RepositoryFactory, req: FastifyRequest, { c, post, ctx }: ReplyStep, old: PostCommentReply, body: string) {
  assertAnswerable(c, post);
  const post_title = post?.title ?? '';
  if (old.body === body) {
    markNoChange(req);
    return staffCommentDto(c, post_title);
  }
  const reply: PostCommentReply = {
    ...old,
    body,
    edited_by_user_id: ctx.user.id,
    edited_by: ctx.actor.name,
    edited_at: req.server.deps.clock.now().toISOString(),
  };
  const all = repliesOf(c).map((r) => (r.id === old.id ? reply : r));
  const saved = await tx.repo(C.postComments).update(c.id, withReplies(all), c.version);
  await appendAudit(tx, req, {
    action: 'comment.reply_update',
    entity: 'post_comment',
    entity_id: c.id,
    before: { post_title, reply: old.body },
    after: { post_title, reply: body },
  });
  return staffCommentDto(saved, post_title);
}
async function dropReply(tx: RepositoryFactory, req: FastifyRequest, c: PostCommentRow, post: PostRow | null, old: PostCommentReply) {
  const post_title = post?.title ?? '';
  const left = repliesOf(c).filter((r) => r.id !== old.id);
  const saved = await tx.repo(C.postComments).update(c.id, withReplies(left), c.version);
  await appendAudit(tx, req, {
    action: 'comment.reply_remove',
    entity: 'post_comment',
    entity_id: c.id,
    before: { post_title, reply: old.body },
    after: { post_title, reply: null },
  });
  return staffCommentDto(saved, post_title);
}
export async function addReply(req: FastifyRequest, id: string, input: ReplyInput) {
  const ctx = await staffFor(req, SUB.posts, 'Publish');
  return req.server.deps.store.run(async (tx) =>
    writeReply(tx, req, { ...(await commentFor(tx, id, input.expected_version)), ctx }, input.body),
  );
}
export async function editReply(req: FastifyRequest, id: string, replyId: string, input: ReplyInput) {
  const ctx = await staffFor(req, SUB.posts, 'Publish');
  return req.server.deps.store.run(async (tx) => {
    const at = await commentFor(tx, id, input.expected_version);
    return changeReply(tx, req, { ...at, ctx }, replyIn(at.c, replyId), input.body);
  });
}
/** Takes one reply out of the app; the comment stays. Also on a hidden comment, or when the post is no longer live. */
export async function removeReply(req: FastifyRequest, id: string, replyId: string, expectedVersion: number) {
  await staffFor(req, SUB.posts, 'Publish');
  return req.server.deps.store.run(async (tx) => {
    const { c, post } = await commentFor(tx, id, expectedVersion);
    return dropReply(tx, req, c, post, replyIn(c, replyId));
  });
}
/** B14: the routes from when a comment had one reply: they write, edit and remove the first. */
export async function replyToComment(req: FastifyRequest, id: string, input: ReplyInput) {
  const ctx = await staffFor(req, SUB.posts, 'Publish');
  return req.server.deps.store.run(async (tx) => {
    const at = await commentFor(tx, id, input.expected_version);
    const first = repliesOf(at.c)[0];
    return first ? changeReply(tx, req, { ...at, ctx }, first, input.body) : writeReply(tx, req, { ...at, ctx }, input.body);
  });
}
export async function removeCommentReply(req: FastifyRequest, id: string, expectedVersion: number) {
  await staffFor(req, SUB.posts, 'Publish');
  return req.server.deps.store.run(async (tx) => {
    const { c, post } = await commentFor(tx, id, expectedVersion);
    const first = repliesOf(c)[0];
    if (!first) throw new AppError(409, 'NO_REPLY', 'This comment has no reply');
    return dropReply(tx, req, c, post, first);
  });
}

// The LGU's own comments on its posts (Kim, 26 Dec 2026).
export async function addLguComment(req: FastifyRequest, postId: string, body: string) {
  const ctx = await staffFor(req, SUB.posts, 'Publish');
  return req.server.deps.store.run(async (tx) => {
    const p = await staffPost(tx, postId);
    if (p.status !== 'Published') throw new AppError(409, 'POST_NOT_PUBLISHED', 'This post is not in the app, so it takes no comments.');
    if (p.allow_comments === false) throw new AppError(409, 'COMMENTS_OFF', 'Comments are turned off for this post.');
    const c = await tx.repo(C.postComments).insert({
      post_id: p.id,
      user_id: ctx.user.id,
      author_name: ctx.actor.name,
      body,
      status: 'Visible',
      moderated_by: null,
      moderated_at: null,
      moderation_reason: null,
      by_lgu: true,
    });
    await appendAudit(tx, req, {
      action: 'comment.create',
      entity: 'post_comment',
      entity_id: c.id,
      before: null,
      after: { post_title: p.title, body },
    });
    return staffCommentDto(c, p.title);
  });
}
async function lguComment(tx: RepositoryFactory, id: string, expected: number) {
  const at = await commentFor(tx, id, expected);
  if (!at.c.by_lgu)
    throw new AppError(409, 'NOT_LGU_COMMENT', "Only the LGU's own comment can be changed or removed. Hide a resident's comment instead.");
  return at;
}
export async function editLguComment(req: FastifyRequest, id: string, input: ReplyInput) {
  const ctx = await staffFor(req, SUB.posts, 'Publish');
  return req.server.deps.store.run(async (tx) => {
    const { c, post } = await lguComment(tx, id, input.expected_version);
    const post_title = post?.title ?? '';
    if (c.body === input.body) {
      markNoChange(req);
      return staffCommentDto(c, post_title);
    }
    const saved = await tx
      .repo(C.postComments)
      .update(c.id, { body: input.body, edited_by: ctx.actor.name, edited_at: req.server.deps.clock.now().toISOString() }, c.version);
    await appendAudit(tx, req, {
      action: 'comment.update',
      entity: 'post_comment',
      entity_id: c.id,
      before: { post_title, body: c.body },
      after: { post_title, body: input.body },
    });
    return staffCommentDto(saved, post_title);
  });
}
export async function removeLguComment(req: FastifyRequest, id: string, expectedVersion: number) {
  await staffFor(req, SUB.posts, 'Publish');
  return req.server.deps.store.run(async (tx) => {
    const { c, post } = await lguComment(tx, id, expectedVersion);
    await tx.repo(C.postComments).delete(c.id);
    await appendAudit(tx, req, {
      action: 'comment.remove',
      entity: 'post_comment',
      entity_id: c.id,
      before: { post_title: post?.title ?? '', body: c.body },
      after: null,
    });
    return { deleted: true as const };
  });
}

// ---------------------------------------------------------------- events
function eventPhase(e: EventRow, today: string) {
  return (e.ends_on ?? e.starts_on) >= today;
}
/** The event's date in words, always from its dates ("24–26 Dec 2026"); a stored `date_label` may be older than them. */
const eventDate = (e: Pick<EventRow, 'starts_on' | 'ends_on'>) => formatDateRange(e.starts_on, e.ends_on);
/** "24–26 Dec 2026, 8:00 AM, Municipal gym": when and where, for alerts; empty parts are left out. */
const eventWhen = (e: Pick<EventRow, 'starts_on' | 'ends_on' | 'time_label' | 'venue'>) =>
  [eventDate(e), e.time_label, e.venue]
    .map((s) => s.trim())
    .filter(Boolean)
    .join(', ');
/** The app's `EventItem` keys (models/announcement.dart), plus interest state. */
function publicEventDto(req: FastifyRequest, e: EventRow, today: string, interested: number, mine: boolean) {
  return {
    id: e.id,
    title: e.title,
    date: eventDate(e),
    time: e.time_label,
    venue: e.venue,
    imagePath: e.image_file_id ? mediaUrl(req, e.image_file_id) : null,
    category: e.category_key,
    summary: e.summary,
    agenda: e.agenda,
    whereNote: e.where_note,
    endedDetail: eventPhase(e, today) ? null : e.ended_detail,
    upcoming: eventPhase(e, today),
    isFree: e.is_free,
    barangay: e.barangay,
    startsOn: e.starts_on,
    endsOn: e.ends_on,
    sample: e.is_sample,
    interestedCount: interested,
    interested: mine,
  };
}
async function eventCounts(store: RepositoryFactory, userId: string | null) {
  const all = await store.repo(C.eventInterests).all();
  const counts = new Map<string, number>();
  const mine = new Set<string>();
  for (const i of all) {
    counts.set(i.event_id, (counts.get(i.event_id) ?? 0) + 1);
    if (i.user_id === userId) mine.add(i.event_id);
  }
  return { counts, mine };
}
function weekBounds(today: string): [string, string] {
  const d = new Date(`${today}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  const mon = new Date(d.getTime() - dow * 86_400_000);
  return [mon.toISOString().slice(0, 10), new Date(mon.getTime() + 6 * 86_400_000).toISOString().slice(0, 10)];
}
export async function listEvents(
  req: FastifyRequest,
  q: {
    when?: 'upcoming' | 'past' | 'week' | undefined;
    category?: string | undefined;
    barangay?: string | undefined;
    interested?: boolean | undefined;
  },
) {
  const { store, clock } = req.server.deps;
  const today = manilaDate(clock.now());
  const userId = viewer(req);
  let rows = await store.repo(C.calendarEvents).all({ status: 'Published' });
  if (q.when === 'upcoming') rows = rows.filter((e) => eventPhase(e, today));
  if (q.when === 'past') rows = rows.filter((e) => !eventPhase(e, today));
  if (q.when === 'week') {
    const [a, b] = weekBounds(today);
    rows = rows.filter((e) => e.starts_on <= b && (e.ends_on ?? e.starts_on) >= a);
  }
  if (q.category) {
    const k = await categoryKey(store, q.category);
    rows = rows.filter((e) => e.category_key === k);
  }
  if (q.barangay) {
    const b = await barangayName(store, q.barangay);
    rows = rows.filter((e) => e.barangay === null || e.barangay === b);
  }
  const { counts, mine } = await eventCounts(store, userId);
  if (q.interested) {
    if (!userId) throw new AppError(401, 'UNAUTHORIZED', 'Sign in to see your events');
    rows = rows.filter((e) => mine.has(e.id));
  }
  // Upcoming soonest first, then past most recent first.
  const up = rows.filter((e) => eventPhase(e, today)).sort((a, b) => a.starts_on.localeCompare(b.starts_on));
  const past = rows.filter((e) => !eventPhase(e, today)).sort((a, b) => b.starts_on.localeCompare(a.starts_on));
  return { items: [...up, ...past].map((e) => publicEventDto(req, e, today, counts.get(e.id) ?? 0, mine.has(e.id))) };
}
async function liveEvent(tx: RepositoryFactory, id: string) {
  const e = await tx.repo(C.calendarEvents).get(id);
  if (!e || e.status !== 'Published') throw new AppError(404, 'NOT_FOUND', 'Event not found');
  return e;
}
export async function getEvent(req: FastifyRequest, id: string) {
  const { store, clock } = req.server.deps;
  const e = await liveEvent(store, id);
  const { counts, mine } = await eventCounts(store, viewer(req));
  return publicEventDto(req, e, manilaDate(clock.now()), counts.get(e.id) ?? 0, mine.has(e.id));
}
export async function setInterest(req: FastifyRequest, id: string, on: boolean) {
  const { user } = await requireCitizen(req);
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const e = await liveEvent(tx, id);
    if (on && !eventPhase(e, manilaDate(clock.now()))) throw new AppError(409, 'EVENT_ENDED', 'This event has ended');
    const repo = tx.repo(C.eventInterests);
    const have = await repo.findOne({ event_id: id, user_id: user.id });
    if (on && !have) await repo.insert({ event_id: id, user_id: user.id });
    if (!on && have) await repo.delete(have.id);
    return { interested: on, interestedCount: await repo.count({ event_id: id }) };
  });
}

const staffEventDto = (e: EventRow) => ({
  id: e.id,
  title: e.title,
  starts_on: e.starts_on,
  ends_on: e.ends_on,
  date_label: eventDate(e),
  time_label: e.time_label,
  venue: e.venue,
  where_note: e.where_note,
  category: e.category_key,
  summary: e.summary,
  agenda: e.agenda,
  image_file_id: e.image_file_id,
  barangay: e.barangay,
  is_free: e.is_free,
  ended_detail: e.ended_detail,
  status: e.status,
  published_at: e.published_at,
  published_by: e.published_by,
  created_by: e.created_by,
  is_sample: e.is_sample,
  created_at: e.created_at,
  updated_at: e.updated_at,
  version: e.version,
});
interface EventInput {
  title?: string | undefined;
  starts_on?: string | undefined;
  ends_on?: string | null | undefined;
  time_label?: string | undefined;
  venue?: string | undefined;
  where_note?: string | null | undefined;
  category?: string | null | undefined;
  summary?: string | null | undefined;
  agenda?: string[] | undefined;
  image_file_id?: string | null | undefined;
  barangay?: string | null | undefined;
  is_free?: boolean | undefined;
  ended_detail?: string | null | undefined;
}
function checkDates(e: Pick<EventRow, 'starts_on' | 'ends_on'>) {
  if (e.ends_on && e.ends_on < e.starts_on) {
    const message = 'The end date is before the start date. Check the dates.';
    throw new AppError(400, 'VALIDATION_FAILED', message, [{ path: '/ends_on', message }]);
  }
}
/** `q` finds words in the title or the venue. */
export async function staffEvents(req: FastifyRequest, q: { status?: ContentStatus | undefined; q?: string | undefined } & Page) {
  await staffFor(req, SUB.events, 'View');
  const { store } = req.server.deps;
  let rows = await store.repo(C.calendarEvents).all();
  if (q.status) rows = rows.filter((e) => e.status === q.status);
  const text = q.q?.trim().toLowerCase();
  if (text) rows = rows.filter((e) => `${e.title}\n${e.venue}`.toLowerCase().includes(text));
  const { counts } = await eventCounts(store, null);
  const page = optionalPageAfterId(
    rows.sort((a, b) => b.starts_on.localeCompare(a.starts_on) || b.id.localeCompare(a.id)),
    q.cursor,
    q.limit,
  );
  return { items: page.items.map((e) => ({ ...staffEventDto(e), interested: counts.get(e.id) ?? 0 })), next_cursor: page.next_cursor };
}
/** v1.1.3: one event, drafts and archive included (same access as the list). */
export async function staffGetEvent(req: FastifyRequest, id: string) {
  await staffFor(req, SUB.events, 'View');
  const { store } = req.server.deps;
  const e = await staffEvent(store, id);
  const { counts } = await eventCounts(store, null);
  return { ...staffEventDto(e), interested: counts.get(e.id) ?? 0 };
}
export async function createEvent(req: FastifyRequest, input: EventInput & { title: string; starts_on: string; venue: string }) {
  const ctx = await staffFor(req, SUB.events, 'Write');
  return req.server.deps.store.run(async (tx) => {
    const row: NewRow<EventRow> = {
      title: input.title.trim(),
      starts_on: input.starts_on,
      ends_on: input.ends_on ?? null,
      date_label: eventDate({ starts_on: input.starts_on, ends_on: input.ends_on ?? null }),
      time_label: input.time_label?.trim() || 'Whole day',
      venue: input.venue.trim(),
      where_note: input.where_note ?? null,
      category_key: (await categoryKey(tx, input.category)) ?? null,
      summary: input.summary ?? null,
      agenda: input.agenda ?? [],
      image_file_id: null,
      barangay: (await barangayName(tx, input.barangay)) ?? null,
      is_free: input.is_free ?? true,
      ended_detail: input.ended_detail ?? null,
      status: 'Draft',
      published_at: null,
      published_by: null,
      created_by: ctx.actor.name,
      is_sample: false,
    };
    checkDates(row);
    let saved = await tx.repo(C.calendarEvents).insert(row);
    if (input.image_file_id) {
      await attachFile(
        tx,
        input.image_file_id,
        { entity: 'event', entity_id: saved.id },
        { purposes: ['post_media'], field: 'image_file_id' },
      );
      saved = await tx.repo(C.calendarEvents).update(saved.id, { image_file_id: input.image_file_id });
    }
    await appendAudit(tx, req, { action: 'event.create', entity: 'event', entity_id: saved.id, before: null, after: staffEventDto(saved) });
    return staffEventDto(saved);
  });
}
async function staffEvent(tx: RepositoryFactory, id: string) {
  const e = await tx.repo(C.calendarEvents).get(id);
  if (!e) throw new AppError(404, 'NOT_FOUND', `No event "${id}"`);
  return e;
}
/** Date, time or place: what an Interested resident is told about (contract content-11). */
const movedEvent = (a: EventRow, b: EventRow) => eventWhen(a) !== eventWhen(b);
export async function updateEvent(req: FastifyRequest, id: string, input: EventInput & { expected_version?: number | undefined }) {
  const ctx = await staffFor(req, SUB.events, 'Write');
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const e = await staffEvent(tx, id);
    assertVersion('event', e, input.expected_version);
    if (e.status === 'Archived') throw new AppError(409, 'ARCHIVED', 'An archived event cannot be edited');
    if (e.status === 'Published') assertCan(ctx.person, TAB, SUB.events, 'Publish');
    const patch: Partial<EventRow> = {};
    for (const k of [
      'title',
      'starts_on',
      'ends_on',
      'time_label',
      'venue',
      'where_note',
      'summary',
      'agenda',
      'is_free',
      'ended_detail',
    ] as const) {
      if (input[k] !== undefined) (patch as Record<string, unknown>)[k] = input[k];
    }
    if (input.category !== undefined) patch.category_key = (await categoryKey(tx, input.category)) ?? null;
    if (input.barangay !== undefined) patch.barangay = (await barangayName(tx, input.barangay)) ?? null;
    if (input.image_file_id !== undefined) {
      if (input.image_file_id)
        await attachFile(
          tx,
          input.image_file_id,
          { entity: 'event', entity_id: e.id },
          { purposes: ['post_media'], field: 'image_file_id' },
        );
      patch.image_file_id = input.image_file_id;
    }
    const next = { ...e, ...patch };
    checkDates(next);
    const { saved, changed } = await saveChange(tx, req, tx.repo(C.calendarEvents), e, patch, {
      meta: { date_label: eventDate(next), ...(e.is_sample ? { is_sample: false } : {}) },
      audit: (saved) => ({
        action: 'event.update',
        entity: 'event',
        entity_id: e.id,
        before: staffEventDto(e),
        after: staffEventDto(saved),
      }),
    });
    if (changed && saved.status === 'Published' && eventPhase(saved, manilaDate(clock.now())) && movedEvent(e, saved))
      await events.emit(
        tx,
        {
          type: 'event.changed',
          entity: 'event',
          entity_id: e.id,
          payload: { title: 'Event changed', body: `${saved.title} is now on ${eventWhen(saved)}.` },
        },
        { actor_user_id: ctx.user.id, request_id: req.id },
      );
    return staffEventDto(saved);
  });
}
export async function setEventStatus(req: FastifyRequest, id: string, to: 'Published' | 'Archived', expectedVersion?: number) {
  const ctx = await staffFor(req, SUB.events, 'Publish');
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const e = await staffEvent(tx, id);
    assertVersion('event', e, expectedVersion);
    if (e.status === to) throw new AppError(409, 'INVALID_TRANSITION', `This event is already ${to}`);
    if (to === 'Published' && e.status !== 'Draft') throw new AppError(409, 'INVALID_TRANSITION', 'Only a draft can be published');
    const patch: Partial<EventRow> =
      to === 'Published' ? { status: to, published_at: clock.now().toISOString(), published_by: ctx.actor.name } : { status: to };
    const saved = await tx.repo(C.calendarEvents).update(e.id, patch, e.version);
    await appendAudit(tx, req, {
      action: to === 'Published' ? 'event.publish' : 'event.archive',
      entity: 'event',
      entity_id: e.id,
      before: { title: e.title, status: e.status },
      after: { title: e.title, status: to },
    });
    if (to === 'Published')
      await events.emit(
        tx,
        {
          type: 'event.published',
          entity: 'event',
          entity_id: e.id,
          payload: { title: e.title, starts_on: e.starts_on, barangay: e.barangay, when: eventWhen(e) },
        },
        { actor_user_id: ctx.user.id, request_id: req.id },
      );
    else if (e.status === 'Published' && eventPhase(e, manilaDate(clock.now())))
      await events.emit(
        tx,
        {
          type: 'event.removed',
          entity: 'event',
          entity_id: e.id,
          payload: { title: 'Event removed', body: `${e.title} is no longer in Events. Please check with the office before you go.` },
        },
        { actor_user_id: ctx.user.id, request_id: req.id },
      );
    return staffEventDto(saved);
  });
}
export async function deleteEvent(req: FastifyRequest, id: string, expectedVersion?: number) {
  await staffFor(req, SUB.events, 'Write');
  return req.server.deps.store.run(async (tx) => {
    const e = await staffEvent(tx, id);
    assertVersion('event', e, expectedVersion);
    if (e.status !== 'Draft') throw new AppError(409, 'NOT_DRAFT', 'Only a draft can be deleted; archive a published event');
    await tx.repo(C.calendarEvents).delete(e.id);
    if (e.image_file_id) await tx.repo(C.files).update(e.image_file_id, { attached_to: null });
    await appendAudit(tx, req, { action: 'event.delete', entity: 'event', entity_id: e.id, before: staffEventDto(e), after: null });
    return { deleted: true as const };
  });
}

// ---------------------------------------------------------------- seed
/** Portal "Categories & tags" (the app's "Fiesta" events map to Festival). */
const CATEGORY_SEED: NewRow<PostCategoryRow>[] = [
  { key: 'notice', name: 'Notice', used_for: 'Abiso and office announcements', status: 'Active', sort: 0 },
  { key: 'festival', name: 'Festival', used_for: 'Pagdangan and fiesta events', status: 'Active', sort: 1 },
  { key: 'community', name: 'Community', used_for: 'Bazaars, clean-ups, gatherings', status: 'Active', sort: 2 },
  { key: 'health', name: 'Health', used_for: 'Screenings and nutrition', status: 'Active', sort: 3 },
  { key: 'environment', name: 'Environment', used_for: 'Coastal cleanup, Palit Basura', status: 'Active', sort: 4 },
  { key: 'faith', name: 'Faith', used_for: 'Parish feasts', status: 'Active', sort: 5 },
];
const samplePost = (
  title: string,
  kind: PostRow['kind'],
  body: string,
  category: string,
  published_at: string,
  extra: Partial<PostRow> = {},
): NewRow<PostRow> => ({
  kind,
  title,
  body,
  official: LGU,
  author: LGU,
  barangay: null,
  category_key: category,
  media: [],
  status: 'Published',
  published_at,
  published_by: 'Seed',
  created_by: 'Seed',
  is_sample: true,
  ...extra,
});
/** Sample posts from the app's mock_catalog.dart (titles as there; bodies shortened). */
const POST_SEED: NewRow<PostRow>[] = [
  samplePost(
    'New LGU Milagros ambulance for residents',
    'Abiso',
    'Joint project of the Municipal Mayor with community partners.',
    'notice',
    '2026-09-28T01:00:00.000Z',
  ),
  samplePost(
    'LGU Milagros joins the International Coastal Cleanup 2026',
    'Abiso',
    'Volunteers cleaned the Poblacion East and West coast.',
    'environment',
    '2026-09-20T01:00:00.000Z',
  ),
  samplePost(
    'Milagros Fiesta Bazaar, bukas na!',
    'Programa',
    'The Fiesta Bazaar is open at the Municipal Coliseum.',
    'community',
    '2026-09-25T01:00:00.000Z',
  ),
  samplePost(
    'Blood donation drive sa Matanglad',
    'Programa',
    'Join the blood donation drive in Barangay Matanglad.',
    'health',
    '2026-09-22T01:00:00.000Z',
    { official: '', author: 'Elmer Bantillo', barangay: 'Matanglad', kind: 'Barangay' },
  ),
  samplePost(
    'Libreng anti-rabies vaccination',
    'Abiso',
    'Free anti-rabies vaccination for pets. Bring your pet record.',
    'health',
    '2026-09-15T01:00:00.000Z',
  ),
];
const sampleEvent = (
  title: string,
  starts_on: string,
  ends_on: string | null,
  date_label: string,
  time_label: string,
  venue: string,
  category: string,
  extra: Partial<EventRow> = {},
): NewRow<EventRow> => ({
  title,
  starts_on,
  ends_on,
  date_label,
  time_label,
  venue,
  where_note: null,
  category_key: category,
  summary: null,
  agenda: [],
  image_file_id: null,
  barangay: null,
  is_free: true,
  ended_detail: null,
  status: 'Published',
  published_at: '2026-09-01T00:00:00.000Z',
  published_by: 'Seed',
  created_by: 'Seed',
  is_sample: true,
  ...extra,
});
/**
 * Sample events from the app's mock_catalog.dart. The three that name a dated occasion (the 2026 coastal cleanup and the
 * Pagdangan Festival's 160th founding anniversary) keep their dates and stay past; the others carry sample dates counted
 * from the seed day (`SAMPLE_EVENT_DAYS`), so the app's Events tab, which opens on Upcoming, has something to show.
 */
const EVENT_SEED: NewRow<EventRow>[] = [
  sampleEvent(
    'Milagros Fiesta Bazaar',
    '2026-09-26',
    '2026-09-27',
    '26–27 Sep 2026',
    'Whole day',
    'Municipal Coliseum, Municipal Government Center, Bacolod',
    'community',
  ),
  sampleEvent(
    'Eye & Hearing Screening',
    '2026-10-07',
    null,
    '7 Oct 2026',
    '8:00 AM',
    'Milagros Municipal Covered Court, Baclay, Bacolod',
    'health',
  ),
  sampleEvent(
    'International Coastal Cleanup 2026 — Poblacion East and West',
    '2026-09-19',
    null,
    'Sat, 19 Sep 2026',
    'Morning',
    'Poblacion East and West coast, Milagros',
    'environment',
    { barangay: 'Poblacion East' },
  ),
  sampleEvent(
    'Palit Basura, Balyo Bugas at Pagkain',
    '2026-09-01',
    null,
    'Sep 2026',
    'Morning',
    'Barangay Paraiso, Milagros',
    'environment',
  ),
  sampleEvent(
    'Pagdangan Festival free concert · 160th founding anniversary',
    '2026-05-17',
    null,
    '17 May 2026',
    'Evening',
    'Milagros Boulevard, Poblacion',
    'festival',
  ),
  sampleEvent(
    'Carmelado Culinary Contest · Pagdangan Festival',
    '2026-05-19',
    null,
    '19 May 2026',
    '8:00 PM',
    'Milagros Boulevard, Poblacion',
    'festival',
  ),
];
/** BE-09: sample events dated from the seed day, as [days from the seed day, days it lasts]. Sample dates, not the LGU's. */
const SAMPLE_EVENT_DAYS: Record<string, [number, number]> = {
  'Eye & Hearing Screening': [3, 1],
  'Milagros Fiesta Bazaar': [10, 2],
  'Palit Basura, Balyo Bugas at Pagkain': [17, 1],
};
const plusDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00.000Z`) + n * 86_400_000).toISOString().slice(0, 10);
function sampleDates(title: string, today: string): Pick<EventRow, 'starts_on' | 'ends_on' | 'date_label'> | null {
  const days = SAMPLE_EVENT_DAYS[title];
  if (!days) return null;
  const starts_on = plusDays(today, days[0]);
  const ends_on = days[1] > 1 ? plusDays(starts_on, days[1] - 1) : null;
  return { starts_on, ends_on, date_label: formatDateRange(starts_on, ends_on) }; // "22–23 Nov 2026"
}
/** The fields a staff edit could change, apart from the dates: equal to the seed means the sample is untouched. */
const SAMPLE_FIXED = [
  'title',
  'time_label',
  'venue',
  'where_note',
  'category_key',
  'summary',
  'agenda',
  'image_file_id',
  'barangay',
  'is_free',
  'ended_detail',
  'status',
  'is_sample',
  'created_by',
] as const;

/**
 * Categories are upserted by key; sample posts and events go only into empty collections (staff edits survive).
 * BE-09: with samples, a dated-from-seed sample event that has ended and that nobody edited moves forward to its next
 * sample dates, so a demo started weeks ago still has upcoming events. Fixed-date samples and edited events are left alone.
 */
export async function seedContent(store: DataStore, opts: { samples: false } | { samples: true; now: Date }) {
  return store.run(async (tx) => {
    let categories = 0;
    for (const c of CATEGORY_SEED)
      if (!(await tx.repo(C.postCategories).findOne({ key: c.key }))) {
        await tx.repo(C.postCategories).insert(structuredClone(c));
        categories++;
      }
    let posts = 0;
    let events = 0;
    let events_redated = 0;
    if (!opts.samples) return { categories, posts, events, events_redated };
    const today = manilaDate(opts.now);
    if ((await tx.repo(C.posts).count()) === 0)
      for (const p of POST_SEED) {
        await tx.repo(C.posts).insert(structuredClone(p));
        posts++;
      }
    if ((await tx.repo(C.calendarEvents).count()) === 0) {
      for (const e of EVENT_SEED) {
        await tx.repo(C.calendarEvents).insert({ ...structuredClone(e), ...sampleDates(e.title, today) });
        events++;
      }
    } else {
      for (const row of await tx.repo(C.calendarEvents).all({ status: 'Published' })) {
        const seed = EVENT_SEED.find((e) => e.title === row.title);
        const next = sampleDates(row.title, today);
        if (!seed || !next || (row.ends_on ?? row.starts_on) >= today) continue;
        if (!SAMPLE_FIXED.every((k) => isDeepStrictEqual(row[k], seed[k]))) continue;
        await tx.repo(C.calendarEvents).update(row.id, next, row.version);
        events_redated++;
      }
    }
    return { categories, posts, events, events_redated };
  });
}
