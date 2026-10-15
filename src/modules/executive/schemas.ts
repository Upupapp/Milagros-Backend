import { z } from 'zod';

const text = (max = 1000) => z.string().trim().min(1).max(max);
const ids = z.array(z.uuid()).min(1).max(27).refine(v => new Set(v).size === v.length, 'Repeated scope ID');
export const Kind = z.enum(['executive', 'situation', 'vulnerability', 'evacuation', 'damage', 'afteraction']);
export const Scope = z.object({ office_ids: ids, barangay_ids: ids });
export const Params = Scope.extend({
  event_id: z.uuid(), kind: Kind, from: z.iso.datetime({offset:true}), through: z.iso.datetime({offset:true}),
  cutoff: z.iso.datetime({offset:true}).nullable(),
}).strict();
export type ParamsType = z.infer<typeof Params>;
export const Generate = Params.extend({client_uuid:z.uuid()});
export const Metric = z.object({
  domain:z.enum(['situation','vulnerability','evacuation','relief','damage']),
  metric:z.string(), label:z.string(), kind:z.enum(['Snapshot','Flow']), unit:z.string(),
  validation:z.enum(['Validated','Preliminary','Unknown']), value:z.string().nullable(),
  known:z.number().int(), unknown:z.number().int(), coverage:z.array(z.uuid()),
  qualification:z.string(),
});
export const Provenance = z.object({
  ref:z.string(), source:z.literal('S08'), revision:z.number().int(), content_revision:z.number().int(),
  observed_at:z.string().nullable(), recorded_at:z.string(), recorded_status:z.string(),
  digest:z.string(), barangay_id:z.uuid(), office_id:z.uuid(),
});
export const ImprovementManifest = z.object({
  id:z.uuid(), version:z.number().int(), stage:z.enum(['open','in_progress','completed']),
  barangay_id:z.uuid(), office_id:z.uuid(), due:z.iso.date(),
  evidence_recorded:z.boolean(), owner_recorded:z.boolean(), measure_recorded:z.boolean(),
});
export const Manifest = z.object({
  schema_version:z.literal('S09-1'), kind:Kind, params:Params,
  effective_cutoff:z.string(), cutoff_mode:z.enum(['current_atomic','historical_known_at']),
  generated_at:z.string(), event_name:z.string(),
  display_timezone:z.literal('Asia/Manila'), interval_semantics:z.literal('inclusive'),
  scope_key:z.string(), units_policy:z.literal('separate_units_and_loss_categories'),
  metrics:z.array(Metric), provenance:z.array(Provenance),
  dependencies:z.array(z.object({domain:z.string(),reason:z.string()})),
  improvements:z.array(ImprovementManifest),
});
export type ManifestType = z.infer<typeof Manifest>;
export const ReportData = z.object({
  actor_user_id:z.string(), acting_person_id:z.string(), client_uuid:z.uuid(), request_hash:z.string(),
  scope_key:z.string(), event_id:z.uuid(), office_ids:ids, barangay_ids:ids,
  source_damage:z.boolean(), manifest:Manifest, manifest_sha256:z.string(),
  source_links:z.array(z.object({ref:z.string(),assessment_id:z.uuid(),history_id:z.uuid().nullable()})),
});
export type ReportDataType=z.infer<typeof ReportData>;
const row={id:z.uuid(),version:z.number().int(),created_at:z.string(),updated_at:z.string()};
export const Report=z.object({...row,manifest:Manifest,manifest_sha256:z.string()});
export const Plan=z.object({
  finding:text(2000), observed_at:z.iso.datetime({offset:true}), evidence:text(2000),
  owner_role_id:z.uuid(), due:z.iso.date(), success_measure:text(1000),
}).strict();
export const ImprovementData=z.object({
  report_id:z.uuid(), event_id:z.uuid(), barangay_id:z.uuid(), office_id:z.uuid(),
  plan:Plan, stage:z.enum(['open','in_progress','completed']), completion:z.string(),
  completed_at:z.string().nullable(),
});
export type ImprovementDataType=z.infer<typeof ImprovementData>;
export const Improvement=ImprovementData.extend(row);
export const ImprovementCreate=z.object({client_uuid:z.uuid(),report_id:z.uuid(),barangay_id:z.uuid(),office_id:z.uuid(),plan:Plan}).strict();
export const ImprovementSave=z.object({client_uuid:z.uuid(),expected_version:z.number().int().min(1),plan:Plan}).strict();
export const Close=z.object({client_uuid:z.uuid(),expected_version:z.number().int().min(1),evidence:text(2000),attested:z.literal(true)}).strict();
export const ImprovementHistory=z.object({...row,improvement_id:z.uuid(),event_id:z.uuid(),report_id:z.uuid(),office_id:z.uuid(),barangay_id:z.uuid(),actor_user_id:z.string(),acting_person_id:z.string(),action:z.string(),recorded_at:z.string(),snapshot:Improvement});
