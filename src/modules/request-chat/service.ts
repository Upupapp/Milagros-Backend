import type { FastifyRequest } from 'fastify';
import { C, type ChatSender, type RequestChatMessageRow, type RequestChatRow, type RequestRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { DAY_MS, manilaDate } from '../../lib/time.ts';
import { UniqueViolationError, VersionConflictError, type RepositoryFactory } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { canOpenSub } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { requireStaff, scopeIn } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange } from '../audit/no-change.ts';
import { KIND_SUBS } from '../catalog/service.ts';
import type { EventBus } from '../events/bus.ts';
import { attachFile, signedFileUrl } from '../files/service.ts';
import { appealDeadline } from '../requests/dto.ts';
import { assertNoFullId } from '../requests/id-check.ts';
import { myRequest } from '../requests/service.ts';
import { PICKUP_SUBS, requestForStaff } from '../requests/staff.ts';
import { assertCanReply, canReply } from './offices.ts';
import { autoReplyText, fieldError, settingsFor, withinHours } from './settings.ts';

/** Days a chat stays open after its request is closed (owner decision 2, 12 Nov 2026). */
export const CHAT_OPEN_DAYS = 30;
/** Message text limit, after trimming (contract). */
export const CHAT_BODY_MAX = 2000;
/** Messages per read (contract cap). */
const PAGE = 500;
const AUTO_LABEL = 'Automatic reply';
export const CHAT_EVENT = 'request.chat_message';
/** Staff messages of one chat within this time of the last notified one share its inbox notice (contract: "may collapse"). */
const CHAT_NOTICE_WINDOW_MS = 2 * 60_000;

interface ChatState { open: boolean; closes_at: string | null; closed_reason: 'request_closed' | null }

/** The instant the request became final, or null while it is not (an appeal still possible or pending keeps it open). */
function finalAt(r: RequestRow): string | null {
  const lastAt = (status: string) => [...r.status_history].reverse().find((h) => h.status === status)?.at ?? null;
  switch (r.status) {
    case 'Released': case 'Completed': case 'Cancelled': case 'Archived':
      return r.closed_at ?? lastAt(r.status) ?? r.updated_at;
    case 'Rejected': {
      // Appealed once already (denied, or granted and rejected again): final now. Otherwise final when the appeal days end.
      if (r.appeal) return r.closed_at ?? r.rejected_at ?? lastAt('Rejected') ?? r.updated_at;
      const last = appealDeadline(r);
      return last ? new Date(Date.parse(`${last}T00:00:00.000+08:00`) + DAY_MS).toISOString() : r.closed_at ?? r.updated_at;
    }
    default:
      return null;
  }
}

/**
 * Open from submission. After the request is Released, Rejected (final), Completed or Cancelled it stays open
 * CHAT_OPEN_DAYS, then reads only for both sides. A rejection that can still be appealed counts as final only once
 * its appeal days end, so `closes_at` is already set while it stays open.
 */
export function chatState(r: RequestRow, now: Date): ChatState {
  const at = finalAt(r);
  if (!at) return { open: true, closes_at: null, closed_reason: null };
  const closes = new Date(Date.parse(at) + CHAT_OPEN_DAYS * DAY_MS).toISOString();
  const open = now.toISOString() < closes;
  return { open, closes_at: closes, closed_reason: open ? null : 'request_closed' };
}

function assertOpen(r: RequestRow, now: Date) {
  const s = chatState(r, now);
  if (!s.open) throw new AppError(409, 'CHAT_CLOSED', `This chat closed on ${s.closes_at!.slice(0, 10)}, ${CHAT_OPEN_DAYS} days after the request was closed. It can still be read.`, { closes_at: s.closes_at });
}

const requestCard = (r: RequestRow) => ({ request_id: r.id, reference: r.reference_no, type_name: r.type_name, kind: r.kind, status: r.status, office_name: r.office });
/** The first 120 characters (list preview and notice text). */
const preview = (m: Pick<RequestChatMessageRow, 'body'>) => (m.body === null ? null : m.body.slice(0, 120));
const lastDto = (c: RequestChatRow | null) => (c?.last_message ? { from: c.last_message.from, body_preview: c.last_message.body_preview, has_photo: c.last_message.has_photo, at: c.last_message.at } : null);

async function threadOf(tx: RepositoryFactory, requestId: string): Promise<RequestChatMessageRow[]> {
  return (await tx.repo(C.requestChatMessages).find({ where: { request_id: requestId } })).sort((a, b) => a.seq - b.seq);
}

