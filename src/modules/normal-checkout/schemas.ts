import { z } from 'zod';
import { Aggregate, FamilyDisplay, MemberIds } from '../evacuees/schemas.ts';
import { CounterResult, RejectionProof as ArrivalProof } from '../normal-arrival/schemas.ts';
const id = z.uuid(),
  v = z.number().int().positive().safe(),
  n = z.number().int().nonnegative().safe(),
  sha = z.string().regex(/^[a-f0-9]{64}$/),
  text = z
    .string()
    .min(1)
    .refine((s) => s.trim() === s && [...s].length <= 2000);
export const CONTRACT = 'S06-CHECKOUT-1' as const;
const Note = z.discriminatedUnion('status', [
  z.object({ status: z.literal('recorded'), detail: text }).strict(),
  z.object({ status: z.literal('not_known_or_not_provided'), detail: z.null() }).strict(),
]);
export const Departure = z.object({ reported_destination: Note, follow_up_note: Note }).strict();
export const Reason = z
  .object({
    code: z.enum([
      'ACTUAL_ACTOR_REQUIRED',
      'PERMISSION_REQUIRED',
      'EXIT_SCOPE_REQUIRED',
      'IDENTITY_CHANGED',
      'SOURCE_STAY_CHANGED',
      'MEMBER_NOT_PRESENT',
      'MEMBER_TRANSFER_LOCKED',
      'ONE_SOURCE_ROOM_REQUIRED',
      'COUNTER_CHANGED',
      'POPULATION_RECONCILIATION_REQUIRED',
      'RECORDED_SOURCE_UNRESOLVED',
      'DRAFT_CHANGED',
      'CONFIRMATION_REQUIRED',
      'CONFIRMATION_EXPIRED',
      'DEPENDENCY_UNAVAILABLE',
    ]),
    source: z.enum(['actor', 'identity', 'stay', 'population', 'counter', 'scope', 'dependency']),
    detail: z.string(),
  })
  .strict();
const Authority = z.object({ status: z.enum(['available', 'needs_reconciliation', 'unavailable']), reasons: z.array(Reason) });
export const Source = z
  .object({
    centre_id: id,
    room_id: id,
    centre_label: z.string().min(1),
    room_label: z.string().min(1),
    label_source: z.enum(['recorded_snapshot', 'current_lookup']),
    inventory_status: z.enum(['current', 'archived', 'unresolved']),
    readonly: z.literal(true),
  })
  .strict();
export const Binding = z
  .object({ centre_id: id, counter_id: id, opening_generation: v, counter_version: v, population_hash: sha })
  .strict();
export const Selection = z
  .object({
    aggregate_id: id,
    aggregate_version: v,
    family_id: id,
    identity_fingerprint: sha,
    stay_fingerprint: sha,
    member_ids: MemberIds,
    source: Source,
    sources: z.array(Binding).min(1).max(100),
  })
  .strict();
// Live test D6.8 (25 Dec 2026): `result.counts.rooms` gives room ids only, and it is hashed and saved with the approval.
// Only when asked for (`room_names=true`): the portal refuses a counter read with a key it doesn't know.
const RoomNames = z
  .array(z.object({ room_id: id, name: z.string() }))
  .optional()
  .meta({
    description:
      'The name of every room in `result.counts.rooms`, in the same order, whether or not this family is in it. Only with `room_names=true`.',
  });
