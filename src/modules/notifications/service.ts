import { definedOnly } from '../../lib/objects.ts';
import { byKeyDesc, keysetPageDesc } from '../../lib/pagination.ts';
import type { FastifyRequest } from 'fastify';
import {
  C,
  isClaimed,
  type BroadcastRow,
  type DeliveryLogRow,
  type NotificationCategory,
  type NotificationRow,
  type NotificationTemplateRow,
  type PrefChannel,
  type ResidentAccountRow,
} from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { Deps } from '../../container.ts';
import type { FindQuery, NewRow, Repository, RepositoryFactory } from '../../ports/repository.ts';
import { requireUser } from '../../plugins/auth.ts';
import { canOpenSub, inScope } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import type { Person } from '../access/portal/types.ts';
import { assertAudienceInScope, assertCan, assertSub, requireStaff, scopeIn, type StaffContext } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { saveChange } from '../audit/no-change.ts';
import { displayName, fullName } from '../../lib/format-name.ts';
import { manilaDate } from '../../lib/time.ts';
import { STATUS } from '../../lib/status-labels.ts';
import { resolveBarangayRef } from '../reference/barangay-ref.ts';
import { notifyStaff } from '../staff-notices/service.ts';
import { DEFAULT_CHANNELS, DEFAULT_QUIET, type NewNotification } from './notifier.ts';
import { checkPlaceholders, templateHelp } from './template-help.ts';

const TAB = 'notifications';

// ---------------------------------------------------------------- inbox
const itemDto = (n: NotificationRow) => ({
  id: n.id,
  kind: n.kind,
  channel: n.category,
  level: n.level,
  title: n.title,
  body: n.body,
  deep_link: n.deep_link,
  data: n.data,
  read: n.read_at !== null,
  read_at: n.read_at,
  created_at: n.created_at,
});
export async function inbox(
  req: FastifyRequest,
  q: {
    channel?: NotificationCategory | 'all' | undefined;
    unread?: boolean | undefined;
    cursor?: string | undefined;
    limit?: number | undefined;
  },
) {
  const user = requireUser(req);
  const all = await req.server.deps.store.repo(C.notifications).all({ user_id: user.id });
  const unread = { all: 0, requests: 0, balita: 0, events: 0, advisories: 0, account: 0 };
  for (const n of all)
    if (!n.read_at) {
      unread.all++;
      unread[n.category]++;
    }
  let rows = all;
  if (q.channel && q.channel !== 'all') rows = rows.filter((n) => n.category === q.channel);
  if (q.unread) rows = rows.filter((n) => !n.read_at);
  rows.sort(byKeyDesc((n) => n.created_at));
  const page = keysetPageDesc(rows, (n) => n.created_at, q.cursor, q.limit ?? 30, 'empty');
  return { items: page.items.map(itemDto), unread, next_cursor: page.next_cursor };
}
export async function markRead(req: FastifyRequest, id: string) {
  const user = requireUser(req);
  const { store, clock } = req.server.deps;
  const n = await store.repo(C.notifications).get(id);
  if (!n || n.user_id !== user.id) throw new AppError(404, 'NOT_FOUND', 'Notification not found');
  const saved = n.read_at ? n : await store.repo(C.notifications).update(n.id, { read_at: clock.now().toISOString() });
  return itemDto(saved);
}
export async function markAllRead(req: FastifyRequest, channel?: NotificationCategory) {
  const user = requireUser(req);
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const at = clock.now().toISOString();
    const rows = (await tx.repo(C.notifications).all({ user_id: user.id })).filter(
      (n) => !n.read_at && (!channel || n.category === channel),
    );
    for (const n of rows) await tx.repo(C.notifications).update(n.id, { read_at: at });
    return { marked: rows.length };
  });
}

