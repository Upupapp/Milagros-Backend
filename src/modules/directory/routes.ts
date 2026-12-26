import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { ExpectedVersion, ExpectedVersionQuery } from '../../lib/http-schemas.ts';
import {
  createRow,
  DAYS,
  deleteRow,
  directory,
  getBranding,
  getHall,
  getHours,
  getRow,
  getWeek,
  listHalls,
  listRows,
  OFFICES,
  OFFICIALS,
  putBranding,
  putHours,
  settingsBarangays,
  settingsStatusLabels,
  updateHall,
  updateRow,
} from './service.ts';
import { getRetention, putRetention, retentionDue, stopRetention } from '../retention/settings.ts';

const bearer = [{ bearerAuth: [] }];
const Params = z.object({ id: z.string().min(1) });
const Phone = z
  .string()
  .trim()
  .regex(/^[0-9+()\- ]{3,20}$/, 'digits, spaces, +, - or ()');
const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM (24 h)');
const Deleted = z.object({ deleted: z.literal(true) });
const Office = z
  .object({
    id: z.string(),
    key: z.string(),
    name: z.string(),
    subtitle: z.string(),
    head_name: z.string().nullable(),
    head_title: z.string().nullable(),
    head_photo_file_id: z.string().nullable(),
    handles_heading: z.string(),
    handles: z.array(z.string()),
    five_days: z.boolean(),
    location: z.string(),
    phone: z.string().nullable(),
    email: z.string().nullable(),
    shown: z.boolean(),
    sort: z.number(),
    version: z.number().int(),
  })
  .meta({ id: 'StaffDirectoryOffice' });
const OfficeBody = z.object({
  key: z
    .string()
    .regex(/^[a-z0-9-]{2,40}$/, 'kebab-case key')
    .optional()
    .meta({ description: 'Made from the name when left out' }),
  name: z.string().trim().min(2).max(120),
  subtitle: z.string().trim().max(200).default(''),
  head_name: z.string().max(120).nullable().default(null),
  head_title: z.string().max(120).nullable().default(null),
  head_photo_file_id: z.string().nullable().default(null),
  handles_heading: z.string().max(60).default('WHAT THEY HANDLE'),
  handles: z.array(z.string().trim().min(1).max(120)).max(30).default([]),
  five_days: z.boolean().default(false),
  location: z.string().max(200).default('Municipal Government Center, Bacolod, Milagros, Masbate'),
  phone: Phone.nullable().default(null),
  email: z.email().nullable().default(null),
  shown: z.boolean().default(true),
  sort: z.number().int().min(0).max(1000).default(100),
});
const OfficePatch = z
  .object({
    name: z.string().trim().min(2).max(120),
    subtitle: z.string().trim().max(200),
    head_name: z.string().max(120).nullable(),
    head_title: z.string().max(120).nullable(),
    head_photo_file_id: z.string().nullable(),
    handles_heading: z.string().max(60),
    handles: z.array(z.string().trim().min(1).max(120)).max(30),
    five_days: z.boolean(),
    location: z.string().max(200),
    phone: Phone.nullable(),
    email: z.email().nullable(),
    shown: z.boolean(),
    sort: z.number().int().min(0).max(1000),
  })
  .partial();
const Official = z
  .object({
    id: z.string(),
    name: z.string(),
    position: z.string(),
    kind: z.enum(['executive', 'sb_member', 'ex_officio']),
    photo_file_id: z.string().nullable(),
    term: z.string().nullable(),
    source: z.string(),
    shown: z.boolean(),
    sort: z.number(),
    version: z.number().int(),
  })
  .meta({ id: 'StaffOfficial' });
const OfficialBody = z.object({
  name: z.string().trim().min(2).max(120),
  position: z.string().trim().min(2).max(120),
  kind: z.enum(['executive', 'sb_member', 'ex_officio']),
  photo_file_id: z.string().nullable().default(null),
  term: z.string().max(40).nullable().default(null),
  source: z.string().trim().min(5).max(300),
  shown: z.boolean().default(true),
  sort: z.number().int().min(0).max(1000).default(100),
});
/** v1.1.2 fix: the edit body has no defaults (OfficialBody.partial() kept them, so an edit reset photo, term, shown and sort). */
const OfficialPatch = z
  .object({
    name: z.string().trim().min(2).max(120),
    position: z.string().trim().min(2).max(120),
    kind: z.enum(['executive', 'sb_member', 'ex_officio']),
    photo_file_id: z.string().nullable(),
    term: z.string().max(40).nullable(),
    source: z.string().trim().min(5).max(300),
    shown: z.boolean(),
    sort: z.number().int().min(0).max(1000),
  })
  .partial();
