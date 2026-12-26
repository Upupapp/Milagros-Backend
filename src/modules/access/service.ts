import type { FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import { C, type StaffGrantRow, type StaffProfileRow, type UserRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { FindQuery, RepositoryFactory, Row } from '../../ports/repository.ts';
import { requireUser } from '../../plugins/auth.ts';
import { can, canOpenSub, canOpenTab, inScope, tabByKey, visibleBarangays, visibleItems, type Person } from './engine.ts';
import { subSlug } from './portal/nav.ts';
import { currentSubSlug, withCurrentSubs } from './retired-subs.ts';
import { SUB_DISPLAY, actionLabel, itemLabel, tabLabel } from './section-permissions.ts';

export interface StaffContext {
  /** The signed-in user (the real actor, also while viewing as someone). */
  user: UserRow;
  profile: StaffProfileRow;
  /** The person whose access applies (the viewed-as person during view-as, Sprint 5). */
  person: Person;
  /** The signed-in person (differs from `person` only during view-as). */
  actor: Person;
  /** Profile of the viewed-as person, or null. */
  viewingAs: StaffProfileRow | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    staffCtx?: StaffContext;
  }
}

export async function loadPerson(tx: RepositoryFactory, profile: StaffProfileRow): Promise<Person> {
  return personFrom(profile, await tx.repo(C.staffGrants).all({ staff_id: profile.id }));
}

/** Batched loadPerson for lists: one grants query for every profile (v1.1, `GET /staff/users`). */
export async function loadPeople(tx: RepositoryFactory, profiles: readonly StaffProfileRow[]): Promise<Map<string, Person>> {
  const grants = profiles.length ? await tx.repo(C.staffGrants).find({ in: { staff_id: profiles.map((p) => p.id) } }) : [];
  const byStaff = new Map<string, StaffGrantRow[]>();
  for (const g of grants) (byStaff.get(g.staff_id) ?? byStaff.set(g.staff_id, []).get(g.staff_id)!).push(g);
  return new Map(profiles.map((p) => [p.id, personFrom(p, byStaff.get(p.id) ?? [])]));
}

function personFrom(profile: StaffProfileRow, grants: readonly StaffGrantRow[]): Person {
  return {
    id: profile.person_id,
    name: profile.display_name,
    role: profile.role_title,
    ...(profile.role_key ? { roleKey: profile.role_key } : {}),
    superAdmin: profile.super_admin,
    scope: profile.scope,
    // A retired sub function still stored reads as the page it merged into (retired-subs.ts).
    tabs: profile.super_admin ? {} : withCurrentSubs(Object.fromEntries(grants.map((g) => [g.tab, { subs: g.subs, items: g.items }]))),
  };
}

const LOOKS = new Set(['GET', 'HEAD', 'OPTIONS']);
/** Resolves the staff context (memoised per request). Citizens and unregistered identities get 403. */
export async function requireStaff(req: FastifyRequest): Promise<StaffContext> {
  if (req.staffCtx) return req.staffCtx;
  const user = requireUser(req);
  if (user.kind !== 'staff') throw new AppError(403, 'STAFF_ONLY', 'This route is for LGU staff');
  const store = req.server.deps.store;
  const profile = await store.repo(C.staffProfiles).findOne({ user_id: user.id });
  if (!profile) throw new AppError(403, 'NO_ACCESS', 'No staff profile for this user');
  const actor = await loadPerson(store, profile);
  let person = actor;
  let viewingAs: StaffProfileRow | null = null;
  const header = req.headers['x-view-as'];
  if (typeof header === 'string' && header.length > 0 && header !== profile.person_id) {
    // Only the Super Admin may view the portal as someone else; it is logged under the real actor (audit, Sprint 5).
    if (!profile.super_admin) throw new AppError(403, 'VIEW_AS_FORBIDDEN', 'Only the Super Admin can view as another person');
    viewingAs = await store.repo(C.staffProfiles).findOne({ person_id: header });
    if (!viewingAs) throw new AppError(404, 'NOT_FOUND', `No staff person "${header}"`);
    // Decided 26 Dec 2026: to look only. Who did what stays clear, and nobody approves in the name of someone else.
    if (!LOOKS.has(req.method) && !req.routeOptions.config.viewAs)
      throw new AppError(
        403,
        'VIEW_AS_READ_ONLY',
        'You are only looking at the portal as someone else. Go back to your own view to change something.',
      );
    person = await loadPerson(store, viewingAs);
  }
  req.staffCtx = { user, profile, person, actor, viewingAs };
  return req.staffCtx;
}

export function denyMissingAction(tab: string, item: string, action: string): AppError {
  return new AppError(403, 'MISSING_ACTION', `Needs the ${actionLabel(action)} action on ${itemLabel(item)}`, { tab, item, action });
}

function assertTab(p: Person, tab: string): void {
  if (!canOpenTab(p, tab)) throw new AppError(403, 'NO_ACCESS', `No access to the ${tabLabel(tab)} tab`, { tab });
}

export function assertSub(p: Person, tab: string, subLabel: string): void {
  assertTab(p, tab);
  const slug = currentSubSlug(tab, subSlug(subLabel));
  // The page's display name (e.g. "Sample arrival"), which can differ from the name its key was made from.
  const shown = SUB_DISPLAY[slug] ?? tabByKey(tab)?.subs.find((s) => s.slug === slug)?.label ?? subLabel;
  if (!canOpenSub(p, tab, slug)) throw new AppError(403, 'NO_ACCESS', `No access to ${shown}`, { tab, sub: subLabel });
}

export function assertCan(p: Person, tab: string, item: string, action: string): void {
  if (!can(p, tab, item, action)) throw denyMissingAction(tab, item, action);
}

/** A record in a barangay the person cannot see "does not open": 403 OUT_OF_SCOPE. LGU-only tabs ignore scope. */
export function assertInScope(p: Person, tab: string, barangay: string | null | undefined): void {
  if (!inScope(p, tab, barangay)) throw new AppError(403, 'OUT_OF_SCOPE', 'This record is outside your barangays', { tab, barangay });
}

/**
 * Audience check for anything addressed to barangays (broadcasts, advisories): an empty list means the whole LGU,
 * which only LGU-wide staff (or the Super Admin) may choose; otherwise every named barangay must be in scope.
 */
export function assertAudienceInScope(p: Person, tab: string, barangays: readonly string[], wholeLguMessage: string): void {
  if (barangays.length === 0) {
    if (p.scope !== 'lgu' && !p.superAdmin) throw new AppError(403, 'OUT_OF_SCOPE', wholeLguMessage, { field: 'audience_barangays' });
    return;
  }
  for (const b of barangays) assertInScope(p, tab, b);
}

/** Narrows a list to the person's barangays (and, on Dokyu/Tulong/Digital ID, to items they can View). */
export function scopeList<T>(
  p: Person,
  tab: string,
  rows: T[],
  barangayOf: (r: T) => string | null,
  itemOf?: (r: T) => string | null,
): T[] {
  const brgys = visibleBarangays(p, tabByKey(tab));
  const items = itemOf ? visibleItems(p, tab) : null;
  return rows.filter((r) => {
    if (brgys !== null) {
      const b = barangayOf(r);
      if (!b || !brgys.includes(b)) return false;
    }
    if (items !== null && itemOf) {
      const i = itemOf(r);
      if (!i || !items.includes(i)) return false;
    }
    return true;
  });
}

/**
 * The same scope as `scopeList`, pushed down to the repository as an `IN` filter (so an indexed adapter reads only
 * the person's barangays and items). Returns `undefined` when the person sees everything.
 */
export function scopeIn<T extends Row>(
  p: Person,
  tab: string,
  fields: { barangay?: keyof T & string; item?: keyof T & string } = { barangay: 'barangay' as keyof T & string },
): FindQuery<T>['in'] {
  const out: Record<string, string[]> = {};
  const brgys = fields.barangay ? visibleBarangays(p, tabByKey(tab)) : null;
  if (brgys !== null && fields.barangay) out[fields.barangay] = brgys;
  const items = fields.item ? visibleItems(p, tab) : null;
  if (items !== null && fields.item) out[fields.item] = items;
  return Object.keys(out).length ? (out as unknown as FindQuery<T>['in']) : undefined;
}

/** Route guard: `{ preHandler: staffGuard({ tab: 'access', sub: 'Audit log', item: 'Audit log', action: 'View' }) }`. */
type GuardRule = { tab: string; sub?: string; item?: string; action?: string };
function assertRule(p: Person, rule: GuardRule) {
  if (rule.sub) assertSub(p, rule.tab, rule.sub);
  else assertTab(p, rule.tab);
  if (rule.item && rule.action) assertCan(p, rule.tab, rule.item, rule.action);
}
export function staffGuard(rule: GuardRule): preHandlerAsyncHookHandler {
  return async (req) => assertRule((await requireStaff(req)).person, rule);
}

const DESK_ACTIONS = ['View', 'View evacuee needs', 'Register evacuees', 'Manage evacuation'] as const;
/**
 * Whoever checks families in at an evacuation center (decided 26 Dec 2026): Evacuee monitoring with the actions the check-in
 * page itself needs. They may add a family that isn't on record yet and record the help its members need, without the right
 * to change residents' records: until then only the Super Admin could, and such a family waited at the door. Never while
 * looking at the portal as someone else.
 */
export const atCheckInDesk = (ctx: Pick<StaffContext, 'person' | 'viewingAs'>) =>
  !ctx.viewingAs &&
  canOpenSub(ctx.person, 'sakuna', 'evacuee-monitoring') &&
  DESK_ACTIONS.every((a) => can(ctx.person, 'sakuna', 'Evacuee monitoring', a));
/** `staffGuard`, which the check-in desk passes too; the route itself keeps the desk to what it is for. */
export function staffGuardOrDesk(rule: GuardRule): preHandlerAsyncHookHandler {
  return async (req) => {
    const ctx = await requireStaff(req);
    if (!atCheckInDesk(ctx)) assertRule(ctx.person, rule);
  };
}