// ---------------------------------------------------------------- preferences
export async function getPrefs(req: FastifyRequest) {
  const user = requireUser(req);
  const p = await req.server.deps.store.repo(C.notificationPreferences).findOne({ user_id: user.id });
  return {
    channels: { ...DEFAULT_CHANNELS, ...(p?.channels ?? {}), emergency_advisories: true },
    quiet_hours: p?.quiet_hours ?? DEFAULT_QUIET,
    locked: ['emergency_advisories'],
  };
}
export async function putPrefs(
  req: FastifyRequest,
  body: {
    channels?: Partial<Record<PrefChannel, boolean>> | undefined;
    quiet_hours?: { enabled: boolean; start: string; end: string } | undefined;
  },
) {
  const user = requireUser(req);
  if (body.channels?.emergency_advisories === false)
    throw new AppError(400, 'EMERGENCY_LOCKED', 'Emergency advisories are always on', { field: 'channels.emergency_advisories' });
  if (body.quiet_hours && body.quiet_hours.start === body.quiet_hours.end)
    throw new AppError(400, 'VALIDATION_FAILED', 'Quiet hours need different start and end times', { field: 'quiet_hours' });
  const { store } = req.server.deps;
  await store.run(async (tx) => {
    const repo = tx.repo(C.notificationPreferences);
    const cur = await repo.findOne({ user_id: user.id });
    const channels = { ...DEFAULT_CHANNELS, ...(cur?.channels ?? {}), ...(body.channels ?? {}), emergency_advisories: true };
    const quiet_hours = body.quiet_hours ?? cur?.quiet_hours ?? DEFAULT_QUIET;
    if (cur) await repo.update(cur.id, { channels, quiet_hours });
    else await repo.insert({ user_id: user.id, channels, quiet_hours });
  });
  return getPrefs(req);
}

// ---------------------------------------------------------------- templates
const tplDto = (t: NotificationTemplateRow) => ({
  key: t.key,
  name: t.name,
  when: t.when,
  title: t.title,
  body: t.body,
  status: t.status,
  edited_by: t.edited_by,
  updated_at: t.updated_at,
  version: t.version,
  ...templateHelp(t.key),
});
export async function listTemplates(req: FastifyRequest) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, 'Templates');
  return {
    placeholders: '{title} and {body} are the standard wording. Each message lists the codes it knows.',
    items: (await req.server.deps.store.repo(C.notificationTemplates).all()).sort((a, b) => a.name.localeCompare(b.name)).map(tplDto),
  };
}
export async function updateTemplate(
  req: FastifyRequest,
  key: string,
  input: {
    title?: string | undefined;
    body?: string | undefined;
    status?: 'Active' | 'Paused' | undefined;
    expected_version?: number | undefined;
  },
) {
  const { expected_version, ...patch } = input;
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, 'Templates');
  assertCan(ctx.person, TAB, 'Templates', 'Send');
  return req.server.deps.store.run(async (tx) => {
    const t = await tx.repo(C.notificationTemplates).findOne({ key });
    if (!t) throw new AppError(404, 'NOT_FOUND', `No template "${key}"`);
    const clean = definedOnly(patch) as Partial<NotificationTemplateRow>;
    // Only words that change are checked, so a template stored with a wrong code can still be paused.
    for (const field of ['title', 'body'] as const)
      if (clean[field] !== undefined && clean[field] !== t[field]) checkPlaceholders(t.key, field, clean[field]);
    const { saved } = await saveChange(tx, req, tx.repo(C.notificationTemplates), t, clean, {
      expectedVersion: expected_version,
      meta: { edited_by: ctx.actor.name },
      audit: (saved) => ({
        action: 'notification_template.update',
        entity: 'notification_template',
        entity_id: t.id,
        before: tplDto(t),
        after: tplDto(saved),
      }),
    });
    return tplDto(saved);
  });
}

