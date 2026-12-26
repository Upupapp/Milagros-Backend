import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { qrFamily } from '../evacuees/identity.ts';
import * as S from './schemas.ts';
import * as L from './service.ts';

const base = { tags: ['sakuna'], security: [{ bearerAuth: [] }] },
  errors = errorResponses(400, 401, 403, 404, 409, 422, 429, 503),
  params = z.object({ id: z.uuid() });

/** Relief by list (S9, decided 26 Dec 2026): see service.ts. Every change answers the whole list as it is now. */
export const reliefListRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'private, no-store');
    return payload;
  });
  app.get(
    '/staff/relief-cycles/:id/lists',
    {
      schema: {
        ...base,
        operationId: 'listReliefLists',
        summary: 'The family lists of a relief operation, what the person may do, and the programs a new list can be made for',
        params,
        response: { 200: S.Lists, ...errors },
      },
    },
    (req) => store.read((tx) => L.lists(req, tx, req.params.id)),
  );
  app.post(
    '/staff/relief-cycles/:id/lists',
    {
      schema: {
        ...base,
        operationId: 'makeReliefList',
        summary: 'Make a draft list from who is inside the centers now and the approved damage reports of the disaster',
        params,
        body: S.Make,
        response: { 201: S.ListPage, ...errors },
      },
    },
    async (req, reply) => reply.code(201).send(await store.run((tx) => L.make(req, tx, req.params.id, req.body))),
  );
  app.get(
    '/staff/relief-lists/:id',
    {
      schema: {
        ...base,
        operationId: 'getReliefList',
        summary: 'A list with its families, who got their pack, and the batches the person may hand out from',
        params,
        response: { 200: S.ListPage, ...errors },
      },
    },
    (req) => store.read((tx) => L.one(req, tx, req.params.id)),
  );
  app.post(
    '/staff/relief-lists/:id/approve',
    {
      schema: {
        ...base,
        operationId: 'approveReliefList',
        summary: 'Approve the list once; `families` is the number the page showed (else 409 RELIEF_LIST_CHANGED)',
        params,
        body: S.Approve,
        response: { 200: S.ListPage, ...errors },
      },
    },
    (req) => store.run((tx) => L.approve(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/relief-lists/:id/discard',
    {
      schema: {
        ...base,
        operationId: 'discardReliefList',
        summary: 'Take away a list nothing was handed out from',
        params,
        body: S.Version,
        response: { 200: S.Lists, ...errors },
      },
    },
    (req) => store.run((tx) => L.discard(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/relief-lists/:id/families',
    {
      schema: {
        ...base,
        operationId: 'addReliefListFamily',
        summary: 'Add one family by hand, with the reason; on an approved list this needs Approve relief',
        params,
        body: S.AddFamily,
        response: { 200: S.ListPage, ...errors },
      },
    },
    (req) => store.run((tx) => L.addFamily(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/relief-lists/:id/find-by-id-card',
    {
      schema: {
        ...base,
        operationId: 'findReliefListFamilyByResidentId',
        summary: 'The family of a scanned Resident ID: its row on this list, or null when it is not on it',
        params,
        body: z.object({ token: z.string().min(1).max(4000) }).strict(),
        response: { 200: z.object({ row_id: z.uuid().nullable(), family_id: z.uuid(), family_name: z.string() }), ...errors },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const f = await qrFamily(tx, app.deps.idSigner, req.body.token, app.deps.clock.now(), app.config.ID_QR_APPROVED);
        return {
          row_id: await L.findByFamily(req, tx, req.params.id, f),
          family_id: f.family_id,
          family_name: f.display.family_name,
        };
      }),
  );
  app.get(
    '/staff/relief-lists/:id/families-to-add',
    {
      schema: {
        ...base,
        operationId: 'searchFamiliesForReliefList',
        summary: 'Families by name (family, head or any member) in the barangays the person covers, to add to a list by hand',
        params,
        querystring: z.object({ q: z.string().trim().min(2).max(100), cursor: z.string().max(1000).optional() }),
        response: { 200: S.Found, ...errors },
      },
    },
    (req) => store.read((tx) => L.search(req, tx, req.params.id, req.query.q, req.query.cursor)),
  );
  app.get(
    '/staff/relief-list-families/:id',
    {
      schema: {
        ...base,
        operationId: 'getReliefListFamily',
        summary: 'What this family can get now under the allowance, from its whole history, and who may take it',
        params,
        response: { 200: S.Counter, ...errors },
      },
    },
    (req) => store.read((tx) => L.counter(req, tx, req.params.id)),
  );
  app.post(
    '/staff/relief-list-families/:id/hand-out',
    {
      schema: {
        ...base,
        operationId: 'handOutReliefByList',
        summary: 'Hand out the family’s pack from a batch; the same client_uuid sent again changes nothing',
        params,
        body: S.HandOut,
        response: { 200: S.ListPage, ...errors },
      },
    },
    (req) => store.run((tx) => L.handOut(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/relief-list-families/:id/remove',
    {
      schema: {
        ...base,
        operationId: 'removeReliefListFamily',
        summary: 'Take a family off a list, while it got nothing from it',
        params,
        body: S.Version,
        response: { 200: S.ListPage, ...errors },
      },
    },
    (req) => store.run((tx) => L.removeFamily(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/relief-list-handouts/:id/undo',
    {
      schema: {
        ...base,
        operationId: 'undoReliefListHandout',
        summary: 'Undo a hand-out on its own day: the stock goes back and the family is on the list again',
        params,
        body: S.Undo,
        response: { 200: S.ListPage, ...errors },
      },
    },
    (req) => store.run((tx) => L.undo(req, tx, req.params.id, req.body)),
  );
};
