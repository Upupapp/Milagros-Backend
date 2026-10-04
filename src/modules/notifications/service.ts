import type { FastifyRequest } from 'fastify';
import { C, type BroadcastRow, type NotificationCategory, type NotificationRow, type NotificationTemplateRow, type PrefChannel } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { Deps } from '../../container.ts';
import type { NewRow, RepositoryFactory } from '../../ports/repository.ts';
import { requireUser } from '../../plugins/auth.ts';
import { inScope } from '../access/engine.ts';
import { assertCan, assertInScope, assertSub, requireStaff, type StaffContext } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { manilaDate } from '../catalog/service.ts';
import { resolveBarangayRef } from '../reference/barangay-ref.ts';
import { DEFAULT_CHANNELS, DEFAULT_QUIET } from './notifier.ts';

export const TAB = 'notifications';
const CHANNELS: NotificationCategory[] = ['requests', 'balita', 'events', 'advisories', 'account'];

// ---------------------------------------------------------------- inbox
const itemDto = (n: NotificationRow) => ({
  id: n.id, kind: n.kind, channel: n.category, level: n.level, title: n.title, body: n.body, deep_link: n.deep_link, data: n.data, read: n.read_at !== null, read_at: n.read_at, created_at: n.created_at,
});
export async function inbox(req: FastifyRequest, q: { channel?: NotificationCategory | 'all' | undefined; unread?: boolean | undefined; cursor?: string | undefined; limit?: number | undefined }) {
  const user = requireUser(req);
  const all = await req.server.deps.store.repo(C.notifications).all({ user_id: user.id });
  const unread = { all: 0, requests: 0, balita: 0, events: 0, advisories: 0, account: 0 };
  for (const n of all) if (!n.read_at) { unread.all++; unread[n.category]++; }
  let rows = all;
  if (q.channel && q.channel !== 'all') rows = rows.filter((n) => n.category === q.channel);
  if (q.unread) rows = rows.filter((n) => !n.read_at);
  rows.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
  let start = 0;
  if (q.cursor) {
    const [at, id] = Buffer.from(q.cursor, 'base64url').toString('utf8').split('|');
    start = rows.findIndex((n) => n.created_at < at! || (n.created_at === at && n.id < id!));
    if (start < 0) start = rows.length;
  }
  const limit = q.limit ?? 30;
  const page = rows.slice(start, start + limit);
  const last = page.at(-1);
  return { items: page.map(itemDto), unread, next_cursor: last && start + limit < rows.length ? Buffer.from(`${last.created_at}|${last.id}`).toString('base64url') : null };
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
    const rows = (await tx.repo(C.notifications).all({ user_id: user.id })).filter((n) => !n.read_at && (!channel || n.category === channel));
    for (const n of rows) await tx.repo(C.notifications).update(n.id, { read_at: at });
    return { marked: rows.length };
  });
}

