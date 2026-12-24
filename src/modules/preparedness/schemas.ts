import { z } from 'zod';
import { PeopleCount } from '../../lib/people-count.ts';

export const Domain = z.enum(['assistance', 'response', 'centres', 'relief', 'communication']);
export const Risk = z.enum(['high', 'moderate', 'low', 'unassessed']);
const text = (max = 1000) => z.string().trim().max(max);
const stamp = { actor_user_id: z.string(), at: z.string() };
export const Action = z.object({
  id: z.string(),
  domain: Domain,
  owner: text(200),
  evidence: text(),
  status: z.enum(['unknown', 'open', 'complete']),
  confirmed: z.object(stamp).nullable(),
});
const AssessmentFields = z
  .object({
    hazard: text(200),
    risk: Risk,
    source: text(),
    assessed_on: z.iso.date().nullable(),
    method: text(),
    expires_on: z.iso.date().nullable(),
    exposed_households: z.number().int().min(0).nullable(),
    vulnerable_groups: text(),
    household_refs: z.array(z.string().min(1)).max(200),
    assets: text(),
    assets_source: text(),
    capacity: z.number().int().min(0).nullable(),
    capacity_source: text(),
    gaps: text(),
  })
  .strict();
export const AssessmentData = AssessmentFields.extend({
  barangay_id: z.string(),
  barangay: z.string(),
  validation: z.object({
    state: z.enum(['draft', 'pending', 'validated']),
    source: z.string(),
    actor_user_id: z.string().nullable(),
    at: z.string().nullable(),
  }),
  publication: z.object({ ...stamp, revision: z.number().int() }).nullable(),
  actions: z.array(Action).length(5),
  recorded_by_user_id: z
    .string()
    .nullable()
    .optional()
    .meta({
      description:
        'E2E 10 Dec 2026: who last changed the assessment evidence (any field). Validation needs a different user: 403 ' +
        'INDEPENDENT_VALIDATION_REQUIRED. Absent on assessments last changed before this field existed (the history says who).',
    }),
});
export type AssessmentDataType = z.infer<typeof AssessmentData>;
const row = { id: z.string(), version: z.number().int(), created_at: z.string(), updated_at: z.string() };
const Assessment = AssessmentData.extend(row);
export const AssessmentWrite = z
  .object({
    expected_version: z.number().int().min(1),
    fields: AssessmentFields.extend({ exposed_households: PeopleCount.nullable(), capacity: PeopleCount.nullable() })
      .partial()
      .strict()
      .optional(),
    actions: z
      .array(
        z
          .object({ id: z.string(), owner: text(200).optional(), evidence: text().optional(), status: Action.shape.status.optional() })
          .strict(),
      )
      .max(5)
      .optional(),
    validation: z
      .object({ state: AssessmentData.shape.validation.shape.state, source: z.string().trim().min(1).max(1000) })
      .strict()
      .optional(),
  })
  .strict();
export const PublishWrite = z.object({ expected_version: z.number().int().min(1), published: z.boolean() }).strict();
export const Task = z.enum(['contact', 'support', 'plan', 'essentials', 'centre']);
const TaskState = z.enum(['unknown', 'todo', 'done']);
const Tasks = z.object({ contact: TaskState, support: TaskState, plan: TaskState, essentials: TaskState, centre: TaskState }).strict();
export const ChecklistData = z.object({
  owner_account_id: z.string(),
  family_id: z.string(),
  household_id: z.string(),
  barangay_id: z.string(),
  tasks: Tasks,
  context_revision: z.number().int(),
  risk_context: z.string(),
});
export type ChecklistDataType = z.infer<typeof ChecklistData>;
const Checklist = ChecklistData.extend(row);
export const ChecklistWrite = z.object({ expected_version: z.number().int().min(1), tasks: Tasks.partial().strict() }).strict();
export const PublicRisk = z.object({
  state: z.enum(['published', 'stale', 'unavailable']),
  reason: z.string().nullable(),
  barangay_id: z.string().nullable(),
  barangay: z.string().nullable(),
  hazard: z.string().nullable(),
  risk: Risk.nullable(),
  source: z.string().nullable(),
  assessed_on: z.string().nullable(),
  method: z.string().nullable(),
  expires_on: z.string().nullable(),
  revision: z.number().int().nullable(),
  freshness: z.enum(['current', 'stale', 'unknown']),
});
export const Group = z.enum(['validated', 'pending', 'stale', 'unassessed']);
export const StaffBundle = z.object({
  assessment: Assessment,
  freshness: PublicRisk.shape.freshness,
  group: Group,
  planning_only: z.literal(true),
});
export const PlanningItem = Action.extend({
  barangay_id: z.string(),
  barangay: z.string(),
  assessment_version: z.number().int(),
  planning_only: z.literal(true),
});
export const CitizenBundle = z.object({ checklist: Checklist, public_risk: PublicRisk });
export const History = z.object({
  ...row,
  entity: z.enum(['assessment', 'checklist']),
  entity_id: z.string(),
  actor_user_id: z.string().nullable(),
  actor_name: z.string().nullable().meta({
    description:
      'E2E 10 Dec 2026: display name of the signed-in staff person who acted (role-named sample staff), as GET /staff/audit-log gives it; null on rows recorded before and on system rows (never guessed)',
  }),
  actor_role: z.string().nullable().meta({
    description:
      'E2E 10 Dec 2026: role title that person held at the time; null on rows recorded before and on system rows (never guessed)',
  }),
  request_id: z.string().nullable(),
  reason: z.string().meta({
    description:
      'What the change was: `edit:<changed fields>:reopened:<checks reopened>` for an evidence or planning-check save, `validate:<state>` for a validation change with no evidence edit (E2E 10 Dec 2026; it was `edit::reopened:`), `publish` or `withdraw`.',
  }),
  before: z.unknown(),
  after: z.unknown(),
});
