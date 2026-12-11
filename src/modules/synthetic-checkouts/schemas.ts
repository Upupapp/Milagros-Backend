import { z } from 'zod';
import { Placement } from '../evacuees/transitions.ts';
import { MemberIds, Aggregate } from '../evacuees/schemas.ts';
import { Counter, Source } from '../synthetic-arrivals/schemas.ts';
const id = z.uuid(),
  v = z.number().int().positive().safe(),
  n = z.number().int().nonnegative().safe(),
  hash = z.string().regex(/^[a-f0-9]{64}$/),
  row = { id, version: v, created_at: z.string(), updated_at: z.string() };
export const item = 'Synthetic checkout';
export const actions = [
  'View',
  'View checkout private',
  'Prepare checkout',
  'Observe checkout',
  'Execute checkout',
  'Recover checkout outcomes',
  'Close checkout commands',
] as const;
const Kind = z.enum(['checkout_draft_create', 'checkout_draft_edit', 'checkout_observe', 'checkout', 'checkout_fence']);
const PrivateDetail = z.object({ status: z.enum(['stated', 'unknown', 'refused']), detail: z.string().trim().min(1).max(2000) }).strict();
export const PolicyData = z
  .object({
    source_id: id,
    office_id: id,
    centre_id: id,
    purpose: z.literal('synthetic_selected_member_checkout'),
    qualification: z.literal('synthetic_only'),
    provenance: z.string().trim().min(1).max(500),
    effective: z.iso.datetime(),
    expires: z.iso.datetime(),
    revoked: z.boolean(),
    grants: z.array(z.object({ actor_user_id: id, acting_person_id: z.string().min(1) }).strict()).max(32),
    trust_revision: v,
  })
  .strict();
export const Policy = PolicyData.extend(row);
/** @public Used as `typeof <namespace>.CohortData` through a namespace import, which knip does not count. */
export const CohortData = z.object({ key: z.literal('singleton'), cohort_id: id, arrival_cohort_id: id, contract: z.literal('S06-C-1') });
export const Fields = z
  .object({
    aggregate_version: v,
    source_id: id,
    source_version: v,
    source_sha256: hash,
    counter_version: v,
    identity_fingerprint: hash,
    needs_revision: n,
    needs_sha256: hash,
    mapping_sha256: hash,
    policy_id: id,
    policy_version: v,
    policy_trust_revision: v,
    member_ids: MemberIds,
    source_placement: Placement,
    destination: PrivateDetail,
    follow_up: PrivateDetail,
  })
  .strict();
const Observation = z
  .object({
    id,
    expires_at: z.iso.datetime(),
    actor_user_id: id,
    acting_person_id: z.string(),
    purpose: z.literal('synthetic_checkout_departure'),
    selection_revision: v,
    aggregate_version: v,
    policy_trust_revision: v,
    manual_source: z.string().trim().min(1).max(2000),
  })
  .strict();
/** @public Used as `typeof <namespace>.DraftData` through a namespace import, which knip does not count. */
export const DraftData = Fields.extend({
  aggregate_id: id,
  actor_user_id: id,
  acting_person_id: z.string(),
  selection_revision: v,
  observation: Observation.nullable(),
  consumed_at: z.string().nullable(),
});
export const Draft = DraftData.extend(row);
const Result = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('checkout_draft'), draft: Draft }).strict(),
  z
    .object({
      kind: z.literal('checkout'),
      aggregate_version: v,
      counter: Counter,
      member_ids: MemberIds,
      source_placement: Placement,
      observation_id: id,
    })
    .strict(),
  z
    .object({
      kind: z.literal('checkout_fence'),
      target_uuid: id,
      target_kind: Kind,
      settlement: z.enum(['recorded', 'closed_without_execution']),
    })
    .strict(),
]);
export const Receipt = z
  .object({
    cohort_id: id,
    actor_user_id: id,
    acting_person_id: z.string(),
    client_uuid: id,
    aggregate_id: id,
    kind: Kind,
    state: z.enum(['recorded', 'closed_without_execution']),
    result: Result.nullable(),
    recorded_at: z.string(),
    definitive_no_execution: z.boolean(),
  })
  .strict();
