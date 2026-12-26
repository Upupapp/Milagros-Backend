import { OwnAdmission } from './admission-schemas.ts';
import { z } from 'zod';

const text = (max = 2000) => z.string().trim().max(max);
const required = (max = 2000) => text(max).min(1);
const count = z.number().int().min(0).max(10000000).nullable();
const stamp = { actor_user_id: z.string(), acting_person_id: z.string(), recorded_at: z.string() };
export const Phase = z.enum(['received', 'validated', 'dispatched', 'responding', 'closure_review', 'closed', 'legacy_closed']);
export const Severity = z.enum(['critical', 'high', 'moderate', 'low', 'unknown']);
const Location = z
  .object({
    mode: z.enum(['manual', 'device_approximate', 'denied', 'unavailable']),
    description: required(1000),
    lat: z.number().min(-90).max(90).nullable(),
    lng: z.number().min(-180).max(180).nullable(),
    accuracy_m: z.number().positive().max(100000).nullable(),
    observed_at: z.iso.datetime({ offset: true }).nullable().meta({
      description: 'When the position was taken. In the future: 400 LOCATION_FUTURE',
    }),
  })
  .strict();
const Relation = z.object({ kind: z.enum(['none', 'family', 'household']), reported_id: text(200), source: text(1000) }).strict();
export const ReportFields = z
  .object({
    type: z.enum(['sos', 'rescue', 'flood', 'fire', 'landslide', 'medical', 'road', 'other']),
    title: required(140),
    reported_urgency: Severity,
    description: required(),
    people: count,
    households: count,
    location: Location,
    relation: Relation,
    evidence_ids: z.array(z.uuid()).max(5),
  })
  .strict();
export type ReportFieldsType = z.infer<typeof ReportFields>;
/**
 * The place of a resident's report. A phone, or an older app, can send a position that is not one (an accuracy of 0 or
 * hundreds of kilometres, a latitude of 95, one coordinate only). That never refuses the report (25 Dec 2026): each part
 * that can't be read becomes null here, and residentPosition (cases.ts) decides whether what is left is a position.
 */
const ResidentLocation = Location.extend({
  lat: Location.shape.lat.catch(null),
  lng: Location.shape.lng.catch(null),
  accuracy_m: Location.shape.accuracy_m.catch(null).meta({
    description: 'One that is no accuracy (0 or less, or over 100 km) is left out and the position kept',
  }),
  observed_at: Location.shape.observed_at.catch(null).meta({
    description:
      'When the position was taken. A time ahead of the server is saved as the time the server received the report (a phone clock can run fast)',
  }),
}).meta({
  description:
    'A phone position that can’t be used (a coordinate or its time missing or out of range) is left out and the report saved with mode `unavailable`. Only a report other than an SOS whose place was nothing but that position is refused: 400 REPORT_PLACE_REQUIRED',
});
export const Create = z
  .object({
    client_uuid: z.uuid(),
    barangay_id: z.uuid().optional(),
    event_id: z.uuid().nullable(),
    data: ReportFields.extend({ location: ResidentLocation, evidence_ids: z.array(z.uuid()).max(3) }),
  })
  .strict();
export const StaffCreate = Create.extend({
  data: ReportFields,
  barangay_id: z.uuid(),
  office_id: z.uuid(),
  reporter: required(200),
  source: z.enum(['hotline', 'walk_in', 'responder', 'barangay', 'other']),
});
const Need = z
  .object({
    capability: z.enum(['rescue', 'medical', 'transport', 'fire', 'assessment', 'communications', 'general']),
    quantity: z.number().int().min(1).max(100000),
    unit: z.enum(['persons', 'units']),
  })
  .strict();
/** A required text whose empty value gets a field-specific sentence (the 400's details[].message and top-level message). */
const told = (empty: string, max = 2000) => z.string().trim().max(max).min(1, { error: empty });
const Needs = z
  .object({
    capability: z.enum(Need.shape.capability.options, { error: 'Choose a capability for each requirement' }),
    quantity: z
      .number({ error: 'Give a whole-number quantity for each requirement' })
      .int({ error: 'Give a whole-number quantity for each requirement' })
      .min(1, { error: 'Each requirement needs a quantity of at least 1' })
      .max(100000),
    unit: z.enum(Need.shape.unit.options, { error: 'Choose persons or units for each requirement' }),
  })
  .strict();
