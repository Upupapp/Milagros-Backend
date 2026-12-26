import { z } from 'zod';
import { Actor, Program, Assignment, Capability, Paging } from '../relief-intake/schemas.ts';
import { StockUnit } from '../relief/stock-schemas.ts';
import { Decimal } from '../relief/schemas.ts';
export const RULES = 'S07-PROGRAM-RULES-2',
  ASSESS = 'S07-RELIEF-ASSESSMENT-2';
const text = z.string(),
  raw = text.max(4000),
  id = z.uuid(),
  v = z.number().int().positive(),
  zero = z.number().int().nonnegative();
const yes = z.enum(['', 'yes', 'no']);
export const Form = z
  .object({
    eligibility_key: raw,
    cycle_id: raw,
    item_id: raw,
    quantity_kind: z.enum(['', 'exact', 'maximum']),
    quantity_raw: raw,
    citizen_selectable: yes,
    citizen_quantity_mode: z.enum(['', 'no_quantity', 'explicit_choices']),
    citizen_quantities_raw: raw,
    coverage_unit: z.enum(['', 'canonical_family', 'canonical_person']),
    repeat_rule: z.enum(['', 'once_per_cycle', 'within_published_quantity_cap']),
    reservation_lifetime: z.enum(['', 'no_auto_expiry', 'duration']),
    reservation_seconds_raw: raw,
    stock_expiry: z.enum(['', 'known_current_or_not_applicable']),
    separate_approver_issuer: yes,
    separate_issuer_receiver: yes,
    receipt_mode: z.enum(['', 'full_usable_only', 'record_variance_for_assigned_resolution']),
    distinct_delivery_required: yes,
    supporting_reference_raw: raw,
    source_note_raw: raw,
    // Relief plan 4.3 (owner's decisions D1–D5, 18 Dec 2026): the allowance, in place of "once per round". Optional, so
    // forms saved before it keep loading; a rule without a period keeps its old repeat rule.
    allowance_period: z.enum(['', 'rolling_days', 'calendar_week', 'calendar_month', 'once_per_operation']).optional(),
    allowance_days_raw: raw.optional(),
    allowance_evacuation_days_raw: raw.optional(),
    allowance_count_from: z.enum(['', 'received', 'approved']).optional(),
    allowance_cap_raw: raw.optional(),
    large_family_min_raw: raw.optional(),
    large_family_extra_raw: raw.optional(),
  })
  .strict();
