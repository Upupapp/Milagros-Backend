import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C, type AuditLogRow, type StaffProfileRow, type UserRow } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { appendAudit } from '../audit/audit.ts';
import { TABS, type Person } from './engine.ts';
import { applyRole, createStaffUser, findTarget, patchStaffUser, removeStaffUser, resetSampleAccess, setGrants } from './admin.ts';
import { PersonSchema, ScopeSchema, StaffMe, TabGrantSchema, staffMeDto } from './routes.ts';
import { loadPerson, requireStaff, staffGuard } from './service.ts';

const bearer = [{ bearerAuth: [] }];
const tags = ['access'];
const IdParams = z.object({ id: z.string().min(1).meta({ description: "Portal person id (e.g. 'mswdo2') or user id" }) });

const AdminUser = z
  .object({
    id: z.string().meta({ description: 'User id' }),
    person_id: z.string(),
    name: z.string(),
    email: z.string().nullable(),
    role: z.string(),
    role_key: z.string().nullable(),
    super_admin: z.boolean(),
    scope: ScopeSchema,
    tab_count: z.number().int(),
    disabled_at: z.string().nullable(),
    demo: z.boolean(),
    version: z.number().int().meta({ description: 'Profile version; send as expected_version to avoid overwriting a concurrent edit' }),
  })
  .meta({ id: 'AdminUser' });
const AdminUserDetail = AdminUser.extend({ person: PersonSchema }).meta({ id: 'AdminUserDetail' });

function adminUserDto(profile: StaffProfileRow, user: UserRow, person: Person) {
  return {
    id: user.id, person_id: profile.person_id, name: profile.display_name, email: user.email, role: profile.role_title,
    role_key: profile.role_key, super_admin: profile.super_admin, scope: profile.scope,
    tab_count: profile.super_admin ? TABS.length : Object.keys(person.tabs).length,
    disabled_at: user.disabled_at, demo: user.demo, version: profile.version,
  };
}

const RoleDto = z
  .object({
    key: z.string(), title: z.string(), office: z.string(), group: z.string(), level: z.enum(['Head', 'Staff', 'Elected']),
    basis: z.string(), listed: z.boolean(), scope: z.enum(['lgu', 'barangay']), note: z.string().nullable(),
    grant: z.record(z.string(), TabGrantSchema), holders: z.array(z.string()).meta({ description: 'Person ids holding this role' }),
  })
  .meta({ id: 'Role' });

const AuditEntry = z
  .object({
    id: z.string(), at: z.string(), actor_user_id: z.string().nullable(), actor_person_id: z.string().nullable(), actor_name: z.string(),
    viewing_as_person_id: z.string().nullable(), viewing_as_name: z.string().nullable(),
    actor_label: z.string().meta({ description: "Portal style: 'Super Admin (viewing as MSWDO Staff 2)'" }),
    action: z.string(), entity: z.string(), entity_id: z.string().nullable(), before: z.unknown(), after: z.unknown(),
    request_id: z.string().nullable(), ip: z.string().nullable(),
  })
  .meta({ id: 'AuditEntry' });

function auditDto(r: AuditLogRow) {
  return {
    id: r.id, at: r.created_at, actor_user_id: r.actor_user_id, actor_person_id: r.actor_person_id, actor_name: r.actor_name,
    viewing_as_person_id: r.viewing_as_person_id, viewing_as_name: r.viewing_as_name,
    actor_label: r.viewing_as_name ? `${r.actor_name} (viewing as ${r.viewing_as_name})` : r.actor_name,
    action: r.action, entity: r.entity, entity_id: r.entity_id, before: r.before, after: r.after, request_id: r.request_id, ip: r.ip,
  };
}

const Page = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item), next_cursor: z.string().nullable() });
const ListQuery = z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).optional() });
const ExpectedVersion = z.number().int().min(1).optional().meta({ description: 'Optimistic concurrency: 409 VERSION_CONFLICT if the profile moved on' });

