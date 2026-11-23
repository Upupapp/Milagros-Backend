import type { FastifyRequest } from 'fastify';
import { C, type AlertRow, type AlertCommunityRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { assertCan, assertInScope, assertSub, requireStaff } from '../access/service.ts';
export const item = 'Advisories & alerts';
export const guard = { tab: 'sakuna', sub: item, item, action: 'View' };
export async function access(req: FastifyRequest, tx: RepositoryFactory, action = 'View') {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'sakuna', item);
  assertCan(ctx.person, 'sakuna', item, 'View');
  assertCan(ctx.person, 'sakuna', item, action);
  const acl = await tx.repo(C.alertAccess).findOne({ person_id: ctx.person.id });
  return { ...ctx, offices: ctx.person.superAdmin ? null : (acl?.office_ids ?? []) };
}
/**
 * QA-04 H2/H3 (BE-14): a person with no advisory office at all gets ALERT_OFFICE_UNASSIGNED (the code the analytics already
 * use), so the portal can say "no advisory office is assigned to you" rather than a generic refusal. Offices are assigned
 * separately (PUT /staff/alert-office-access/{personId}); a role never assigns one.
 */
export function officeAllowed(offices: string[] | null, id: string) {
  if (offices && offices.length === 0)
    throw new AppError(
      403,
      'ALERT_OFFICE_UNASSIGNED',
      'No advisory office is assigned to you. Ask the person who manages Access control to assign one.',
    );
  if (offices && !offices.includes(id))
    throw new AppError(403, 'ALERT_OFFICE_OUT_OF_SCOPE', 'This advisory belongs to an office that is not assigned to you');
}
/** Why an advisory list or context may hold nothing for this person: null, or ALERT_OFFICE_UNASSIGNED (no office at all). */
export const withheldReason = (offices: string[] | null) => (offices && offices.length === 0 ? ('ALERT_OFFICE_UNASSIGNED' as const) : null);
export async function communityScope(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'View') {
  const ctx = await access(req, tx, action);
  const community = await tx.repo(C.alertCommunities).require(id);
  officeAllowed(ctx.offices, community.office_id);
  const b = await tx.repo(C.barangays).require(community.barangay_id);
  assertInScope(ctx.person, 'sakuna', b.name);
  return { ctx, community, barangay: b };
}
export async function scoped(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'View') {
  const ctx = await access(req, tx, action);
  const advisory = await tx.repo(C.alertAdvisories).require(id);
  await snapshotScope(ctx, tx, advisory);
  return { ctx, advisory };
}
export async function snapshotScope(ctx: Awaited<ReturnType<typeof access>>, tx: RepositoryFactory, advisory: AlertRow) {
  officeAllowed(ctx.offices, advisory.office_id);
  if (advisory.content.audience === 'municipality_public' && ctx.person.scope !== 'lgu')
    throw new AppError(403, 'OUT_OF_SCOPE', 'Municipality-wide advisory requires complete municipal scope');
  for (const cid of advisory.content.community_ids) {
    const c = await tx.repo(C.alertCommunities).require(cid);
    const b = await tx.repo(C.barangays).require(c.barangay_id);
    assertInScope(ctx.person, 'sakuna', b.name);
    officeAllowed(ctx.offices, c.office_id);
  }
}
export function communityVisible(scope: 'lgu' | string[], offices: string[] | null, c: AlertCommunityRow, barangayName: string) {
  return (!offices || offices.includes(c.office_id)) && (scope === 'lgu' || scope.includes(barangayName));
}
export async function visibleIds(
  req: FastifyRequest,
  tx: RepositoryFactory,
  query: { state?: AlertRow['state']; office_id?: string; level?: 'info' | 'warning' | 'danger' } = {},
) {
  const ctx = await access(req, tx);
  const bs = await tx.repo(C.barangays).find({});
  const allowed = bs.filter((b) => ctx.person.scope === 'lgu' || ctx.person.scope.includes(b.name));
  const areas = await tx.repo(C.alertAreas).find({
    in: { barangay_id: allowed.map((b) => b.id), ...(ctx.offices ? { office_id: ctx.offices } : {}) },
    ...(query.office_id ? { where: { office_id: query.office_id } } : {}),
    limit: 13501,
  });
  if (areas.length > 13500) throw new AppError(409, 'ALERT_LOCAL_SCAN_LIMIT', 'Local scoped13500-area limit reached');
  const rows = await tx.repo(C.alertAdvisories).find({
    in: { id: [...new Set(areas.map((a) => a.advisory_id))] },
    where: { ...(query.state ? { state: query.state } : {}), ...(query.office_id ? { office_id: query.office_id } : {}) },
    limit: 501,
  });
  if (rows.length > 500)
    throw new AppError(
      409,
      'ALERT_LOCAL_SCAN_LIMIT',
      'There are more than 500 advisories to check. Narrow the list by office or date and try again.',
    );
  const communities = await tx
    .repo(C.alertCommunities)
    .find({ in: { barangay_id: allowed.map((b) => b.id), ...(ctx.offices ? { office_id: ctx.offices } : {}) }, limit: 501 });
  if (communities.length > 500) throw new AppError(409, 'ALERT_LOCAL_SCAN_LIMIT', 'Community scope limit500 reached');
  const known = new Map(communities.map((c) => [c.id, c]));
  const bids = new Set(allowed.map((b) => b.id));
  return rows
    .filter(
      (a) =>
        (!query.level || a.content.level === query.level) &&
        (a.content.audience === 'municipality_public'
          ? ctx.person.scope === 'lgu'
          : a.content.community_ids.every((id) => {
              const c = known.get(id);
              return !!c && bids.has(c.barangay_id) && (!ctx.offices || ctx.offices.includes(c.office_id));
            })),
    )
    .map((a) => a.id);
}
export const actor = (ctx: Awaited<ReturnType<typeof access>>, now: string) => ({
  actor_user_id: ctx.user.id,
  acting_person_id: ctx.person.id,
  recorded_at: now,
});
export const canonicalAlertOffice = (row: AlertRow) => row.office_id;
export async function visibleCommunityIds(req: FastifyRequest, tx: RepositoryFactory) {
  const ctx = await access(req, tx);
  const bs = (await tx.repo(C.barangays).find({})).filter((b) => ctx.person.scope === 'lgu' || ctx.person.scope.includes(b.name));
  const rows = await tx
    .repo(C.alertCommunities)
    .find({ in: { barangay_id: bs.map((b) => b.id), ...(ctx.offices ? { office_id: ctx.offices } : {}) }, limit: 501 });
  if (rows.length > 500) throw new AppError(409, 'ALERT_LOCAL_SCAN_LIMIT', 'Local scoped500-community limit reached');
  return rows.map((c) => c.id);
}
