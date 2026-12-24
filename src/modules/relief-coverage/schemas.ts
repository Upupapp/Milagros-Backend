import { z } from 'zod';
import { Actor, Assignment, Capability, OwnIntake, Paging, Program } from '../relief-intake/schemas.ts';
import { Evaluation, Mapping, MappingOriginal, OperationContext } from '../relief-rules/schemas.ts';
import { StockUnit } from '../relief/stock-schemas.ts';
import { Decimal } from '../relief/schemas.ts';

export const COVERAGE = 'S07-RELIEF-COVERAGE-1',
  DECISION = 'S07-RELIEF-DECISION-1',
  MAPPING_RECOVERY = 'S07-RELIEF-MAPPING-RECOVERY-3';
const id = z.uuid(),
  v = z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  text = z.string(),
  instant = z.iso.datetime({ offset: true });
const interval = z.object({ starts_at: instant, ends_at: instant });
export const Target = z.object({ kind: z.enum(['canonical_family', 'canonical_person']), id, label: text, identity_fingerprint: text });
export const Scope = z.object({
  id,
  version: v,
  target: Target,
  program: Program,
  cycle: z.object({ id, version: v, label: text, starts_at: instant, ends_at: instant }),
  item: z.object({ id, version: v, label: text, unit: StockUnit }),
});
/** @public Used as `typeof <namespace>.SourceRef` through a namespace import, which knip does not count. */
export const SourceRef = z.object({ source_id: id, source_version: v });
export const Source = SourceRef.extend({
  label: text,
  kind: z.enum(['authoritative_system', 'reviewed_family_register', 'reviewed_centre_register']),
  centre: z.object({ id, label: text }).nullable(),
  interval,
  reference: text.nullable(),
  status: z.enum(['available', 'unavailable', 'unreviewed']),
  provenance_label: text.nullable(),
  updated_at: instant,
});
/** @public Used as `typeof <namespace>.Gap` through a namespace import, which knip does not count. */
export const Gap = z.object({
  id: text,
  code: text,
  detail: text,
  source_id: id.nullable(),
  interval: interval.nullable(),
  resolution: z.enum(['review_source', 'correct_identity', 'reconcile_membership', 'resolve_duplicate', 'restore_source']),
});
const Provenance = z.object({ source: SourceRef, reference: text.min(1).max(2000), effective_at: instant }).strict();
export const Entry = z.object({
  id,
  version: v,
  scope_id: id,
  target: Target,
  assistance_key: text,
  external_record_key: text,
  provenance: Provenance,
  quantity: Decimal,
  unit: StockUnit,
  stage: z.enum(['issued', 'received']),
  occurred_at: instant,
  state: z.enum(['current', 'superseded', 'void']),
  supersedes_id: id.nullable(),
  correction_reason: text.nullable(),
  actor: Actor,
  recorded_at: instant,
});
export const Review = z.object({
  id,
  version: v,
  generation: text,
  scope_id: id,
  scope_version: v,
  identity_fingerprint: text,
  source_inventory_hash: text,
  sources: z.array(SourceRef),
  result: z.enum(['confirmed_no_records', 'reconciled_records']),
  actor: Actor,
  recorded_at: instant,
});
export const SourcePage = z.object({
  items: z.array(Source),
  next_cursor: text.nullable(),
  complete_page: z.literal(true),
  server_time: instant,
});
export const EntryPage = z.object({
  items: z.array(Entry),
  next_cursor: text.nullable(),
  complete_page: z.literal(true),
  server_time: instant,
});
export const Context = z.object({
  contract: z.literal(COVERAGE),
  actor: Actor,
  intake_id: id,
  intake_version: v,
  intake_stage: OwnIntake.shape.stage,
  operation_version: v,
  applicable_assignment: Assignment.nullable(),
  scope: Scope,
  generation: text,
  source_inventory_hash: text,
  source_count: z.number().int().nonnegative(),
  entry_count: z.number().int().nonnegative(),
  status: z.enum(['current', 'needs_verification']),
  gaps: z.array(Gap),
  gaps_complete: z.literal(true),
  sources: SourcePage,
  entries: EntryPage,
  review: Review.nullable(),
  capabilities: z.object({ add_entry: Capability, correct_entry: Capability, review: Capability }),
  server_time: instant,
});
const key = z.object({ contract: z.literal(COVERAGE), client_uuid: id, attempt_id: id });
const expected = {
  expected_intake_version: v,
  expected_operation_version: v,
  scope_id: id,
  expected_scope_version: v,
  expected_identity_fingerprint: text,
  expected_generation: text,
};
/** @public Used as `typeof <namespace>.Fact` through a namespace import, which knip does not count. */
export const Fact = z
  .object({
    source: SourceRef,
    external_record_key: text.trim().min(1).max(2000),
    assistance_key: text.min(1).nullable(),
    reference: text.trim().min(1).max(2000),
    quantity: Decimal,
    unit: StockUnit.strict(),
    stage: z.enum(['issued', 'received']),
    occurred_at: instant,
    effective_at: instant,
  })
  .strict();
