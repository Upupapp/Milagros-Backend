import { z } from 'zod';
import { PeopleCount } from '../../lib/people-count.ts';
const id = z.uuid(),
  n = z.number().int().nonnegative().safe(),
  v = z.number().int().positive().safe(),
  sha = z.string().regex(/^[a-f0-9]{64}$/),
  text = z
    .string()
    .min(1)
    .max(2000)
    .refine((s) => s.trim().length > 0),
  date = z.iso.datetime({ offset: true });
export const Row = { id, version: v, created_at: z.string(), updated_at: z.string() };
export const Fact = z.enum(['unknown', 'yes', 'no']);
const AssignmentData = z.object({
  centre_id: id,
  person_id: z.string(),
  manager: z.boolean(),
  mdrrmo: z.boolean(),
  mdrrmo_office_id: id.nullable(),
});
export const Assignment = AssignmentData.extend(Row);
export const Material = z
  .object({
    source: text,
    source_revision: text,
    evidence: z
      .array(z.object({ id, version: v }).strict())
      .min(1)
      .max(200),
    effective: date,
    expires: date.nullable(),
    centre_limit: n.nullable(),
    ready: Fact,
    rooms: z
      .array(z.object({ room_id: id, limit: n.nullable(), ready: Fact, accessible: Fact, medical: Fact, assisted: Fact }).strict())
      .min(1)
      .max(200),
    opening: z
      .object({
        intent: z.enum(['establish', 'preserve', 'reconcile']),
        source: text,
        remaining_present: n.nullable(),
        remaining_reserved: n.nullable(),
        basis_reviewed: z.boolean(),
        non_overlap: z.boolean(),
      })
      .strict(),
  })
  .strict();
