import { z } from 'zod';
import { Aggregate, FamilyDisplay, MemberIds } from '../evacuees/schemas.ts';
import { SourceBinding, CounterResult } from '../normal-arrival/schemas.ts';
import { Binding, Source, OwnStay } from '../normal-checkout/schemas.ts';
export const CONTRACT = 'S06-TRANSFER-1' as const;
const id = z.uuid(),
  v = z.number().int().positive().safe(),
  n = z.number().int().nonnegative().safe(),
  sha = z.string().regex(/^[a-f0-9]{64}$/),
  actor = z.object({ user_id: id, person_id: z.string() }),
  fact = z.enum(['yes', 'no', 'unknown']).nullable();
export const Phase = z.enum(['reserve', 'depart', 'receive', 'cancel']);
export const TransferState = z.enum(['reserved', 'in_transit', 'received', 'cancelled']);
export const Reason = z
  .object({
    code: z.enum([
      'ACTUAL_ACTOR_REQUIRED',
      'PERMISSION_REQUIRED',
      'SCOPE_REQUIRED',
      'RECEIVING_ASSIGNMENT_REQUIRED',
      'IDENTITY_CHANGED',
      'SOURCE_STAY_CHANGED',
      'ONE_SOURCE_ROOM_REQUIRED',
      'DIFFERENT_CENTRE_REQUIRED',
      'MEMBER_TRANSFER_LOCKED',
      'TRANSFER_STATE_CHANGED',
      'DESTINATION_UNAVAILABLE',
      'CAPACITY_UNAVAILABLE',
      'SUPPORT_UNAVAILABLE',
      'COUNTER_CHANGED',
      'POPULATION_RECONCILIATION_REQUIRED',
      'DRAFT_CHANGED',
      'CONFIRMATION_REQUIRED',
      'CONFIRMATION_EXPIRED',
      'DEPENDENCY_UNAVAILABLE',
    ]),
    source: z.enum(['actor', 'scope', 'identity', 'stay', 'transfer', 'destination', 'population', 'counter', 'draft', 'dependency']),
    detail: z.string(),
  })
  .strict();
const Capability = z.object({ allowed: z.boolean(), reasons: z.array(Reason) }),
  Authority = z.object({ status: z.enum(['available', 'needs_reconciliation', 'unavailable']), reasons: z.array(Reason) });
export const Destination = z
  .object({
    centre_id: id,
    room_id: id,
    centre_label: z.string().min(1),
    room_label: z.string().min(1),
    label_source: z.enum(['current_lookup', 'recorded_snapshot']),
  })
  .strict();