export const Add = key.extend({ ...expected, fact: Fact }).strict();
export const Correct = key
  .extend({
    ...expected,
    expected_entry_version: v,
    reason: text.trim().min(1).max(2000),
    correction: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('replace'), fact: Fact }).strict(),
      z.object({ kind: z.literal('void'), provenance: Provenance }).strict(),
    ]),
  })
  .strict();
export const ReviewBody = key
  .extend({
    ...expected,
    expected_source_inventory_hash: text,
    reviewed_sources: z.array(SourceRef),
    result: z.enum(['confirmed_no_records', 'reconciled_records']),
    reference: text.trim().min(1).max(2000),
  })
  .strict();
export const Original = z.object({
  namespace: z.literal(COVERAGE),
  kind: z.enum(['add_entry', 'correct_entry', 'review']),
  client_uuid: id,
  attempt_id: id,
  actor_user_id: id,
  acting_person_id: text,
  intake_id: id,
  scope_id: id,
  scope_version: v,
  before_generation: text,
  generation: text,
  target_entry_id: id.nullable(),
  entry_id: id.nullable(),
  entry_version: v.nullable(),
  review_id: id.nullable(),
  review_version: v.nullable(),
  before_operation_version: v,
  operation_version: v,
  recorded_at: instant,
});
export const Outcome = z.object({ original: Original, current: Context });
export const Claim = z.object({
  id,
  version: v,
  scope_id: id,
  target: Target,
  program_key: text,
  cycle_id: id,
  item_id: id,
  unit: StockUnit,
  quantity: Decimal,
  state: z.enum(['approved', 'reserved', 'released', 'received', 'cancelled']),
  decision_id: id,
  recorded_at: instant,
  /** Relief plan 4.6 (D6): a make-up pack sits outside the family's allowance. */
  make_up: z.object({ reason_code: text, note: text.nullable() }).nullable().optional(),
});
/** Relief plan 4.6 (owner's decision D6, 18 Dec 2026): why a family gets a pack outside its allowance. */
export const MAKE_UP_REASONS = ['missed_handout', 'left_off_list', 'lost_or_damaged', 'large_family', 'other'] as const;
export const MakeUp = z.object({ reason_code: z.enum(MAKE_UP_REASONS), note: text.trim().max(2000).nullable() }).strict();
export const ManualDecision = z.object({
  id,
  version: v,
  kind: z.enum(['approve', 'decline']),
  actor: Actor,
  assignment_id: id,
  assignment_version: v,
  mapping_version: v,
  publication: z.object({ id, revision: v, material_hash: text }),
  identity_fingerprint: text,
  coverage_generation: text,
  line: z.object({ item_id: id, unit: StockUnit, quantity: Decimal }).nullable(),
  claim: Claim.nullable(),
  citizen_reason: text.nullable(),
  note: text.nullable(),
  supporting_reference: text.nullable(),
  recorded_at: instant,
  /** Relief plan 4.6: a make-up pack, and the second person who approved it (null while it waits). */
  make_up: z
    .object({
      reason_code: text,
      note: text.nullable(),
      approval: z.object({ actor: Actor, recorded_at: instant }).nullable(),
    })
    .nullable()
    .optional(),
});
/** A family's allowance in a program now (relief plan 4.3): the same words on the request page and in the app. */
export const AllowanceView = z.object({
  can_get_now: z.boolean(),
  next_pack_date: z.iso.date().nullable(),
  last_pack: z.object({ date: z.iso.date(), quantity: Decimal, unit_code: z.string(), intake_id: id }).nullable(),
  pending: z.object({ intake_id: id, stage: z.string() }).nullable(),
  used_in_operation: z.number().int().nonnegative(),
  cap: z.number().int().positive().nullable(),
  reason_code: z.enum([
    'OK',
    'RELIEF_NOT_YET_ELIGIBLE',
    'RELIEF_PENDING_PACK',
    'RELIEF_OPERATION_CAP_REACHED',
    'RELIEF_OPERATION_CLOSED',
    'COVERAGE_ALREADY_ALLOCATED',
  ]),
  allowance_text: z.string(),
  period: z.enum(['rolling_days', 'calendar_week', 'calendar_month', 'once_per_operation']),
  period_days: z.number().int().positive().nullable(),
  in_evacuation_centre: z.boolean(),
  extra_amount: Decimal.nullable(),
  make_up_this_period: z.number().int().nonnegative(),
});
export const Detail = z.object({
  contract: z.literal(DECISION),
  actor: Actor,
  intake: z.object({ id, version: v, stage: OwnIntake.shape.stage, need: text, family_label: text }),
  operation: z.object({
    id,
    version: v,
    ended: z.boolean().optional().meta({
      description:
        'Live test 24 Dec 2026 (G2.8): true when the relief operation the request is mapped to has ended. Nothing can be approved for it; staff can still decline, or keep the decline of an appeal',
    }),
  }),
  applicable_assignment: Assignment.nullable(),
  identity: OperationContext.shape.identity,
  coverage: z.object({ scope: Scope, generation: text, status: z.enum(['current', 'needs_verification']), gaps: z.array(Gap) }),
  mapping: Mapping.nullable(),
  evaluation: Evaluation.nullable(),
  /** Relief plan 4.3: present when the program's rule has an allowance and the request is being decided. */
  allowance: AllowanceView.nullable().optional(),
  /** Relief plan 4.6: the same checks for a make-up pack, which skip the allowance (one make-up per period). */
  make_up_evaluation: Evaluation.nullable().optional(),
  manual_decision: ManualDecision.nullable(),
  /** Relief plan 4.8: the resident's appeal of the decline in `manual_decision`, while it is decided and after. */
  appeal: z.object({ reason: text, sent_at: text, declined_at: text }).nullable().optional(),
  capabilities: z.object({
    approve: Capability,
    decline: Capability,
    back_to_review: Capability.meta({
      description:
        'Live test 24 Dec 2026 (G1.7): allowed when the request is on the waiting list and the person has Approve relief, so POST .../waiting-list/back-to-review will take it. Otherwise a reason: DECISION_STAGE_REQUIRED (not on the waiting list) or MISSING_ACTION (Approve relief)',
    }),
  }),
  stock_effect: z.literal('none'),
  server_time: instant,
});
const decisionKey = z.object({
  contract: z.literal(DECISION),
  client_uuid: id,
  attempt_id: id,
  expected_intake_version: v,
  expected_operation_version: v,
  expected_mapping_version: v,
  expected_publication_id: id,
  expected_rule_revision: v,
  expected_material_hash: text,
  expected_identity_fingerprint: text,
  expected_coverage_generation: text,
  expected_scope_version: v,
  note: text.max(4000).nullable(),
  supporting_reference: text.max(2000).nullable(),
});
export const Decide = z.discriminatedUnion('decision', [
  decisionKey
    .extend({
      decision: z.literal('approve'),
      evaluation_binding: text.min(1),
      lines: z.tuple([z.object({ item_id: id, unit: StockUnit.strict(), quantity: Decimal }).strict()]),
      citizen_reason: text.max(2000).nullable(),
      /** Relief plan 4.6: approve as a make-up pack (uses `make_up_evaluation`'s binding); a second person approves it. */
      make_up: MakeUp.nullable().optional(),
    })
    .strict(),
  decisionKey
    .extend({
      decision: z.literal('decline'),
      evaluation_binding: text.nullable(),
      lines: z.tuple([]),
      citizen_reason: text.trim().min(1).max(2000),
    })
    .strict(),
]);
export const DecisionOriginal = z.object({
  namespace: z.literal(DECISION),
  kind: z.enum(['approve', 'decline']),
  client_uuid: id,
  attempt_id: id,
  actor_user_id: id,
  acting_person_id: text,
  intake_id: id,
  before_intake_version: v,
  intake_version: v,
  before_operation_version: v,
  operation_version: v,
  decision_id: id,
  decision_version: v,
  claim_id: id.nullable(),
  claim_version: v.nullable(),
  recorded_at: instant,
});
export const DecisionOutcome = z.object({ original: DecisionOriginal, current: Detail });
const MappingCurrent = z.object({
  contract: z.literal(MAPPING_RECOVERY),
  actor: Actor,
  intake: z.object({ id, version: v, stage: OwnIntake.shape.stage, need: text, original_program: Program.nullable(), family_label: text }),
  operation: z.object({ id, version: v }),
  applicable_assignment: Assignment,
  identity: OperationContext.shape.identity,
  mapping: Mapping.nullable(),
  manual_decision: ManualDecision.pick({ id: true, version: true, kind: true, recorded_at: true, citizen_reason: true }).nullable(),
  capabilities: z.object({ map: Capability }),
  read_effect: z.literal('none'),
  server_time: instant,
});
export const MappingOutcome = z.object({ original: MappingOriginal, current: MappingCurrent });
export const CoverageQuery = Paging.extend({ contract: z.literal(COVERAGE) }).strict();

/** Relief plan 4.5: put a request on the waiting list until its next pack date. */
export const MakeUpApproval = z
  .object({
    contract: z.literal(DECISION),
    client_uuid: id,
    attempt_id: id,
    expected_intake_version: v,
    approve: z.boolean(),
    /** Required to refuse: the family reads it. */
    reason: text.trim().min(1).max(2000).nullable(),
  })
  .strict();
export const WaitingList = z
  .object({
    contract: z.literal(DECISION),
    client_uuid: id,
    attempt_id: id,
    expected_intake_version: v,
    note: text.max(2000).nullable(),
  })
  .strict();
/**
 * Live test 24 Dec 2026 (G1.7): a request taken off the waiting list before its next pack date goes back to review now,
 * where it is decided as any other.
 */
export const BackToReviewOutcome = z.object({
  contract: z.literal(DECISION),
  intake_id: id,
  intake_version: v,
  stage: z.literal('under_review'),
  recorded_at: instant,
});
export const WaitingOutcome = z.object({
  contract: z.literal(DECISION),
  intake_id: id,
  intake_version: v,
  stage: z.literal('waiting'),
  eligible_from: z.iso.date(),
  recorded_at: instant,
});
