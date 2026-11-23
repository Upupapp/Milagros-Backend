import type { FastifyRequest } from 'fastify';
import { C, type DamageRow, type FileRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { assertCan, assertInScope, assertSub, requireStaff, scopeIn } from '../access/service.ts';

export const item = 'Damage & needs';
export const guard = { tab: 'sakuna', sub: item, item, action: 'View' };
export async function permissions(req: FastifyRequest, tx: RepositoryFactory, action = 'View', municipal = false) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'sakuna', item);
  assertCan(ctx.person, 'sakuna', item, 'View');
  assertCan(ctx.person, 'sakuna', item, action);
  if (municipal && ctx.person.scope !== 'lgu') throw new AppError(403, 'MUNICIPAL_REVIEW_REQUIRED', 'Municipal scope is required');
  const acl = await tx.repo(C.damageAccess).findOne({ person_id: ctx.person.id });
  return { ...ctx, offices: ctx.person.superAdmin ? null : (acl?.office_ids ?? []) };
}
export async function scoped(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'View', municipal = false) {
  const ctx = await permissions(req, tx, action, municipal);
  const row = await tx.repo(C.damageAssessments).require(id);
  assertInScope(ctx.person, 'sakuna', row.barangay);
  if (ctx.offices && !ctx.offices.includes(row.office_id))
    throw new AppError(403, 'OFFICE_OUT_OF_SCOPE', 'This assessment is outside your offices');
  return { ctx, row };
}
export async function filters(req: FastifyRequest, tx: RepositoryFactory) {
  const ctx = await permissions(req, tx);
  return { ...scopeIn<DamageRow>(ctx.person, 'sakuna'), ...(ctx.offices ? { office_id: ctx.offices } : {}) };
}
export async function assertEvidenceAccess(req: FastifyRequest, file: FileRow) {
  if (file.attached_to?.entity === 'damage_assessment') {
    await scoped(req, req.server.deps.store, file.attached_to.entity_id);
  } else {
    const ctx = await permissions(req, req.server.deps.store, 'Edit assessment');
    if (file.owner_user_id !== ctx.user.id || (ctx.offices && !ctx.offices.length))
      throw new AppError(403, 'FILE_FORBIDDEN', 'Evidence upload is outside your access');
  }
}