/** What a family (or person) can get and how often in an operation (relief plan 4.3). */
export const Allowance = z.object({
  period: z.enum(['rolling_days', 'calendar_week', 'calendar_month', 'once_per_operation']),
  days: z.number().int().min(1).max(365).nullable(),
  evacuation_centre_days: z.number().int().min(1).max(365).nullable(),
  count_from: z.enum(['received', 'approved']),
  operation_cap: z.number().int().min(1).max(100).nullable(),
  large_family: z.object({ min_members: z.number().int().min(2).max(30), extra_amount: Decimal }).nullable(),
});
export const Material = z.object({
  program_key: text,
  eligibility: z.object({
    kind: z.literal('published_program'),
    service_version: v,
    window_version: zero,
    subject: z.literal('canonical_request_owner'),
  }),
  cycle_id: id,
  items: z.tuple([
    z.object({
      item_id: id,
      unit: StockUnit,
      quantity_rule: z.object({ kind: z.enum(['exact', 'maximum']), amount: Decimal }),
      citizen_selectable: z.boolean(),
      citizen_quantity_choices: z.array(Decimal).nullable(),
    }),
  ]),
  coverage: z.object({
    unit: z.enum(['canonical_family', 'canonical_person']),
    shared_family_centre_history_required: z.literal(true),
    repeat: z.enum(['once_per_cycle', 'within_published_quantity_cap']),
    allowance: Allowance.optional(),
  }),
  reservation: z.object({
    validity: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('no_auto_expiry') }),
      z.object({ kind: z.literal('duration'), seconds: v }),
    ]),
    pre_release_cancellation: z.literal('assigned_staff'),
    expiry_after_release: z.literal('not_a_stock_return'),
  }),
  stock_expiry: z.object({ supported_lots: z.literal('known_current_or_not_applicable') }),
  actors: z.object({ separate_approver_issuer: z.boolean(), separate_issuer_receiver: z.boolean() }),
  receipt: z.object({ mode: z.enum(['full_usable_only', 'record_variance_for_assigned_resolution']) }),
  delivery: z.object({ distinct_record_required: z.boolean() }),
  supporting_reference: text.nullable(),
  source_note: text.nullable(),
});
/** @public Used as `typeof <namespace>.Eligibility` through a namespace import, which knip does not count. */
export const Eligibility = z.object({
  key: text,
  label: text,
  program_key: text,
  service_version: v,
  window_version: zero,
  source_hash: text,
});
const office = z.object({ id, label: text });
/** @public Used as `typeof <namespace>.Cycle` through a namespace import, which knip does not count. */
export const Cycle = z.object({ id, version: v, label: text, office, opens_at: text, closes_at: text, active: z.boolean() });
export const Item = z.object({ id, version: v, label: text, office, unit: StockUnit, active: z.boolean() });
const Issue = z.object({
  field: z.enum(Object.keys(Form.shape) as [keyof z.infer<typeof Form>, ...(keyof z.infer<typeof Form>)[]]),
  code: text,
  detail: text,
  severity: z.enum(['error', 'warning']),
});
/** @public Used as `typeof <namespace>.Preview` through a namespace import, which knip does not count. */
export const Preview = z.object({
  material: Material.nullable(),
  material_hash: text.nullable(),
  issues: z.array(Issue),
  not_applicable_fields: z.array(Issue.shape.field),
});
export const Draft = z.object({ id, version: v, form: Form, form_hash: text, preview: Preview, updated_at: text });
export const Publication = z.object({ id, revision: v, material: Material, material_hash: text, published_at: text, actor: Actor });
export const Head = z.object({
  id,
  version: v,
  program_key: text,
  publication_sequence: zero,
  active: Publication.nullable(),
  draft: Draft.nullable(),
  last_revocation: z.object({ publication_id: id, revision: v, reason: text, recorded_at: text }).nullable(),
});
const Ledger = z.object({
  id,
  action: z.enum(['save_draft', 'publish', 'revoke']),
  actor: Actor,
  actor_label: text,
  recorded_at: text,
  record_version: v,
  draft_version: v.nullable(),
  publication_revision: v.nullable(),
});
/** Sakuna live test S7.11 (25 Dec 2026): an allowance saved as a draft and not published (relief-rules/pending.ts). */
export const PendingDraft = z.object({
  draft_version: v,
  saved_at: text,
  cycle_id: id.nullable().meta({ description: 'The relief operation the draft names; null when it names none yet' }),
  moves_operation: z.boolean().meta({ description: 'The draft names another operation than the published allowance: an unfinished move' }),
});
export const RuleContext = z.object({
  contract: z.literal(RULES),
  actor: Actor,
  program: Program,
  applicable_assignment: Assignment.nullable(),
  head: Head.nullable(),
  options: z.object({ eligibility: z.array(Eligibility), cycles: z.array(Cycle), items: z.array(Item), complete: z.literal(true) }),
  capabilities: z.object({ save_draft: Capability, publish: Capability, revoke: Capability }),
  history: z.array(Ledger),
  history_complete: z.boolean(),
  server_time: text,
  draft_pending: PendingDraft.nullable()
    .optional()
    .meta({
      description:
        'Sakuna live test S7.11 (25 Dec 2026): the saved draft is newer than the last publish and differs from what is published; null when nothing is waiting. ' +
        'moves_operation: it moves the program to another operation (finish it with POST …/rules/move, or publish it)',
    }),
});
export const RulePrograms = z.object({
  contract: z.literal(RULES),
  actor: Actor,
  items: z.array(z.object({ program: Program, applicable_assignment: Assignment.nullable(), can_open: Capability })),
  next_cursor: text.nullable(),
  complete_page: z.literal(true),
  server_time: text,
});
export const RuleQuery = Paging.extend({ contract: z.literal(RULES) }).strict();
const key = z.object({ contract: z.literal(RULES), client_uuid: id, attempt_id: id });
const expectation = { expected_record_version: zero, expected_draft_version: zero, expected_active_revision: v.nullable() };
export const Save = key.extend({ ...expectation, draft_form: Form }).strict();
export const Publish = key
  .extend({ ...expectation, reviewed_form_hash: text.regex(/^[a-f0-9]{64}$/), reviewed_material_hash: text.regex(/^[a-f0-9]{64}$/) })
  .strict();
