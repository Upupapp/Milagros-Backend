import { canonicalServiceKey } from './keys.ts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, errorResponses } from '../../lib/errors.ts';
import {
  catalog,
  copyService,
  createService,
  deleteService,
  getStaffService,
  listStaffServices,
  moveService,
  publishService,
  saveDraft,
  type Kind,
} from './service.ts';

const bearer = [{ bearerAuth: [] }];
const KIND = z.enum(['dokyu', 'tulong']);
const STATUS = z.enum(['Draft', 'Published', 'Paused', 'Archived']);

const Field = z
  .object({
    key: z.string(),
    label: z.string(),
    type: z.enum(['text', 'textarea', 'number', 'date', 'select', 'multiselect', 'checkbox', 'derivedAge']),
    required: z.boolean(),
    hint: z.string().optional(),
    options: z.array(z.string()).optional(),
    derivedFromKey: z.string().optional(),
    visibleWhenKey: z.string().optional(),
    visibleWhenValueIn: z.array(z.string()).optional(),
  })
  .meta({ id: 'ServiceFormField', description: 'Mobile ServiceFormField (same names; type is the ServiceFieldType name)' });
const FormSpec = z
  .object({ steps: z.array(z.object({ label: z.string(), description: z.string().optional(), fields: z.array(Field) })) })
  .meta({ id: 'ServiceFormSpec', description: 'Mobile ServiceFormSpec' });

const Definition = z.record(z.string(), z.unknown()).meta({
  id: 'ServiceDefinition',
  description: "The portal's service definition (docs/service-builder/service-definition.schema.json); validated server-side with Ajv",
});

const CatalogItem = z
  .object({
    key: z.string(),
    mobile_key: z.string().nullable().meta({
      description: 'The key the mobile app used before keys were made snake_case/prefixed (e.g. mcro_live_birth); still accepted on input',
    }),
    kind: KIND,
    name: z.string(),
    office: z.string(),
    fee: z.string(),
    days: z.string(),
    requirements: z.array(z.string()),
    requirements_detail: z
      .array(z.object({ label: z.string(), mandatory: z.boolean() }))
      .meta({ description: 'Each requirement with whether it must be given (mandatory unless the office marked it optional)' }),
    process: z.array(z.string()),
    amount: z.string().nullable(),
    icon: z.string().nullable(),
    formSpec: FormSpec.nullable().meta({ description: 'null: no service-specific questions (the generic Purpose + attachments flow)' }),
    group: z.string(),
    item: z.string(),
    description: z.string(),
    handledBy: z.enum(['barangay', 'lgu']),
    payment: z.object({ required: z.boolean(), amount: z.number().nullable(), methods: z.array(z.string()) }),
    output: z.object({ what: z.string(), validity: z.string(), pickup: z.string() }).nullable(),
    assistance: z.object({ form: z.string(), amount: z.string() }).nullable(),
    window: z.object({ mode: z.string(), from: z.string(), to: z.string(), slots: z.number().nullable() }),
    eligibility: z.object({
      minAge: z.number().nullable(),
      maxAge: z.number().nullable(),
      barangays: z.array(z.string()),
      oncePer: z.string(),
    }),
    status: z.enum(['Published', 'Paused']),
    version: z.number().int(),
    accepting_requests: z.boolean(),
    closed_reason: z.string().nullable(),
    sample: z.boolean().meta({
      description:
        'Some of its text (fee, processing time, requirements, description) is a sample the LGU has not confirmed: that text carries "Sample: confirm with the office"; show it as written',
    }),
  })
  .meta({
    id: 'CatalogItem',
    description: 'The mobile CatalogItem JSON (key … formSpec, same names) plus the definition fields an admin-made service adds',
  });

/** DOKYU-TWO-SERVICES.md: what the portal may offer on a service (in Dokyu only the Super Admin adds, copies, restores, or publishes a new service). */
const AdminFlags = {
  can_publish: z.boolean().meta({
    description:
      'There is a draft and you may publish it (Dokyu: a new version of an active service by those who manage it; a brand-new or switched-off service by the Super Admin only)',
  }),
  can_restore: z.boolean().meta({ description: 'It is Archived and you may switch it back on (Dokyu: Super Admin only)' }),
  can_copy: z.boolean().meta({ description: 'You may copy it into a new draft (Dokyu: Super Admin only)' }),
  switched_off: z.boolean().meta({
    description:
      'A published Dokyu service taken out of the app (status Archived): not in GET /catalog, no new requests (409 DOKYU_SERVICE_NOT_OFFERED); requests already filed are still worked',
  }),
};

