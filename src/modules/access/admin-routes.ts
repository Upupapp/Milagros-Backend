import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C, type RoleRow, type StaffProfileRow, type UserRow } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { appendAudit } from '../audit/audit.ts';
import { LOG_FILTERS, readLog } from '../audit/log.ts';
import { minimise } from '../audit/policy.ts';
import { TABS, TAB_ITEMS, can, canOpenSub, type Person } from './engine.ts';
import {
  applyRole,
  createRole,
  createStaffUser,
  deleteRole,
  resetRole,
  restoreRole,
  findTarget,
  patchStaffUser,
  removeStaffUser,
  resetSampleAccess,
  setGrants,
  updateRole,
} from './admin.ts';
import { PersonSchema, ScopeSchema, StaffMe, TabGrantSchema, staffMeDto } from './routes.ts';
import { loadPeople, requireStaff, staffGuard } from './service.ts';
import { ACTION_LABELS, SUB_DISPLAY, itemLabel, tabLabel } from './section-permissions.ts';
import { subSlug } from './portal/nav.ts';
import { withCurrentSubs } from './retired-subs.ts';
import { rulingOffices } from './role-rulings.ts';
import { shippedRole } from './shipped-roles.ts';
import { madeServices, type MadeService } from './made-items.ts';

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
    last_in_at: z.string().nullable().optional().meta({
      description:
        'When they were last in the portal, to the hour (26 Dec 2026). Only for whoever may Grant or Revoke on Permissions; null: not since this is recorded.',
    }),
    demo: z.boolean(),
    version: z.number().int().meta({ description: 'Profile version; send as expected_version to avoid overwriting a concurrent edit' }),
  })
  .meta({ id: 'AdminUser' });
const AdminUserDetail = AdminUser.extend({ person: PersonSchema }).meta({ id: 'AdminUserDetail' });

function adminUserDto(profile: StaffProfileRow, user: UserRow, person: Person, req: FastifyRequest) {
  const asks = req.staffCtx?.person,
    changesAccounts = !!asks && ['Grant', 'Revoke'].some((a) => can(asks, 'access', 'Permissions', a));
  return {
    id: user.id,
    person_id: profile.person_id,
    name: profile.display_name,
    email: user.email,
    role: profile.role_title,
    role_key: profile.role_key,
    super_admin: profile.super_admin,
    scope: profile.scope,
    tab_count: profile.super_admin ? TABS.length : Object.keys(person.tabs).length,
    disabled_at: user.disabled_at,
    ...(changesAccounts ? { last_in_at: user.last_in_at ?? null } : {}),
    demo: user.demo,
    version: profile.version,
  };
}

const OfficeChoice = z.object({ mode: z.enum(['own', 'all', 'list', 'none']), office_ids: z.array(z.uuid()).max(100) }).strict();
const RoleOfficesSchema = z
  .object({
    command: OfficeChoice.optional(),
    alert: OfficeChoice.optional(),
    damage: OfficeChoice.optional(),
    report: OfficeChoice.optional(),
    evacuation: OfficeChoice.optional(),
    relief: OfficeChoice.optional(),
  })
  .strict()
  .meta({
    id: 'RoleOffices',
    description:
      "Owner, 19 Dec 2026 (option A): whose records the role's people see in each Sakuna section (own: the role's office; all; list; none). The portal gives it to a person with the role.",
  });
const RoleContactsSchema = z
  .object({
    lgu: z.boolean().meta({ description: 'true: every emergency contact' }),
    office_ids: z.array(z.uuid()).max(100),
    barangay_ids: z.array(z.uuid()).max(100).meta({ description: 'Empty: every barangay' }),
  })
  .strict()
  .meta({
    id: 'RoleContacts',
    description: 'Which emergency contacts people given the role see. The portal copies it to a person who has no contacts area yet.',
  });

const ShippedRole = z
  .object({
    title: z.string(),
    office: z.string(),
    group: z.string(),
    level: z.enum(['Head', 'Staff', 'Elected']),
    basis: z.string(),
    listed: z.boolean(),
    scope: z.enum(['lgu', 'barangay']),
    note: z.string().nullable(),
    grant: z.record(z.string(), TabGrantSchema),
  })
  .meta({ id: 'ShippedRole', description: 'A built-in role as this version of the server brings it' });