const Hours = z.object({
  day: z.string(),
  open: z.string().nullable(),
  close: z.string().nullable(),
  closed: z.boolean(),
  label: z.string(),
});
const Hall = z
  .object({
    id: z.string(),
    barangay: z.string(),
    hall_name: z.string(),
    address: z.string().nullable(),
    captain: z.string().nullable(),
    contact: z.string().nullable(),
    hours_note: z.string().nullable(),
    shown: z.boolean(),
    version: z.number().int(),
  })
  .meta({ id: 'StaffBarangayHall' });
const Branding = z
  .object({
    app_name: z.string(),
    brand_line: z.string(),
    primary_color: z.string(),
    seal_file_id: z.string().nullable(),
    seal_approved: z.boolean(),
    version: z.number().int().meta({ description: 'v1.1.6: send it back as `expected_version`' }),
  })
  .meta({ id: 'Branding' });
const RuleText = z.object({
  keep_days: z.number().int().nullable(),
  action: z
    .enum(['archive', 'delete', 'keep'])
    .meta({ description: '`archive` is not sent since 26 Dec 2026: it never did anything, so it is saved and answered as `keep`' }),
  basis: z.string().nullable(),
  status: z.enum(['To be set', 'Set']),
  set_by: z.string().nullable(),
  set_at: z.string().nullable(),
});
const Rule = RuleText.extend({
  record: z.string(),
  label: z.string(),
  version: z.number().int().meta({ description: 'v1.1.5: 0 = never set; send it back as `expected_version`' }),
  min_days: z
    .number()
    .int()
    .nullable()
    .meta({ description: 'The shortest `keep_days` a `delete` rule may have; null when there is none (26 Dec 2026)' }),
  starts_at: z.string().nullable().meta({
    description: 'When a new or shorter `delete` rule starts; null once it has started. Until then it can be stopped (26 Dec 2026)',
  }),
  previous: RuleText.nullable().meta({
    description: 'The rule that still counts until `starts_at`; null when nothing waits (26 Dec 2026)',
  }),
  total: z.number().int().nullable().optional().meta({
    description: 'In the list only: how many of these records there are today, finished or not; null = not counted (26 Dec 2026)',
  }),
  oldest_at: z.string().nullable().optional().meta({
    description: 'In the list only: the day the oldest of them was filed; null when there is none (26 Dec 2026)',
  }),
}).meta({ id: 'RetentionRule' });
const RecordParams = z.object({ record: z.string().min(1) });

