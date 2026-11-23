import { z } from 'zod';
import { Placement } from '../evacuees/transitions.ts';
export const item = 'Evacuation planning';
export const actions = ['View', 'View planning private', 'Compare evacuation plans'] as const;
export const Intent = z.enum(['arrival', 'reserve', 'depart', 'receive', 'cancel', 'checkout']);
const uuid = z.uuid(),
  version = z.number().int().positive(),
  count = z.number().int().nonnegative().safe(),
  period = z.iso.datetime().nullable();
export const Proof = z
  .object({
    purpose: z.enum([
      'synthetic_planning_capacity',
      'synthetic_planning_baseline',
      'synthetic_planning_eligibility',
      'synthetic_planning_receiver',
    ]),
    source: z.string().min(1).max(1000),
    source_revision: z.string().min(1).max(100),
    configured: z.boolean(),
    qualification: z.literal('synthetic_only'),
    effective: period,
    expires: period,
    revoked: z.boolean(),
  })
  .strict();
export const Counts = z.object({ present: count.nullable(), reserved: count.nullable() }).strict();
export const Room = z
  .object({
    room_id: uuid,
    limit: count.nullable(),
    accessible: z.boolean().nullable(),
    medical_support: z.boolean().nullable(),
    assisted_support: z.boolean().nullable(),
    baseline: Counts,
  })
  .strict();
export const Centre = z
  .object({
    centre_id: uuid,
    configuration_id: uuid,
    profile_revision: version,
    configuration_version: version,
    dependency_revision: version,
    limit: count.nullable(),
    baseline: Counts,
    rooms: z.array(Room).min(1).max(200),
  })
  .strict();
export const Mapping = z.object({ member_id: uuid, source: Placement.nullable(), destination: Placement.nullable() }).strict();
export const SourceData = z
  .object({
    fixture_key: z.literal('S05-S06-P-NEW-SYNTHETIC-ONLY'),
    unit: z.literal('people'),
    label: z.string().min(1).max(160),
    family_id: uuid,
    family_barangay_id: uuid,
    identity_fingerprint: z.string(),
    needs_revision: count,
    office_id: uuid,
    capacity: Proof,
    baseline_provenance: Proof,
    eligibility: Proof,
    centres: z.array(Centre).min(2).max(2),
    member_states: z
      .array(
        z.object({ member_id: uuid, state: z.enum(['not_present', 'present', 'in_transit']), placement: Placement.nullable() }).strict(),
      )
      .min(1)
      .max(31),
    receiver: z.object({ user_id: uuid, person_id: z.string(), centre_id: uuid, proof: Proof }).strict(),
    reservation: z
      .object({
        id: uuid,
        member_ids: z.array(uuid).min(1).max(31),
        source: Placement,
        destination: Placement,
        state: z.enum(['reserved', 'in_transit']),
        expires_at: z.iso.datetime(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export const Source = SourceData.extend({ id: uuid, version, created_at: z.string(), updated_at: z.string() });
export const Boundary = z.object({
  synthetic: z.literal(true),
  real_qualification: z.literal('unavailable'),
  physical_operations: z.literal('unavailable'),
  operational_authority: z.literal('unavailable'),
  persisted: z.literal(false),
});
export const boundary = {
  synthetic: true as const,
  real_qualification: 'unavailable' as const,
  physical_operations: 'unavailable' as const,
  operational_authority: 'unavailable' as const,
  persisted: false as const,
};
export const Compare = z
  .object({
    source_id: uuid,
    family_id: uuid,
    intent: Intent,
    mappings: z
      .array(Mapping)
      .min(1)
      .max(31)
      .refine((m) => new Set(m.map((x) => x.member_id)).size === m.length, 'Duplicate selected members'),
    expected_source_sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();
export const Selected = z.object({
  member_id: uuid,
  label: z.string(),
  mobility: z.enum(['unknown', 'none', 'required']),
  medical: z.enum(['unknown', 'none', 'required']),
  assisted: z.enum(['unknown', 'none', 'required']),
  current_state: z.enum(['not_present', 'present', 'in_transit', 'unknown']),
  mapping: Mapping,
});
export const Identity = z.object({
  source_id: uuid,
  source_version: version,
  source_sha256: z.string(),
  family_id: uuid,
  identity_kind: z.enum(['verified_account', 'manual_confirmation_required']),
  identity_fingerprint: z.string(),
  needs_revision: count,
  needs_row_version: count,
  needs_sha256: z.string().nullable(),
  canonical_centres: z.array(
    z.object({
      centre_id: uuid,
      configuration_id: uuid,
      profile_revision: version,
      configuration_version: version,
      dependency_revision: version,
      profile_sha256: z.string(),
      configuration_sha256: z.string(),
    }),
  ),
});
export const FamilyView = Boundary.extend({
  source: Source,
  identity: Identity,
  members: z.array(Selected.omit({ mapping: true })),
  server_time: z.string(),
});
export const Comparison = Boundary.extend({
  identity: Identity,
  intent: Intent,
  selected: z.array(Selected),
  source: Source,
  pass: z.boolean(),
  reasons: z.array(z.string()),
  warnings: z.array(z.string()),
  proposed: z
    .array(
      z.object({
        centre_id: uuid,
        present: count,
        reserved: count,
        rooms: z.array(z.object({ room_id: uuid, present: count, reserved: count })),
      }),
    )
    .nullable(),
  deltas: z.array(z.object({ placement: Placement, present: z.number().int(), reserved: z.number().int() })).nullable(),
  proposed_selected_state: z.string().nullable(),
  proposed_reservation_state: z.string().nullable(),
  selected_persons: count,
  selected_families: count,
  comparison_sha256: z.string(),
  server_time: z.string(),
});
export const Page = z.object({ limit: z.coerce.number().int().min(1).max(50).default(25), cursor: z.string().optional(), office_id: uuid });