const RoleDto = z
  .object({
    key: z.string(),
    title: z.string(),
    office: z.string(),
    group: z.string(),
    level: z.enum(['Head', 'Staff', 'Elected']),
    basis: z.string(),
    listed: z.boolean(),
    scope: z.enum(['lgu', 'barangay']),
    note: z.string().nullable(),
    grant: z.record(z.string(), TabGrantSchema),
    holders: z.array(z.string()).meta({ description: 'Person ids holding this role' }),
    version: z.number().int().optional().meta({ description: 'v1.1: send as expected_version when editing or deleting' }),
    built_in: z
      .boolean()
      .optional()
      .meta({ description: 'v1.1: true for the roles from core/roles.ts (editable, and deletable since 19 Dec 2026)' }),
    deleted_at: z
      .string()
      .nullable()
      .optional()
      .meta({ description: 'Owner, 19 Dec 2026: when a built-in role was removed (only in the removed list; restore puts it back)' }),
    customized_at: z.string().nullable().optional().meta({ description: 'v1.1: when staff last edited it (null = as shipped)' }),
    shipped: ShippedRole.nullable().optional().meta({
      description:
        '26 Dec 2026: what this built-in role was before staff changed it (null: unchanged, or made here), to show what differs. When it is there, POST /staff/roles/{key}/reset puts it back.',
    }),
    contacts: RoleContactsSchema.nullable()
      .optional()
      .meta({ description: 'Which emergency contacts people given the role see (null = not set)' }),
    offices: RoleOfficesSchema.nullable()
      .optional()
      .meta({ description: 'Whose records its people see, per Sakuna section (null = not set)' }),
  })
  .meta({ id: 'Role' });

const RoleBody = z
  .object({
    key: z.string().trim().min(1).max(60).optional().meta({ description: 'Slug; derived from the title when omitted' }),
    title: z.string().trim().min(1).max(120),
    office: z.string().trim().max(120).optional(),
    group: z.string().trim().max(80).optional(),
    level: z.enum(['Head', 'Staff', 'Elected']).optional(),
    basis: z.string().trim().max(240).optional(),
    listed: z.boolean().optional(),
    scope: z.enum(['lgu', 'barangay']),
    note: z.string().trim().max(500).nullable().optional(),
    grant: z
      .record(z.string(), TabGrantSchema)
      .meta({ description: 'Tab key → TabGrant (same validation as PUT /staff/users/:id/grants)' }),
    contacts: RoleContactsSchema.nullable()
      .optional()
      .meta({ description: 'Which emergency contacts people given the role see; null clears it. Offices and barangays must exist.' }),
    offices: RoleOfficesSchema.nullable()
      .optional()
      .meta({ description: 'Whose records its people see, per Sakuna section; null clears it. Listed offices must exist.' }),
  })
  .meta({ id: 'RoleRequest' });
const RolePatch = RoleBody.omit({ key: true })
  .partial()
  .extend({ expected_version: z.number().int().min(1).optional() })
  .meta({ id: 'RolePatchRequest' });
const RoleParams = z.object({ key: z.string().min(1) });
const VersionQuery = z.object({
  expected_version: z.coerce
    .number()
    .int()
    .min(1)
    .optional()
    .meta({ description: 'Optimistic concurrency: 409 VERSION_CONFLICT if it moved on' }),
});

function roleDto(r: RoleRow, holders: string[]) {
  return {
    key: r.key,
    title: r.title,
    office: r.office,
    group: r.group,
    level: r.level,
    basis: r.basis,
    listed: r.listed,
    scope: r.scope,
    note: r.note,
    grant: withCurrentSubs(r.grant),
    holders,
    version: r.version,
    built_in: r.built_in !== false,
    customized_at: r.customized_at ?? null,
    shipped: r.built_in !== false && r.customized_at ? shippedRole(r.key) : null,
    contacts: r.contacts ?? null,
    // A role that sets no offices shows the ones the owner's rulings give its holders (role-rulings.ts rulingOffices).
    offices: r.offices ?? rulingOffices(r.key),
    deleted_at: r.deleted_at ?? null,
  };
}