/** @public Used as `typeof <namespace>.CommandData` through a namespace import, which knip does not count. */
export const CommandData = z
  .object({
    actor_user_id: id,
    acting_person_id: z.string(),
    client_uuid: id,
    aggregate_id: id,
    kind: Kind,
    digest: hash.nullable(),
    receipt: Receipt,
  })
  .strict();
export const Manifest = z
  .object({
    identity_fingerprint: hash,
    needs_revision: n,
    needs_sha256: hash,
    source: Source,
    mapping_sha256: hash,
    policy: Policy,
    counter_before: Counter,
    member_ids: MemberIds,
    source_placement: Placement,
    destination: PrivateDetail,
    follow_up: PrivateDetail,
  })
  .strict();
/** @public Used as `typeof <namespace>.EventData` through a namespace import, which knip does not count. */
export const EventData = z
  .object({
    actor_user_id: id,
    acting_person_id: z.string(),
    command_uuid: id,
    aggregate_id: id,
    source_id: id.nullable(),
    kind: Kind,
    input: Fields.nullable(),
    manifest: Manifest.nullable(),
    result_version: v.nullable(),
    counter_version: v.nullable(),
    present_delta: z.number().int().safe(),
  })
  .strict();
// This sidecar is the only checkout occupancy journal. Command events are NOT counted again.
/** @public Used as `typeof <namespace>.JournalData` through a namespace import, which knip does not count. */
export const JournalData = z
  .object({
    command_uuid: id,
    actor_user_id: id,
    aggregate_id: id,
    source_id: id,
    centre_id: id,
    room_id: id,
    member_ids: MemberIds,
    present_delta: z.number().int().negative().safe(),
    counter_before_version: v,
    counter_after_version: v,
    aggregate_after_version: v,
    manifest: Manifest,
  })
  .strict();
export const Journal = JournalData.extend(row);
const common = { cohort_id: id, client_uuid: id, aggregate_id: id };
export const Command = z.discriminatedUnion('kind', [
  z.object({ ...common, kind: z.literal('checkout_draft_create'), fields: Fields }).strict(),
  z.object({ ...common, kind: z.literal('checkout_draft_edit'), draft_id: id, expected_draft_version: v, fields: Fields }).strict(),
  z
    .object({
      ...common,
      kind: z.literal('checkout_observe'),
      draft_id: id,
      expected_draft_version: v,
      departure_observed: z.literal(true),
      manual_source: z.string().trim().min(1).max(2000),
    })
    .strict(),
  z.object({ ...common, kind: z.literal('checkout'), draft_id: id, expected_draft_version: v, expected_aggregate_version: v }).strict(),
  z.object({ ...common, kind: z.literal('checkout_fence'), target_uuid: id, target_kind: Kind }).strict(),
]);
export const boundary = {
  mode: 'synthetic_execution' as const,
  real_authority: 'unavailable' as const,
  physical_operations: 'unavailable' as const,
  contract: 'S06-C-1' as const,
};
export const Boundary = z.object({
  mode: z.literal('synthetic_execution'),
  real_authority: z.literal('unavailable'),
  physical_operations: z.literal('unavailable'),
  contract: z.literal('S06-C-1'),
});
export const Outcome = Boundary.extend({
  cohort_id: id,
  original: Receipt,
  current: z.object({
    aggregate_version: v,
    draft: Draft.nullable(),
    counter: Counter.nullable(),
    exit_applicable: z.boolean(),
    observation_current: z.boolean(),
    warnings: z.array(z.string()),
  }),
  server_time: z.string(),
});
export const FamilyView = Boundary.extend({
  cohort_id: id,
  aggregate: Aggregate,
  members: z.array(
    z.object({
      member_id: id,
      label: z.string(),
      mobility: z.enum(['none', 'required', 'unknown']),
      medical: z.enum(['none', 'required', 'unknown']),
      assisted: z.enum(['none', 'required', 'unknown']),
    }),
  ),
  identity_fingerprint: hash,
  needs_revision: n,
  needs_sha256: hash,
  sources: z.array(
    z.object({
      source: Source,
      source_sha256: hash,
      counter: Counter,
      mapping_sha256: hash,
      policy: Policy.nullable(),
      exit_applicable: z.boolean(),
      warnings: z.array(z.string()),
    }),
  ),
  server_time: z.string(),
});
export type FieldsType = z.infer<typeof Fields>;
export type ReceiptType = z.infer<typeof Receipt>;
export type CommandType = z.infer<typeof Command>;