const Selected = z.object({
  aggregate_id: id,
  aggregate_version: v,
  family_id: id,
  identity_fingerprint: sha,
  needs_revision: n,
  stay_fingerprint: sha,
  member_ids: MemberIds,
  source: Source,
  destination: Destination,
  sources: z.array(Binding).min(1).max(100),
});
export const Selection = z.discriminatedUnion('phase', [
  Selected.extend({
    phase: z.literal('reserve'),
    transfer_id: z.null(),
    transfer_state: z.null(),
    transfer_fingerprint: z.null(),
    destination_authority: SourceBinding,
  }).strict(),
  Selected.extend({
    phase: z.literal('receive'),
    transfer_id: id,
    transfer_state: z.literal('in_transit'),
    transfer_fingerprint: sha,
    destination_authority: SourceBinding,
  }).strict(),
  Selected.extend({
    phase: z.literal('depart'),
    transfer_id: id,
    transfer_state: z.literal('reserved'),
    transfer_fingerprint: sha,
    destination_authority: z.null(),
  }).strict(),
  Selected.extend({
    phase: z.literal('cancel'),
    transfer_id: id,
    transfer_state: z.literal('reserved'),
    transfer_fingerprint: sha,
    destination_authority: z.null(),
  }).strict(),
]);
const CounterRead = z.discriminatedUnion('status', [
  z.object({
    centre_id: id,
    status: z.literal('current'),
    binding: Binding,
    result: CounterResult,
    reasons: z.tuple([]),
    checked_at: z.string(),
  }),
  z.object({
    centre_id: id,
    status: z.literal('unavailable'),
    binding: z.null(),
    result: z.null(),
    reasons: z.array(Reason).min(1),
    checked_at: z.string(),
  }),
]);
const counters = { counters: z.array(CounterResult), counter_reads: z.array(CounterRead), counters_complete: z.boolean() };
export const TransferView = z.object({
  id,
  family_id: id,
  member_ids: MemberIds,
  state: TransferState,
  source: Source,
  destination: Destination,
  capabilities: z.object({ depart: Capability, receive: Capability, cancel: Capability }),
});
export const Draft = z.object({
  id,
  version: v,
  aggregate_id: id,
  actor_user_id: id,
  purpose: z.enum(['departure', 'receipt']),
  aggregate_version: v,
  selection_revision: v,
  selection: Selection,
  selection_hash: sha,
  confirmation: z.object({ token_id: id, expires_at: z.string() }).nullable(),
  consumed_at: z.string().nullable(),
});
export const Current = z.object({
  contract: z.literal(CONTRACT),
  actor,
  aggregate: Aggregate,
  display: FamilyDisplay,
  transfers: z.array(TransferView),
  drafts: z.array(Draft),
  draft_conflicts: z.array(z.object({ draft_id: id, draft_version: v, reason: z.literal('EXTERNAL_CHANGE') })),
  authority: Authority,
  capabilities: z.object({ reserve: Capability }),
  server_time: z.string(),
  ...counters,
});
export const Context = z.object({
  contract: z.literal(CONTRACT),
  actor,
  office_ids: z.array(id).nullable(),
  receiving_centre_ids: z.array(id),
  receiving_centres: z.array(z.object({ id, label: z.string().min(1) })),
  capabilities: z.object({ view: Capability, reserve: Capability, depart: Capability, receive: Capability, cancel: Capability }),
  server_time: z.string(),
});
const RoomOption = z.object({
  room_id: id,
  label: z.string(),
  available: z.boolean(),
  reasons: z.array(Reason),
  ready: fact,
  accessible: fact,
  medical: fact,
  assisted: fact,
  person_limit: n.nullable(),
  present: n.nullable(),
  reserved: n.nullable(),
  present_families: n.nullable(),
  reserved_families: n.nullable(),
  selection: Selection.nullable(),
  selection_hash: sha.nullable(),
});
export const Options = z.object({
  contract: z.literal(CONTRACT),
  aggregate_id: id,
  aggregate_version: v,
  phase: Phase,
  member_ids: z.array(id),
  source: Source.nullable(),
  authority: Authority,
  items: z.array(
    z.object({
      centre_id: id,
      label: z.string(),
      available: z.boolean(),
      reasons: z.array(Reason),
      person_limit: n.nullable(),
      counts: CounterResult.shape.counts.nullable(),
      rooms: z.array(RoomOption),
    }),
  ),
  selection: Selection.nullable(),
  selection_hash: sha.nullable(),
  next_cursor: z.string().nullable(),
  complete_page: z.literal(true),
  server_time: z.string(),
  ...counters,
});
export const Key = z.object({ contract: z.literal(CONTRACT), client_uuid: id, attempt_id: id }).strict();
export const ReserveBody = Key.extend({
  aggregate_id: id,
  expected_version: v,
  transfer_id: id,
  selection: Selection.options[0],
  selection_hash: sha,
}).strict();
export const DraftBody = Key.extend({
  aggregate_id: id,
  expected_version: v,
  draft_id: id.nullable(),
  expected_draft_version: n,
  selection: z.discriminatedUnion('phase', [Selection.options[1], Selection.options[2]]),
  selection_hash: sha,
}).strict();
export const ConfirmBody = Key.extend({
  aggregate_id: id,
  draft_id: id,
  expected_draft_version: v,
  selection_hash: sha,
  physical_confirmed: z.literal(true),
  manual_source: z.string().trim().min(1).max(2000),
}).strict();
export const PhysicalBody = Key.extend({
  aggregate_id: id,
  expected_version: v,
  transfer_id: id,
  draft_id: id,
  expected_draft_version: v,
  confirmation_id: id,
  selection_hash: sha,
}).strict();
export const CancelBody = Key.extend({
  aggregate_id: id,
  expected_version: v,
  transfer_id: id,
  selection: Selection.options[3],
  selection_hash: sha,
}).strict();
export const Kind = z.enum(['draft', 'confirm', 'reserve', 'depart', 'receive', 'cancel']);
export const Original = z.object({
  namespace: z.literal(CONTRACT),
  client_uuid: id,
  attempt_id: id,
  kind: Kind,
  actor_user_id: id,
  acting_person_id: z.string(),
  aggregate_id: id,
  aggregate_version: v,
  family_id: id,
  office_id: id,
  transfer_id: id,
  transfer_state: TransferState,
  draft_id: id.nullable(),
  draft_version: n,
  confirmation_id: id.nullable(),
  selection: Selection,
  selection_hash: sha,
  counter_results: z.array(CounterResult),
  recorded_at: z.string(),
});
export const Outcome = z.object({ original: Original, current: Current });
export const RejectionProof = z.object({
  namespace: z.literal(CONTRACT),
  client_uuid: id,
  attempt_id: id,
  kind: Kind,
  actor_user_id: id,
  acting_person_id: z.string(),
  request_hash: sha,
  invocation: z.literal('rejected_no_commit'),
  original_uuid: z.literal('not_resolved_by_this_proof'),
  first_dispatch_only: z.literal(true),
});
export const InboxQuery = z
  .object({
    contract: z.literal(CONTRACT),
    centre_id: id,
    state: z.enum(['reserved', 'in_transit']).optional(),
    limit: z.coerce.number().int().min(1).max(20).default(10),
    cursor: z.string().max(2000).optional(),
  })
  .strict();