/** The portal's own programs and documents, then the ones the LGU made, each in its group (a new group comes last). */
function itemGroups(tab: string, made: readonly MadeService[]) {
  const groups = (TAB_ITEMS[tab] ?? []).map((g) => ({ group: g.group, items: [...g.items] }));
  for (const s of made) {
    const g = groups.find((x) => x.group === s.group);
    if (g) g.items.push(s.item);
    else groups.push({ group: s.group, items: [s.item] });
  }
  return groups;
}
const madeLabel = (s: MadeService) => (s.archived ? `${s.name} (archived)` : s.name);

const AuditEntry = z
  .object({
    id: z.string(),
    at: z.string(),
    actor_user_id: z.string().nullable(),
    actor_person_id: z.string().nullable(),
    actor_name: z.string().meta({ description: "'Resident' for what a resident did in the app, never their name" }),
    actor_role: z.string().nullable().meta({
      description: 'The role the person had then; null for a resident, for the system and on entries from before 8 Dec 2026',
    }),
    viewing_as_person_id: z.string().nullable(),
    viewing_as_name: z.string().nullable(),
    actor_label: z.string().meta({ description: "Portal style: 'Super Admin (viewing as MSWDO Staff 2)'" }),
    action: z.string(),
    entity: z.string(),
    entity_id: z.string().nullable(),
    before: z.unknown(),
    after: z.unknown(),
    changed: z.array(z.string()).nullable().meta({
      description:
        'Names of the fields that differ between before and after, or that a resident sent; null when nothing was compared, and on entries from before 26 Dec 2026',
    }),
    record: z
      .object({
        entity: z.string().meta({
          description:
            "The kind of record, one name for kinds that are the same to staff ('damage_event' is 'disaster', a chat is its 'request', a person's access is their 'staff_user')",
        }),
        id: z.string().meta({ description: 'Its id; for a service or a role its key, for a staff account the person id' }),
        label: z
          .string()
          .nullable()
          .meta({ description: "Its number or its public name; null when it has none. Never a resident's name." }),
        exists: z.boolean().meta({ description: 'False when it was deleted or removed: it has no page to open' }),
        tab: z.enum(['dokyu', 'tulong']).optional().meta({ description: 'Only for a request: its section' }),
      })
      .meta({ id: 'AuditRecord' })
      .nullable()
      .meta({ description: 'The record staff would open for this entry; null for a list or a search' }),
    resident: z
      .object({ id: z.string().meta({ description: 'Resident account id' }), number: z.string() })
      .nullable()
      .meta({ description: 'The resident the record belongs to (the head of a household), by number; null when there is none' }),
    request_id: z.string().nullable(),
    ip: z.string().nullable().meta({ description: 'Always null since 26 Dec 2026: nobody needs the address to read the log' }),
    entity_deleted: z.boolean().optional().meta({
      description:
        "Only on entries for a role or a staff account (`entity` 'role' or 'staff_user' with an entity_id): true when it no longer exists (a deleted role, a removed built-in role, a removed staff account), so it has no page to link to.",
    }),
  })
  .meta({ id: 'AuditEntry' });

/**
 * Who is sent what staff wrote in their own words about a resident (the reason a mobile number was removed): people who
 * may read every resident's record. The Audit log alone doesn't open those (26 Dec 2026).
 */
const readsResidents = (p: Person): boolean =>
  p.superAdmin || (p.scope === 'lgu' && canOpenSub(p, 'residents', subSlug('Resident registry')));

type LogRow = Awaited<ReturnType<typeof readLog>>['rows'][number];

/** Private values are withheld again when a row is sent: rows from before a field was named in policy.ts still hold them. */
function auditDto({ row: r, record, resident }: LogRow, words: boolean) {
  // Somebody signed in who is no staff member: a resident.
  const name = r.actor_person_id === null && r.actor_user_id !== null ? 'Resident' : r.actor_name;
  return {
    id: r.id,
    at: r.created_at,
    actor_user_id: r.actor_user_id,
    actor_person_id: r.actor_person_id,
    actor_name: name,
    actor_role: r.actor_role ?? null,
    viewing_as_person_id: r.viewing_as_person_id,
    viewing_as_name: r.viewing_as_name,
    actor_label: r.viewing_as_name ? `${name} (viewing as ${r.viewing_as_name})` : name,
    action: r.action,
    entity: r.entity,
    entity_id: r.entity_id,
    before: minimise(r.entity, r.before, words),
    after: minimise(r.entity, r.after, words),
    changed: r.changed ?? null,
    record,
    resident,
    request_id: r.request_id,
    ip: null,
    ...(record && (r.entity === 'role' || r.entity === 'staff_user') ? { entity_deleted: !record.exists } : {}),
  };
}

