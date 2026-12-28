/**
 * Staff notices (owner, 27 Nov 2026; contract: the portal's bell "System" view and My notifications › System notices).
 *
 * A notice belongs to one staff person, the recipient, and the routes only ever return the caller's own. Other modules
 * write them through `notifyStaff` (or the helpers below) inside the unit of work of the event they report, so a
 * notice exists exactly when its event does. Every notice carries a key unique per event: with the recipient it is the
 * notice's identity, so a retried job or request never writes a second one. Notices older than 90 days are removed by
 * the daily retention sweep (`STAFF_NOTICE_KEEP_DAYS`).
 *
 * Wording is plain and short, names people by role, and never carries a resident's private details: a notice says
 * what happened and links to the page where the recipient (if they can open it) sees the rest.
 */
import type { FastifyRequest } from 'fastify';
import { C, type StaffNoticeCategory, type StaffNoticeLevel, type StaffNoticeRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { findWithin } from '../../lib/row-limits.ts';
import type { FindQuery, Repository, RepositoryFactory } from '../../ports/repository.ts';
import type { Person } from '../access/portal/types.ts';
import { loadPeople, requireStaff } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange } from '../audit/no-change.ts';

/** Owner, 27 Nov 2026: notices are kept 90 days, then the retention sweep removes them. */
export const STAFF_NOTICE_KEEP_DAYS = 90;
/** Staff accounts read at once when a notice goes to everyone who may open something (the LGU has dozens). */
const STAFF_MAX = 2000;

export interface StaffNotice {
  category: StaffNoticeCategory;
  level: StaffNoticeLevel;
  title: string;
  detail?: string;
  /** An in-portal path starting with "/" (never a URL). The portal shows it only if the person can open it. */
  link?: string | null;
  link_label?: string | null;
  /** Unique per event (e.g. `import:<id>:finished`): with the recipient, a notice is written once. */
  key: string;
}

/** An in-portal path: starts with one "/", no scheme, no host. A programming error otherwise (a 500, nothing written). */
export const isPortalPath = (link: string) => /^\/(?!\/)[^\s\\]*$/.test(link) && !/^\/[^/]*:/.test(link);

/**
 * Writes `notice` to each recipient in the caller's unit of work, once per (recipient, key): a recipient who already
 * has it gets nothing new. Returns how many were written now.
 */
export async function notifyStaff(tx: RepositoryFactory, userIds: Iterable<string>, notice: StaffNotice): Promise<number> {
  const link = notice.link ?? null;
  if (link !== null && !isPortalPath(link)) throw new Error(`staff notice link must be an in-portal path: ${link}`);
  const repo = tx.repo(C.staffNotices);
  let written = 0;
  for (const user_id of new Set(userIds)) {
    if (await repo.findOne({ user_id, dedupe_key: notice.key })) continue;
    await repo.insert({
      user_id,
      category: notice.category,
      level: notice.level,
      title: notice.title,
      detail: notice.detail ?? '',
      link,
      link_label: link ? (notice.link_label ?? 'Open') : null,
      read_at: null,
      dedupe_key: notice.key,
    });
    written++;
  }
  return written;
}

interface StaffMember {
  user_id: string;
  person: Person;
}
/**
 * Every active staff person (an enabled staff account that still has a staff profile) with their access, or only
 * those `admits` lets through. One read of the profiles (bounded) and one of their users and grants.
 */
export async function activeStaff(tx: RepositoryFactory, admits: (p: Person) => boolean = () => true): Promise<StaffMember[]> {
  const profiles = await findWithin(tx.repo(C.staffProfiles), {}, STAFF_MAX, 'staff accounts');
  if (!profiles.length) return [];
  const users = await tx.repo(C.users).find({ in: { id: profiles.map((p) => p.user_id) } });
  const active = new Set(users.filter((u) => u.kind === 'staff' && !u.disabled_at).map((u) => u.id));
  const live = profiles.filter((p) => active.has(p.user_id));
  const people = await loadPeople(tx, live);
  return live.map((p) => ({ user_id: p.user_id, person: people.get(p.id)! })).filter((m) => admits(m.person));
}

/** Who did something, as a notice names them: by role, never by name. */
export interface NoticeActor {
  user_id: string;
  role: string;
}
const byRole = (a: NoticeActor) => a.role.trim() || 'an administrator';

/**
 * "Your access changed" to the person whose roles, permissions, office assignments or scope someone else changed.
 * Nothing for a change to one's own access. `what` names the change in a sentence; `key` is unique per change (the
 * changed row's id and new version).
 */
