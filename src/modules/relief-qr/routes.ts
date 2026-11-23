import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { presentation, generate, recover, resolve } from './service.ts';
import * as S from './schemas.ts';
export const qrRoutes: FastifyPluginAsyncZod = async (app) => {
  const store = app.deps.store,
    base = { tags: ['sakuna'], security: [{ bearerAuth: [] }] },
    errors = errorResponses(400, 401, 403, 404, 409, 422, 429, 503),
    params = z.object({ id: z.uuid() }),
    root = '/citizen/own-relief-intakes/:id/distribution-reference';
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'private, no-store');
    return payload;
  });
  app.get(
    root,
    {
      schema: {
        ...base,
        operationId: 'getOwnReliefDistributionReference',
        summary: 'Current own opaque request presentation; never generates or authorizes distribution',
        params,
        querystring: S.Query,
        response: { 200: S.Own, ...errors },
      },
    },
    (req) => store.run((tx) => presentation(req, tx, req.params.id)),
  );
  app.post(
    root,
    {
      schema: {
        ...base,
        operationId: 'generateOwnReliefDistributionReference',
        summary: 'Explicit idempotent current own account-owner reference generation or exact replacement',
        params,
        body: S.Generate,
        response: { 200: S.Outcome, ...errors },
      },
    },
    (req) => store.run((tx) => generate(req, tx, req.params.id, req.body)),
  );
  app.get(
    '/citizen/relief-distribution-reference-commands/:uuid',
    {
      schema: {
        ...base,
        operationId: 'recoverOwnReliefDistributionReference',
        summary: 'Exact own generation original and separately current presentation; absence is not nonexecution',
        params: z.object({ uuid: z.uuid() }),
        querystring: S.Query,
        response: { 200: S.Outcome, ...errors },
      },
    },
    (req) => store.read((tx) => recover(req, tx, req.params.uuid)),
  );
  app.post(
    '/staff/relief-distribution-references/resolve',
    {
      schema: {
        ...base,
        operationId: 'resolveReliefDistributionReference',
        summary: 'Authorized opaque lookup with current recipient and physical capabilities; no stock or approval change',
        body: S.Resolve,
        response: { 200: S.Resolution, ...errors },
      },
    },
    (req) => store.run((tx) => resolve(req, tx, req.body)),
  );
};
