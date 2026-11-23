import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import { VersionConflictError } from '../../ports/repository.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { bodyHash, staffContext } from '../relief-intake/service.ts';
import { load, stockOptions } from './authority.ts';
import { collision, write, recover, history } from './service.ts';
import * as S from './schemas.ts';
declare module 'fastify' {
  interface FastifyRequest {
    physicalRejection?: Record<string, unknown>;
  }
}
export const physicalRoutes: FastifyPluginAsyncZod = async (app) => {
  const store = app.deps.store,
    base = { tags: ['sakuna'], security: [{ bearerAuth: [] }] },
    errors = errorResponses(400, 401, 403, 404, 409, 422, 429, 503),
    params = z.object({ intake_id: z.uuid() }),
    root = '/staff/relief-operations/:intake_id';
  const endpoints = [
    ['reserve', 'reservations', S.Reserve],
    ['cancel', 'pre-release-cancellations', S.Cancel],
    ['expire', 'reservation-expiries', S.Expire],
    ['release', 'releases', S.ReleaseBody],
    ['deliver', 'deliveries', S.Deliver],
    ['receive', 'receipts', S.Receive],
    ['resolve_variance', 'variance-resolutions', S.Resolve],
  ] as const;
  async function proof(req: FastifyRequest, kind: S.KindType) {
    const key = z
        .object({ contract: z.literal(S.PHYSICAL), client_uuid: z.uuid(), attempt_id: z.uuid(), expected_claim_id: z.uuid() })
        .safeParse(req.body),
      target = params.safeParse(req.params);
    if (!key.success || !target.success || !req.intakeBodyHash) return undefined;
    return store.run(async (tx) => {
      const who = await staffContext(req, tx);
      if (req.staffCtx?.viewingAs || req.headers['x-view-as']) return undefined;
      if (await collision(tx, who.actor.user_id, key.data.client_uuid)) return undefined;
      return {
        namespace: S.PHYSICAL,
        kind,
        client_uuid: key.data.client_uuid,
        attempt_id: key.data.attempt_id,
        actor_user_id: who.actor.user_id,
        acting_person_id: who.actor.person_id,
        target: { intake_id: target.data.intake_id, claim_id: key.data.expected_claim_id },
        request_hash: req.intakeBodyHash,
        invocation: 'rejected_no_commit',
        original_uuid: 'not_resolved_by_this_proof',
        first_dispatch_only: true,
      };
    });
  }
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'private, no-store');
    return payload;
  });
  app.addHook('preValidation', async (req) => {
    if (req.method !== 'POST' || req.body === undefined) return;
    req.intakeBodyHash = bodyHash(req.body);
    const endpoint = endpoints.find((e) => (req.routeOptions.url ?? '').endsWith('/' + e[1]));
    if (!endpoint) return;
    try {
      req.physicalRejection = await proof(req, endpoint[0]);
    } catch (e) {
      if (!(e instanceof AppError && [401, 403].includes(e.statusCode))) throw e;
    }
  });
  app.get(
    root + '/physical',
    {
      schema: {
        ...base,
        operationId: 'getReliefPhysicalContext',
        summary: 'Current authorized physical state separate from immutable approval and originals',
        params,
        querystring: S.Query,
        response: { 200: S.Context, ...errors },
      },
    },
    (req) => store.run(async (tx) => (await load(req, tx, req.params.intake_id)).context),
  );
  app.get(
    root + '/stock-options',
    {
      schema: {
        ...base,
        operationId: 'listReliefPhysicalStockOptions',
        summary: 'Complete scoped normal stock selections with stable generation and explicit availability',
        params,
        querystring: S.StockQuery,
        response: { 200: S.StockOptions, ...errors },
      },
    },
    (req) => store.run((tx) => stockOptions(req, tx, req.params.intake_id, req.query)),
  );
  for (const [kind, path, body] of endpoints)
    app.post(
      root + '/' + path,
      {
        schema: {
          ...base,
          operationId: 'recordReliefPhysical_' + kind,
          summary: 'Atomic normal relief physical ' + kind + ' with exact original receipt and no automatic retry',
          params,
          body,
          response: { 200: S.Outcome, ...errors },
        },
      },
      async (req) => {
        req.physicalRejection = undefined;
        try {
          return await store.run((tx) => write(req, tx, req.params.intake_id, kind, req.body));
        } catch (caught) {
          const e =
            caught instanceof VersionConflictError ? new AppError(409, 'VERSION_CONFLICT', 'Refresh exact current versions') : caught;
          if (e instanceof AppError && [400, 403, 404, 409, 422].includes(e.statusCode)) {
            try {
              req.physicalRejection = await proof(req, kind);
            } catch (auth) {
              if (!(auth instanceof AppError && [401, 403].includes(auth.statusCode))) throw auth;
            }
          }
          throw e;
        }
      },
    );
  app.get(
    '/staff/relief-physical-commands/:uuid',
    {
      schema: {
        ...base,
        operationId: 'recoverReliefPhysicalOriginal',
        summary: 'Actor-owned immutable physical original and separately authorized full-stage current state',
        params: z.object({ uuid: z.uuid() }),
        querystring: S.Query,
        response: { 200: S.Outcome, ...errors },
      },
    },
    (req) => store.read((tx) => recover(req, tx, req.params.uuid)),
  );
  app.get(
    root + '/physical-history',
    {
      schema: {
        ...base,
        operationId: 'listReliefPhysicalHistory',
        summary: 'Authorized immutable physical event history without inferred stock returns',
        params,
        querystring: S.HistoryQuery,
        response: { 200: S.History, ...errors },
      },
    },
    (req) => store.run((tx) => history(req, tx, req.params.intake_id, req.query)),
  );
};
