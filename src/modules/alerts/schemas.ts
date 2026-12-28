import { z } from 'zod';
const required = (max = 2000) => z.string().trim().min(1).max(max);
/**
 * Final-QA L-2: a required text whose 400 names the field the way the portal form labels it, in details[].message and
 * the top-level message ("Authority verification source is required", not zod's "Too small: expected string to have
 * >=1 characters"). Validation itself is unchanged: trimmed, at least 1 and at most `max` characters.
 */
const told = (name: string, max = 2000) =>
  z
    .string({ error: `${name} is required` })
    .trim()
    .min(1, { error: `${name} is required` })
    .max(max, { error: `${name} must be at most ${max} characters` });
/**
 * Owner (13 Dec 2026): a field residents never see, or one an advisory may not have, can be left out, sent as null or
 * sent blank; normalizedContent stores it as null.
 */
const optionalText = (name: string, max: number) =>
  z
    .string()
    .trim()
    .max(max, { error: `${name} must be at most ${max} characters` })
    .nullable()
    .optional();
const Instant = z.iso.datetime({ offset: true });
const instant = (what: string) => z.iso.datetime({ offset: true, error: `Give the ${what} as a date and time with its UTC offset` });
const row = { id: z.uuid(), version: z.number().int(), created_at: z.string(), updated_at: z.string() };
export const Key = z.object({ client_uuid: z.uuid(), expected_version: z.number().int().min(1) }).strict();
export const Provenance = z
  .object({
    source: told('Targeting source', 1000),
    checked_at: instant('source check time (checked_at)'),
    expires_at: instant('source expiry time (expires_at)'),
  })
  .strict();
export const CommunityData = z
  .object({ office_id: z.uuid(), barangay_id: z.uuid(), name: told('Community name', 200), provenance: Provenance, active: z.boolean() })
  .strict();
export const Community = CommunityData.extend(row);
export type CommunityDataType = z.infer<typeof CommunityData>;
export const MembershipData = z.object({
  user_id: z.uuid(),
  community_id: z.uuid(),
  provenance: Provenance,
  active: z.boolean(),
  account_fingerprint: z.string(),
});
export const Membership = MembershipData.extend(row);
export type MembershipDataType = z.infer<typeof MembershipData>;
/** BE-16: one resident in an advisory audience (community), as the portal's Audiences page lists them. Minimal identity, no contacts. */
export const Member = z.object({
  user_id: z.uuid(),
  membership_id: z.uuid(),
  version: z.number().int(),
  display_name: z.string(),
  purok: z.string().nullable(),
  resident_no: z.string(),
  current: z.boolean().meta({
    description:
      'False when the membership no longer counts for an advisory: its source check expired, the account changed barangay, was blocked or changed since the check. Re-add the resident to count them again.',
  }),
  checked_at: z.string(),
  expires_at: z.string(),
});
/** BE-16: a registered resident in the community's barangay who can be added, with any membership they already hold. */
const CandidateMembership = z.object({
  community_id: z.uuid(),
  community_name: z.string().nullable().meta({ description: 'null when that community is outside your advisory offices or barangays' }),
  version: z.number().int(),
  active: z.boolean(),
});
export const Candidate = z.object({
  user_id: z.uuid(),
  display_name: z.string(),
  purok: z.string().nullable(),
  resident_no: z.string(),
  account_status: z.string(),
  membership: CandidateMembership.nullable().meta({
    description:
      "BE-21: the resident's membership of THIS community (active or removed), or null when they never were in it. Its version is the expected_version for PUT /staff/alert-communities/{id}/members/{userId}; 0 when null. Before BE-21 this was the one membership a resident could hold.",
  }),
  memberships: z.array(CandidateMembership).meta({
    description:
      'BE-21: every community membership the resident holds, this one included, active and removed (`active: false`), oldest first. A resident can be in several communities at once; an advisory to several of them reaches them once.',
  }),
});
export const Content = z
  .object({
    office_id: z.uuid({ error: 'Choose the advisory office' }),
    title: told('Title', 140),
    authority: told('Authority', 200),
    authority_source: optionalText('Authority verification source', 1000),
    level: z.enum(['info', 'warning', 'danger'], { error: 'Choose the severity level: info, warning or danger' }),
    audience: z.enum(['communities', 'municipality_public'], { error: 'Choose the audience: communities or municipality_public' }),
    community_ids: z
      .array(z.uuid({ error: 'Each target community must be a community ID' }), { error: 'List the target community IDs' })
      .max(27, { error: 'List at most 27 community IDs' }),
    body: told('Message text', 4000),
    // Owner (14 Dec 2026): optional, like Available assistance; the message may already say what to do.
    protective_action: optionalText('What to do', 2000),
    assistance: optionalText('Available assistance', 1000),
    assistance_source: optionalText('Assistance verification source', 1000),
    source_url: z
      .url({ protocol: /^https$/, error: 'The source reference must be an https:// address, or null' })
      .nullable()
      .optional(),
    issued_at: instant('issue time (issued_at)'),
    expires_at: instant('expiry time (expires_at)'),
    push_text: told('Push text', 1000),
    sms_text: told('SMS text', 1000),
  })
  .strict();