export async function noticeAccessChanged(
  tx: RepositoryFactory,
  input: { user_id: string; by: NoticeActor; what: string; key: string },
): Promise<number> {
  if (input.user_id === input.by.user_id) return 0;
  return notifyStaff(tx, [input.user_id], {
    category: 'access',
    level: 'info',
    title: 'Your access changed',
    detail: `${input.what} Changed by ${byRole(input.by)}.`,
    key: `access:${input.key}`,
  });
}

/** "Offices for <area>: A, B." (or "none") for an office-assignment notice: office names are the LGU's own directory. */
async function officesSentence(tx: RepositoryFactory, area: string, ids: readonly string[]): Promise<string> {
  const names = ids.length ? (await tx.repo(C.offices).find({ in: { id: [...ids] } })).map((o) => o.name).sort() : [];
  return `Offices for ${area}: ${names.length ? names.join(', ') : 'none'}.`;
}

const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

/**
 * "Your access changed" for an office assignment someone else changed: names the offices the person has now in that
 * area, plus `also` (another part of the same assignment that changed, e.g. its warehouses). Nothing when neither the
 * offices nor `also` changed (a row written with the same offices).
 */
export async function noticeOfficeAccess(
  tx: RepositoryFactory,
  input: {
    user_id: string;
    by: NoticeActor;
    area: string;
    before: readonly string[];
    after: readonly string[];
    also?: string;
    key: string;
  },
): Promise<number> {
  if (sameIds(input.before, input.after) && !input.also) return 0;
  const what = [sameIds(input.before, input.after) ? '' : await officesSentence(tx, input.area, input.after), input.also ?? '']
    .filter(Boolean)
    .join(' ');
  return noticeAccessChanged(tx, { user_id: input.user_id, by: input.by, what, key: input.key });
}

// ---------------------------------------------------------------- routes

const dto = (n: StaffNoticeRow) => ({
  id: n.id,
  category: n.category,
  level: n.level,
  title: n.title,
  detail: n.detail,
  link: n.link,
  link_label: n.link_label,
  created_at: n.created_at,
  read_at: n.read_at,
});

const encodeCursor = (n: Pick<StaffNoticeRow, 'created_at' | 'id'>) => Buffer.from(`${n.created_at}|${n.id}`, 'utf8').toString('base64url');
function decodeCursor(cursor: string): { at: string; id: string } {
  const raw = Buffer.from(cursor, 'base64url').toString('utf8');
  const i = raw.lastIndexOf('|');
  if (i < 1 || i === raw.length - 1)
    throw new AppError(400, 'INVALID_CURSOR', 'The list changed since it was loaded. Reload it and try again.', { field: 'cursor' });
  return { at: raw.slice(0, i), id: raw.slice(i + 1) };
}

/**
 * Newest first by (created_at, id): `limit` rows after `cursor` that pass `keep` (keyset, so notices added meanwhile
 * never shift a page). Reads limit + 21 rows at a time, more only while `keep` drops rows (a text search).
 */
async function pageDesc(
  repo: Repository<StaffNoticeRow>,
  query: FindQuery<StaffNoticeRow>,
  since: string | undefined,
  limit: number,
  cursor: string | undefined,
  keep: (n: StaffNoticeRow) => boolean,
) {
  const after = cursor ? decodeCursor(cursor) : null;
  // created_at <= after.at (ISO timestamps are fixed width, so "< at + \u0000" is "<= at"); the ties already sent are dropped.
  const bounds = { ...(since ? { gte: since } : {}), ...(after ? { lt: `${after.at}\u0000` } : {}) };
  const range = since || after ? { range: { field: 'created_at' as const, ...bounds } } : {};
  for (let fetch = limit + 1 + 20; ; fetch *= 2) {
    const raw = await repo.find({ ...query, ...range, order: 'desc', limit: fetch });
    const rows = raw.filter((n) => (!after || n.created_at < after.at || (n.created_at === after.at && n.id < after.id)) && keep(n));
    if (rows.length > limit || raw.length < fetch)
      return { items: rows.slice(0, limit), next_cursor: rows.length > limit ? encodeCursor(rows[limit - 1]!) : null };
  }
}

const EMPTY_COUNTS = (): Record<StaffNoticeCategory, number> => ({
  imports: 0,
  exports: 0,
  advisories: 0,
  access: 0,
  sakuna: 0,
  requests: 0,
  system: 0,
});

/** The caller's unread notices per category (whatever the list's filters), and their sum. */
async function unreadCounts(tx: RepositoryFactory, userId: string) {
  const by = await tx.repo(C.staffNotices).countBy('category', { where: { user_id: userId, read_at: null } });
  const counts = EMPTY_COUNTS();
  for (const k of Object.keys(counts) as StaffNoticeCategory[]) counts[k] = by[k] ?? 0;
  return { unread: Object.values(counts).reduce((a, b) => a + b, 0), counts };
}

