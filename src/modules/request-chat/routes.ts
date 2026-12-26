import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { requireStaff } from '../access/service.ts';
import { CHAT_BODY_MAX, CHAT_OPEN_DAYS } from './common.ts';
import {
  residentIncidentPost,
  residentIncidentRead,
  residentIncidentThread,
  staffIncidentPost,
  staffIncidentRead,
  staffIncidentThread,
} from './incident.ts';
import { residentChats, residentPost, residentRead, residentThread, staffChats, staffPost, staffRead, staffThread } from './service.ts';
import {
  QUICK_REPLY_CAP,
  createQuickReply,
  deleteQuickReply,
  getChatSettings,
  listQuickReplies,
  putChatSettings,
  updateQuickReply,
} from './settings.ts';

const bearer = [{ bearerAuth: [] }];
const tags = ['request-chat'];
const IdParams = z.object({
  id: z.string().min(1).meta({ description: 'Request id or reference number (the thread id is the request id)' }),
});
const IncidentParams = z.object({
  id: z.uuid().meta({ description: 'Incident report id (the command case id the report routes use; the thread id is the report id)' }),
});
const AfterQuery = z.object({ after: z.string().min(1).optional().meta({ description: 'A message id: only the messages after it' }) });

const ChatMessage = z
  .object({
    id: z.string(),
    request_id: z.string().meta({ description: 'The request id; in an incident report chat, the report id' }),
    from: z.enum(['resident', 'staff', 'auto']),
    author_label: z.string().meta({
      description:
        'Resident: the resident\'s name. Staff: their role title (never a personal name). Auto: "Automatic reply". The app shows its own messages as "You".',
    }),
    body: z.string().nullable().meta({ description: '1 to 2000 characters; null only for a photo without text' }),
    photo: z
      .object({
        file_id: z.string(),
        url: z.string().meta({ description: 'Short-lived signed URL (FILES_URL_TTL_S); GET /files/{file_id}/url gives a fresh one' }),
        width: z.number().int().optional(),
        height: z.number().int().optional(),
      })
      .nullable(),
    at: z.string(),
    client_uuid: z.string().nullable(),
  })
  .meta({ id: 'ChatMessage' });

const ChatState = z
  .object({
    open: z.boolean(),
    closes_at: z
      .string()
      .nullable()
      .meta({
        description: `When the chat becomes read-only: ${CHAT_OPEN_DAYS} days after the request is Released, Rejected (final), Completed or Cancelled. A rejection that can still be appealed counts as final when its appeal days end. An incident report chat: ${CHAT_OPEN_DAYS} days after the report is closed (null again if it is reopened). Null while the request or report is open`,
      }),
    closed_reason: z.enum(['request_closed']).nullable().meta({ description: '`request_closed` for an incident report chat too' }),
  })
  .meta({ id: 'ChatState' });

const RequestCard = z
  .object({
    request_id: z.string().meta({ description: 'The request id; for `kind: incident`, the incident report id' }),
    reference: z.string().meta({ description: 'DOK-/TUL- (DR-/AR- if filed before 24 Nov 2026); for `kind: incident`, the IR- reference' }),
    type_name: z.string().meta({ description: 'The service; for `kind: incident`, the incident type as the app names it ("Flooding")' }),
    kind: z.enum(['dokyu', 'tulong', 'incident']).meta({
      description:
        '`incident` (owner, 23 Nov 2026): a Sakuna incident report chat; open it with /citizen/command-reports/{id}/chat or /staff/command-incidents/{id}/chat',
    }),
    status: z.string().meta({
      description:
        "The app's status label (an incident report's phase as the app shows it: Submitted, Under Review, Assigned, Processing, Under Verification, Completed, Archived)",
    }),
    office_name: z.string(),
  })
  .meta({ id: 'ChatRequestCard' });
const LastMessage = z
  .object({ from: z.enum(['resident', 'staff', 'auto']), body_preview: z.string().nullable(), has_photo: z.boolean(), at: z.string() })
  .nullable();

const PostBody = z.object({
  client_uuid: z.uuid().meta({ description: 'Idempotency key: the same value again answers 200 with the same message' }),
  body: z
    .string()
    .optional()
    .meta({
      description: `1 to ${CHAT_BODY_MAX} characters after trimming; may be left out when file_id is sent. Empty or too long: 400 VALIDATION_FAILED (field body)`,
    }),
  file_id: z
    .uuid()
    .optional()
    .meta({ description: 'A photo uploaded with POST /files, purpose chat_photo (JPEG, PNG or WebP). It is not a submitted requirement' }),
});
const ReadBody = z.object({ up_to: z.string().min(1).meta({ description: 'The id of the last message read' }) });

