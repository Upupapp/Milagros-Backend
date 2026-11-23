import { z } from 'zod';
import { Profile, Receipt, Query } from './schemas.ts';
export { Query };
export const PreviewInput = z.object({ job_id: z.uuid(), csv: z.string().min(1).max(1048576) }).strict();
export const Ticket = z
  .object({
    schema: z.literal('S05-A2-1'),
    job_id: z.uuid(),
    actor_user_id: z.uuid(),
    acting_person_id: z.string(),
    source_digest: z.string(),
    expires_at: z.string(),
    key: z.string(),
    line: z.number().int(),
    profile: Profile,
    centre_id: z.uuid().nullable(),
    expected_version: z.number().int().positive().nullable(),
  })
  .strict();
export const Preview = z.object({
  job_id: z.uuid(),
  source_digest: z.string(),
  expires_at: z.string(),
  rows: z.array(
    z.object({
      key: z.string(),
      line: z.number().int(),
      errors: z.array(z.string()),
      row_token: z.string().nullable(),
      suggested_decision: z.enum(['Create', 'Update']),
    }),
  ),
  writes: z.literal('none'),
});
export const Commit = z
  .object({
    client_uuid: z.uuid(),
    row_token: z.string().max(65536),
    decision: z.enum(['Create', 'Update', 'Skip']),
    confirmed_update: z.boolean().default(false),
  })
  .strict();
export const Result = z.object({
  job_id: z.uuid(),
  row_key: z.string(),
  line: z.number().int(),
  client_uuid: z.uuid(),
  decision: z.enum(['Create', 'Update', 'Skip']),
  status: z.enum(['Saved', 'Failed', 'Skipped']),
  receipt: Receipt.nullable(),
  error_code: z.string().nullable(),
  recorded_at: z.string(),
});
export type ImportTicket = z.infer<typeof Ticket>;
export type ImportResult = z.infer<typeof Result>;
