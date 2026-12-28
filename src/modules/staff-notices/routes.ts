import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { STAFF_NOTICE_CATEGORIES } from '../../data/collections.ts';
import { errorResponses } from '../../lib/errors.ts';
import { registerOptionalBody } from '../../plugins/openapi.ts';
import { announce, isPortalPath, listNotices, readAllNotices, readNotice } from './service.ts';

const bearer = [{ bearerAuth: [] }];
const tags = ['staff-notices'];
const Category = z.enum(STAFF_NOTICE_CATEGORIES);
const PortalPath = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine(isPortalPath, 'Use a page of the portal, starting with "/" (not a web address)')
  .meta({ description: 'An in-portal path starting with "/" (never a URL)', example: '/sakuna/disasters' });

const Notice = z
  .object({
    id: z.string(),
    category: Category,
    level: z.enum(['info', 'success', 'warning']),
    title: z.string().meta({ description: 'Plain words, no HTML', example: 'Import IMP-2026-0004 finished' }),
    detail: z.string().meta({ description: 'May be ""', example: '118 rows saved · 2 need fixing' }),
    link: z.string().nullable().meta({
      description: 'An in-portal path starting with "/" (never a URL), or null. The portal shows it only if the person can open it.',
      example: '/residents/imports/3f1c…',
    }),
    link_label: z.string().nullable().meta({ example: 'Open the import' }),
    created_at: z.string(),
    read_at: z.string().nullable(),
  })
  .meta({ id: 'StaffNotice' });
const Counts = z
  .object({
    imports: z.number().int(),
    exports: z.number().int(),
    advisories: z.number().int(),
    access: z.number().int(),
    sakuna: z.number().int(),
    requests: z.number().int(),
    system: z.number().int(),
  })
  .meta({ id: 'StaffNoticeCounts', description: "The caller's UNREAD notices per category, whatever the list's filters" });

export const staffNoticeRoutes: FastifyPluginAsyncZod = async (app) => {
  registerOptionalBody('readAllStaffNotices');
  app.get(
    '/staff/notices',
    {
      schema: {
        tags,
        operationId: 'listStaffNotices',
        summary: 'My system notices (newest first, cursor) with unread counts per category',
        description:
          'Any signed-in staff person (the Super Admin too); only the caller’s own notices, never anyone else’s (also while viewing as someone: the signed-in person’s). ' +
          '`counts` are the caller’s unread notices per category, ignoring `category` and `q`; `unread` is their sum. Pass `next_cursor` back as `cursor` for the next page; it is null on the last page. ' +
          'Notices are kept 90 days. Who gets what: docs/client-guide.md, "Staff notices".',
        security: bearer,
        querystring: z.object({
          category: Category.optional(),
          unread: z
            .enum(['true', 'false'])
            .transform((v) => v === 'true')
            .optional()
            .meta({ description: 'true: only unread notices' }),
          q: z.string().max(100).optional().meta({ description: 'Words in the title or detail (any case)' }),
          since: z.iso.datetime().optional().meta({ description: 'Only notices created at or after this time' }),
          limit: z.coerce.number().int().min(1).max(100).optional().meta({ description: 'Page size, default 30' }),
          cursor: z.string().max(400).optional().meta({ description: '`next_cursor` from the previous page' }),
        }),
        response: {
          200: z.object({
            items: z.array(Notice),
            next_cursor: z.string().nullable(),
            unread: z.number().int(),
            counts: Counts,
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => listNotices(req, req.query),
  );
  app.post(
    '/staff/notices/read-all',
    {
      // No body, `{}` or an empty body sent with `Content-Type: application/json` are all accepted (as sign-out does).
      onRequest: async (req) => {
        if (req.headers['content-length'] === '0' && !req.headers['transfer-encoding']) delete req.headers['content-type'];
      },
      schema: {
        tags,
        operationId: 'readAllStaffNotices',
        summary: 'Mark all my notices (or one category) read',
        description:
          'The body is optional: send none, `{}` or `{ category }`. Returns how many were unread and are read now (0 when none were). A read marker: not audited.',
        security: bearer,
        body: z.object({ category: Category.optional() }).strict().nullish(),
        response: { 200: z.object({ updated: z.number().int() }), ...errorResponses(400, 401, 403) },
      },
    },
    async (req) => readAllNotices(req, req.body?.category),
  );
  app.post(
    '/staff/notices/announce',
    {
      schema: {
        tags,
        operationId: 'announceStaffNotice',
        summary: 'Send a system announcement to every active staff person (Super Admin only)',
        description:
          'One `system` notice to every active staff person, the Super Admin included (e.g. planned maintenance). Only the signed-in Super Admin, not while viewing as someone else: anyone else gets 403 FORBIDDEN. ' +
          '`sent` is how many staff people hold it. With `client_uuid`, the same announcement sent again writes nothing new (no audit row) and answers with the same `sent`. Audited (staff_notice.announce).',
        security: bearer,
        body: z
          .object({
            title: z.string().trim().min(1).max(120),
            detail: z.string().trim().max(500).optional(),
            link: PortalPath.optional(),
            link_label: z.string().trim().min(1).max(60).optional().meta({ description: 'The button text; needs `link`' }),
            client_uuid: z.uuid().optional().meta({ description: 'Optional: sending the same announcement again writes nothing new' }),
          })
          .strict(),
        response: { 200: z.object({ sent: z.number().int() }), ...errorResponses(400, 401, 403) },
      },
    },
    async (req) => announce(req, req.body),
  );
  app.post(
    '/staff/notices/:id/read',
    {
      schema: {
        tags,
        operationId: 'readStaffNotice',
        summary: 'Mark one of my notices read (idempotent)',
        description: 'Someone else’s notice (or an unknown id) is 404 NOT_FOUND. A read marker: not audited.',
        security: bearer,
        params: z.object({ id: z.string().min(1).max(100) }),
        response: { 200: z.object({ notice: Notice }), ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => readNotice(req, req.params.id),
  );
};
