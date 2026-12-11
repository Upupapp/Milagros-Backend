import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { AdjustBody, OpeningBody, ReceiveBody, StockOutcome, StockLot, StockMovement } from './stock-schemas.ts';
import { adjustStock, stockCommand, recoverStock, inventory, ledger } from './stock.ts';
const base = { tags: ['sakuna'], security: [{ bearerAuth: [] }] },
  errors = errorResponses(400, 401, 403, 404, 409, 422, 429, 503),
  params = z.object({ id: z.uuid() });
const paging = { limit: z.coerce.number().int().min(1).max(50).default(25), cursor: z.string().optional() };
export const stockRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;
  app.post(
    '/staff/relief-lots/:id/adjust',
    {
      schema: {
        ...base,
        operationId: 'adjustReliefStockUnavailable',
        summary:
          'Explicitly assigned actual inventory actor records a protected exact physical count, including zero-change original recovery',
        params,
        body: AdjustBody,
        response: { 200: StockOutcome, ...errors },
      },
    },
    (req) => store.run((tx) => adjustStock(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/relief-lots/:id/opening',
    {
      schema: {
        ...base,
        operationId: 'declareReliefOpeningStock',
        summary: 'Actual authorized staff one-time sourced opening declaration; never reset',
        params,
        body: OpeningBody,
        response: { 200: StockOutcome, ...errors },
      },
    },
    (req) => store.run((tx) => stockCommand(req, tx, req.params.id, req.body, 'stock_opening')),
  );
  app.post(
    '/staff/relief-lots/:id/receive',
    {
      schema: {
        ...base,
        operationId: 'receiveReliefStock',
        summary: 'Atomic usable stock receive, immutable original receipt and fresh balance',
        params,
        body: ReceiveBody,
        response: { 200: StockOutcome, ...errors },
      },
    },
    (req) => store.run((tx) => stockCommand(req, tx, req.params.id, req.body, 'stock_receive')),
  );
  app.get(
    '/staff/relief-stock-commands/:id',
    {
      schema: {
        ...base,
        operationId: 'recoverOwnReliefStockCommand',
        summary: 'Own actual-user original stock receipt with separately authorized current balance',
        params,
        response: { 200: StockOutcome, ...errors },
      },
    },
    (req) => store.read((tx) => recoverStock(req, tx, req.params.id)),
  );
  app.get(
    '/staff/relief-inventory',
    {
      schema: {
        ...base,
        operationId: 'listReliefStockInventory',
        summary: 'Scoped paged recorded stock; unknown opening remains null',
        querystring: z.object({ warehouse_id: z.uuid(), item_id: z.uuid().optional(), ...paging }),
        response: { 200: z.object({ items: z.array(StockLot), next_cursor: z.string().nullable(), server_time: z.string() }), ...errors },
      },
    },
    (req) => store.read((tx) => inventory(req, tx, req.query)),
  );
  app.get(
    '/staff/relief-items/:id/ledger',
    {
      schema: {
        ...base,
        operationId: 'listReliefStockLedger',
        summary: 'Scoped immutable opening and receive rows with exact quantities and times',
        params,
        querystring: z.object({ warehouse_id: z.uuid(), lot_id: z.uuid().optional(), ...paging }),
        response: {
          200: z.object({ items: z.array(StockMovement), next_cursor: z.string().nullable(), server_time: z.string() }),
          ...errors,
        },
      },
    },
    (req) => store.read((tx) => ledger(req, tx, req.params.id, req.query)),
  );
};
