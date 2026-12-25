import { z } from 'zod';
import { PhysicalConfirmation, Placement, Stay, Transfer } from './transitions.ts';
import { VulnerabilityState } from '../residents/vulnerability-schemas.ts';

const Text = z.string().trim().min(1).max(2000);
export const MemberIds = z
  .array(z.uuid())
  .min(1)
  .max(31)
  .refine((v) => new Set(v).size === v.length, 'Duplicate member selection');
const Row = { id: z.uuid(), version: z.number().int().positive(), created_at: z.string(), updated_at: z.string() };
export const FamilyDisplay = z.object({
  family_name: z.string(),
  members: z.array(z.object({ member_id: z.uuid(), name: z.string(), is_head: z.boolean() })),
});
/** Why a family on a staff list needs its household record checked (edge check X5, 25 Dec 2026). */
export const FamilyCheck = z.object({ code: z.string(), message: z.string() });
export const OwnRequest = z.object({
  id: z.uuid(),
  version: z.number().int().positive(),
  request: z.string(),
  state: z.literal('requested'),
  created_at: z.string(),
});
export const CommandReceipt = z.object({
  client_uuid: z.uuid(),
  kind: z.enum(['assistance', 'assistance_request']),
  result_id: z.uuid(),
  result_version: z.number().int().positive(),
  aggregate_id: z.uuid(),
  server_time: z.string(),
});
const StateSchema = z.object({ stays: z.array(Stay), transfers: z.array(Transfer) });
export const AggregateData = z.object({
  family_id: z.uuid(),
  household_id: z.uuid(),
  owner_account_id: z.uuid(),
  owner_user_id: z.uuid().nullable().meta({
    description: 'The resident app user who owns the family; null when the family has no app sign-in (added by staff or imported).',
  }),
  barangay_id: z.uuid(),
  office_id: z.uuid(),
  state: StateSchema,
});
export const Aggregate = AggregateData.extend(Row);
const Paging = z.object({ limit: z.coerce.number().int().min(1).max(50).default(25), cursor: z.string().optional() });
/** The registered families' filters (edge check X3, 25 Dec 2026), all applied before the page. */
export const FamilyListQuery = Paging.extend({
  centre_id: z.uuid().optional().meta({ description: 'Only families with a member checked in at this center now' }),
  barangay: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .meta({ description: "Only families registered from this barangay, by name. 403 OUT_OF_SCOPE outside the person's barangays" }),
  barangay_id: z.uuid().optional().meta({ description: 'As `barangay`, by id' }),
  status: z
    .enum(['inside', 'transit', 'left', 'none'])
    .optional()
    .meta({
      description:
        'inside: a member is checked in now; transit: a member is on the way to another center; left: everyone checked in ' +
        'has checked out; none: registered, never checked in',
    }),
  q: z
    .string()
    .trim()
    .max(100)
    .refine((s) => s.length !== 1, 'Type at least 2 letters of the name')
    .optional()
    .meta({
      description:
        "Name search, at least 2 characters (empty means none), ignoring case and accents: the family name, its head's name " +
        "or any member's name contains it",
    }),
});
const Key = z.object({ client_uuid: z.uuid(), expected_version: z.number().int().positive() }).strict();
export const RegistryInput = z.object({ client_uuid: z.uuid(), family_id: z.uuid(), office_id: z.uuid() }).strict();
const DraftFields = z
  .object({
    purpose: z.enum(['arrival', 'departure', 'receipt', 'checkout']),
    member_ids: MemberIds,
    placement: Placement.nullable(),
    transfer_id: z.uuid().nullable(),
    destination: z.string().trim().max(2000),
    follow_up: z.string().trim().max(2000),
  })
  .strict();
export const DraftCreate = Key.extend({ fields: DraftFields }).strict();
export const DraftEdit = Key.extend({ fields: DraftFields }).strict();
const DraftData = DraftFields.extend({
  aggregate_id: z.uuid(),
  actor_user_id: z.uuid(),
  aggregate_version: z.number().int().positive(),
  selection_revision: z.number().int().positive(),
  identity_fingerprint: z.string(),
  needs_revision: z.number().int().nonnegative(),
  confirmation: PhysicalConfirmation.nullable(),
  confirmation_evidence: z.object({ kind: z.enum(['manual', 'resident_qr']), source: z.string() }).nullable(),
  consumed_at: z.string().nullable(),
});
export const Draft = DraftData.extend(Row);
export const ConfirmInput = Key.extend({
  physical_confirmed: z.literal(true),
  identity: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('manual'), source: Text }).strict(),
    z.object({ kind: z.literal('resident_qr'), token: Text }).strict(),
  ]),
}).strict();
const CentreVersions = z.record(z.uuid(), z.number().int().positive());
export const Operate = Key.extend({ draft_id: z.uuid(), centre_versions: CentreVersions }).strict();
export const Reserve = Key.extend({
  transfer_id: z.uuid(),
  member_ids: MemberIds,
  destination: Placement,
  centre_versions: CentreVersions,
}).strict();
export const Cancel = Key.extend({ transfer_id: z.uuid(), centre_versions: CentreVersions }).strict();
/**
 * E2E1-06: a required text whose 400 names the field as the portal form labels it ("Assistance kind is required"),
 * in details[].message and the top-level message, as the advisory forms do (Final-QA L-2). Validation is unchanged:
 * trimmed, 1 to `max` characters.
 */
