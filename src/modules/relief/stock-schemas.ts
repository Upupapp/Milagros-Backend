import { z } from 'zod';
import { Decimal, Key, DraftFields, Balance } from './schemas.ts';
const id = z.uuid(),
  time = z.iso.datetime({ offset: true }),
  version = z.number().int().positive();
export const StockUnit = z.object({ unit_code: z.string(), precision: z.number().int().min(0).max(6), item_version: version });
export const WarehouseSummary = z.object({ id, version, office_id: id, name: z.string(), barangay_id: id });
export const ItemSummary = z.object({
  id,
  version,
  office_id: id,
  name: z.string(),
  unit_code: z.string(),
  precision: z.number().int(),
  active: z.boolean(),
});
export const StockReceipt = z.object({
  command_uuid: id,
  kind: z.enum(['stock_opening', 'stock_receive']),
  movement_id: id,
  lot_id: id,
  warehouse_id: id,
  item_id: id,
  actor_user_id: id,
  acting_person_id: z.string(),
  quantity: Decimal,
  unit: StockUnit,
  lot_before_version: version,
  lot_after_version: version,
  before: z.object({ on_hand: Decimal.nullable(), reserved: Decimal.nullable(), quarantined: Decimal.nullable() }),
  after: z.object({ on_hand: Decimal, reserved: Decimal, quarantined: Decimal }),
  occurred_at: time,
  recorded_at: time,
});
export const StockMovement = StockReceipt.extend({
  kind: z.enum(['stock_opening', 'stock_receive', 'stock_reserve', 'stock_unreserve', 'stock_release', 'stock_adjustment']),
  source: z.string(),
  reason: z.string(),
  provider: z.string().nullable(),
});
export const StockAdjustment = StockReceipt.extend({
  kind: z.literal('stock_adjustment'),
  movement_id: id.nullable(),
  changed: z.boolean(),
  counted_on_hand: Decimal,
  source: z.string(),
  reason: z.string(),
  before: z.object({ on_hand: Decimal, reserved: Decimal, quarantined: Decimal }),
});
export const StockOriginal = z.union([StockReceipt, StockAdjustment]);
export const AdjustBody = Key.extend({
  expected_version: version,
  expected_item_version: version,
  fields: z
    .object({
      counted_on_hand: Decimal,
      occurred_at: time,
      source: z.string().trim().min(1).max(2000),
      reason: z.string().trim().min(1).max(2000),
    })
    .strict(),
}).strict();
export type AdjustBodyType = z.infer<typeof AdjustBody>;
export type StockOriginalType = z.infer<typeof StockOriginal>;
const declaration = z.object({
  command_uuid: id,
  movement_id: id,
  quantity: Decimal,
  unit: StockUnit,
  source: z.string(),
  occurred_at: time,
  recorded_at: time,
  actor_user_id: id,
  acting_person_id: z.string(),
});
const Opening = z.discriminatedUnion('state', [
  z.object({ state: z.literal('unknown'), declaration: z.null() }),
  z.object({ state: z.literal('declared'), declaration }),
]);
export const StockLot = z.object({
  lot_id: id,
  lot_version: version,
  warehouse: WarehouseSummary,
  item: ItemSummary,
  lot_code: z.string(),
  unit: StockUnit,
  expiry_kind: z.enum(['known', 'unknown', 'not_applicable']),
  expires_on: z.string().nullable(),
  opening: Opening,
  balance: z.object({
    on_hand: Decimal.nullable(),
    reserved: Decimal.nullable(),
    quarantined: Decimal.nullable(),
    available: Decimal.nullable(),
    low_stock: z.boolean().nullable(),
  }),
  adjust: z
    .object({
      allowed: z.boolean(),
      reasons: z.array(z.enum(['ACTION_REQUIRED', 'ASSIGNMENT_REQUIRED', 'OPENING_UNKNOWN', 'REFERENCE_INACTIVE', 'UNIT_CHANGED'])),
    })
    .optional(),
  receive: z.object({
    allowed: z.boolean(),
    reasons: z.array(
      z.enum([
        'OPENING_UNKNOWN',
        'ACTION_REQUIRED',
        'REFERENCE_INACTIVE',
        'UNIT_CHANGED',
        'EXPIRY_UNKNOWN',
        'EXPIRED',
        'RECORDING_UNAVAILABLE',
      ]),
    ),
  }),
  server_time: time,
});
export const InventoryContext = z.object({
  contract: z.literal('S07-STOCK-1'),
  capabilities: z.object({
    adjust_stock: z.boolean().optional(),
    view_inventory: z.boolean(),
    receive_stock: z.boolean(),
    declare_opening: z.boolean(),
    view_ledger: z.boolean(),
    recover_own_commands: z.boolean(),
  }),
  dependencies: z.object({
    stock_recording: z.literal('available'),
    entitlement: z.literal('unavailable'),
    distribution: z.literal('unavailable'),
  }),
  warehouses: z.array(WarehouseSummary),
  items: z.array(ItemSummary),
});
export const OpeningBody = Key.extend({
  expected_item_version: version,
  fields: z
    .object({
      quantity: Decimal,
      occurred_at: time,
      source: z.string().trim().min(1).max(2000),
      reason: z.string().trim().min(1).max(2000),
    })
    .strict(),
}).strict();
export const ReceiveBody = Key.extend({
  expected_item_version: version,
  fields: DraftFields.extend({
    occurred_at: time,
    source: z.string().trim().min(1).max(2000),
    provider: z.string().trim().min(1).max(1000),
  }),
}).strict();
export const StockOutcome = z.object({ original: StockOriginal, current: StockLot, server_time: time });
export const LotBalance = Balance.extend({ inventory: StockLot });
export type StockReceiptType = z.infer<typeof StockReceipt>;
export type StockMovementData = z.infer<typeof StockMovement>;
export type StockLotType = z.infer<typeof StockLot>;
export type StockBody = z.infer<typeof OpeningBody> | z.infer<typeof ReceiveBody>;
