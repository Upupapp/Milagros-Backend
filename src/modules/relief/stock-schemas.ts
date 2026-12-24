import { z } from 'zod';
import { Decimal, Key, DraftFields, Balance, ItemCategory } from './schemas.ts';
const id = z.uuid(),
  time = z.iso.datetime({ offset: true }),
  version = z.number().int().positive();
export const StockUnit = z.object({ unit_code: z.string(), precision: z.number().int().min(0).max(6), item_version: version });
const WarehouseSummary = z.object({ id, version, office_id: id, name: z.string(), barangay_id: id });
const ItemSummary = z.object({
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
  /** Receive only (21 Dec 2026): the delivery receipt or PO number, null when none was given. */
  reference: z.string().nullable().optional(),
});
export const StockMovement = StockReceipt.extend({
  kind: z.enum([
    'stock_opening',
    'stock_receive',
    'stock_reserve',
    'stock_unreserve',
    'stock_release',
    'stock_adjustment',
    'stock_quarantine',
    'stock_unquarantine',
    'stock_transfer_out',
    'stock_transfer_in',
  ]),
  source: z.string(),
  reason: z.string(),
  provider: z.string().nullable(),
  /** A transfer's two rows (out of one warehouse, into the other) share it. */
  transfer_id: id.optional(),
  /** On a transfer row: the other warehouse and its batch. */
  counterpart_warehouse_id: id.optional(),
  counterpart_lot_id: id.optional(),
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
const Figures = z.object({ on_hand: Decimal, reserved: Decimal, quarantined: Decimal });
/** Set aside (quarantine) or release from quarantine (21 Dec 2026): on hand stays, quarantined moves. */
export const StockQuarantine = StockReceipt.extend({
  kind: z.enum(['stock_quarantine', 'stock_unquarantine']),
  direction: z.enum(['set_aside', 'release']),
  source: z.string(),
  reason: z.string(),
  before: Figures,
});
const TransferSide = z.object({
  lot_id: id,
  warehouse_id: id,
  movement_id: id,
  lot_before_version: version,
  lot_after_version: version,
  before: Figures,
  after: Figures,
});
/** Transfer between two warehouses of one office (21 Dec 2026). `lot_id` and `warehouse_id` are the source. */
export const StockTransfer = z.object({
  command_uuid: id,
  kind: z.literal('stock_transfer'),
  transfer_id: id,
  lot_id: id,
  warehouse_id: id,
  item_id: id,
  actor_user_id: id,
  acting_person_id: z.string(),
  quantity: Decimal,
  unit: StockUnit,
  reference: z.string().nullable(),
  reason: z.string().nullable(),
  from: TransferSide,
  to: TransferSide.extend({ lot_created: z.boolean() }),
  occurred_at: time,
  recorded_at: time,
});
/** The expiry of a batch made as "not known yet", recorded later (25 Dec 2026). No quantity moves. */
export const StockExpiry = z.object({
  command_uuid: id,
  kind: z.literal('stock_expiry'),
  lot_id: id,
  warehouse_id: id,
  item_id: id,
  actor_user_id: id,
  acting_person_id: z.string(),
  expiry_kind: z.enum(['known', 'not_applicable']),
  expires_on: z.iso.date().nullable(),
  reason: z.string(),
  lot_before_version: version,
  lot_after_version: version,
  recorded_at: time,
});
export const StockOriginal = z.union([StockReceipt, StockAdjustment, StockQuarantine, StockTransfer, StockExpiry]);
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
export const QuarantineBody = Key.extend({
  expected_version: version,
  quantity: Decimal,
  reason: z.string().trim().min(1).max(500),
  direction: z.enum(['set_aside', 'release']),
}).strict();
export type QuarantineBodyType = z.infer<typeof QuarantineBody>;
export const ExpiryBody = Key.extend({
  expected_version: version,
  expiry_kind: z.enum(['known', 'not_applicable']),
  expires_on: z.iso.date().nullable().optional(),
  reason: z.string().trim().min(1).max(500),
}).strict();
export type ExpiryBodyType = z.infer<typeof ExpiryBody>;
export const TransferBody = Key.extend({
  expected_version: version,
  to_warehouse_id: id,
  quantity: Decimal,
  reference: z.string().trim().min(1).max(120).nullable().optional(),
  reason: z.string().trim().min(1).max(500).nullable().optional(),
}).strict();
export type TransferBodyType = z.infer<typeof TransferBody>;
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
  /** Moving stock to another warehouse (21 Dec 2026). Setting aside and releasing follow `adjust`. */
  transfer: z
    .object({
      allowed: z.boolean(),
      reasons: z.array(
        z.enum([
          'ACTION_REQUIRED',
          'ASSIGNMENT_REQUIRED',
          'OPENING_UNKNOWN',
          'REFERENCE_INACTIVE',
          'UNIT_CHANGED',
          'EXPIRY_UNKNOWN',
          'EXPIRED',
          'NOTHING_AVAILABLE',
        ]),
      ),
    })
    .optional(),
  /** Recording the expiry of a batch made as "not known yet" (25 Dec 2026): once, until it is recorded. */
  record_expiry: z
    .object({
      allowed: z.boolean(),
      reasons: z.array(z.enum(['ACTION_REQUIRED', 'ASSIGNMENT_REQUIRED', 'EXPIRY_ALREADY_RECORDED'])),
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
        /** No longer sent (25 Dec 2026): stock can be received into a batch whose expiry is not known yet. */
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
    quarantine_stock: z.boolean().optional(),
    transfer_stock: z.boolean().optional(),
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
  warehouses: z.array(WarehouseSummary.extend({ active: z.boolean(), address: z.string().nullable(), description: z.string().nullable() })),
  items: z.array(ItemSummary.extend({ category: ItemCategory.nullable() })),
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
    /** A delivery receipt or PO number (21 Dec 2026); kept on the movement and shown in the ledger. */
    reference: z.string().trim().min(1).max(120).nullable().optional(),
  }),
}).strict();
export const StockOutcome = z.object({
  original: StockOriginal,
  current: StockLot,
  /** A transfer only: the destination batch after it. */
  destination: StockLot.optional(),
  server_time: time,
});
export const LotBalance = Balance.extend({ inventory: StockLot });
export type StockMovementData = z.infer<typeof StockMovement>;
export type StockLotType = z.infer<typeof StockLot>;
export type StockBody = z.infer<typeof OpeningBody> | z.infer<typeof ReceiveBody>;
