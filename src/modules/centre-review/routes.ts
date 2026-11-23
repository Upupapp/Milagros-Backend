import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import {
  Boundary,
  TrustData,
  ProvenanceData,
  Prepare,
  Recapture,
  Bound,
  Decide,
  Revoke,
  Provenance,
  Receipt,
  Fence,
  Current,
  Manifest,
  EventData,
} from './schemas.ts';
import * as service from './service.ts';
const row = { id: z.uuid(), version: z.number().int().positive(), created_at: z.string(), updated_at: z.string() },
  page = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25), cursor: z.string().optional() }),
  params = z.object({ id: z.uuid() }),
  caseParams = params.extend({ case_id: z.uuid() }),
  commandParams = params.extend({ uuid: z.uuid() }),
  errors = errorResponses(400, 401, 403, 404, 409, 503);
export const centreReviewRoutes: FastifyPluginAsyncZod = async (app) => {
  const store = app.deps.store,
    root = '/staff/centre-configurations/:id/administrative-review',
    base = { tags: ['Synthetic centre review'], security: [{ bearerAuth: [] }] };
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('cache-control', 'private, no-store').header('x-content-type-options', 'nosniff');
    return payload;
  });
  app.get(
    '/staff/centre-review-context',
    {
      schema: {
        ...base,
        operationId: 'getSyntheticCentreReviewContext',
        summary: 'Actual-user granular synthetic review actions; real policy and operational authority unavailable',
        response: {
          200: Boundary.extend({
            person_id: z.string(),
            user_id: z.uuid(),
            actions: z.array(z.string()),
            synthetic_enabled: z.boolean(),
            server_time: z.string(),
            limits: z.object({
              cases_per_configuration: z.number(),
              commands_per_configuration: z.number(),
              events_per_configuration: z.number(),
              selected_evidence: z.number(),
            }),
          }),
          ...errors,
        },
      },
    },
    (req) => store.read((tx) => service.context(req, tx)),
  );
  app.get(
    root + '/policy',
    {
      schema: {
        ...base,
        operationId: 'getSyntheticCentreReviewPolicy',
        summary: 'Fixed bootstrap trust versus editable provenance; explicit private withholding',
        params,
        response: {
          200: Boundary.extend({
            configuration_id: z.uuid(),
            private_fields: z.enum(['included', 'withheld']),
            configured: z.boolean(),
            policy: TrustData.extend(row).nullable(),
            provenance: ProvenanceData.extend(row).nullable(),
            server_time: z.string(),
          }),
          ...errors,
        },
      },
    },
    (req) => store.run((tx) => service.policy(req, tx, req.params.id)),
  );
  app.get(
    root + '/manifest',
    {
      schema: {
        ...base,
        operationId: 'captureSyntheticCentreReviewManifest',
        summary: 'Exact fresh canonical input manifest; never source qualification or operational approval',
        params,
        response: { 200: Manifest, ...errors },
      },
    },
    (req) => store.run((tx) => service.capture(req, tx, req.params.id)),
  );
  app.post(
    root + '/provenance',
    {
      schema: {
        ...base,
        operationId: 'saveSyntheticCentreReviewProvenance',
        summary: 'Fixed editor provenance draft; cannot appoint or alter trust',
        params,
        body: Provenance,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => service.provenance(req, tx, req.params.id, req.body)),
  );
  app.post(
    root + '/cases',
    {
      schema: {
        ...base,
        operationId: 'prepareSyntheticCentreReviewCase',
        summary: 'Explicit exact manifest and predecessor; draft does not supersede',
        params,
        body: Prepare,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => service.prepare(req, tx, req.params.id, req.body)),
  );
  app.get(
    root + '/cases',
    {
      schema: {
        ...base,
        operationId: 'listSyntheticCentreReviewCases',
        summary: 'Scoped private case summaries; no implied current decision',
        params,
        querystring: page,
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.uuid(),
                version: z.number(),
                state: z.string(),
                predecessor_id: z.uuid().nullable(),
                created_at: z.string(),
              }),
            ),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    (req) => store.run((tx) => service.cases(req, tx, req.params.id, req.query)),
  );
  app.get(
    root + '/cases/:case_id',
    {
      schema: {
        ...base,
        operationId: 'getSyntheticCentreReviewCase',
        summary: 'Immutable original decision versus current comparison; durably latches observed invalidation once',
        params: caseParams,
        response: { 200: Current, ...errors },
      },
    },
    (req) => store.run((tx) => service.current(req, tx, req.params.id, req.params.case_id)),
  );
  app.post(
    root + '/cases/:case_id/recapture',
    {
      schema: {
        ...base,
        operationId: 'recaptureSyntheticCentreReviewCase',
        summary: 'Original preparer explicit draft recapture; no silent rebase',
        params: caseParams,
        body: Recapture,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => service.recapture(req, tx, req.params.id, req.params.case_id, req.body)),
  );
  app.post(
    root + '/cases/:case_id/submit',
    {
      schema: {
        ...base,
        operationId: 'submitSyntheticCentreReviewCase',
        summary: 'Exact submitted synthetic snapshot; no official approval',
        params: caseParams,
        body: Bound,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => service.submit(req, tx, req.params.id, req.params.case_id, req.body)),
  );
  app.post(
    root + '/cases/:case_id/decide',
    {
      schema: {
        ...base,
        operationId: 'decideSyntheticCentreReviewCase',
        summary: 'Qualified distinct actual reviewer; atomic single lineage head and immutable decision',
        params: caseParams,
        body: Decide,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => service.decide(req, tx, req.params.id, req.params.case_id, req.body)),
  );
  app.post(
    root + '/cases/:case_id/revoke',
    {
      schema: {
        ...base,
        operationId: 'revokeSyntheticCentreReviewCase',
        summary: 'Explicit terminal administrative revocation without original-byte availability requirement',
        params: caseParams,
        body: Revoke,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => service.revoke(req, tx, req.params.id, req.params.case_id, req.body)),
  );
  app.get(
    root + '/commands/:uuid',
    {
      schema: {
        ...base,
        operationId: 'getOwnSyntheticCentreReviewReceipt',
        summary: 'Same actual actor immutable receipt; unknown404 is not nonexecution',
        params: commandParams,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => service.receipt(req, tx, req.params.id, req.params.uuid)),
  );
  app.post(
    root + '/commands/:uuid/fence',
    {
      schema: {
        ...base,
        operationId: 'fenceOwnSyntheticCentreReviewCommand',
        summary: 'Serialized sameUUID reconciliation: committed original receipt or definitive terminal nonexecution',
        params: commandParams,
        body: Fence.omit({ client_uuid: true }),
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => service.fence(req, tx, req.params.id, req.params.uuid, req.body)),
  );
  app.get(
    root + '/history',
    {
      schema: {
        ...base,
        operationId: 'getSyntheticCentreReviewHistory',
        summary: 'Immutable private event snapshots under current historical centre scope',
        params,
        querystring: page,
        response: { 200: z.object({ items: z.array(EventData.extend(row)), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    (req) => store.run((tx) => service.history(req, tx, req.params.id, req.query)),
  );
};