export const accessAdminRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;

  app.get('/staff/users', {
    preHandler: staffGuard({ tab: 'access', sub: 'Admin users' }),
    schema: { tags, operationId: 'listStaffUsers', summary: 'Admin users (staff accounts and their access summary)', security: bearer, querystring: ListQuery, response: { 200: Page(AdminUser), ...errorResponses(401, 403) } },
  }, async (req) => {
    const page = await store.repo(C.staffProfiles).list({ limit: req.query.limit ?? 100, cursor: req.query.cursor ?? null });
    const items = [];
    for (const p of page.items) items.push(adminUserDto(p, await store.repo(C.users).require(p.user_id), await loadPerson(store, p)));
    return { items, next_cursor: page.next_cursor };
  });

  app.get('/staff/users/:id', {
    preHandler: staffGuard({ tab: 'access', sub: 'Admin users' }),
    schema: { tags, operationId: 'getStaffUser', summary: 'One admin user with their full access (Person shape)', security: bearer, params: IdParams, response: { 200: AdminUserDetail, ...errorResponses(401, 403, 404) } },
  }, async (req) => {
    const t = await findTarget(store, req.params.id);
    return { ...adminUserDto(t.profile, t.user, t.person), person: t.person };
  });

  app.post('/staff/users', {
    preHandler: staffGuard({ tab: 'access', sub: 'Admin users' }),
    schema: {
      tags, operationId: 'createStaffUser', summary: 'Invite an admin user (needs Grant on Permissions)',
      description: 'Creates the user, a staff profile with no access yet, and a mock-auth identity (password `demo` unless given). Names must be unique so the audit log is clear.',
      security: bearer,
      body: z.object({
        name: z.string().trim().min(1).max(120).meta({ example: 'New admin 1' }),
        email: z.email().meta({ example: 'new.admin1@milagros-admin.test' }),
        role_title: z.string().trim().max(120).optional(),
        scope: ScopeSchema.optional().meta({ description: "'lgu' (default) or barangay names / barangay ids" }),
        password: z.string().min(4).max(200).optional().meta({ description: 'Mock auth only; defaults to "demo"' }),
      }),
      response: { 201: AdminUserDetail, ...errorResponses(400, 401, 403, 409) },
    },
  }, async (req, reply) => {
    const r = await createStaffUser(req, req.body);
    return reply.code(201).send({ ...adminUserDto(r.profile, r.user, r.person), person: r.person });
  });

  app.patch('/staff/users/:id', {
    preHandler: staffGuard({ tab: 'access', sub: 'Admin users' }),
    schema: {
      tags, operationId: 'updateStaffUser', summary: 'Rename, retitle, disable or re-enable an admin user',
      description: 'Rename/retitle and re-enable need Grant; disable needs Revoke and revokes every token. Nobody edits themselves; the Super Admin cannot be edited.',
      security: bearer, params: IdParams,
      body: z.object({ name: z.string().trim().min(1).max(120).optional(), role_title: z.string().trim().min(1).max(120).optional(), disabled: z.boolean().optional(), expected_version: ExpectedVersion }),
      response: { 200: AdminUserDetail, ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req) => {
    const r = await patchStaffUser(req, req.params.id, req.body);
    return { ...adminUserDto(r.profile, r.user, r.person), person: r.person };
  });

  app.delete('/staff/users/:id', {
    preHandler: staffGuard({ tab: 'access', sub: 'Admin users' }),
    schema: { tags, operationId: 'removeStaffUser', summary: 'Remove an admin user (needs Revoke; they are signed out)', security: bearer, params: IdParams, response: { 204: z.null(), ...errorResponses(401, 403, 404) } },
  }, async (req, reply) => {
    await removeStaffUser(req, req.params.id);
    return reply.code(204).send(null);
  });

  app.get('/staff/roles', {
    preHandler: staffGuard({ tab: 'access', sub: 'Roles' }),
    schema: { tags, operationId: 'listRoles', summary: 'Roles from core/roles.ts with their default access', security: bearer, response: { 200: z.object({ items: z.array(RoleDto) }), ...errorResponses(401, 403) } },
  }, async () => {
    const profiles = await store.repo(C.staffProfiles).all();
    const roles = await store.repo(C.roles).all();
    return {
      items: roles.map((r) => ({
        key: r.key, title: r.title, office: r.office, group: r.group, level: r.level, basis: r.basis, listed: r.listed, scope: r.scope, note: r.note,
        grant: r.grant, holders: profiles.filter((p) => p.role_key === r.key).map((p) => p.person_id),
      })),
    };
  });

  app.post('/staff/users/:id/apply-role', {
    preHandler: staffGuard({ tab: 'access', sub: 'Roles' }),
    schema: {
      tags, operationId: 'applyRole', summary: "Give a person a role (replaces their access; needs Grant and Revoke)",
      description: 'A barangay role keeps the barangays the person already had, otherwise starts with none chosen.',
      security: bearer, params: IdParams, body: z.object({ role_key: z.string().min(1).meta({ example: 'mswdo-staff' }) }),
      response: { 200: AdminUserDetail, ...errorResponses(400, 401, 403, 404) },
    },
  }, async (req) => {
    const r = await applyRole(req, req.params.id, req.body.role_key);
    const t = await findTarget(store, req.params.id);
    return { ...adminUserDto(r.profile, t.user, r.person), person: r.person };
  });

  app.put('/staff/users/:id/grants', {
    preHandler: staffGuard({ tab: 'access', sub: 'Permissions' }),
    schema: {
      tags, operationId: 'setStaffGrants', summary: "Replace a person's scope and grants (giving needs Grant, taking needs Revoke)",
      description: 'Validated and normalised: any action implies View; per-sub-function tabs tie the sub to View; a tab with no sub function is dropped. Nobody edits their own access; the Super Admin cannot be edited.',
      security: bearer, params: IdParams,
      body: z.object({ scope: ScopeSchema.optional(), tabs: z.record(z.string(), TabGrantSchema), expected_version: ExpectedVersion }),
      response: { 200: AdminUserDetail, ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req) => {
    const r = await setGrants(req, req.params.id, req.body);
    const t = await findTarget(store, req.params.id);
    return { ...adminUserDto(r.profile, t.user, r.person), person: r.person };
  });

  app.post('/staff/access/reset', {
    schema: { tags, operationId: 'resetSampleAccess', summary: 'Put the sample people back to their starting access (Super Admin only)', security: bearer, response: { 200: z.object({ reset: z.array(z.string()) }), ...errorResponses(401, 403) } },
  }, async (req) => resetSampleAccess(req));

  app.post('/staff/view-as/:id', {
    schema: {
      tags, operationId: 'startViewAs', summary: 'View the portal as someone else (Super Admin only; logged)',
      description: 'Validates the target and writes an audit row; returns that person\'s access. Then send `X-View-As: <person id>` on each request. Everything done while viewing as is logged under the real actor with `viewing_as`.',
      security: bearer, params: IdParams, response: { 200: StaffMe, ...errorResponses(401, 403, 404) },
    },
  }, async (req) => {
    const ctx = await requireStaff(req);
    if (!ctx.profile.super_admin) throw new AppError(403, 'VIEW_AS_FORBIDDEN', 'Only the Super Admin can view as another person');
    return store.run(async (tx) => {
      const t = await findTarget(tx, req.params.id);
      const viewing = { person_id: t.profile.person_id, name: t.profile.display_name };
      await appendAudit(tx, req, { action: 'view_as.start', entity: 'staff_user', entity_id: t.profile.person_id, viewingAs: viewing });
      return staffMeDto(t.person, viewing, ctx.actor);
    });
  });

  app.get('/staff/audit-log', {
    preHandler: staffGuard({ tab: 'access', sub: 'Audit log' }),
    schema: {
      tags, operationId: 'listAuditLog', summary: 'Audit log, newest first (append-only)', security: bearer,
      querystring: ListQuery.extend({ entity: z.string().optional(), entity_id: z.string().optional(), actor_person_id: z.string().optional(), action: z.string().optional() }),
      response: { 200: Page(AuditEntry), ...errorResponses(400, 401, 403) },
    },
  }, async (req) => {
    const q = req.query;
    const where: Partial<AuditLogRow> = {};
    if (q.entity) where.entity = q.entity;
    if (q.entity_id) where.entity_id = q.entity_id;
    if (q.actor_person_id) where.actor_person_id = q.actor_person_id;
    if (q.action) where.action = q.action;
    const rows = (await store.repo(C.auditLog).all(where)).sort((a, b) => (a.created_at === b.created_at ? (a.id < b.id ? 1 : -1) : a.created_at < b.created_at ? 1 : -1));
    let start = 0;
    if (q.cursor) {
      const idx = rows.findIndex((r) => r.id === decodeCursor(q.cursor!));
      if (idx < 0) throw new AppError(400, 'INVALID_CURSOR', 'Unknown cursor');
      start = idx + 1;
    }
    const limit = q.limit ?? 50;
    const slice = rows.slice(start, start + limit);
    const more = start + limit < rows.length;
    return { items: slice.map(auditDto), next_cursor: more && slice.length ? encodeCursor(slice[slice.length - 1]!.id) : null };
  });
};

const encodeCursor = (id: string) => Buffer.from(`a:${id}`).toString('base64url');
function decodeCursor(c: string): string {
  const s = Buffer.from(c, 'base64url').toString();
  return s.startsWith('a:') ? s.slice(2) : '';
}