// ---------------------------------------------------------------- broadcasts
const bcDto = (b: BroadcastRow, stats?: Record<string, number>) => ({
  id: b.id,
  title: b.title,
  body: b.body,
  category: b.category,
  level: b.level,
  audience_barangays: b.audience_barangays,
  audience: b.audience_barangays.length ? b.audience_barangays.join(', ') : 'Whole LGU',
  status: b.status,
  scheduled_at: b.scheduled_at,
  sent_at: b.sent_at,
  recipients: b.recipients,
  created_by: b.created_by,
  created_at: b.created_at,
  delivery: stats ?? { sent: 0, failed: 0, no_device: 0, muted: 0, paused: 0 },
  progress: progressOf(b),
});
/**
 * v1.1.5: fan-out progress from the counters each chunk writes (cheap to poll). `sent` = inbox notices written,
 * `skipped` = residents who opted out of the (opt-in) channel, `failed` = residents in chunks that failed for
 * good; when done, sent + skipped + failed = total. Push delivery per device is `delivery` (from the delivery log).
 */
function progressOf(b: BroadcastRow) {
  const split = b.chunks_total !== undefined;
  const status =
    b.status === 'Cancelled'
      ? ('cancelled' as const)
      : b.status === 'Sent'
        ? ('done' as const)
        : split
          ? ('sending' as const)
          : ('queued' as const);
  const sent = b.recipients;
  const skipped = b.skipped ?? 0;
  const failed = b.failed ?? 0;
  const total = b.audience_total ?? (b.status === 'Sent' ? sent + skipped + failed : 0);
  const processed = Math.min(total, sent + skipped + failed);
  return {
    status,
    total,
    sent,
    skipped,
    failed,
    pending: Math.max(0, total - processed),
    chunks_total: b.chunks_total ?? 0,
    chunks_done: b.chunks_done ?? 0,
    chunks_failed: b.chunks_failed ?? 0,
    percent: status === 'done' ? 100 : total ? Math.floor((processed / total) * 100) : 0,
  };
}
async function audience(tx: RepositoryFactory, ctx: StaffContext, names: string[]): Promise<string[]> {
  const out = [
    ...new Set(await Promise.all(names.map(async (n) => (await resolveBarangayRef(tx, { barangay: n }, 'audience_barangays')).name))),
  ];
  assertAudienceInScope(ctx.person, TAB, out, 'Choose your barangays: only LGU-wide staff can send to the whole LGU');
  return out;
}
const visible = (ctx: StaffContext, b: BroadcastRow) =>
  b.audience_barangays.length === 0
    ? ctx.person.superAdmin || ctx.person.scope === 'lgu'
    : b.audience_barangays.some((x) => inScope(ctx.person, TAB, x));

