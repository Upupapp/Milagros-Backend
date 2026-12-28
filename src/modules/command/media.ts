import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { C, type CommandCaseRow, type FileRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { answersPending, objectIntact, readObject } from '../../lib/unit-objects.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { attachFile } from '../files/service.ts';
import { hash } from '../damage/service.ts';
import { VIDEO_MAX_BYTES } from '../files/purposes.ts';
import { isCommandPurpose } from './access.ts';

/** The most one step's proof can hold together: 3 files from a resident, 5 from staff, each as large as a video may be. */
export const EVIDENCE_TOTAL_BYTES = { citizen: 3 * VIDEO_MAX_BYTES, staff: 5 * VIDEO_MAX_BYTES };

const retained = (req: FastifyRequest, file: FileRow | null): file is FileRow =>
  !!file && !file.deleted_at && !(file.retention_until && file.retention_until < req.server.deps.clock.now().toISOString());
export async function bytes(req: FastifyRequest, file: FileRow | null) {
  if (!retained(req, file)) return null;
  const data = await readObject(req.server.deps.storage, file.key);
  return data && data.length === file.size && createHash('sha256').update(data).digest('hex') === file.sha256 ? data : null;
}
/** Availability only (inside a unit of work no bytes are kept, see lib/unit-objects.ts). */
async function intact(req: FastifyRequest, file: FileRow | null) {
  return retained(req, file) && (await objectIntact(req.server.deps.storage, file));
}
export async function attachStage(
  req: FastifyRequest,
  tx: RepositoryFactory,
  row: CommandCaseRow,
  ids: string[],
  actorId: string,
  citizen = false,
) {
  if (new Set(ids).size !== ids.length || ids.length > (citizen ? 3 : 5))
    throw new AppError(400, 'EVIDENCE_COUNT', 'Stage evidence must be unique and within its count limit');
  let total = 0;
  for (const id of ids) {
    const file = await tx.repo(C.files).get(id);
    const legacy =
      file?.purpose === 'incident_photo' &&
      row.legacy_origin &&
      file.attached_to?.entity === 'incident' &&
      file.attached_to.entity_id === row.id &&
      row.retained_evidence_ids.includes(id);
    if (!file || (!isCommandPurpose(file.purpose) && !legacy))
      throw new AppError(400, 'INVALID_COMMAND_EVIDENCE', 'Use a permitted owned command evidence upload');
    if (legacy) {
      total += file.size;
      continue;
    }
    if (citizen && file.purpose !== 'command_citizen_evidence')
      throw new AppError(403, 'PRIVATE_RESPONSE_EVIDENCE', 'Resident cannot attach staff originals');
    await attachFile(
      tx,
      id,
      { entity: 'command_incident', entity_id: row.id },
      { purposes: ['command_citizen_evidence', 'command_staff_evidence'], ...(!file.attached_to ? { ownerUserId: actorId } : {}) },
    );
    // A provisional false (answersPending) carries on, so the unit asks for every stage file in one run.
    if (!(await intact(req, file)) && !answersPending())
      throw new AppError(409, 'EVIDENCE_UNAVAILABLE', 'Original bytes unavailable; preserve other input and retry');
    total += file.size;
  }
  if (total > EVIDENCE_TOTAL_BYTES[citizen ? 'citizen' : 'staff'])
    throw new AppError(
      400,
      'EVIDENCE_TOTAL_LIMIT',
      'This step already has the most evidence it can hold. Remove a file before adding another.',
    );
  const retained = [...new Set([...row.retained_evidence_ids, ...ids])];
  if (retained.length > 100)
    throw new AppError(409, 'INCIDENT_EVIDENCE_LIMIT', 'Incident retained evidence exceeds the local100-file limit');
  return retained;
}
export async function evidence(req: FastifyRequest, tx: RepositoryFactory, row: CommandCaseRow, ids = row.retained_evidence_ids) {
  const result = [];
  for (const id of ids) {
    const file = await tx.repo(C.files).get(id);
    const belongs = file?.attached_to?.entity_id === row.id && ['incident', 'command_incident'].includes(file.attached_to.entity);
    result.push({
      id,
      mime: file?.mime ?? '',
      size: file?.size ?? 0,
      sha256: file?.sha256 ?? '',
      original_name: file?.original_name ?? null,
      available: !!(belongs && (await intact(req, file))),
      representation:
        file?.purpose === 'incident_photo' || (row.legacy_origin?.normalized_photo && row.intake.evidence_ids.includes(id))
          ? ('legacy_normalized_copy' as const)
          : ('original' as const),
    });
  }
  return { evidence: result, evidence_digest: hash(result) };
}
/** When staff first opened the report while it was still Submitted; null until then. Reading it marks nothing. */
export const seenAt = async (tx: RepositoryFactory, row: Pick<CommandCaseRow, 'id'>) =>
  (await tx.repo(C.commandSeen).findOne({ incident_id: row.id }))?.seen_at ?? null;
export async function staffBundle(req: FastifyRequest, tx: RepositoryFactory, row: CommandCaseRow) {
  return {
    // Only a report a resident has in the app says when it was seen: the same value the app gets (ownAdmission).
    incident: row.owner_user_id ? { ...row, seen_at: await seenAt(tx, row) } : row,
    ...(await evidence(req, tx, row)),
    dependencies: { centre_admission: 'unavailable' as const, relief: 'unavailable' as const, alerts: 'unavailable' as const },
  };
}
/**
 * E2E 10 Dec 2026: what the review found when it did not validate the report (not actionable, or a duplicate), while that
 * review stands; null otherwise. An edit or a reopening clears the triage, and with it this.
 */
export const reviewOutcome = (row: Pick<CommandCaseRow, 'triage'>) => {
  const decision = row.triage?.decision;
  return decision === 'not_actionable' || decision === 'duplicate' ? decision : null;
};
export const citizenDto = (row: CommandCaseRow) => ({
  id: row.id,
  version: row.version,
  created_at: row.created_at,
  updated_at: row.updated_at,
  ref: row.ref,
  phase: row.phase,
  reported: row.intake,
  barangay_id: row.barangay_id,
  tracking: row.public_updates,
  receiving_status: row.evacuees_transported ? ('admission_unavailable' as const) : row.receiving_status,
  resolution: row.phase === 'closed' ? (row.closure?.outcome ?? null) : null,
  delivery: 'server_received' as const,
  staff_validation:
    row.phase === 'legacy_closed'
      ? ('legacy_unreviewed' as const)
      : row.phase === 'closed'
        ? ('closed_reviewed' as const)
        : row.verified_revision === row.content_revision
          ? ('reviewed' as const)
          : ('pending' as const),
  review_outcome: reviewOutcome(row),
});