const Triage = z
  .object({
    decision: z.enum(['validate', 'needs_information', 'duplicate', 'not_actionable'], { error: 'Choose a triage decision' }),
    severity: z.enum(Severity.options, { error: 'Choose a reviewed severity' }),
    source: told('Add the triage source (who or what confirmed the report)', 1000),
    notes: told('Add private triage notes'),
    location_reviewed: z.boolean({ error: 'Say whether the location was reviewed' }),
    source_checked: z.boolean({ error: 'Say whether the source was checked' }),
    needs_reviewed: z.boolean({ error: 'Say whether the needs were reviewed' }),
    duplicates_checked: z.boolean({ error: 'Say whether duplicates were checked' }),
    duplicate_of: z.uuid({ error: 'Select the incident this report duplicates, or send null' }).nullable(),
    requirements: z
      .array(Needs, { error: 'List the capability requirements' })
      .max(20, { error: 'List at most 20 capability requirements' }),
  })
  .strict();
/**
 * Where the people the team took are now, one line per place (S8, decided 26 Dec 2026): several centers, or a place that checks nobody
 * in, such as a hospital or a relative's house. The MDRRMO approves it with the closure, in place of one center's check-in.
 */
export const ArrivalPlace = z
  .object({
    place: required(200),
    people: z.number({ error: 'Say how many people are there' }).int().min(1, { error: 'At least 1 person at each place' }).max(100_000),
  })
  .strict();