const CounterRead = z.discriminatedUnion('status', [
  z.object({
    centre_id: id,
    centre_label: z.string().nullable().optional().meta({
      description: "The center's current name (E2E 10 Dec 2026, flow 06), so the departure page can name it; null if it cannot be read.",
    }),
    status: z.literal('current'),
    binding: Binding,
    result: CounterResult,
    room_names: RoomNames,
    reasons: z.tuple([]),
    checked_at: z.string(),
  }),
  z.object({
    centre_id: id,
    centre_label: z.string().nullable().optional().meta({
      description: "The center's current name (E2E 10 Dec 2026, flow 06), so the departure page can name it; null if it cannot be read.",
    }),
    status: z.literal('unavailable'),
    binding: z.null(),
    result: z.null(),
    reasons: z.array(Reason).min(1),
    checked_at: z.string(),
  }),
]);
const counters = { counters: z.array(CounterResult), counter_reads: z.array(CounterRead), counters_complete: z.boolean() };
const Draft = z.object({
  id,
  version: v,
  aggregate_id: id,
  actor_user_id: id,
  purpose: z.literal('checkout'),
  aggregate_version: v,
  selection_revision: v,
  selection: Selection,
  departure: Departure,
  selection_hash: sha,
  confirmation: z.object({ token_id: id, expires_at: z.string() }).nullable(),
  consumed_at: z.string().nullable(),
});
export const Current = z.object({
  contract: z.literal(CONTRACT),
  actor: z.object({ user_id: id, person_id: z.string() }),
  aggregate: Aggregate,
  display: FamilyDisplay,
  drafts: z.array(Draft),
  draft_conflicts: z.array(z.object({ draft_id: id, draft_version: v, reason: z.literal('EXTERNAL_CHANGE') })),
  authority: Authority,
  capabilities: z.object({ checkout: z.boolean(), transfer: z.literal(false) }),
  server_time: z.string(),
  ...counters,
});
export const Options = z.object({
  contract: z.literal(CONTRACT),
  aggregate_id: id,
  aggregate_version: v,
  member_ids: MemberIds,
  source: Source.nullable(),
  authority: Authority,
  selection: Selection.nullable(),
  complete: z.literal(true),
  server_time: z.string(),
  ...counters,
});
export const Original = z.object({
  namespace: z.literal(CONTRACT),
  client_uuid: id,
  attempt_id: id,
  kind: z.enum(['draft', 'confirm', 'checkout']),
  actor_user_id: id,
  acting_person_id: z.string(),
  aggregate_id: id,
  aggregate_version: v,
  family_id: id,
  office_id: id,
  draft_id: id,
  draft_version: v,
  confirmation_id: id.nullable(),
  selection: Selection,
  departure: Departure,
  selection_hash: sha,
  counter_results: z.array(CounterResult),
  recorded_at: z.string(),
});
export const Outcome = z.object({ original: Original, current: Current });
const Key = z.object({ contract: z.literal(CONTRACT), client_uuid: id, attempt_id: id }).strict();
export const SaveBody = Key.extend({
  aggregate_id: id,
  expected_version: v,
  draft_id: id.nullable(),
  expected_draft_version: n,
  selection: Selection,
  departure: Departure,
}).strict();
export const ConfirmBody = Key.extend({
  aggregate_id: id,
  draft_id: id,
  expected_draft_version: v,
  selection_hash: sha,
  physical_confirmed: z.literal(true),
  manual_source: text,
}).strict();
export const ExecuteBody = Key.extend({
  aggregate_id: id,
  expected_version: v,
  draft_id: id,
  expected_draft_version: v,
  confirmation_id: id,
  selection_hash: sha,
}).strict();
export const RejectionProof = ArrivalProof.extend({ namespace: z.literal(CONTRACT), kind: Original.shape.kind });
export const OwnStay = z.object({
  contract: z.literal('S06-OWN-STAY-2'),
  freshness: z.literal('server_rechecked'),
  server_as_of: z.string(),
  family_id: id,
  version: n,
  availability: z.literal('available'),
  registered: z.boolean(),
  membership_complete: z.literal(true),
  canonical_member_count: n,
  history_complete: z.literal(true),
  members: z.array(
    z.object({
      member_id: id,
      display_name: z.string(),
      record_present: z.boolean(),
      recorded_state: z.enum(['present', 'in_transit', 'departed']).nullable(),
      centre: z.object({ id, label: z.string() }).nullable(),
    }),
  ),
  history: z.array(
    z.object({
      id,
      version: v,
      kind: z.enum(['arrive', 'checkout']),
      recorded_at: z.string(),
      member_ids: MemberIds,
      centre: z.object({ id, label: z.string() }),
      centre_role: z.enum(['arrival_centre', 'checked_out_from']),
      centre_label_source: z.enum(['current_lookup', 'recorded_snapshot']),
    }),
  ),
});
export type SelectionType = z.infer<typeof Selection>;
export type DepartureType = z.infer<typeof Departure>;
export type OriginalType = z.infer<typeof Original>;
export type ReasonType = z.infer<typeof Reason>;
export type RejectionType = z.infer<typeof RejectionProof>;