export type ContentType = z.infer<typeof Content>;
const Checks = z.object({ audience: z.literal(true), action: z.literal(true), equivalence: z.literal(true) }).strict();
const actor = { actor_user_id: z.string(), acting_person_id: z.string(), recorded_at: z.string() };
const Approval = z.object({
  content_revision: z.number().int(),
  audience_fingerprint: z.string(),
  checks: Checks,
  // Owner (14 Dec 2026): the evidence source is optional; null when the reviewer gave none.
  source: z.string().nullable(),
  ...actor,
});
/**
 * BE-24 (owner, 19 Nov 2026): a published advisory keeps the approval it was published with. Its recipients are the
 * residents it reached at publication (`recipient_count`); later audience changes (rename, archive, members added or
 * removed) neither unverify it nor add anyone to it.
 */
const FollowupNeeded = z.object({
  community_id: z.uuid(),
  residents: z
    .number()
    .int()
    .meta({ description: "The residents this advisory can't reach there, each once: the community's `not_reached`" }),
});
const Publication = z
  .object({
    audience_fingerprint: z.string(),
    recipient_count: z.number().int(),
    captured_at: z.string(),
    source: z
      .enum(['publish', 'migrated'])
      .meta({ description: 'migrated: recorded at boot for an advisory published before BE-24, from the inbox notices it wrote' }),
    followup_needed: z.array(FollowupNeeded).optional().meta({
      description:
        'Owner (28 Dec 2026): the communities that had residents not reached and no follow-up when the advisory was published. Creating a follow-up for a community takes it off. Absent when published before this was kept',
    }),
  })
  .meta({ id: 'AlertPublication' });
export const AlertData = z.object({
  advisory_id: z.uuid(),
  office_id: z.uuid(),
  content: Content,
  content_revision: z.number().int(),
  state: z.enum(['Draft', 'In_review', 'Approved', 'Published', 'Withdrawn', 'Superseded']),
  review: Approval.nullable(),
  approval: Approval.nullable(),
  published_at: z.string().nullable(),
  published_by_user_id: z.string().nullable(),
  withdrawal_reason: z.string().nullable(),
  superseded_by: z.uuid().nullable().meta({ description: 'The advisory this one was replaced with (POST …/supersede); null until then' }),
  replaces_id: z
    .uuid()
    .nullable()
    .optional()
    .meta({
      description:
        'Server items (25 Dec 2026): the published advisory this one was written to replace. A note for the people doing it: ' +
        'publishing this one ends nothing; the old one ends with its own replace or withdraw step. Null or absent when none.',
    }),
  legacy_origin: z.enum(['Draft', 'Published', 'Archived']).nullable(),
  publication: Publication.nullable()
    .optional()
    .meta({ description: 'BE-24: the audience as it was when the advisory was published; null or absent before publication' }),
});
export const Alert = AlertData.extend(row);
export type AlertDataType = z.infer<typeof AlertData>;
const Replaces = z.uuid({ error: 'Choose the advisory this one replaces, or none' }).nullable().optional().meta({
  description:
    'Server items (25 Dec 2026): the advisory this one is written to replace, one of the same office that was published. Null: none',
});
export const Create = z.object({ client_uuid: z.uuid(), content: Content, replaces_id: Replaces }).strict();
/**
 * Owner (14 Dec 2026): a draft nobody has reviewed yet can be edited without a correction reason; once a review or
 * approval is recorded, an edit that changes the content needs one (VALIDATION_FAILED at /reason otherwise, from mutate).
 */
