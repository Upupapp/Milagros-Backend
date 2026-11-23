import type { FastifyRequest } from 'fastify';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { recipientBinding } from './binding.ts';
import type { z } from 'zod';
import type { Guard } from './schemas.ts';
import { Code } from './schemas.ts';

export async function referenceRecord(tx: RepositoryFactory, code: string) {
  if (!Code.safeParse(code).success) throw new AppError(422, 'RELIEF_QR_INVALID', 'Use the complete opaque request reference');
  const row = await tx.repo(C.reliefDistributionReferences).findOne({ token: code });
  if (!row) throw new AppError(404, 'RELIEF_QR_NOT_AVAILABLE', 'No available reference');
  return row;
}
/** Call only after target authorization, and only on new physical execution. */
export async function validateReference(req: FastifyRequest, tx: RepositoryFactory, row: Awaited<ReturnType<typeof referenceRecord>>) {
  const head = await tx.repo(C.reliefDistributionHeads).findOne({ intake_id: row.intake_id });
  if (row.revoked || head?.reference_id !== row.id)
    throw new AppError(409, 'RELIEF_QR_REVOKED', 'Reference replaced; refresh the current own reference');
  const b = await recipientBinding(tx, row.intake_id, req.server.deps.clock.now().toISOString());
  if (
    row.owner_user_id !== b.intake.owner_user_id ||
    row.binding !== b.binding ||
    row.recipient_member_id !== b.member_id ||
    !b.sourceCurrent
  )
    throw new AppError(409, 'RELIEF_QR_STALE', 'Reference binding changed; review current request and source');
  return b;
}
export async function physicalGuard(
  req: FastifyRequest,
  tx: RepositoryFactory,
  intakeId: string,
  guard: z.infer<typeof Guard>,
  recipient?: { member_id: string; identity_fingerprint: string },
) {
  const row = await referenceRecord(tx, guard.reference);
  if (row.intake_id !== intakeId) throw new AppError(404, 'RELIEF_QR_NOT_AVAILABLE', 'Reference does not match this authorized request');
  const b = await validateReference(req, tx, row);
  if (row.version !== guard.reference_version) throw new AppError(409, 'RELIEF_QR_VERSION_CONFLICT', 'Refresh the reference generation');
  if (!b.eligible || (recipient && (recipient.member_id !== b.member_id || recipient.identity_fingerprint !== b.identity.fingerprint)))
    throw new AppError(422, 'RELIEF_QR_RECIPIENT_UNRESOLVED', 'Explicit current account-owner recipient verification required');
  return { id: row.id, version: row.version };
}
