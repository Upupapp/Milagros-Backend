import { Guard as DistributionGuard } from '../relief-qr/schemas.ts';
import { z } from 'zod';
import { Actor, Assignment, Capability, OwnIntake } from '../relief-intake/schemas.ts';
import { Material, Item } from '../relief-rules/schemas.ts';
import { Claim, ManualDecision } from '../relief-coverage/schemas.ts';
import { StockUnit } from '../relief/stock-schemas.ts';
import { Decimal } from '../relief/schemas.ts';
export const PHYSICAL = 'S07-RELIEF-PHYSICAL-1',
  STOCK = 'S07-RELIEF-STOCK-OPTIONS-1';
const id = z.uuid(),
  v = z.number().int().positive().safe(),
  zero = z.number().int().nonnegative().safe(),
  text = z.string(),
  time = z.iso.datetime({ offset: true }),
  source = text
    .min(1)
    .max(4000)
    .refine((value) => value.trim().length > 0, 'Explicit nonblank evidence required'),
  ref = z.object({ id, version: v });
export const Kind = z.enum(['reserve', 'cancel', 'expire', 'release', 'deliver', 'receive', 'resolve_variance']);
const Balance = z.object({ on_hand: Decimal, reserved: Decimal, quarantined: Decimal, available: Decimal });
export const Lot = z.object({
  lot_id: id,
  lot_version: v,
  lot_label: text,
  warehouse: z.object({ id, version: v, label: text }),
  item_id: id,
  unit: StockUnit,
  expiry_kind: z.enum(['known', 'unknown', 'not_applicable']),
  expires_on: text.nullable(),
  opening: z.enum(['unknown', 'declared']),
  balance: Balance.nullable(),
});
const Reservation = ref.extend({
  claim_id: id,
  lot: Lot,
  quantity: Decimal,
  state: z.enum(['active', 'cancelled', 'expired', 'released']),
  created_at: time,
  expires_at: time.nullable(),
  due: z.boolean(),
  closed_at: time.nullable(),
  close_reason: text.nullable(),
  created_source: source,
  created_by: Actor,
  closure: z
    .object({
      kind: z.enum(['cancel', 'expire', 'release']),
      actor: Actor,
      source: text.nullable(),
      reason: text.nullable(),
      recorded_at: time,
    })
    .nullable(),
});
const Release = ref.extend({
  reservation_id: id,
  lot_id: id,
  quantity: Decimal,
  unit: StockUnit,
  actor: Actor,
  occurred_at: time,
  recorded_at: time,
  source,
});
const Delivery = ref.extend({
  release_id: id,
  quantity: Decimal,
  unit: StockUnit,
  actor: Actor,
  occurred_at: time,
  recorded_at: time,
  source,
});
const Recipient = z.object({ member_id: id, label: text, identity_fingerprint: text });
const Receipt = ref.extend({
  release_id: id,
  delivery_id: id.nullable(),
  recipient: Recipient,
  actor: Actor,
  issued_quantity: Decimal,
  usable_received_quantity: Decimal,
  damaged_received_quantity: Decimal,
  missing_quantity: Decimal,
  unit: StockUnit,
  occurred_at: time,
  recorded_at: time,
  source,
});
const Resolution = z.object({
  kind: z.literal('acknowledged_no_stock_change'),
  actor: Actor,
  source,
  citizen_reason: text.nullable(),
  recorded_at: time,
});
const Variance = ref.extend({
  receipt_id: id,
  state: z.enum(['follow_up_pending', 'resolved']),
  damaged_received_quantity: Decimal,
  missing_quantity: Decimal,
  resolution: Resolution.nullable(),
});
const Cancellation = ref.extend({
  actor: Actor,
  reason: source,
  citizen_reason: source,
  reservation_id: id.nullable(),
  recorded_at: time,
});
export const State = z.object({
  reservation: Reservation.nullable(),
  release: Release.nullable(),
  delivery: Delivery.nullable(),
  receipt: Receipt.nullable(),
  variance: Variance.nullable(),
  cancellation: Cancellation.nullable(),
});
export const Context = State.extend({
  contract: z.literal(PHYSICAL),
  actor: Actor,
  intake: z.object({ id, version: v, stage: OwnIntake.shape.stage, need: text, family_label: text }),
  operation: ref,
  applicable_assignment: Assignment.nullable(),
  manual_decision: ManualDecision,
  current_claim: Claim,
  physical: z.object({ id: id.nullable(), version: zero }),
  approved: z.object({
    decision: ref,
    publication: z.object({ id, revision: v, material_hash: text }),
    item_id: id,
    item_label: text,
    quantity: Decimal,
    unit: StockUnit,
    policy: Material,
    source_status: z.enum(['current', 'changed', 'unavailable']),
    reasons: z.array(z.object({ code: text, detail: text })),
  }),
  recipients: z.array(Recipient),
  recipients_complete: z.literal(true),
  capabilities: z.object({
    reserve: Capability,
    cancel: Capability,
    expire: Capability,
    release: Capability,
    deliver: Capability,
    receive: Capability,
    resolve_variance: Capability,
  }),
  binding: text,
  valid_until: time,
  stock_effect: z.literal('none_on_read'),
  server_time: time,
});
const key = z.object({ contract: z.literal(PHYSICAL), client_uuid: id, attempt_id: id });
const Expected = {
  expected_intake_version: v,
  expected_operation_version: v,
  expected_claim_id: id,
  expected_claim_version: v,
  expected_physical_version: zero,
  expected_decision_id: id,
  expected_decision_version: v,
  expected_binding: text.min(1),
};
const attest = { physical_confirmed: z.literal(true), occurred_at: time, source };
export const Reserve = key
  .extend({
    ...Expected,
    lot_id: id,
    expected_lot_version: v,
    warehouse_id: id,
    expected_warehouse_version: v,
    expected_item_version: v,
    unit: StockUnit.strict(),
    quantity: Decimal,
    selection_binding: text.min(1),
    source,
  })
  .strict();