const Page = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item), next_cursor: z.string().nullable() });
const ListQuery = z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).optional() });
const UsersQuery = ListQuery.extend({
  include: z.enum(['access']).optional().meta({
    description:
      "v1.1: `access` embeds each user's full access tree as `person` (the GET /staff/users/:id shape), so the portal needs no per-user calls",
  }),
});
const AdminUserWithAccess = AdminUser.extend({ person: PersonSchema.optional().meta({ description: 'Only with ?include=access' }) }).meta({
  id: 'AdminUserListItem',
});
const ExpectedVersion = z
  .number()
  .int()
  .min(1)
  .optional()
  .meta({ description: 'Optimistic concurrency: 409 VERSION_CONFLICT if the profile moved on' });

export const accessAdminRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;

  app.get(
    '/staff/access/catalog',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Permissions', item: 'Permissions', action: 'View' }),
      schema: {
        tags,
        operationId: 'getStaffAccessCatalog',
        summary: 'Complete registered grant catalog and current Permissions capabilities',
        description:
          'Catalog is not an assignment. `item_groups` also list the programs and documents the LGU published itself (`item_labels` has the name one has now, and says when it is archived). All barangay references are included up to the explicit local bound of 500; overflow fails closed rather than truncating. Target discovery retains the separate Admin users View guard.',
        security: bearer,
        response: {
          200: z.object({
            schema_version: z.literal(1),
            server_time: z.iso.datetime(),
            capabilities: z.object({ grant: z.boolean(), revoke: z.boolean() }),
            barangays: z.array(z.object({ id: z.uuid(), name: z.string() })),
            tabs: z.array(
              z.object({
                key: z.string(),
                label: z.string(),
                display_label: z.string().meta({
                  description: 'What staff see (standards batch 3: the Digital ID tab reads "Resident ID"); key and label stay as they are',
                }),
                cluster: z.string(),
                lgu_only: z.boolean(),
                subs: z.array(
                  z.object({
                    slug: z.string(),
                    label: z.string(),
                    display_label: z
                      .string()
                      .meta({ description: 'What staff see; label stays the key (for Sakuna it is also the grant item name)' }),
                  }),
                ),
                actions: z.array(z.string()),
                action_labels: z
                  .record(z.string(), z.string())
                  .meta({ description: 'Display names for actions whose stored name differs (the stored name stays the key in grants)' }),
                item_groups: z.array(z.object({ group: z.string(), items: z.array(z.string()) })),
                item_labels: z
                  .record(z.string(), z.string())
                  .meta({ description: 'Display names for items whose stored name differs (the stored name stays the key in grants)' }),
              }),
            ),
          }),
          ...errorResponses(401, 403, 503),
        },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const { person, viewingAs } = await requireStaff(req);
        const barangays = await tx.repo(C.barangays).find({ limit: 501 });
        if (barangays.length > 500)
          throw new AppError(
            503,
            'ACCESS_REFERENCE_LIMIT',
            'The permission list cannot be shown in full right now because there are too many barangay records. Try again later or contact the system administrator.',
          );
        const made = await madeServices(tx);
        return {
          schema_version: 1 as const,
          server_time: app.deps.clock.now().toISOString(),
          capabilities: {
            grant: !viewingAs && can(person, 'access', 'Permissions', 'Grant'),
            revoke: !viewingAs && can(person, 'access', 'Permissions', 'Revoke'),
          },
          barangays: barangays
            .map((b) => ({ id: b.id, name: b.name }))
            .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
          tabs: TABS.map((t) => ({
            key: t.key,
            label: t.label,
            display_label: tabLabel(t.key),
            cluster: t.cluster,
            lgu_only: t.lguOnly,
            subs: t.subs.map((s) => ({ ...s, display_label: SUB_DISPLAY[s.slug] ?? s.label })),
            actions: [...t.actions],
            action_labels: Object.fromEntries(t.actions.filter((a) => ACTION_LABELS[a]).map((a) => [a, ACTION_LABELS[a]!])),
            item_groups: itemGroups(
              t.key,
              made.filter((s) => s.tab === t.key),
            ),
            item_labels: Object.fromEntries([
              ...(TAB_ITEMS[t.key] ?? []).flatMap((g) => g.items).flatMap((i) => (itemLabel(i) !== i ? [[i, itemLabel(i)]] : [])),
              ...made.filter((s) => s.tab === t.key).flatMap((s) => (madeLabel(s) !== s.item ? [[s.item, madeLabel(s)]] : [])),
            ]),
          })),
        };
      }),
  );

  app.get(
    '/staff/users',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Admin users' }),
      schema: {
        tags,
        operationId: 'listStaffUsers',
        summary: 'Admin users (staff accounts and their access summary)',
        description:
          'Batched: one users query and one grants query per page, whatever the page size. `?include=access` adds `person` (roles, scope, grants tree) to each item; same guard as GET /staff/users/:id.',
        security: bearer,
        querystring: UsersQuery,
        response: { 200: Page(AdminUserWithAccess), ...errorResponses(401, 403) },
      },
    },
    async (req) => {
      const page = await store.repo(C.staffProfiles).list({ limit: req.query.limit ?? 100, cursor: req.query.cursor ?? null });
      const users = new Map(
        (page.items.length ? await store.repo(C.users).find({ in: { id: page.items.map((p) => p.user_id) } }) : []).map((u) => [u.id, u]),
      );
      const people = await loadPeople(store, page.items);
      const withAccess = req.query.include === 'access';
      const items = page.items.map((p) => {
        const user = users.get(p.user_id);
        if (!user) throw new AppError(500, 'INTEGRITY', `A staff account is missing its sign-in record. Contact the system administrator.`);
        const person = people.get(p.id)!;
        return withAccess ? { ...adminUserDto(p, user, person, req), person } : adminUserDto(p, user, person, req);
      });
      return { items, next_cursor: page.next_cursor };
    },
  );

  app.get(
    '/staff/users/:id',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Admin users' }),
      schema: {
        tags,
        operationId: 'getStaffUser',
        summary: 'One admin user with their full access (Person shape)',
        security: bearer,
        params: IdParams,
        response: { 200: AdminUserDetail, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => {
      const t = await findTarget(store, req.params.id);
      return { ...adminUserDto(t.profile, t.user, t.person, req), person: t.person };
    },
  );

  app.post(
    '/staff/users',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Admin users' }),
      schema: {
        tags,
        operationId: 'createStaffUser',
        summary: 'Invite an admin user (needs Grant on Permissions)',
        description:
          'Creates the user, a staff profile with no access yet, and a mock-auth identity (password `demo` unless given). Names must be unique so the audit log is clear (409 NAME_TAKEN; several spaces in a row count as one). ' +
          'An email that already has an account is 409 DUPLICATE with `details: { field: "email", account }`: `account` is `staff` (also one that is turned off), `deleted` (a staff account that was deleted) or `resident`. ' +
          'Where the server cannot make sign-ins (`staff_accounts` false in GET /auth/methods) it answers 501 NOT_SUPPORTED.',
        security: bearer,
        body: z.object({
          name: z.string().trim().min(1).max(120).meta({ example: 'New admin 1' }),
          email: z.email().meta({ example: 'new.admin1@milagros-admin.test' }),
          role_title: z.string().trim().max(120).optional(),
          scope: ScopeSchema.optional().meta({ description: "'lgu' (default) or barangay names / barangay ids" }),
          password: z.string().min(4).max(200).optional().meta({ description: 'Mock auth only; defaults to "demo"' }),
        }),
        response: { 201: AdminUserDetail, ...errorResponses(400, 401, 403, 409, 501) },
      },
    },
    async (req, reply) => {
      const r = await createStaffUser(req, req.body);
      return reply.code(201).send({ ...adminUserDto(r.profile, r.user, r.person, req), person: r.person });
    },
  );

  app.patch(
    '/staff/users/:id',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Admin users' }),
      schema: {
        tags,
        operationId: 'updateStaffUser',
        summary: 'Rename, retitle, disable or re-enable an admin user',
        description:
          'Rename/retitle and re-enable need Grant; disable needs Revoke and revokes every token. Nobody edits themselves; the Super Admin cannot be edited, except that another Super Admin may disable and re-enable them (26 Dec 2026).',
        security: bearer,
        params: IdParams,
        body: z.object({
          name: z.string().trim().min(1).max(120).optional(),
          role_title: z.string().trim().min(1).max(120).optional(),
          disabled: z.boolean().optional(),
          expected_version: ExpectedVersion,
        }),
        response: { 200: AdminUserDetail, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => {
      const r = await patchStaffUser(req, req.params.id, req.body);
      return { ...adminUserDto(r.profile, r.user, r.person, req), person: r.person };
    },
  );

  app.delete(
    '/staff/users/:id',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Admin users' }),
      schema: {
        tags,
        operationId: 'removeStaffUser',
        summary: 'Remove an admin user (needs Revoke; they are signed out)',
        security: bearer,
        params: IdParams,
        querystring: VersionQuery,
        response: { 204: z.null(), ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      await removeStaffUser(req, req.params.id, req.query.expected_version);
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/staff/roles',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Roles' }),
      schema: {
        tags,
        operationId: 'listRoles',
        summary: 'Roles from core/roles.ts with their default access',
        description: 'Owner, 19 Dec 2026: `removed=true` lists the built-in roles that were removed instead, to restore one.',
        security: bearer,
        querystring: z.object({ removed: z.enum(['true']).optional() }),
        response: { 200: z.object({ items: z.array(RoleDto) }), ...errorResponses(401, 403) },
      },
    },
    async (req) => {
      const profiles = await store.repo(C.staffProfiles).all();
      const roles = (await store.repo(C.roles).all()).filter((r) => !!r.deleted_at === (req.query.removed === 'true'));
      return {
        items: roles.map((r) =>
          roleDto(
            r,
            profiles.filter((p) => p.role_key === r.key).map((p) => p.person_id),
          ),
        ),
      };
    },
  );

  const holdersOf = async (key: string) => (await store.repo(C.staffProfiles).all({ role_key: key })).map((p) => p.person_id);

  app.get(
    '/staff/roles/:key',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Roles' }),
      schema: {
        tags,
        operationId: 'getRole',
        summary: 'One role with its default access and holders (v1.1.6; same access as the list)',
        security: bearer,
        params: RoleParams,
        response: { 200: RoleDto, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => {
      const role = await store.repo(C.roles).findOne({ key: req.params.key });
      if (!role || role.deleted_at) throw new AppError(404, 'NOT_FOUND', `No role "${req.params.key}"`);
      return roleDto(role, await holdersOf(role.key));
    },
  );

  app.post(
    '/staff/roles',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Roles' }),
      schema: {
        tags,
        operationId: 'createRole',
        summary: 'Create a role (an access preset; needs Grant) (v1.1)',
        description:
          'The grant tree is validated like PUT /staff/users/:id/grants. Give it to people with POST /staff/users/:id/apply-role. Audited (`role.create`).',
        security: bearer,
        body: RoleBody,
        response: { 201: RoleDto, ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req, reply) => reply.code(201).send(roleDto(await createRole(req, req.body), [])),
  );

  app.patch(
    '/staff/roles/:key',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Roles' }),
      schema: {
        tags,
        operationId: 'updateRole',
        summary: 'Edit a role (adding access needs Grant, removing needs Revoke) (v1.1)',
        description:
          'Holders keep their current access until the role is applied again. Edited built-in roles keep their edits across restarts. `expected_version` → 409 VERSION_CONFLICT when stale. Audited (`role.update`).',
        security: bearer,
        params: RoleParams,
        body: RolePatch,
        response: { 200: RoleDto, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => {
      const r = await updateRole(req, req.params.key, req.body);
      return roleDto(r, await holdersOf(r.key));
    },
  );

  app.delete(
    '/staff/roles/:key',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Roles' }),
      schema: {
        tags,
        operationId: 'deleteRole',
        summary: 'Delete a role (needs Revoke) (v1.1; built-in roles too since 19 Dec 2026)',
        description:
          '409 `ROLE_IN_USE` (details.holders) while anyone holds it. Owner, 19 Dec 2026: a built-in role is kept as removed, so a restart does not add it back, and POST /staff/roles/{key}/restore puts it back. Audited (`role.delete`). `ROLE_BUILT_IN` is no longer returned.',
        security: bearer,
        params: RoleParams,
        querystring: VersionQuery,
        response: { 204: z.null(), ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      await deleteRole(req, req.params.key, req.query.expected_version);
      return reply.code(204).send(null);
    },
  );

  app.post(
    '/staff/roles/:key/restore',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Roles' }),
      schema: {
        tags,
        operationId: 'restoreRole',
        summary: 'Put back a removed built-in role, as it was when removed (needs Grant)',
        description: 'Owner, 19 Dec 2026. 404 when no removed role has this key. Audited (`role.restore`).',
        security: bearer,
        params: RoleParams,
        response: { 200: RoleDto, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => {
      const r = await restoreRole(req, req.params.key);
      return roleDto(r, await holdersOf(r.key));
    },
  );

  app.post(
    '/staff/roles/:key/reset',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Roles' }),
      schema: {
        tags,
        operationId: 'resetRole',
        summary: 'Put a built-in role that was changed here back to how it came (needs Grant; Revoke too when access comes off it)',
        description:
          '26 Dec 2026. Its title, office, note, access, offices and contacts become what `shipped` shows, and later updates of the server reach it again. Holders keep their current access. 404 for a role made here or a removed one; a role that is as it came answers 200 and changes nothing. Audited (`role.reset`).',
        security: bearer,
        params: RoleParams,
        body: z.object({ expected_version: z.number().int().min(1).optional() }),
        response: { 200: RoleDto, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => {
      const r = await resetRole(req, req.params.key, req.body.expected_version);
      return roleDto(r, await holdersOf(r.key));
    },
  );

  app.post(
    '/staff/users/:id/apply-role',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Roles' }),
      schema: {
        tags,
        operationId: 'applyRole',
        summary: 'Give a person a role, and a barangay role its barangays (replaces their access; needs Grant and Revoke)',
        description:
          'Without `barangays`, a barangay role keeps the barangays the person already had, otherwise starts with none chosen. ' +
          'With `barangays` (portal, 19 Dec 2026), a barangay role sets exactly those barangays in the same write and the same ' +
          'audit entry (`staff_user.role.apply`), so the person is never left half set up; they are checked like `scope` on ' +
          'PUT /staff/users/{id}/grants (each must exist; a repeat counts once; stored as names) and also need the Permissions ' +
          'page, as that route does. `barangays` with a whole-LGU role → 400 VALIDATION_FAILED on `/barangays`.',
        security: bearer,
        params: IdParams,
        body: z.object({
          role_key: z.string().min(1).meta({ example: 'mswdo-staff' }),
          barangays: z.array(z.string().trim().min(1)).max(100).optional().meta({
            description:
              "Barangay ids (GET /staff/access/catalog `barangays`; names are accepted too). Only for a role whose scope is 'barangay': the person's barangays become exactly these ([] = none chosen).",
          }),
          expected_version: ExpectedVersion,
        }),
        response: { 200: AdminUserDetail, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => {
      const r = await applyRole(req, req.params.id, req.body.role_key, req.body.expected_version, req.body.barangays);
      const t = await findTarget(store, req.params.id);
      return { ...adminUserDto(r.profile, t.user, r.person, req), person: r.person };
    },
  );

  app.put(
    '/staff/users/:id/grants',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Permissions' }),
      schema: {
        tags,
        operationId: 'setStaffGrants',
        summary: "Replace a person's scope and grants (giving needs Grant, taking needs Revoke)",
        description:
          'Validated and normalized: any action implies View; per-sub-function tabs tie the sub to View; a tab with no sub function is dropped. Nobody edits their own access; the Super Admin cannot be edited.',
        security: bearer,
        params: IdParams,
        body: z.object({ scope: ScopeSchema.optional(), tabs: z.record(z.string(), TabGrantSchema), expected_version: ExpectedVersion }),
        response: { 200: AdminUserDetail, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => {
      const r = await setGrants(req, req.params.id, req.body);
      const t = await findTarget(store, req.params.id);
      return { ...adminUserDto(r.profile, t.user, r.person, req), person: r.person };
    },
  );

  app.post(
    '/staff/access/reset',
    {
      schema: {
        tags,
        operationId: 'resetSampleAccess',
        summary: 'Put the sample people back to their starting access (Super Admin only)',
        security: bearer,
        response: { 200: z.object({ reset: z.array(z.string()) }), ...errorResponses(401, 403) },
      },
    },
    async (req) => resetSampleAccess(req),
  );

  app.post(
    '/staff/view-as/:id',
    {
      config: { viewAs: true },
      schema: {
        tags,
        operationId: 'startViewAs',
        summary: 'View the portal as someone else (Super Admin only; logged)',
        description:
          "Validates the target and writes an audit row; returns that person's access. Then send `X-View-As: <person id>` on each request. To look only (26 Dec 2026): any request that is not a GET answers 403 VIEW_AS_READ_ONLY, except this one.",
        security: bearer,
        params: IdParams,
        response: { 200: StaffMe, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => {
      const ctx = await requireStaff(req);
      if (!ctx.profile.super_admin) throw new AppError(403, 'VIEW_AS_FORBIDDEN', 'Only the Super Admin can view as another person');
      return store.run(async (tx) => {
        const t = await findTarget(tx, req.params.id);
        const viewing = { person_id: t.profile.person_id, name: t.profile.display_name };
        await appendAudit(tx, req, { action: 'view_as.start', entity: 'staff_user', entity_id: t.profile.person_id, viewingAs: viewing });
        return staffMeDto(t.person, viewing, ctx.actor);
      });
    },
  );

  app.get(
    '/staff/audit-log',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Audit log' }),
      schema: {
        tags,
        operationId: 'listAuditLog',
        summary: 'Audit log, newest first (append-only)',
        description:
          'Every question given applies. With `kind` or `actor=resident` a page can be short or empty while `next_cursor` is set (one request looks through at most 5,000 rows): only `next_cursor` null is the end.',
        security: bearer,
        querystring: ListQuery.extend({
          entity: z
            .string()
            .refine((v) => v.split(',').length <= 40, 'At most 40 kinds')
            .optional()
            .meta({ description: 'One kind of record, or several with commas (at most 40)' }),
          entity_id: z.string().optional(),
          related: z.enum(['1']).optional().meta({
            description:
              'With one `entity` and its `entity_id` (id or number): the whole history of that record, also what is filed under what belongs to it (a resident: household, verifications, IDs, their files; a request: chat, payments, files). 400 without them.',
          }),
          number: z.string().trim().min(1).max(80).optional().meta({
            description:
              'The whole history of the record with this number, in any case: a resident, request, payment, incident, double account, privacy request, problem report, import or relief lot. No such number: no entries and `about` null. `entity` and `entity_id` are passed over.',
          }),
          actor_person_id: z.string().optional(),
          action: z.string().optional(),
          from: z.iso.date().optional().meta({ description: 'First day (Manila), included' }),
          to: z.iso.date().optional().meta({ description: 'Last day (Manila), included' }),
          kind: z.enum(['changes', 'looks']).optional().meta({
            description: '`looks`: rows that only say that somebody opened, listed or searched something; `changes`: all others',
          }),
          actor: z.enum(['resident', 'system']).optional().meta({
            description: '`resident`: what residents did in the app; `system`: what the system did by itself',
          }),
        }),
        response: {
          200: Page(AuditEntry).extend({
            filters: z.array(z.string()).meta({
              description:
                'The questions this server understands (`entities`: several kinds in `entity`). An older server leaves this out.',
            }),
            about: AuditEntry.shape.record.meta({
              description: 'The record that was asked for by one kind and its id, or by its number, also when it has no entries; else null',
            }),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => {
      const { cursor, limit = 50, ...asked } = req.query;
      const words = readsResidents((await requireStaff(req)).person);
      const { rows, next_cursor, about } = await readLog(store, asked, limit, cursor);
      return { items: rows.map((r) => auditDto(r, words)), next_cursor, filters: [...LOG_FILTERS], about };
    },
  );
};