export const Edit = Key.extend({
  content: Content,
  reason: optionalText('Correction reason', 1000),
  /** Left out, the link stays as it is. */
  replaces_id: Replaces,
}).strict();
/** Adopting a legacy advisory still says why. */
export const Adopt = Key.extend({ content: Content, reason: told('Correction reason', 1000) }).strict();
/** Owner (14 Dec 2026): review and approval are one tick in the portal; the evidence source may be left out. */
export const Review = Key.extend({ checks: Checks, source: optionalText('Review/approval evidence source', 1000) }).strict();
/** Owner (14 Dec 2026): publishing needs no reason; withdrawing and replacing still do (Decision). */
export const Publish = Key.extend({ reason: optionalText('Publication reason', 1000) }).strict();
export const Decision = Key.extend({ reason: told('Withdrawal/supersession reason', 1000) }).strict();
export const Supersede = Decision.extend({ replacement_id: z.uuid() }).strict();
export const OutreachData = z.object({
  advisory_id: z.uuid(),
  advisory_version: z.number().int(),
  community_id: z.uuid(),
  office_id: z.uuid(),
  content_revision: z.number().int(),
  community_version: z.number().int(),
  source: required(2000),
  occurred_at: Instant,
  ...actor,
});
const Outreach = OutreachData.extend(row);
export type OutreachDataType = z.infer<typeof OutreachData>;
export const OutreachInput = Key.extend({
  community_id: z.uuid(),
  source: told('Confirmation source', 2000),
  occurred_at: instant('actual confirmation time (occurred_at)'),
}).strict();
export const FollowupData = z.object({
  advisory_id: z.uuid(),
  office_id: z.uuid(),
  community_id: z.uuid(),
  content_revision: z.number().int(),
  owner_person_id: z.string(),
  finding: required(),
  action: required(),
  due_on: z.iso.date(),
  state: z.enum(['open', 'completed']),
  completion_source: z.string().nullable(),
  ...actor,
});
export const Followup = FollowupData.extend(row);
export type FollowupDataType = z.infer<typeof FollowupData>;
export const FollowupInput = Key.extend({
  community_id: z.uuid(),
  owner_person_id: told('Owner person ID', 100),
  finding: told('Finding'),
  action: told('Action'),
  due_on: z.iso.date({ error: 'Give the due date (due_on) as YYYY-MM-DD' }),
}).strict();
export const History = z.object({ ...row, advisory_id: z.uuid(), action: z.string(), reason: z.string(), ...actor, snapshot: Alert });
const DeliveryState = z.enum(['queued', 'sending', 'provider_accepted', 'provider_delivered', 'failed', 'unknown', 'cancelled']);
export const DeliveryData = z.object({
  advisory_id: z.uuid(),
  office_id: z.uuid(),
  content_revision: z.number().int(),
  audience_fingerprint: z.string(),
  user_id: z.uuid(),
  channel: z.enum(['push', 'sms']),
  state: DeliveryState,
  provider: z.enum(['sandbox', 'semaphore', 'firebase-twilio']),
  attempt_id: z.uuid(),
  attempt_started_at: z.string(),
  attempt_number: z.number().int(),
  idempotency_key: z.string(),
  requested_by_user_id: z.string(),
  acting_person_id: z.string(),
  provider_ref: z.string().nullable(),
  accepted_at: z.string().nullable(),
  delivered_at: z.string().nullable(),
  error: z.string().nullable(),
  retry_eligible: z.boolean(),
  last_receipt_at: z.string().nullable(),
});
export const Delivery = DeliveryData.extend(row);
export type DeliveryDataType = z.infer<typeof DeliveryData>;
export const ReceiptInput = z
  .object({
    event_id: z.uuid(),
    delivery_id: z.uuid(),
    attempt_id: z.uuid(),
    provider_ref: required(200),
    state: z.enum(['provider_accepted', 'provider_delivered', 'failed']),
    occurred_at: Instant,
    error: z.string().trim().max(1000).nullable(),
    retry_safe: z.boolean().default(false),
  })
  .strict();
