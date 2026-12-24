import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { ExpectedVersion, ExpectedVersionQuery, lowercaseBodyFields, NextCursor, PageQuery } from '../../lib/http-schemas.ts';
import {
  advisoryAudienceCount,
  archiveAdvisory,
  createAdvisory,
  staffAdvisory,
  staffCentre,
  staffHotline,
  createCentre,
  createHotline,
  deleteCentre,
  deleteHotline,
  getIncident,
  INCIDENT_TYPES,
  listIncidents,
  myIncidents,
  publicAdvisories,
  publicCentres,
  publicHotlines,
  publishAdvisory,
  reportIncident,
  staffAdvisories,
  staffCentres,
  staffHotlines,
  transitionIncident,
  updateAdvisory,
  updateCentre,
  updateHotline,
} from './service.ts';

const bearer = [{ bearerAuth: [] }];
const tags = ['sakuna'];
const Params = z.object({ id: z.string().min(1) });
const IStatus = z.enum(['New', 'Acknowledged', 'Closed']);
const Severity = z.enum(['low', 'medium', 'high']);
const History = z.object({ status: IStatus, status_label: z.string(), at: z.string(), remarks: z.string().nullable() });
const CitizenIncident = z
  .object({
    id: z.string(),
    ref: z.string(),
    client_uuid: z.string(),
    type_key: z.string(),
    type: z.string(),
    title: z.string(),
    severity: Severity.nullable(),
    barangay: z.string(),
    sitio: z.string().nullable(),
    description: z.string(),
    lat: z.number().nullable(),
    lng: z.number().nullable(),
    photo_file_id: z.string().nullable(),
    status: IStatus,
    status_label: z.string(),
    office: z.string(),
    submitted_at: z.string(),
    updated_at: z.string(),
    history: z.array(History),
  })
  .meta({ id: 'Incident' });
const StaffIncident = CitizenIncident.extend({
  reporter_name: z.string(),
  reporter_mobile: z.string().nullable(),
  account_id: z.string(),
  source: z.string(),
  version: z.number().int(),
  history: z.array(z.object({ status: IStatus, by: z.string(), at: z.string(), remarks: z.string().nullable() })),
}).meta({ id: 'StaffIncident' });
const Hotline = z
  .object({
    id: z.string(),
    name: z.string(),
    office: z.string(),
    number: z.string().nullable(),
    kind: z.enum(['emergency', 'municipal']),
    source: z.string(),
    shown: z.boolean(),
    sort: z.number(),
    updated_at: z.string(),
    version: z.number().int().meta({ description: 'v1.1.3' }),
  })
  .meta({ id: 'StaffHotline' });
const PublicHotline = z
  .object({
    id: z.string(),
    name: z.string(),
    office: z.string(),
    number: z.string(),
    kind: z.enum(['emergency', 'municipal']),
    source: z.string(),
  })
  .meta({ id: 'Hotline' });
const CStatus = z.enum(['Standby', 'Open', 'Full', 'Closed']);
const Centre = z
  .object({
    id: z.string(),
    name: z.string(),
    barangay: z.string(),
    total_capacity: z.number().int(),
    current_occupancy: z.number().int(),
    available: z.number().int(),
    services: z.array(z.string()),
    amenities: z.array(z.string()),
    contact_number: z.string().nullable(),
    status: CStatus,
    lat: z.number().nullable(),
    lng: z.number().nullable(),
    is_sample: z.boolean(),
    updated_at: z.string(),
    version: z.number().int().meta({ description: 'v1.1.3: send it back as `expected_version` on staff edits' }),
  })
  .meta({ id: 'EvacuationCentre' });