const EMPTY_STATS = () => ({ sent: 0, failed: 0, no_device: 0, muted: 0, paused: 0 });
/** Delivery counts per broadcast: one indexed GROUP BY per broadcast (delivery_log.broadcast_id). */
async function deliveryStats(tx: RepositoryFactory, broadcastIds: string[]) {
  const out = new Map<string, Record<string, number>>();
  for (const id of broadcastIds)
    out.set(id, { ...EMPTY_STATS(), ...(await tx.repo(C.deliveryLog).countBy('status', { where: { broadcast_id: id } })) });
  return out;
}
export async function listBroadcasts(req: FastifyRequest) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, 'Broadcasts');
  const { store } = req.server.deps;
  const rows = (await store.repo(C.broadcasts).all())
    .filter((b) => visible(ctx, b))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const stats = await deliveryStats(
    store,
    rows.map((r) => r.id),
  );
  return { items: rows.map((b) => bcDto(b, stats.get(b.id))) };
}
/** v1.1.5: one broadcast with its delivery counts and fan-out progress (the portal polls this while it sends). */
export async function getBroadcast(req: FastifyRequest, id: string) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, 'Broadcasts');
  const { store } = req.server.deps;
  const b = await store.repo(C.broadcasts).get(id);
  if (!b || !visible(ctx, b)) throw new AppError(404, 'NOT_FOUND', `No broadcast "${id}"`);
  const stats = await deliveryStats(store, [b.id]);
  return bcDto(b, stats.get(b.id));
}
export async function createBroadcast(
  req: FastifyRequest,
  body: {
    title: string;
    body: string;
    category?: BroadcastRow['category'] | undefined;
    level?: BroadcastRow['level'] | undefined;
    audience_barangays?: string[] | undefined;
    scheduled_at?: string | undefined;
  },
) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, 'Broadcasts');
  assertCan(ctx.person, TAB, 'Broadcasts', 'Send');
  const { store, clock, jobs } = req.server.deps;
  const now = clock.now();
  const when = body.scheduled_at ? new Date(body.scheduled_at) : now;
  if (when.getTime() < now.getTime() - 60_000)
    throw new AppError(400, 'VALIDATION_FAILED', 'The scheduled time is in the past. Choose a later time.', { field: 'scheduled_at' });
  return store.run(async (tx) => {
    const row = await tx.repo(C.broadcasts).insert({
      title: body.title.trim(),
      body: body.body.trim(),
      category: body.category ?? 'advisories',
      level: body.level ?? 'info',
      audience_barangays: await audience(tx, ctx, body.audience_barangays ?? []),
      status: 'Scheduled',
      scheduled_at: when.toISOString(),
      sent_at: null,
      recipients: 0,
      created_by: ctx.actor.name,
      created_by_user_id: ctx.user.id,
    });
    await jobs.enqueue('broadcast.send', { broadcast_id: row.id }, { key: `broadcast:${row.id}`, tx, runAt: when });
    await appendAudit(tx, req, { action: 'broadcast.create', entity: 'broadcast', entity_id: row.id, before: null, after: bcDto(row) });
    return bcDto(row);
  });
}
export async function cancelBroadcast(req: FastifyRequest, id: string) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, 'Broadcasts');
  assertCan(ctx.person, TAB, 'Broadcasts', 'Send');
  return req.server.deps.store.run(async (tx) => {
    const b = await tx.repo(C.broadcasts).get(id);
    if (!b || !visible(ctx, b)) throw new AppError(404, 'NOT_FOUND', `No broadcast "${id}"`);
    if (b.status !== 'Scheduled') throw new AppError(409, 'NOT_SCHEDULED', `This broadcast is already ${b.status}`);
    const saved = await tx.repo(C.broadcasts).update(b.id, { status: 'Cancelled' }, b.version);
    await appendAudit(tx, req, {
      action: 'broadcast.cancel',
      entity: 'broadcast',
      entity_id: b.id,
      before: { status: b.status },
      after: { status: 'Cancelled' },
    });
    return bcDto(saved);
  });
}
/** Residents a notice goes to: not blocked, and in one of `barangays` (empty or null = the whole LGU). */
async function audienceUserIds(tx: RepositoryFactory, barangays: readonly string[] | null): Promise<string[]> {
  const rows = await tx.repo(C.residentAccounts).find(barangays?.length ? { in: { barangay: barangays } } : {});
  return rows
    .filter((a) => !a.blocked)
    .filter(isClaimed)
    .map((a) => a.user_id);
}

/** Recipients per fan-out job: each chunk is its own unit of work, so one broadcast never becomes one huge transaction. */
export const FANOUT_CHUNK = 200;
const chunks = <T>(xs: T[], n = FANOUT_CHUNK): T[][] =>
  Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, (i + 1) * n));

/**
 * Queues `notify.fanout` jobs (one per FANOUT_CHUNK recipients) in the caller's unit of work. Each notice must carry an
 * `event_id` or `dedupe_key` so a retried chunk never notifies anyone twice.
 */
async function queueFanOut(
  jobs: Deps['jobs'],
  tx: RepositoryFactory,
  key: string,
  userIds: string[],
  notice: Omit<NewNotification, 'user_id'>,
): Promise<number> {
  if (!notice.event_id && !notice.dedupe_key) throw new Error('fan-out notices need an event_id or dedupe_key');
  const parts = chunks(userIds);
  for (const [i, user_ids] of parts.entries()) await jobs.enqueue('notify.fanout', { user_ids, notice }, { key: `fanout:${key}:${i}`, tx });
  return parts.length;
}
/** Job `notify.fanout`: one chunk of a fan-out. */
export async function runFanOutChunk(deps: Deps, userIds: string[], notice: Omit<NewNotification, 'user_id'>) {
  await deps.store.run(async (tx) => {
    await deps.notifier.notifyMany(
      tx,
      userIds.map((user_id) => ({ ...notice, user_id })),
    );
  });
}