const told = (name: string, max = 2000) =>
  z
    .string({ error: `${name} is required` })
    .trim()
    .min(1, { error: `${name} is required` })
    .max(max, { error: `${name} must be at most ${max} characters` });
const capped = (name: string, max: number) =>
  z
    .string({ error: `${name} must be text` })
    .trim()
    .max(max, { error: `${name} must be at most ${max} characters` });
const AssistanceFields = z
  .object({
    kind: told('Assistance kind'),
    provider: told('Recorded provider'),
    occurred_at: z.iso.datetime({
      offset: true,
      error: 'Give the time it was performed (Performed at) as a date and time with its UTC offset',
    }),
    follow_up: told('Required follow-up'),
    citizen_summary: capped('Resident-safe summary', 2000),
    private_note: capped('Private staff note', 4000),
  })
  .strict();
export const AssistanceInput = Key.extend({ fields: AssistanceFields }).strict();
const AssistanceData = AssistanceFields.extend({
  aggregate_id: z.uuid(),
  actor_user_id: z.uuid(),
  state: z.enum(['follow_up_pending', 'completed']),
  completion_source: z.string().nullable(),
  relief_dependency: z.literal('unavailable'),
});
export const Assistance = AssistanceData.extend(Row);
const AssistanceRequestData = z.object({
  aggregate_id: z.uuid(),
  owner_user_id: z.uuid(),
  request: Text,
  state: z.literal('requested'),
});
export const AssistanceRequest = AssistanceRequestData.extend(Row);
/** Help a family asked for in the app and nobody answered yet, as the staff list shows it (C10, 25 Dec 2026). */
export const OpenAssistanceRequest = AssistanceRequest.pick({ id: true, aggregate_id: true, request: true, created_at: true }).extend({
  family_name: z.string(),
  centre_names: z.array(z.string()).meta({
    description: 'The center where members of the family are checked in now; more than one when they are apart, empty when nobody is.',
  }),
});
export const RequestInput = z.object({ client_uuid: z.uuid(), request: Text }).strict();
export const CompleteInput = Key.extend({ source: Text }).strict();
export const HistoryDetail = z.object({
  member_ids: z.array(z.uuid()),
  destination: z.string(),
  follow_up: z.string(),
  transfer_id: z.uuid().nullable(),
});
export const History = z.object({
  ...Row,
  aggregate_id: z.uuid(),
  action: z.string(),
  actor_user_id: z.uuid(),
  acting_person_id: z.string(),
  snapshot: Aggregate,
  detail: HistoryDetail.nullable(),
});
export const StaffBundle = z.object({
  aggregate: Aggregate,
  display: FamilyDisplay,
  office: z.object({ id: z.uuid(), name: z.string() }),
  server_time: z.string(),
  freshness: z.literal('server_rechecked'),
  dependencies: z.object({ admission: z.enum(['unavailable', 'test_only']), relief: z.literal('unavailable') }),
  private_needs: VulnerabilityState.nullable(),
  identity_current: z.boolean(),
  family_check: FamilyCheck.optional().meta({
    description:
      "In the list only: the family's household record can't be read as it stands (its parts disagree, one is missing, or " +
      'the account is blocked), with the reason. Its evacuation record is listed with no members named, `private_needs` ' +
      'null and `identity_current` false; opening it gives the same reason.',
  }),
});
export const MutationResult = z.object({ snapshot: Aggregate, current: StaffBundle });
export const OwnBundle = z.object({
  family_id: z.uuid(),
  version: z.number().int().nonnegative(),
  member_states: z.array(
    z.object({ member_id: z.uuid(), state: z.enum(['present', 'in_transit', 'departed']), centre_id: z.uuid().nullable() }),
  ),
  assistance: z.array(
    z.object({
      id: z.uuid(),
      kind: z.string(),
      occurred_at: z.string(),
      summary: z.string(),
      state: z.string(),
      relief_dependency: z.literal('unavailable'),
    }),
  ),
  server_time: z.string(),
  freshness: z.literal('server_rechecked'),
  admission_dependency: z.enum(['unavailable', 'test_only']),
});
export type AggregateData = z.infer<typeof AggregateData>;
export type DraftRow = z.infer<typeof Draft>;
export type AssistanceRow = z.infer<typeof Assistance>;

/** Independent safe assistance read; physical state and admission are deliberately absent. */
export const OwnAssistance = OwnBundle.pick({ family_id: true, version: true, assistance: true, server_time: true, freshness: true });
