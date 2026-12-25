import { z } from 'zod';
import { FamilyCheck } from '../evacuees/schemas.ts';

export const INTAKE = 'S07-INTAKE-1',
  OWN = 'S07-OWN-RELIEF-1',
  ASSESS = 'S07-ASSESSMENT-1',
  ASSIGN = 'S07-INTAKE-ASSIGNMENTS-1';
const uuid = z.uuid(),
  version = z.number().int().min(1),
  text = z.string();
export const Paging = z.object({ limit: z.coerce.number().int().min(1).max(20).default(10), cursor: text.optional() });
export const IntakeQuery = Paging.extend({ contract: z.literal(INTAKE) });
export const OwnQuery = Paging.extend({ contract: z.literal(OWN) });
export const QueueQuery = Paging.extend({
  contract: z.literal(ASSESS),
  // requested and under_review are the work queue (the default). The groups let staff see every submitted request
  // for their records: open, approved (until the pack is received: reserved, released and delivery recorded too), given
  // out (received), closed (declined, cancelled) and all. Resident drafts are never listed.
  stage: z.enum(['requested', 'under_review', 'open', 'waiting', 'approved', 'given_out', 'closed', 'all']).optional(),
  program_key: text.min(1).optional(),
  unassigned_only: z
    .enum(['true'])
    .transform(() => true as const)
    .optional(),
  q: text.max(100).optional(),
  /** 22 Dec 2026: only requests whose current step-2 mapping names this relief operation. */
  cycle_id: uuid.optional(),
  /**
   * Live test 24 Dec 2026 (M11): only requests from one barangay's families, by name or by id (as the other lists
   * take it). A barangay outside the person's barangays is refused with 403 OUT_OF_SCOPE.
   */
  barangay: text.min(1).max(100).optional(),
  barangay_id: uuid.optional(),
}).refine((q) => !(q.program_key && q.unassigned_only), { message: 'Choose program_key or unassigned_only' });
const Key = z.object({ contract: z.literal(INTAKE), client_uuid: uuid, attempt_id: uuid });
export const Create = Key.extend({
  need: text.trim().min(1).max(2000),
  program_key: text.min(1).nullable(),
  catalogue_choice: z.object({ catalogue_version: version, choice_id: uuid, quantity: text.nullable() }).strict().nullable(),
}).strict();
export const Edit = Key.extend({ expected_version: version, need: text.trim().min(1).max(2000) }).strict();
export const Submit = Key.extend({ expected_version: version }).strict();
/** Relief plan 4.8 (owner's decision D7, 18 Dec 2026): a declined request may be appealed once, within 30 days. */
export const Appeal = Key.extend({ expected_version: version, reason: text.trim().min(10).max(2000) }).strict();
export const Start = Submit.extend({ contract: z.literal(ASSESS) }).strict();
const Scope = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('tulong_overall') }).strict(),
  z.object({ kind: z.literal('program'), program_key: text.min(1) }).strict(),
]);
export const AssignBody = Start.extend({
  contract: z.literal(ASSIGN),
  expected_version: z.number().int().nonnegative(),
  scope: Scope,
  active: z.boolean(),
}).strict();
export const Actor = z.object({ user_id: uuid, person_id: text });
export const Program = z.object({ key: text, label: text, label_source: z.enum(['current_lookup', 'recorded_snapshot']) });
export const Capability = z.object({ allowed: z.boolean(), reasons: z.array(z.object({ code: text, detail: text })) });
export const Assignment = z.object({
  id: uuid,
  version,
  scope: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('program'), program: Program }),
    z.object({ kind: z.literal('tulong_overall') }),
  ]),
});
const AssignmentRecord = Assignment.extend({ person_id: text, active: z.boolean(), recorded_at: text });
export const Assessment = z.object({
  started_at: text,
  actor_user_id: uuid,
  acting_person_id: text,
  assignment_id: uuid,
  assignment_version: version,
});
export const OwnIntake = z.object({
  contract: z.literal(OWN),
  id: uuid,
  version,
  need: text,
  program: z.object({ key: text, label: text }).nullable(),
  stage: z.enum([
    'draft',
    'requested',
    'under_review',
    'approved',
    'reserved',
    'released',
    'delivery_recorded',
    'received',
    'declined',
    'cancelled',
    // Relief plan 4.5, 4.6, 4.8 (owner's decisions D1, D6, D7, 18 Dec 2026).
    'waiting',
    'make_up_pending',
    'appeal_under_review',
  ]),
  capabilities: z.object({ edit: z.boolean(), submit: z.boolean() }),
  item: z.object({ label: text, unit_code: text, precision: z.number().int() }).nullable(),
  requested_quantity: text.nullable(),
  approved_quantity: text.nullable(),
  released_quantity: text.nullable(),
  received_quantity: text.nullable(),
  variance: z.object({ recorded: text, follow_up_pending: z.boolean() }).nullable(),
  decision: z.object({ kind: z.enum(['approve', 'decline']), recorded_at: text, citizen_reason: text.nullable() }).nullable(),
  /** Relief plan 4.5: a waiting request's next pack date (Manila day), else null. */
  eligible_from: z.iso.date().nullable().optional(),
  /**
   * Relief plan 4.8 (D7): the appeal of a decline. `allowed` while the request is declined, not yet appealed and the
   * last day (Manila, inclusive: 30 days after the decline) has not passed; `sent_at` and `reason` once appealed.
   */
  appeal: z
    .object({
      allowed: z.boolean(),
      last_day: z.iso.date().nullable(),
      sent_at: text.nullable(),
      reason: text.nullable(),
      operation_ended: z.boolean().optional().meta({
        description:
          'Live test 24 Dec 2026 (G2.8): true when the relief operation of the decision has ended; then no appeal is taken (allowed false)',
      }),
    })
    .nullable()
    .optional(),
  dependency: z.object({ status: z.enum(['available', 'needs_configuration', 'needs_verification']), reasons: z.array(text) }),
  history_complete: z.boolean(),
  history: z.array(
    z.object({
      id: uuid,
      version,
      kind: z.enum([
        'draft',
        'requested',
        'under_review',
        'approved',
        'reserved',
        'released',
        'delivery_recorded',
        'received',
        'declined',
        'cancelled',
        'waiting',
        'make_up_pending',
        'appeal_under_review',
      ]),
      recorded_at: text,
    }),
  ),
  server_time: text,
});
export const IntakeOriginal = z.object({
  namespace: z.literal(INTAKE),
  client_uuid: uuid,
  attempt_id: uuid,
  actor_user_id: uuid,
  kind: z.enum(['create', 'edit', 'submit', 'appeal']),
  intake_id: uuid,
  intake_version: version,
  recorded_at: text,
});
export const IntakeOutcome = z.object({ original: IntakeOriginal, current: OwnIntake });
export const OwnContext = z.object({
  contract: z.literal(INTAKE),
  actor: Actor.pick({ user_id: true }),
  availability: z.enum(['available', 'family_unavailable']),
  family: z.object({ id: uuid, label: text, members: z.number().int().nonnegative().optional() }).nullable(),
  can_create: z.boolean(),
  reasons: Capability.shape.reasons,
  server_time: text,
});
export const OwnList = z.object({
  contract: z.literal(OWN),
  items: z.array(OwnIntake),
  next_cursor: text.nullable(),
  complete_page: z.literal(true),
  server_time: text,
});
export const Catalogue = z.object({
  contract: z.literal(INTAKE),
  items: z.array(
    z.object({
      key: text,
      label: text,
      catalogue_version: version,
      choices: z.array(
        z.object({
          choice_id: uuid,
          item_label: text,
          unit_code: text,
          precision: z.number().int(),
          quantity_choices: z.array(text).nullable(),
        }),
      ),
    }),
  ),
  next_cursor: text.nullable(),
  complete_page: z.literal(true),
  server_time: text,
});
export const StaffContext = z.object({
  contract: z.literal(ASSESS),
  actor: Actor,
  assignments: z.array(Assignment),
  capabilities: z.object({ view_queue: Capability, start_assessment: Capability }),
  server_time: text,
});
const StaffItem = z.object({
  intake: OwnIntake,
  family: z.object({
    family_id: uuid,
    family_name: text,
    members: z.array(z.object({ member_id: uuid, name: text, is_head: z.boolean() })),
    /** Live test 24 Dec 2026 (M11): the family's barangay, so a list can show and filter it. */
    barangay: text.optional(),
    barangay_id: uuid.optional(),
  }),
  /**
   * Edge check X5 (25 Dec 2026), in the list only: the family's household record can't be read as it stands, and why.
   * Such a request names no family or members; `family.barangay` is then the one the request was sent from.
   */
  family_check: FamilyCheck.optional(),
  program: Program.nullable(),
  /**
   * 22 Dec 2026: the relief operation the request's current step-2 mapping names (the operation of the rule it is
   * mapped to); null while it has none. Always present.
   */
  operation: z.object({ id: uuid, code: text, name: text }).nullable(),
  applicable_assignment: Assignment,
  assessment: Assessment.nullable(),
  capabilities: z.object({ start_assessment: Capability }),
});
export const StaffDetail = StaffItem.extend({
  contract: z.literal(ASSESS),
  actor: Actor,
  rules_evaluated: z.literal(false),
  stock_effect: z.literal('none'),
  server_time: text,
});
export const StaffQueue = z.object({
  contract: z.literal(ASSESS),
  actor: Actor,
  items: z.array(StaffItem),
  next_cursor: text.nullable(),
  complete_page: z.literal(true),
  server_time: text,
  stages: z.array(OwnIntake.shape.stage).optional().meta({
    description:
      'The request stages this list covers (the stage filter asked for, or the default one), so a client knows whether approved still holds released packs. A waiting request is listed by its next pack date, as before (25 Dec 2026)',
  }),
});
export const AssessmentOriginal = z.object({
  namespace: z.literal(ASSESS),
  client_uuid: uuid,
  attempt_id: uuid,
  kind: z.literal('start_assessment'),
  actor_user_id: uuid,
  acting_person_id: text,
  intake_id: uuid,
  before_version: version,
  intake_version: version,
  program_key: text.nullable(),
  assignment_id: uuid,
  assignment_version: version,
  stage: z.literal('under_review'),
  rule_revision: z.null(),
  stock_effect: z.literal('none'),
  recorded_at: text,
});
export const AssessmentOutcome = z.object({ original: AssessmentOriginal, current: StaffDetail });
export const AssignmentControl = z.object({
  contract: z.literal(ASSIGN),
  actor: Actor,
  target: z.object({ user_id: uuid, person_id: text, label: text, active: z.boolean() }),
  capabilities: z.object({ grant: Capability, revoke: Capability }),
  assignments: z.array(AssignmentRecord),
  programs: z.array(Program),
  server_time: text,
});
export const AssignmentOriginal = z.object({
  namespace: z.literal(ASSIGN),
  client_uuid: uuid,
  attempt_id: uuid,
  kind: z.enum(['assign', 'revoke']),
  actor_user_id: uuid,
  acting_person_id: text,
  target_person_id: text,
  before_version: z.number().int().nonnegative(),
  assignment: AssignmentRecord,
  recorded_at: text,
});
export const AssignmentOutcome = z.object({ original: AssignmentOriginal, current: AssignmentControl });
export type IntakeData = {
  owner_user_id: string;
  owner_account_id: string;
  family_id: string;
  barangay_id: string;
  need: string;
  program_key: string | null;
  program_label: string | null;
  stage: z.infer<typeof OwnIntake>['stage'];
  catalogue_choice: z.infer<typeof Create>['catalogue_choice'];
  assessment: z.infer<typeof Assessment> | null;
  /** Relief plan 4.5: the Manila day a waiting request goes back to review (its next pack date). */
  eligible_from?: string | null;
  /**
   * NS-1 (25 Dec 2026): that day when the family is in an evacuation center, and when it is not, for a rule that gives
   * packs more often in a center (D3). Read through `withWaitingDay`. Absent on a request listed by an older server.
   */
  eligible_days?: { in_centre: string; elsewhere: string } | null;
  /** Relief plan 4.8: the resident's one appeal of a decline. */
  appeal?: { reason: string; sent_at: string; declined_at: string } | null;
};
export type AssignmentData = {
  person_id: string;
  scope_key: string;
  program_key: string | null;
  program_label: string | null;
  active: boolean;
  recorded_at: string;
};

/** Relief plan 4.3 and 6.1: what the family can get, before it asks. */
export const ELIGIBILITY = 'S07-RELIEF-ELIGIBILITY-1' as const;
export const EligibilityQuery = z.object({ contract: z.literal(ELIGIBILITY), program_key: text.min(1).max(200).optional() }).strict();
export const OwnEligibility = z.object({
  contract: z.literal(ELIGIBILITY),
  family_label: text,
  open_request: z.object({ id: uuid, stage: OwnIntake.shape.stage, eligible_from: z.iso.date().nullable() }).nullable(),
  programs: z.array(
    z.object({
      program: z.object({ key: text, label: text }),
      operation: z.object({ id: uuid, label: text }),
      can_get_now: z.boolean(),
      next_pack_date: z.iso.date().nullable(),
      last_pack_date: z.iso.date().nullable(),
      allowance_text: text,
      reason_code: text,
    }),
  ),
  server_time: text,
});
