import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { Boundary, Command, Outcome, FamilyView } from './schemas.ts';
import * as service from './service.ts';
const errors = errorResponses(400, 401, 403, 404, 409, 422, 503),
  query = z.object({ cohort_id: z.uuid() }),
  params = z.object({ id: z.uuid() }),
  base = { tags: ['Synthetic checkout rehearsal'], security: [{ bearerAuth: [] }] };
export const syntheticCheckoutRoutes: FastifyPluginAsyncZod = async (app) => {
  const root = '/staff/synthetic-checkouts',
    store = app.deps.store;
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('cache-control', 'private, no-store').header('x-content-type-options', 'nosniff');
    return payload;
  });
  app.get(
    root + '/context',
    {
      schema: {
        ...base,
        operationId: 'getSyntheticCheckoutContext',
        summary: 'Actual ordinary actor and independent checkout cohort; no real authority',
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
        operationId: 'listSyntheticCheckoutFamilies',
        summary: 'Known canonical scoped families only; no registration or guessed presence',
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
        operationId: 'getSyntheticCheckoutFamily',
        summary: 'Recorded presence, reconciled counts and independent exit policy separate from admission warnings',
        params,
        querystring: query,
        response: { 200: FamilyView, ...errors },
      },
    },
    (req) => store.run((tx) => service.familyView(req, tx, req.params.id, req.query.cohort_id)),
  );
  app.get(
    root + '/commands/:id',
    {
      schema: {
        ...base,
        operationId: 'recoverOwnSyntheticCheckoutCommand',
        summary: 'Every introduced own immutable original versus current applicability; unknown404 never nonexecution',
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
        operationId: 'executeSyntheticCheckoutCommand',
        summary: 'Strict own draft/edit/observe/one-room checkout or separateUUID terminal fence; synthetic only',
        body: Command,
        response: { 200: Outcome, ...errors },
      },
    },
    (req) => store.run((tx) => service.command(req, tx, req.body)),
  );
};
