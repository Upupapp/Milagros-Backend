import { z } from 'zod';
const Text = z.string().trim().min(1).max(2000);
export const Decimal = z.string().regex(/^-?(0|[1-9]\d{0,17})(\.\d{1,6})?$/);
const Atom = z.string().regex(/^\d{1,25}$/);
const Row = { id: z.uuid(), version: z.number().int().positive(), created_at: z.string(), updated_at: z.string() };
const Provenance = z
  .object({ source: Text, checked_at: z.iso.datetime({ offset: true }), expires_at: z.iso.datetime({ offset: true }) })
  .strict();
export const WarehouseData = z
  .object({ office_id: z.uuid(), barangay_id: z.uuid(), name: Text, active: z.boolean(), provenance: Provenance })
  .strict();
export const Warehouse = WarehouseData.extend(Row);
export const ItemData = z
  .object({
    office_id: z.uuid(),
    name: Text,
    unit_code: z.string().trim().min(1).max(40),
    precision: z.number().int().min(0).max(6),
    low_buffer: Decimal,
    active: z.boolean(),
    provenance: Provenance,
  })
  .strict();
export const Item = ItemData.extend(Row);
export const CycleData = z
  .object({
    office_id: z.uuid(),
    code: z.string().trim().min(1).max(80),
    name: Text,
    opens_at: z.iso.datetime({ offset: true }),
    closes_at: z.iso.datetime({ offset: true }),
    event_id: z.uuid().nullable(),
    active: z.boolean(),
    provenance: Provenance,
    /** Relief plan 4.1: a regular relief operation, or one for a disaster (which then names its damage event). */
    kind: z.enum(['regular', 'disaster']).optional(),
  })
  .strict();
export const Cycle = CycleData.extend(Row).extend({
  /** Relief plan 4.1: when, by whom and why the operation was closed. */
  closed_at: z.string().nullable().optional(),
  closed_by_user_id: z.uuid().nullable().optional(),
  close_reason: z.string().nullable().optional(),
});
export const CloseCycle = z.object({ client_uuid: z.uuid(), expected_version: z.number().int().positive(), reason: Text }).strict();
export const CloseImpact = z.object({
  cycle_id: z.uuid(),
  open: z.boolean(),
  programs: z.array(z.object({ key: z.string(), label: z.string() })),
  approved: z.number().int().nonnegative(),
  under_review: z.number().int().nonnegative(),
  waiting: z.number().int().nonnegative(),
  server_time: z.string(),
});
const LotData = z.object({
  warehouse_id: z.uuid(),
  item_id: z.uuid(),
  lot_code: Text,
  expiry_kind: z.enum(['known', 'unknown', 'not_applicable']),
  expires_on: z.iso.date().nullable(),
  unit_code: z.string(),
  precision: z.number().int(),
  on_hand_atoms: Atom,
  reserved_atoms: Atom,
  quarantined_atoms: Atom,
});
export const Lot = LotData.extend(Row);
const Target = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('family'), family_id: z.uuid() }).strict(),
  z.object({ kind: z.literal('centre'), centre_id: z.uuid() }).strict(),
]);
const RequestFields = z
  .object({
    warehouse_id: z.uuid(),
    item_id: z.uuid(),
    cycle_id: z.uuid(),
    target: Target,
    quantity: Decimal,
    need: Text,
    source: Text,
    citizen_note: z.string().trim().max(2000),
  })
  .strict();
const Phase = z.enum(['draft', 'submitted', 'approved', 'reserved', 'in_transit', 'received', 'distributed', 'cancelled']);
const RequestData = RequestFields.extend({
  owner_account_id: z.uuid().nullable(),
  owner_user_id: z.uuid().nullable(),
  recipient_barangay_id: z.uuid().nullable(),
  private_note: z.string().max(4000),
  phase: Phase,
  quantity_atoms: Atom.nullable(),
  unit_code: z.string().nullable(),
  precision: z.number().int().nullable(),
  identity_fingerprint: z.string().nullable(),
  person_keys: z.array(z.string()),
  policy_revision: z.string().nullable(),
  approved_by: z.uuid().nullable(),
  approved_at: z.string().nullable(),
  lot_id: z.uuid().nullable(),
  reservation_expires_at: z.string().nullable(),
  issued_by: z.uuid().nullable(),
  issued_at: z.string().nullable(),
  received_by: z.uuid().nullable(),
  received_at: z.string().nullable(),
  received_atoms: Atom.nullable(),
  damaged_atoms: Atom.nullable(),
  returned_atoms: Atom,
  variance: z.string().nullable(),
  follow_up: z.string().nullable(),
  origin: z.enum(['local_reference', 'test_only']),
});
export const Request = RequestData.extend(Row);
export const DraftFields = z
  .object({
    quantity: Decimal,
    damaged: Decimal,
    occurred_at: z.iso.datetime({ offset: true }).nullable(),
    source: z.string().trim().max(2000),
    provider: z.string().trim().max(1000),
    reason: z.string().trim().max(2000),
    follow_up: z.string().trim().max(2000),
    condition: z.enum(['usable', 'quarantine']),
  })
  .strict();
