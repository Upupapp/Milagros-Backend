import { z } from 'zod';
import { Request } from './schemas.ts';
const Text = z
  .string()
  .min(1)
  .max(2000)
  .refine((s) => s.trim().length > 0, 'Required nonblank text');
export const Review = z.object({
  id: z.uuid(),
  request_id: z.uuid(),
  reviewed_request_version: z.number().int().positive(),
  disposition: z.enum(['needs_information', 'recommendation']),
  reason: Text,
  source: Text,
  actor_user_id: z.uuid(),
  acting_person_id: z.string(),
  recorded_at: z.string(),
  command_uuid: z.uuid(),
  review_version: z.number().int().positive(),
});
export const ReviewBody = z
  .object({
    client_uuid: z.uuid(),
    expected_request_version: z.number().int().positive(),
    expected_review_version: z.number().int().nonnegative(),
    disposition: z.enum(['needs_information', 'recommendation']),
    reason: Text,
    source: Text,
  })
  .strict();
const Labels = { family_label: z.string(), item_label: z.string(), cycle_label: z.string(), warehouse_label: z.string() };
export const ReviewDetail = z.object({
  contract: z.literal('S07-REVIEW-1'),
  request: Request,
  ...Labels,
  review_version: z.number().int().nonnegative(),
  latest_review: Review.nullable(),
  capabilities: z.object({ record_review: z.boolean() }),
  server_time: z.string(),
});
export const ReviewSummary = z.object({
  id: z.uuid(),
  version: z.number().int().positive(),
  ...Labels,
  quantity: z.string(),
  updated_at: z.string(),
  latest_review: Review.nullable(),
});
export const ReviewOutcome = z.object({ original: Review, current: ReviewDetail });
export type ReviewType = z.infer<typeof Review>;
export type ReviewBodyType = z.infer<typeof ReviewBody>;
