import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyRequest } from 'fastify';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { z } from 'zod';
import { errorResponses, AppError } from '../../lib/errors.ts';
import { VersionConflictError, NotFoundError, UniqueViolationError } from '../../ports/repository.ts';
import { actual } from '../normal-arrival/service.ts';
import { can } from '../access/engine.ts';
import { firstAttempt, current, options, save, confirm, execute, recover } from './service.ts';
import { CONTRACT, Current, Options, Outcome, SaveBody, ConfirmBody, ExecuteBody, OwnStay, type OriginalType } from './schemas.ts';
import { ownStatus } from '../normal-arrival/citizen.ts';
import { OwnStay3 } from '../normal-transfer/schemas.ts';
import { ownStay } from '../normal-transfer/citizen.ts';
export const normalCheckoutRoutes: FastifyPluginAsyncZod = async (app) => {
  const store = app.deps.store,
    base = { tags: ['Normal checkout'] },
    errors = errorResponses(400, 401, 403, 404, 409, 422, 426, 503),
    q = z.object({ contract: z.literal(CONTRACT) }).strict(),
    params = z.object({ id: z.uuid() });
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'no-store');
    return payload;
  });
  async function write<T>(req: FastifyRequest, kind: OriginalType['kind'], fn: (tx: RepositoryFactory) => Promise<T>) {
    req.normalCheckoutRejection = undefined;
    let proof;
    try {
      return await store.run(async (tx) => {
        proof = await firstAttempt(req, tx, kind);
        return fn(tx);
      });
    } catch (e) {
      if (
        (e instanceof AppError && [400, 403, 404, 409, 422].includes(e.statusCode)) ||
        e instanceof VersionConflictError ||
        e instanceof NotFoundError ||
        e instanceof UniqueViolationError
      )
        req.normalCheckoutRejection = proof;
      throw e;
    }
  }
  // A single store.run must own proof, validation and write; no nested transactions.
  const pre = (kind: OriginalType['kind']) => async (req: FastifyRequest) => {
    req.normalCheckoutRejection = await store.run((tx) => firstAttempt(req, tx, kind));
  };
  app.get(
    '/staff/normal-checkout/context',
    {
      schema: {
        ...base,
        operationId: 'getNormalCheckoutContext',
        summary: 'Checkout-only actual actor context, not source approval',
        querystring: q,
        response: {
          200: z.object({
            contract: z.literal(CONTRACT),
            actor: z.object({ user_id: z.uuid(), person_id: z.string() }),
            office_ids: z.array(z.uuid()).nullable(),
            operations: z.object({ draft: z.boolean(), confirm: z.boolean(), checkout: z.boolean(), transfer: z.literal(false) }),
            source_checked: z.literal(false),
            own_read_contract: z.literal('S06-OWN-STAY-2'),
            server_time: z.string(),
          }),
          ...errors,
        },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const c = await actual(req, tx),
          manage = can(c.person, 'sakuna', 'Evacuee monitoring', 'Manage evacuation');
        return {
          contract: CONTRACT,
          actor: { user_id: c.user.id, person_id: c.person.id },
          office_ids: c.offices,
          operations: { draft: manage, confirm: manage, checkout: manage, transfer: false as const },
          source_checked: false as const,
          own_read_contract: 'S06-OWN-STAY-2' as const,
          server_time: app.deps.clock.now().toISOString(),
        };
      }),
  );
  app.get(
    '/staff/normal-checkout/families/:id',
    {
      schema: {
        ...base,
        operationId: 'getNormalCheckoutCurrent',
        summary: 'Canonical current stays and complete reconciled exit counters',
        params,
        querystring: q.extend({
          room_names: z.enum(['true']).optional().meta({
            description:
              'Adds `room_names` to each current entry of `counter_reads`: the name of every room counted, not only the rooms this family is in',
          }),
        }),
        response: { 200: Current, ...errors },
      },
    },
    (req) => store.read((tx) => current(req, tx, req.params.id, req.query.room_names === 'true')),
  );
  app.get(
    '/staff/normal-checkout/families/:id/source-options',
    {
      schema: {
        ...base,
        operationId: 'getNormalCheckoutSourceOptions',
        summary: 'Review one exact recorded source room, never a replacement or admission',
        params,
        querystring: q.extend({
          member_ids: z
            .string()
            .min(1)
            .max(1200)
            .refine((s) => {
              const ids = s.split(',');
              return ids.length <= 31 && new Set(ids).size === ids.length && ids.every((i) => z.uuid().safeParse(i).success);
            }),
        }),
        response: { 200: Options, ...errors },
      },
    },
    (req) => store.read((tx) => options(req, tx, req.params.id, req.query.member_ids.split(','))),
  );
  app.post(
    '/staff/normal-checkout/drafts',
    {
      preValidation: pre('draft'),
      schema: {
        ...base,
        operationId: 'saveNormalCheckoutDraft',
        summary: 'Save deliberately selected source and private note choices',
        body: SaveBody,
        response: { 200: Outcome, ...errors },
      },
    },
    async (req) => {
      return write(req, 'draft', (tx) => save(req, tx, req.body));
    },
  );
  app.post(
    '/staff/normal-checkout/confirmations',
    {
      preValidation: pre('confirm'),
      schema: {
        ...base,
        operationId: 'confirmNormalCheckout',
        summary: 'Manual actual departure attestation bound for 120 seconds',
        body: ConfirmBody,
        response: { 200: Outcome, ...errors },
      },
    },
    async (req) => write(req, 'confirm', (tx) => confirm(req, tx, req.body)),
  );
  app.post(
    '/staff/normal-checkout/checkouts',
    {
      preValidation: pre('checkout'),
      schema: {
        ...base,
        operationId: 'executeNormalCheckout',
        summary: 'Atomic selected-member exit and all affected counters, no transfer',
        body: ExecuteBody,
        response: { 200: Outcome, ...errors },
      },
    },
    async (req) => write(req, 'checkout', (tx) => execute(req, tx, req.body)),
  );
  app.get(
    '/staff/normal-checkout/commands/:uuid',
    {
      schema: {
        ...base,
        operationId: 'getOwnNormalCheckoutCommand',
        summary: 'Own exact UUID immutable original and independently current view; missing remains unresolved',
        params: z.object({ uuid: z.uuid() }),
        querystring: q,
        response: { 200: Outcome, ...errors },
      },
    },
    (req) => store.read((tx) => recover(req, tx, req.params.uuid)),
  );
  app.get(
    '/citizen/own-evacuation/stay-status',
    {
      schema: {
        ...base,
        operationId: 'getOwnNormalStayStatus',
        summary: 'Complete safe own roster and arrival/checkout history without private departure details',
        querystring: z.object({ contract: z.enum(['S06-OWN-STAY-2', 'S06-OWN-STAY-3']) }).strict(),
        response: { 200: z.union([OwnStay, OwnStay3]), ...errors },
      },
    },
    (req) =>
      store.run<z.infer<typeof OwnStay> | z.infer<typeof OwnStay3>>((tx) =>
        req.query.contract === 'S06-OWN-STAY-3' ? ownStay(req, tx) : ownStatus(req, tx, true),
      ),
  );
};