/** The message DTO both sides read. A photo carries a short-lived signed URL (GET /files/{id}/url gives a fresh one). */
async function messageDtos(req: FastifyRequest, tx: RepositoryFactory, rows: RequestChatMessageRow[]) {
  return Promise.all(rows.map(async (m) => {
    const file = m.photo_file_id ? await tx.repo(C.files).get(m.photo_file_id) : null;
    const photo = file && !file.deleted_at
      ? { file_id: file.id, url: signedFileUrl(req, file.id).url, ...(file.width ? { width: file.width } : {}), ...(file.height ? { height: file.height } : {}) }
      : null;
    return { id: m.id, request_id: m.request_id, from: m.from, author_label: m.author_label, body: m.body, photo, at: m.at, client_uuid: m.client_uuid };
  }));
}

async function threadView(req: FastifyRequest, tx: RepositoryFactory, r: RequestRow, after: string | undefined) {
  const all = await threadOf(tx, r.id);
  let from = 0;
  if (after) {
    const i = all.findIndex((m) => m.id === after);
    if (i === -1) throw fieldError('after', 'That message is not in this chat');
    from = i + 1;
  }
  const page = all.slice(from, from + PAGE);
  return { messages: await messageDtos(req, tx, page), has_more: all.length > from + PAGE };
}

// ---------------------------------------------------------------- posting
interface PostInput { client_uuid: string; body?: string | undefined; file_id?: string | undefined }
interface Sender { from: Exclude<ChatSender, 'auto'>; label: string; userId: string }

/** Validates the text: 1 to 2000 characters after trimming; may be left out only when a photo is sent. */
function cleanBody(input: PostInput): string | null {
  const text = input.body?.trim() ?? '';
  if (!text && !input.file_id) throw fieldError('body', 'Write a message or add a photo');
  if (text.length > CHAT_BODY_MAX) throw fieldError('body', `A message can be at most ${CHAT_BODY_MAX} characters`);
  return text || null;
}

/**
 * Appends one message in the caller's unit of work and moves the thread's summary, markers and unread counts. The
 * sender has read everything up to their own message. Staff and automatic messages emit `request.chat_message`
 * (the resident's notice is written by its handler; `events` null writes none). Used by the routes and the demo seed.
 */
export async function appendMessage(
  tx: RepositoryFactory, events: Pick<EventBus, 'emit'> | null, r: RequestRow,
  m: { from: ChatSender; label: string; userId: string | null; body: string | null; photoFileId: string | null; clientUuid: string | null; at: string },
  ctx: { actor_user_id: string | null; request_id?: string | null },
): Promise<RequestChatMessageRow> {
  // Historical imports: a past record no resident account is linked to has nobody to chat with.
  if (!r.applicant_user_id) throw new AppError(409, 'NO_RESIDENT_ACCOUNT', 'This past record is not linked to a resident account, so there is no one to message.');
  const chats = tx.repo(C.requestChats);
  const chat = (await chats.findOne({ request_id: r.id })) ?? await chats.insert({
    id: r.id, request_id: r.id, applicant_user_id: r.applicant_user_id, kind: r.kind, item: r.item, barangay: r.barangay, office: r.office,
    message_count: 0, last_message: null, last_message_at: null, resident_read_up_to: null, staff_read_up_to: null, resident_unread: 0, staff_unread: 0, last_auto_reply_day: null, last_staff_notice_at: null,
  });
  const row = await tx.repo(C.requestChatMessages).insert({
    request_id: r.id, seq: chat.message_count + 1, from: m.from, author_label: m.label, author_user_id: m.userId, body: m.body, photo_file_id: m.photoFileId, at: m.at, client_uuid: m.clientUuid,
  });
  const resident = m.from === 'resident';
  // Staff messages within CHAT_NOTICE_WINDOW_MS of the last one the resident was told about share that notice.
  const notify = !resident && (m.from === 'auto' || !chat.last_staff_notice_at || Date.parse(row.at) - Date.parse(chat.last_staff_notice_at) >= CHAT_NOTICE_WINDOW_MS);
  await chats.update(chat.id, {
    ...(notify && m.from === 'staff' ? { last_staff_notice_at: row.at } : {}),
    message_count: row.seq,
    last_message: { from: m.from, body_preview: preview(row), has_photo: row.photo_file_id !== null, at: row.at, message_id: row.id },
    last_message_at: row.at,
    // The office/item/barangay follow the request (kept for the staff list's indexed filters).
    kind: r.kind, item: r.item, barangay: r.barangay, office: r.office,
    ...(resident
      ? { resident_read_up_to: row.id, resident_unread: 0, staff_unread: chat.staff_unread + 1 }
      : m.from === 'staff'
        ? { staff_read_up_to: row.id, staff_unread: 0, resident_unread: chat.resident_unread + 1 }
        : { resident_unread: chat.resident_unread + 1, last_auto_reply_day: manilaDate(new Date(row.at)) }),
  }, chat.version);
  if (notify && events) {
    await events.emit(tx, {
      type: CHAT_EVENT, entity: 'request', entity_id: r.id,
      payload: { user_id: r.applicant_user_id, reference: r.reference_no, office_name: r.office, from: m.from, message_id: row.id, preview: preview(row) ?? '', has_photo: row.photo_file_id !== null, at: row.at },
    }, ctx);
  }
  return row;
}