// ---------------------------------------------------------------- preferences
export async function getPrefs(req: FastifyRequest) {
  const user = requireUser(req);
  const p = await req.server.deps.store.repo(C.notificationPreferences).findOne({ user_id: user.id });
  return { channels: { ...DEFAULT_CHANNELS, ...(p?.channels ?? {}), emergency_advisories: true }, quiet_hours: p?.quiet_hours ?? DEFAULT_QUIET, locked: ['emergency_advisories'] };
}
export async function putPrefs(req: FastifyRequest, body: { channels?: Partial<Record<PrefChannel, boolean>> | undefined; quiet_hours?: { enabled: boolean; start: string; end: string } | undefined }) {
  const user = requireUser(req);
  if (body.channels?.emergency_advisories === false) throw new AppError(400, 'EMERGENCY_LOCKED', 'Emergency advisories are always on', { field: 'channels.emergency_advisories' });
  if (body.quiet_hours && body.quiet_hours.start === body.quiet_hours.end) throw new AppError(400, 'VALIDATION_FAILED', 'Quiet hours need different start and end times', { field: 'quiet_hours' });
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
const tplDto = (t: NotificationTemplateRow) => ({ key: t.key, name: t.name, when: t.when, title: t.title, body: t.body, status: t.status, edited_by: t.edited_by, updated_at: t.updated_at });
export async function listTemplates(req: FastifyRequest) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, 'Templates');
  return { placeholders: '{title} and {body} are the built-in wording; data keys such as {reference} or {ref} also work.', items: (await req.server.deps.store.repo(C.notificationTemplates).all()).sort((a, b) => a.name.localeCompare(b.name)).map(tplDto) };
}
export async function updateTemplate(req: FastifyRequest, key: string, patch: { title?: string | undefined; body?: string | undefined; status?: 'Active' | 'Paused' | undefined }) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, 'Templates');
  assertCan(ctx.person, TAB, 'Templates', 'Send');
  return req.server.deps.store.run(async (tx) => {
    const t = await tx.repo(C.notificationTemplates).findOne({ key });
    if (!t) throw new AppError(404, 'NOT_FOUND', `No template "${key}"`);
    const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<NotificationTemplateRow>;
    const saved = await tx.repo(C.notificationTemplates).update(t.id, { ...clean, edited_by: ctx.actor.name }, t.version);
    await appendAudit(tx, req, { action: 'notification_template.update', entity: 'notification_template', entity_id: t.id, before: tplDto(t), after: tplDto(saved) });
    return tplDto(saved);
  });
}

// ---------------------------------------------------------------- broadcasts
const bcDto = (b: BroadcastRow, stats?: Record<string, number>) => ({
  id: b.id, title: b.title, body: b.body, category: b.category, level: b.level, audience_barangays: b.audience_barangays, audience: b.audience_barangays.length ? b.audience_barangays.join(', ') : 'Whole LGU',
  status: b.status, scheduled_at: b.scheduled_at, sent_at: b.sent_at, recipients: b.recipients, created_by: b.created_by, created_at: b.created_at,
  delivery: stats ?? { sent: 0, failed: 0, no_device: 0, muted: 0, paused: 0 },
});
async function audience(tx: RepositoryFactory, ctx: StaffContext, names: string[]): Promise<string[]> {
  const out = [...new Set(await Promise.all(names.map(async (n) => (await resolveBarangayRef(tx, { barangay: n }, 'audience_barangays')).name)))];
  if (out.length === 0 && ctx.person.scope !== 'lgu' && !ctx.person.superAdmin) throw new AppError(403, 'OUT_OF_SCOPE', 'Choose your barangays: only LGU-wide staff can send to the whole LGU', { field: 'audience_barangays' });
  for (const b of out) assertInScope(ctx.person, TAB, b);
  return out;
}
const visible = (ctx: StaffContext, b: BroadcastRow) => b.audience_barangays.length === 0 ? ctx.person.superAdmin || ctx.person.scope === 'lgu' : b.audience_barangays.some((x) => inScope(ctx.person, TAB, x));

