import type { FastifyRequest } from 'fastify';
import { C, type CommandCaseRow, type FileRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { requireCapability } from '../../plugins/auth.ts';
import { assertCan, assertInScope, assertSub, requireStaff, scopeIn } from '../access/service.ts';
import { can, canOpenSub, canOpenTab, type Person } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';

export const item = 'Command & response';
export const guard = { tab: 'sakuna', sub: item, item, action: 'View' };
export async function access(req: FastifyRequest, tx: RepositoryFactory, action = 'View', municipal = false) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'sakuna', item);
  assertCan(ctx.person, 'sakuna', item, 'View');
  assertCan(ctx.person, 'sakuna', item, action);
  if (municipal && ctx.person.scope !== 'lgu')
    throw new AppError(403, 'MUNICIPAL_COMMAND_REQUIRED', 'Resource administration requires municipal scope');
  return { ...ctx, ...(await assignment(ctx.person, tx)) };
}
/** Explicit office/event assignment (null = unrestricted, Super Admin only; no office row = no offices). */
async function assignment(person: Person, tx: RepositoryFactory) {
  const acl = await tx.repo(C.commandAccess).findOne({ person_id: person.id });
  return { offices: person.superAdmin ? null : (acl?.office_ids ?? []), events: person.superAdmin ? null : (acl?.event_ids ?? null) };
}
const caseFilters = (person: Person, a: { offices: string[] | null; events: string[] | null }) => ({
  ...scopeIn<CommandCaseRow>(person, 'sakuna'),
  ...(a.offices ? { office_id: a.offices } : {}),
  ...(a.events ? { event_id: [null, ...a.events] } : {}),
});
export function officeAllowed(offices: string[] | null, id: string) {
  if (offices && !offices.includes(id)) throw new AppError(403, 'COMMAND_OFFICE_OUT_OF_SCOPE', 'Command office assignment required');
}
export function eventAllowed(events: string[] | null, id: string | null) {
  if (events && id && !events.includes(id))
    throw new AppError(403, 'COMMAND_EVENT_OUT_OF_SCOPE', 'Command event assignment does not cover this incident');
}
export async function scoped(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'View') {
  const ctx = await access(req, tx, action);
  const incident = await tx.repo(C.commandCases).require(id);
  caseAllowed(ctx, incident);
  return { ctx, incident };
}
/** Whether someone with this command access may open this incident: its office, its disaster and its barangay. */
export function caseAllowed(
  ctx: Awaited<ReturnType<typeof access>>,
  incident: Pick<CommandCaseRow, 'office_id' | 'event_id' | 'barangay'>,
): void {
  officeAllowed(ctx.offices, incident.office_id);
  eventAllowed(ctx.events, incident.event_id);
  assertInScope(ctx.person, 'sakuna', incident.barangay);
}
export async function filters(req: FastifyRequest, tx: RepositoryFactory) {
  const ctx = await access(req, tx);
  return caseFilters(ctx.person, ctx);
}
/** The same case filters for the staff dashboard and work queue, or null (no error) without Command & response View. */
export async function viewableFilters(person: Person, tx: RepositoryFactory) {
  if (!canOpenTab(person, 'sakuna') || !canOpenSub(person, 'sakuna', subSlug(item)) || !can(person, 'sakuna', item, 'View')) return null;
  return caseFilters(person, await assignment(person, tx));
}
export async function own(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const who = await requireCapability(req, 'sakuna_incident');
  const incident = await tx.repo(C.commandCases).require(id);
  if (incident.owner_user_id !== who.user.id) throw new AppError(403, 'INCIDENT_NOT_OWNED', 'Only your own submitted report may be opened');
  return { who, incident };
}
export const isCommandPurpose = (purpose: string) => purpose === 'command_citizen_evidence' || purpose === 'command_staff_evidence';
export async function protectedFile(req: FastifyRequest, file: FileRow) {
  return (
    isCommandPurpose(file.purpose) ||
    !!(file.attached_to?.entity === 'incident' && (await req.server.deps.store.repo(C.commandCases).get(file.attached_to.entity_id)))
  );
}
export async function uploadAccess(req: FastifyRequest) {
  if (req.auth?.user?.kind === 'citizen') return requireCapability(req, 'sakuna_incident');
  const ctx = await access(req, req.server.deps.store);
  if (!['Edit', 'Respond', 'Close'].some((action) => can(ctx.person, 'sakuna', item, action)) || (ctx.offices && !ctx.offices.length))
    throw new AppError(403, 'COMMAND_UPLOAD_FORBIDDEN', 'Evidence needs Edit, Respond or Close and an assigned office');
  return ctx;
}
export async function assertEvidenceAccess(req: FastifyRequest, file: FileRow) {
  if (file.deleted_at) throw new AppError(404, 'NOT_FOUND', 'Original evidence unavailable');
  if (file.attached_to && (file.attached_to.entity === 'command_incident' || file.attached_to.entity === 'incident')) {
    if (req.auth?.user?.kind === 'citizen') {
      const { incident } = await own(req, req.server.deps.store, file.attached_to.entity_id);
      if (!incident.intake.evidence_ids.includes(file.id))
        throw new AppError(403, 'PRIVATE_RESPONSE_EVIDENCE', 'Only original resident intake evidence is available to its owner');
    } else await scoped(req, req.server.deps.store, file.attached_to.entity_id);
    return;
  }
  if (req.auth?.user?.kind === 'citizen') {
    const who = await requireCapability(req, 'sakuna_incident');
    if (file.purpose !== 'command_citizen_evidence' || file.owner_user_id !== who.user.id)
      throw new AppError(403, 'FILE_FORBIDDEN', 'Upload is not owned');
  } else {
    const ctx = await uploadAccess(req);
    if (file.owner_user_id !== ctx.user.id) throw new AppError(403, 'FILE_FORBIDDEN', 'Upload is outside your access');
  }
}