const Level = z.enum(['info', 'warning', 'danger']);
const AStatus = z.enum(['Draft', 'Published', 'Archived']);
const Advisory = z
  .object({
    id: z.string(),
    title: z.string(),
    body: z.string(),
    level: Level,
    audience_barangays: z.array(z.string()),
    audience: z.string(),
    status: AStatus,
    published_at: z.string().nullable(),
    expires_at: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .meta({ id: 'Advisory' });
const StaffAdvisory = Advisory.extend({
  created_by: z.string(),
  published_by: z.string().nullable(),
  notified: z.number().int(),
  version: z.number().int(),
}).meta({ id: 'StaffAdvisory' });
const Phone = z
  .string()
  .trim()
  .regex(/^[0-9+()\- ]{3,20}$/, 'digits, spaces, +, - or ()');
const Lat = z.number().min(-90).max(90);
const Lng = z.number().min(-180).max(180);
const HotlineBody = z.object({
  name: z.string().trim().min(2).max(120),
  office: z.string().trim().min(2).max(160),
  number: Phone.nullable().optional(),
  kind: z.enum(['emergency', 'municipal']).optional(),
  source: z.string().max(300),
  shown: z.boolean().optional(),
  sort: z.number().int().min(0).max(1000).optional(),
});
const CentreBody = z.object({
  name: z.string().trim().min(2).max(160),
  barangay: z.string().min(1),
  total_capacity: z.number().int().min(1).max(100000),
  current_occupancy: z.number().int().min(0).optional(),
  services: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  amenities: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  contact_number: Phone.nullable().optional(),
  status: CStatus.optional(),
  lat: Lat.nullable().optional(),
  lng: Lng.nullable().optional(),
});
const AdvisoryBody = z.object({
  title: z.string().trim().min(3).max(140),
  body: z.string().trim().min(10).max(4000),
  level: Level.optional(),
  audience_barangays: z.array(z.string().min(1)).max(27).optional(),
  expires_at: z.iso.datetime().nullable().optional(),
});
const Deleted = z.object({ deleted: z.literal(true) });

export const sakunaRoutes: FastifyPluginAsyncZod = async (app) => {
  // ---- citizen incidents
  app.post(
    '/citizen/incidents',
    {
      preValidation: lowercaseBodyFields('severity'),
      schema: {
        tags,
        operationId: 'reportIncident',
        summary: 'Report an incident to MDRRMO (any registered resident, Unverified included)',
        description: `Idempotent on \`client_uuid\` (a replay returns the same report with 200). \`type\` is a key or label: ${Object.entries(
          INCIDENT_TYPES,
        )
          .map(([k, v]) => `${k} (${v})`)
          .join(
            ', ',
          )}. \`barangay\` defaults to the reporter's; \`landmark\` is an alias of \`sitio\`. \`photo_file_id\` is an \`incident_photo\` upload. Send \`lat\` and \`lng\` together; a position that is not one (one of the two, or out of range) is left out and the report is saved without it. Residents see \`status_label\` (New → "Submitted"). \`severity\` is lowercase; any casing is accepted (v1.1.3).`,
        security: bearer,
        body: z.object({
          client_uuid: z.uuid(),
          type: z.string().min(1).max(40),
          title: z.string().trim().max(140).optional(),
          severity: Severity.optional(),
          barangay: z.string().min(1).optional(),
          barangay_id: z.string().min(1).optional(),
          sitio: z.string().trim().max(160).optional(),
          landmark: z.string().trim().max(160).optional(),
          description: z.string().max(2000),
          lat: Lat.optional().catch(undefined),
          lng: Lng.optional().catch(undefined),
          photo_file_id: z.string().min(1).optional(),
          source: z.enum(['Mobile App', 'Citizen Portal']).optional(),
        }),
        response: { 200: CitizenIncident, 201: CitizenIncident, ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req, reply) => {
      const r = await reportIncident(req, req.body);
      return reply.code(r.created ? 201 : 200).send(r.dto);
    },
  );

  app.get(
    '/citizen/incidents',
    {
      schema: {
        tags,
        operationId: 'listMyIncidents',
        summary: 'My incident reports (newest first)',
        security: bearer,
        response: { 200: z.object({ items: z.array(CitizenIncident) }), ...errorResponses(401, 403) },
      },
    },
    async (req) => myIncidents(req),
  );

  // ---- public reads
  app.get(
    '/hotlines',
    {
      schema: {
        tags,
        operationId: 'listHotlines',
        summary: 'Legacy hotlines; not the verified coordination directory or its fallback',
        response: { 200: z.object({ items: z.array(PublicHotline), notice: z.string() }), ...errorResponses(503) },
      },
    },
    async (req) => publicHotlines(req.server.deps.store),
  );

  app.get(
    '/evacuation-centres',
    {
      schema: {
        tags,
        operationId: 'listEvacuationCentres',
        summary: 'Evacuation centers with live occupancy',
        description: '`is_sample` rows are placeholders until MDRRMO lists the real centers: label them.',
        querystring: z.object({ barangay: z.string().optional() }),
        response: { 200: z.object({ items: z.array(Centre) }), ...errorResponses(400) },
      },
    },
    async (req) => publicCentres(req.server.deps.store, req.query),
  );

  app.get(
    '/advisories',
    {
      schema: {
        tags,
        operationId: 'listAdvisories',
        summary: 'Published, unexpired advisories',
        description: 'With `barangay`, only those addressed to that barangay or to all barangays.',
        querystring: z.object({ barangay: z.string().optional() }),
        response: { 200: z.object({ items: z.array(Advisory) }), ...errorResponses(400) },
      },
    },
    async (req) => publicAdvisories(req.server.deps.store, req.server.deps.clock.now(), req.query),
  );

  // ---- staff incidents
  app.get(
    '/staff/incidents',
    {
      schema: {
        tags,
        operationId: 'listIncidents',
        summary: 'Incident reports in my barangays',
        security: bearer,
        querystring: z.object({
          status: IStatus.optional(),
          barangay: z.string().optional(),
          type: z.string().optional(),
          q: z.string().max(100).optional(),
        }),
        response: {
          200: z.object({
            items: z.array(StaffIncident),
            counts: z.object({ New: z.number().int(), Acknowledged: z.number().int(), Closed: z.number().int() }),
          }),
          ...errorResponses(400, 401, 403, 409),
        },
      },
    },
    async (req) => listIncidents(req, req.query),
  );

  app.get(
    '/staff/incidents/:id',
    {
      schema: {
        tags,
        operationId: 'getIncident',
        summary: 'One legacy incident report (command-managed IDs require dedicated endpoint)',
        security: bearer,
        params: Params,
        response: { 200: StaffIncident, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => getIncident(req, req.params.id),
  );

  app.post(
    '/staff/incidents/:id/transition',
    {
      schema: {
        tags,
        operationId: 'transitionIncident',
        summary: 'Acknowledge or close a report (Respond)',
        description: 'New → Acknowledged → Closed (New → Closed allowed for duplicates/false alarms). Closing needs `remarks`.',
        security: bearer,
        params: Params,
        body: z.object({
          to: z.enum(['Acknowledged', 'Closed']),
          remarks: z.string().max(1000).optional(),
          version: z.number().int().optional(),
        }),
        response: { 200: StaffIncident, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => transitionIncident(req, req.params.id, req.body),
  );

  // ---- staff hotlines
  app.get(
    '/staff/hotlines',
    {
      schema: {
        tags,
        operationId: 'staffListHotlines',
        summary: 'Legacy hotlines only; managed coordination contacts require scoped lifecycle',
        security: bearer,
        querystring: z.object(PageQuery),
        response: { 200: z.object({ items: z.array(Hotline), next_cursor: NextCursor }), ...errorResponses(400, 401, 403, 409, 503) },
      },
    },
    async (req) => staffHotlines(req, req.query),
  );
  app.get(
    '/staff/hotlines/:id',
    {
      schema: {
        tags,
        operationId: 'staffGetHotline',
        summary: 'One legacy hotline; managed IDs require scoped coordination lifecycle',
        security: bearer,
        params: Params,
        response: { 200: Hotline, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => staffHotline(req, req.params.id),
  );
  app.post(
    '/staff/hotlines',
    {
      schema: {
        tags,
        operationId: 'createHotline',
        summary: 'Add a legacy hotline; managed channels cannot be cloned to bypass lifecycle',
        security: bearer,
        body: HotlineBody,
        response: { 201: Hotline, ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req, reply) => reply.code(201).send(await createHotline(req, req.body)),
  );
  app.patch(
    '/staff/hotlines/:id',
    {
      schema: {
        tags,
        operationId: 'updateHotline',
        summary: 'Edit a hotline (Publish)',
        security: bearer,
        params: Params,
        body: HotlineBody.partial().extend({ expected_version: ExpectedVersion }),
        response: { 200: Hotline, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => updateHotline(req, req.params.id, req.body),
  );
  app.delete(
    '/staff/hotlines/:id',
    {
      schema: {
        tags,
        operationId: 'deleteHotline',
        summary: 'Remove a hotline (Publish; 911 is protected)',
        security: bearer,
        params: Params,
        querystring: ExpectedVersionQuery,
        response: { 200: Deleted, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => deleteHotline(req, req.params.id, req.query.expected_version),
  );

  // ---- staff evacuation centres
  app.get(
    '/staff/evacuation-centres',
    {
      schema: {
        tags,
        operationId: 'staffListEvacuationCentres',
        summary: 'Evacuation centers in my barangays',
        security: bearer,
        querystring: z.object(PageQuery),
        response: { 200: z.object({ items: z.array(Centre), next_cursor: NextCursor }), ...errorResponses(400, 401, 403) },
      },
    },
    async (req) => staffCentres(req, req.query),
  );
  app.get(
    '/staff/evacuation-centres/:id',
    {
      schema: {
        tags,
        operationId: 'staffGetEvacuationCentre',
        summary: 'One legacy evacuation center; managed profiles require protected protocol',
        security: bearer,
        params: Params,
        response: { 200: Centre, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => staffCentre(req, req.params.id),
  );
  app.post(
    '/staff/evacuation-centres',
    {
      schema: {
        tags,
        operationId: 'createEvacuationCentre',
        summary: 'Add an evacuation center (Publish)',
        security: bearer,
        body: CentreBody,
        response: { 201: Centre, ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req, reply) => reply.code(201).send(await createCentre(req, req.body)),
  );
  app.patch(
    '/staff/evacuation-centres/:id',
    {
      schema: {
        tags,
        operationId: 'updateEvacuationCentre',
        summary: 'Edit a center (occupancy/status: Respond; anything else: Publish)',
        security: bearer,
        params: Params,
        body: CentreBody.partial().extend({ expected_version: ExpectedVersion }),
        response: { 200: Centre, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => updateCentre(req, req.params.id, req.body),
  );
  app.delete(
    '/staff/evacuation-centres/:id',
    {
      schema: {
        tags,
        operationId: 'deleteEvacuationCentre',
        summary: 'Remove an empty center (Publish)',
        security: bearer,
        params: Params,
        querystring: ExpectedVersionQuery,
        response: { 200: Deleted, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => deleteCentre(req, req.params.id, req.query.expected_version),
  );

  // ---- staff advisories
  app.get(
    '/staff/advisories',
    {
      schema: {
        tags,
        operationId: 'staffListAdvisories',
        summary: 'Advisories (drafts included) for my barangays',
        security: bearer,
        querystring: z.object({ status: AStatus.optional(), ...PageQuery }),
        response: { 200: z.object({ items: z.array(StaffAdvisory), next_cursor: NextCursor }), ...errorResponses(400, 401, 403) },
      },
    },
    async (req) => staffAdvisories(req, req.query),
  );
  app.get(
    '/staff/advisories/audience-count',
    {
      preValidation: async (req) => {
        const q = req.query as Record<string, unknown>;
        if (typeof q['level'] === 'string') q['level'] = q['level'].trim().toLowerCase();
      },
      schema: {
        tags,
        operationId: 'staffAdvisoryAudienceCount',
        summary: 'How many residents an advisory would reach (v1.1.4; preview for the publish confirm)',
        description:
          'Counts the residents in an audience. BE-14: publishing through POST /staff/advisories/{id}/publish no longer notifies them (see that route); the figures describe the audience, not a send. `barangays`: comma-separated names or ids; empty = all barangays (LGU-wide staff only; others 403 OUT_OF_SCOPE). `level` defaults to `info` (any casing). `inbox` is everyone in the audience; `push_recipients` excludes residents who turned General advisories off, unless `level` is `danger` (Emergency, always on). `devices` counts registered push devices of those recipients (not `placeholder-` tokens, which are no phone). A Paused template holds non-emergency pushes.',
        security: bearer,
        querystring: z.object({ level: Level.optional(), barangays: z.string().max(2000).optional() }),
        response: {
          200: z
            .object({
              level: Level,
              emergency: z.boolean(),
              audience_barangays: z.array(z.string()),
              audience: z.string(),
              residents: z.number().int(),
              inbox: z.number().int(),
              push_recipients: z.number().int(),
              devices: z.number().int(),
              muted: z.number().int(),
              template_paused: z.boolean(),
            })
            .meta({ id: 'AdvisoryAudienceCount' }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => advisoryAudienceCount(req, req.query),
  );
  app.get(
    '/staff/advisories/:id',
    {
      schema: {
        tags,
        operationId: 'staffGetAdvisory',
        summary: 'One legacy advisory; managed S04 records require the dedicated endpoint',
        security: bearer,
        params: Params,
        response: { 200: StaffAdvisory, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => staffAdvisory(req, req.params.id),
  );
  app.post(
    '/staff/advisories',
    {
      preValidation: lowercaseBodyFields('level'),
      schema: {
        tags,
        operationId: 'createAdvisory',
        summary: 'Draft an advisory (Publish)',
        description:
          'Empty `audience_barangays` = all barangays (LGU-wide staff only). `level` is lowercase; any casing is accepted (v1.1.3).',
        security: bearer,
        body: AdvisoryBody,
        response: { 201: StaffAdvisory, ...errorResponses(400, 401, 403) },
      },
    },
    async (req, reply) => reply.code(201).send(await createAdvisory(req, req.body)),
  );
  app.patch(
    '/staff/advisories/:id',
    {
      preValidation: lowercaseBodyFields('level'),
      schema: {
        tags,
        operationId: 'updateAdvisory',
        summary: 'Edit a draft advisory (Publish)',
        security: bearer,
        params: Params,
        body: AdvisoryBody.partial().extend({ expected_version: ExpectedVersion }),
        response: { 200: StaffAdvisory, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => updateAdvisory(req, req.params.id, req.body),
  );
  app.post(
    '/staff/advisories/:id/publish',
    {
      schema: {
        tags,
        operationId: 'publishAdvisory',
        summary: 'Publish an older advisory: lists it in GET /advisories (Publish)',
        description:
          "BE-14 (QA-04 H6): residents are no longer notified (`notified` stays 0). The app opens advisory notices only for S04 advisories (GET /citizen/alert-advisories/{id}), so this route's notice could not be opened. To reach residents, adopt it (POST /staff/alert-legacy-advisories/{id}/adopt) and publish it as an S04 advisory.",
        security: bearer,
        params: Params,
        querystring: ExpectedVersionQuery,
        response: { 200: StaffAdvisory, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => publishAdvisory(req, req.params.id, req.query.expected_version),
  );
  app.post(
    '/staff/advisories/:id/archive',
    {
      schema: {
        tags,
        operationId: 'archiveAdvisory',
        summary: 'Take an advisory down (Publish)',
        security: bearer,
        params: Params,
        querystring: ExpectedVersionQuery,
        response: { 200: StaffAdvisory, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => archiveAdvisory(req, req.params.id, req.query.expected_version),
  );
};
