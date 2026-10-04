import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import { C, type StaffProfileRow, type UserRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { AuthError } from '../../ports/auth.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { DEMO_PASSWORD } from '../../adapters/auth/mock/mock-auth.ts';
import { PEOPLE } from './portal/people.ts';
import { appendAudit } from '../audit/audit.ts';
import { resolveBarangayRef } from '../reference/barangay-ref.ts';
import { can, TABS, type Person, type TabGrant } from './engine.ts';
import { accessDiff, applyRoleTo, normaliseGrantTree } from './grants.ts';
import { denyMissingAction, loadPerson, requireStaff, type StaffContext } from './service.ts';
import type { Scope } from './portal/types.ts';

/** Access-control rules from the portal's docs/ACCESS_MODEL.md, enforced on the server. */

export const canGrant = (p: Person) => can(p, 'access', 'Permissions', 'Grant');
export const canRevoke = (p: Person) => can(p, 'access', 'Permissions', 'Revoke');

export function needGrant(ctx: StaffContext) {
  if (!canGrant(ctx.person)) throw denyMissingAction('access', 'Permissions', 'Grant');
}
export function needRevoke(ctx: StaffContext) {
  if (!canRevoke(ctx.person)) throw denyMissingAction('access', 'Permissions', 'Revoke');
}

export interface Target {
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
}

export async function normaliseScope(tx: RepositoryFactory, scope: Scope | undefined, fallback: Scope = 'lgu'): Promise<Scope> {
  if (scope === undefined) return fallback;
  if (scope === 'lgu') return 'lgu';
  const names: string[] = [];
  for (const ref of scope) {
    // Barangay names or barangay ids (the stable alias) are both accepted; stored as names, like the portal.
    const isId = /^[0-9a-f]{8}-[0-9a-f]{4}-/.test(ref);
    const b = await resolveBarangayRef(tx, isId ? { barangay_id: ref } : { barangay: ref }, 'scope');
    if (!names.includes(b.name)) names.push(b.name);
  }
  return names;
}

export async function writePerson(tx: RepositoryFactory, t: Target, next: Person, expectedVersion?: number): Promise<StaffProfileRow> {
  const profile = await tx.repo(C.staffProfiles).update(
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
export function assertMayChange(ctx: StaffContext, before: { scope: Scope; tabs: Record<string, TabGrant> }, after: { scope: Scope; tabs: Record<string, TabGrant> }) {
  const diff = accessDiff(before, after);
  if (diff.added.length) needGrant(ctx);
  if (diff.removed.length) needRevoke(ctx);
  return diff;
}

export async function setGrants(req: FastifyRequest, id: string, body: { scope?: Scope; tabs: Record<string, TabGrant>; expected_version?: number }) {
  const ctx = await requireStaff(req);
  return req.server.deps.store.run(async (tx) => {
    const t = await findTarget(tx, id);
    assertEditable(ctx, t);
    const next: Person = { ...t.person, scope: await normaliseScope(tx, body.scope, t.person.scope), tabs: normaliseGrantTree(body.tabs) };
    const diff = assertMayChange(ctx, t.person, next);
    const profile = await writePerson(tx, t, next, body.expected_version);
    await appendAudit(tx, req, { action: 'staff_user.grants.update', entity: 'staff_user', entity_id: t.profile.person_id, before: t.person, after: { ...next, diff } });
    return { profile, person: next };
  });
}

export async function applyRole(req: FastifyRequest, id: string, roleKey: string) {
  const ctx = await requireStaff(req);
  // Giving a role replaces a person's access, so it needs both Grant and Revoke (portal role-page.ts).
  needGrant(ctx);
  needRevoke(ctx);
  return req.server.deps.store.run(async (tx) => {
    const t = await findTarget(tx, id);
    assertEditable(ctx, t);
    const role = await tx.repo(C.roles).findOne({ key: roleKey });
    if (!role) throw new AppError(404, 'NOT_FOUND', `No role "${roleKey}"`);
    const next = applyRoleTo(t.person, role);
    next.tabs = normaliseGrantTree(next.tabs);
    const profile = await writePerson(tx, t, next);
    await appendAudit(tx, req, { action: 'staff_user.role.apply', entity: 'staff_user', entity_id: t.profile.person_id, before: t.person, after: next });
    return { profile, person: next };
  });
}

export async function createStaffUser(req: FastifyRequest, body: { name: string; email: string; role_title?: string; scope?: Scope; password?: string }) {
  const ctx = await requireStaff(req);
  // Inviting creates an account, so it needs Grant (portal admin-users.ts).
  needGrant(ctx);
  const { store, auth, ids } = req.server.deps;
  return store.run(async (tx) => {
    const name = body.name.trim();
    await assertNameFree(tx, name);
    const scope = await normaliseScope(tx, body.scope);
    let identity;
    try {
      identity = await auth.createIdentity({ email: body.email, phone: null, password: body.password ?? DEMO_PASSWORD, displayName: name });
    } catch (err) {
      if (err instanceof AuthError && err.code === 'IDENTITY_EXISTS') throw new AppError(409, 'DUPLICATE', 'An account with this email already exists');
      if (err instanceof AuthError && err.code === 'NOT_SUPPORTED') throw new AppError(501, 'NOT_SUPPORTED', 'This auth provider cannot create identities');
      throw err;
    }
    const personId = `invited-${ids.uuid().slice(0, 8)}`;
    const user = await tx.repo(C.users).insert({
      auth_uid: identity.uid, kind: 'staff', email: identity.email, mobile: null, display_name: name,
      person_id: personId, disabled_at: null, token_version: 0, demo: false,
    });
    const profile = await tx.repo(C.staffProfiles).insert({
      user_id: user.id, person_id: personId, display_name: name, role_title: body.role_title?.trim() || 'Custom', role_key: null, super_admin: false, scope,
    });
    const person = await loadPerson(tx, profile);
    await appendAudit(tx, req, { action: 'staff_user.create', entity: 'staff_user', entity_id: personId, before: null, after: { ...person, email: user.email } });
    return { profile, user, person };
  });
}

async function assertNameFree(tx: RepositoryFactory, name: string, exceptId?: string) {
  const clash = (await tx.repo(C.staffProfiles).all()).find((p) => p.id !== exceptId && p.display_name.toLowerCase() === name.toLowerCase());
  // Names must differ so the audit log is clear (portal access-editor.ts).
  if (clash) throw new AppError(409, 'NAME_TAKEN', `Someone is already called ${name}`);
}

export async function patchStaffUser(req: FastifyRequest, id: string, body: { name?: string; role_title?: string; disabled?: boolean; expected_version?: number }) {
  const ctx = await requireStaff(req);
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const t = await findTarget(tx, id);
    assertEditable(ctx, t);
    if (body.name !== undefined || body.role_title !== undefined) needGrant(ctx);
    if (body.disabled === true && !t.user.disabled_at) needRevoke(ctx);
    if (body.disabled === false && t.user.disabled_at) needGrant(ctx);
    const before = { name: t.profile.display_name, role: t.profile.role_title, disabled_at: t.user.disabled_at };
    let profile = t.profile;
    let user = t.user;
    if (body.name !== undefined || body.role_title !== undefined) {
      const name = body.name?.trim() ?? t.profile.display_name;
      if (body.name !== undefined) await assertNameFree(tx, name, t.profile.id);
      profile = await tx.repo(C.staffProfiles).update(t.profile.id, { display_name: name, role_title: body.role_title?.trim() || t.profile.role_title }, body.expected_version);
      user = await tx.repo(C.users).update(t.user.id, { display_name: name });
    } else if (body.expected_version !== undefined && body.expected_version !== t.profile.version) {
      profile = await tx.repo(C.staffProfiles).update(t.profile.id, {}, body.expected_version);
    }
    if (body.disabled === true && !user.disabled_at) {
      // Disabling revokes every token issued so far.
      user = await tx.repo(C.users).update(user.id, { disabled_at: clock.now().toISOString(), token_version: user.token_version + 1 });
    } else if (body.disabled === false && user.disabled_at) {
      user = await tx.repo(C.users).update(user.id, { disabled_at: null });
    }
    const after = { name: profile.display_name, role: profile.role_title, disabled_at: user.disabled_at };
    await appendAudit(tx, req, { action: 'staff_user.update', entity: 'staff_user', entity_id: t.profile.person_id, before, after });
    return { profile, user, person: await loadPerson(tx, profile) };
  });
}

/** A removed person is signed out: their profile and grants go, the user row stays (disabled, tokens revoked) for the audit trail. */
export async function removeStaffUser(req: FastifyRequest, id: string) {
  const ctx = await requireStaff(req);
  needRevoke(ctx);
  const { store, clock } = req.server.deps;
  await store.run(async (tx) => {
    const t = await findTarget(tx, id);
    assertEditable(ctx, t);
    for (const g of await tx.repo(C.staffGrants).all({ staff_id: t.profile.id })) await tx.repo(C.staffGrants).delete(g.id);
    await tx.repo(C.staffProfiles).delete(t.profile.id);
    await tx.repo(C.users).update(t.user.id, { disabled_at: t.user.disabled_at ?? clock.now().toISOString(), token_version: t.user.token_version + 1 });
    await appendAudit(tx, req, { action: 'staff_user.remove', entity: 'staff_user', entity_id: t.profile.person_id, before: t.person, after: null });
  });
}

/** Only the Super Admin can put the sample people back to their starting access. Invited admins are left alone. */
export async function resetSampleAccess(req: FastifyRequest) {
  const ctx = await requireStaff(req);
  if (!ctx.profile.super_admin) throw new AppError(403, 'SUPER_ADMIN_ONLY', 'Only the Super Admin can reset the sample access');
  return req.server.deps.store.run(async (tx) => {
    const reset: string[] = [];
    for (const p of PEOPLE) {
      const profile = await tx.repo(C.staffProfiles).findOne({ person_id: p.id });
      if (!profile || p.superAdmin) continue;
      const t: Target = { profile, user: await tx.repo(C.users).require(profile.user_id), person: await loadPerson(tx, profile) };
      if (isDeepStrictEqual(t.person, p)) continue;
      await writePerson(tx, t, structuredClone(p));
      reset.push(p.id);
    }
    await appendAudit(tx, req, { action: 'access.reset', entity: 'staff_user', entity_id: null, before: null, after: { reset } });
    return { reset };
  });
}

export const TAB_COUNT = TABS.length;