const OfficeDay = z.object({
  day: z.number().int().min(1).max(7).meta({ description: '1 Monday … 7 Sunday' }),
  open: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  close: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
});
const AutoReply = z.object({
  enabled: z.boolean(),
  message: z.string().max(500).meta({ description: '`{next_open}` is replaced by when the office next opens ("tomorrow at 8:00 AM")' }),
  hours: z.object({ tz: z.literal('Asia/Manila'), days: z.array(OfficeDay).max(14) }),
});
const ChatSettings = z
  .object({
    office: z.string(),
    auto_reply: AutoReply.extend({
      sample: z.boolean().meta({
        description:
          'True while these are the default SAMPLE hours (Monday to Friday, 8:00 to 17:00): office hours must come from the LGU. False once someone saves them',
      }),
    }),
    version: z.number().int().meta({ description: '0 until the first save' }),
  })
  .meta({ id: 'ChatSettings' });
const QuickReply = z
  .object({ id: z.string(), office: z.string(), title: z.string(), body: z.string(), version: z.number().int() })
  .meta({ id: 'ChatQuickReply' });

export const requestChatRoutes: FastifyPluginAsyncZod = async (app) => {
  const staffOnly = async (req: Parameters<typeof requireStaff>[0]) => {
    await requireStaff(req);
  };

  // ---------------------------------------------------------------- resident
  app.get(
    '/citizen/request-chats',
    {
      schema: {
        tags,
        operationId: 'listMyRequestChats',
        summary: 'My request chats: one per request, newest message first',
        description:
          'Every request of mine appears (one with no message has `last_message: null`), sorted by the last message, then by when the request was filed. My Sakuna incident reports appear too, with `kind: incident` (owner, 23 Nov 2026).',
        security: bearer,
        response: {
          200: z.object({
            items: z.array(RequestCard.extend({ last_message: LastMessage, unread_count: z.number().int(), state: ChatState })),
            unread_total: z.number().int(),
          }),
          ...errorResponses(401, 403),
        },
      },
    },
    async (req) => residentChats(req),
  );

  app.get(
    '/citizen/requests/:id/chat',
    {
      schema: {
        tags,
        operationId: 'getMyRequestChat',
        summary: 'The chat of one of my requests (oldest message first, at most 500)',
        description:
          '`after`: only the messages after that one. `has_more`: more follow; ask again with `after` set to the last id. `staff_read_up_to`: the last message the office has read.',
        security: bearer,
        params: IdParams,
        querystring: AfterQuery,
        response: {
          200: z.object({
            request: RequestCard,
            state: ChatState,
            messages: z.array(ChatMessage),
            has_more: z.boolean(),
            staff_read_up_to: z.string().nullable(),
          }),
          ...errorResponses(400, 401, 403, 404),
        },
      },
    },
    async (req) => residentThread(req, req.params.id, req.query.after),
  );

  app.post(
    '/citizen/requests/:id/chat/messages',
    {
      schema: {
        tags,
        operationId: 'postMyRequestChatMessage',
        summary: 'Send a message (text and/or a photo) to the office',
        description:
          "Idempotent on `client_uuid` (200 with the same message). 409 CHAT_CLOSED once the chat is read-only. 400 VALIDATION_FAILED (field `body`) when empty or over 2000 characters. Outside the office hours the office may answer once a day with an automatic reply (`from: auto`). A photo is not a submitted requirement: replace a requirement through the request's own Replace step.",
        security: bearer,
        params: IdParams,
        body: PostBody,
        response: { 200: ChatMessage, 201: ChatMessage, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      const out = await residentPost(req, req.params.id, req.body);
      return reply.code(out.replay ? 200 : 201).send(out.dto);
    },
  );

  app.post(
    '/citizen/requests/:id/chat/read',
    {
      schema: {
        tags,
        operationId: 'readMyRequestChat',
        summary: 'Mark the chat read up to a message',
        description:
          'Also marks my unread inbox notices of this chat (`request.chat_message`) read, for the messages up to `up_to`, so the bell stops counting them. A notice for a newer message stays unread.',
        security: bearer,
        params: IdParams,
        body: ReadBody,
        response: { 204: z.null(), ...errorResponses(400, 401, 403, 404) },
      },
    },
    async (req, reply) => {
      await residentRead(req, req.params.id, req.body.up_to);
      return reply.code(204).send(null);
    },
  );

  // ---------------------------------------------------------------- staff
  app.get(
    '/staff/request-chats',
    {
      preHandler: staffOnly,
      schema: {
        tags,
        operationId: 'listStaffRequestChats',
        summary: 'Request chats I can open that have a message, newest first',
        description:
          'Requests I can open (their queue or pickup/payout list, View on the item, the barangay in scope) with at least one message, and incident reports I can open in Command & response (`kind: incident`). `filter=unread`: the resident wrote after the office last read. `can_reply`: false for View-only access, a municipal service seen by barangay staff, or an incident report without the Respond action.',
        security: bearer,
        querystring: z.object({
          filter: z.enum(['all', 'unread']).optional(),
          kind: z.enum(['dokyu', 'tulong', 'incident']).optional(),
          office: z.string().min(1).optional(),
          count_only: z.enum(['1']).optional().meta({
            description:
              'Only the number: `items` is empty and `unread_total` counts what the same question without it would list. Leaves no line in the audit log, because it shows nobody’s data',
          }),
        }),
        response: {
          200: z.object({
            items: z.array(
              RequestCard.extend({
                barangay: z.string(),
                applicant_label: z.string(),
                last_message: LastMessage,
                unread_count: z.number().int(),
                state: ChatState,
                can_reply: z.boolean(),
              }),
            ),
            unread_total: z.number().int(),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => {
      const chats = await staffChats(req, req.query);
      return req.query.count_only ? { items: [], unread_total: chats.unread_total } : chats;
    },
  );

  app.get(
    '/staff/requests/:id/chat',
    {
      preHandler: staffOnly,
      schema: {
        tags,
        operationId: 'getStaffRequestChat',
        summary: 'The chat of a request I can open (oldest message first, at most 500)',
        description:
          'Opens like GET /staff/requests/{id} (403 NO_ACCESS / MISSING_ACTION / OUT_OF_SCOPE). `resident_read_up_to`: the last message the resident has read.',
        security: bearer,
        params: IdParams,
        querystring: AfterQuery,
        response: {
          200: z.object({
            request: RequestCard,
            state: ChatState,
            messages: z.array(ChatMessage),
            has_more: z.boolean(),
            resident_read_up_to: z.string().nullable(),
            can_reply: z.boolean(),
          }),
          ...errorResponses(400, 401, 403, 404),
        },
      },
    },
    async (req) => staffThread(req, req.params.id, req.query.after),
  );

  app.post(
    '/staff/requests/:id/chat/messages',
    {
      preHandler: staffOnly,
      schema: {
        tags,
        operationId: 'postStaffRequestChatMessage',
        summary: 'Reply to the resident',
        description:
          'Needs the request to open for me and the Process, Approve or Release action on its item (403 MISSING_ACTION; 403 WRONG_LEVEL for barangay staff on a municipal service). Shown to the resident under my role title. A full ID number in the text is 400 FULL_ID_NOT_ALLOWED. Idempotent on `client_uuid`; 409 CHAT_CLOSED once read-only. The resident gets an inbox notice (request.chat_message) and a push.',
        security: bearer,
        params: IdParams,
        body: PostBody,
        response: { 200: ChatMessage, 201: ChatMessage, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      const out = await staffPost(req, req.params.id, req.body);
      return reply.code(out.replay ? 200 : 201).send(out.dto);
    },
  );

  app.post(
    '/staff/requests/:id/chat/read',
    {
      preHandler: staffOnly,
      schema: {
        tags,
        operationId: 'readStaffRequestChat',
        summary: "Mark the office's read marker up to a message",
        description:
          'One marker per chat for the office (the resident sees it as Read). Only someone who can reply moves it; for View-only access it is accepted and changes nothing. Not audited.',
        security: bearer,
        params: IdParams,
        body: ReadBody,
        response: { 204: z.null(), ...errorResponses(400, 401, 403, 404) },
      },
    },
    async (req, reply) => {
      await staffRead(req, req.params.id, req.body.up_to);
      return reply.code(204).send(null);
    },
  );

  // ---------------------------------------------------------------- incident reports (owner, 23 Nov 2026)
  const notEmergency = 'Not an emergency channel: the clients show "For emergencies call 911" on the chat.';
  app.get(
    '/citizen/command-reports/:id/chat',
    {
      schema: {
        tags,
        operationId: 'getMyIncidentChat',
        summary: 'The chat of one of my incident reports (oldest message first, at most 500)',
        description: `Same shape as GET /citizen/requests/{id}/chat (\`request.kind\` is \`incident\`). Opens like GET /citizen/command-reports/{id}: 403 INCIDENT_NOT_OWNED for another resident's report, 404 for none. ${notEmergency}`,
        security: bearer,
        params: IncidentParams,
        querystring: AfterQuery,
        response: {
          200: z.object({
            request: RequestCard,
            state: ChatState,
            messages: z.array(ChatMessage),
            has_more: z.boolean(),
            staff_read_up_to: z.string().nullable(),
          }),
          ...errorResponses(400, 401, 403, 404),
        },
      },
    },
    async (req) => residentIncidentThread(req, req.params.id, req.query.after),
  );

  app.post(
    '/citizen/command-reports/:id/chat/messages',
    {
      schema: {
        tags,
        operationId: 'postMyIncidentChatMessage',
        summary: 'Send a message (text and/or a photo) about my incident report',
        description: `As POST /citizen/requests/{id}/chat/messages. 409 CHAT_CLOSED once read-only (${CHAT_OPEN_DAYS} days after the report is closed). ${notEmergency}`,
        security: bearer,
        params: IncidentParams,
        body: PostBody,
        response: { 200: ChatMessage, 201: ChatMessage, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      const out = await residentIncidentPost(req, req.params.id, req.body);
      return reply.code(out.replay ? 200 : 201).send(out.dto);
    },
  );

  app.post(
    '/citizen/command-reports/:id/chat/read',
    {
      schema: {
        tags,
        operationId: 'readMyIncidentChat',
        summary: 'Mark my incident report chat read up to a message',
        description: 'Also marks my unread inbox notices of this chat (`command.chat_message`) read, up to `up_to`.',
        security: bearer,
        params: IncidentParams,
        body: ReadBody,
        response: { 204: z.null(), ...errorResponses(400, 401, 403, 404) },
      },
    },
    async (req, reply) => {
      await residentIncidentRead(req, req.params.id, req.body.up_to);
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/staff/command-incidents/:id/chat',
    {
      preHandler: staffOnly,
      schema: {
        tags,
        operationId: 'getStaffIncidentChat',
        summary: 'The chat of an incident report I can open (oldest message first, at most 500)',
        description:
          'Opens like GET /staff/command-incidents/{id} (Command & response View, the command office and disaster assignment, the barangay scope: 403 NO_ACCESS / MISSING_ACTION / COMMAND_OFFICE_OUT_OF_SCOPE / COMMAND_EVENT_OUT_OF_SCOPE / OUT_OF_SCOPE). `can_reply`: the Respond action on Command & response.',
        security: bearer,
        params: IncidentParams,
        querystring: AfterQuery,
        response: {
          200: z.object({
            request: RequestCard,
            state: ChatState,
            messages: z.array(ChatMessage),
            has_more: z.boolean(),
            resident_read_up_to: z.string().nullable(),
            can_reply: z.boolean(),
          }),
          ...errorResponses(400, 401, 403, 404),
        },
      },
    },
    async (req) => staffIncidentThread(req, req.params.id, req.query.after),
  );

  app.post(
    '/staff/command-incidents/:id/chat/messages',
    {
      preHandler: staffOnly,
      schema: {
        tags,
        operationId: 'postStaffIncidentChatMessage',
        summary: 'Reply to the resident who filed the incident report',
        description:
          'Needs the report to open for me and the Respond action on Command & response (403 MISSING_ACTION). Shown under my role title. 409 NO_RESIDENT_ACCOUNT for a report not filed from a resident account; otherwise as POST /staff/requests/{id}/chat/messages. The resident gets an inbox notice (command.chat_message) and a push.',
        security: bearer,
        params: IncidentParams,
        body: PostBody,
        response: { 200: ChatMessage, 201: ChatMessage, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      const out = await staffIncidentPost(req, req.params.id, req.body);
      return reply.code(out.replay ? 200 : 201).send(out.dto);
    },
  );

  app.post(
    '/staff/command-incidents/:id/chat/read',
    {
      preHandler: staffOnly,
      schema: {
        tags,
        operationId: 'readStaffIncidentChat',
        summary: "Mark the office's read marker of an incident report chat",
        description:
          'As POST /staff/requests/{id}/chat/read: only someone who can reply (Respond) moves it; for View-only access it is accepted and changes nothing. Not audited.',
        security: bearer,
        params: IncidentParams,
        body: ReadBody,
        response: { 204: z.null(), ...errorResponses(400, 401, 403, 404) },
      },
    },
    async (req, reply) => {
      await staffIncidentRead(req, req.params.id, req.body.up_to);
      return reply.code(204).send(null);
    },
  );

  // ---------------------------------------------------------------- staff tools
  const OfficeQuery = z.object({
    office: z
      .string()
      .min(1)
      .optional()
      .meta({ description: 'The office label a request carries (`office_name`), e.g. "Municipal Social Welfare and Development Office"' }),
  });

  app.get(
    '/staff/chat-quick-replies',
    {
      preHandler: staffOnly,
      schema: {
        tags,
        operationId: 'listChatQuickReplies',
        summary: "An office's quick replies (without `office`: every office whose chats I read)",
        security: bearer,
        querystring: OfficeQuery,
        response: {
          200: z.object({ items: z.array(QuickReply), offices: z.array(z.object({ office: z.string(), can_edit: z.boolean() })) }),
          ...errorResponses(400, 401, 403, 404),
        },
      },
    },
    async (req) => listQuickReplies(req, req.query.office),
  );

  app.post(
    '/staff/chat-quick-replies',
    {
      preHandler: staffOnly,
      schema: {
        tags,
        operationId: 'createChatQuickReply',
        summary: 'Save a quick reply for an office',
        description: `Needs the Process, Approve or Release action on a service the office handles itself (barangay staff use an office's quick replies on its barangay-worked documents but do not edit them); for the MDRRMO's incident report chats, Respond on Command & response. At most ${QUICK_REPLY_CAP} per office (409 QUICK_REPLY_LIMIT).`,
        security: bearer,
        body: z.object({ office: z.string().min(1), title: z.string().max(60), body: z.string().max(CHAT_BODY_MAX) }),
        response: { 201: QuickReply, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => reply.code(201).send(await createQuickReply(req, req.body)),
  );

  app.patch(
    '/staff/chat-quick-replies/:id',
    {
      preHandler: staffOnly,
      schema: {
        tags,
        operationId: 'updateChatQuickReply',
        summary: 'Change a quick reply',
        description:
          '409 VERSION_CONFLICT when `expected_version` is not the current one. A body that changes nothing answers 200 without a new version.',
        security: bearer,
        params: z.object({ id: z.uuid() }),
        body: z.object({
          title: z.string().max(60).optional(),
          body: z.string().max(CHAT_BODY_MAX).optional(),
          expected_version: z.number().int().min(1),
        }),
        response: { 200: QuickReply, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => updateQuickReply(req, req.params.id, req.body),
  );

  app.delete(
    '/staff/chat-quick-replies/:id',
    {
      preHandler: staffOnly,
      schema: {
        tags,
        operationId: 'deleteChatQuickReply',
        summary: 'Delete a quick reply',
        security: bearer,
        params: z.object({ id: z.uuid() }),
        querystring: z.object({ expected_version: z.coerce.number().int().min(1) }),
        response: { 204: z.null(), ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      await deleteQuickReply(req, req.params.id, req.query.expected_version);
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/staff/chat-settings',
    {
      preHandler: staffOnly,
      schema: {
        tags,
        operationId: 'getChatSettings',
        summary: "An office's chat settings: the after-hours automatic reply and the office hours",
        description:
          'Until someone saves them: the auto-reply is off and the hours are a SAMPLE (Monday to Friday, 8:00 to 17:00, `sample: true`). Without `office`: the only office whose chats I read, else 400.',
        security: bearer,
        querystring: OfficeQuery,
        response: { 200: ChatSettings, ...errorResponses(400, 401, 403, 404) },
      },
    },
    async (req) => getChatSettings(req, req.query.office),
  );

  app.put(
    '/staff/chat-settings',
    {
      preHandler: staffOnly,
      schema: {
        tags,
        operationId: 'putChatSettings',
        summary: "Save an office's chat settings",
        description:
          'The GET body with `expected_version` (0 for the first save). Needs the Process, Approve or Release action on a service the office handles itself. When on, a resident message outside these hours gets one automatic reply per chat per Manila day. `sample` is ignored (a saved setting is no longer a sample).',
        security: bearer,
        body: z.object({
          office: z.string().min(1),
          auto_reply: AutoReply.extend({ sample: z.boolean().optional() }),
          expected_version: z.number().int().min(0),
        }),
        response: { 200: ChatSettings, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => putChatSettings(req, req.body),
  );
};