const Closure = z.object({
  outcome: z.enum(['resolved', 'referred', 'unable_to_complete']),
  summary: required(),
  people: count,
  evidence_ids: z.array(z.uuid()).max(5),
  exception: text(),
  handoff_required: z.boolean(),
  no_handoff_reason: text(1000),
  followup_owner_person_id: z.string().nullable(),
  followup: text(),
  admission_revision: z.number().int().positive().optional(),
  arrival_places: z.array(ArrivalPlace).min(1).max(20).optional(),
  response_revision: z.number().int(),
  proposed_by_user_id: z.string(),
  proposed_at: z.string(),
});
/** The kinds of responder update staff record (`POST …/response` `action`). */
const ResponseAction = z.enum(['en_route', 'arrived', 'assistance_started', 'evacuees_transported', 'escalation', 'update']);
/** One line of the resident's tracking (the case's `public_updates`). */
const TrackingUpdate = z.object({
  phase: Phase,
  message: z.string(),
  occurred_at: z.string(),
  recorded_at: z.string(),
  kind: ResponseAction.optional().meta({
    description:
      'E2E 10 Dec 2026: on a responder update, the kind of update staff recorded (`en_route`, `arrived`, `assistance_started`, `evacuees_transported`, `escalation`, `update`), so the app can say "Responders arrived" rather than the stock "Response update recorded". Absent on other updates and on updates recorded before.',
  }),
});
/** E2E 10 Dec 2026: what a review found when it did not validate the report: not actionable, or a duplicate of another. */
export const ReviewOutcome = z.enum(['not_actionable', 'duplicate']);
export const CaseData = z.object({
  incident_id: z.uuid(),
  ref: z.string(),
  owner_user_id: z.string().nullable(),
  office_id: z.uuid(),
  barangay_id: z.uuid(),
  barangay: z.string(),
  event_id: z.uuid().nullable(),
  intake: ReportFields,
  assessment: ReportFields,
  reporter: z.string(),
  intake_source: z.string(),
  phase: Phase,
  legacy_origin: z.object({ status: z.string(), normalized_photo: z.boolean() }).nullable(),
  content_revision: z.number().int(),
  verified_revision: z.number().int().nullable(),
  triage: Triage.extend(stamp).nullable(),
  response_revision: z.number().int(),
  evacuees_transported: z.boolean(),
  response_evidence_ids: z.array(z.uuid()).max(5),
  last_response: z.object({ action: z.string(), people: count, notes: z.string(), occurred_at: z.string() }).nullable(),
  active_assignment_id: z.uuid().nullable(),
  current_handoff_id: z.uuid().nullable(),
  receiving_status: z.enum(['not_requested', 'pending', 'acknowledged', 'review_needed']),
  closure: Closure.nullable(),
  retained_evidence_ids: z.array(z.uuid()).max(100),
  public_updates: z.array(TrackingUpdate).max(1000),
});
export type CaseDataType = z.infer<typeof CaseData>;
const row = { id: z.uuid(), version: z.number().int(), created_at: z.string(), updated_at: z.string() };
export const Case = CaseData.extend(row);
const FileInfo = z.object({
  id: z.uuid(),
  mime: z.string(),
  size: z.number(),
  sha256: z.string(),
  available: z.boolean(),
  original_name: z.string().nullable(),
  representation: z.enum(['original', 'legacy_normalized_copy']),
});
export const Bundle = z.object({
  incident: Case.extend({
    seen_at: z.iso.datetime({ offset: true }).nullable().optional().meta({
      description:
        'Only on a report a resident sent from the app: when staff first opened it while it was still Submitted (received), the same value the resident’s app shows as "Seen by the MDRRMO"; null when nobody did. Absent on a report staff wrote down or imported. Opening the incident is what sets it (never while viewing as someone else); an action’s reply only repeats it.',
    }),
  }),
  evidence: z.array(FileInfo),
  evidence_digest: z.string(),
  dependencies: z.object({
    centre_admission: z.literal('unavailable'),
    relief: z.literal('unavailable'),
    alerts: z.literal('unavailable'),
  }),
});
export const Citizen = z.object({
  admission: OwnAdmission.optional(),
  ...row,
  ref: z.string(),
  phase: Phase,
  reported: ReportFields,
  barangay_id: z.uuid(),
  tracking: z.array(TrackingUpdate),
  receiving_status: z.enum(['not_requested', 'pending', 'acknowledged', 'review_needed', 'admission_unavailable']),
  resolution: z.enum(['resolved', 'referred', 'unable_to_complete']).nullable(),
  delivery: z.literal('server_received'),
  staff_validation: z.enum(['pending', 'reviewed', 'closed_reviewed', 'legacy_unreviewed']),
  seen_at: z.iso.datetime({ offset: true }).nullable().optional().meta({
    description:
      'Improvements (14 Dec 2026): when staff first opened the report while it was still Submitted (received); null until then. The app shows it as "Seen by the MDRRMO". Never who opened it.',
  }),
  review_outcome: ReviewOutcome.nullable().meta({
    description:
      'E2E 10 Dec 2026: `not_actionable` or `duplicate` while the review that found it stands (staff then close the report without sending a team: closure review, then closed); null otherwise, including after the report is edited or reopened, or when staff validated it.',
  }),
});
export const Key = z.object({ client_uuid: z.uuid(), expected_version: z.number().int().min(1) }).strict();
export const Edit = Key.extend({ data: ReportFields, reason: required(1000), event_id: z.uuid().nullable().optional() }).strict();
/** Sakuna step 6 (Kim, 20 Nov 2026): link a report to a disaster, or unlink it (null), at any phase; the phase stays. */
export const LinkDisaster = Key.extend({ event_id: z.uuid().nullable(), reason: text(1000).default('') }).strict();
export const Verify = Key.extend({ triage: Triage }).strict();
export const Response = Key.extend({
  action: ResponseAction,
  occurred_at: z.iso.datetime({ offset: true }),
  notes: required(),
  people: count,
  evidence_ids: z.array(z.uuid()).max(5),
  public_message: text(500).default(''),
}).strict();
export const ResourceFields = z
  .object({
    name: required(200),
    kind: z.enum(['team', 'vehicle', 'equipment']),
    office_id: z.uuid(),
    barangay_ids: z.array(z.uuid()).min(1).max(27),
    lead_person_id: z.string().min(1),
    member_person_ids: z.array(z.string().min(1)).max(50),
    quantity: z.number().int().min(1).max(10000),
    capabilities: z.array(Need).min(1).max(20),
    notes: required(),
  })
  .strict();
const Readiness = z
  .object({
    state: z.enum(['available', 'unavailable', 'maintenance']),
    source: required(1000),
    checked_at: z.iso.datetime({ offset: true }),
    expires_at: z.iso.datetime({ offset: true }),
    roster_checked: z.boolean(),
    equipment_checked: z.boolean(),
    comms_checked: z.boolean(),
  })
  .strict();
export const ResourceData = ResourceFields.extend({
  reserved_quantity: z.number().int().min(0),
  readiness: Readiness.extend(stamp).nullable(),
  readiness_fingerprint: z.string().nullable(),
});
export type ResourceDataType = z.infer<typeof ResourceData>;
export const Resource = ResourceData.extend(row);
export const ResourceCreate = ResourceFields.extend({ client_uuid: z.uuid() }).strict();
export const ResourceEdit = Key.extend({ data: ResourceFields }).strict();
export const ResourceCheck = Key.extend({ readiness: Readiness }).strict();
const Allocation = z
  .object({
    resource_id: z.uuid(),
    expected_version: z.number().int().min(1),
    quantity: z.number().int().min(1).max(10000),
    outside_area_reason: z.string().trim().min(1).max(500).optional().meta({
      description:
        "Sakuna live test S2.39 (25 Dec 2026): why a unit that does not serve the incident's barangay is sent anyway (for example, the nearest available team). Required for such a unit, kept with the dispatch; ignored for a unit that serves the barangay",
    }),
  })
  .strict();