/** The same `client_uuid` from the same sender again: the message it made (it must be this chat's). */
async function replayOf(tx: RepositoryFactory, userId: string, r: RequestRow, clientUuid: string) {
  const prior = await tx.repo(C.requestChatMessages).findOne({ author_user_id: userId, client_uuid: clientUuid });
  if (prior && prior.request_id !== r.id) throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This message was already sent in another chat. Send it again as a new message.', { field: 'client_uuid' });
  return prior;
}

async function post(req: FastifyRequest, r: RequestRow, sender: Sender, input: PostInput) {
  const { store, clock, events } = req.server.deps;
  const run = () => store.run(async (tx) => {
    const prior = await replayOf(tx, sender.userId, r, input.client_uuid);
    if (prior) return { replay: true, dto: (await messageDtos(req, tx, [prior]))[0]! };
    const fresh = await tx.repo(C.requests).require(r.id);
    const now = clock.now();
    assertOpen(fresh, now);
    const body = cleanBody(input);
    if (sender.from === 'staff') assertNoFullId('body', body);
    let photo: string | null = null;
    if (input.file_id) {
      const file = await attachFile(tx, input.file_id, { entity: 'request_chat', entity_id: fresh.id }, { purposes: ['chat_photo'], ownerUserId: sender.userId, field: 'file_id' });
      // A photo staff send belongs to the resident's record too: the resident may open it (files/service.ts assertCanRead).
      if (sender.from === 'staff') await tx.repo(C.files).update(file.id, { subject_user_id: fresh.applicant_user_id, barangay: fresh.barangay, barangay_id: fresh.barangay_id });
      photo = file.id;
    }
    const at = now.toISOString();
    const ctx = { actor_user_id: sender.userId, request_id: req.id };
    const row = await appendMessage(tx, events, fresh, { from: sender.from, label: sender.label, userId: sender.userId, body, photoFileId: photo, clientUuid: input.client_uuid, at }, ctx);
    // After hours: one automatic reply per chat per Manila day, when the office turned it on.
    let auto: RequestChatMessageRow | null = null;
    if (sender.from === 'resident') {
      const settings = await settingsFor(tx, fresh.office);
      const chat = await tx.repo(C.requestChats).require(fresh.id);
      const days = settings.auto_reply.hours.days;
      if (settings.auto_reply.enabled && !withinHours(days, now) && chat.last_auto_reply_day !== manilaDate(now)) {
        auto = await appendMessage(tx, events, fresh, { from: 'auto', label: AUTO_LABEL, userId: null, body: autoReplyText(settings.auto_reply.message, days, now), photoFileId: null, clientUuid: null, at }, ctx);
      }
    }
    await appendAudit(tx, req, {
      action: 'request.chat_message', entity: 'request', entity_id: fresh.id, before: null,
      after: { message_id: row.id, from: row.from, has_photo: row.photo_file_id !== null, ...(auto ? { auto_reply_message_id: auto.id } : {}) },
    });
    return { replay: false, dto: (await messageDtos(req, tx, [row]))[0]! };
  });
  try {
    return await run();
  } catch (err) {
    // Two sends of the same client_uuid at once: the loser answers with the winner's message (the replay check).
    // Two posts in the same chat at once: the second is written after the first (next seq).
    if (!(err instanceof UniqueViolationError) && !(err instanceof VersionConflictError)) throw err;
    return run();
  }
}

/**
 * The resident read the chat up to `target`: their unread `request.chat_message` inbox notices for this request whose
 * message is at or before it become read, the way POST /citizen/notifications/{id}/read marks one (`read_at`), so the
 * bell stops counting messages already read in the chat. A notice names its message through its outbox event
 * (`event_id` → payload.message_id); one that cannot be traced is read when it was written before the next office
 * message after `target` (the notice is written just after its message).
 */
