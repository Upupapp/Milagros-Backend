import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { PreviewInput, Preview, Commit, Result, Query } from './import-schemas.ts';
import { preview, commit, results } from './imports.ts';
const base = { tags: ['centres'], security: [{ bearerAuth: [] }] },
  errors = errorResponses(400, 401, 403, 404, 409, 413, 422, 429, 503);
export const centreImportRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'private, no-store');
    return payload;
  });
  app.post(
    '/staff/centre-import-preview',
    {
      bodyLimit: 2 * 1024 * 1024 + 4096,
      schema: {
        ...base,
        operationId: 'previewCentreCsvImport',
        summary: 'Strict stateless preview; no centre/job/row/audit writes, signed actor/source-bound row tickets',
        body: PreviewInput,
        response: { 200: Preview, ...errors },
      },
    },
    (req) => app.deps.store.run((tx) => preview(req, tx, req.body)),
  );
  app.post(
    '/staff/centre-imports/:id/rows/:key',
    {
      schema: {
        ...base,
        operationId: 'commitCentreCsvRow',
        summary: 'Explicit one-row atomic commit; durable Saved/Failed/Skipped result and immutable UUID recovery',
        params: z.object({ id: z.uuid(), key: z.string().regex(/^[1-9]\d{0,2}$/) }),
        body: Commit,
        response: { 200: Result, ...errors },
      },
    },
    (req) => commit(req, req.params.id, req.params.key, req.body),
  );
  app.get(
    '/staff/centre-imports/:id',
    {
      schema: {
        ...base,
        operationId: 'getCentreCsvImportResults',
        summary: 'Current actor/private/history scope before paged durable result recovery; seven-day logical recovery retention',
        params: z.object({ id: z.uuid() }),
        querystring: Query,
        response: {
          200: z.object({
            job_id: z.uuid(),
            source_digest: z.string(),
            result_expires_at: z.string(),
            items: z.array(Result),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    (req) => app.deps.store.run((tx) => results(req, tx, req.params.id, req.query)),
  );
};
