import { z } from 'zod';
import { Aggregate, FamilyDisplay, MemberIds } from '../evacuees/schemas.ts';
import { Placement } from '../evacuees/transitions.ts';
import { Counts, Row, Fact } from '../centre-readiness/schemas.ts';
const id = z.uuid(),
  v = z.number().int().positive().safe(),
  n = z.number().int().nonnegative().safe(),
  sha = z.string().regex(/^[a-f0-9]{64}$/);
export const CONTRACT = 'S06-ARRIVAL-1' as const;
export const SourceBinding = z
  .object({
    centre_id: id,
    configuration_id: id,
    profile_revision: v,
    configuration_version: v,
    inventory_revision: v,
    dependency_revision: v,
    policy_revision: v,
    declaration_id: id,
    declaration_version: v,
    material_version: v,
    decision_id: id,
    source_hash: sha,
    opening_generation: v,
    counter_id: id,
    counter_version: v,
    population_hash: sha,
  })
  .strict();
export const Selection = z
  .object({
    aggregate_id: id,
    aggregate_version: v,
    family_id: id,
    family_barangay_id: id,
    identity_fingerprint: sha,
    needs_revision: n,
    member_ids: MemberIds,
    members: z
      .array(z.object({ member_id: id, label: z.string() }).strict())
      .min(1)
      .max(31),
    placement: Placement,
    centre_label: z.string(),
    room_label: z.string(),
    sources: z.array(SourceBinding).min(1).max(100),
  })
  .strict();
export const DraftView = z.object({
  ...Row,
  aggregate_id: id,
  actor_user_id: id,
  purpose: z.literal('arrival'),
  member_ids: MemberIds,
  placement: Placement,
  aggregate_version: v,
  selection_revision: v,
  confirmation: z.object({ token_id: id, expires_at: z.string() }).nullable(),
  consumed_at: z.string().nullable(),
  selection: Selection,
  selection_hash: sha,
});
export const CounterResult = z.object({ centre_id: id, opening_generation: v, counter_version: v, counts: Counts });
export const Current = z.object({
  contract: z.literal(CONTRACT),
  actor: z.object({ user_id: id, person_id: z.string() }),
  aggregate: Aggregate,
  display: FamilyDisplay,
  drafts: z.array(DraftView),
  draft_conflicts: z.array(z.object({ draft_id: id, draft_version: v, reason: z.literal('EXTERNAL_CHANGE') })),
  counters: z.array(CounterResult),
  authority: z.object({ available: z.boolean(), reasons: z.array(z.string()) }),
  capabilities: z.object({ arrival: z.boolean(), transfer: z.literal(false), checkout: z.literal(false) }),
  server_time: z.string(),
});
export const Original = z.object({
  namespace: z.literal(CONTRACT),
  client_uuid: id,
  attempt_id: id,
  kind: z.enum(['registry', 'draft', 'confirm', 'arrive']),
  actor_user_id: id,
  acting_person_id: z.string(),
  aggregate_id: id,
  aggregate_version: v,
  family_id: id,
  office_id: id,
  draft_id: id.nullable(),
  draft_version: n,
  confirmation_id: id.nullable(),
  selection: Selection.nullable(),
  selection_hash: sha.nullable(),
  counter_results: z.array(CounterResult),
  recorded_at: z.string(),
});
export const Outcome = z.object({ original: Original, current: Current });
const Key = z.object({ contract: z.literal(CONTRACT), client_uuid: id, attempt_id: id }).strict();
export const RegistryBody = Key.extend({ family_id: id, office_id: id }).strict();
export const SaveBody = Key.extend({
  aggregate_id: id,
  expected_version: v,
  draft_id: id.nullable(),
  expected_draft_version: n,
  selection: Selection,
}).strict();
export const ConfirmBody = Key.extend({
  aggregate_id: id,
  draft_id: id,
  expected_draft_version: v,
  selection_hash: sha,
  physical_confirmed: z.literal(true),
  manual_source: z
    .string()
    .min(1)
    .max(2000)
    .refine((s) => s.trim().length > 0),
}).strict();
export const ArriveBody = Key.extend({
  aggregate_id: id,
  expected_version: v,
  draft_id: id,
  expected_draft_version: v,
  confirmation_id: id,
  selection_hash: sha,
}).strict();
export const OptionsQuery = z.object({
  member_ids: z.string().min(1).max(1200),
  limit: z.coerce.number().int().min(1).max(20).default(10),
  cursor: z.string().max(2000).optional(),
});
export const Options = z.object({
  contract: z.literal(CONTRACT),
  aggregate_id: id,
  aggregate_version: v,
  identity_fingerprint: sha,
  needs_revision: n,
  selected_needs: z.array(
    z.object({
      member_id: id,
      mobility: z.enum(['unknown', 'none', 'required']),
      medical: z.enum(['unknown', 'none', 'required']),
      assisted: z.enum(['unknown', 'none', 'required']),
    }),
  ),
  members: FamilyDisplay.shape.members,
  items: z.array(
    z.object({
      centre_id: id,
      label: z.string(),
      available: z.boolean(),
      reasons: z.array(z.string()),
      person_limit: n.nullable(),
      counts: Counts.nullable(),
      rooms: z.array(
        z.object({
          room_id: id,
          label: z.string(),
          ready: Fact.nullable(),
          accessible: Fact.nullable(),
          medical: Fact.nullable(),
          assisted: Fact.nullable(),
          available: z.boolean(),
          reasons: z.array(z.string()),
          person_limit: n.nullable(),
          present: n.nullable(),
          reserved: n.nullable(),
          present_families: n.nullable(),
          reserved_families: n.nullable(),
          selection: Selection.nullable(),
          selection_hash: sha.nullable(),
        }),
      ),
    }),
  ),
  next_cursor: z.string().nullable(),
  complete_page: z.literal(true),
  server_time: z.string(),
});
export const RejectionProof = z.object({
  namespace: z.literal(CONTRACT),
  client_uuid: id,
  attempt_id: id,
  kind: Original.shape.kind,
  actor_user_id: id,
  acting_person_id: z.string(),
  request_hash: sha,
  invocation: z.literal('rejected_no_commit'),
  original_uuid: z.literal('not_resolved_by_this_proof'),
  first_dispatch_only: z.literal(true),
});
const CentreLabel = z.object({ id, label: z.string().min(1) });
export const OwnStatus = z.object({
  contract: z.literal('S06-OWN-ARRIVAL-1'),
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
      centre: CentreLabel.nullable(),
    }),
  ),
  history: z.array(
    z.object({
      id,
      version: v,
      kind: z.literal('arrive'),
      recorded_at: z.string(),
      member_ids: z.array(id),
      centre: CentreLabel,
      centre_label_source: z.literal('current_lookup'),
    }),
  ),
});
export type SelectionType = z.infer<typeof Selection>;
export type OriginalType = z.infer<typeof Original>;
export type RejectionType = z.infer<typeof RejectionProof>;