export const Inbox = z.object({
  contract: z.literal(CONTRACT),
  actor,
  centre_id: id,
  items: z.array(z.object({ aggregate_id: id, aggregate_version: v, family_id: id, display: FamilyDisplay, transfer: TransferView })),
  restricted_incoming: z
    .object({ families: n, transfers: n })
    .describe(
      'Incoming transfers to this centre held by families outside your office or barangay scope, across all pages: counted, never listed or identified',
    ),
  next_cursor: z.string().nullable(),
  complete_page: z.literal(true),
  server_time: z.string(),
});
const HistoricalCentre = z.object({ id, label: z.string().min(1), label_source: z.enum(['current_lookup', 'recorded_snapshot']) });
const SafeTransfer = z.object({ id, member_ids: MemberIds, state: TransferState, source: HistoricalCentre, destination: HistoricalCentre });
const Event = z.object({
  id,
  version: v,
  recorded_at: z.string(),
  member_ids: MemberIds,
  kind: z.enum(['transfer_reserved', 'transfer_departed', 'transfer_received', 'transfer_cancelled']),
  transfer_id: id,
  source: HistoricalCentre,
  destination: HistoricalCentre,
});
export const OwnStay3 = OwnStay.extend({
  contract: z.literal('S06-OWN-STAY-3'),
  transfers: z.array(SafeTransfer),
  history: z.array(z.union([OwnStay.shape.history.element, Event])),
});
export type SelectionType = z.infer<typeof Selection>;
export type OriginalType = z.infer<typeof Original>;
export type ReasonType = z.infer<typeof Reason>;
export type PhaseType = z.infer<typeof Phase>;
export type ContextType = z.infer<typeof Context>;