/**
 * Staff notices (owner, 27 Nov 2026): when a broadcast finishes sending, its sender hears about it if it was scheduled
 * for later (they were not watching it go), or if residents could not be reached (any broadcast). Once per broadcast.
 */
async function noticeBroadcastSent(tx: RepositoryFactory, b: BroadcastRow) {
  if (!b.created_by_user_id) return;
  const scheduled = Date.parse(b.scheduled_at) > Date.parse(b.created_at) + 60_000;
  const failed = b.failed ?? 0;
  if (!scheduled && !failed) return;
  const reached = `${b.recipients} ${b.recipients === 1 ? 'resident' : 'residents'} notified`;
  await notifyStaff(tx, [b.created_by_user_id], {
    category: 'advisories',
    level: failed ? 'warning' : 'success',
    title: failed ? `Broadcast sent: ${failed} could not be delivered` : 'Scheduled broadcast sent',
    detail: `“${b.title}” · ${reached}${failed ? ` · ${failed} could not be delivered` : ''}`,
    link: failed ? '/notifications/delivery-log' : '/notifications/broadcasts',
    link_label: failed ? 'Open the delivery log' : 'Open broadcasts',
    key: `broadcast:${b.id}:sent`,
  });
}
/** Job `broadcast.send`: picks the audience and splits it into `broadcast.chunk` jobs (preferences apply; dedupe per resident). */
export async function sendBroadcast(deps: Deps, id: string) {
  const { store, clock, jobs } = deps;
  await store.run(async (tx) => {
    const b = await tx.repo(C.broadcasts).get(id);
    if (!b || b.status !== 'Scheduled' || b.chunks_total !== undefined) return;
    const ids = await audienceUserIds(tx, b.audience_barangays);
    const parts = chunks(ids);
    for (const [i, user_ids] of parts.entries())
      await jobs.enqueue('broadcast.chunk', { broadcast_id: b.id, user_ids }, { key: `broadcast:${b.id}:${i}`, tx });
    const counters = {
      chunks_total: parts.length,
      chunks_done: 0,
      chunks_failed: 0,
      recipients: 0,
      audience_total: ids.length,
      skipped: 0,
      failed: 0,
    };
    const saved = await tx
      .repo(C.broadcasts)
      .update(b.id, parts.length ? counters : { ...counters, status: 'Sent', sent_at: clock.now().toISOString() });
    if (saved.status === 'Sent') await noticeBroadcastSent(tx, saved);
  });
}
/** Job `broadcast.chunk`: notifies one chunk; the last chunk marks the broadcast Sent. A cancelled broadcast stops here. */
export async function sendBroadcastChunk(deps: Deps, id: string, userIds: string[]) {
  const { store, notifier, clock } = deps;
  await store.run(async (tx) => {
    const b = await tx.repo(C.broadcasts).get(id);
    if (!b || b.status !== 'Scheduled') return;
    const { length: n } = await notifier.notifyMany(
      tx,
      userIds.map((user_id) => ({
        user_id,
        category: b.category,
        kind: 'broadcast',
        level: b.level,
        title: b.title,
        body: b.body,
        dedupe_key: `broadcast:${b.id}`,
        deep_link: 'milagros://inbox',
        data: { broadcast_id: b.id },
      })),
    );
    const done = (b.chunks_done ?? 0) + 1;
    const saved = await tx.repo(C.broadcasts).update(b.id, {
      chunks_done: done,
      recipients: b.recipients + n,
      skipped: (b.skipped ?? 0) + (userIds.length - n),
      ...(done >= (b.chunks_total ?? 0) ? { status: 'Sent' as const, sent_at: clock.now().toISOString() } : {}),
    });
    if (saved.status === 'Sent') await noticeBroadcastSent(tx, saved);
  });
}
/**
 * v1.1.5: a chunk that failed on its last attempt is counted (its residents as `failed`) in its own unit of work, so
 * the broadcast still finishes and the portal's progress adds up. The job itself stays dead for the ops view.
 */
