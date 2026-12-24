import type { FastifyRequest } from 'fastify';
import { C, type AlertRow, type AlertCommunityRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { scanPage } from '../../lib/pagination.ts';
import { cursorAfter, type Page, type RepositoryFactory } from '../../ports/repository.ts';
import { assertCan, assertInScope, assertSub, requireStaff } from '../access/service.ts';
const item = 'Advisories & alerts';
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
/** The filters of an advisory list. */
interface AdvisoryQuery {
  state?: AlertRow['state'] | undefined;
  office_id?: string | undefined;
  level?: AlertRow['content']['level'] | undefined;
}
/** Advisories one request of a list reads at most; past it the page is given as it is, with where the next one starts. */
const ADVISORY_SCAN_BUDGET = 5000;
/**
 * The advisories this person may see: of their own offices, and for every community the advisory is meant for, one of
 * their offices and barangays (a municipality-wide one needs the whole municipality). `query` is what the database can
 * decide, `visible` the rest for a batch of rows, so a list of any size is read in batches (edge check, 25 Dec 2026: it
 * was read whole, and refused past 500 advisories).
 */
async function advisoryScope(req: FastifyRequest, tx: RepositoryFactory, filter: AdvisoryQuery) {
  const ctx = await access(req, tx);
  const names = new Map((await tx.repo(C.barangays).find({})).map((b) => [b.id, b.name]));
  const visible = async (rows: AlertRow[]) => {
    const wanted = new Set(rows.flatMap((a) => (a.content.audience === 'communities' ? a.content.community_ids : [])));
    const communities = wanted.size ? await tx.repo(C.alertCommunities).find({ in: { id: [...wanted] } }) : [];
    const mine = new Set(
      communities.filter((c) => communityVisible(ctx.person.scope, ctx.offices, c, names.get(c.barangay_id) ?? '')).map((c) => c.id),
    );
    return rows.filter(
      (a) =>
        (!filter.level || a.content.level === filter.level) &&
        (a.content.audience === 'municipality_public'
          ? ctx.person.scope === 'lgu'
          : a.content.community_ids.length > 0 && a.content.community_ids.every((id) => mine.has(id))),
    );
  };
  const query = {
    in: { ...(ctx.offices ? { office_id: ctx.offices } : {}) },
    where: { ...(filter.state ? { state: filter.state } : {}), ...(filter.office_id ? { office_id: filter.office_id } : {}) },
  };
  return { ctx, query, visible };
}
/** One page of the advisories this person may see, oldest first. */
export async function visiblePage(
  req: FastifyRequest,
  tx: RepositoryFactory,
  filter: AdvisoryQuery & { limit: number; cursor?: string | undefined },
) {
  const { ctx, query, visible } = await advisoryScope(req, tx, filter);
  const page = await scanPage(
    tx.repo(C.alertAdvisories),
    query,
    { limit: filter.limit, cursor: filter.cursor ?? null, budget: ADVISORY_SCAN_BUDGET },
    visible,
    (a) => Promise.resolve(a),
  );
  return { items: page.items, next_cursor: page.after ? cursorAfter(page.after) : null, withheld_reason: withheldReason(ctx.offices) };
}
/** Every advisory this person may see, for a figure or an export over all of them. */
export async function visibleAdvisories(req: FastifyRequest, tx: RepositoryFactory, filter: AdvisoryQuery = {}) {
  const { query, visible } = await advisoryScope(req, tx, filter);
  const all: AlertRow[] = [];
  let cursor: string | null = null;
  do {
    const page: Page<AlertRow> = await tx.repo(C.alertAdvisories).list({ ...query, limit: 500, cursor });
    all.push(...(await visible(page.items)));
    cursor = page.next_cursor;
  } while (cursor);
  return all;
}
/** Their ids, for a figure that reads something else about them. */
export async function visibleIds(req: FastifyRequest, tx: RepositoryFactory, filter: AdvisoryQuery = {}) {
  return (await visibleAdvisories(req, tx, filter)).map((a) => a.id);
}
export const actor = (ctx: Awaited<ReturnType<typeof access>>, now: string) => ({
  actor_user_id: ctx.user.id,
  acting_person_id: ctx.person.id,
  recorded_at: now,
});
export async function visibleCommunityIds(req: FastifyRequest, tx: RepositoryFactory) {
  const ctx = await access(req, tx);
  const bs = (await tx.repo(C.barangays).find({})).filter((b) => ctx.person.scope === 'lgu' || ctx.person.scope.includes(b.name));
  const rows = await tx
    .repo(C.alertCommunities)
    .project({ in: { barangay_id: bs.map((b) => b.id), ...(ctx.offices ? { office_id: ctx.offices } : {}) } }, ['id']);
  return rows.map((c) => c.id);
}
