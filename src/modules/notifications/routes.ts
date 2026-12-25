import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ExpectedVersion } from '../../lib/http-schemas.ts';
import { errorResponses } from '../../lib/errors.ts';
import {
  cancelBroadcast,
  createBroadcast,
  deliveryLog,
  getBroadcast,
  getPrefs,
  inbox,
  listBroadcasts,
  listTemplates,
  markAllRead,
  markRead,
  putPrefs,
  updateTemplate,
} from './service.ts';

const bearer = [{ bearerAuth: [] }];
const tags = ['notifications'];
const Channel = z.enum(['requests', 'balita', 'events', 'advisories', 'account']);
const Level = z.enum(['info', 'actionRequired', 'success', 'warning', 'urgent']);
const Item = z
  .object({
    id: z.string(),
    kind: z.string(),
    channel: Channel,
    level: Level,
    title: z.string(),
    body: z.string(),
    deep_link: z.string().nullable(),
    data: z.record(z.string(), z.string()),
    read: z.boolean(),
    read_at: z.string().nullable(),
    created_at: z.string(),
  })
  .meta({ id: 'InboxItem' });
const Unread = z.object({
  all: z.number().int(),
  requests: z.number().int(),
  balita: z.number().int(),
  events: z.number().int(),
  advisories: z.number().int(),
  account: z.number().int(),
});
const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM');
const Prefs = z
  .object({
    channels: z.object({
      requests: z.boolean(),
      balita: z.boolean(),
      events: z.boolean(),
      general_advisories: z.boolean(),
      emergency_advisories: z.boolean(),
      account: z.boolean(),
    }),
    quiet_hours: z.object({ enabled: z.boolean(), start: z.string(), end: z.string() }),
    locked: z.array(z.string()),
  })
  .meta({ id: 'NotificationPreferences' });
const Template = z
  .object({
    key: z.string(),
    name: z.string(),
    when: z.string(),
    title: z.string(),
    body: z.string(),
    status: z.enum(['Active', 'Paused']),
    edited_by: z.string().nullable(),
    updated_at: z.string(),
    version: z.number().int(),
    placeholders: z
      .array(z.string())
      .meta({ description: 'The codes this message knows, without braces: title and body, and reference where there is one' }),
    example: z.object({ title: z.string(), body: z.string() }).meta({ description: 'The standard wording, with sample values' }),
  })
  .meta({ id: 'NotificationTemplate' });
const Stats = z.record(z.string(), z.number());
const Broadcast = z
  .object({
    id: z.string(),
    title: z.string(),
    body: z.string(),
    category: z.enum(['advisories', 'events', 'balita']),
    level: z.enum(['info', 'warning']),
    audience_barangays: z.array(z.string()),
    audience: z.string(),
    status: z.enum(['Scheduled', 'Sent', 'Cancelled']),
    scheduled_at: z.string(),
    sent_at: z.string().nullable(),
    recipients: z.number().int(),
    created_by: z.string(),
    created_at: z.string(),
    delivery: Stats,
    progress: z
      .object({
        status: z.enum(['queued', 'sending', 'done', 'cancelled']),
        total: z.number().int(),
        sent: z.number().int(),
        skipped: z.number().int(),
        failed: z.number().int(),
        pending: z.number().int(),
        chunks_total: z.number().int(),
        chunks_done: z.number().int(),
        chunks_failed: z.number().int(),
        percent: z.number().int(),
      })
      .meta({
        id: 'BroadcastProgress',
        description:
          'v1.1.5: fan-out progress from counters written per chunk (cheap to poll). `total` residents picked; `sent` inbox notices written; `skipped` opted out of the channel; `failed` residents in chunks that failed for good. When done, sent + skipped + failed = total. Push delivery per device is `delivery`.',
      }),
  })
  .meta({ id: 'Broadcast' });

