import { z } from 'zod';
const Text = z.string().trim().min(1).max(2000);
export const Decimal = z.string().regex(/^-?(0|[1-9]\d{0,17})(\.\d{1,6})?$/);
const Atom = z.string().regex(/^\d{1,25}$/);
const Row = { id: z.uuid(), version: z.number().int().positive(), created_at: z.string(), updated_at: z.string() };
const Provenance = z
  .object({ source: Text, checked_at: z.iso.datetime({ offset: true }), expires_at: z.iso.datetime({ offset: true }) })
  .strict();
/** Optional catalogue text (21 Dec 2026): null clears it; left out of an edit, it stays as it was. */
const Note = (max: number) => z.string().trim().min(1).max(max).nullable().optional();
export const WarehouseData = z
  .object({
    office_id: z.uuid(),
    barangay_id: z.uuid(),
    name: Text,
    /** Archive is `active: false`: no stock is received into an archived warehouse. */
    active: z.boolean(),
    provenance: Provenance,
    address: Note(300),
    description: Note(1000),
  })
  .strict();
export const Warehouse = WarehouseData.extend(Row);
/** A warehouse as the API answers it: `address` and `description` always present, null when not set. */
export const WarehouseView = Warehouse.extend({ address: z.string().nullable(), description: z.string().nullable() });
export const ItemCategory = z.enum(['food', 'water', 'hygiene', 'shelter', 'medical', 'clothing', 'other']);
export const ItemData = z
  .object({
    office_id: z.uuid(),
    name: Text,
    unit_code: z.string().trim().min(1).max(40),
    precision: z.number().int().min(0).max(6),
    low_buffer: Decimal,
    active: z.boolean(),
    provenance: Provenance,
    category: ItemCategory.nullable().optional(),
  })
  .strict();
export const Item = ItemData.extend(Row);
/** An item as the API answers it: `category` always present, null when not set. */
export const ItemView = Item.extend({ category: ItemCategory.nullable() });
const When = z.iso.datetime({ offset: true });
/**
 * A distribution site of a relief operation's plan (relief redesign stage C, 21 Dec 2026): where one item is handed
 * out in one barangay, from which warehouse and how much is planned. A plan reserves nothing (owner, 21 Dec 2026:
 * stock is held for a family on hand-out day); it is checked against stock when saved and shown against it when read.
 */
export const Site = z
  .object({
    /** Made by the client; unique within the operation. */
    id: z.uuid(),
    barangay_id: z.uuid(),
    warehouse_id: z.uuid(),
    item_id: z.uuid(),
    /** Exact for the item's decimal places; stored at them ("10" is kept as "10.000" for a 3-place item). */
    planned_quantity: Decimal,
    starts_at: When.nullable().optional(),
    ends_at: When.nullable().optional(),
    note: z.string().trim().min(1).max(500).nullable().optional(),
  })
  .strict();
/** A site as stored and answered: the optional fields always present, null when not set. */
export const SiteView = Site.extend({ starts_at: When.nullable(), ends_at: When.nullable(), note: z.string().nullable() });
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
    /** The barangays the operation serves (21 Dec 2026), each once. Left out of an edit, it stays as it was. */
    barangay_ids: z.array(z.uuid()).max(61).optional(),
    /**
     * Stage C (21 Dec 2026): a draft operation is being planned. It is never offered in step 2, takes no requests and
     * no rule can be published for it. Started by an edit with `draft: false`; it can never go back to draft. Left out
     * of an edit, it stays as it was.
     */
    draft: z.boolean().optional(),
    /** Stage C: the distribution plan, at most one site per barangay and item. Left out of an edit, it stays as it was. */
    sites: z.array(Site).max(61).optional(),
  })
  .strict();
export const Cycle = CycleData.extend(Row).extend({
  /** Relief plan 4.1: when, by whom and why the operation was closed. */
  closed_at: z.string().nullable().optional(),
  closed_by_user_id: z.uuid().nullable().optional(),
  close_reason: z.string().nullable().optional(),
  /** Archive (22 Dec 2026): when a closed operation was put away; null or absent when it is not archived. */
  archived_at: z.string().nullable().optional(),
});
/**
 * A relief operation as the API answers it (21 Dec 2026): `barangay_ids`, `draft` and `sites` always present (empty or
 * false when not set), `archived_at` always present (null when not archived) and `status`, worked out on every read and
 * never stored.
 */
