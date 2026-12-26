import type { FastifyRequest } from 'fastify';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { effectiveStage, staffContext } from '../relief-intake/service.ts';
import { MappingOriginal } from '../relief-rules/schemas.ts';
import { operational, program } from '../relief-rules/service.ts';
import * as S from './schemas.ts';

/** New B read contract only: A's original endpoint and namespace remain intact. */
export async function recoverMapping(req: FastifyRequest, tx: RepositoryFactory, uuid: string) {
  const who = await staffContext(req, tx),
    cmd = await tx.repo(C.reliefRuleCommands).findOne({ actor_user_id: who.actor.user_id, client_uuid: uuid });
  if (!cmd || cmd.namespace !== 'S07-RELIEF-ASSESSMENT-2' || cmd.acting_person_id !== who.actor.person_id)
    throw new AppError(404, 'MAPPING_COMMAND_UNRESOLVED', 'No resolved own command; retain pending identity');
  const original = MappingOriginal.parse(cmd.result),
    op = await tx.repo(C.reliefOperations).require(original.operation_id),
    publication = await tx.repo(C.reliefRulePublications).require(original.publication_id);
  await program(req, tx, publication.program_key, 'relief');
  const p = await program(req, tx, op.mapping.program.key, 'relief'),
    d = await operational(req, tx, cmd.resource_id, true);
  if (
    op.intake_id !== d.row.id ||
    original.intake_id !== d.row.id ||
    op.version < original.operation_version ||
    d.row.version < original.intake_version
  )
    throw new AppError(
      503,
      'MAPPING_HISTORY_INCONSISTENT',
      'The assistance mapping history must be checked before this can continue. Contact the system administrator.',
    );
  // During an appeal the program can be chosen again too, but the page that reads this takes "allowed" with Under review only,
  // and shows nothing from it.
  const decision = await tx.repo(C.reliefDecisions).findOne({ intake_id: d.row.id }),
    stage = effectiveStage(d.row, req.server.deps.clock.now()),
    allowed = stage === 'under_review';
  return S.MappingOutcome.parse({
    original,
    current: {
      contract: S.MAPPING_RECOVERY,
      actor: who.actor,
      intake: {
        id: d.row.id,
        version: d.row.version,
        stage,
        need: d.row.need,
        original_program: d.detail.program,
        family_label: d.detail.family.family_name,
      },
      operation: { id: op.id, version: op.version },
      applicable_assignment: p.assignment,
      identity: {
        status: d.identity.identity === 'verified_account' ? 'current' : 'needs_verification',
        source_label: 'Canonical resident household',
        fingerprint: d.identity.fingerprint,
        checked_at: req.server.deps.clock.now().toISOString(),
        reasons:
          d.identity.identity === 'verified_account'
            ? []
            : [{ code: 'IDENTITY_VERIFICATION_REQUIRED', detail: 'Current identity requires verification' }],
      },
      mapping: op.mapping,
      manual_decision: decision
        ? S.ManualDecision.pick({ id: true, version: true, kind: true, recorded_at: true, citizen_reason: true }).parse(decision.decision)
        : null,
      capabilities: {
        map: { allowed, reasons: allowed ? [] : [{ code: 'ASSESSMENT_STAGE_REQUIRED', detail: 'Mapping writes require Under review' }] },
      },
      read_effect: 'none',
      server_time: req.server.deps.clock.now().toISOString(),
    },
  });
}