export const notificationRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/citizen/notifications',
    {
      schema: {
        tags,
        operationId: 'listMyNotifications',
        summary: 'My inbox (newest first, cursor) with unread counts per channel',
        security: bearer,
        querystring: z.object({
          channel: z.enum(['all', 'requests', 'balita', 'events', 'advisories', 'account']).optional(),
          unread: z
            .enum(['true', 'false'])
            .transform((v) => v === 'true')
            .optional(),
          cursor: z.string().max(400).optional(),
          limit: z.coerce.number().int().min(1).max(100).optional(),
        }),
        response: {
          200: z.object({ items: z.array(Item), unread: Unread, next_cursor: z.string().nullable() }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => inbox(req, req.query),
  );
  app.post(
    '/citizen/notifications/:id/read',
    {
      schema: {
        tags,
        operationId: 'markNotificationRead',
        summary: 'Mark one notification read (idempotent)',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        response: { 200: Item, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => markRead(req, req.params.id),
  );
  app.post(
    '/citizen/notifications/read-all',
    {
      schema: {
        tags,
        operationId: 'markAllNotificationsRead',
        summary: 'Mark all (or one channel) read',
        security: bearer,
        body: z.object({ channel: Channel.optional() }),
        response: { 200: z.object({ marked: z.number().int() }), ...errorResponses(400, 401, 403) },
      },
    },
    async (req) => markAllRead(req, req.body.channel),
  );
  app.get(
    '/citizen/notification-preferences',
    {
      schema: {
        tags,
        operationId: 'getNotificationPreferences',
        summary: 'My notification preferences and quiet hours',
        security: bearer,
        response: { 200: Prefs, ...errorResponses(401, 403) },
      },
    },
    async (req) => getPrefs(req),
  );
  app.put(
    '/citizen/notification-preferences',
    {
      schema: {
        tags,
        operationId: 'putNotificationPreferences',
        summary: 'Change preferences (Emergency advisories cannot be turned off)',
        security: bearer,
        description:
          'Balita and Events are opt-in (off by default; when off, nothing is sent). Other channels when off keep inbox items but do not push. During quiet hours (Manila time) pushes arrive without sound; Emergency always rings. Default 22:00–06:00, off.',
        body: z.object({
          channels: z
            .object({
              requests: z.boolean(),
              balita: z.boolean(),
              events: z.boolean(),
              general_advisories: z.boolean(),
              emergency_advisories: z.boolean(),
              account: z.boolean(),
            })
            .partial()
            .optional(),
          quiet_hours: z.object({ enabled: z.boolean(), start: Time, end: Time }).optional(),
        }),
        response: { 200: Prefs, ...errorResponses(400, 401, 403) },
      },
    },
    async (req) => putPrefs(req, req.body),
  );

  app.get(
    '/staff/notification-templates',
    {
      schema: {
        tags,
        operationId: 'listNotificationTemplates',
        summary: 'Automatic message templates',
        security: bearer,
        response: { 200: z.object({ placeholders: z.string(), items: z.array(Template) }), ...errorResponses(401, 403) },
      },
    },
    async (req) => listTemplates(req),
  );
  app.patch(
    '/staff/notification-templates/:key',
    {
      schema: {
        tags,
        operationId: 'updateNotificationTemplate',
        summary: 'Reword or pause a template (Send)',
        security: bearer,
        description:
          'A code in braces the message does not know is 400 UNKNOWN_PLACEHOLDER, naming it and the allowed ones. Paused: no phone alert; the message still shows in the app.',
        params: z.object({ key: z.string().min(1) }),
        body: z
          .object({
            title: z.string().trim().min(1).max(120),
            body: z.string().trim().min(1).max(500),
            status: z.enum(['Active', 'Paused']),
          })
          .partial()
          .extend({ expected_version: ExpectedVersion }),
        response: { 200: Template, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => updateTemplate(req, req.params.key, req.body),
  );
  app.get(
    '/staff/broadcasts',
    {
      schema: {
        tags,
        operationId: 'listBroadcasts',
        summary: 'Broadcasts I can see, with delivery counts',
        security: bearer,
        response: { 200: z.object({ items: z.array(Broadcast) }), ...errorResponses(401, 403) },
      },
    },
    async (req) => listBroadcasts(req),
  );
  app.post(
    '/staff/broadcasts',
    {
      schema: {
        tags,
        operationId: 'createBroadcast',
        summary: 'Send or schedule a broadcast (Send; audience within my scope)',
        security: bearer,
        description:
          'Empty `audience_barangays` = whole LGU (LGU-wide staff only). Emergency alerts go through Sakuna advisories, not broadcasts. The reply carries `progress` in the same shape as `GET /staff/broadcasts/:id` (`queued` until the send job splits the audience; since 1.1.5), so the portal can start polling from it.',
        body: z.object({
          title: z.string().trim().min(3).max(120),
          body: z.string().trim().min(3).max(1000),
          category: z.enum(['advisories', 'events', 'balita']).optional(),
          level: z.enum(['info', 'warning']).optional(),
          audience_barangays: z.array(z.string().min(1)).max(27).optional(),
          scheduled_at: z.iso.datetime().optional(),
        }),
        response: { 201: Broadcast, ...errorResponses(400, 401, 403) },
      },
    },
    async (req, reply) => reply.code(201).send(await createBroadcast(req, req.body)),
  );
  app.get(
    '/staff/broadcasts/:id',
    {
      schema: {
        tags,
        operationId: 'getBroadcast',
        summary: 'One broadcast with delivery counts and fan-out progress (poll while sending)',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        response: { 200: Broadcast, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => getBroadcast(req, req.params.id),
  );
  app.post(
    '/staff/broadcasts/:id/cancel',
    {
      schema: {
        tags,
        operationId: 'cancelBroadcast',
        summary: 'Cancel a scheduled broadcast (Send)',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        response: { 200: Broadcast, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => cancelBroadcast(req, req.params.id),
  );
  app.get(
    '/staff/delivery-log',
    {
      schema: {
        tags,
        operationId: 'getDeliveryLog',
        summary: 'What was sent, to which barangay, and how it went (mock channel)',
        security: bearer,
        description:
          'Newest first. `person` and `reference` (the request number) are null unless the caller may open the resident registry; `q` needs that too (403 otherwise). v1.1.6: cursor paging: pass `next_cursor` back as `cursor` for the next `limit` rows (default 100, max 500, unchanged); `next_cursor` is null on the last page. `summary` counts every matching row, not just the page.',
        querystring: z.object({
          broadcast_id: z.string().optional(),
          status: z.enum(['sent', 'failed', 'no_device', 'muted', 'paused']).optional(),
          q: z.string().max(100).optional().meta({ description: 'A resident name, or a whole request number' }),
          limit: z.coerce.number().int().min(1).max(500).optional(),
          cursor: z.string().max(400).optional().meta({ description: 'v1.1.6: `next_cursor` from the previous page' }),
        }),
        response: {
          200: z.object({
            summary: Stats,
            total: z.number().int().meta({ description: 'Every matching row, not just the page' }),
            next_cursor: z.string().nullable().meta({ description: 'v1.1.6: null on the last page' }),
            items: z.array(z.record(z.string(), z.unknown())),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => deliveryLog(req, req.query),
  );
};
