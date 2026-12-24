import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { commandReporter, legacyPhoto } from './incident-support.ts';
import { COMMAND_PHASES, LEGACY_STATUSES, SOURCES, listRegister, registerCounts } from './register.ts';

const base = { tags: ['sakuna'], security: [{ bearerAuth: [] }] };
/** A real calendar date (YYYY-MM-DD); 2026-02-31 is refused, never rolled over. */
export const Day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
  .refine((d) => {
    const t = Date.parse(`${d}T00:00:00Z`);
    return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d;
  }, 'Not a real calendar date');
export const RegisterFilters = {
  from: Day.optional(),
  to: Day.optional(),
  source: z.enum(SOURCES).optional(),
  phase: z.enum(COMMAND_PHASES).optional(),
  legacy_status: z.enum(LEGACY_STATUSES).optional(),
  open_only: z.enum(['true']).optional().meta({
    description:
      'Sakuna review (23 Dec 2026): leave out closed reports (Command & response closed or closed before adoption; older reports Closed). Combines with phase and legacy_status',
  }),
  type: z.string().max(40).optional(),
  barangay_id: z.string().min(1).max(64).optional(),
  // Sakuna step 6 (Kim, 20 Nov 2026): "none" lists reports not linked to a disaster (older-app reports never are).
  event_id: z.union([z.uuid(), z.literal('none')]).optional(),
  q: z.string().trim().max(100).optional(),
};
/** Relief distribution report (owner, 1 Dec 2026): several barangays, by id, separated by commas. */
export const BarangayIds = z
  .string()
  .regex(/^[^,\s]{1,64}(,[^,\s]{1,64}){0,49}$/, 'Barangay ids, separated by commas')
  .optional()
  .meta({ description: 'Comma-separated barangay ids (at most 50), each in your Sakuna scope; none: every barangay in your scope' });
const block = <T extends z.ZodType>(data: T) =>
  z.object({
    status: z.enum(['available', 'partial', 'denied', 'unavailable']),
    reasons: z.array(z.string()),
    complete: z.boolean(),
    checked_at: z.string(),
    data: data.nullable(),
  });
const RegisterItem = z
  .object({
    kind: z.enum(['command', 'legacy']),
    id: z.string(),
    ref: z.string(),
    title: z.string(),
    type: z.string(),
    barangay_id: z.string().nullable(),
    barangay: z.string(),
    location: z.object({
      description: z.string().nullable(),
      lat: z.number().nullable(),
      lng: z.number().nullable(),
      mode: z.string().nullable(),
    }),
    reported_urgency: z.string().nullable(),
    reviewed_severity: z.string().nullable(),
    phase: z.string().nullable(),
    decision: z.enum(['validate', 'needs_information', 'duplicate', 'not_actionable']).nullable().meta({
      description:
        'What the review decided, for a Command & response case; null before a review, after its details changed, and for older-app reports. A `received` report decided `duplicate` or `not_actionable` has nothing left to validate: it waits to be closed',
    }),
    legacy_status: z.enum(LEGACY_STATUSES).nullable(),
    resolution: z.string().nullable(),
    source: z.object({
      channel: z.enum(['resident_app', 'staff_intake', 'legacy_resident', 'legacy_adopted', 'imported']).meta({
        description:
          '`imported`: a past report imported from a file (label "Imported"), closed (phase legacy_closed), dated the day in the file',
      }),
      staff_channel: z.string().nullable(),
    }),
    reporter_name: z.string().nullable(),
    evidence_count: z.number().int(),
    event_id: z.string().nullable(),
    received_at: z.string(),
    adopted_at: z.string().nullable(),
    updated_at: z.string(),
    version: z.number().int(),
    open: z.object({ route: z.string() }),
  })
  .meta({ id: 'IncidentRegisterItem' });
/** Shared with GET /staff/sakuna-analytics/incidents, so the register and the overview count the same way. */
export const BY_PHASE =
  'Reports by step. `received` counts those still awaiting validation: one already reviewed as a duplicate or not actionable is in `received_decided`, so the two together add up to `total`';