/**
 * Sakuna live test S7.11 (25 Dec 2026): move a program's published allowance to another relief operation in one step
 * (the draft saved and published together), so leaving the page can not leave it half done.
 */
export const Move = key.extend({ ...expectation, cycle_id: id }).strict();
export const Revoke = key
  .extend({ expected_record_version: zero, expected_active_revision: v, reason: text.trim().min(1).max(2000) })
  .strict();
export const RuleOriginal = z.object({
  namespace: z.literal(RULES),
  client_uuid: id,
  attempt_id: id,
  kind: z.enum(['save_draft', 'publish', 'revoke']),
  actor_user_id: id,
  acting_person_id: text,
  program_key: text,
  record_id: id,
  before_version: zero,
  record_version: v,
  draft_id: id.nullable(),
  draft_version: v.nullable(),
  publication_id: id.nullable(),
  publication_revision: v.nullable(),
  material_hash: text.nullable(),
  recorded_at: text,
});
export const RuleOutcome = z.object({ original: RuleOriginal, current: RuleContext });
export const Mapping = z.object({
  version: v,
  program: Program,
  publication: z.object({ id, revision: v, material_hash: text }),
  eligibility: Eligibility,
  cycle: Cycle,
  line: z.object({ item: Item, quantity: Decimal }),
  identity_fingerprint: text,
  coverage_generation: text.nullable(),
  recorded_at: text,
  actor: Actor,
  assignment_id: id,
  assignment_version: v,
});
const reasons = z.array(z.object({ code: text, detail: text }));
const Coverage = z.object({
  status: z.enum(['current', 'unknown', 'overlap', 'changed']),
  complete_family_and_centre: z.boolean(),
  generation: text.nullable(),
  checked_at: text.nullable(),
  reasons,
  entries: z.array(
    z.object({
      id,
      target_kind: z.enum(['family', 'person', 'centre']),
      target_label: text,
      quantity: Decimal,
      unit_code: text,
      stage: text,
    }),
  ),
});
export const Evaluation = z.object({
  status: z.enum(['eligible', 'ineligible', 'needs_configuration', 'needs_verification']),
  intake_id: id,
  intake_version: v,
  operation_version: zero,
  mapping_version: zero,
  publication_id: id.nullable(),
  publication_revision: v.nullable(),
  material_hash: text.nullable(),
  identity_fingerprint: text,
  coverage_generation: text.nullable(),
  binding: text.nullable(),
  reasons,
  evaluated_at: text,
  valid_until: text.nullable(),
  manual_approval_recorded: z.literal(false),
  stock_effect: z.literal('none'),
});
/** A pack the family got (received) or was approved for, on a Manila day (Ella, 20 Dec 2026). */
const FamilyPack = z.object({
  cycle_id: id,
  date: z.iso.date(),
  quantity: Decimal,
  unit_code: text,
  stage: z.enum(['approved', 'received']),
  make_up: z.boolean(),
  by_list: z.boolean().optional().meta({ description: 'Handed out from an approved list: there is no request to open' }),
});
export const OperationContext = z.object({
  contract: z.literal(ASSESS),
  actor: Actor,
  intake: z.object({
    id,
    version: v,
    stage: z.literal('under_review'),
    need: text,
    original_program: Program.nullable(),
    family_label: text,
  }),
  operation: z.object({ id: id.nullable(), version: zero }),
  applicable_assignment: Assignment.nullable(),
  /**
   * publication, cycle and items are the program's newest relief operation. operations (Ella, 20 Dec 2026) are every
   * relief operation still open that a request can go into, the newest first, each with the family's last pack in it;
   * family_last_pack is the family's last pack from any operation of the program.
   */
  programs: z.array(
    z.object({
      program: Program,
      publication: Publication,
      cycle: Cycle,
      items: z.array(Item),
      /**
       * The program as it is now (26 Dec 2026). When its versions differ from the publication's (`material.eligibility`),
       * the program changed after its allowance was published: mapping is refused until the allowance is published again.
       */
      eligibility: Eligibility,
      operations: z.array(
        z.object({
          publication: Publication,
          cycle: Cycle,
          items: z.array(Item),
          latest: z.boolean(),
          family_last_pack: FamilyPack.nullable(),
        }),
      ),
      family_last_pack: FamilyPack.extend({ operation_label: text.nullable() }).nullable(),
    }),
  ),
  identity: z.object({
    status: z.enum(['current', 'needs_verification']),
    source_label: text.nullable(),
    fingerprint: text,
    checked_at: text,
    reasons,
  }),
  coverage: Coverage,
  mapping: Mapping.nullable(),
  evaluation: Evaluation.nullable(),
  capabilities: z.object({ map: Capability, evaluate: Capability }),
  manual_decision: z.null(),
  stock_effect: z.literal('none'),
  server_time: text,
});
export const MapBody = z
  .object({
    contract: z.literal(ASSESS),
    client_uuid: id,
    attempt_id: id,
    expected_intake_version: v,
    expected_operation_version: zero,
    expected_identity_fingerprint: text,
    expected_coverage_generation: text.nullable(),
    program_key: text.min(1),
    expected_publication_id: id,
    expected_rule_revision: v,
    expected_material_hash: text,
    cycle_id: id,
    expected_cycle_version: v,
    line: z.object({ item_id: id, unit: StockUnit.strict(), quantity: Decimal }).strict(),
  })
  .strict();