export const Dispatch = Key.extend({
  resources: z.array(Allocation).min(1).max(20),
  lead_person_id: z.string().min(1),
  instructions: required(),
  suitability_attested: z.literal(true),
  proposed_destination: text(1000),
}).strict();
export const AssignmentData = z.object({
  incident_id: z.uuid(),
  office_id: z.uuid(),
  resources: z.array(z.object({ resource_id: z.uuid(), quantity: z.number().int(), snapshot: Resource })),
  person_ids: z.array(z.string()),
  lead_person_id: z.string(),
  instructions: z.string(),
  proposed_destination: z.string(),
  allocated_by_user_id: z.string(),
  acting_person_id: z.string(),
  state: z.enum(['active', 'released']),
  release_reason: z.string().nullable(),
  released_at: z.string().nullable(),
  released_by_user_id: z.string().nullable(),
  outside_area: z
    .array(z.object({ resource_id: z.uuid(), reason: z.string() }))
    .optional()
    .meta({ description: "Units sent outside the barangays they serve, each with the dispatcher's reason (S2.39); absent when none" }),
});
export type AssignmentDataType = z.infer<typeof AssignmentData>;
export const Assignment = AssignmentData.extend(row);
export const HandoffData = z.object({
  incident_id: z.uuid(),
  event_id: z.uuid().nullable(),
  destination_office_id: z.uuid(),
  barangay_id: z.uuid(),
  receiver_user_id: z.string(),
  receiver_person_id: z.string(),
  response_revision: z.number().int(),
  summary: z.string(),
  reference: z.string(),
  state: z.enum(['pending', 'acknowledged']),
  acknowledged_at: z.string().nullable(),
  acknowledged_by_user_id: z.string().nullable(),
  /** Live test 24 Dec 2026 (E2.38): who sent the handoff and the incident's office then; absent on older handoffs. */
  sender_user_id: z.string().nullable().optional(),
  sender_person_id: z.string().nullable().optional(),
  sender_office_id: z.uuid().nullable().optional(),
});
export type HandoffDataType = z.infer<typeof HandoffData>;
export const Handoff = HandoffData.extend(row);
/**
 * Live test 24 Dec 2026 (E2.38, brief E item 4): a handoff as the receiver's inbox and the incident read it, naming who
 * sent it, from which office, and the office it is for. Older handoffs take the sender from the incident's history;
 * null when it can't be told.
 */
export const HandoffView = Handoff.extend({
  sender_name: z.string().nullable().optional(),
  sender_office_name: z.string().nullable().optional(),
  destination_office_name: z.string().nullable().optional(),
});
export const HandoffRequest = Key.extend({
  destination_office_id: z.uuid(),
  receiver_person_id: z.string().min(1),
  summary: required(),
  reference: required(200),
}).strict();
// Owner (13 Dec 2026): the receiver's note is optional; pressing Acknowledge with their own account is the confirmation.
export const HandoffAck = Key.extend({
  handoff_expected_version: z.number().int().min(1),
  acknowledgement: text(1000).default(''),
}).strict();
export const ProposeClosure = Key.extend({
  expected_admission_revision: z.number().int().positive().optional(),
  closure: Closure.omit({ admission_revision: true, response_revision: true, proposed_by_user_id: true, proposed_at: true }),
  public_message: text(500).default(''),
}).strict();
export const Review = Key.extend({
  expected_admission_revision: z.number().int().positive().optional(),
  admission_review_attested: z.boolean().optional(),
  arrival_places_attested: z.boolean().optional(),
  decision: z.enum(['approve', 'return', 'reopen']),
  reason: required(1000),
  evidence_attested: z.boolean(),
  evidence_digest: z.string().optional(),
  public_message: text(500).default(''),
}).strict();
export const CaseHistory = z.object({
  ...row,
  incident_id: z.uuid(),
  actor_user_id: z.string(),
  acting_person_id: z.string(),
  occurred_at: z.string(),
  recorded_at: z.string(),
  action: z.string(),
  source: z.string(),
  snapshot: Case,
});
