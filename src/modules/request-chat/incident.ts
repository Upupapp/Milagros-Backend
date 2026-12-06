import type { FastifyRequest } from 'fastify';
import { C, type ChatSender, type CommandCaseRow, type IncidentChatMessageRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { manilaDate } from '../../lib/time.ts';
import { UniqueViolationError, VersionConflictError, type RepositoryFactory } from '../../ports/repository.ts';
import { can, type Person } from '../access/engine.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange } from '../audit/no-change.ts';
import { item as COMMAND_ITEM, own, scoped, viewableFilters } from '../command/access.ts';
import type { EventBus } from '../events/bus.ts';
import { attachFile } from '../files/service.ts';
import { COMMAND_PHASE_LABEL } from '../notifications/case-notices.ts';
import { assertNoFullId } from '../requests/id-check.ts';
import { INCIDENT_TYPES } from '../sakuna/service.ts';
import {
  AUTO_LABEL,
  CHAT_NOTICE_WINDOW_MS,
  CHAT_OPEN_DAYS,
  PAGE,
  cleanBody,
  lastDto,
  photoOf,
  preview,
  staffLabel,
  stateFrom,
  type ChatState,
  type PostInput,
  type Sender,
} from './common.ts';
import { autoReplyText, fieldError, settingsFor, withinHours } from './settings.ts';
import { formatDate } from '../../lib/format-date.ts';

/**
 * Incident report chat (owner, 23 Nov 2026: "remember the chat mechanic for the tulong? can you also implement that for
 * dokyu and reporting in sakuna?"). One chat per Sakuna incident report a resident filed from the app
 * (`/citizen/command-reports`), between that resident and the Command & response staff who can open the report. Same
 * mechanics and shapes as the request chat (service.ts): text and photos, read markers, unread counts, the notice
 * window, the office's after-hours automatic reply. Reading follows GET /staff/command-incidents/{id} (Command & response
 * View, the command office and disaster assignment, the barangay scope); replying also needs the Respond action. A report
 * with no resident account (staff intake) has no chat. Not an emergency channel: the clients say so (docs).
 */
export const INCIDENT_CHAT_EVENT = 'command.chat_message';
/** The Command & response action that works a report and so answers its chat (no new grantable action). */
const REPLY_ACTION = 'Respond';

/** Incident type → the label the app shows (mobile service_catalog_mock.dart incident kinds). */
const TYPE_LABEL: Record<string, string> = { sos: 'SOS / emergency help', rescue: 'Rescue', ...INCIDENT_TYPES };
/** The app's status label for a phase (mobile `commandPhaseStatus`; `legacy_closed` reads Archived there). */
const statusOf = (c: CommandCaseRow) => (c.phase === 'legacy_closed' ? 'Archived' : COMMAND_PHASE_LABEL[c.phase]);

/** When the report was closed (its last public update in the closed phase), or null while it is open or reopened. */
function closedAt(c: CommandCaseRow): string | null {
  if (c.phase !== 'closed' && c.phase !== 'legacy_closed') return null;
  return [...c.public_updates].reverse().find((u) => u.phase === c.phase)?.recorded_at ?? c.updated_at;
}

/** Open while the report is open; CHAT_OPEN_DAYS after it is closed it reads only for both sides. Reopening opens it again. */
function incidentChatState(c: CommandCaseRow, now: Date): ChatState {
  return stateFrom(closedAt(c), now);
}

function assertOpen(c: CommandCaseRow, now: Date) {
  const s = incidentChatState(c, now);
  if (!s.open)
    throw new AppError(
      409,
      'CHAT_CLOSED',
      `This chat closed on ${formatDate(s.closes_at!)}, ${CHAT_OPEN_DAYS} days after the report was closed. It can still be read.`,
      { closes_at: s.closes_at },
    );
}

const officeName = async (tx: RepositoryFactory, c: CommandCaseRow) => (await tx.repo(C.offices).get(c.office_id))?.name ?? '';

/** The request chat's card, for a report: `request_id` is the report id, `reference` its IR- reference, `kind` `incident`. */
const incidentCard = (c: CommandCaseRow, office: string) => ({
  request_id: c.id,
  reference: c.ref,
  type_name: TYPE_LABEL[c.intake.type] ?? 'Incident report',
  kind: 'incident' as const,
  status: statusOf(c),
  office_name: office,
});

async function threadOf(tx: RepositoryFactory, id: string): Promise<IncidentChatMessageRow[]> {
  return (await tx.repo(C.incidentChatMessages).find({ where: { incident_id: id } })).sort((a, b) => a.seq - b.seq);
}

/** The request chat's message DTO: `request_id` carries the report id, so clients reuse one model. */
async function messageDtos(req: FastifyRequest, tx: RepositoryFactory, rows: IncidentChatMessageRow[]) {
  return Promise.all(
    rows.map(async (m) => ({
      id: m.id,
      request_id: m.incident_id,
      from: m.from,
      author_label: m.author_label,
      body: m.body,
      photo: await photoOf(req, tx, m.photo_file_id),
      at: m.at,
      client_uuid: m.client_uuid,
    })),
  );
}

async function threadView(req: FastifyRequest, tx: RepositoryFactory, c: CommandCaseRow, after: string | undefined) {
  const all = await threadOf(tx, c.id);
  let from = 0;
  if (after) {
    const i = all.findIndex((m) => m.id === after);
    if (i === -1) throw fieldError('after', 'That message is not in this chat');
    from = i + 1;
  }
  const page = all.slice(from, from + PAGE);
  return { messages: await messageDtos(req, tx, page), has_more: all.length > from + PAGE };
}

/** A report filed by a resident has someone to chat with; a staff intake (no resident account) does not. */
function ownerOf(c: CommandCaseRow): string {
  if (!c.owner_user_id)
    throw new AppError(409, 'NO_RESIDENT_ACCOUNT', 'This report was not filed from a resident account, so there is no one to message.');
  return c.owner_user_id;
}

/** Whether the person may reply in the chat of a report they can open: the Respond action on Command & response. */
const canReplyIncident = (p: Person) => can(p, 'sakuna', COMMAND_ITEM, REPLY_ACTION);

/**
 * Appends one message in the caller's unit of work and moves the thread's summary, markers and unread counts (as
 * request chat `appendMessage`). Staff and automatic messages emit `command.chat_message` (`events` null writes none).
 */
export async function appendIncidentMessage(
  tx: RepositoryFactory,
  events: Pick<EventBus, 'emit'> | null,
  c: CommandCaseRow,
  m: {
    from: ChatSender;
    label: string;
    userId: string | null;
    body: string | null;
    photoFileId: string | null;
    clientUuid: string | null;
    at: string;
  },
  ctx: { actor_user_id: string | null; request_id?: string | null },
): Promise<IncidentChatMessageRow> {
  const owner = ownerOf(c);
  const office = await officeName(tx, c);
  const chats = tx.repo(C.incidentChats);
  const chat =
    (await chats.findOne({ incident_id: c.id })) ??
    (await chats.insert({
      id: c.id,
      incident_id: c.id,
      owner_user_id: owner,
      office_id: c.office_id,
      office,
      barangay: c.barangay,
      message_count: 0,
      last_message: null,
      last_message_at: null,
      resident_read_up_to: null,
      staff_read_up_to: null,
      resident_unread: 0,
      staff_unread: 0,
      last_auto_reply_day: null,
      last_staff_notice_at: null,
    }));
  const row = await tx.repo(C.incidentChatMessages).insert({
    incident_id: c.id,
    seq: chat.message_count + 1,
    from: m.from,
    author_label: m.label,
    author_user_id: m.userId,
    body: m.body,
    photo_file_id: m.photoFileId,
    at: m.at,
    client_uuid: m.clientUuid,
  });
  const resident = m.from === 'resident';
  const notify =
    !resident &&
    (m.from === 'auto' ||
      !chat.last_staff_notice_at ||
      Date.parse(row.at) - Date.parse(chat.last_staff_notice_at) >= CHAT_NOTICE_WINDOW_MS);
  await chats.update(
    chat.id,
    {
      ...(notify && m.from === 'staff' ? { last_staff_notice_at: row.at } : {}),
      message_count: row.seq,
      last_message: { from: m.from, body_preview: preview(row), has_photo: row.photo_file_id !== null, at: row.at, message_id: row.id },
      last_message_at: row.at,
      office_id: c.office_id,
      office,
      barangay: c.barangay,
      ...(resident
        ? { resident_read_up_to: row.id, resident_unread: 0, staff_unread: chat.staff_unread + 1 }
        : m.from === 'staff'
          ? { staff_read_up_to: row.id, staff_unread: 0, resident_unread: chat.resident_unread + 1 }
          : { resident_unread: chat.resident_unread + 1, last_auto_reply_day: manilaDate(new Date(row.at)) }),
    },
    chat.version,
  );
  if (notify && events) {
    await events.emit(
      tx,
      {
        type: INCIDENT_CHAT_EVENT,
        entity: 'incident',
        entity_id: c.id,
        payload: {
          user_id: owner,
          ref: c.ref,
          office_name: office,
          from: m.from,
          message_id: row.id,
          preview: preview(row) ?? '',
          has_photo: row.photo_file_id !== null,
          at: row.at,
        },
      },
      ctx,
    );
  }
  return row;
}

async function replayOf(tx: RepositoryFactory, userId: string, c: CommandCaseRow, clientUuid: string) {
  const prior = await tx.repo(C.incidentChatMessages).findOne({ author_user_id: userId, client_uuid: clientUuid });
  if (prior && prior.incident_id !== c.id)
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This message was already sent in another chat. Send it again as a new message.', {
      field: 'client_uuid',
    });
  return prior;
}