export const Key = z.object({ client_uuid: z.uuid(), expected_version: z.number().int().nonnegative() }).strict();
export const LotInput = z
  .object({
    warehouse_id: z.uuid(),
    item_id: z.uuid(),
    lot_code: Text,
    expiry_kind: z.enum(['known', 'unknown', 'not_applicable']),
    expires_on: z.iso.date().nullable(),
  })
  .strict();
export const RequestCreate = z
  .object({ client_uuid: z.uuid(), fields: RequestFields, private_note: z.string().trim().max(4000).default('') })
  .strict();
export const RequestEdit = Key.extend({ fields: RequestFields, private_note: z.string().trim().max(4000).default('') }).strict();
// Citizen GET supplies all required editable fields. Legacy reference fields are optional assertions,
// never a source of new authority or a reason to expose staff metadata to the citizen.
export const OwnEdit = Key.extend({
  fields: RequestFields.pick({ quantity: true, need: true, citizen_note: true })
    .extend({
      warehouse_id: z.uuid().optional(),
      item_id: z.uuid().optional(),
      cycle_id: z.uuid().optional(),
      target: Target.optional(),
      source: z.string().trim().min(1).max(2000).optional(),
    })
    .strict(),
}).strict();
export const Receipt = z.object({
  entity_id: z.uuid(),
  version: z.number().int().positive(),
  kind: z.enum(['warehouse', 'item', 'cycle', 'lot', 'request', 'draft']),
  command_uuid: z.uuid(),
  recorded_at: z.string(),
});
export const Balance = z.object({
  lot_id: z.uuid(),
  lot_version: z.number().int(),
  warehouse_id: z.uuid(),
  item_id: z.uuid(),
  unit_code: z.string(),
  precision: z.number().int(),
  expiry_kind: z.string(),
  expires_on: z.string().nullable(),
  authority: z.enum(['unavailable', 'test_only']),
  availability: z.enum(['unavailable', 'expired', 'expiry_unknown', 'current']),
  on_hand: z.string().nullable(),
  reserved: z.string().nullable(),
  quarantined: z.string().nullable(),
  available: z.string().nullable(),
  low_stock: z.boolean().nullable(),
  server_time: z.string(),
});
export const RequestHistory = z.object({
  ...Row,
  request_id: z.uuid(),
  action: z.string(),
  actor_user_id: z.uuid(),
  recorded_at: z.string(),
  snapshot: Request,
});
export const Own = z.object({
  id: z.uuid(),
  version: z.number().int(),
  phase: Phase,
  quantity: z.string(),
  unit_code: z.string().nullable(),
  precision: z.number().int().nullable(),
  cycle_id: z.uuid(),
  need: z.string(),
  citizen_note: z.string(),
  submitted: z.boolean(),
  entitlement: z.literal('not_inferred'),
  issue_recorded: z.boolean(),
  receipt_recorded: z.boolean(),
  recorded_received: z.string().nullable(),
  recorded_damaged: z.string().nullable(),
  origin: z.enum(['local_reference', 'test_only']),
  dependency: z.enum(['unavailable', 'test_only']),
  server_time: z.string(),
});
export type WarehouseRow = z.infer<typeof Warehouse>;
export type ItemRow = z.infer<typeof Item>;
export type CycleRow = z.infer<typeof Cycle>;
export type LotRow = z.infer<typeof Lot>;
export type RequestRow = z.infer<typeof Request>;
export type ReceiptType = z.infer<typeof Receipt>;
