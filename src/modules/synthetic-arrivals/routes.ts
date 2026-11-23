import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { Aggregate } from '../evacuees/schemas.ts';
import { Boundary, Command, Counter, Outcome, Source } from './schemas.ts';
import * as service from './service.ts';
const errors = errorResponses(400, 401, 403, 404, 409, 422, 503),
  query = z.object({ cohort_id: z.uuid() }),
  params = z.object({ id: z.uuid() }),
  base = { tags: ['Synthetic arrival rehearsal'], security: [{ bearerAuth: [] }] };
const support = z.enum(['unknown', 'none', 'required']);
export const syntheticArrivalRoutes: FastifyPluginAsyncZod = async (app) => {
  const store = app.deps.store,
    root = '/staff/synthetic-arrivals';
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('cache-control', 'private, no-store').header('x-content-type-options', 'nosniff');
    return payload;
  });
  app.get(
    root + '/context',
    {
      schema: {
        ...base,
        operationId: 'getSyntheticArrivalContext',
        summary: 'Actual ordinary actor and durable API/store cohort; no real execution authority',
        response: {
          200: Boundary.extend({
            cohort_id: z.uuid(),
            actor_user_id: z.uuid(),
            acting_person_id: z.string(),
            actions: z.array(z.string()),
            server_time: z.string(),
          }),
          ...errors,
        },
      },
    },
    (req) => store.run((tx) => service.context(req, tx)),
  );
  app.get(
    root + '/families',
    {
      schema: {
        ...base,
        operationId: 'listSyntheticArrivalRegisteredFamilies',
        summary: 'Known registered canonical families only; no registry creation or guessed occupancy',
        querystring: query,
        response: {
          200: Boundary.extend({
            cohort_id: z.uuid(),
            items: z.array(z.object({ aggregate_id: z.uuid(), family_id: z.uuid(), label: z.string(), version: z.number().int() })),
          }),
          ...errors,
        },
      },
    },
    (req) => store.run((tx) => service.families(req, tx, req.query.cohort_id)),
  );
  app.get(
    root + '/families/:id',
    {
      schema: {
        ...base,
        operationId: 'getSyntheticArrivalFamilySources',
        summary: 'Current private canonical selected needs, qualified sources and reconciled room/shared counters',
        params,
        querystring: query,
        response: {
          200: Boundary.extend({
            cohort_id: z.uuid(),
            aggregate: Aggregate,
            events: z.array(
              z.object({
                id: z.uuid(),
                kind: z.string(),
                at: z.string(),
                present_delta: z.number().int(),
                result_version: z.number().int().nullable(),
              }),
            ),
            identity_fingerprint: z.string(),
            needs_revision: z.number().int(),
            members: z.array(z.object({ member_id: z.uuid(), label: z.string(), mobility: support, medical: support, assisted: support })),
            sources: z.array(z.object({ source: Source, source_sha256: z.string(), counter: Counter, qualified: z.boolean() })),
            server_time: z.string(),
          }),
          ...errors,
        },
      },
    },
    (req) => store.run((tx) => service.familyView(req, tx, req.params.id, req.query.cohort_id)),
  );
  app.get(
    root + '/commands/:id',
    {
      schema: {
        ...base,
        operationId: 'recoverOwnSyntheticArrivalCommand',
        summary: 'UUID-only typed original outcome separate from current applicability; 404 remains unknown',
        params,
        querystring: query,
        response: { 200: Outcome, ...errors },
      },
    },
    (req) => store.run((tx) => service.receipt(req, tx, req.params.id, req.query.cohort_id)),
  );
  app.post(
    root + '/commands',
    {
      schema: {
        ...base,
        operationId: 'executeSyntheticArrivalCommand',
        summary: 'Atomic own draft/create/edit/confirm/arrival or separateUUID terminal fence; synthetic local only',
        body: Command,
        response: { 200: Outcome, ...errors },
      },
    },
    (req) => store.run((tx) => service.command(req, tx, req.body)),
  );
};