async function deliveryStats(tx: RepositoryFactory, broadcastIds: Set<string>) {
  const notes = (await tx.repo(C.notifications).all()).filter((n) => n.data['broadcast_id'] && broadcastIds.has(n.data['broadcast_id']));
  const byNote = new Map(notes.map((n) => [n.id, n.data['broadcast_id']!]));
  const out = new Map<string, Record<string, number>>();
  for (const id of broadcastIds) out.set(id, { sent: 0, failed: 0, no_device: 0, muted: 0, paused: 0 });
  for (const l of await tx.repo(C.deliveryLog).all()) {
    const b = l.notification_id ? byNote.get(l.notification_id) : undefined;
    if (b) out.get(b)![l.status] = (out.get(b)![l.status] ?? 0) + 1;
  }
  return out;
}
export async function listBroadcasts(req: FastifyRequest) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, 'Broadcasts');
  const { store } = req.server.deps;
  const rows = (await store.repo(C.broadcasts).all()).filter((b) => visible(ctx, b)).sort((a, b) => b.created_at.localeCompare(a.created_at));
  const stats = await deliveryStats(store, new Set(rows.map((r) => r.id)));
  return { items: rows.map((b) => bcDto(b, stats.get(b.id))) };
}
export async function createBroadcast(req: FastifyRequest, body: { title: string; body: string; category?: BroadcastRow['category'] | undefined; level?: BroadcastRow['level'] | undefined; audience_barangays?: string[] | undefined; scheduled_at?: string | undefined }) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, 'Broadcasts');
  assertCan(ctx.person, TAB, 'Broadcasts', 'Send');
  const { store, clock, jobs } = req.server.deps;
  const now = clock.now();
  const when = body.scheduled_at ? new Date(body.scheduled_at) : now;
  if (when.getTime() < now.getTime() - 60_000) throw new AppError(400, 'VALIDATION_FAILED', 'scheduled_at is in the past', { field: 'scheduled_at' });
  return store.run(async (tx) => {
    const row = await tx.repo(C.broadcasts).insert({
      title: body.title.trim(), body: body.body.trim(), category: body.category ?? 'advisories', level: body.level ?? 'info', audience_barangays: await audience(tx, ctx, body.audience_barangays ?? []),
      status: 'Scheduled', scheduled_at: when.toISOString(), sent_at: null, recipients: 0, created_by: ctx.actor.name, created_by_user_id: ctx.user.id,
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
    await appendAudit(tx, req, { action: 'broadcast.cancel', entity: 'broadcast', entity_id: b.id, before: { status: b.status }, after: { status: 'Cancelled' } });
    return bcDto(saved);
  });
}
/** Job: fans a broadcast out to the residents of its audience (preferences apply; dedupe per resident). */
export async function sendBroadcast(deps: Deps, id: string) {
  const { store, notifier, clock } = deps;
  await store.run(async (tx) => {
    const b = await tx.repo(C.broadcasts).get(id);
    if (!b || b.status !== 'Scheduled') return;
    const accounts = (await tx.repo(C.residentAccounts).all()).filter((a) => !a.blocked && (b.audience_barangays.length === 0 || b.audience_barangays.includes(a.barangay)));
    let n = 0;
    for (const a of accounts) {
      const row = await notifier.notify(tx, {
        user_id: a.user_id, category: b.category, kind: 'broadcast', level: b.level, title: b.title, body: b.body, dedupe_key: `broadcast:${b.id}`,
        deep_link: 'milagros://inbox', data: { broadcast_id: b.id },
      });
      if (row) n++;
    }
    await tx.repo(C.broadcasts).update(b.id, { status: 'Sent', sent_at: clock.now().toISOString(), recipients: n });
  });
}

// ---------------------------------------------------------------- delivery log
export async function deliveryLog(req: FastifyRequest, q: { broadcast_id?: string | undefined; status?: string | undefined; limit?: number | undefined }) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, 'Delivery log');
  const { store } = req.server.deps;
  const [logs, notes, accounts] = await Promise.all([store.repo(C.deliveryLog).all(), store.repo(C.notifications).all(), store.repo(C.residentAccounts).all()]);
  const noteBy = new Map(notes.map((n) => [n.id, n]));
  const brgyBy = new Map(accounts.map((a) => [a.user_id, a.barangay]));
  let rows = logs.filter((l) => { const b = l.user_id ? brgyBy.get(l.user_id) : undefined; return b ? inScope(ctx.person, TAB, b) : ctx.person.superAdmin || ctx.person.scope === 'lgu'; });
  if (q.broadcast_id) rows = rows.filter((l) => l.notification_id && noteBy.get(l.notification_id)?.data['broadcast_id'] === q.broadcast_id);
  if (q.status) rows = rows.filter((l) => l.status === q.status);
  const summary = { sent: 0, failed: 0, no_device: 0, muted: 0, paused: 0 };
  for (const l of rows) summary[l.status]++;
  rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
  return {
    summary,
    items: rows.slice(0, q.limit ?? 100).map((l) => {
      const n = l.notification_id ? noteBy.get(l.notification_id) : undefined;
      return { id: l.id, at: l.created_at, status: l.status, transport: l.transport, provider: l.provider, error: l.error, kind: n?.kind ?? null, title: n?.title ?? null, barangay: l.user_id ? brgyBy.get(l.user_id) ?? null : null, broadcast_id: n?.data['broadcast_id'] ?? null };
    }),
  };
}

