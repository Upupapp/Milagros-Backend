import { z } from 'zod';
import { Placement } from '../evacuees/transitions.ts';
import { MemberIds } from '../evacuees/schemas.ts';
export const item = 'Synthetic arrival';
export const actions = [
  'View',
  'View arrival private',
  'Prepare arrival',
  'Confirm arrival',
  'Execute arrival',
  'Recover arrival outcomes',
  'Close arrival commands',
] as const;
const id = z.uuid(),
  v = z.number().int().positive().safe(),
  n = z.number().int().nonnegative().safe(),
  sha = z.string().regex(/^[a-f0-9]{64}$/),
  row = { id, version: v, created_at: z.string(), updated_at: z.string() };
export const Kind = z.enum(['draft_create', 'draft_edit', 'confirm', 'arrive', 'fence']);
export const Proof = z
  .object({
    purpose: z.enum(['synthetic_arrival_capacity', 'synthetic_arrival_eligibility', 'synthetic_arrival_baseline']),
    qualification: z.literal('synthetic_only'),
    source: z.string().min(1).max(500),
    revision: z.string().min(1).max(100),
    effective: z.iso.datetime(),
    expires: z.iso.datetime(),
    revoked: z.boolean(),
  })
  .strict();
export const Room = z
  .object({
    room_id: id,
    limit: n.nullable(),
    mobility: z.boolean().nullable(),
    medical: z.boolean().nullable(),
    assisted: z.boolean().nullable(),
  })
  .strict();
export const SourceData = z
  .object({
    fixture_key: z.literal('S06-A-NEW-SYNTHETIC-ONLY'),
    unit: z.literal('people'),
    office_id: id,
    centre_id: id,
    configuration_id: id,
    profile_revision: v,
    configuration_version: v,
    dependency_revision: v,
    profile_sha256: sha,
    configuration_sha256: sha,
    limit: n.nullable(),
    rooms: z.array(Room).min(1).max(200),
    capacity: Proof,
    eligibility: Proof,
    baseline: Proof,
  })
  .strict();
export const Source = SourceData.extend(row);
export const CounterData = z.object({
  source_id: id,
  centre_id: id,
  present: n,
  present_families: n,
  reserved: z.literal(0),
  rooms: z.array(z.object({ room_id: id, present: n, present_families: n, reserved: z.literal(0) })),
  baseline: z.literal('new_synthetic_zero_reconciled'),
});
export const Counter = CounterData.extend(row);
export const Fields = z
  .object({
    aggregate_version: v,
    source_id: id,
    source_version: v,
    source_sha256: sha,
    counter_version: v,
    identity_fingerprint: sha,
    needs_revision: n,
    member_ids: MemberIds,
    placement: Placement,
  })
  .strict();
export const DraftData = Fields.extend({
  aggregate_id: id,
  actor_user_id: id,
  selection_revision: v,
  needs_sha256: sha,
  confirmation: z
    .object({ id, expires_at: z.iso.datetime(), selection_revision: v, aggregate_version: v, manual_source: z.string().min(1).max(2000) })
    .nullable(),
  consumed_at: z.string().nullable(),
});
export const Draft = DraftData.extend(row);
export const Result = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('draft'), draft: Draft }),
  z.object({
    kind: z.literal('arrival'),
    aggregate_version: v,
    counter: Counter,
    member_ids: MemberIds,
    placement: Placement,
    confirmation_id: id,
  }),
  z.object({ kind: z.literal('fence'), target_uuid: id, target_kind: Kind, settlement: z.enum(['recorded', 'closed_without_execution']) }),
]);
export const Receipt = z.object({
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
});
export const CommandData = z.object({
  actor_user_id: id,
  acting_person_id: z.string(),
  client_uuid: id,
  aggregate_id: id,
  kind: Kind,
  digest: sha.nullable(),
  receipt: Receipt,
});
export const CohortData = z.object({ key: z.literal('singleton'), cohort_id: id, contract: z.literal('S06-A-1') });
export const Manifest = z.object({
  identity_fingerprint: sha,
  needs_revision: n,
  needs_sha256: sha,
  source: Source,
  counter_before: Counter,
  selected: z.array(
    z.object({
      member_id: id,
      placement: Placement,
      needs: z.object({
        mobility: z.enum(['none', 'required']),
        medical: z.enum(['none', 'required']),
        assisted: z.enum(['none', 'required']),
      }),
    }),
  ),
});
export const EventData = z.object({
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
});
const common = { cohort_id: id, client_uuid: id, aggregate_id: id };
export const Command = z.discriminatedUnion('kind', [
  z.object({ ...common, kind: z.literal('draft_create'), fields: Fields }).strict(),
  z.object({ ...common, kind: z.literal('draft_edit'), draft_id: id, expected_draft_version: v, fields: Fields }).strict(),
  z
    .object({
      ...common,
      kind: z.literal('confirm'),
      draft_id: id,
      expected_draft_version: v,
      physical_confirmed: z.literal(true),
      manual_source: z.string().trim().min(1).max(2000),
    })
    .strict(),
  z.object({ ...common, kind: z.literal('arrive'), draft_id: id, expected_draft_version: v, expected_aggregate_version: v }).strict(),
  z.object({ ...common, kind: z.literal('fence'), target_uuid: id, target_kind: Kind }).strict(),
]);
export const boundary = {
  mode: 'synthetic_execution' as const,
  real_authority: 'unavailable' as const,
  physical_operations: 'unavailable' as const,
  contract: 'S06-A-1' as const,
};
export const Boundary = z.object({
  mode: z.literal('synthetic_execution'),
  real_authority: z.literal('unavailable'),
  physical_operations: z.literal('unavailable'),
  contract: z.literal('S06-A-1'),
});
export const Outcome = Boundary.extend({
  cohort_id: id,
  original: Receipt,
  current: z.object({
    aggregate_version: v,
    draft: Draft.nullable(),
    counter: Counter.nullable(),
    source_current: z.boolean(),
    confirmation_current: z.boolean(),
  }),
  server_time: z.string(),
});
export type SourceType = z.infer<typeof Source>;
export type FieldsType = z.infer<typeof Fields>;
export type ReceiptType = z.infer<typeof Receipt>;
export type CommandType = z.infer<typeof Command>;
