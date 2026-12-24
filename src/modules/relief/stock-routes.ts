import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import {
  AdjustBody,
  ExpiryBody,
  OpeningBody,
  ReceiveBody,
  QuarantineBody,
  TransferBody,
  StockOutcome,
  StockLot,
  StockMovement,
} from './stock-schemas.ts';
import { adjustStock, quarantineStock, recordExpiry, transferStock, stockCommand, recoverStock, inventory, ledger } from './stock.ts';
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
    '/staff/relief-lots/:id/quarantine',
    {
      schema: {
        ...base,
        operationId: 'quarantineReliefStock',
        summary:
          '21 Dec 2026: set stock aside (quarantine) or release it, with a reason. On hand stays; set_aside takes up to the available stock, release gives back up to what is set aside. Same action (Adjust stock), explicit office and warehouse assignment and client_uuid replay as a count correction. Movement stock_quarantine or stock_unquarantine; 409 RELIEF_QUANTITY, 422 RELIEF_STOCK_QUARANTINE_UNSUPPORTED',
        params,
        body: QuarantineBody,
        response: { 200: StockOutcome, ...errors },
      },
    },
    (req) => store.run((tx) => quarantineStock(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/relief-lots/:id/expiry',
    {
      schema: {
        ...base,
        operationId: 'recordReliefLotExpiry',
        summary:
          '25 Dec 2026: record when a batch made with an unknown expiry expires, or that expiry does not apply, with a reason. Once: a recorded expiry is never changed. Until then its stock can be received and counted but not given, held or moved. Same action (Adjust stock), explicit office and warehouse assignment and client_uuid replay as a count correction. 409 RELIEF_EXPIRY_ALREADY_RECORDED, 422 RELIEF_EXPIRY_REQUIRED',
        params,
        body: ExpiryBody,
        response: { 200: StockOutcome, ...errors },
      },
    },
    (req) => store.run((tx) => recordExpiry(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/relief-lots/:id/transfer',
    {
      schema: {
        ...base,
        operationId: 'transferReliefStock',
        summary:
          '21 Dec 2026: move available stock of a counted, unexpired batch to another active warehouse of the same office in your relief scope, in one transaction. The batch with the same item, code and expiry there gains it (made, opened at zero, when missing). Adjust stock and an explicit assignment to the source warehouse; client_uuid replay. Movements stock_transfer_out and stock_transfer_in share transfer_id and reference; the answer adds destination. 409 RELIEF_TRANSFER_OTHER_OFFICE, RELIEF_TRANSFER_LOT_MISMATCH, RELIEF_QUANTITY; 422 RELIEF_TRANSFER_SAME_WAREHOUSE, RELIEF_WAREHOUSE_INACTIVE, RELIEF_TRANSFER_EXPIRED, RELIEF_TRANSFER_EXPIRY_UNKNOWN, RELIEF_STOCK_TRANSFER_UNSUPPORTED',
        params,
        body: TransferBody,
        response: { 200: StockOutcome, ...errors },
      },
    },
    (req) => store.run((tx) => transferStock(req, tx, req.params.id, req.body)),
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
        summary:
          'Scoped immutable stock movements (opening, receive, hold and release, count correction, set aside and release, transfer out and in) with exact quantities, times and the receipt reference',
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