async function post(req: FastifyRequest, id: string, sender: Sender, input: PostInput) {
  const { store, clock, events } = req.server.deps;
  const run = () =>
    store.run(async (tx) => {
      const fresh = await tx.repo(C.commandCases).require(id);
      const prior = await replayOf(tx, sender.userId, fresh, input.client_uuid);
      if (prior) return { replay: true, dto: (await messageDtos(req, tx, [prior]))[0]! };
      const owner = ownerOf(fresh);
      const now = clock.now();
      assertOpen(fresh, now);
      const body = cleanBody(input);
      if (sender.from === 'staff') assertNoFullId('body', body);
      let photo: string | null = null;
      if (input.file_id) {
        const file = await attachFile(
          tx,
          input.file_id,
          { entity: 'incident_chat', entity_id: fresh.id },
          { purposes: ['chat_photo'], ownerUserId: sender.userId, field: 'file_id' },
        );
        // A photo staff send belongs to the resident's record too: the resident may open it (files/service.ts assertCanRead).
        if (sender.from === 'staff')
          await tx.repo(C.files).update(file.id, { subject_user_id: owner, barangay: fresh.barangay, barangay_id: fresh.barangay_id });
        photo = file.id;
      }
      const at = now.toISOString();
      const ctx = { actor_user_id: sender.userId, request_id: req.id };
      const row = await appendIncidentMessage(
        tx,
        events,
        fresh,
        { from: sender.from, label: sender.label, userId: sender.userId, body, photoFileId: photo, clientUuid: input.client_uuid, at },
        ctx,
      );
      // After hours: one automatic reply per chat per Manila day, when the report's office turned it on.
      let auto: IncidentChatMessageRow | null = null;
      if (sender.from === 'resident') {
        const settings = await settingsFor(tx, await officeName(tx, fresh));
        const chat = await tx.repo(C.incidentChats).require(fresh.id);
        const days = settings.auto_reply.hours.days;
        if (settings.auto_reply.enabled && !withinHours(days, now) && chat.last_auto_reply_day !== manilaDate(now)) {
          auto = await appendIncidentMessage(
            tx,
            events,
            fresh,
            {
              from: 'auto',
              label: AUTO_LABEL,
              userId: null,
              body: autoReplyText(settings.auto_reply.message, days, now),
              photoFileId: null,
              clientUuid: null,
              at,
            },
            ctx,
          );
        }
      }
      await appendAudit(tx, req, {
        action: INCIDENT_CHAT_EVENT,
        entity: 'command_incident',
        entity_id: fresh.id,
        before: null,
        after: {
          message_id: row.id,
          from: row.from,
          has_photo: row.photo_file_id !== null,
          ...(auto ? { auto_reply_message_id: auto.id } : {}),
        },
      });
      return { replay: false, dto: (await messageDtos(req, tx, [row]))[0]! };
    });
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof UniqueViolationError) && !(err instanceof VersionConflictError)) throw err;
    return run();
  }
}