export const directoryRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/directory',
    {
      schema: {
        tags: ['directory'],
        operationId: 'getDirectory',
        summary: 'Offices with heads and hours, elected officials, barangay halls (cached with ETag)',
        description:
          "Offices use the app's `OfficeEntry` keys (`id, name, subtitle, headName, headTitle, headPhoto, handlesHeading, handles, fiveDays`) plus `hours`, `location`, `phone`, `email`. `If-None-Match` → 304.",
        response: {
          200: z
            .object({
              location: z.string(),
              hours: z.record(z.string(), z.unknown()),
              offices: z.array(z.record(z.string(), z.unknown())),
              officials: z.array(z.record(z.string(), z.unknown())),
              barangay_halls: z.array(z.record(z.string(), z.unknown())),
            })
            .meta({ id: 'Directory' }),
          304: z.null().meta({ description: 'Not modified' }),
          ...errorResponses(400),
        },
      },
    },
    async (req, reply) => {
      const { body, etag } = await directory(req.server.deps.store);
      reply.header('etag', etag).header('cache-control', 'no-cache');
      if (req.headers['if-none-match'] === etag) return reply.code(304).send(null);
      return body;
    },
  );

  const tags = ['directory'];
  app.get(
    '/staff/directory/offices',
    {
      schema: {
        tags,
        operationId: 'staffListOffices',
        summary: 'Offices and heads',
        security: bearer,
        response: { 200: z.object({ items: z.array(Office) }), ...errorResponses(401, 403) },
      },
    },
    async (req) => listRows(req, OFFICES) as never,
  );
  app.post(
    '/staff/directory/offices',
    {
      schema: {
        tags,
        operationId: 'createOffice',
        summary: 'Add an office (Edit)',
        security: bearer,
        body: OfficeBody,
        response: { 201: Office, ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req, reply) => reply.code(201).send((await createRow(req, OFFICES, req.body)) as never),
  );
  app.get(
    '/staff/directory/offices/:id',
    {
      schema: {
        tags,
        operationId: 'staffGetOffice',
        summary: 'One office (id or key)',
        security: bearer,
        params: Params,
        response: { 200: Office, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => getRow(req, OFFICES, req.params.id) as never,
  );
  app.patch(
    '/staff/directory/offices/:id',
    {
      schema: {
        tags,
        operationId: 'updateOffice',
        summary: 'Edit an office (Edit; id or key)',
        security: bearer,
        params: Params,
        body: OfficePatch.extend({ expected_version: ExpectedVersion }),
        response: { 200: Office, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => updateRow(req, OFFICES, req.params.id, req.body) as never,
  );
  app.delete(
    '/staff/directory/offices/:id',
    {
      schema: {
        tags,
        operationId: 'deleteOffice',
        summary: 'Remove an office (Edit)',
        security: bearer,
        params: Params,
        querystring: ExpectedVersionQuery,
        response: { 200: Deleted, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => deleteRow(req, OFFICES, req.params.id, req.query.expected_version),
  );
  app.get(
    '/staff/directory/officials',
    {
      schema: {
        tags,
        operationId: 'staffListOfficials',
        summary: 'Elected officials',
        security: bearer,
        response: { 200: z.object({ items: z.array(Official) }), ...errorResponses(401, 403) },
      },
    },
    async (req) => listRows(req, OFFICIALS) as never,
  );
  app.post(
    '/staff/directory/officials',
    {
      schema: {
        tags,
        operationId: 'createOfficial',
        summary: 'Add an official (Edit; `source` required)',
        security: bearer,
        body: OfficialBody,
        response: { 201: Official, ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req, reply) => reply.code(201).send((await createRow(req, OFFICIALS, req.body)) as never),
  );
  app.get(
    '/staff/directory/officials/:id',
    {
      schema: {
        tags,
        operationId: 'staffGetOfficial',
        summary: 'One elected official',
        security: bearer,
        params: Params,
        response: { 200: Official, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => getRow(req, OFFICIALS, req.params.id) as never,
  );
  app.patch(
    '/staff/directory/officials/:id',
    {
      schema: {
        tags,
        operationId: 'updateOfficial',
        summary: 'Edit an official (Edit)',
        security: bearer,
        params: Params,
        body: OfficialPatch.extend({ expected_version: ExpectedVersion }),
        response: { 200: Official, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => updateRow(req, OFFICIALS, req.params.id, req.body) as never,
  );
  app.delete(
    '/staff/directory/officials/:id',
    {
      schema: {
        tags,
        operationId: 'deleteOfficial',
        summary: 'Remove an official (Edit)',
        security: bearer,
        params: Params,
        querystring: ExpectedVersionQuery,
        response: { 200: Deleted, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => deleteRow(req, OFFICIALS, req.params.id, req.query.expected_version),
  );
  app.get(
    '/staff/directory/hours',
    {
      schema: {
        tags,
        operationId: 'staffGetOfficeHours',
        summary: 'Office hours (standard 4-day week and 5-day offices)',
        security: bearer,
        response: {
          200: z.object({
            standard: z.array(Hours),
            five_day: z.array(Hours),
            versions: z
              .object({ standard: z.number().int(), five_day: z.number().int() })
              .meta({ description: 'v1.1.5: per-week version for `expected_version` on PUT' }),
          }),
          ...errorResponses(401, 403),
        },
      },
    },
    async (req) => getHours(req),
  );
  app.get(
    '/staff/directory/hours/:schedule',
    {
      schema: {
        tags,
        operationId: 'staffGetOfficeWeek',
        summary: 'One week of office hours with its version',
        security: bearer,
        params: z.object({ schedule: z.enum(['standard', 'five_day']) }),
        response: { 200: z.object({ schedule: z.string(), days: z.array(Hours), version: z.number().int() }), ...errorResponses(401, 403) },
      },
    },
    async (req) => getWeek(req, req.params.schedule),
  );
  app.put(
    '/staff/directory/hours/:schedule',
    {
      schema: {
        tags,
        operationId: 'putOfficeHours',
        summary: 'Replace a week of office hours (Edit)',
        security: bearer,
        params: z.object({ schedule: z.enum(['standard', 'five_day']) }),
        body: z.object({
          days: z.array(z.object({ day: z.enum(DAYS), open: Time.nullable(), close: Time.nullable() })).length(7),
          expected_version: ExpectedVersion,
        }),
        response: {
          200: z.object({ schedule: z.string(), days: z.array(Hours), version: z.number().int() }),
          ...errorResponses(400, 401, 403, 409),
        },
      },
    },
    async (req) => putHours(req, req.params.schedule, req.body.days, req.body.expected_version),
  );
  app.get(
    '/staff/directory/halls',
    {
      schema: {
        tags,
        operationId: 'staffListBarangayHalls',
        summary: 'Barangay halls (one per barangay)',
        security: bearer,
        response: { 200: z.object({ items: z.array(Hall) }), ...errorResponses(401, 403) },
      },
    },
    async (req) => listHalls(req),
  );
  app.get(
    '/staff/directory/halls/:id',
    {
      schema: {
        tags,
        operationId: 'staffGetBarangayHall',
        summary: 'One barangay hall (id or barangay name)',
        security: bearer,
        params: Params,
        response: { 200: Hall, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => getHall(req, req.params.id),
  );
  app.patch(
    '/staff/directory/halls/:id',
    {
      schema: {
        tags,
        operationId: 'updateBarangayHall',
        summary: 'Edit a barangay hall (Edit; id or barangay name)',
        security: bearer,
        params: Params,
        body: z
          .object({
            hall_name: z.string().trim().min(2).max(120),
            address: z.string().max(200).nullable(),
            captain: z.string().max(120).nullable(),
            contact: Phone.nullable(),
            hours_note: z.string().max(120).nullable(),
            shown: z.boolean(),
          })
          .partial()
          .extend({ expected_version: ExpectedVersion }),
        response: { 200: Hall, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => updateHall(req, req.params.id, req.body),
  );

  const st = ['settings'];
  app.get(
    '/staff/settings/barangays',
    {
      schema: {
        tags: st,
        operationId: 'settingsBarangays',
        summary: 'The 27 barangays with resident, staff and evacuation center counts (read-only)',
        description:
          '`residents` is every registry record, somebody with a second account counted once; `residents_in_app` those who can ' +
          'sign in to the app. `scoped_staff` counts staff who can sign in and whose work is limited to barangays that include this one.',
        security: bearer,
        response: {
          200: z.object({
            editable: z.boolean(),
            note: z.string(),
            whole_lgu_staff: z
              .number()
              .int()
              .meta({ description: 'Staff who can sign in and are not limited to barangays, Super Admins included (26 Dec 2026)' }),
            items: z.array(z.record(z.string(), z.unknown())),
          }),
          ...errorResponses(401, 403),
        },
      },
    },
    async (req) => settingsBarangays(req),
  );
  app.get(
    '/staff/settings/status-labels',
    {
      schema: {
        tags: st,
        operationId: 'settingsStatusLabels',
        summary: 'Canonical status labels (read-only)',
        security: bearer,
        response: {
          200: z.object({ editable: z.boolean(), note: z.string(), items: z.array(z.record(z.string(), z.unknown())) }),
          ...errorResponses(401, 403),
        },
      },
    },
    async (req) => settingsStatusLabels(req),
  );
  app.get(
    '/staff/settings/branding',
    {
      schema: {
        tags: st,
        operationId: 'getBranding',
        summary: 'Branding',
        security: bearer,
        response: { 200: Branding, ...errorResponses(401, 403) },
      },
    },
    async (req) => getBranding(req),
  );
  app.put(
    '/staff/settings/branding',
    {
      schema: {
        tags: st,
        operationId: 'putBranding',
        summary: 'Change branding (Edit); also served in GET /app-content',
        security: bearer,
        body: z
          .object({
            app_name: z.string().trim().min(2).max(40),
            brand_line: z.string().trim().max(120),
            primary_color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
            seal_file_id: z.string().nullable(),
          })
          .partial()
          .extend({ expected_version: ExpectedVersion }),
        response: { 200: Branding, ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req) => putBranding(req, req.body),
  );
  app.get(
    '/staff/settings/retention',
    {
      schema: {
        tags: st,
        operationId: 'getRetention',
        summary: 'Retention periods per record type',
        security: bearer,
        response: {
          200: z.object({
            note: z.string(),
            safe_delete: z.boolean().meta({
              description:
                'This server deletes safely (26 Dec 2026): counted from the day a record was finished, never before its appeal days ' +
                'are over or its money is settled, with its papers, and 7 days after the rule was saved. Missing: do not offer `delete`.',
            }),
            items: z.array(Rule),
            last_sweep: z
              .object({
                at: z.string(),
                finished: z.boolean().optional().meta({ description: 'false: it is running, or it broke off and the next run goes on' }),
                files_expired: z.number().int(),
                staff_notices_removed: z
                  .number()
                  .int()
                  .optional()
                  .meta({ description: 'Staff notices past 90 days that this run removed (absent on runs before 27 Nov 2026)' }),
                deleted: z.record(z.string(), z.number()),
                skipped: z.array(z.string()),
                kept_back: z
                  .record(z.string(), z.number())
                  .optional()
                  .meta({ description: 'Old enough, but staying for a while: an appeal is still possible, or money is not settled' }),
                papers_deleted: z.number().int().optional().meta({ description: 'Uploads that went with their records' }),
                papers_without_record: z
                  .number()
                  .int()
                  .optional()
                  .meta({ description: 'Uploads whose record is gone, left alone because it is not certain that they have to go' }),
                profiles_cleared: z
                  .number()
                  .int()
                  .optional()
                  .meta({ description: 'Completed deletion requests whose profile could be cleared in this run' }),
              })
              .nullable()
              .meta({
                description: 'The last daily clean-up: once per day at midnight (Manila), or right after a start when it was missed',
              }),
          }),
          ...errorResponses(401, 403),
        },
      },
    },
    async (req) => getRetention(req),
  );
  app.put(
    '/staff/settings/retention/:record',
    {
      schema: {
        tags: st,
        operationId: 'putRetention',
        summary: 'Set a retention period (Edit; `basis` required)',
        description:
          'A new or shorter `delete` rule starts 7 days after it is saved (`starts_at`); until then the rule in `previous` ' +
          'counts, and `POST …/stop` puts it back. Refusals: 400 `RETENTION_PERIOD_TOO_SHORT` (below `min_days`), 400 ' +
          '`RETENTION_NOT_DELETED` (the audit log), 400 `BASIS_REQUIRED`, 409 `VERSION_CONFLICT`.',
        security: bearer,
        params: RecordParams,
        body: z.object({
          keep_days: z.number().int().min(1).max(36500).nullable(),
          action: z.enum(['archive', 'delete', 'keep']),
          basis: z.string().max(300),
          expected_version: ExpectedVersion,
        }),
        response: { 200: Rule, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => putRetention(req, req.params.record, req.body),
  );
  app.get(
    '/staff/settings/retention/:record/due',
    {
      schema: {
        tags: st,
        operationId: 'getRetentionDue',
        summary: 'How many records a `delete` rule with this period would take (Edit; changes nothing)',
        description:
          'Counted for the first clean-up after the rule starts (`starts_at`, null = at once), by the same rule as that clean-up. ' +
          '400 `RETENTION_PERIOD_TOO_SHORT` below `min_days`.',
        security: bearer,
        params: RecordParams,
        querystring: z.object({ keep_days: z.coerce.number().int().min(1).max(36500) }),
        response: {
          200: z
            .object({
              record: z.string(),
              keep_days: z.number().int(),
              starts_at: z.string().nullable(),
              count: z.number().int().meta({ description: 'Records the first clean-up would delete' }),
              oldest_at: z.string().nullable().meta({ description: 'The day the oldest of them was finished' }),
              kept_back: z.number().int().meta({
                description: 'Old enough, but staying for a while: an appeal is still possible, money is not settled, or a payment is kept',
              }),
              kept_for_payment: z.number().int().meta({
                description: 'Of `kept_back`, the requests that stay only because their payment is still kept (26 Dec 2026)',
              }),
            })
            .meta({ id: 'RetentionDue' }),
          ...errorResponses(400, 401, 403, 404),
        },
      },
    },
    async (req) => retentionDue(req, req.params.record, req.query.keep_days),
  );
  app.post(
    '/staff/settings/retention/:record/stop',
    {
      schema: {
        tags: st,
        operationId: 'stopRetention',
        summary: 'Stop a `delete` rule that has not started: the rule in `previous` comes back (Edit)',
        description: '409 `RETENTION_ALREADY_STARTED` when nothing is waiting any more.',
        security: bearer,
        params: RecordParams,
        body: z.object({ expected_version: ExpectedVersion }),
        response: { 200: Rule, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => stopRetention(req, req.params.record, req.body.expected_version),
  );
};
