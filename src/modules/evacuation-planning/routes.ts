import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { markNoChange } from '../audit/no-change.ts';
import { Boundary, Compare, Comparison, FamilyView, Page } from './schemas.ts';
import * as service from './service.ts';
const errors = errorResponses(400, 401, 403, 404, 409, 503),
  base = { tags: ['Nonoperational evacuation planning'], security: [{ bearerAuth: [] }] };
export const planningRoutes: FastifyPluginAsyncZod = async (app) => {
  const store = app.deps.store,
    root = '/staff/evacuation-planning';
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('cache-control', 'private, no-store').header('x-content-type-options', 'nosniff');
    return payload;
  });
  app.get(
    root + '/context',
    {
      schema: {
        ...base,
        operationId: 'getNonoperationalEvacuationPlanningContext',
        summary: 'Explicit actual-user planning actions; physical operations unavailable',
        response: {
          200: Boundary.extend({
            user_id: z.uuid(),
            person_id: z.string(),
            actions: z.array(z.string()),
            sources: z.enum(['synthetic_only', 'unconfigured']),
            max_selected: z.literal(31),
            server_time: z.string(),
          }),
          ...errors,
        },
      },
    },
    (req) => store.run((tx) => service.context(req, tx)),
  );
  app.get(
    root + '/sources',
    {
      schema: {
        ...base,
        operationId: 'listNonoperationalEvacuationPlanningSources',
        summary: 'New synthetic source summaries scoped before paging; explicit private withholding',
        querystring: Page,
        response: {
          200: Boundary.extend({
            private_fields: z.enum(['included', 'withheld']),
            items: z
              .array(
                z.object({
                  id: z.uuid(),
                  version: z.number().int(),
                  label: z.string(),
                  family_id: z.uuid(),
                  office_id: z.uuid(),
                  fixture_key: z.literal('S05-S06-P-NEW-SYNTHETIC-ONLY'),
                }),
              )
              .nullable(),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    (req) => store.run((tx) => service.sources(req, tx, req.query)),
  );
  app.get(
    root + '/sources/:id',
    {
      schema: {
        ...base,
        operationId: 'getNonoperationalEvacuationPlanningSource',
        summary: 'Pure current canonical selected-needs inputs and separately labelled synthetic baseline',
        params: z.object({ id: z.uuid() }),
        response: { 200: FamilyView, ...errors },
      },
    },
    (req) => store.run((tx) => service.family(req, tx, req.params.id)),
  );
  app.post(
    root + '/compare',
    {
      schema: {
        ...base,
        operationId: 'compareNonoperationalEvacuationPlan',
        summary: 'PURE comparison only: no physical apply, counters, confirmation, receipt, fence or OP invalidation',
        body: Compare,
        response: { 200: Comparison, ...errors },
      },
    },
    (req) =>
      store.run((tx) => {
        markNoChange(req);
        return service.compare(req, tx, req.body);
      }),
  );
};