export async function recordFailedBroadcastChunk(deps: Deps, id: string, userIds: string[]) {
  const { store, clock } = deps;
  await store.run(async (tx) => {
    const b = await tx.repo(C.broadcasts).get(id);
    if (!b || b.status !== 'Scheduled') return;
    const done = (b.chunks_done ?? 0) + 1;
    const saved = await tx.repo(C.broadcasts).update(b.id, {
      chunks_done: done,
      chunks_failed: (b.chunks_failed ?? 0) + 1,
      failed: (b.failed ?? 0) + userIds.length,
      ...(done >= (b.chunks_total ?? 0) ? { status: 'Sent' as const, sent_at: clock.now().toISOString() } : {}),
    });
    if (saved.status === 'Sent') await noticeBroadcastSent(tx, saved);
  });
}

// ---------------------------------------------------------------- delivery log
/** v1.1.6: delivery log cursor `<created_at>|<id>` of the last row returned (newest first). */
const encodeLogCursor = (l: DeliveryLogRow) => Buffer.from(`${l.created_at}|${l.id}`, 'utf8').toString('base64url');
function decodeLogCursor(cursor: string): { at: string; id: string } {
  const raw = Buffer.from(cursor, 'base64url').toString('utf8');
  const i = raw.lastIndexOf('|');
  if (i < 1 || i === raw.length - 1)
    throw new AppError(400, 'INVALID_CURSOR', 'The list changed since it was loaded. Reload it and try again.', { field: 'cursor' });
  return { at: raw.slice(0, i), id: raw.slice(i + 1) };
}
/**
 * Newest first by (created_at, id), `limit` rows after `cursor` (keyset: rows added meanwhile never shift a page).
 * Reads at most limit + 1 rows past the cursor's timestamp, more only when many rows share that exact timestamp.
 */
async function deliveryLogPage(
  logs: Repository<DeliveryLogRow>,
  query: FindQuery<DeliveryLogRow>,
  limit: number,
  cursor: string | undefined,
) {
  if (!cursor) {
    const rows = await logs.find({ ...query, order: 'desc', limit: limit + 1 });
    return { rows: rows.slice(0, limit), next_cursor: rows.length > limit ? encodeLogCursor(rows[limit - 1]!) : null };
  }
  const after = decodeLogCursor(cursor);
  // created_at <= after.at (ISO timestamps are fixed width, so "< at + \u0000" is "<= at"), then drop the ties already sent.
  for (let fetch = limit + 1 + 20; ; fetch *= 2) {
    const raw = await logs.find({ ...query, range: { field: 'created_at', lt: `${after.at}\u0000` }, order: 'desc', limit: fetch });
    const rows = raw.filter((l) => l.created_at < after.at || l.id < after.id);
    if (rows.length > limit || raw.length < fetch) {
      return { rows: rows.slice(0, limit), next_cursor: rows.length > limit ? encodeLogCursor(rows[limit - 1]!) : null };
    }
  }
}
/** The request number a notice is about; a payment notice has it only in its link. */
const requestNumber = (n: NotificationRow) =>
  n.data['reference'] || (/^milagros:\/\/requests\/([A-Z]+-\d{4}-\d+)/.exec(n.deep_link ?? '')?.[1] ?? null);