// ---------------------------------------------------------------- opt-in Balita/Events and reminders
/** Notifies residents who opted in (the notifier drops everyone else); a barangay item goes only to that barangay. */
export async function fanOut(deps: Deps, input: { category: 'balita' | 'events'; kind: string; title: string; body: string; deep_link: string; barangay: string | null; event_id: string; data: Record<string, string> }) {
  const { store, notifier } = deps;
  await store.run(async (tx) => {
    const accounts = (await tx.repo(C.residentAccounts).all()).filter((a) => !a.blocked && (!input.barangay || a.barangay === input.barangay));
    for (const a of accounts) await notifier.notify(tx, { user_id: a.user_id, category: input.category, kind: input.kind, level: 'info', title: input.title, body: input.body, deep_link: input.deep_link, event_id: input.event_id, data: input.data });
  });
}
/** Job: reminds residents who marked an event Interested, the day before it starts (once). */
export async function remindEvents(deps: Deps) {
  const { store, notifier, clock } = deps;
  const tomorrow = manilaDate(new Date(clock.now().getTime() + 86_400_000));
  await store.run(async (tx) => {
    const events = (await tx.repo(C.calendarEvents).all({ status: 'Published' })).filter((e) => e.starts_on === tomorrow);
    for (const e of events) {
      for (const i of await tx.repo(C.eventInterests).all({ event_id: e.id })) {
        await notifier.notify(tx, {
          user_id: i.user_id, category: 'events', kind: 'event.reminder', level: 'info', title: 'Your event is coming up', body: `${e.title} is tomorrow (${e.time_label}) at ${e.venue}.`,
          deep_link: `milagros://events/${e.id}`, dedupe_key: `event-reminder:${e.id}`, data: { event_id: e.id }, requested: true,
        });
      }
    }
  });
}

// ---------------------------------------------------------------- seed
const tpl = (key: string, name: string, when: string): NewRow<NotificationTemplateRow> => ({ key, name, when, title: '{title}', body: '{body}', status: 'Active', edited_by: null });
/** The portal's 12 templates, mapped to the kinds the server sends. Wording defaults to the built-in text. */
export const TEMPLATE_SEED: NewRow<NotificationTemplateRow>[] = [
  tpl('verification.approved', 'Verification approved', 'A resident is verified'),
  tpl('verification.rejected', 'Verification rejected', 'A verification is rejected'),
  tpl('request.submitted', 'Request received', 'A request is submitted'),
  tpl('request.flagged', 'Requirements needed', 'Status is Under Review'),
  tpl('request.ready', 'Mark to Release', 'Status is Mark to Release'),
  tpl('event.reminder', 'Event reminder', 'An Interested event is near'),
  tpl('request.approved', 'Request approved', 'Status is Approved'),
  tpl('request.rejected', 'Request not approved', 'Status is Rejected'),
  tpl('request.released', 'Released', 'Status is Released'),
  tpl('payment.paid', 'Payment received', 'A payment is confirmed'),
  tpl('request.appeal_granted', 'Appeal granted', 'An appeal is granted'),
  tpl('advisory.published', 'Advisory', 'An advisory is published (emergency ones cannot be paused)'),
];
export async function seedTemplates(store: Deps['store']) {
  return store.run(async (tx) => {
    let n = 0;
    for (const t of TEMPLATE_SEED) if (!(await tx.repo(C.notificationTemplates).findOne({ key: t.key }))) { await tx.repo(C.notificationTemplates).insert(structuredClone(t)); n++; }
    return { inserted: n };
  });
}
export { CHANNELS };
