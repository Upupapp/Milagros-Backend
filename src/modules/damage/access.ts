import type { FastifyRequest } from 'fastify';
import { C, type DamageRow, type FileRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import type { Person } from '../access/portal/types.ts';
import { assertCan, assertInScope, assertSub, requireStaff, scopeIn } from '../access/service.ts';

const item = 'Damage & needs';
export const guard = { tab: 'sakuna', sub: item, item, action: 'View' };
/**
 * The offices whose damage reports somebody works with; null is every office. Staff of a barangay (S14, decided 26 Dec 2026) are in no
 * office of the municipality: when none was assigned to them, they work with the reports of their own barangays, whichever office
 * those are filed under. For everybody else no assignment stays no access.
 */
export async function damageOffices(tx: RepositoryFactory, person: Pick<Person, 'id' | 'superAdmin' | 'scope'>): Promise<string[] | null> {
  if (person.superAdmin) return null;
  const acl = await tx.repo(C.damageAccess).findOne({ person_id: person.id });
  if (acl) return acl.office_ids;
  return person.scope === 'lgu' ? [] : null;
}
export async function permissions(req: FastifyRequest, tx: RepositoryFactory, action = 'View', municipal = false) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'sakuna', item);
  assertCan(ctx.person, 'sakuna', item, 'View');
  assertCan(ctx.person, 'sakuna', item, action);
  if (municipal && ctx.person.scope !== 'lgu') throw new AppError(403, 'MUNICIPAL_REVIEW_REQUIRED', 'Municipal scope is required');
  return { ...ctx, offices: await damageOffices(tx, ctx.person) };
}
export async function scoped(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'View', municipal = false) {
  const ctx = await permissions(req, tx, action, municipal);
  const row = await tx.repo(C.damageAssessments).require(id);
  assertInScope(ctx.person, 'sakuna', row.barangay);
  if (ctx.offices && !ctx.offices.includes(row.office_id))
    throw new AppError(403, 'OFFICE_OUT_OF_SCOPE', 'This assessment is outside your offices');
  return { ctx, row };
}
/**
 * Live test 24 Dec 2026 (I31): damage reports of a disaster marked completed can no longer be added or changed. A report
 * already sent can still be validated, so it is not left waiting for good. Older disasters have no state: not ended.
 */
export async function assertEventOpen(tx: RepositoryFactory, eventId: string) {
  const event = await tx.repo(C.damageEvents).require(eventId);
  if (event.state === 'completed')
    throw new AppError(
      409,
      'EVENT_ENDED',
      'This disaster has ended, so its damage reports can no longer be added or changed. Ask the MDRRMO to mark it active again first.',
      { event_id: event.id },
    );
  return event;
}
/**
 * Live test 24 Dec 2026 (C1.7, C1.7.r): the person who sent a damage report can't also validate it or return it while it
 * waits for a decision; another person does. Everyone, a Super Admin too: the docs give no exemption. "Who sent it" is
 * the last send in the report's history (the highest version, as the portal reads it), by acting person or by account,
 * so viewing as someone else does not get round it.
 */
export async function assertNotSender(tx: RepositoryFactory, row: DamageRow, ctx: { person: { id: string }; user: { id: string } }) {
  const last = await lastSent(tx, row);
  if (last && (last.acting_person_id === ctx.person.id || last.actor_user_id === ctx.user.id))
    throw new AppError(403, 'DAMAGE_SELF_REVIEW', 'You sent this damage report, so another person must validate it or return it.');
}
/** The last time this report was sent, and by whom (undefined before the first). */
export async function lastSent(tx: RepositoryFactory, row: DamageRow) {
  const sends = await tx.repo(C.damageHistory).find({ where: { assessment_id: row.id, action: 'submit' } });
  return sends.sort((a, b) => a.snapshot.version - b.snapshot.version).at(-1);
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
