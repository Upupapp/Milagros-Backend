import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyRequest } from 'fastify';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { z } from 'zod';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { VersionConflictError, NotFoundError, UniqueViolationError } from '../../ports/repository.ts';
import { context, current, options, inbox, firstAttempt, reserveOrCancel, save, confirm, execute, recover } from './service.ts';
import {
  CONTRACT,
  Context,
  Current,
  Options,
  Inbox,
  InboxQuery,
  Outcome,
  ReserveBody,
  DraftBody,
  ConfirmBody,
  PhysicalBody,
  CancelBody,
  type OriginalType,
} from './schemas.ts';
export const normalTransferRoutes: FastifyPluginAsyncZod = async (app) => {
  const store = app.deps.store,
    base = { tags: ['Normal transfer'] },
    errors = errorResponses(400, 401, 403, 404, 409, 422, 426, 503),
    q = z.object({ contract: z.literal(CONTRACT) }).strict(),
    params = z.object({ id: z.uuid() });
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'no-store');
    return payload;
  });
  const pre = (kind: OriginalType['kind']) => async (req: FastifyRequest) => {
    req.normalTransferRejection = await store.run((tx) => firstAttempt(req, tx, kind));
  };
  async function write<T>(req: FastifyRequest, kind: OriginalType['kind'], fn: (tx: RepositoryFactory) => Promise<T>) {
    req.normalTransferRejection = undefined;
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
        req.normalTransferRejection = proof;
      throw e;
    }
  }
  app.get(
    '/staff/normal-transfer/context',
    {
      schema: {
        ...base,
        operationId: 'getNormalTransferContext',
        summary: 'Actual actor and explicit assigned receiving-center labels',
        querystring: q,
        response: { 200: Context, ...errors },
      },
    },
    (req) => store.read((tx) => context(req, tx)),
  );
  app.get(
    '/staff/normal-transfer/families/:id',
    {
      schema: {
        ...base,
        operationId: 'getNormalTransferCurrent',
        summary: 'Scoped canonical transfer state, own drafts and reconciled counters',
        params,
        querystring: q,
        response: { 200: Current, ...errors },
      },
    },
    (req) => store.read((tx) => current(req, tx, req.params.id)),
  );
  const ids = z
    .string()
    .min(1)
    .max(1200)
    .refine((s) => {
      const ids = s.split(',');
      return ids.length <= 31 && new Set(ids).size === ids.length && ids.every((id) => z.uuid().safeParse(id).success);
    });
  const optionsQuery = z.discriminatedUnion('phase', [
    q
      .extend({
        phase: z.literal('reserve'),
        member_ids: ids,
        limit: z.coerce.number().int().min(1).max(20).default(10),
        cursor: z.string().max(2000).optional(),
      })
      .strict(),
    q.extend({ phase: z.literal('depart'), transfer_id: z.uuid() }).strict(),
    q.extend({ phase: z.literal('receive'), transfer_id: z.uuid() }).strict(),
    q.extend({ phase: z.literal('cancel'), transfer_id: z.uuid() }).strict(),
  ]);
  app.get(
    '/staff/normal-transfer/families/:id/options',
    {
      schema: {
        ...base,
        operationId: 'getNormalTransferOptions',
        summary: 'Exact source and destination reservation or physical-stage selection',
        params,
        querystring: optionsQuery,
        response: { 200: Options, ...errors },
      },
    },
    (req) => store.read((tx) => options(req, tx, req.params.id, req.query)),
  );
  app.get(
    '/staff/normal-transfer/receiving-inbox',
    {
      schema: {
        ...base,
        operationId: 'getNormalTransferReceivingInbox',
        summary: 'Explicit assigned center and scoped canonical family labels; no inferred empty queue',
        querystring: InboxQuery,
        response: { 200: Inbox, ...errors },
      },
    },
    (req) => store.read((tx) => inbox(req, tx, req.query)),
  );
  app.post(
    '/staff/normal-transfer/reservations',
    {
      preValidation: pre('reserve'),
      schema: {
        ...base,
        operationId: 'reserveNormalTransfer',
        summary: 'Atomic destination reservation, no physical arrival',
        body: ReserveBody,
        response: { 200: Outcome, ...errors },
      },
    },
    (req) => write(req, 'reserve', (tx) => reserveOrCancel(req, tx, req.body)),
  );
  app.post(
    '/staff/normal-transfer/drafts',
    {
      preValidation: pre('draft'),
      schema: {
        ...base,
        operationId: 'saveNormalTransferDraft',
        summary: 'Own departure or receipt draft; edits invalidate confirmation',
        body: DraftBody,
        response: { 200: Outcome, ...errors },
      },
    },
    (req) => write(req, 'draft', (tx) => save(req, tx, req.body)),
  );
  app.post(
    '/staff/normal-transfer/confirmations',
    {
      preValidation: pre('confirm'),
      schema: {
        ...base,
        operationId: 'confirmNormalTransfer',
        summary: 'Actual own selected physical stage confirmation, expires in 120 seconds',
        body: ConfirmBody,
        response: { 200: Outcome, ...errors },
      },
    },
    (req) => write(req, 'confirm', (tx) => confirm(req, tx, req.body)),
  );
  app.post(
    '/staff/normal-transfer/departures',
    {
      preValidation: pre('depart'),
      schema: {
        ...base,
        operationId: 'departNormalTransfer',
        summary: 'Release source occupancy and retain destination reservation atomically',
        body: PhysicalBody,
        response: { 200: Outcome, ...errors },
      },
    },
    (req) => write(req, 'depart', (tx) => execute(req, tx, req.body, 'depart')),
  );
  app.post(
    '/staff/normal-transfer/receipts',
    {
      preValidation: pre('receive'),
      schema: {
        ...base,
        operationId: 'receiveNormalTransfer',
        summary: 'Actual assigned receiver converts reservation to occupancy atomically',
        body: PhysicalBody,
        response: { 200: Outcome, ...errors },
      },
    },
    (req) => write(req, 'receive', (tx) => execute(req, tx, req.body, 'receive')),
  );
  app.post(
    '/staff/normal-transfer/cancellations',
    {
      preValidation: pre('cancel'),
      schema: {
        ...base,
        operationId: 'cancelNormalTransfer',
        summary: 'Reserved only; release reservation without physical return',
        body: CancelBody,
        response: { 200: Outcome, ...errors },
      },
    },
    (req) => write(req, 'cancel', (tx) => reserveOrCancel(req, tx, req.body, true)),
  );
  app.get(
    '/staff/normal-transfer/commands/:uuid',
    {
      schema: {
        ...base,
        operationId: 'getOwnNormalTransferCommand',
        summary: 'Immutable own original and independently scoped current; missing remains unresolved',
        params: z.object({ uuid: z.uuid() }),
        querystring: q,
        response: { 200: Outcome, ...errors },
      },
    },
    (req) => store.read((tx) => recover(req, tx, req.params.uuid)),
  );
};
