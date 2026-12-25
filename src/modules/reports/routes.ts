import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { EXPORT_DATASETS } from '../../data/collections.ts';
import { errorResponses } from '../../lib/errors.ts';
import { createExport, dashboard, getExport, myExports, staffSearch, workQueue } from './service.ts';

const bearer = [{ bearerAuth: [] }];
const tags = ['reports'];
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const Export = z
  .object({
    id: z.string(),
    dataset: z.enum(EXPORT_DATASETS),
    filters: z.object({
      status: z.string().nullable(),
      barangay: z.string().nullable(),
      from: z.string().nullable(),
      to: z.string().nullable(),
    }),
    status: z.enum(['Queued', 'Ready', 'Failed']),
    rows: z.number().int(),
    file_id: z.string().nullable(),
    error: z.string().nullable(),
    requested_by: z.string(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .meta({ id: 'StaffExport' });
const WorkItem = z
  .object({
    kind: z.string(),
    id: z.string(),
    ref: z.string().meta({ description: 'The number staff read; for a payment, its payment number' }),
    title: z.string(),
    who: z.string().nullable(),
    barangay: z
      .string()
      .nullable()
      .meta({ description: 'The place to show: a barangay, or `Whole LGU` for an advisory for the whole municipality' }),
    status: z.string(),
    since: z.string().meta({ description: 'When the present step started' }),
    action: z.string(),
    link: z.string(),
    waiting_for: z
      .enum(['staff', 'resident'])
      .meta({ description: '`resident`: listed so staff can follow it, but the resident acts next (a flagged request); not staff work' }),
  })
  .meta({ id: 'WorkItem' });

const DashItem = z
  .object({
    kind: z.string(),
    id: z.string(),
    ref: z.string(),
    title: z.string(),
    barangay: z.string().nullable(),
    status: z.string(),
    since: z.string(),
    days_waiting: z.number(),
    hours_waiting: z
      .number()
      .int()
      .meta({ description: 'Whole hours waited so far (3 h 45 min is 3): say the wait from this, not from the rounded days' }),
    link: z.string(),
    incident_type: z.string().nullable().meta({ description: 'Incidents: the stored type (sos, flood, …); null otherwise' }),
    target_working_days: z.number().int().nullable().meta({ description: 'Overdue requests: the published processing time (Q-58)' }),
    working_days_waiting: z.number().int().nullable().meta({ description: 'Overdue requests: working days since filing' }),
  })
  .meta({ id: 'DashboardItem' });
const Source3 = z.enum(['available', 'denied', 'unavailable']);
const DashboardExtras = {
  test_data: z.boolean().meta({ description: 'QA2-16: true when the figures come from test or synthetic data (API-DASHBOARDS §0.4)' }),
  test_data_reasons: z.array(z.string()),
  incidents: z
    .object({ oldest_unvalidated: DashItem.nullable(), newest_unvalidated: DashItem.nullable(), unvalidated: z.number().int() })
    .nullable()
    .meta({
      description:
        'DB-40: incident reports not yet validated (legacy New + command received) the person can read; null without either incident page',
    }),
  requests: z
    .record(
      z.string(),
      z.object({
        mark_to_release: z.number().int().nullable(),
        oldest_mark_to_release: DashItem.nullable(),
        overdue: z.object({ count: z.number().int().nullable(), reason: z.string().nullable(), oldest: DashItem.nullable() }).nullable(),
        oldest_open: DashItem.nullable(),
      }),
    )
    .meta({
      description:
        'DB-40 per kind the person can open; null fields where the page is not open to them. Overdue needs a published processing time (Q-58)',
    }),
  verification: z.object({ oldest_waiting: DashItem.nullable() }),
  urgent: z
    .object({
      rule: z.literal('safety_then_overdue_then_pickup_then_oldest_open'),
      state: z.enum(['no_sources', 'has_tasks', 'partial', 'all_clear']),
      sources: z.object({ safety: Source3, overdue: Source3, pickup: Source3, oldest_open: Source3 }),
      candidates: z.array(
        DashItem.extend({ rank: z.number().int(), category: z.enum(['safety', 'overdue', 'pickup', 'oldest_open']), why: z.string() }),
      ),
    })
    .meta({
      description:
        "Q-47: up to 10 candidates from the person's own sources, ranked safety → overdue → pickup → oldest open, oldest first within each",
    }),
};

export const reportRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/staff/dashboard',
    {
      schema: {
        tags,
        operationId: 'getDashboard',
        summary: 'Scoped counts for the tabs I can open (Overview)',
        security: bearer,
        response: {
          200: z.object({
            generated_at: z.string(),
            figures: z.literal('live'),
            note: z.string(),
            scope: z.array(z.string()).nullable(),
            cards: z.array(
              z.object({
                tab: z.string(),
                key: z.string(),
                label: z.string(),
                value: z.number(),
                oldest_waiting_days: z
                  .number()
                  .nullable()
                  .meta({ description: 'DB-40: days the oldest item behind this card has waited; null where not applicable' }),
                oldest_waiting_hours: z.number().int().nullable().meta({ description: 'The same wait in whole hours' }),
              }),
            ),
            ...DashboardExtras,
          }),
          ...errorResponses(401, 403),
        },
      },
    },
    async (req) => dashboard(req),
  );
  app.get(
    '/staff/work-queue',
    {
      schema: {
        tags,
        operationId: 'getWorkQueue',
        summary: 'Records waiting on an action I hold, oldest first (My work queue)',
        description:
          '`total` and `counts` are of every record, whatever the `limit`. `sort=newest` puts the latest step first. Kinds include `barangay_update` and `advisory_approval`, only for people who may decide them.',
        security: bearer,
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(500).optional(),
          sort: z.enum(['oldest', 'newest']).optional().meta({ description: 'By `since`; oldest first when left out' }),
        }),
        response: {
          200: z.object({ total: z.number().int(), counts: z.record(z.string(), z.number()), items: z.array(WorkItem) }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => workQueue(req, req.query),
  );
  app.get(
    '/staff/search',
    {
      schema: {
        tags,
        operationId: 'staffSearch',
        summary: 'Search pages, residents, requests, payments, incidents, services and posts I can open',
        security: bearer,
        description:
          'Same matching as the portal (every word must match; Filipino/English synonyms; one or two typos forgiven in longer words). Payments are found by payment, Official Receipt or request number; incidents by number, title or type, with `link` as the incident’s own page and `open` null. Records outside my scope or items are never returned.',
        querystring: z.object({ q: z.string().trim().min(1).max(100), limit: z.coerce.number().int().min(1).max(100).optional() }),
        response: {
          200: z.object({
            query: z.string(),
            total: z.number().int(),
            did_you_mean: z.string(),
            items: z.array(
              z.object({
                type: z.enum(['page', 'record', 'person', 'barangay', 'service', 'action']),
                title: z.string(),
                subtitle: z.string(),
                icon: z.string(),
                link: z.string(),
                open: z.string().nullable(),
                score: z.number(),
                highlight: z.array(z.object({ text: z.string(), hit: z.boolean() })),
              }),
            ),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => staffSearch(req, req.query),
  );
  app.post(
    '/staff/exports',
    {
      schema: {
        tags,
        operationId: 'createExport',
        summary: 'Queue a CSV export (Reports & exports, Export action; audited)',
        security: bearer,
        description:
          'Rows are limited to my scope at the time I ask. The file is readable only by me, via `GET /files/:id/url`, for 7 days.',
        body: z.object({
          dataset: z.enum(EXPORT_DATASETS),
          status: z.string().max(40).optional(),
          barangay: z.string().optional(),
          from: Day.optional(),
          to: Day.optional(),
        }),
        response: { 202: Export, ...errorResponses(400, 401, 403) },
      },
    },
    async (req, reply) => reply.code(202).send(await createExport(req, req.body)),
  );
  app.get(
    '/staff/exports',
    {
      schema: {
        tags,
        operationId: 'listMyExports',
        summary: 'My exports',
        security: bearer,
        response: { 200: z.object({ items: z.array(Export) }), ...errorResponses(401, 403) },
      },
    },
    async (req) => myExports(req),
  );
  app.get(
    '/staff/exports/:id',
    {
      schema: {
        tags,
        operationId: 'getExport',
        summary: 'One of my exports',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        response: { 200: Export, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => getExport(req, req.params.id),
  );
};