const StaffService = z
  .object({
    key: z.string(),
    kind: KIND,
    item: z.string(),
    status: STATUS,
    published_version: z.number().int().nullable(),
    draft_version: z.number().int().nullable(),
    icon: z.string().nullable(),
    live: Definition.nullable(),
    draft: Definition.nullable(),
    versions: z.array(z.object({ version: z.number().int(), published_at: z.string().nullable(), published_by: z.string().nullable() })),
    optional_requirements: z.array(z.string()).meta({ description: 'Of the draft if there is one, otherwise of the live version' }),
    can_manage: z.boolean(),
    ...AdminFlags,
    sample_values: z.boolean().meta({
      description:
        'QA6-03: switched back on by the Super Admin; the app shows its fee and processing time as samples ("… · Sample: confirm with the office") until the next publish',
    }),
    version: z.number().int().meta({
      description:
        'v1.1.2: the service record version; send it back as `expected_version` on catalog writes (409 VERSION_CONFLICT if it moved)',
    }),
    access: z.enum(['catalogue', 'walk_in']).meta({
      description:
        'v1.1.2: `walk_in` when you see this service only to file walk-ins (no catalog page; Process on the item): live form only, no draft, no management',
    }),
  })
  .meta({ id: 'StaffService' });

const ExpectedVersionQuery = z.object({
  expected_version: z.coerce
    .number()
    .int()
    .min(0)
    .optional()
    .meta({ description: 'v1.1.2: the service `version` you last read; 409 VERSION_CONFLICT if it moved on' }),
});

const KeyParams = z.object({ key: z.string().min(1) });

