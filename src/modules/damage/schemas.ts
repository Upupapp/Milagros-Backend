import { z } from 'zod';
const text = (n = 1000) => z.string().trim().max(n);
const Decimal = z
  .string()
  .regex(/^(0|[1-9]\d{0,11})(\.\d{1,2})?$/)
  .nullable();
export const Category = z.enum(['housing', 'infrastructure', 'agriculture', 'livelihood']);
export const Content = z
  .object({
    observed_at: z.iso.datetime({ offset: true }).nullable(),
    source: text(),
    method: text(),
    families: z.number().int().min(0).max(10000000).nullable(),
    people: z.number().int().min(0).max(10000000).nullable(),
    family_ids: z.array(z.uuid()).max(500),
    person_ids: z.array(z.uuid()).max(2000),
    complete_coverage: z.boolean(),
    houses_total: z.number().int().min(0).max(10000000).nullable(),
    houses_partial: z.number().int().min(0).max(10000000).nullable(),
    categories: z
      .array(z.object({ kind: Category, estimate_php: Decimal, description: text(), source: text() }).strict())
      .length(4)
      .refine((a) => new Set(a.map((c) => c.kind)).size === 4, 'Every category exactly once'),
    needs: z
      .array(
        z
          .object({
            description: text(500).min(1),
            quantity: Decimal,
            unit: z.enum(['families', 'households', 'persons', 'kg', 'litres', 'units', 'packs']),
            owner_person_id: z.string().min(1),
            proposed_resource_ref: text(200).nullable(),
          })
          .strict(),
      )
      .max(100),
    evidence_ids: z.array(z.uuid()).max(10),
  })
  .strict();
export type ContentType = z.infer<typeof Content>;
export const emptyContent = (): ContentType => ({
  observed_at: null,
  source: '',
  method: '',
  families: null,
  people: null,
  family_ids: [],
  person_ids: [],
  complete_coverage: false,
  houses_total: null,
  houses_partial: null,
  categories: Category.options.map((kind) => ({ kind, estimate_php: null, description: '', source: '' })),
  needs: [],
  evidence_ids: [],
});
/** Sakuna step 2 (Kim, 19 Nov 2026): a disaster's kind, PAGASA signal level and state. Older events have none of these. */
export const Hazard = z.enum(['typhoon', 'flood', 'storm_surge', 'earthquake', 'landslide', 'fire', 'drought', 'other']);
export const Level = z.enum(['none', 'signal_1', 'signal_2', 'signal_3', 'signal_4', 'signal_5']);
export const DisasterState = z.enum(['active', 'monitoring', 'completed']);
export const EventData = z.object({
  client_uuid: z.uuid(),
  request_hash: z.string(),
  name: text(200).min(1),
  key: z.string(),
  started_on: z.iso.date(),
  source: text()
    .min(1)
    .nullable()
    .meta({ description: 'Where the record comes from; null when none was given (owner, 23 Nov 2026: optional)' }),
  hazard: Hazard.optional(),
  level: Level.optional(),
  state: DisasterState.optional(),
  ended_on: z.iso.date().nullable().optional(),
  completed_at: z.iso.datetime().nullable().optional().meta({
    description:
      'When the disaster was marked completed. Kept when its type, level or dates are corrected later; null while it is not completed, and when not known (completed before 25 Dec 2026, or added by an import)',
  }),
  previous_ended_on: z.iso.date().nullable().optional().meta({
    description: 'The end date the disaster had before it was reopened, until it is saved with that date again',
  }),
});
export type EventDataType = z.infer<typeof EventData>;
/**
 * Live test 24 Dec 2026 (F4.1, FI-39): a disaster in a list says whether it is still going on. `state` as the disaster
 * reads it (older disasters without one are active), `open` false once it is completed, and the day it ended.
 */
export const DisasterStatus = z.object({
  state: DisasterState.optional().meta({ description: 'active, monitoring or completed; a disaster saved without one reads active' }),
  open: z.boolean().optional().meta({ description: 'False once the disaster is completed' }),
  ended_on: z.iso.date().nullable().optional(),
});
export const disasterStatus = (e: { state?: z.infer<typeof DisasterState> | undefined; ended_on?: string | null | undefined }) => {
  const state = e.state ?? 'active';
  return { state, open: state !== 'completed', ended_on: e.ended_on ?? null };
};
const State = z.enum(['draft', 'submitted', 'correction', 'validated']);
export const AssessmentData = z.object({
  event_id: z.uuid(),
  barangay_id: z.uuid(),
  barangay: z.string(),
  office_id: z.uuid(),
  client_uuid: z.uuid(),
  request_hash: z.string(),
  content_revision: z.number().int(),
  status: State,
  data: Content,
  submitted_revision: z.number().int().nullable(),
  validated_revision: z.number().int().nullable(),
  identity_fingerprint: z.string().nullable(),
  canonical_person_keys: z.array(z.string()),
  review_source: z.string(),
  correction_reason: z.string(),
});
export type AssessmentDataType = z.infer<typeof AssessmentData>;
const row = { id: z.uuid(), version: z.number().int(), created_at: z.string(), updated_at: z.string() };
export const Assessment = AssessmentData.extend(row);
export const Event = EventData.extend(row);
const Evidence = z.object({
  id: z.uuid(),
  mime: z.string(),
  size: z.number(),
  sha256: z.string(),
  original_name: z.string().nullable(),
  available: z.boolean(),
});
export const Bundle = z.object({
  assessment: Assessment,
  evidence: z.array(Evidence),
  evidence_digest: z.string(),
  validation_current: z.boolean(),
  currentness_reasons: z.array(z.string()),
  resource_handoff: z.object({ state: z.literal('pending'), verified: z.literal(false) }),
});
export const Create = z
  .object({ client_uuid: z.uuid(), event_id: z.uuid(), barangay_id: z.uuid(), office_id: z.uuid(), data: Content.default(emptyContent) })
  .strict();
export const Save = z.object({ client_uuid: z.uuid(), expected_version: z.number().int().min(1), data: Content }).strict();
export const Command = z
  .object({
    client_uuid: z.uuid(),
    expected_version: z.number().int().min(1),
    source: text().min(1),
    reason: text().optional(),
    evidence_attested: z.boolean().optional(),
    evidence_digest: z.string().optional(),
  })
  .strict();
export const History = z.object({
  ...row,
  assessment_id: z.uuid(),
  action: z.string(),
  actor_user_id: z.string(),
  acting_person_id: z.string(),
  occurred_at: z.string(),
  recorded_at: z.string(),
  source: z.string(),
  snapshot: Assessment,
});
