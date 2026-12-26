import { z } from 'zod';
const id = z.uuid(),
  v = z.number().int().positive(),
  n = z.number().int().nonnegative(),
  stamp = z.iso.datetime({ offset: true });
const SourceContract = z.enum(['S06-ARRIVAL-1', 'S06-TRANSFER-1']);
const Event = z.object({ id, version: v, label: z.string() });
const Member = z.object({ member_id: id, display_name: z.string() });
const Movement = z.object({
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
const SourceSummary = z.object({
  contract: SourceContract,
  kind: z.enum(['arrive', 'receive']),
  original_command_uuid: id,
  recorded_at: stamp,
  centre_label: z.string(),
  room_label: z.string(),
  recorder_label: z.string(),
});
const Anchor = z.object({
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
const LinkView = LinkData.pick({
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
  by_places: z.literal(true).meta({
    description:
      'From this version on a closure may name the places people were taken to (`closure.arrival_places`) in place of one center’s check-in (S8, 26 Dec 2026). An older server leaves it out',
  }),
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
    review: z
      .object({
        allowed: z.boolean(),
        reasons: z.array(
          z.enum([
            'MISSING_ACTION',
            'COMMAND_SCOPE_REQUIRED',
            'CLOSURE_PROPOSAL_REQUIRED',
            'INDEPENDENT_CLOSURE_REVIEW_REQUIRED',
            'CENTRE_ADMISSION_DEPENDENCY_UNAVAILABLE',
            'ADMISSION_REVIEW_REQUIRED',
            'ACTUAL_MDRRMO_REVIEWER_REQUIRED',
            'MDRRMO_ASSIGNMENT_REQUIRED',
            'MDRRMO_ASSIGNMENT_SUPER_ADMIN',
            'INDEPENDENT_ADMISSION_REVIEW_REQUIRED',
          ]),
        ),
        mdrrmo_assignment: z.object({ held: z.boolean(), office_id: id.nullable(), can_assign: z.boolean() }),
      })
      .nullable()
      .optional()
      .meta({
        description:
          'Sakuna live test S3.19 (25 Dec 2026): whether this person may approve the closure of this transport, with every reason why not, before anything is filled in. ' +
          'Null when the incident has no transport (approving it then needs only Close, scope and someone other than the proposer). ' +
          'allowed covers who may approve and whether the closure and its admission are ready; the checks made with the approval itself (evidence attested and unchanged, originals available, response revision, handoff) can still refuse it. ' +
          'Reasons, in the order the approval checks them: MISSING_ACTION no Close on Command & response; COMMAND_SCOPE_REQUIRED the incident is outside their offices, disasters or barangays; ' +
          'CLOSURE_PROPOSAL_REQUIRED no closure proposal waiting for review; INDEPENDENT_CLOSURE_REVIEW_REQUIRED they proposed the closure; ' +
          'CENTRE_ADMISSION_DEPENDENCY_UNAVAILABLE no confirmed admission, or not the one the closure names; ADMISSION_REVIEW_REQUIRED the admission needs correcting or confirming again; ' +
          'ACTUAL_MDRRMO_REVIEWER_REQUIRED viewing as someone else; MDRRMO_ASSIGNMENT_REQUIRED no MDRRMO office in their Command & response office assignment (given with PUT /staff/command-office-access/{personId}); ' +
          'MDRRMO_ASSIGNMENT_SUPER_ADMIN a Super Admin, who takes no office assignment, so another person reviews; INDEPENDENT_ADMISSION_REVIEW_REQUIRED they recorded the admission. ' +
          'mdrrmo_assignment.can_assign: they can give the assignment to someone else (Access › Permissions Grant and Revoke)',
      }),
  }),
  canonical_trip: z.object({ reference: z.string(), incident_id: id.nullable() }).nullable(),
});
/**
 * It covers fewer people than were transported; it is already linked to another trip; or the confirmation's checks on
 * the recorder refuse it now (permissions, evacuation office or receiving center, the family's members or past barangays).
 */
const SourceRefusal = z.enum(['FEWER_THAN_TRANSPORTED', 'LINKED_TO_ANOTHER_TRIP', 'RECORDER_CHECK_FAILED']);
/** Sakuna live test S3.18 (25 Dec 2026): own completed arrivals and receipts the closure page can pick from. */
export const AdmissionSources = z.object({
  contract: z.literal('S03-TRANSPORT-ADMISSION-1'),
  checked_at: stamp,
  transport: z
    .object({ history_id: id, people: v, occurred_at: stamp })
    .nullable()
    .meta({ description: 'The single transported trip; null when the incident has none (or more than one, unsupported)' }),
  items: z.array(
    z.object({
      contract: SourceContract,
      kind: z.enum(['arrive', 'receive']),
      original_command_uuid: id,
      reference: z.string().meta({ description: 'ARRIVAL:<uuid> or TRANSFER:<uuid>, as the check-in card shows it' }),
      recorded_at: stamp,
      centre_label: z.string(),
      room_label: z.string(),
      family_reference: z.string(),
      selected_count: v,
      usable: z.boolean(),
      reason: SourceRefusal.nullable().meta({ description: 'Why it can not be linked here (null when it can)' }),
      linked_here: z.boolean().meta({ description: 'Already linked to this incident' }),
    }),
  ),
  complete: z
    .boolean()
    .meta({ description: 'False when more than 50 of one kind were recorded since the transport (the newest 50 are listed)' }),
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
