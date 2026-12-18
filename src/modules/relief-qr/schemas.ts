import { z } from 'zod';
import { OwnIntake } from '../relief-intake/schemas.ts';
import { Claim } from '../relief-coverage/schemas.ts';
export const CONTRACT = 'S07-RELIEF-QR-1';
const id = z.uuid(),
  v = z.number().int().positive().safe(),
  time = z.iso.datetime({ offset: true }),
  text = z.string();
const Ref = z.object({ id, version: v });
// Encoded token UUID is independent of record/audit identity.
export const Code = z.string().regex(/^MLG-RD1\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
export const Guard = z.object({ reference: z.string().min(1).max(100), reference_version: v }).strict();
export const Query = z.object({ contract: z.literal(CONTRACT) }).strict();
export const Generate = Query.extend({ client_uuid: id, expected_intake_version: v, replace_reference: Ref.strict().nullable() }).strict();
export const Resolve = Query.extend({
  reference: z.string().min(1).max(100),
  expected_program_key: text.min(1).max(200),
  /** Optional since relief plan 4.2: a pack approved in an earlier operation is handed out under its program. */
  expected_cycle_id: id.nullable().optional(),
}).strict();
export const Own = z.object({
  contract: z.literal(CONTRACT),
  intake: z.object({ id, version: v, stage: OwnIntake.shape.stage }),
  program: z.object({ key: text, label: text }).nullable(),
  state: z.enum(['available', 'unavailable', 'stale', 'revoked']),
  reference: Ref.extend({ code: Code.nullable() }).nullable(),
  account_binding: z.enum(['verified_account_owner', 'unresolved']),
  requires_staff_recipient_verification: z.literal(true),
  capabilities: z.object({ generate: z.boolean(), replace: z.boolean() }),
  reasons: z.array(text),
  server_time: time,
});
export const Original = z.object({ client_uuid: id, reference_id: id, reference_version: v, recorded_at: time });
export const Outcome = z.object({ original: Original, current: Own });
export const Resolution = z.object({
  contract: z.literal(CONTRACT),
  reference: Ref,
  result: z.enum(['matched', 'recipient_unresolved', 'already_released', 'already_received', 'blocked']),
  intake: z.object({ id, version: v, stage: OwnIntake.shape.stage }),
  program: z.object({ key: text, label: text }),
  cycle: z.object({ id, version: v, label: text }),
  recipient: z.object({ member_id: id, label: text, identity_fingerprint: text }).nullable(),
  claim: Claim.pick({ id: true, version: true, state: true }),
  approval_source: z.enum(['current', 'changed', 'unavailable']),
  requires_staff_recipient_verification: z.literal(true),
  capabilities: z.object({ open_physical: z.boolean(), release: z.boolean(), receive: z.boolean() }),
  reasons: z.array(text),
  stock_effect: z.literal('none_on_lookup'),
  server_time: time,
});
export type QrOriginal = z.infer<typeof Original>;
export type ReferenceData = {
  intake_id: string;
  owner_user_id: string;
  token: string;
  binding: string;
  recipient_member_id: string;
  revoked: boolean;
};
