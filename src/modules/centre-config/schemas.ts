import { z } from 'zod';
import { PeopleCount } from '../../lib/people-count.ts';
const text = z.string().trim().max(2000),
  name = z.string().trim().min(1).max(160),
  date = z.iso.datetime({ offset: true }).nullable();
const Zone = z.object({ id: z.uuid(), name, archived: z.boolean() }).strict();
const Room = z
  .object({
    id: z.uuid(),
    zone_id: z.uuid(),
    name,
    people: z.number().int().nonnegative().safe().nullable(),
    accessible: z.enum(['Unknown', 'Yes', 'No']),
    restrictions: text,
    archived: z.boolean(),
  })
  .strict();
export const Inventory = z.object({ zones: z.array(Zone).max(100), rooms: z.array(Room).max(200) }).strict();
/** The rooms as staff send them. */
export const InventoryWrite = Inventory.extend({ rooms: z.array(Room.extend({ people: PeopleCount.nullable() })).max(200) }).strict();
export const EvidenceFields = z
  .object({
    kind: z.enum(['capacity', 'assessment', 'service']),
    withdrawn: z.boolean().default(false),
    subject: name,
    claimed_assessor: text,
    qualification_source: text,
    status: z.enum(['Not assessed', 'Ready', 'Being set up', 'Attention', 'Unavailable']),
    room_id: z.uuid().nullable(),
    limit: z.number().int().nonnegative().safe().nullable(),
    unit: z.literal('people'),
    source: text,
    source_revision: text,
    effective: date,
    expires: date,
    finding: text,
    action: text,
  })
  .strict();
/** Evidence as staff send it. */
export const EvidenceWrite = EvidenceFields.extend({ limit: PeopleCount.nullable() }).strict();
export const Policy = z
  .object({
    source: text,
    source_revision: text,
    context: text,
    requirements: text,
    proposed_roles: z.array(z.string().trim().min(1).max(100)).max(50),
    proposed_approver_ids: z.array(z.string().min(1).max(100)).max(50),
    separation: z.enum(['unset', 'proposed_separate', 'proposed_same_author']),
    proposed_receiving_office_ids: z.array(z.uuid()).max(50),
    effective: date,
    expires: date,
  })
  .strict();
const StoredPolicy = Policy.extend({
  proposed_receiving_offices: z.array(z.object({ id: z.uuid(), version: z.number().int().positive(), name: z.string() })),
});
const Bindings = z.object({
  profile_revision: z.number().int().positive(),
  inventory_revision: z.number().int().positive(),
  policy_revision: z.number().int().positive(),
});
const ProfileSummary = z.object({
  name: z.string(),
  barangay_id: z.uuid(),
  address: z.string(),
  reported_capacity: z.number().int().nonnegative().nullable(),
  reported_status: z.enum(['Standby', 'Open', 'Full', 'Closed']),
});
const Evidence = EvidenceFields.extend({
  id: z.uuid(),
  version: z.number().int().positive(),
  bindings: Bindings,
  recorded_by: z.uuid(),
  recorded_at: z.string(),
  authorization: z.literal('unverified'),
});
const ConfigData = z.object({
  centre_id: z.uuid(),
  profile_revision: z.number().int().positive(),
  profile_snapshot: ProfileSummary,
  dependency_revision: z.number().int().positive(),
  inventory_revision: z.number().int().positive(),
  policy_revision: z.number().int().positive(),
  inventory: Inventory,
  evidence: z.array(Evidence).max(200),
  policy: StoredPolicy,
  proposal_status: z.enum(['draft', 'submitted', 'withdrawn']),
});
export const Config = ConfigData.extend({
  id: z.uuid(),
  version: z.number().int().positive(),
  created_at: z.string(),
  updated_at: z.string(),
});
const Key = z.object({ client_uuid: z.uuid(), expected_version: z.number().int().positive() }).strict();
export const BoundKey = Key.extend({ profile_revision: z.number().int().positive() }).strict();
export const Receipt = z.object({
  client_uuid: z.uuid(),
  configuration_id: z.uuid(),
  centre_id: z.uuid(),
  resource_kind: z.enum(['configuration', 'evidence']),
  resource_id: z.uuid(),
  resource_version: z.number().int().positive(),
  configuration_version: z.number().int().positive(),
  dependency_revision: z.number().int().positive(),
  recorded_at: z.string(),
});
const SafeEvidence = Evidence.omit({
  subject: true,
  claimed_assessor: true,
  qualification_source: true,
  source: true,
  source_revision: true,
  effective: true,
  expires: true,
  finding: true,
  action: true,
  recorded_by: true,
}).extend({
  private: z
    .object({
      subject: name,
      claimed_assessor: text,
      qualification_source: text,
      source: text,
      source_revision: text,
      effective: date,
      expires: date,
      finding: text,
      action: text,
      recorded_by: z.uuid(),
    })
    .nullable(),
  applicability: z.object({ approved: z.literal(false), reasons: z.array(z.string()) }),
});
export const View = Config.omit({ evidence: true, policy: true }).extend({
  evidence: z.array(SafeEvidence),
  policy: StoredPolicy.nullable(),
  private_fields: z.enum(['included', 'withheld']),
  current_profile: ProfileSummary,
  current_configuration_version: z.number().int().positive(),
  current_dependency_revision: z.number().int().positive(),
  current_inventory_revision: z.number().int().positive(),
  current_policy_revision: z.number().int().positive(),
  current_profile_revision: z.number().int().positive(),
  profile_matches: z.boolean(),
  server_time: z.string(),
  freshness: z.literal('server_rechecked'),
  approval: z.object({ available: z.literal(false), policy: z.literal('unconfigured'), reasons: z.array(z.string()) }),
  operational_authority: z.literal('unavailable'),
  usable_capacity: z.null(),
  occupancy: z.null(),
  reservations: z.null(),
});
export const Page = z.object({ limit: z.coerce.number().int().min(1).max(50).default(25), cursor: z.string().optional() });
export type ConfigRow = z.infer<typeof Config>;
export type ConfigDataType = z.infer<typeof ConfigData>;
export type ReceiptType = z.infer<typeof Receipt>;