/** The readiness figures as staff send them. */
const MaterialWrite = Material.extend({
  centre_limit: PeopleCount.nullable(),
  rooms: z
    .array(Material.shape.rooms.element.extend({ limit: PeopleCount.nullable() }).strict())
    .min(1)
    .max(200),
  opening: Material.shape.opening
    .extend({ remaining_present: PeopleCount.nullable(), remaining_reserved: PeopleCount.nullable() })
    .strict(),
}).strict();
const Person = z.object({
  member_id: id,
  family_id: id,
  aggregate_id: id,
  room_id: id,
  label: z.string(),
  barangay_id: id,
  identity_key: z.string(),
  mobility: z.enum(['unknown', 'none', 'required']),
  medical: z.enum(['unknown', 'none', 'required']),
  assisted: z.enum(['unknown', 'none', 'required']),
});
const Totals = z.object({ present: n, present_families: n, reserved: n, reserved_families: n });
const EvidenceReference = z.object({
  id,
  version: v,
  kind: z.enum(['capacity', 'assessment', 'service']),
  room_id: id.nullable(),
  subject: z.string(),
  status: z.enum(['Not assessed', 'Ready', 'Being set up', 'Attention', 'Unavailable']),
  source: z.string(),
  source_revision: z.string(),
  effective: date.nullable(),
  expires: date.nullable(),
  withdrawn: z.boolean(),
  bindings: z.object({ profile_revision: v, inventory_revision: v, policy_revision: v }),
  authorization: z.literal('unverified'),
  current: z.boolean(),
  reasons: z.array(z.string()),
});
export const Counts = Totals.extend({ rooms: z.array(Totals.extend({ room_id: id })) });
export const Basis = z.object({
  centre_id: id,
  configuration_id: id,
  profile_revision: v,
  configuration_version: v,
  inventory_revision: v,
  dependency_revision: v,
  policy_revision: v,
  source_hash: sha,
  membership_hash: sha,
  needs_hash: sha,
  population_hash: sha,
  placement_hash: sha.optional().meta({
    description: 'Who is present or reserved in which room, without their needs or household details. Absent on older saved bases.',
  }),
  basis_hash: sha,
  counter_version: n,
  opening_generation: n,
  rooms: z.array(z.object({ room_id: id, zone_id: id, name: z.string() })),
  evidence: z.array(EvidenceReference),
  present: z.array(Person),
  reservations: z.array(Person.extend({ transfer_id: id })),
  scope_centre_ids: z.array(id),
  scope_barangay_ids: z.array(id),
  counts: Counts,
  checked_at: z.string(),
});
const Submission = z.object({
  id,
  material_version: v,
  material_hash: sha,
  basis_hash: sha,
  preparer_user_id: id,
  preparer_person_id: z.string(),
  assignment_id: id,
  assignment_version: v,
  recorded_at: z.string(),
});
const Decision = z.object({
  id,
  submission_id: id,
  kind: z.enum(['approved', 'changes_requested']),
  reason: text,
  actor_user_id: id,
  acting_person_id: z.string(),
  assignment_id: id,
  assignment_version: v,
  material_version: v,
  source_hash: sha,
  opening_generation: n,
  counter_version: n,
  recorded_at: z.string(),
});
const DeclarationData = z.object({
  centre_id: id,
  material_version: v,
  material: Material,
  material_basis: Basis,
  state: z.enum(['draft', 'submitted', 'approved', 'changes_requested']),
  submission: Submission.nullable(),
  decision: Decision.nullable(),
});
export const Declaration = DeclarationData.extend(Row);
const CounterData = z.object({
  centre_id: id,
  generation: v,
  population_hash: sha,
  placement_hash: sha.optional().meta({
    description:
      'The placements this count was saved for. Absent on a count saved before 16 Dec 2026, which is matched on `population_hash`.',
  }),
  counts: Counts,
});
export const Counter = CounterData.extend(Row);
export const Receipt = z.object({
  namespace: z.literal('S05-READINESS-1'),
  client_uuid: id,
  kind: z.enum(['assignment', 'material', 'submit', 'decision']),
  centre_id: id,
  declaration_id: id.nullable(),
  declaration_version: n,
  material_version: n,
  assignment_target: z.string().nullable(),
  assignment_version: n,
  decision_id: id.nullable(),
  opening_generation: n,
  counter_version: n,
  actor_user_id: id,
  acting_person_id: z.string(),
  recorded_at: z.string(),
});
export const DeclarationView = Declaration.omit({ material: true, material_basis: true, submission: true, decision: true }).extend({
  material: Material.nullable(),
  material_basis: Basis.nullable(),
  submission: Submission.nullable(),
  decision: Decision.nullable(),
});
export const View = z.object({
  contract: z.literal('S05-READINESS-1'),
  centre: z.object({ id, name: z.string(), profile_revision: v, configuration_id: id.nullable() }),
  actor: z.object({ user_id: id, person_id: z.string(), viewing_as: z.boolean() }),
  assignment: Assignment.nullable(),
  capabilities: z.object({
    prepare: z.boolean(),
    submit: z.boolean(),
    approve: z.boolean(),
    view_private: z.boolean(),
    view_history: z.boolean(),
    assign: z.boolean(),
  }),
  basis: Basis.nullable(),
  families_inside: z
    .array(
      z.object({
        aggregate_id: id,
        family_id: id,
        family_name: z.string(),
        members: z.number().int().meta({ description: 'How many people the family has now, here or not.' }),
        not_checked_in: z
          .array(z.string())
          .meta({ description: 'Names of those who can still be checked in: at no center, and not on the way to one.' }),
      }),
    )
    .meta({
      description: 'The families with someone present in `basis`, by name; empty without it. Not part of what is approved.',
    }),
  declaration: DeclarationView.nullable(),
  submission_current: z.boolean().nullable().optional().meta({
    description:
      "While it waits for approval: whether it can still be approved as it was sent. False once the center's profile or setup changed; people leaving or a need saved meanwhile don't change it. Null when nothing waits, or when it can't be told.",
  }),
  in_force: z
    .object({
      approved_at: z.string(),
      expires: z.string().nullable().meta({ description: 'The earliest end: its own, or the one in the newest version.' }),
      centre_limit: n.nullable(),
      rooms: z.array(
        z.object({
          room_id: id,
          name: z.string(),
          limit: n.nullable(),
          usable: z.boolean().meta({ description: 'False when the newest version leaves it out or says it is not ready.' }),
          accessible: Fact,
          medical: Fact,
          assisted: Fact,
        }),
      ),
    })
    .nullable()
    .optional()
    .meta({
      description:
        'The last approved readiness, which check-in goes by until the next one is approved (since 28 Dec 2026): a newer version that is a draft, waits or was returned does not end it, unless one said the center is not ready. A changed profile or setup ends it. The numbers are as they count now: the newest version can only lower them. Null when the center was never approved, or without the private details. `applicability` says whether anyone can be checked in.',
    }),
  newer_reasons: z.array(z.string()).nullable().optional().meta({
    description: 'What the newer version (a draft, sent or returned) still lacks before it can be approved. Null when there is none.',
  }),
  counter: Counter.nullable(),
  applicability: z.object({
    available: z.boolean(),
    reasons: z.array(z.string()),
    attention: z.array(z.string()).meta({
      description:
        "About people inside, or on their way: PERSON_SUPPORT_UNAVAILABLE (their room can't give the help they need), PERSON_NEEDS_UNKNOWN (their needs aren't recorded). Move them or record the needs. Check-in stays open (since 26 Dec 2026; they stood in `reasons` before).",
    }),
    source_authority: z.enum(['unavailable', 'approved_current']),
    physical_execution: z.enum(['unavailable', 'arrival_only']),
  }),
  server_time: z.string(),
});
export const Outcome = z.object({ original: Receipt, current: View });
const Key = z.object({ client_uuid: id, expected_version: n }).strict();
export const SaveBody = Key.extend({ expected_material_version: n, expected_basis_hash: sha, material: MaterialWrite }).strict();
export const SubmitBody = Key.extend({ expected_material_version: v, expected_basis_hash: sha }).strict();
export const DecideBody = SubmitBody.extend({
  submission_id: id,
  decision: z.enum(['approved', 'changes_requested']),
  reason: text,
}).strict();
export const AssignBody = Key.extend({ manager: z.boolean(), mdrrmo: z.boolean(), mdrrmo_office_id: id.nullable() }).strict();
/** Kim, 16 Dec 2026: who sends a center for approval and who approves it, chosen together (null = no one). */
const sees_inside = z.boolean().meta({
  description: 'False when a family recorded at this center is outside their own access, so they could neither send nor approve it.',
});
const TeamPerson = z.object({
  person_id: z.string(),
  name: z.string(),
  role: z.string(),
  version: z.number().int().nonnegative(),
  sees_inside,
  has_access: z.boolean().meta({
    description:
      'False when they lack what saving the team gives: Center configuration (View) for a manager, My work queue (View), which shows the notification bell, for an approver.',
  }),
});
export const Team = z.object({
  managers: z.array(TeamPerson),
  approvers: z.array(TeamPerson),
  /** Filled only for someone who may assign. `self` is the caller, who can keep a role but not take one. */
  candidates: z.array(
    z.object({
      person_id: z.string(),
      name: z.string(),
      role: z.string(),
      can_manage: z.boolean(),
      can_approve: z.boolean(),
      sees_inside,
      self: z.boolean(),
    }),
  ),
  can_assign: z.boolean(),
  /** Changes whenever an assignment of this center does; the save sends it back. */
  revision: z.string(),
});
export const TeamBody = z
  .object({
    client_uuid: id,
    expected_revision: z.string().min(1).max(200),
    manager_person_id: z.string().min(1).nullable(),
    approver_person_id: z.string().min(1).nullable(),
  })
  .strict();
export type AssignmentType = z.infer<typeof Assignment>;
export type MaterialType = z.infer<typeof Material>;
export type BasisType = z.infer<typeof Basis>;
export type DeclarationType = z.infer<typeof Declaration>;
export type CounterType = z.infer<typeof Counter>;
export type ReceiptType = z.infer<typeof Receipt>;