async function readChatNotices(tx: RepositoryFactory, r: RequestRow, all: RequestChatMessageRow[], target: RequestChatMessageRow, at: string) {
  if (!r.applicant_user_id) return;
  const notices = (await tx.repo(C.notifications).find({ where: { user_id: r.applicant_user_id, kind: CHAT_EVENT, read_at: null } }))
    .filter((n) => n.data['request_id'] === r.id);
  if (!notices.length) return;
  const seqOf = new Map(all.map((m) => [m.id, m.seq]));
  const next = all.find((m) => m.seq > target.seq && m.from !== 'resident')?.at ?? null;
  for (const n of notices) {
    const event = n.event_id ? await tx.repo(C.outboxEvents).get(n.event_id) : null;
    const seq = seqOf.get(String(event?.payload['message_id'] ?? ''));
    const covered = seq !== undefined ? seq <= target.seq : next === null || n.created_at < next;
    if (covered) await tx.repo(C.notifications).update(n.id, { read_at: at });
  }
}

/**
 * Moves a read marker forward to `upTo` (a message of this chat) and recounts what is still unread on that side. A
 * resident read also marks their chat notices up to that message read (readChatNotices), even when the marker is
 * already there (a notice can be written after the chat was read).
 */
async function markRead(tx: RepositoryFactory, r: RequestRow, side: 'resident' | 'staff', upTo: string, at: string, move = true) {
  const chats = tx.repo(C.requestChats);
  const chat = await chats.findOne({ request_id: r.id });
  const all = chat ? await threadOf(tx, r.id) : [];
  const target = all.find((m) => m.id === upTo);
  if (!chat || !target) throw fieldError('up_to', 'That message is not in this chat');
  if (!move) return;
  if (side === 'resident') await readChatNotices(tx, r, all, target, at);
  const marker = side === 'resident' ? chat.resident_read_up_to : chat.staff_read_up_to;
  const current = all.find((m) => m.id === marker)?.seq ?? 0;
  if (target.seq <= current) return;
  const unread = all.filter((m) => m.seq > target.seq && (side === 'resident' ? m.from !== 'resident' : m.from === 'resident')).length;
  await chats.update(chat.id, side === 'resident' ? { resident_read_up_to: target.id, resident_unread: unread } : { staff_read_up_to: target.id, staff_unread: unread }, chat.version);
}

// ---------------------------------------------------------------- resident
export async function residentChats(req: FastifyRequest) {
  const { user } = await requireCitizen(req);
  const { store, clock } = req.server.deps;
  const now = clock.now();
  const requests = await store.repo(C.requests).find({ where: { applicant_user_id: user.id } });
  const chats = new Map((await store.repo(C.requestChats).find({ where: { applicant_user_id: user.id } })).map((c) => [c.request_id, c]));
  const items = requests.map((r) => {
    const c = chats.get(r.id) ?? null;
    return { ...requestCard(r), last_message: lastDto(c), unread_count: c?.resident_unread ?? 0, state: chatState(r, now), sort: [c?.last_message_at ?? '', r.submitted_at, r.id] as const };
  });
  // Last message first, then the newest request; a request with no message sorts by when it was filed.
  items.sort((a, b) => b.sort[0].localeCompare(a.sort[0]) || b.sort[1].localeCompare(a.sort[1]) || b.sort[2].localeCompare(a.sort[2]));
  return { items: items.map(({ sort: _s, ...rest }) => rest), unread_total: items.reduce((n, i) => n + i.unread_count, 0) };
}

export async function residentThread(req: FastifyRequest, id: string, after: string | undefined) {
  const { user } = await requireCitizen(req);
  const { store, clock } = req.server.deps;
  const r = await myRequest(store, user.id, id);
  const chat = await store.repo(C.requestChats).findOne({ request_id: r.id });
  return { request: requestCard(r), state: chatState(r, clock.now()), ...(await threadView(req, store, r, after)), staff_read_up_to: chat?.staff_read_up_to ?? null };
}

export async function residentPost(req: FastifyRequest, id: string, input: PostInput) {
  const { user } = await requireCitizen(req);
  const r = await myRequest(req.server.deps.store, user.id, id);
  return post(req, r, { from: 'resident', label: r.applicant_name, userId: user.id }, input);
}