export const Cancel = key
  .extend({
    ...Expected,
    expected_reservation: ref.strict().nullable(),
    expected_lot_version: v.nullable(),
    reason: source,
    citizen_reason: source,
  })
  .strict();
export const Expire = key.extend({ ...Expected, expected_reservation: ref.strict(), expected_lot_version: v, source }).strict();
export const ReleaseBody = key
  .extend({
    ...Expected,
    ...attest,
    distribution_reference: DistributionGuard.optional(),
    expected_reservation: ref.strict(),
    expected_lot_version: v,
    unit: StockUnit.strict(),
    quantity: Decimal,
  })
  .strict();
export const Deliver = key
  .extend({ ...Expected, ...attest, expected_release: ref.strict(), unit: StockUnit.strict(), quantity: Decimal })
  .strict();
export const Receive = key
  .extend({
    ...Expected,
    ...attest,
    distribution_reference: DistributionGuard.optional(),
    expected_release: ref.strict(),
    expected_delivery: ref.strict().nullable(),
    recipient: Recipient.pick({ member_id: true, identity_fingerprint: true }).strict(),
    unit: StockUnit.strict(),
    issued_quantity: Decimal,
    usable_received_quantity: Decimal,
    damaged_received_quantity: Decimal,
    missing_quantity: Decimal,
    citizen_reason: text.max(2000).nullable(),
  })
  .strict();
export const Resolve = key
  .extend({
    ...Expected,
    expected_receipt: ref.strict(),
    expected_variance: ref.strict(),
    resolution: z.object({ kind: z.literal('acknowledged_no_stock_change'), source, citizen_reason: text.max(2000).nullable() }).strict(),
  })
  .strict();
/** @public Used as `typeof <namespace>.Effect` through a namespace import, which knip does not count. */
export const Effect = z
  .object({ movement_id: id, lot_id: id, lot_before_version: v, lot_after_version: v, before: Balance, after: Balance, unit: StockUnit })
  .nullable();
export const Original = State.extend({
  namespace: z.literal(PHYSICAL),
  kind: Kind,
  client_uuid: id,
  attempt_id: id,
  actor_user_id: id,
  acting_person_id: text,
  intake_id: id,
  claim_id: id,
  decision_id: id,
  before_intake_version: v,
  intake_version: v,
  before_operation_version: v,
  operation_version: v,
  before_claim_version: v,
  claim_version: v,
  before_physical_version: zero,
  physical_version: v,
  stock_effect: Effect,
  recorded_at: time,
  request_hash: text.regex(/^[a-f0-9]{64}$/),
});
export const Outcome = z.object({ original: Original, current: Context });
const Paging = { limit: z.coerce.number().int().min(1).max(50).default(10), cursor: text.max(4000).optional() };
export const Query = z.object({ contract: z.literal(PHYSICAL) }).strict();
export const HistoryQuery = Query.extend(Paging).strict();
export const History = z.object({
  items: z.array(z.object({ id, kind: Kind, actor: Actor, recorded_at: time, original: Original })),
  next_cursor: text.nullable(),
  complete_page: z.literal(true),
  server_time: time,
});
export const StockQuery = z.object({ contract: z.literal(STOCK), program_key: text.min(1), item_id: id, ...Paging }).strict();
const StockOption = z.object({
  lot_id: id,
  lot_version: v,
  lot_label: text,
  warehouse: z.object({ id, label: text, version: v }),
  item: Item,
  unit: StockUnit,
  expiry_kind: Lot.shape.expiry_kind,
  expires_on: text.nullable(),
  opening: Lot.shape.opening,
  recorded_available: Decimal.nullable(),
  physical_operation: Capability,
  expected_claim_version: v,
  selection_binding: text,
});
export const StockOptions = z.object({
  items: z.array(StockOption),
  next_cursor: text.nullable(),
  complete_page: z.literal(true),
  server_time: time,
  contract: z.literal(STOCK),
  actor: Actor,
  binding: text,
  valid_until: time,
  site_warehouse_id: id.nullable().optional().meta({
    description:
      "Stage C (21 Dec 2026): the warehouse the operation's plan names for this request's barangay and item, null when none. A suggestion only: every listed batch stays a choice",
  }),
});
export type StateType = z.infer<typeof State>;
export type OriginalType = z.infer<typeof Original>;
export type Body =
  | z.infer<typeof Reserve>
  | z.infer<typeof Cancel>
  | z.infer<typeof Expire>
  | z.infer<typeof ReleaseBody>
  | z.infer<typeof Deliver>
  | z.infer<typeof Receive>
  | z.infer<typeof Resolve>;
export type KindType = z.infer<typeof Kind>;
