import { revokeAllSessions } from '../identity/sessions.ts';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import { C, type RoleContacts, type RoleOffices, type RoleRow, type StaffProfileRow, type UserRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { foldText } from '../../lib/fold-text.ts';
import { AuthError, DEMO_PASSWORD, normalizeEmail } from '../../ports/auth.ts';
import { VersionConflictError, type DataStore, type RepositoryFactory } from '../../ports/repository.ts';
import { DEMO_STAFF } from '../../seed/demo-staff.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange, saveChange } from '../audit/no-change.ts';
import { resolveBarangayRef } from '../reference/barangay-ref.ts';
import { noticeAccessChanged, type NoticeActor } from '../staff-notices/service.ts';
import { can, canOpenSub, tabByKey, TABS, type Person, type TabGrant } from './engine.ts';
import { accessDiff, applyRoleTo, normaliseGrantTree, withoutGone } from './grants.ts';
import { handBackWork } from './less-access.ts';
import { madeItems, withEveryProgram } from './made-items.ts';
import { assignRoleRulingOffices, systemAudit } from './role-rulings.ts';
import { withCurrentSubs } from './retired-subs.ts';
import { itemLabel, SUB_DISPLAY, tabLabel } from './section-permissions.ts';
import { shippedRole } from './shipped-roles.ts';
import { subSlug } from './portal/nav.ts';
import { assertSub, denyMissingAction, loadPerson, requireStaff, type StaffContext } from './service.ts';
import type { Scope } from './portal/types.ts';

/** Access-control rules from the portal's docs/ACCESS_MODEL.md, enforced on the server. */

const canGrant = (p: Person) => can(p, 'access', 'Permissions', 'Grant');
const canRevoke = (p: Person) => can(p, 'access', 'Permissions', 'Revoke');

function needGrant(ctx: StaffContext) {
  if (!canGrant(ctx.person)) throw denyMissingAction('access', 'Permissions', 'Grant');
}
function needRevoke(ctx: StaffContext) {
  if (!canRevoke(ctx.person)) throw denyMissingAction('access', 'Permissions', 'Revoke');
}

interface Target {
  profile: StaffProfileRow;
  user: UserRow;
  person: Person;
}

/** `:id` is the portal person id ('mswdo2') or the user id. An id that matches nobody → 404 (never falls back to anyone). */
export async function findTarget(tx: RepositoryFactory, id: string): Promise<Target> {
  const profiles = tx.repo(C.staffProfiles);
  const profile = (await profiles.findOne({ person_id: id })) ?? (await profiles.findOne({ user_id: id }));
  if (!profile) throw new AppError(404, 'NOT_FOUND', `No staff person "${id}"`);
  const user = await tx.repo(C.users).require(profile.user_id);
  return { profile, user, person: await loadPerson(tx, profile) };
}

/** Nobody edits their own access (nor, while viewing as someone, that person's); the Super Admin cannot be edited. */
export function assertEditable(ctx: StaffContext, t: Target) {
  if (t.profile.super_admin) throw new AppError(403, 'SUPER_ADMIN_IMMUTABLE', 'The Super Admin always has everything and cannot be edited');
  if (t.profile.person_id === ctx.actor.id || t.profile.person_id === ctx.person.id) {
    throw new AppError(403, 'SELF_EDIT', 'Nobody edits their own access');
  }
  assertOwnStaff(ctx, t.person.scope);
}
/** Decided 26 Dec 2026: somebody limited to some barangays manages, and sets up, only staff limited to those barangays. */
function assertOwnStaff(ctx: StaffContext, scope: Scope) {
  const mine = ctx.actor.scope;
  if (ctx.profile.super_admin || mine === 'lgu') return;
  if (scope === 'lgu' || scope.some((b) => !mine.includes(b)))
    throw new AppError(403, 'STAFF_OUT_OF_SCOPE', `You manage only the staff of ${scopeWords(mine)}. Ask the Super Admin for the others.`);
}
/** Roles are for the whole municipality, so somebody limited to some barangays changes none of them (they do give them). */
function assertOwnRoles(ctx: StaffContext) {
  if (ctx.profile.super_admin || ctx.actor.scope === 'lgu') return;
  throw new AppError(403, 'STAFF_OUT_OF_SCOPE', 'Roles are for the whole municipality. Ask the Super Admin to change them.');
}
/** Decided 26 Dec 2026: the right to give or take away access (Grant and Revoke on Permissions) comes from the Super Admin only. */
function assertPassesNoAdmin(ctx: StaffContext, before: Record<string, TabGrant>, after: Record<string, TabGrant>) {
  if (ctx.profile.super_admin) return;
  const rights = (tabs: Record<string, TabGrant>) =>
    (tabs['access']?.items['Permissions'] ?? []).filter((a) => a === 'Grant' || a === 'Revoke');
  const had = rights(before);
  if (rights(after).some((a) => !had.includes(a)))
    throw new AppError(403, 'ACCESS_RIGHT_SUPER_ADMIN_ONLY', 'Only the Super Admin gives someone the right to change what others can do');
}

/** Who changed someone's access, as their staff notice names them (the signed-in person, by role). */
const changedBy = (ctx: StaffContext): NoticeActor => ({ user_id: ctx.user.id, role: ctx.actor.role });
const sameScope = (scope: Scope) => (scope === 'lgu' ? scope : [...scope].sort());
const scopeWords = (scope: Scope) => (scope === 'lgu' ? 'the whole LGU' : scope.length ? scope.join(', ') : 'none');
/** "A", "A and B", "A, B and C", and past three "A, B, C and 4 more". */
function some(names: readonly string[]): string {
  const first = names.slice(0, 3),
    last = names.length > 3 ? `${names.length - 3} more` : first.pop();
  return [first.join(', '), last].filter(Boolean).join(' and ');
}
/**
 * What a grants change means for the person, by the names in the menu and in its order (26 Dec 2026; before, it only
 * counted): "You can now open Payments › Transactions. What you can do changed on Relief & logistics. Barangays: Tawad."
 */
function grantsSentence(diff: { added: string[]; removed: string[] }, scope: Scope): string {
  const all = [...diff.added, ...diff.removed],
    opened: string[] = [],
    closed: string[] = [],
    changed: string[] = [];
  for (const { key, subs } of TABS) {
    const pages = subs.filter((s) => all.includes(`sub:${key}:${s.slug}`));
    for (const s of pages)
      (diff.added.includes(`sub:${key}:${s.slug}`) ? opened : closed).push(`${tabLabel(key)} › ${SUB_DISPLAY[s.slug] ?? s.label}`);
    // What they can do on a page or in a section that is new or gone goes without saying.
    if (all.includes(`tab:${key}`)) continue;
    const acts = all.filter((x) => x.startsWith(`act:${key}:`)).map((x) => x.slice(`act:${key}:`.length, x.lastIndexOf(':')));
    for (const item of new Set(acts)) if (!pages.some((s) => s.slug === subSlug(item))) changed.push(itemLabel(item));
  }
  return [
    opened.length ? `You can now open ${some(opened)}.` : '',
    closed.length ? `You can no longer open ${some(closed)}.` : '',
    changed.length ? `What you can do changed on ${some(changed.sort())}.` : '',
    all.some((x) => x.startsWith('scope:')) ? `Barangays: ${scopeWords(scope)}.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

async function normaliseScope(tx: RepositoryFactory, scope: Scope | undefined, fallback: Scope = 'lgu'): Promise<Scope> {
  if (scope === undefined) return fallback;
  if (scope === 'lgu') return 'lgu';
  return barangayNames(tx, scope);
}

/** Barangay names or barangay ids (the stable alias) are both accepted; stored as names, like the portal, each once. */
async function barangayNames(tx: RepositoryFactory, refs: readonly string[]): Promise<string[]> {
  const names: string[] = [];
  for (const ref of refs) {
    const isId = /^[0-9a-f]{8}-[0-9a-f]{4}-/.test(ref);
    const b = await resolveBarangayRef(tx, isId ? { barangay_id: ref } : { barangay: ref }, 'scope');
    if (!names.includes(b.name)) names.push(b.name);
  }
  return names;
}

/** A problem with apply-role's `barangays`, named as a form field (`details[]` with its path) so the portal can label it. */
const barangaysInvalid = (message: string) =>
  new AppError(400, 'VALIDATION_FAILED', message, [{ path: '/barangays', message, field: 'barangays' }]);

/** apply-role's `barangays`: checked exactly as PUT grants checks `scope`; an unknown barangay names the `barangays` field. */
async function roleBarangays(tx: RepositoryFactory, refs: readonly string[]): Promise<string[]> {
  try {
    return await barangayNames(tx, refs);
  } catch (err) {
    if (err instanceof AppError && err.code === 'VALIDATION_FAILED') throw barangaysInvalid(err.message);
    throw err;
  }
}

async function writePerson(tx: RepositoryFactory, t: Target, next: Person, expectedVersion?: number): Promise<StaffProfileRow> {
  const profile = await tx
    .repo(C.staffProfiles)
    .update(
      t.profile.id,
      { display_name: next.name, role_title: next.role, role_key: next.roleKey ?? null, scope: structuredClone(next.scope) },
      expectedVersion,
    );
  const grants = tx.repo(C.staffGrants);
  const existing = await grants.all({ staff_id: t.profile.id });
  for (const g of existing) if (!next.tabs[g.tab]) await grants.delete(g.id);
  for (const [tab, g] of Object.entries(next.tabs)) {
    const row = existing.find((e) => e.tab === tab);
    if (row) await grants.update(row.id, { subs: [...g.subs], items: structuredClone(g.items) });
    else await grants.insert({ staff_id: t.profile.id, tab, subs: [...g.subs], items: structuredClone(g.items) });
  }
  return profile;
}

/** Applies Grant/Revoke to a proposed change: giving needs Grant, taking away needs Revoke. */
function assertMayChange(
  ctx: StaffContext,
  before: { scope: Scope; tabs: Record<string, TabGrant> },
  after: { scope: Scope; tabs: Record<string, TabGrant> },
) {
  assertPassesNoAdmin(ctx, before.tabs, after.tabs);
  assertOwnStaff(ctx, after.scope);
  const diff = accessDiff(before, after);
  if (diff.added.length) needGrant(ctx);
  if (diff.removed.length) needRevoke(ctx);
  return diff;
}

export async function setGrants(
  req: FastifyRequest,
  id: string,
  body: { scope?: Scope; tabs: Record<string, TabGrant>; expected_version?: number },
) {
  const ctx = await requireStaff(req);
  return req.server.deps.store.run(async (tx) => {
    const t = await findTarget(tx, id);
    assertEditable(ctx, t);
    // Somebody else changed them meanwhile: said first, whatever else is wrong with what was sent.
    assertVersion(C.staffProfiles.name, t.profile, body.expected_version);
    // What they still hold of something that no longer exists comes off with this save, sent back or not. It is nobody's
    // decision, so it isn't counted as taken away (it needs no Revoke).
    const more = await madeItems(tx),
      held = withoutGone(t.person.tabs, more),
      leftovers = !isDeepStrictEqual(held, t.person.tabs);
    const next: Person = {
      ...t.person,
      scope: await normaliseScope(tx, body.scope, t.person.scope),
      tabs: normaliseGrantTree(withoutGone(body.tabs, more, t.person.tabs), more),
    };
    const diff = assertMayChange(ctx, { scope: t.person.scope, tabs: held }, next);
    // v1.1.2: the same scope and grants again → no-op (no version bump, no audit row).
    if (
      isDeepStrictEqual(next.scope, t.person.scope) &&
      isDeepStrictEqual(next.tabs, normaliseGrantTree(held, more)) &&
      !(leftovers && (canGrant(ctx.person) || canRevoke(ctx.person)))
    ) {
      markNoChange(req);
      return { profile: t.profile, person: t.person };
    }
    const profile = await writePerson(tx, t, next, body.expected_version);
    await appendAudit(tx, req, {
      action: 'staff_user.grants.update',
      entity: 'staff_user',
      entity_id: t.profile.person_id,
      before: t.person,
      after: { ...next, diff },
    });
    if (diff.removed.length) await handBackWork(tx, req, t.user.id, next);
    // Staff notices (owner, 27 Nov 2026): the person whose access someone else changed hears what changed and by whom.
    // Not when only something that no longer exists came off: nothing they can do changed.
    if (diff.added.length || diff.removed.length)
      await noticeAccessChanged(tx, {
        user_id: t.user.id,
        by: changedBy(ctx),
        what: grantsSentence(diff, next.scope),
        key: `grants:${profile.id}:${profile.version}`,
      });
    return { profile, person: next };
  });
}

/**
 * Gives a person `View` on the sub functions another save needs them to have (naming a center's manager or approver),
 * inside that save. Adds only: nothing they hold changes. The rules are those of `setGrants`: the caller needs Grant,
 * nobody edits themselves, and the person is told. Returns what was added, for the one audit entry of the caller's save
 * (as `office_access` is in `applyRole`); null when there was nothing to give.
 */
export async function giveView(
  tx: RepositoryFactory,
  ctx: StaffContext,
  id: string,
  wanted: readonly { tab: string; item: string }[],
): Promise<{ person_id: string; added: string[] } | null> {
  const t = await findTarget(tx, id),
    missing = wanted.filter((w) => !can(t.person, w.tab, w.item, 'View') || !canOpenSub(t.person, w.tab, subSlug(w.item)));
  if (!missing.length) return null;
  assertEditable(ctx, t);
  const more = await madeItems(tx),
    held = withoutGone(t.person.tabs, more),
    tabs = structuredClone(held);
  for (const { tab, item } of missing) {
    const g = (tabs[tab] ??= { subs: [], items: {} });
    g.subs = [...new Set([...g.subs, subSlug(item)])];
    g.items[item] = [...new Set([...(g.items[item] ?? []), 'View'])];
  }
  const next: Person = { ...t.person, tabs: normaliseGrantTree(tabs, more) },
    diff = assertMayChange(ctx, { scope: t.person.scope, tabs: held }, next),
    profile = await writePerson(tx, t, next);
  await noticeAccessChanged(tx, {
    user_id: t.user.id,
    by: changedBy(ctx),
    what: `You can now open ${missing.map((m) => itemLabel(m.item)).join(' and ')}.`,
    key: `grants:${profile.id}:${profile.version}`,
  });
  return { person_id: t.profile.person_id, added: diff.added };
}

/**
 * Whoever publishes a new program or document goes on working on it: `View` and `Approve` on it, inside the publishing
 * save. It is the one thing a person gives themselves: they wrote the service and could already approve in that section,
 * and it adds nothing else. Everyone else is given it under Access control. Nothing for the Super Admin, who has
 * everything, also while viewing as someone. Returns their access now and what was added; null when there was nothing to give.
 */
export async function giveOwnService(
  tx: RepositoryFactory,
  ctx: StaffContext,
  tab: string,
  item: string,
): Promise<{ person: Person; added: string[] } | null> {
  if (ctx.viewingAs || ctx.profile.super_admin) return null;
  const t = await findTarget(tx, ctx.profile.person_id),
    missing = ['View', 'Approve'].filter((a) => !can(t.person, tab, item, a));
  if (!missing.length) return null;
  const tabs = structuredClone(t.person.tabs),
    g = (tabs[tab] ??= { subs: [], items: {} }),
    had = g.items[item] ?? [];
  g.items[item] = (tabByKey(tab)?.actions ?? ['View', 'Approve']).filter((a) => had.includes(a) || missing.includes(a));
  await writePerson(tx, t, { ...t.person, tabs });
  return { person: { ...t.person, tabs }, added: missing.map((a) => `act:${tab}:${item}:${a}`) };
}

/**
 * `barangays` (portal, 19 Dec 2026): a barangay role's barangays, set in the same write and audit entry as the role, so
 * Create staff account and Change role never leave a person half set up. Setting barangays on their own (PUT grants)
 * also needs the Permissions page, so sending them here does too; Grant and Revoke are needed anyway.
 */
export async function applyRole(req: FastifyRequest, id: string, roleKey: string, expectedVersion?: number, barangays?: string[]) {
  const ctx = await requireStaff(req);
  // Giving a role replaces a person's access, so it needs both Grant and Revoke (portal role-page.ts).
  needGrant(ctx);
  needRevoke(ctx);
  if (barangays) assertSub(ctx.person, 'access', 'Permissions');
  return req.server.deps.store.run(async (tx) => {
    const t = await findTarget(tx, id);
    assertEditable(ctx, t);
    const role = await tx.repo(C.roles).findOne({ key: roleKey });
    if (!role || role.deleted_at) throw new AppError(404, 'NOT_FOUND', `No role "${roleKey}"`);
    if (barangays && role.scope === 'lgu') throw barangaysInvalid(`${role.title} covers the whole LGU, so it takes no barangays.`);
    const next = applyRoleTo(t.person, role, barangays && (await roleBarangays(tx, barangays)));
    // A role that still names something that no longer exists can be given all the same, without it.
    const more = await madeItems(tx);
    next.tabs = normaliseGrantTree(withoutGone(next.tabs, more), more);
    assertPassesNoAdmin(ctx, t.person.tabs, next.tabs);
    assertOwnStaff(ctx, next.scope);
    assertVersion(C.staffProfiles.name, t.profile, expectedVersion);
    // They have exactly this role already (a second try after one that stopped halfway): nothing to save, nobody to tell.
    const same =
      t.profile.role_key === role.key &&
      t.profile.role_title === next.role &&
      isDeepStrictEqual(sameScope(next.scope), sameScope(t.person.scope)) &&
      isDeepStrictEqual(next.tabs, t.person.tabs);
    // BE-14 (approved by the owner, 19 Nov 2026): a role a ruling gives its own office (the MDRRMO's) assigns that office
    // for advisories and Command & response too, so the queue and the advisory list are not empty (and, owner 21 Nov 2026,
    // damage assessments for the head and a whole-LGU Coordination directory scope unless one is set). Additive; recorded
    // in the one audit row of this write (`office_access`: kind, row before and after).
    const offices = await assignRoleRulingOffices(tx, { ...t.profile, role_key: role.key });
    if (same && !offices.length) {
      markNoChange(req);
      return { profile: t.profile, person: t.person };
    }
    const profile = await writePerson(tx, t, next, expectedVersion);
    await appendAudit(tx, req, {
      action: 'staff_user.role.apply',
      entity: 'staff_user',
      entity_id: t.profile.person_id,
      before: t.person,
      after: offices.length ? { ...next, office_access: offices } : next,
    });
    await handBackWork(tx, req, t.user.id, next);
    await noticeAccessChanged(tx, {
      user_id: t.user.id,
      by: changedBy(ctx),
      // Somebody whose account was just made had nothing before.
      what: [
        t.person.roleKey || Object.keys(t.person.tabs).length
          ? `Your role is now ${role.title}. It replaces what you could do before.`
          : `Your role is ${role.title}.`,
        ...(barangays ? [`Barangays: ${scopeWords(next.scope)}.`] : []),
      ].join(' '),
      key: `role:${profile.id}:${profile.version}`,
    });
    return { profile, person: next };
  });
}

export async function createStaffUser(
  req: FastifyRequest,
  body: { name: string; email: string; role_title?: string; scope?: Scope; password?: string },
) {
  const ctx = await requireStaff(req);
  if (ctx.viewingAs) throw new AppError(403, 'VIEW_AS_FORBIDDEN', 'Use your actual staff identity to create a staff account');
  // Inviting creates an account, so it needs Grant (portal admin-users.ts).
  needGrant(ctx);
  const { store, auth, ids } = req.server.deps;
  return store.run(async (tx) => {
    const name = tidyName(body.name);
    await assertNameFree(tx, name);
    // Made by somebody limited to some barangays, the account is for these unless it says fewer.
    const scope = await normaliseScope(tx, body.scope, ctx.actor.scope);
    assertOwnStaff(ctx, scope);
    let identity;
    try {
      identity = await auth.createIdentity({ email: body.email, phone: null, password: body.password ?? DEMO_PASSWORD, displayName: name });
    } catch (err) {
      // Only somebody who may make accounts gets here (needGrant above), so they may hear whose email it is.
      if (err instanceof AuthError && err.code === 'IDENTITY_EXISTS')
        throw new AppError(409, 'DUPLICATE', 'An account with this email already exists', {
          field: 'email',
          account: await whoseEmail(tx, body.email),
        });
      if (err instanceof AuthError && err.code === 'NOT_SUPPORTED')
        throw new AppError(501, 'NOT_SUPPORTED', 'This auth provider cannot create identities');
      throw err;
    }
    const personId = `invited-${ids.uuid().slice(0, 8)}`;
    const user = await tx.repo(C.users).insert({
      auth_uid: identity.uid,
      kind: 'staff',
      email: identity.email,
      mobile: null,
      display_name: name,
      person_id: personId,
      disabled_at: null,
      token_version: 0,
      demo: false,
    });
    const profile = await tx.repo(C.staffProfiles).insert({
      user_id: user.id,
      person_id: personId,
      display_name: name,
      role_title: body.role_title?.trim() || 'Custom',
      role_key: null,
      super_admin: false,
      scope,
    });
    const person = await loadPerson(tx, profile);
    await appendAudit(tx, req, {
      action: 'staff_user.create',
      entity: 'staff_user',
      entity_id: personId,
      before: null,
      after: { ...person, email: user.email },
    });
    return { profile, user, person };
  });
}

/** Whose a used email is (staff and residents share one list of emails): never a name, only what kind of account has it. */
async function whoseEmail(tx: RepositoryFactory, email: string): Promise<'staff' | 'deleted' | 'resident'> {
  const user = await tx.repo(C.users).findOne({ email: normalizeEmail(email) });
  if (user?.kind !== 'staff') return 'resident';
  // Deleting a staff account removes its profile and keeps the user (removeStaffUser).
  return (await tx.repo(C.staffProfiles).findOne({ user_id: user.id })) ? 'staff' : 'deleted';
}

/** A person's name as it is kept: one space between the words, or "MSWDO  Staff 2" would look the same as "MSWDO Staff 2". */
const tidyName = (name: string) => name.trim().replace(/\s+/g, ' ');

async function assertNameFree(tx: RepositoryFactory, name: string, exceptId?: string) {
  const clash = (await tx.repo(C.staffProfiles).all()).find(
    (p) => p.id !== exceptId && tidyName(p.display_name).toLowerCase() === name.toLowerCase(),
  );
  // Names must differ so the audit log is clear (portal access-editor.ts).
  if (clash) throw new AppError(409, 'NAME_TAKEN', `Someone is already called ${name}`);
}

export async function patchStaffUser(
  req: FastifyRequest,
  id: string,
  body: { name?: string; role_title?: string; disabled?: boolean; expected_version?: number },
) {
  const ctx = await requireStaff(req);
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const t = await findTarget(tx, id);
    // Decided 26 Dec 2026: a Super Admin turns the account of another one off and on, and changes nothing else of it. Never
    // their own, so there is always one left who can sign in.
    const onlyOffOrOn = t.profile.super_admin && ctx.profile.super_admin && body.disabled !== undefined;
    if (!onlyOffOrOn || body.name !== undefined || body.role_title !== undefined || t.profile.person_id === ctx.actor.id)
      assertEditable(ctx, t);
    // Two of them who turn each other off at the same moment: the second one is off already.
    else if ((await tx.repo(C.users).require(ctx.user.id)).disabled_at)
      throw new AppError(401, 'ACCOUNT_DISABLED', 'This account was turned off');
    if (body.name !== undefined || body.role_title !== undefined) needGrant(ctx);
    if (body.disabled === true && !t.user.disabled_at) needRevoke(ctx);
    if (body.disabled === false && t.user.disabled_at) needGrant(ctx);
    const before = { name: t.profile.display_name, role: t.profile.role_title, disabled_at: t.user.disabled_at };
    // v1.1.2: nothing differs from what is stored → no-op (no version bump, no audit row).
    const renames = body.name !== undefined && tidyName(body.name) !== t.profile.display_name;
    const retitles = body.role_title !== undefined && (body.role_title.trim() || t.profile.role_title) !== t.profile.role_title;
    const toggles = body.disabled !== undefined && body.disabled !== !!t.user.disabled_at;
    if (!renames && !retitles && !toggles) {
      assertVersion(C.staffProfiles.name, t.profile, body.expected_version);
      markNoChange(req);
      return { profile: t.profile, user: t.user, person: await loadPerson(tx, t.profile) };
    }
    let profile = t.profile;
    let user = t.user;
    if (body.name !== undefined || body.role_title !== undefined) {
      const name = body.name === undefined ? t.profile.display_name : tidyName(body.name);
      if (body.name !== undefined) await assertNameFree(tx, name, t.profile.id);
      const title = body.role_title?.trim() || t.profile.role_title;
      // Owner, 19 Dec 2026: a title that isn't the title of the role they hold means they no longer hold that role (Put
      // back to a role that isn't in the list sets its title), so they stop counting as one of its people.
      const held = retitles && t.profile.role_key ? await tx.repo(C.roles).findOne({ key: t.profile.role_key }) : null;
      const dropsRole = retitles && !!t.profile.role_key && (!held || held.deleted_at || held.title !== title);
      profile = await tx
        .repo(C.staffProfiles)
        .update(t.profile.id, { display_name: name, role_title: title, ...(dropsRole ? { role_key: null } : {}) }, body.expected_version);
      user = await tx.repo(C.users).update(t.user.id, { display_name: name });
    } else if (body.expected_version !== undefined && body.expected_version !== t.profile.version) {
      profile = await tx.repo(C.staffProfiles).update(t.profile.id, {}, body.expected_version);
    }
    if (body.disabled === true && !user.disabled_at) {
      // Disabling revokes every token and session issued so far, and drops their devices.
      user = await revokeAllSessions(tx, user, { disabled_at: clock.now().toISOString() });
    } else if (body.disabled === false && user.disabled_at) {
      user = await tx.repo(C.users).update(user.id, { disabled_at: null });
    }
    const after = { name: profile.display_name, role: profile.role_title, disabled_at: user.disabled_at };
    await appendAudit(tx, req, { action: 'staff_user.update', entity: 'staff_user', entity_id: t.profile.person_id, before, after });
    if (after.disabled_at && !before.disabled_at) await handBackWork(tx, req, user.id, null);
    // A new role title is a role change; a new name or turning the account off or on is not an access notice.
    if (retitles)
      await noticeAccessChanged(tx, {
        user_id: t.user.id,
        by: changedBy(ctx),
        what: `Your role is now called ${profile.role_title}.`,
        key: `title:${profile.id}:${profile.version}`,
      });
    return { profile, user, person: await loadPerson(tx, profile) };
  });
}

/** A removed person is signed out: their profile and grants go, the user row stays (disabled, tokens revoked) for the audit trail. */
export async function removeStaffUser(req: FastifyRequest, id: string, expectedVersion?: number) {
  const ctx = await requireStaff(req);
  needRevoke(ctx);
  const { store, clock } = req.server.deps;
  await store.run(async (tx) => {
    const t = await findTarget(tx, id);
    assertEditable(ctx, t);
    if (expectedVersion !== undefined && expectedVersion !== t.profile.version)
      throw new VersionConflictError(C.staffProfiles.name, t.profile.id, expectedVersion, t.profile.version);
    for (const g of await tx.repo(C.staffGrants).all({ staff_id: t.profile.id })) await tx.repo(C.staffGrants).delete(g.id);
    await tx.repo(C.staffProfiles).delete(t.profile.id);
    await revokeAllSessions(tx, t.user, { disabled_at: t.user.disabled_at ?? clock.now().toISOString() });
    await appendAudit(tx, req, {
      action: 'staff_user.remove',
      entity: 'staff_user',
      entity_id: t.profile.person_id,
      before: t.person,
      after: null,
    });
    await handBackWork(tx, req, t.user.id, null);
  });
}

/** Only the Super Admin can put the sample people back to their starting access. Invited admins are left alone. */
export async function resetSampleAccess(req: FastifyRequest) {
  const ctx = await requireStaff(req);
  if (!ctx.profile.super_admin) throw new AppError(403, 'SUPER_ADMIN_ONLY', 'Only the Super Admin can reset the sample access');
  return req.server.deps.store.run(async (tx) => {
    const reset: string[] = [];
    for (const p of DEMO_STAFF) {
      const profile = await tx.repo(C.staffProfiles).findOne({ person_id: p.id });
      if (!profile || p.superAdmin) continue;
      const t: Target = { profile, user: await tx.repo(C.users).require(profile.user_id), person: await loadPerson(tx, profile) };
      if (isDeepStrictEqual(t.person, p)) continue;
      const saved = await writePerson(tx, t, structuredClone(p));
      reset.push(p.id);
      await handBackWork(tx, req, t.user.id, p);
      await noticeAccessChanged(tx, {
        user_id: t.user.id,
        by: changedBy(ctx),
        what: `Access reset to the starting access of ${p.role}.`,
        key: `reset:${saved.id}:${saved.version}`,
      });
    }
    await appendAudit(tx, req, { action: 'access.reset', entity: 'staff_user', entity_id: null, before: null, after: { reset } });
    return { reset };
  });
}

// ---------------------------------------------------------------- roles (v1.1, portal A5)
interface RoleInput {
  key?: string | undefined;
  title?: string | undefined;
  office?: string | undefined;
  group?: string | undefined;
  level?: RoleRow['level'] | undefined;
  basis?: string | undefined;
  listed?: boolean | undefined;
  scope?: RoleRow['scope'] | undefined;
  note?: string | null | undefined;
  grant?: Record<string, TabGrant> | undefined;
  contacts?: RoleContacts | null | undefined;
  offices?: RoleOffices | null | undefined;
}

/** A role's offices: each listed office exists and is listed once (a choice other than "list" keeps none). */
async function roleOffices(tx: RepositoryFactory, o: RoleOffices | null): Promise<RoleOffices | null> {
  if (!o) return null;
  const out: RoleOffices = {};
  for (const [k, v] of Object.entries(o) as [keyof RoleOffices, NonNullable<RoleOffices[keyof RoleOffices]>][]) {
    const ids = v.mode === 'list' ? [...new Set(v.office_ids)].sort() : [];
    for (const id of ids)
      if (!(await tx.repo(C.offices).get(id))) throw new AppError(400, 'VALIDATION_FAILED', `No office "${id}"`, { field: 'offices' });
    if (v.mode === 'list' && !ids.length)
      throw new AppError(400, 'VALIDATION_FAILED', 'Choose at least one office, or another choice', { field: 'offices' });
    out[k] = { mode: v.mode, office_ids: ids };
  }
  return out;
}

/** A role's contacts: offices and barangays that exist, each once, in a stable order (null stays null). */
async function roleContacts(tx: RepositoryFactory, c: RoleContacts | null): Promise<RoleContacts | null> {
  if (!c) return null;
  const out = { lgu: c.lgu, office_ids: [...new Set(c.office_ids)].sort(), barangay_ids: [...new Set(c.barangay_ids)].sort() };
  for (const id of out.office_ids)
    if (!(await tx.repo(C.offices).get(id))) throw new AppError(400, 'VALIDATION_FAILED', `No office "${id}"`, { field: 'contacts' });
  for (const id of out.barangay_ids)
    if (!(await tx.repo(C.barangays).get(id))) throw new AppError(400, 'VALIDATION_FAILED', `No barangay "${id}"`, { field: 'contacts' });
  if (!out.lgu && !out.office_ids.length)
    throw new AppError(400, 'VALIDATION_FAILED', 'Choose all contacts or at least one office', { field: 'contacts' });
  return out;
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);

async function roleByKey(tx: RepositoryFactory, key: string): Promise<RoleRow> {
  const role = await tx.repo(C.roles).findOne({ key });
  if (!role || role.deleted_at) throw new AppError(404, 'NOT_FOUND', `No role "${key}"`);
  return role;
}

const roleNamed = (r: RoleRow) => ({ key: r.key, title: r.title, deleted: !!r.deleted_at });

/**
 * A role is chosen by its title everywhere, so no two show the same one (capitals, accents and double spaces don't make
 * another title). A deleted role doesn't count.
 */
async function assertTitleFree(tx: RepositoryFactory, title: string, exceptKey?: string) {
  const want = foldText(title);
  const clash = (await tx.repo(C.roles).all()).find((r) => r.key !== exceptKey && !r.deleted_at && foldText(r.title) === want);
  if (clash) throw new AppError(409, 'DUPLICATE', `The role "${clash.title}" already exists`, { field: 'title', role: roleNamed(clash) });
}

/** A new role's key: the one sent, or the first letters of its title, numbered when another role has them already. */
async function newRoleKey(tx: RepositoryFactory, title: string, sent: string | undefined): Promise<string> {
  const wanted = slug(sent ?? title);
  if (!wanted) throw new AppError(400, 'VALIDATION_FAILED', 'The role needs a key or a title with letters or digits', { field: 'key' });
  const roles = await tx.repo(C.roles).all(),
    same = roles.find((r) => r.key === wanted);
  if (!same) return wanted;
  const again = !!same.deleted_at && foldText(same.title) === foldText(title);
  if (sent !== undefined || again)
    throw new AppError(
      409,
      'DUPLICATE',
      same.deleted_at
        ? `A removed built-in role uses "${wanted}"; restore it, or choose another name`
        : `A role with key "${wanted}" already exists`,
      { field: sent === undefined ? 'title' : 'key', role: roleNamed(same) },
    );
  const taken = new Set(roles.map((r) => r.key));
  let n = 2;
  while (taken.has(`${wanted.slice(0, 56)}-${n}`)) n++;
  return `${wanted.slice(0, 56)}-${n}`;
}

/** What a role is and was called: the audit log keeps each change of it, with its title before and after. */
async function titlesOf(tx: RepositoryFactory, role: RoleRow): Promise<Set<string | undefined>> {
  const lines = await tx.repo(C.auditLog).all({ entity: 'role', entity_id: role.key, action: 'role.update' });
  return new Set([role.title, ...lines.flatMap((l) => [l.before, l.after]).map((r) => (r as { title?: string } | null)?.title)]);
}

/**
 * What a role is called is not access: its new name shows at once for the people who are called by a name of it, who keep
 * everything else. A title the role never had was typed for one person (until 19 Dec 2026 that kept the role), and stays.
 */
async function retitleHolders(tx: RepositoryFactory, role: RoleRow, title: string) {
  if (role.title === title) return;
  const had = await titlesOf(tx, role);
  for (const p of await tx.repo(C.staffProfiles).all({ role_key: role.key }))
    if (p.role_title !== title && had.has(p.role_title)) await tx.repo(C.staffProfiles).update(p.id, { role_title: title });
}

/**
 * At start: people who are still called by an earlier name of their role (renamed before 26 Dec 2026, or a built-in title
 * that an update of the server changed: seed/reference.ts). A title typed for one person stays, and the sample people keep
 * the titles they came with. Idempotent. Returns who it changed.
 */
export async function followRoleTitles(store: DataStore): Promise<string[]> {
  return store.run(async (tx) => {
    const roles = new Map((await tx.repo(C.roles).all()).filter((r) => !r.deleted_at).map((r) => [r.key, r]));
    const had = new Map<string, Set<string | undefined>>();
    const changed: string[] = [];
    for (const p of await tx.repo(C.staffProfiles).all()) {
      const role = roles.get(p.role_key ?? '');
      if (!role || role.title === p.role_title) continue;
      if (!had.has(role.key)) had.set(role.key, await titlesOf(tx, role));
      if (!had.get(role.key)!.has(p.role_title) || (await tx.repo(C.users).get(p.user_id))?.demo) continue;
      await tx.repo(C.staffProfiles).update(p.id, { role_title: role.title });
      await systemAudit(tx, 'staff_user.update', 'staff_user', p.person_id, { role: p.role_title }, { role: role.title });
      changed.push(p.person_id);
    }
    return changed;
  });
}

/** A new role (a reusable access preset). Needs Grant. Applying it to people is a separate step (apply-role). */
export async function createRole(
  req: FastifyRequest,
  body: RoleInput & { title: string; scope: RoleRow['scope']; grant: Record<string, TabGrant> },
) {
  const ctx = await requireStaff(req);
  needGrant(ctx);
  assertOwnRoles(ctx);
  return req.server.deps.store.run(async (tx) => {
    await assertTitleFree(tx, body.title);
    const grant = normaliseGrantTree(body.grant, await madeItems(tx));
    assertPassesNoAdmin(ctx, {}, grant);
    const key = await newRoleKey(tx, body.title, body.key);
    const row = await tx.repo(C.roles).insert({
      key,
      title: body.title.trim(),
      office: body.office ?? '',
      group: body.group ?? 'Custom',
      level: body.level ?? 'Staff',
      basis: body.basis ?? 'Created in the Admin Portal',
      listed: body.listed ?? true,
      scope: body.scope,
      note: body.note ?? null,
      grant,
      contacts: await roleContacts(tx, body.contacts ?? null),
      offices: await roleOffices(tx, body.offices ?? null),
      built_in: false,
      customized_at: req.server.deps.clock.now().toISOString(),
    });
    await appendAudit(tx, req, { action: 'role.create', entity: 'role', entity_id: key, before: null, after: row });
    return row;
  });
}

/**
 * Edits a role. Adding access to its grant needs Grant, removing needs Revoke. People who hold the role keep their
 * current access (a role is a preset); re-apply it to push the change. Edited built-in roles survive restarts.
 */
export async function updateRole(req: FastifyRequest, key: string, body: RoleInput & { expected_version?: number | undefined }) {
  const ctx = await requireStaff(req);
  assertOwnRoles(ctx);
  return req.server.deps.store.run(async (tx) => {
    const role = await roleByKey(tx, key);
    // A retired sub function still stored on the role reads as the page it merged into (retired-subs.ts), here too.
    const current = withCurrentSubs(role.grant);
    const more = body.grant ? await madeItems(tx) : {};
    const grant = body.grant ? normaliseGrantTree(withoutGone(body.grant, more, current), more) : current;
    // What the role still names of something that no longer exists comes off with the save; it isn't counted as taken away.
    if (body.grant) assertMayChange(ctx, { scope: 'lgu', tabs: withoutGone(current, more) }, { scope: 'lgu', tabs: grant });
    const metaChanged = (['title', 'office', 'group', 'level', 'basis', 'listed', 'scope', 'note'] as const).some(
      (k) => body[k] !== undefined && body[k] !== role[k],
    );
    const contacts = body.contacts === undefined ? undefined : await roleContacts(tx, body.contacts);
    const offices = body.offices === undefined ? undefined : await roleOffices(tx, body.offices);
    if (
      metaChanged ||
      (contacts !== undefined && !isDeepStrictEqual(contacts, role.contacts ?? null)) ||
      (offices !== undefined && !isDeepStrictEqual(offices, role.offices ?? null))
    )
      needGrant(ctx);
    const patch: Partial<RoleRow> = { grant };
    if (contacts !== undefined) patch.contacts = contacts;
    if (offices !== undefined) patch.offices = offices;
    for (const k of ['office', 'group', 'level', 'basis', 'listed', 'scope', 'note'] as const)
      if (body[k] !== undefined) (patch as Record<string, unknown>)[k] = body[k];
    if (body.title !== undefined) patch.title = body.title.trim();
    // A double from before 26 Dec 2026 can still be changed, as long as its title stays.
    if (body.title !== undefined && foldText(body.title) !== foldText(role.title)) await assertTitleFree(tx, body.title, key);
    const { saved } = await saveChange(tx, req, tx.repo(C.roles), role, patch, {
      expectedVersion: body.expected_version,
      meta: { customized_at: req.server.deps.clock.now().toISOString() },
      audit: (saved) => ({ action: 'role.update', entity: 'role', entity_id: key, before: role, after: saved }),
    });
    await retitleHolders(tx, role, saved.title);
    return saved;
  });
}

/**
 * Deletes a role. Needs Revoke. A role someone holds cannot be deleted until they have another role (ROLE_IN_USE).
 * Owner, 19 Dec 2026: built-in roles can be deleted too. A built-in role is kept as removed (deleted_at), so the next
 * start does not add it back from core/roles.ts, and it can be restored; a role added here is deleted outright.
 */
export async function deleteRole(req: FastifyRequest, key: string, expectedVersion?: number) {
  const ctx = await requireStaff(req);
  needRevoke(ctx);
  assertOwnRoles(ctx);
  await req.server.deps.store.run(async (tx) => {
    const role = await roleByKey(tx, key);
    const holders = await tx.repo(C.staffProfiles).all({ role_key: key });
    if (holders.length)
      throw new AppError(409, 'ROLE_IN_USE', 'Give these people another role first', { holders: holders.map((h) => h.person_id) });
    if (expectedVersion !== undefined && expectedVersion !== role.version)
      throw new VersionConflictError(C.roles.name, role.id, expectedVersion, role.version);
    if (role.built_in !== false) {
      const after = await tx.repo(C.roles).update(role.id, { deleted_at: req.server.deps.clock.now().toISOString() }, role.version);
      await appendAudit(tx, req, { action: 'role.delete', entity: 'role', entity_id: key, before: role, after });
      return;
    }
    await tx.repo(C.roles).delete(role.id);
    await appendAudit(tx, req, { action: 'role.delete', entity: 'role', entity_id: key, before: role, after: null });
  });
}

/** Owner, 19 Dec 2026: a removed built-in role is put back as it was when removed. Needs Grant. */
export async function restoreRole(req: FastifyRequest, key: string) {
  const ctx = await requireStaff(req);
  needGrant(ctx);
  assertOwnRoles(ctx);
  return req.server.deps.store.run(async (tx) => {
    const role = await tx.repo(C.roles).findOne({ key });
    if (!role || !role.deleted_at) throw new AppError(404, 'NOT_FOUND', `No removed role "${key}"`);
    await assertTitleFree(tx, role.title, key);
    // Until 26 Dec 2026 deleting a role marked it as changed, though nobody had changed it: that mark comes off again.
    const unchanged = role.customized_at === role.deleted_at;
    const after = await tx.repo(C.roles).update(role.id, { deleted_at: null, ...(unchanged ? { customized_at: null } : {}) }, role.version);
    await appendAudit(tx, req, { action: 'role.restore', entity: 'role', entity_id: key, before: role, after });
    return after;
  });
}

/**
 * A built-in role that was changed here goes back to how it came, and later updates of the server reach it again. The people
 * who hold it keep the access they have, as with every change of a role. Needs Grant, and Revoke when it takes something off.
 */
export async function resetRole(req: FastifyRequest, key: string, expectedVersion?: number) {
  const ctx = await requireStaff(req);
  needGrant(ctx);
  assertOwnRoles(ctx);
  return req.server.deps.store.run(async (tx) => {
    const role = await roleByKey(tx, key);
    const came = role.built_in === false ? null : shippedRole(key);
    if (!came) throw new AppError(404, 'NOT_FOUND', `"${key}" is no built-in role`);
    // A role that has every program keeps the ones the LGU made since, as at the start of the server (reference.ts).
    const shipped = { ...came, grant: withEveryProgram(came.grant, (await madeItems(tx))['tulong']) };
    assertVersion('record', role, expectedVersion);
    assertMayChange(ctx, { scope: 'lgu', tabs: withoutGone(role.grant, await madeItems(tx)) }, { scope: 'lgu', tabs: shipped.grant });
    if (!role.customized_at) {
      markNoChange(req);
      return role;
    }
    if (foldText(shipped.title) !== foldText(role.title)) await assertTitleFree(tx, shipped.title, key);
    const after = await tx.repo(C.roles).update(role.id, { ...shipped, contacts: null, offices: null, customized_at: null }, role.version);
    await retitleHolders(tx, role, after.title);
    await appendAudit(tx, req, { action: 'role.reset', entity: 'role', entity_id: key, before: role, after });
    return after;
  });
}