/** The resident's unread `command.chat_message` notices of this chat, up to `target`, become read (request chat `readChatNotices`). */
async function readChatNotices(
  tx: RepositoryFactory,
  c: CommandCaseRow,
  all: IncidentChatMessageRow[],
  target: IncidentChatMessageRow,
  at: string,
) {
  if (!c.owner_user_id) return;
  const notices = (
    await tx.repo(C.notifications).find({ where: { user_id: c.owner_user_id, kind: INCIDENT_CHAT_EVENT, read_at: null } })
  ).filter((n) => n.data['case_id'] === c.id);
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

async function markRead(tx: RepositoryFactory, c: CommandCaseRow, side: 'resident' | 'staff', upTo: string, at: string, move = true) {
  const chats = tx.repo(C.incidentChats);
  const chat = await chats.findOne({ incident_id: c.id });
  const all = chat ? await threadOf(tx, c.id) : [];
  const target = all.find((m) => m.id === upTo);
  if (!chat || !target) throw fieldError('up_to', 'That message is not in this chat');
  if (!move) return;
  if (side === 'resident') await readChatNotices(tx, c, all, target, at);
  const marker = side === 'resident' ? chat.resident_read_up_to : chat.staff_read_up_to;
  const current = all.find((m) => m.id === marker)?.seq ?? 0;
  if (target.seq <= current) return;
  const unread = all.filter((m) => m.seq > target.seq && (side === 'resident' ? m.from !== 'resident' : m.from === 'resident')).length;
  await chats.update(
    chat.id,
    side === 'resident'
      ? { resident_read_up_to: target.id, resident_unread: unread }
      : { staff_read_up_to: target.id, staff_unread: unread },
    chat.version,
  );
}

// ---------------------------------------------------------------- resident
/** Every report the resident filed, as request chat list items (with the sort key request chat uses). */
export async function residentIncidentItems(tx: RepositoryFactory, userId: string, now: Date) {
  const cases = await tx.repo(C.commandCases).find({ where: { owner_user_id: userId } });
  if (!cases.length) return [];
  const chats = new Map((await tx.repo(C.incidentChats).find({ where: { owner_user_id: userId } })).map((c) => [c.incident_id, c]));
  const offices = new Map<string, string>();
  const out = [];
  for (const c of cases) {
    const chat = chats.get(c.id) ?? null;
    const office = offices.get(c.office_id) ?? offices.set(c.office_id, await officeName(tx, c)).get(c.office_id)!;
    out.push({
      ...incidentCard(c, office),
      last_message: lastDto(chat),
      unread_count: chat?.resident_unread ?? 0,
      state: incidentChatState(c, now),
      sort: [chat?.last_message_at ?? '', c.created_at, c.id] as const,
    });
  }
  return out;
}

export async function residentIncidentThread(req: FastifyRequest, id: string, after: string | undefined) {
  const { store, clock } = req.server.deps;
  const { incident: c } = await own(req, store, id);
  const chat = await store.repo(C.incidentChats).findOne({ incident_id: c.id });
  return {
    request: incidentCard(c, await officeName(store, c)),
    state: incidentChatState(c, clock.now()),
    ...(await threadView(req, store, c, after)),
    staff_read_up_to: chat?.staff_read_up_to ?? null,
  };
}

export async function residentIncidentPost(req: FastifyRequest, id: string, input: PostInput) {
  const { who, incident: c } = await own(req, req.server.deps.store, id);
  return post(req, c.id, { from: 'resident', label: c.reporter, userId: who.user.id }, input);
}

export async function residentIncidentRead(req: FastifyRequest, id: string, upTo: string) {
  const { store, clock } = req.server.deps;
  await store.run(async (tx) => markRead(tx, (await own(req, tx, id)).incident, 'resident', upTo, clock.now().toISOString()));
}

// ---------------------------------------------------------------- staff
/**
 * The incident chats with a message on reports the person can open in Command & response (their barangays, command
 * offices and disasters), as staff request chat list items. Empty without Command & response View.
 */
export async function staffIncidentItems(
  tx: RepositoryFactory,
  person: Person,
  q: { filter?: 'all' | 'unread' | undefined; office?: string | undefined },
  now: Date,
) {
  const filters = await viewableFilters(person, tx);
  if (!filters) return [];
  const { barangay, office_id, event_id } = filters as unknown as {
    barangay?: string[];
    office_id?: string[];
    event_id?: Array<string | null>;
  };
  if (office_id && !office_id.length) return [];
  const chats = await tx.repo(C.incidentChats).find({
    ...(q.office ? { where: { office: q.office } } : {}),
    ...(barangay || office_id ? { in: { ...(barangay ? { barangay } : {}), ...(office_id ? { office_id } : {}) } } : {}),
  });
  const canReply = canReplyIncident(person);
  const out = [];
  for (const chat of chats) {
    if (!chat.last_message || (q.filter === 'unread' && chat.staff_unread === 0)) continue;
    const c = await tx.repo(C.commandCases).get(chat.incident_id);
    // The report itself decides (its disaster link can change after the last message).
    if (
      !c ||
      (barangay && !barangay.includes(c.barangay)) ||
      (office_id && !office_id.includes(c.office_id)) ||
      (event_id && !event_id.includes(c.event_id))
    )
      continue;
    out.push({
      ...incidentCard(c, chat.office),
      barangay: c.barangay,
      applicant_label: c.reporter,
      last_message: lastDto(chat),
      unread_count: chat.staff_unread,
      state: incidentChatState(c, now),
      can_reply: canReply,
    });
  }
  return out;
}

export async function staffIncidentThread(req: FastifyRequest, id: string, after: string | undefined) {
  const { store, clock } = req.server.deps;
  const { ctx, incident: c } = await scoped(req, store, id);
  const chat = await store.repo(C.incidentChats).findOne({ incident_id: c.id });
  return {
    request: incidentCard(c, await officeName(store, c)),
    state: incidentChatState(c, clock.now()),
    ...(await threadView(req, store, c, after)),
    resident_read_up_to: chat?.resident_read_up_to ?? null,
    can_reply: canReplyIncident(ctx.person),
  };
}

export async function staffIncidentPost(req: FastifyRequest, id: string, input: PostInput) {
  // 403 MISSING_ACTION without Respond (command/access.ts `access` checks the action after View and the scope).
  const { ctx } = await scoped(req, req.server.deps.store, id, REPLY_ACTION);
  const out = await post(req, id, { from: 'staff', label: staffLabel(req), userId: ctx.user.id }, input);
  if (out.replay) markNoChange(req);
  return out;
}

/** The office's read marker; only someone who can reply moves it (as request chat). Not audited. */
export async function staffIncidentRead(req: FastifyRequest, id: string, upTo: string) {
  const { store, clock } = req.server.deps;
  await store.run(async (tx) => {
    const { ctx, incident: c } = await scoped(req, tx, id);
    await markRead(tx, c, 'staff', upTo, clock.now().toISOString(), canReplyIncident(ctx.person));
  });
  markNoChange(req);
}