export const MappingOriginal = z.object({
  namespace: z.literal(ASSESS),
  client_uuid: id,
  attempt_id: id,
  kind: z.literal('map'),
  actor_user_id: id,
  acting_person_id: text,
  intake_id: id,
  intake_version: v,
  operation_id: id,
  before_version: zero,
  operation_version: v,
  mapping_version: v,
  publication_id: id,
  publication_revision: v,
  assignment_id: id,
  assignment_version: v,
  recorded_at: text,
});
export const MappingOutcome = z.object({ original: MappingOriginal, current: OperationContext });
export type HeadData = {
  program_key: string;
  publication_sequence: number;
  active: z.infer<typeof Publication> | null;
  draft: z.infer<typeof Draft> | null;
  last_revocation: z.infer<typeof Head>['last_revocation'];
};
export type OperationData = { intake_id: string; mapping: z.infer<typeof Mapping> };
export type FormType = z.infer<typeof Form>;

/** Relief plan 4.2: who "Stop giving relief now" would affect, counted before it is saved. */
export const RevokeImpact = z.object({
  contract: z.literal(RULES),
  program_key: text,
  approved: zero.meta({
    description: 'Approved or reserved, the pack still in the warehouse; the released ones are in released, not here',
  }),
  released: zero.meta({ description: 'The pack left the warehouse and is not recorded as received' }),
  under_review: zero.meta({
    description: 'Under review, an appeal and a make-up pack waiting for its second approval included (25 Dec 2026)',
  }),
  waiting: zero,
  server_time: text,
});