export const Send = Key.extend({
  channels: z
    .array(z.enum(['push', 'sms']))
    .min(1)
    .max(2),
}).strict();
const Coverage = z.object({
  community_id: z.uuid(),
  current: z.boolean(),
  reason: z.string().nullable(),
  known_registered_eligible: z.number().int(),
  unresolved_registered: z.number().int().nullable().meta({
    description:
      "E2E 10 Dec 2026: the residents with the app in this community's barangay whom none of the advisory's communities reaches (no current membership of any of them); communities in one barangay share it. A community where this, missing_phone or missing_device is above 0 needs a follow-up (see the bundle's `followup_needed`). Always a number now (it was null, and the advisory's total stood for every community).",
  }),
  missing_phone: z.number().int(),
  missing_device: z.number().int(),
  not_reached: z.number().int().meta({
    description:
      'Owner (28 Dec 2026): who a follow-up here is for, each resident once: `unresolved_registered`, and the members with no mobile number or no phone registered for push',
  }),
  muted_push: z.number().int(),
  paused_push: z.number().int(),
  provider_delivered: z.number().int().nullable(),
  outreach_confirmed: z.boolean(),
});
export const Audience = z.object({
  captured_at: z.string(),
  fingerprint: z.string(),
  current: z.boolean(),
  complete_population: z.literal('unknown'),
  known_registered_eligible: z.number().int(),
  unresolved_registered: z.number().int(),
  communities: z.array(Coverage),
  template_paused: z.boolean(),
  source: z.string(),
  provider: z.literal('unavailable'),
  sms: z
    .object({
      texts_needed: z.number().int().meta({
        description: 'Texts a send by SMS would queue now: one a phone number, only the ones not sent yet for this wording',
      }),
      texts_left_today: z.number().int().nullable().meta({
        description:
          'How many texts as long as this one the daily SMS limit still allows today (Manila), after the waiting texts that go before it. Null: no daily limit',
      }),
      daily_limit: z.number().int().nullable().meta({
        description: 'How many texts as long as this one the daily SMS limit allows in a day. Null: no daily limit',
      }),
      parts_per_text: z.number().int().meta({ description: 'SMS parts (credits) this text uses; the daily limit counts parts' }),
    })
    .optional()
    .meta({ description: 'Second reader, 25 Dec 2026. Only in GET /staff/alert-advisories/:id/audience: what a send by SMS needs' }),
});
export const Public = z.object({
  id: z.uuid(),
  version: z.number().int(),
  content_revision: z.number().int(),
  state: z.enum(['current', 'scheduled', 'expired', 'withdrawn', 'superseded', 'unverified']),
  title: z.string().nullable(),
  authority: z.string().nullable(),
  authority_source: z.string().nullable(),
  body: z.string().nullable(),
  protective_action: z.string().nullable(),
  assistance: z.string().nullable(),
  assistance_source: z.string().nullable(),
  source_url: z.string().nullable(),
  issued_at: z.string().nullable(),
  expires_at: z.string().nullable(),
  level: z.enum(['info', 'warning', 'danger']).nullable(),
  audience_label: z.string().nullable(),
  replacement_id: z.uuid().nullable(),
  server_time: z.string(),
  freshness: z.literal('server_rechecked'),
  delivery: z.literal('not_proven'),
});
/** Server items (25 Dec 2026): one end of a "replaces" link, enough to name it and to send its replace step. */
const AdvisoryLink = z.object({
  id: z.uuid(),
  version: z.number().int(),
  title: z.string().nullable().meta({ description: 'Null when that advisory is outside your offices or barangays' }),
  state: Alert.shape.state,
  published_at: z.string().nullable(),
  expires_at: z.string().nullable().meta({ description: 'Null when that advisory is outside your offices or barangays' }),
  replaced: z
    .boolean()
    .meta({ description: 'True once the replace step was done between the two (the older one is Superseded by the newer)' }),
});
export type AdvisoryLinkType = z.infer<typeof AdvisoryLink>;
export const Bundle = z.object({
  advisory: Alert,
  audience: Audience,
  approval_current: z.boolean(),
  outreach: z.array(Outreach.extend({ applicable: z.boolean() })),
  outreach_history_complete: z.boolean(),
  provider: z.object({ state: z.enum(['unavailable', 'sandbox', 'semaphore', 'firebase-twilio']), delivery_proven: z.literal(false) }),
  server_time: z.string(),
  followup_needed: z.array(FollowupNeeded).meta({
    description:
      'Owner (28 Dec 2026): the communities that still need a follow-up, because the advisory does not reach everyone there. It no longer stops publishing. Before publishing: what will still be to do. Once published: what is still to do, until a follow-up is created. Empty when withdrawn, replaced or expired',
  }),
  written_by_me: z.boolean().optional().meta({
    description:
      'Live test 24 Dec 2026: true when the signed-in person created this advisory or wrote its current wording, so another person must approve it (403 ADVISORY_SELF_APPROVAL)',
  }),
  replaces: z.array(AdvisoryLink).optional().meta({
    description: 'The advisory this one was written to replace (advisory.replaces_id), and any already replaced with it',
  }),
  replaced_by: z.array(AdvisoryLink).optional().meta({
    description:
      'The advisory this one was replaced with, and any written to replace it, drafts too (left out when it was never published and is outside your offices or barangays)',
  }),
});
