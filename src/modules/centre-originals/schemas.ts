import { z } from 'zod';
export const MAX_BYTES = 10 * 1024 * 1024;
export const Limits = z.object({
  max_bytes: z.literal(MAX_BYTES),
  max_envelope_bytes: z.literal(MAX_BYTES + 128 * 1024),
  max_image_pixels: z.literal(16000000),
  max_image_edge: z.literal(8192),
  max_frames: z.literal(1),
  max_pdf_pages: z.literal(100),
  parser_timeout_ms: z.literal(5000),
  worker_old_heap_mib: z.literal(128),
  worker_young_heap_mib: z.literal(16),
  transfer_timeout_ms: z.literal(60000),
  concurrent_transfers: z.literal(1),
  declared_intents_per_configuration: z.literal(64),
  declared_intents_total: z.literal(512),
  all_intents_per_configuration: z.literal(128),
  all_intents_total: z.literal(1024),
  /** `skipped`: no malware scanner is set up; `metadefender`: every original is scanned before it is stored. */
  scan_status: z.enum(['skipped', 'metadefender']),
  purge_available: z.literal(false),
  os_memory_sandbox: z.literal(false),
});
export const limits = {
  max_bytes: MAX_BYTES,
  max_envelope_bytes: MAX_BYTES + 128 * 1024,
  max_image_pixels: 16000000,
  max_image_edge: 8192,
  max_frames: 1,
  max_pdf_pages: 100,
  parser_timeout_ms: 5000,
  worker_old_heap_mib: 128,
  worker_young_heap_mib: 16,
  transfer_timeout_ms: 60000,
  concurrent_transfers: 1,
  declared_intents_per_configuration: 64,
  declared_intents_total: 512,
  all_intents_per_configuration: 128,
  all_intents_total: 1024,
  purge_available: false as const,
  os_memory_sandbox: false as const,
} as const;
const Declaration = z
  .object({
    size: z.number().int().positive().max(MAX_BYTES),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    original_name: z
      .string()
      .min(1)
      .max(200)
      .refine((v) => ![...v].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127), 'Control characters are not allowed'),
  })
  .strict();
const Versions = z
  .object({
    expected_version: z.number().int().positive(),
    expected_configuration_version: z.number().int().positive(),
    profile_revision: z.number().int().positive(),
  })
  .strict();
export const Reserve = Versions.extend({ client_uuid: z.uuid(), declaration: Declaration }).strict();
export const IntentData = z.object({
  actor_user_id: z.uuid(),
  acting_person_id: z.string(),
  session_key: z.string().nullable(),
  client_uuid: z.uuid(),
  configuration_id: z.uuid(),
  evidence_id: z.uuid(),
  centre_id: z.uuid(),
  has_declaration: z.boolean(),
  digest: z.string().nullable(),
  declaration: Declaration.nullable(),
  expected_version: z.number().int().positive().nullable(),
  expected_configuration_version: z.number().int().positive().nullable(),
  profile_revision: z.number().int().positive().nullable(),
  state: z.enum(['reserved', 'receiving', 'committed', 'closed_without_commit']),
  object_key: z.string(),
  file_id: z.uuid(),
  closed_at: z.string().nullable(),
  committed_at: z.string().nullable(),
});
export const IntentView = z.object({
  client_uuid: z.uuid(),
  intent_version: z.number().int().positive(),
  configuration_id: z.uuid(),
  evidence_id: z.uuid(),
  state: z.enum(['reserved', 'receiving', 'committed', 'closed_without_commit']),
  file_id: z.uuid().nullable(),
  committed_at: z.string().nullable(),
  closed_at: z.string().nullable(),
  definitive_no_publication: z.boolean(),
  purge_available: z.literal(false),
});
export const LinkBody = Versions.extend({ client_uuid: z.uuid(), file_id: z.uuid() }).strict();
export const UnlinkBody = LinkBody.extend({ reason: z.string().trim().min(1).max(1000) }).strict();
export const FileView = z.object({
  id: z.uuid(),
  purpose: z.literal('centre_configuration_evidence'),
  mime: z.string(),
  size: z.number().int(),
  sha256: z.string(),
  original_name: z.string().nullable(),
  uploaded_at: z.string(),
  uploaded_by: z.uuid(),
  scan_status: z.enum(['skipped', 'clean', 'infected', 'pending']),
  available: z.boolean(),
  retention_policy: z.literal('unknown_no_purge'),
});
export const LinkData = z.object({ configuration_id: z.uuid(), evidence_id: z.uuid(), file_id: z.uuid(), active: z.boolean() });
export const EventData = z.object({
  configuration_id: z.uuid(),
  evidence_id: z.uuid(),
  file_id: z.uuid(),
  action: z.enum(['attach', 'unlink']),
  reason: z.string().nullable(),
  actor_user_id: z.uuid(),
  recorded_at: z.string(),
  configuration_version: z.number().int().positive(),
  evidence_version: z.number().int().positive(),
  dependency_revision: z.number().int().positive(),
});
export const OriginalsView = z.object({
  configuration_id: z.uuid(),
  evidence_id: z.uuid(),
  configuration_version: z.number().int().positive(),
  evidence_version: z.number().int().positive(),
  private_fields: z.enum(['included', 'withheld']),
  history_fields: z.enum(['included', 'withheld']),
  current: FileView.nullable(),
  history: z.array(EventData.extend({ file: FileView.nullable() })),
  purge_available: z.literal(false),
});
