import type { FastifyRequest } from 'fastify';
import { C, type CommandCaseRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { assertInScope } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { hash } from '../damage/service.ts';
import { access, officeAllowed, eventAllowed, scoped } from './access.ts';
import { record, validateReport } from './cases.ts';
import { staffBundle } from './media.ts';
import { ReportFields } from './schemas.ts';

export async function adopt(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  body: { client_uuid: string; expected_version: number; office_id: string; event_id: string | null; reason: string },
) {
  const ctx = await access(req, tx, 'Edit');
  officeAllowed(ctx.offices, body.office_id);
  await tx.repo(C.offices).require(body.office_id);
  eventAllowed(ctx.events, body.event_id);
  const intakeOffice = await tx.repo(C.offices).findOne({ key: 'mdrrmo' });
  if (!intakeOffice || body.office_id !== intakeOffice.id)
    throw new AppError(400, 'LEGACY_COMMAND_OFFICE', 'Older MDRRMO reports can only be adopted into the MDRRMO office.');
  const legacy = await tx.repo(C.incidents).require(id);
  assertInScope(ctx.person, 'sakuna', legacy.barangay);
  const digest = hash({ action: 'adopt_legacy', id, body, acting_person_id: ctx.person.id });
  const prior = await tx.repo(C.commandCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid });
  if (prior) {
    if (prior.request_hash !== digest || prior.result_kind !== 'case')
      throw new AppError(
        409,
        'IDEMPOTENCY_CONFLICT',
        'This adoption was already sent with different details. Start again from the report.',
      );
    await scoped(req, tx, id);
    markNoChange(req);
    return staffBundle(req, tx, prior.result as CommandCaseRow);
  }
  if (legacy.command_managed || (await tx.repo(C.commandCases).get(id)))
    throw new AppError(409, 'COMMAND_ALREADY_MANAGED', 'This report is already a Command & response case. Open that case instead.');
  assertVersion('incidents', legacy, body.expected_version);
  if (!['New', 'Acknowledged', 'Closed'].includes(legacy.status))
    throw new AppError(409, 'UNSUPPORTED_LEGACY_STATE', 'Unknown legacy state cannot imply a command success');
  const parsed = ReportFields.safeParse({
    type: legacy.type_key,
    title: legacy.title || legacy.type,
    reported_urgency: legacy.severity === 'medium' ? 'moderate' : (legacy.severity ?? 'unknown'),
    description: legacy.description,
    people: null,
    households: null,
    location: {
      mode: 'manual',
      description: legacy.sitio || 'Legacy reported location; not verified',
      lat: legacy.lat,
      lng: legacy.lng,
      accuracy_m: null,
      observed_at: null,
    },
    relation: { kind: 'none', reported_id: '', source: '' },
    evidence_ids: legacy.photo_file_id ? [legacy.photo_file_id] : [],
  });
  if (!parsed.success)
    throw new AppError(
      409,
      'LEGACY_CONTENT_REVIEW_REQUIRED',
      'Legacy type/content must be explicitly corrected through its existing authorized workflow before adoption',
    );
  validateReport(req, parsed.data);
  if (body.event_id) await tx.repo(C.damageEvents).require(body.event_id);
  const b = await tx.repo(C.barangays).findOne({ name: legacy.barangay });
  if (!b) throw new AppError(409, 'LEGACY_BARANGAY_UNRESOLVED', "Set the report's barangay before you adopt it.");
  const owner = await tx.repo(C.users).get(legacy.user_id);
  const phase = legacy.status === 'Closed' ? ('legacy_closed' as const) : ('received' as const);
  const now = req.server.deps.clock.now().toISOString();
  const saved = await tx.repo(C.commandCases).insert({
    id,
    incident_id: id,
    ref: legacy.ref,
    owner_user_id: owner?.kind === 'citizen' ? owner.id : null,
    office_id: body.office_id,
    barangay_id: b.id,
    barangay: b.name,
    event_id: body.event_id,
    intake: parsed.data,
    assessment: parsed.data,
    reporter: legacy.reporter_name,
    intake_source: `legacy:${legacy.source}:${legacy.status}`,
    phase,
    legacy_origin: { status: legacy.status, normalized_photo: !!legacy.photo_file_id },
    content_revision: 1,
    verified_revision: null,
    triage: null,
    response_revision: 0,
    response_evidence_ids: [],
    last_response: null,
    evacuees_transported: false,
    active_assignment_id: null,
    current_handoff_id: null,
    receiving_status: 'not_requested',
    closure: null,
    retained_evidence_ids: parsed.data.evidence_ids,
    public_updates: [
      {
        phase,
        message: 'Legacy report imported for explicit command review; no dispatch or closure approval inferred',
        occurred_at: now,
        recorded_at: now,
      },
    ],
  });
  await tx.repo(C.incidents).update(id, { command_managed: true }, legacy.version);
  await record(req, tx, saved, 'legacy_adopt', body.reason, ctx);
  await appendAudit(tx, req, {
    action: 'command.legacy_adopt',
    entity: 'command_incident',
    entity_id: id,
    after: { legacy_status: legacy.status, phase, reason: body.reason },
  });
  await tx
    .repo(C.commandCommands)
    .insert({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid, request_hash: digest, result_kind: 'case', result: saved });
  return staffBundle(req, tx, saved);
}
