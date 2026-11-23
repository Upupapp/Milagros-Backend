import { z } from 'zod';
const id = z.uuid(),
  v = z.number().int().positive(),
  n = z.number().int().nonnegative(),
  stamp = z.iso.datetime({ offset: true });
export const SourceContract = z.enum(['S06-ARRIVAL-1', 'S06-TRANSFER-1']);
export const Event = z.object({ id, version: v, label: z.string() });
const Member = z.object({ member_id: id, display_name: z.string() });
export const Movement = z.object({
  availability: z.enum(['available', 'unavailable']),
  as_of: stamp,
  members: z.array(
    z.object({
      member_id: id,
      state: z.enum(['present', 'in_transit', 'departed', 'unknown']),
      centre_label: z.string().nullable(),
      room_label: z.string().nullable(),
    }),
  ),
});
export const SourceSummary = z.object({
  contract: SourceContract,
  kind: z.enum(['arrive', 'receive']),
  original_command_uuid: id,
  recorded_at: stamp,
  centre_label: z.string(),
  room_label: z.string(),
  recorder_label: z.string(),
});
export const Anchor = z.object({
  history_id: id,
  response_revision: v,
  people: v,
  occurred_at: stamp,
  recorded_at: stamp,
  event: Event.nullable(),
});
export const ConfirmAdmission = z
  .object({
    client_uuid: id,
    expected_version: v,
    expected_link_revision: n,
    transport_history_id: id,
    family_id: id,
    aggregate_id: id,
    member_ids: z
      .array(id)
      .min(1)
      .max(31)
      .refine((a) => new Set(a).size === a.length),
    source_contract: SourceContract,
    original_command_uuid: id,
    event_association_source: z.string().trim().min(1).max(2000),
    correction_reason: z.string().trim().max(2000),
    selection_attested: z.literal(true),
  })
  .strict();
export const AdmissionQuery = z.union([
  z.object({}).strict(),
  z.object({ mode: z.literal('source_preview'), source_contract: SourceContract, original_command_uuid: id }).strict(),
]);
export const LinkData = z.object({
  incident_id: id,
  revision: v,
  transport_history_id: id,
  anchor_hash: z.string(),
  family_id: id,
  aggregate_id: id,
  member_ids: z.array(id),
  identity_fingerprint: z.string(),
  source: SourceSummary,
  source_actor_user_id: id,
  source_acting_person_id: z.string(),
  source_hash: z.string(),
  source_centre_ids: z.array(id),
  destination_centre_id: id,
  destination_room_id: id,
  office_id: id,
  family_reference: z.string(),
  members: z.array(Member),
  event: Event.nullable(),
  event_association_source: z.string(),
  confirmed_by_label: z.string(),
  confirmed_at: stamp,
  supersedes_revision: v.nullable(),
  correction_reason: z.string().nullable(),
});
export const LinkView = LinkData.pick({
  revision: true,
  transport_history_id: true,
  family_reference: true,
  members: true,
  source: true,
  event: true,
  event_association_source: true,
  confirmed_by_label: true,
  confirmed_at: true,
  supersedes_revision: true,
  correction_reason: true,
}).extend({
  id,
  selected_count: v,
  current: Movement,
  mdrrmo_review: z.object({ by_label: z.string(), recorded_at: stamp, link_revision: v }).nullable(),
});
export const AdmissionContext = z.object({
  contract: z.literal('S03-TRANSPORT-ADMISSION-1'),
  mode: z.enum(['current_link', 'source_preview']),
  case_version: v,
  checked_at: stamp,
  state: z.enum(['not_transported', 'pending', 'partial', 'confirmed', 'review_needed', 'unavailable']),
  reason: z.string().nullable(),
  anchors: z.array(Anchor),
  link_revision: n,
  incident_event: Event.nullable(),
  link: LinkView.nullable(),
  preview: z
    .object({
      source: SourceSummary,
      family_id: id,
      aggregate_id: id,
      family_reference: z.string(),
      members: z.array(Member),
      current: Movement,
    })
    .nullable(),
  authority: z.object({
    can_confirm: z.boolean(),
    confirm_reason: z.string().nullable(),
    can_mdrrmo_review: z.boolean(),
    review_reason: z.string().nullable(),
  }),
  canonical_trip: z.object({ reference: z.string(), incident_id: id.nullable() }).nullable(),
});
export const OwnAdmission = z.object({
  contract: z.literal('S03-OWN-ADMISSION-1'),
  state: z.enum(['not_linked', 'pending', 'confirmed', 'review_needed', 'unavailable']),
  as_of: stamp,
  historical: z
    .object({ selected_count: v, physical_kind: z.enum(['arrival', 'transfer_receipt']), physical_recorded_at: stamp, confirmed_at: stamp })
    .nullable(),
  movement: z.discriminatedUnion('availability', [
    z.object({ availability: z.literal('unavailable'), as_of: stamp, counts: z.null() }),
    z.object({
      availability: z.literal('available'),
      as_of: stamp,
      counts: z.object({ present: n, in_transit: n, departed: n, unrecorded: n }),
    }),
  ]),
});
export type LinkDataType = z.infer<typeof LinkData>;
