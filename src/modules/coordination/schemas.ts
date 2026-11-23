import { z } from 'zod';
const Text = z.string().trim().min(1).max(2000);
const IDs = z.array(z.uuid()).max(100);
export const Group = z.enum(['MDRRMO', 'Responder', 'PNP', 'BFP', 'Hospital', 'Agency']);
export const ContactData = z
  .object({
    name: z.string().trim().min(1).max(120),
    organization: z.string().trim().min(1).max(160),
    group: Group,
    office_id: z.uuid(),
    barangay_ids: IDs,
    event_ids: IDs,
    centre_ids: IDs,
    phone: z.string().trim().max(40).nullable(),
    website: z.string().trim().max(1000).nullable(),
    visibility: z.enum(['internal', 'public']),
    public_location: z.string().trim().max(300).nullable(),
    private_location: z.string().trim().max(1000),
    public_source_label: Text,
    source_evidence: Text,
    source_checked_at: z.iso.datetime({ offset: true }),
    source_expires_at: z.iso.datetime({ offset: true }),
    fallback: Text,
    private_note: z.string().trim().max(4000),
  })
  .strict();
export const Verification = z.object({
  id: z.uuid(),
  content_revision: z.number().int().positive(),
  verified_by: z.uuid().nullable(),
  recorded_at: z.string(),
  checked_at: z.string(),
  expires_at: z.string(),
  evidence: z.string(),
});
export const Publication = z.object({
  content_revision: z.number().int().positive(),
  verification_id: z.uuid(),
  published_by: z.uuid().nullable(),
  at: z.string(),
});
export const Availability = z
  .object({
    value: z.enum(['unknown', 'reported_available', 'reported_unavailable']),
    source_evidence: z.string().trim().max(2000),
    checked_at: z.iso.datetime({ offset: true }).nullable(),
    expires_at: z.iso.datetime({ offset: true }).nullable(),
  })
  .strict();
export const Order = z.number().int().min(1).max(999).nullable().meta({
  description:
    'Position residents see (1 first). null = after every ordered contact, in the existing order. Not part of the contact details: changing it never touches verification or publication.',
});
export const State = z.object({
  data: ContactData,
  content_revision: z.number().int().positive(),
  verification: Verification.nullable(),
  publication: Publication.nullable(),
  revoked_at: z.string().nullable(),
  revoked_reason: z.string().nullable(),
  availability: Availability,
  order: Order.optional(),
});
const StaffState = State.extend({ data: ContactData.extend({ source_evidence: z.string() }) });
export const Contact = z.object({
  id: z.uuid(),
  version: z.number().int().positive(),
  created_at: z.string(),
  updated_at: z.string(),
  state: StaffState,
  verification_current: z.boolean(),
  publication_current: z.boolean(),
  server_time: z.string(),
});
export const Key = z.object({ client_uuid: z.uuid(), expected_version: z.number().int().nonnegative() }).strict();
export const Create = z.object({ client_uuid: z.uuid(), data: ContactData }).strict();
export const Edit = Key.extend({ data: ContactData }).strict();
export const Verify = Key.extend({
  attested: z.literal(true),
  checked_at: z.iso.datetime({ offset: true }),
  expires_at: z.iso.datetime({ offset: true }),
  evidence: Text,
}).strict();
export const Reason = Key.extend({ reason: Text }).strict();
export const AvailabilityInput = Key.extend({ availability: Availability }).strict();
export const OrderInput = Key.extend({ order: Order }).strict();
export const Receipt = z.object({
  entity_id: z.uuid(),
  version: z.number().int().positive(),
  content_revision: z.number().int().positive(),
  command_uuid: z.uuid(),
  recorded_at: z.string(),
});
export const AccessData = z.object({ lgu: z.boolean(), office_ids: IDs, barangay_ids: IDs, event_ids: IDs, centre_ids: IDs }).strict();
export const AccessInput = AccessData.extend({ expected_version: z.number().int().nonnegative() }).strict();
export const History = z.object({
  id: z.uuid(),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
  contact_id: z.uuid(),
  action: z.string(),
  actor_user_id: z.uuid().nullable(),
  recorded_at: z.string(),
  reason: z.string().nullable(),
  snapshot: Contact,
});
export const PublicContact = z.object({
  id: z.uuid(),
  version: z.number().int(),
  content_revision: z.number().int(),
  name: z.string(),
  organization: z.string(),
  group: Group,
  jurisdiction: z.array(z.string()),
  phone: z.string().nullable(),
  website: z.string().nullable(),
  public_location: z.string().nullable(),
  public_source_label: z.string(),
  verification_statement: z.literal('Channel verification recorded by authorized staff'),
  checked_at: z.string(),
  verification_expires_at: z.string(),
  fallback: z.string(),
  availability: z.enum(['unknown', 'reported_available', 'reported_unavailable']),
  availability_checked_at: z.string().nullable(),
  availability_expires_at: z.string().nullable(),
  server_time: z.string(),
  valid_until: z.string(),
  dial_requires_fresh_detail: z.literal(true),
});
export const Query = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(25),
  cursor: z.string().optional(),
  search: z.string().trim().max(120).optional(),
  group: Group.optional(),
});
export type ContactState = z.infer<typeof State>;
export type ContactDataType = z.infer<typeof ContactData>;
export type ReceiptType = z.infer<typeof Receipt>;
export type AccessType = z.infer<typeof AccessData>;
