import { Config } from '../centre-config/schemas.ts';
import { z } from 'zod';
export const PURPOSE = 'synthetic_centre_administrative_review' as const;
export const actions = [
  'View',
  'View review private',
  'View review history',
  'Edit review provenance',
  'Prepare administrative review',
  'Submit administrative review',
  'Decide administrative review',
  'Revoke administrative review',
] as const;
export const item = 'Centre administrative review';
const uuid = z.uuid(),
  version = z.number().int().positive(),
  text = z.string().trim().min(1).max(2000),
  date = z.iso.datetime();
export const Boundary = z.object({
  synthetic: z.literal(true),
  real_policy: z.literal('unavailable'),
  operational_authority: z.literal('unavailable'),
  usable_capacity: z.null(),
  occupancy: z.null(),
  reservations: z.null(),
});
export const boundary = {
  synthetic: true as const,
  real_policy: 'unavailable' as const,
  operational_authority: 'unavailable' as const,
  usable_capacity: null,
  occupancy: null,
  reservations: null,
};
export const Designation = z.object({
  user_id: uuid,
  person_id: z.string(),
  role: z.enum(['preparer', 'reviewer', 'editor']),
  purpose: z.literal(PURPOSE),
  qualification_source: text,
  qualification_revision: text,
  effective: date,
  expires: date,
  revoked: z.boolean(),
});
export const TrustData = z.object({
  configuration_id: uuid,
  fixture_key: z.literal('S05-OP-I-SYNTHETIC-ONLY'),
  purpose: z.literal(PURPOSE),
  source: text,
  source_revision: text,
  effective: date,
  expires: date,
  revoked: z.boolean(),
  required_evidence_ids: z.array(uuid).min(1).max(50),
  require_originals: z.boolean(),
  designations: z.array(Designation).min(4).max(10),
});
const revision = z.object({ id: uuid, version });
export const Manifest = z.object({
  centre_id: uuid,
  profile_revision: version,
  profile_sha256: z.string(),
  configuration_snapshot: Config,
  configuration_id: uuid,
  configuration_version: version,
  dependency_revision: version,
  inventory_revision: version,
  proposal_policy_revision: version,
  proposal_status: z.string(),
  authority_policy: TrustData.extend({ id: uuid, version }),
  provenance: revision.extend({ source: z.string(), source_revision: z.string(), notes: z.string(), edited_by: uuid }).nullable(),
  input_authors: z.array(uuid),
  evidence: z.array(
    z.object({
      id: uuid,
      version,
      kind: z.string(),
      recorded_by: uuid,
      bindings: z.object({ profile_revision: version, inventory_revision: version, policy_revision: version }),
      original: z
        .object({
          file_id: uuid,
          mime: z.string(),
          size: z.number().int().positive(),
          sha256: z.string(),
          link_id: uuid,
          link_version: version,
          attach_event_id: uuid,
          uploaded_by: uuid,
        })
        .nullable(),
    }),
  ),
});
export const Key = z.object({ client_uuid: uuid }).strict();
export const Prepare = Key.extend({
  manifest: Manifest,
  predecessor_id: uuid.nullable(),
  expected_lineage_version: z.number().int().nonnegative(),
  reason: text,
}).strict();
export const Bound = Key.extend({ expected_version: version }).strict();
export const Recapture = Bound.extend({ manifest: Manifest }).strict();
export const Decide = Bound.extend({ outcome: z.enum(['administratively_approved', 'administratively_rejected']), reason: text }).strict();
export const Revoke = Bound.extend({ decision_id: uuid, reason: text }).strict();
export const Provenance = Key.extend({
  expected_version: z.number().int().nonnegative(),
  source: text,
  source_revision: text,
  notes: text,
}).strict();
export const Fence = Key.extend({ kind: z.enum(['provenance', 'prepare', 'recapture', 'submit', 'decide', 'revoke']) }).strict();
export const Receipt = z.object({
  client_uuid: uuid,
  configuration_id: uuid,
  kind: Fence.shape.kind,
  state: z.enum(['recorded', 'closed_without_execution']),
  resource_id: uuid.nullable(),
  resource_version: z.number().int().positive().nullable(),
  case_id: uuid.nullable(),
  recorded_at: date,
  definitive_no_execution: z.boolean(),
});
export const CaseData = z.object({
  configuration_id: uuid,
  centre_id: uuid,
  prepared_by: uuid,
  prepared_person_id: z.string(),
  state: z.enum(['draft', 'submitted', 'administratively_approved', 'administratively_rejected', 'revoked']),
  manifest: Manifest,
  predecessor_id: uuid.nullable(),
  captured_lineage_version: z.number().int().nonnegative(),
  reason: text,
  decision_id: uuid.nullable(),
  invalidated_at: date.nullable(),
  invalidation_reasons: z.array(z.string()),
});
export const Case = CaseData.extend({ id: uuid, version, created_at: date, updated_at: date });
export const DecisionData = z.object({
  case_id: uuid,
  configuration_id: uuid,
  case_version: version,
  actor_user_id: uuid,
  acting_person_id: z.string(),
  outcome: z.enum(['administratively_approved', 'administratively_rejected']),
  reason: text,
  recorded_at: date,
  manifest: Manifest,
  reviewer_profile_version: version,
  reviewer_grants: z.array(revision),
  reviewer_token_version: z.number().int(),
  reviewer_designation: Designation,
});
export const Decision = DecisionData.extend({ id: uuid, version, created_at: date, updated_at: date });
export const LineageData = z.object({ configuration_id: uuid, current_case_id: uuid.nullable() });
export const ProvenanceData = z.object({ configuration_id: uuid, source: text, source_revision: text, notes: text, edited_by: uuid });
export const CommandData = z.object({
  actor_user_id: uuid,
  acting_person_id: z.string(),
  client_uuid: uuid,
  configuration_id: uuid,
  kind: Fence.shape.kind,
  digest: z.string().nullable(),
  result: Receipt,
});
export const EventData = z.object({
  configuration_id: uuid,
  case_id: uuid.nullable(),
  actor_user_id: uuid,
  acting_person_id: z.string(),
  action: z.string(),
  reason: z.string(),
  snapshot: Case.nullable(),
  recorded_at: date,
});
export const Current = Boundary.extend({
  case: Case,
  decision: Decision.nullable(),
  lineage: z.object({ id: uuid, version, current_case_id: uuid.nullable() }).nullable(),
  applicability: z.object({ administratively_current: z.boolean(), reasons: z.array(z.string()), invalidated_at: date.nullable() }),
  current_manifest: Manifest.nullable(),
  comparison_available: z.boolean(),
  server_time: date,
});
