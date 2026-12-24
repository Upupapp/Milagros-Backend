import { z } from 'zod';
import { PeopleCount } from '../../lib/people-count.ts';

const text = z.string().trim().min(1).max(1000);
const ServiceStatus = z.enum(['unknown', 'available', 'unavailable']);
const ReportedServices = z
  .object({
    water: ServiceStatus,
    hygiene: ServiceStatus,
    medical_support: ServiceStatus,
    generator: ServiceStatus,
    food: ServiceStatus,
    child_friendly_space: ServiceStatus,
    accessible_zones: ServiceStatus,
    security: ServiceStatus,
    relief: ServiceStatus,
  })
  .strict();
export const Profile = z
  .object({
    reported_services: ReportedServices.optional(),
    name: z.string().trim().min(1).max(120),
    barangay_id: z.uuid(),
    address: text,
    manager: text,
    contact: z.string().trim().max(1000),
    reported_capacity: z.number().int().nonnegative().safe().nullable(),
    reported_status: z.enum(['Standby', 'Open', 'Full', 'Closed']),
    latitude: z.number().min(-90).max(90).nullable(),
    longitude: z.number().min(-180).max(180).nullable(),
    location_source: z.string().trim().max(1000),
    source_evidence: text,
  })
  .strict()
  .superRefine((p, c) => {
    if ((p.latitude === null) !== (p.longitude === null))
      c.addIssue({ code: 'custom', path: ['longitude'], message: 'Supply both coordinates or neither' });
    if (p.latitude !== null && !p.location_source)
      c.addIssue({ code: 'custom', path: ['location_source'], message: 'Supplied coordinates require a source' });
  });
/** A profile as staff send it, typed or imported. */
export const ProfileWrite = Profile.safeExtend({ reported_capacity: PeopleCount.nullable() });
const Share = z
  .object({
    content_revision: z.number().int().positive(),
    shared_by: z.uuid(),
    recorded_at: z.string(),
    checked_at: z.string(),
    expires_at: z.string(),
    evidence: z.string(),
  })
  .strict();
export const State = z.object({
  profile: Profile,
  content_revision: z.number().int().positive(),
  supplied_by: z.uuid(),
  supplied_at: z.string(),
  sample_origin: z.boolean(),
  sharing: Share.nullable(),
});
export const Key = z.object({ client_uuid: z.uuid(), expected_version: z.number().int().positive() }).strict();
export const Create = z.object({ client_uuid: z.uuid(), profile: ProfileWrite }).strict();
export const Edit = Key.extend({ profile: ProfileWrite }).strict();
/** Kim, 16 Dec 2026: the reported status alone. Sharing, the content revision and so the readiness approval stay as they are. */
export const StatusChange = Key.extend({ reported_status: z.enum(['Standby', 'Open', 'Full', 'Closed']) }).strict();
export const Sharing = Key.extend({
  attested: z.literal(true),
  checked_at: z.iso.datetime({ offset: true }),
  expires_at: z.iso.datetime({ offset: true }),
  evidence: text,
}).strict();
export const Receipt = z.object({
  entity_id: z.uuid(),
  version: z.number().int().positive(),
  content_revision: z.number().int().positive(),
  command_uuid: z.uuid(),
  recorded_at: z.string(),
});
/**
 * QA-04 M6 (BE-14): a material edit clears sharing, so a centre the app listed drops out of it until it is shared again
 * (unchanged behaviour; owner decision). The edit receipt says when that happened, so the portal can tell the editor.
 */
export const EditReceipt = Receipt.extend({
  public_share_ended: z.boolean().optional().meta({
    description:
      'True when this edit ended a public share that was in effect: the app no longer lists the center until it is shared again (POST /staff/centre-profiles/{id}/share). False when the center was not shared, or the edit changed nothing. Absent only on a replay of an edit recorded before BE-14.',
  }),
});
export const StaffCentre = z.object({
  id: z.uuid(),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
  state: State.extend({
    supplied_by: z.uuid().nullable(),
    profile: Profile.safeExtend({ manager: z.string(), source_evidence: z.string() }),
    sharing: Share.extend({ shared_by: z.uuid().nullable() }).nullable(),
  }),
  sharing_current: z.boolean(),
  location_review: z.literal('unconfirmed'),
  operational_authority: z.literal('unavailable'),
  server_time: z.string(),
});
export const PublicCentre = z.object({
  reported_services: ReportedServices,
  services_checked_at: z.string(),
  id: z.uuid(),
  version: z.number().int(),
  content_revision: z.number().int(),
  name: z.string(),
  barangay: z.string(),
  address: z.string(),
  latitude: z.number().nullable(),
  longitude: z.number().nullable(),
  location_state: z.literal('supplied_unconfirmed'),
  reported_capacity: z.number().int().nullable(),
  reported_status: z.enum(['Standby', 'Open', 'Full', 'Closed']),
  occupancy: z.null(),
  usable_capacity: z.null(),
  admission: z.literal('unavailable'),
  navigation_authority: z.literal('unavailable'),
  shared_at: z.string(),
  expires_at: z.string(),
  server_time: z.string(),
  valid_until: z.string(),
});
export const Query = z.object({ limit: z.coerce.number().int().min(1).max(50).default(25), cursor: z.string().optional() });
export type ProfileData = z.infer<typeof Profile>;
export type CentreState = z.infer<typeof State>;
export type ReceiptData = z.infer<typeof Receipt> & { public_share_ended?: boolean };