const CycleStatus = z.enum(['draft', 'scheduled', 'open', 'closed', 'archived']);
export const CycleView = Cycle.extend({
  barangay_ids: z.array(z.uuid()),
  draft: z.boolean(),
  sites: z.array(SiteView),
  archived_at: z.string().nullable(),
  status: CycleStatus.meta({
    description:
      'archived: archived (archived_at), first; draft: still being planned (draft), unless it was closed; closed: closed (closed_at), inactive, or past closes_at; scheduled: opens_at still ahead; open: otherwise. Worked out on read, never stored.',
  }),
});
/** Stage C (21 Dec 2026): an operation's plan read against stock now. Nothing is reserved by a plan. */
export const CyclePlan = z.object({
  cycle_id: z.uuid(),
  sites: z.array(
    z.object({
      id: z.uuid(),
      barangay_id: z.uuid(),
      warehouse_id: z.uuid(),
      item_id: z.uuid(),
      planned_quantity: z.string(),
      giveable_now: z.string().meta({
        description:
          'Available stock of the item in the warehouse now: counted batches, expiry known (not past, Manila) or not applicable; set-aside stock is not available',
      }),
      approved_waiting: z.number().int().nonnegative().meta({
        description:
          "Requests in this operation from the site's barangay for the item, approved and not yet recorded as received: the approved group of GET /staff/relief-intakes, packs already released included (25 Dec 2026)",
      }),
      held_quantity: z.string().optional().meta({
        description:
          'Of approved_waiting, the quantity on hold for families: it is already off giveable_now, so it needs no more free stock (25 Dec 2026)',
      }),
      released_waiting: z.number().int().nonnegative().optional().meta({
        description:
          'Of approved_waiting, those whose pack already left the warehouse (released or delivery recorded) and is not recorded as received; they need no more stock (25 Dec 2026)',
      }),
      released_waiting_quantity: z.string().optional().meta({ description: 'The quantity released for released_waiting' }),
      handed_out: z.number().int().nonnegative().meta({
        description:
          "Requests in this operation from the site's barangay for the item recorded as received: the given_out group of GET /staff/relief-intakes (25 Dec 2026)",
      }),
      handed_out_quantity: z.string().meta({ description: 'The quantity released for those requests' }),
      unit_code: z.string(),
    }),
  ),
  server_time: z.string(),
});
/**
 * Create and edit body. `status` and `archived_at` are read-only and ignored, so a client may send back every field it
 * read; `archived_at` changes only through archive and unarchive.
 */
export const CycleInput = CycleData.extend({
  status: CycleStatus.optional().meta({ description: 'Read-only: ignored when sent back; worked out on every read' }),
  archived_at: z
    .string()
    .nullable()
    .optional()
    .meta({ description: 'Read-only: ignored when sent back; set by archive and cleared by unarchive' }),
}).strict();
export const CloseCycle = z.object({ client_uuid: z.uuid(), expected_version: z.number().int().positive(), reason: Text }).strict();
/** Archive and unarchive body (22 Dec 2026). */
export const ArchiveCycle = z.object({ client_uuid: z.uuid(), expected_version: z.number().int().positive() }).strict();
/** `archived` on the operation list (22 Dec 2026): include (the default, as before), exclude or only archived ones. */
export const ArchivedFilter = z.enum(['include', 'exclude', 'only']);
export const CloseImpact = z.object({
  cycle_id: z.uuid(),
  open: z.boolean(),
  programs: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      draft_pending: z.boolean().optional().meta({
        description:
          'Sakuna live test S7.11 (25 Dec 2026): an allowance change saved and not published; closing is refused with 409 RELIEF_ALLOWANCE_DRAFT_PENDING until it is published or undone',
      }),
      draft_cycle_id: z
        .uuid()
        .nullable()
        .optional()
        .meta({ description: 'The operation the unfinished draft names (another one: a move left half done)' }),
    }),
  ),
  incoming: z
    .array(z.object({ key: z.string(), label: z.string(), draft_version: z.number().int().positive() }))
    .optional()
    .meta({
      description:
        'Programs saved as moving into this operation whose move was not published: they give in another operation still. Finish with POST /staff/relief-programs/{program_key}/rules/move',
    }),
  approved: z.number().int().nonnegative().meta({
    description:
      "The operation's requests approved and not yet recorded as received: the approved group of GET /staff/relief-intakes, packs already released included (25 Dec 2026)",
  }),
  released: z.number().int().nonnegative().optional().meta({
    description: 'Of approved, those whose pack already left the warehouse and is not recorded as received (25 Dec 2026)',
  }),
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