/** The rows `q` asks for, of residents `p` may open: one request's notices by its number, else everyone whose name has those words. */
async function deliveryLogMatch(tx: RepositoryFactory, p: Person, q: string): Promise<FindQuery<DeliveryLogRow>['in']> {
  const text = q.trim().replace(/\s+/g, ' ');
  const r = await tx.repo(C.requests).findOne({ reference_no: text.toUpperCase() });
  if (r && inScope(p, 'residents', r.barangay)) {
    const links = [r.id, r.reference_no].map((x) => `milagros://requests/${x}`);
    const notes = r.applicant_user_id ? await tx.repo(C.notifications).all({ user_id: r.applicant_user_id }) : [];
    return { notification_id: notes.filter((n) => links.some((l) => n.deep_link === l || n.deep_link === `${l}/chat`)).map((n) => n.id) };
  }
  const words = text.toLowerCase().split(' ');
  const people = (await tx.repo(C.residentAccounts).find({ in: scopeIn<ResidentAccountRow>(p, 'residents') })).filter((a) => {
    const name = fullName(a).toLowerCase();
    return words.every((w) => name.includes(w));
  });
  return { user_id: people.map((a) => a.user_id) };
}
export async function deliveryLog(
  req: FastifyRequest,
  q: {
    broadcast_id?: string | undefined;
    status?: string | undefined;
    q?: string | undefined;
    limit?: number | undefined;
    cursor?: string | undefined;
  },
) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, 'Delivery log');
  const { store } = req.server.deps;
  // Who the resident is, and searching for them, only for staff who may open the resident registry.
  const people = canOpenSub(ctx.person, 'residents', subSlug('Resident registry'));
  if (q.q?.trim()) assertSub(ctx.person, 'residents', 'Resident registry');
  // Scope: residents' rows by their barangay; rows with no barangay only for LGU-wide staff (same rule as before, now indexed).
  const query: FindQuery<DeliveryLogRow> = {
    where: { broadcast_id: q.broadcast_id, status: q.status as DeliveryLogRow['status'] | undefined },
    in: { ...scopeIn<DeliveryLogRow>(ctx.person, TAB), ...(q.q?.trim() ? await deliveryLogMatch(store, ctx.person, q.q) : {}) },
  };
  const summary = { ...EMPTY_STATS(), ...(await store.repo(C.deliveryLog).countBy('status', query)) };
  // v1.1.6: cursor paging; without a cursor the first page is what it always was (newest 100, or `limit`).
  const { rows, next_cursor } = await deliveryLogPage(store.repo(C.deliveryLog), query, q.limit ?? 100, q.cursor);
  const notes = new Map<string, NotificationRow>();
  for (const id of new Set(rows.map((l) => l.notification_id).filter((x): x is string => !!x))) {
    const n = await store.repo(C.notifications).get(id);
    if (n) notes.set(id, n);
  }
  const user_id = people ? [...new Set(rows.map((l) => l.user_id).filter((x): x is string => !!x))] : [];
  const residents = new Map(
    (user_id.length ? await store.repo(C.residentAccounts).find({ in: { user_id } }) : [])
      .filter((a) => inScope(ctx.person, 'residents', a.barangay))
      .map((a) => [a.user_id, a]),
  );
  return {
    summary,
    total: Object.values(summary).reduce((a, n) => a + n, 0),
    next_cursor,
    items: rows.map((l) => {
      const n = l.notification_id ? notes.get(l.notification_id) : undefined;
      const resident = l.user_id ? residents.get(l.user_id) : undefined;
      return {
        id: l.id,
        at: l.created_at,
        status: l.status,
        transport: l.transport,
        provider: l.provider,
        error: l.error,
        kind: n?.kind ?? null,
        title: n?.title ?? null,
        barangay: l.barangay ?? null,
        broadcast_id: l.broadcast_id ?? n?.data['broadcast_id'] ?? null,
        person: resident ? displayName(resident) : null,
        reference: resident && n ? requestNumber(n) : null,
      };
    }),
  };
}