/** `GET /staff/notices`: the caller's own notices, newest first, with unread counts per category. */
export async function listNotices(
  req: FastifyRequest,
  q: {
    category?: StaffNoticeCategory | undefined;
    unread?: boolean | undefined;
    q?: string | undefined;
    since?: string | undefined;
    limit?: number | undefined;
    cursor?: string | undefined;
  },
) {
  const { user } = await requireStaff(req);
  const { store } = req.server.deps;
  return store.read(async (tx) => {
    const where: Partial<StaffNoticeRow> = { user_id: user.id };
    if (q.category) where.category = q.category;
    if (q.unread) where.read_at = null;
    const text = q.q?.trim().toLocaleLowerCase() ?? '';
    const keep = text ? (n: StaffNoticeRow) => `${n.title}\n${n.detail}`.toLocaleLowerCase().includes(text) : () => true;
    const since = q.since ? new Date(q.since).toISOString() : undefined;
    const page = await pageDesc(tx.repo(C.staffNotices), { where }, since, q.limit ?? 30, q.cursor, keep);
    return { items: page.items.map(dto), next_cursor: page.next_cursor, ...(await unreadCounts(tx, user.id)) };
  });
}

/** `POST /staff/notices/:id/read`: idempotent; someone else's notice is 404, as if it did not exist. Not audited (a read marker). */
export async function readNotice(req: FastifyRequest, id: string) {
  const { user } = await requireStaff(req);
  const { store, clock } = req.server.deps;
  const notice = await store.run(async (tx) => {
    const n = await tx.repo(C.staffNotices).get(id);
    if (!n || n.user_id !== user.id) throw new AppError(404, 'NOT_FOUND', 'This notice can’t be found');
    return n.read_at ? n : tx.repo(C.staffNotices).update(n.id, { read_at: clock.now().toISOString() }, n.version);
  });
  markNoChange(req);
  return { notice: dto(notice) };
}

/** `POST /staff/notices/read-all`: marks the caller's unread notices (of one category, or all) read. Not audited. */
export async function readAllNotices(req: FastifyRequest, category?: StaffNoticeCategory) {
  const { user } = await requireStaff(req);
  const { store, clock } = req.server.deps;
  const updated = await store.run(async (tx) => {
    const at = clock.now().toISOString();
    const repo = tx.repo(C.staffNotices);
    const rows = await repo.find({ where: { user_id: user.id, read_at: null, ...(category ? { category } : {}) } });
    for (const n of rows) await repo.update(n.id, { read_at: at }, n.version);
    return rows.length;
  });
  markNoChange(req);
  return { updated };
}

/**
 * `POST /staff/notices/announce`: one `system` notice to every active staff person (the Super Admin included). Only
 * the signed-in Super Admin, not while viewing as someone else. With `client_uuid`, sending it again writes nothing
 * new and answers with the same count. One audit row (none for a repeat that wrote nothing).
 */
export async function announce(
  req: FastifyRequest,
  body: {
    title: string;
    detail?: string | undefined;
    link?: string | undefined;
    link_label?: string | undefined;
    client_uuid?: string | undefined;
  },
) {
  const ctx = await requireStaff(req);
  if (!ctx.profile.super_admin || ctx.viewingAs)
    throw new AppError(403, 'FORBIDDEN', 'Only the Super Admin can send a system announcement');
  if (body.link_label && !body.link)
    throw new AppError(400, 'VALIDATION_FAILED', 'Add the page the button opens, or leave the button text empty.', [
      { path: '/link', message: 'Needed with link_label' },
    ]);
  const { store, ids } = req.server.deps;
  return store.run(async (tx) => {
    const key = `announce:${ctx.user.id}:${body.client_uuid ?? ids.uuid()}`;
    const staff = await activeStaff(tx);
    const written = await notifyStaff(
      tx,
      staff.map((m) => m.user_id),
      {
        category: 'system',
        level: 'info',
        title: body.title,
        detail: body.detail ?? '',
        link: body.link ?? null,
        link_label: body.link ? (body.link_label ?? null) : null,
        key,
      },
    );
    // Every active staff person holds it now; sent again with the same client_uuid, nobody gets a second one.
    const sent = staff.length;
    if (!written) markNoChange(req);
    else
      await appendAudit(tx, req, {
        action: 'staff_notice.announce',
        entity: 'staff_notice',
        entity_id: key,
        before: null,
        after: {
          title: body.title,
          detail: body.detail ?? '',
          link: body.link ?? null,
          link_label: body.link_label ?? null,
          sent,
          written,
        },
      });
    return { sent };
  });
}