export const catalogRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store, clock } = app.deps;

  app.get(
    '/catalog',
    {
      schema: {
        tags: ['catalog'],
        operationId: 'getCatalog',
        summary: 'The Dokyu and Tulong catalog (public)',
        description:
          'Published and paused services (paused: listed, closed to new requests). Archived services (in Dokyu: switched off, DOKYU-TWO-SERVICES.md) are never listed, and GET /catalog/:key answers 404 for them. Send If-None-Match with the last ETag to get 304.',
        querystring: z.object({ kind: KIND.optional() }),
        response: {
          200: z.object({ dokyu: z.array(CatalogItem), tulong: z.array(CatalogItem) }),
          304: z.null().meta({ description: 'Not modified' }),
          ...errorResponses(400),
        },
      },
    },
    async (req, reply) => {
      const { items, etag } = await catalog(store, clock.now(), req.query.kind);
      reply.header('etag', etag).header('cache-control', 'no-cache');
      if (req.headers['if-none-match'] === etag) return reply.code(304).send(null);
      return { dokyu: items.filter((i) => i.kind === 'dokyu'), tulong: items.filter((i) => i.kind === 'tulong') };
    },
  );

  app.get(
    '/catalog/:key',
    {
      schema: {
        tags: ['catalog'],
        operationId: 'getCatalogItem',
        summary: 'One catalog service (public)',
        params: KeyParams,
        response: { 200: CatalogItem, ...errorResponses(404) },
      },
    },
    async (req) => {
      const { items } = await catalog(store, clock.now());
      const item = items.find((i) => i.key === canonicalServiceKey(req.params.key));
      if (!item) throw new AppError(404, 'NOT_FOUND', `No service "${canonicalServiceKey(req.params.key)}" in the catalog`);
      return item;
    },
  );

  app.get(
    '/staff/services',
    {
      schema: {
        tags: ['catalog'],
        operationId: 'listStaffServices',
        summary: 'Services / Programs (staff)',
        security: bearer,
        description: 'Drafts are listed for their author and the Super Admin; other services for whoever can View the item.',
        querystring: z.object({ kind: KIND, status: STATUS.optional() }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                key: z.string(),
                kind: KIND,
                item: z.string(),
                name: z.string(),
                group: z.string(),
                office: z.string(),
                fee: z.string(),
                days: z.string(),
                status: STATUS,
                published_version: z.number().int().nullable(),
                has_draft: z.boolean(),
                can_manage: z.boolean(),
                ...AdminFlags,
                version: z.number().int().meta({ description: 'v1.1.2: the service record version (expected_version on writes)' }),
              }),
            ),
            can_add: z.boolean(),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => listStaffServices(req, req.query.kind as Kind, req.query.status),
  );

  app.get(
    '/staff/services/:key',
    {
      schema: {
        tags: ['catalog'],
        operationId: 'getStaffService',
        summary: 'One service: live definition, pending draft, versions',
        security: bearer,
        description:
          'Needs the catalog page (Dokyu Services, which Requirements & forms merged into, or Tulong Programs) and View on the item. v1.1.2: staff without the catalog page who can file walk-ins for the service (queue page + Process on the item, at their level) get its live form with `access: "walk_in"` (no draft, `can_manage` false).',
        params: KeyParams,
        response: { 200: StaffService, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => getStaffService(req, canonicalServiceKey(req.params.key)),
  );

  app.post(
    '/staff/services',
    {
      schema: {
        tags: ['catalog'],
        operationId: 'createService',
        summary: 'Add a service (saved as a draft)',
        security: bearer,
        description:
          'Accepts a portal-downloaded definition unchanged, or a partial one (missing fields come from the blank service). Needs the Approve action on something in the tab. Dokyu: Super Admin only (403 SUPER_ADMIN_ONLY, DOKYU-TWO-SERVICES.md).',
        body: z.object({
          kind: KIND,
          definition: Definition,
          optional_requirements: z
            .array(z.string())
            .optional()
            .meta({ description: 'Requirements that are not mandatory (every requirement is mandatory unless listed)' }),
        }),
        response: { 201: StaffService, ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req, reply) =>
      reply.code(201).send(await createService(req, req.body.kind, req.body.definition, req.body.optional_requirements)),
  );

  app.put(
    '/staff/services/:key/draft',
    {
      schema: {
        tags: ['catalog'],
        operationId: 'saveServiceDraft',
        summary: 'Save the draft (next version of a live service)',
        security: bearer,
        description:
          'Residents keep the live version until the draft is published. Requests already filed keep the version they started with.',
        params: KeyParams,
        body: z.object({
          definition: Definition,
          optional_requirements: z
            .array(z.string())
            .optional()
            .meta({ description: 'Requirements that are not mandatory (every requirement is mandatory unless listed)' }),
          expected_version: z
            .number()
            .int()
            .min(0)
            .optional()
            .meta({ description: 'v1.1.2: the service `version` you last read; 409 VERSION_CONFLICT if it moved on' }),
        }),
        response: { 200: StaffService, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) =>
      saveDraft(req, canonicalServiceKey(req.params.key), req.body.definition, req.body.optional_requirements, req.body.expected_version),
  );

  app.post(
    '/staff/services/:key/publish',
    {
      schema: {
        tags: ['catalog'],
        operationId: 'publishService',
        summary: 'Publish the draft',
        description:
          '422 PUBLISH_ISSUES lists what to fix (portal publishIssues). With Grant on Access control, staff access is set to exactly the staff step. Dokyu (DOKYU-TWO-SERVICES.md): those who manage an active service (Approve on it) publish its new versions; a brand-new draft or a switched-off service is Super Admin only (403 SUPER_ADMIN_ONLY).',
        security: bearer,
        params: KeyParams,
        querystring: ExpectedVersionQuery,
        response: { 200: StaffService, ...errorResponses(401, 403, 404, 409, 422) },
      },
    },
    async (req) => publishService(req, canonicalServiceKey(req.params.key), req.query.expected_version),
  );

  for (const move of ['pause', 'resume', 'archive', 'restore'] as const) {
    app.post(
      `/staff/services/:key/${move}`,
      {
        schema: {
          tags: ['catalog'],
          operationId: `${move}Service`,
          summary: {
            pause: 'Pause new requests',
            resume: 'Resume a paused service',
            archive: 'Archive (out of the app)',
            restore: 'Restore an archived service',
          }[move],
          ...(move === 'restore'
            ? {
                description:
                  'Dokyu: Super Admin only (403 SUPER_ADMIN_ONLY): switching a Dokyu service back on puts it in the app again (DOKYU-TWO-SERVICES.md).',
              }
            : {}),
          security: bearer,
          params: KeyParams,
          querystring: ExpectedVersionQuery,
          response: { 200: StaffService, ...errorResponses(401, 403, 404, 409) },
        },
      },
      async (req) => moveService(req, canonicalServiceKey(req.params.key), move, req.query.expected_version),
    );
  }

  app.post(
    '/staff/services/:key/copy',
    {
      schema: {
        tags: ['catalog'],
        operationId: 'copyService',
        summary: 'Make a copy (a new draft)',
        description: 'Dokyu: Super Admin only (403 SUPER_ADMIN_ONLY, DOKYU-TWO-SERVICES.md).',
        security: bearer,
        params: KeyParams,
        response: { 201: StaffService, ...errorResponses(401, 403, 404) },
      },
    },
    async (req, reply) => reply.code(201).send(await copyService(req, canonicalServiceKey(req.params.key))),
  );

  app.delete(
    '/staff/services/:key',
    {
      schema: {
        tags: ['catalog'],
        operationId: 'deleteService',
        summary: 'Delete a draft, or an archived service without requests',
        security: bearer,
        params: KeyParams,
        querystring: ExpectedVersionQuery,
        response: { 204: z.null(), ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      await deleteService(req, canonicalServiceKey(req.params.key), req.query.expected_version);
      return reply.code(204).send(null);
    },
  );
};