export const ReceivedDecided = z.object({ duplicate: z.number().int(), not_actionable: z.number().int() }).meta({
  description: 'Received reports already reviewed as a duplicate or not actionable: they wait to be closed, not validated',
});
const Matched = z.object({ matched: z.number().int(), excluded_by_filter: z.boolean() });
const RangeOut = z
  .object({ from: z.string().nullable(), to: z.string().nullable(), defaulted: z.boolean() })
  .meta({ description: 'The applied received-date range; with no from/to, the last 90 Manila days (defaulted true)' });

export const sakunaInsightRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/staff/incident-register',
    {
      schema: {
        ...base,
        operationId: 'listIncidentRegister',
        summary: 'Incident reports from both stores, each under its own permission and scope, newest first (Sakuna v2)',
        description:
          'Command & response cases (resident app, staff intake, adopted legacy, imported past reports) and unadopted legacy reports. A store the caller cannot read is `denied` in `sources`, never silently empty. `received_at` is the server receipt time (for adopted legacy cases, the original report). `from`/`to` are inclusive Asia/Manila dates; with neither, the last 90 days (`range.defaulted`). Command & response View without an office assignment is `denied` with reason COMMAND_OFFICE_UNASSIGNED. Never returns the reporter mobile or description held on the legacy mirror rows. Read-only: open and act on records through their existing endpoints.',
        querystring: z.object({
          ...RegisterFilters,
          limit: z.coerce.number().int().min(1).max(100).default(25),
          cursor: z.string().max(400).optional(),
        }),
        response: {
          200: z.object({
            items: z.array(RegisterItem),
            next_cursor: z.string().nullable(),
            range: RangeOut,
            sources: z.object({ command: block(Matched), legacy: block(Matched) }),
          }),
          ...errorResponses(400, 401, 403, 409),
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      return listRegister(req, req.query);
    },
  );

  app.get(
    '/staff/incident-register/summary',
    {
      schema: {
        ...base,
        operationId: 'getIncidentRegisterCounts',
        summary: 'Counts for the incident register filters, per store (Sakuna v2)',
        querystring: z.object(RegisterFilters),
        response: {
          200: z.object({
            range: RangeOut,
            sources: z.object({
              command: block(
                z.object({
                  total: z.number().int(),
                  by_phase: z.record(z.string(), z.number().int()).meta({ description: BY_PHASE }),
                  received_decided: ReceivedDecided,
                  by_source: z.record(z.string(), z.number().int()),
                }),
              ),
              legacy: block(z.object({ total: z.number().int(), by_status: z.record(z.string(), z.number().int()) })),
            }),
          }),
          ...errorResponses(400, 401, 403, 409),
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      return registerCounts(req, req.query);
    },
  );

  app.get(
    '/staff/incidents/:id/photo',
    {
      schema: {
        ...base,
        operationId: 'readLegacyIncidentPhoto',
        summary: "A legacy incident report photo as authenticated bytes, under the report's own gate (Sakuna v2)",
        description:
          "`:id` is the report id or ref. Incident reports access and the report's barangay in scope. Command-managed reports answer 409 COMMAND_ENDPOINT_REQUIRED (use the command evidence route).",
        params: z.object({ id: z.string().min(1).max(64) }),
        response: { 200: z.any().meta({ description: 'The photo bytes' }), ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      const { file, data } = await legacyPhoto(req, req.params.id);
      return reply
        .header('content-type', file.mime)
        .header('content-length', data.length)
        .header('cache-control', 'private, no-store')
        .header('x-content-type-options', 'nosniff')
        .send(data);
    },
  );

  app.get(
    '/staff/command-incidents/:id/reporter',
    {
      schema: {
        ...base,
        operationId: 'getCommandIncidentReporter',
        summary: "A resident reporter's contact for a call-back; off until the Q-17 decision (Sakuna v2)",
        description:
          'Needs INCIDENT_REPORTER_CONTACT=on (default off: 403 POLICY_PENDING), Command & response Respond and the case in scope. Returns name and mobile only. Each read is audited (fields, not values).',
        params: z.object({ id: z.uuid() }),
        response: { 200: z.object({ name: z.string(), mobile: z.string().nullable() }), ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      return commandReporter(req, req.params.id);
    },
  );
};
