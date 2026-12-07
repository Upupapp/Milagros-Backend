import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { RegistryBody, SaveBody, ConfirmBody, ArriveBody, OptionsQuery, Options, Outcome, Current, OwnStatus } from './schemas.ts';
import { MemberIds } from '../evacuees/schemas.ts';
import { firstAttempt, registry, save, confirm, execute, recover, current, options, actual } from './service.ts';
import { can } from '../access/engine.ts';
import { ownStatus } from './citizen.ts';
import { VersionConflictError, NotFoundError, UniqueViolationError } from '../../ports/repository.ts';
const base = { tags: ['normal-arrival'], security: [{ bearerAuth: [] }] },
  errors = errorResponses(400, 401, 403, 404, 409, 422, 426, 429, 503),
  params = z.object({ id: z.uuid() });
export const normalArrivalRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'private, no-store');
    return payload;
  });
  app.get(
    '/staff/normal-arrival/context',
    {
      schema: {
        ...base,
        operationId: 'getNormalArrivalContext',
        summary: 'Versioned arrival-only action/office context; source and selection are not yet approved by this read',
        response: {
          200: z.object({
            contract: z.literal('S06-ARRIVAL-1'),
            actor: z.object({ user_id: z.uuid(), person_id: z.string() }),
            office_ids: z.array(z.uuid()).nullable(),
            operations: z.object({
              registry: z.boolean(),
              draft: z.boolean(),
              confirm: z.boolean(),
              arrive: z.boolean(),
              transfer: z.literal(false),
              checkout: z.literal(false),
            }),
            own_read_contract: z.literal('S06-OWN-ARRIVAL-1'),
            legacy_operational_family: z.literal('update_required'),
            source_checked: z.literal(false),
            server_time: z.string(),
          }),
          ...errors,
        },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const ctx = await actual(req, tx),
          manage = can(ctx.person, 'sakuna', 'Evacuee monitoring', 'Manage evacuation');
        return {
          contract: 'S06-ARRIVAL-1' as const,
          actor: { user_id: ctx.user.id, person_id: ctx.person.id },
          office_ids: ctx.offices,
          operations: {
            registry: can(ctx.person, 'sakuna', 'Evacuee monitoring', 'Register evacuees'),
            draft: manage,
            confirm: manage,
            arrive: manage,
            transfer: false as const,
            checkout: false as const,
          },
          own_read_contract: 'S06-OWN-ARRIVAL-1' as const,
          legacy_operational_family: 'update_required' as const,
          source_checked: false as const,
          server_time: req.server.deps.clock.now().toISOString(),
        };
      }),
  );
  app.get(
    '/staff/normal-arrival/aggregates/:id',
    {
      schema: {
        ...base,
        operationId: 'getNormalArrivalAggregate',
        summary: 'Actual scoped normal arrival current projection; generic lifecycle remains unavailable',
        params,
        response: { 200: Current, ...errors },
      },
    },
    (req) => store.read((tx) => current(req, tx, req.params.id)),
  );
  app.get(
    '/staff/normal-arrival/aggregates/:id/options',
    {
      schema: {
        ...base,
        operationId: 'getNormalArrivalOptions',
        summary: 'Bounded real managed center/active room options for exact canonical selected members',
        params,
        querystring: OptionsQuery,
        response: { 200: Options, ...errors },
      },
    },
    (req) =>
      store.read((tx) => {
        const selected = MemberIds.safeParse(req.query.member_ids.split(','));
        if (!selected.success) throw new AppError(400, 'ARRIVAL_SELECTION_INVALID', 'Choose each family member only once.');
        return options(req, tx, req.params.id, { ...req.query, member_ids: selected.data });
      }),
  );
  app.get(
    '/staff/normal-arrival/commands/:id',
    {
      schema: {
        ...base,
        operationId: 'recoverOwnNormalArrivalCommand',
        summary: 'Own namespaced immutable original selection/source/placement and fresh current; missing is unresolved',
        params,
        response: { 200: Outcome, ...errors },
      },
    },
    (req) => store.read((tx) => recover(req, tx, req.params.id)),
  );
  app.post(
    '/staff/normal-arrival/registry',
    {
      preValidation: async (req) => {
        req.normalArrivalRejection = await store.run((tx) => firstAttempt(req, tx, 'registry'));
      },
      schema: {
        ...base,
        operationId: 'registerNormalArrivalFamily',
        summary: 'Identity registry only; actual actor typed recovery and definite first-dispatch rejection boundary',
        body: RegistryBody,
        response: { 200: Outcome, ...errors },
      },
    },
    async (req) => {
      req.normalArrivalRejection = undefined;
      let proof;
      try {
        return await store.run(async (tx) => {
          proof = await firstAttempt(req, tx, 'registry');
          return registry(req, tx, req.body);
        });
      } catch (e) {
        if (
          (e instanceof AppError && [400, 403, 404, 409, 422].includes(e.statusCode)) ||
          e instanceof VersionConflictError ||
          e instanceof NotFoundError ||
          e instanceof UniqueViolationError
        )
          req.normalArrivalRejection = proof;
        throw e;
      }
    },
  );
  app.post(
    '/staff/normal-arrival/drafts',
    {
      preValidation: async (req) => {
        req.normalArrivalRejection = await store.run((tx) => firstAttempt(req, tx, 'draft'));
      },
      schema: {
        ...base,
        operationId: 'saveNormalArrivalDraft',
        summary: 'Exact reviewed canonical selected members/one room/source tuple, new or edited owned durable draft',
        body: SaveBody,
        response: { 200: Outcome, ...errors },
      },
    },
    async (req) => {
      req.normalArrivalRejection = undefined;
      let proof;
      try {
        return await store.run(async (tx) => {
          proof = await firstAttempt(req, tx, 'draft');
          return save(req, tx, req.body);
        });
      } catch (e) {
        if (
          (e instanceof AppError && [400, 403, 404, 409, 422].includes(e.statusCode)) ||
          e instanceof VersionConflictError ||
          e instanceof NotFoundError ||
          e instanceof UniqueViolationError
        )
          req.normalArrivalRejection = proof;
        throw e;
      }
    },
  );
  app.post(
    '/staff/normal-arrival/confirmations',
    {
      preValidation: async (req) => {
        req.normalArrivalRejection = await store.run((tx) => firstAttempt(req, tx, 'confirm'));
      },
      schema: {
        ...base,
        operationId: 'confirmNormalArrival',
        summary: 'Actual manual in-person attestation of exact owned source-bound draft; existing120second confirmation',
        body: ConfirmBody,
        response: { 200: Outcome, ...errors },
      },
    },
    async (req) => {
      req.normalArrivalRejection = undefined;
      let proof;
      try {
        return await store.run(async (tx) => {
          proof = await firstAttempt(req, tx, 'confirm');
          return confirm(req, tx, req.body);
        });
      } catch (e) {
        if (
          (e instanceof AppError && [400, 403, 404, 409, 422].includes(e.statusCode)) ||
          e instanceof VersionConflictError ||
          e instanceof NotFoundError ||
          e instanceof UniqueViolationError
        )
          req.normalArrivalRejection = proof;
        throw e;
      }
    },
  );
  app.post(
    '/staff/normal-arrival/arrivals',
    {
      preValidation: async (req) => {
        req.normalArrivalRejection = await store.run((tx) => firstAttempt(req, tx, 'arrive'));
      },
      schema: {
        ...base,
        operationId: 'executeNormalArrival',
        summary: 'Arrival-only atomic exact confirmation, canonical placements/index and all affected normal counters',
        body: ArriveBody,
        response: { 200: Outcome, ...errors },
      },
    },
    async (req) => {
      req.normalArrivalRejection = undefined;
      let proof;
      try {
        return await store.run(async (tx) => {
          proof = await firstAttempt(req, tx, 'arrive');
          return execute(req, tx, req.body);
        });
      } catch (e) {
        if (
          (e instanceof AppError && [400, 403, 404, 409, 422].includes(e.statusCode)) ||
          e instanceof VersionConflictError ||
          e instanceof NotFoundError ||
          e instanceof UniqueViolationError
        )
          req.normalArrivalRejection = proof;
        throw e;
      }
    },
  );
  app.get(
    '/citizen/own-evacuation/arrival-status',
    {
      schema: {
        ...base,
        operationId: 'getVersionedOwnFamilyArrivalStatus',
        summary: 'Versioned complete own canonical member roster and safe current labels/arrival-only history; no resident check-in',
        querystring: z.object({ contract: z.literal('S06-OWN-ARRIVAL-1') }).strict(),
        response: { 200: OwnStatus, ...errors },
      },
    },
    (req) => store.read((tx) => ownStatus(req, tx)),
  );
};
