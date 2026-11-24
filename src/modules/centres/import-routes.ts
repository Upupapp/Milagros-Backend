import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { PreviewInput, Preview, Commit, Result, Query, BatchRow, BatchItem } from './import-schemas.ts';
import { preview, commit, commitMany, results, MAX_BATCH } from './imports.ts';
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
  app.post(
    '/staff/centre-imports/:id/rows',
    {
      bodyLimit: 4 * 1024 * 1024,
      schema: {
        ...base,
        operationId: 'commitCentreCsvRows',
        summary: 'Commit several previewed rows in one request (50 at most); each row is its own unit with its own result',
        description:
          'Imports QA (24 Nov 2026): the same as the one-row route for each row in order (ticket, UUID, decision, the same checks, audit), so a 200-row file is a ' +
          'few writes against the per-user limit instead of 200. A row already recorded answers with its result again (send a batch again after a lost reply). ' +
          'A row refused with 400/404/409/422 gets `error` and the others go on; 401/403 (access changed) or 429 stop the request, and rows before it stay saved. ' +
          '400 VALIDATION_FAILED when a key is sent twice.',
        params: z.object({ id: z.uuid() }),
        body: z.object({ rows: z.array(BatchRow).min(1).max(MAX_BATCH) }).strict(),
        response: { 200: z.object({ job_id: z.uuid(), items: z.array(BatchItem) }), ...errors },
      },
    },
    (req) => commitMany(req, req.params.id, req.body.rows),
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