// ---------------------------------------------------------------- opt-in Balita/Events and reminders
/** Notifies residents who opted in (the notifier drops everyone else); a barangay item goes only to that barangay. Chunked. */
export async function fanOut(
  deps: Deps,
  input: {
    category: 'balita' | 'events';
    kind: string;
    title: string;
    body: string;
    deep_link: string;
    barangay: string | null;
    event_id: string;
    data: Record<string, string>;
  },
) {
  const { store, jobs } = deps;
  await store.run(async (tx) => {
    const users = await audienceUserIds(tx, input.barangay ? [input.barangay] : null);
    await queueFanOut(jobs, tx, `${input.kind}:${input.event_id}`, users, {
      category: input.category,
      kind: input.kind,
      level: 'info',
      title: input.title,
      body: input.body,
      deep_link: input.deep_link,
      event_id: input.event_id,
      data: input.data,
    });
  });
}
/** Tells the residents who marked an event Interested that it was moved or removed (they asked, like the reminder). Chunked. */
export async function notifyInterested(
  deps: Deps,
  eventId: string,
  notice: { kind: 'event.changed' | 'event.removed'; title: string; body: string; event_id: string },
) {
  await deps.store.run(async (tx) => {
    const users = (await tx.repo(C.eventInterests).all({ event_id: eventId })).map((i) => i.user_id);
    await queueFanOut(deps.jobs, tx, `${notice.kind}:${notice.event_id}`, users, {
      category: 'events',
      level: notice.kind === 'event.removed' ? 'warning' : 'info',
      deep_link: `milagros://events/${eventId}`,
      data: { event_id: eventId },
      requested: true,
      ...notice,
    });
  });
}
/** Job: reminds residents who marked an event Interested, the day before it starts (once). */
export async function remindEvents(deps: Deps) {
  const { store, notifier, clock } = deps;
  const tomorrow = manilaDate(new Date(clock.now().getTime() + 86_400_000));
  await store.run(async (tx) => {
    const events = (await tx.repo(C.calendarEvents).all({ status: 'Published' })).filter((e) => e.starts_on === tomorrow);
    for (const e of events) {
      for (const some of chunks(await tx.repo(C.eventInterests).all({ event_id: e.id })))
        await notifier.notifyMany(
          tx,
          some.map((i) => ({
            user_id: i.user_id,
            category: 'events',
            kind: 'event.reminder',
            level: 'info',
            title: 'Your event is coming up',
            body: `${e.title} is tomorrow (${e.time_label}) at ${e.venue}.`,
            deep_link: `milagros://events/${e.id}`,
            dedupe_key: `event-reminder:${e.id}`,
            data: { event_id: e.id },
            requested: true,
          })),
        );
    }
  });
}

// ---------------------------------------------------------------- seed
const tpl = (key: string, name: string, when: string): NewRow<NotificationTemplateRow> => ({
  key,
  name,
  when,
  title: '{title}',
  body: '{body}',
  status: 'Active',
  edited_by: null,
});
/** The portal's 12 templates (+ verification.info_requested, v1.1.1), mapped to the kinds the server sends. Wording defaults to the built-in text. */
const TEMPLATE_SEED: NewRow<NotificationTemplateRow>[] = [
  tpl('verification.approved', 'Verification approved', 'A resident is verified'),
  tpl('verification.rejected', 'Verification rejected', 'A verification is rejected'),
  tpl('verification.info_requested', 'More information needed', 'Staff ask a resident for more information (v1.1.1)'),
  tpl('request.submitted', 'Request received', 'A request is submitted'),
  tpl('request.flagged', 'Requirements needed', `Status is ${STATUS.underReview}`),
  tpl('request.ready', STATUS.readyForRelease, `Status is ${STATUS.readyForRelease}`),
  tpl('event.reminder', 'Event reminder', 'An Interested event is near'),
  tpl('request.approved', 'Request approved', `Status is ${STATUS.approved}`),
  tpl('request.rejected', 'Request not approved', `Status is ${STATUS.rejected}`),
  tpl('request.released', STATUS.released, `Status is ${STATUS.released}`),
  tpl('payment.paid', 'Payment received', 'A payment is confirmed'),
  tpl('request.appeal_granted', 'Appeal granted', 'An appeal is granted'),
  tpl('advisory.published', 'Advisory', 'An advisory is published (emergency ones cannot be paused)'),
];
export async function seedTemplates(store: Deps['store']) {
  return store.run(async (tx) => {
    let n = 0;
    for (const t of TEMPLATE_SEED)
      if (!(await tx.repo(C.notificationTemplates).findOne({ key: t.key }))) {
        await tx.repo(C.notificationTemplates).insert(structuredClone(t));
        n++;
      }
    return { inserted: n };
  });
}