export async function residentRead(req: FastifyRequest, id: string, upTo: string) {
  const { user } = await requireCitizen(req);
  const { store, clock } = req.server.deps;
  await store.run(async (tx) => markRead(tx, await myRequest(tx, user.id, id), 'resident', upTo, clock.now().toISOString()));
}

// ---------------------------------------------------------------- staff
/** A staff member's label in a chat: their role title, never a personal name (owner decision 1). */
const staffLabel = (req: FastifyRequest) => req.staffCtx!.profile.role_title || 'LGU staff';

export async function staffChats(req: FastifyRequest, q: { filter?: 'all' | 'unread' | undefined; kind?: 'dokyu' | 'tulong' | undefined; office?: string | undefined }) {
  const { person } = await requireStaff(req);
  const { store, clock } = req.server.deps;
  const now = clock.now();
  const out = [];
  for (const kind of ['dokyu', 'tulong'] as const) {
    if (q.kind && q.kind !== kind) continue;
    // The request opens from its queue or its pickup/payout list (requestForStaff).
    if (!canOpenSub(person, kind, subSlug(KIND_SUBS[kind].queue)) && !canOpenSub(person, kind, subSlug(PICKUP_SUBS[kind]))) continue;
    const chats = await store.repo(C.requestChats).find({ where: { kind, ...(q.office ? { office: q.office } : {}) }, in: scopeIn<RequestChatRow>(person, kind, { barangay: 'barangay', item: 'item' }) });
    for (const c of chats) {
      if (!c.last_message || (q.filter === 'unread' && c.staff_unread === 0)) continue;
      const r = await store.repo(C.requests).get(c.request_id);
      if (!r) continue;
      out.push({
        ...requestCard(r), barangay: r.barangay, applicant_label: r.applicant_name, last_message: lastDto(c), unread_count: c.staff_unread,
        state: chatState(r, now), can_reply: canReply(person, r),
      });
    }
  }
  out.sort((a, b) => (b.last_message?.at ?? '').localeCompare(a.last_message?.at ?? '') || b.request_id.localeCompare(a.request_id));
  return { items: out, unread_total: out.reduce((n, i) => n + i.unread_count, 0) };
}

export async function staffThread(req: FastifyRequest, id: string, after: string | undefined) {
  const { person } = await requireStaff(req);
  const { store, clock } = req.server.deps;
  const r = await requestForStaff(store, person, id);
  const chat = await store.repo(C.requestChats).findOne({ request_id: r.id });
  return {
    request: requestCard(r), state: chatState(r, clock.now()), ...(await threadView(req, store, r, after)),
    resident_read_up_to: chat?.resident_read_up_to ?? null, can_reply: canReply(person, r),
  };
}

export async function staffPost(req: FastifyRequest, id: string, input: PostInput) {
  const ctx = await requireStaff(req);
  const r = await requestForStaff(req.server.deps.store, ctx.person, id);
  assertCanReply(ctx.person, r);
  const out = await post(req, r, { from: 'staff', label: staffLabel(req), userId: ctx.user.id }, input);
  // A replay changed nothing, so it leaves no audit row (audit.ts invariant).
  if (out.replay) markNoChange(req);
  return out;
}

/**
 * Staff read marker, shared by the office (it is what the resident sees as "Read"). Only someone who can reply moves
 * it, so a View-only reader does not clear the office's unread count. Not audited: it records reading, not a change to
 * the request (the route marks it a no-change write for the audit invariant).
 */
export async function staffRead(req: FastifyRequest, id: string, upTo: string) {
  const { person } = await requireStaff(req);
  const { store, clock } = req.server.deps;
  await store.run(async (tx) => {
    const r = await requestForStaff(tx, person, id);
    await markRead(tx, r, 'staff', upTo, clock.now().toISOString(), canReply(person, r));
  });
  markNoChange(req);
}

/** Retention: a chat goes with its request (its photos are marked deleted; the file sweep removes the bytes). */
export async function deleteRequestChat(tx: RepositoryFactory, requestId: string, at: string): Promise<number> {
  const messages = await tx.repo(C.requestChatMessages).find({ where: { request_id: requestId } });
  for (const m of messages) {
    if (m.photo_file_id) {
      const f = await tx.repo(C.files).get(m.photo_file_id);
      if (f && !f.deleted_at) await tx.repo(C.files).update(f.id, { deleted_at: at });
    }
    await tx.repo(C.requestChatMessages).delete(m.id);
  }
  const chat = await tx.repo(C.requestChats).findOne({ request_id: requestId });
  if (chat) await tx.repo(C.requestChats).delete(chat.id);
  return messages.length;
}
