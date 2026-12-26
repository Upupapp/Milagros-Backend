import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { noticeAccessChanged } from '../staff-notices/service.ts';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { C } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { assertCan, assertSub } from '../access/service.ts';
import { findTarget } from '../access/admin.ts';
import { TABS, tabByKey } from '../access/engine.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import {
  AccessData,
  AccessInput,
  AvailabilityInput,
  Contact,
  ContactData,
  Create,
  Edit,
  History,
  Key,
  OrderInput,
  PublicContact,
  Query,
  Reason,
  Receipt,
  Verify,
} from './schemas.ts';
import {
  access,
  coordinationStaff,
  auditRead,
  create,
  dto,
  edit,
  item,
  operate,
  publicDetail,
  publicList,
  scoped,
  staffList,
  validateAccess,
} from './service.ts';

/** At most this many offices or disaster events are named in the context's pickers. */
const CHOICES = 200;
const Choice = z.object({ id: z.string(), name: z.string() });
const base = { tags: ['directory'], security: [{ bearerAuth: [] }] };
const errors = errorResponses(400, 401, 403, 404, 409, 422, 429, 503);
const params = z.object({ id: z.uuid() });
const page = z.object({ limit: z.coerce.number().int().min(1).max(50).default(25), cursor: z.string().optional() });
const Assignment = z.object({ person_id: z.string(), version: z.number().int(), scope: AccessData.nullable() });
/** Which contacts somebody sees, as the notice to them says it: "the whole LGU", "2 offices, 1 barangay" or "none". */
function contactsWords(a: z.infer<typeof AccessData>): string {
  if (a.lgu) return 'the whole LGU';
  const parts: [number, string, string][] = [
    [a.office_ids.length, 'office', 'offices'],
    [a.barangay_ids.length, 'barangay', 'barangays'],
    [a.event_ids.length, 'disaster', 'disasters'],
    [a.centre_ids.length, 'evacuation center', 'evacuation centers'],
  ];
  return (
    parts
      .filter(([n]) => n)
      .map(([n, one, many]) => `${n} ${n === 1 ? one : many}`)
      .join(', ') || 'none'
  );
}
export const coordinationRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'private, no-store');
    return payload;
  });
  app.get(
    '/coordination-contacts',
    {
      schema: {
        tags: ['directory'],
        operationId: 'listPublicCoordinationContacts',
        summary: 'Guest-safe current public allowlist; no staff/verifier/private fields or legacy fallback',
        querystring: Query,
        response: {
          200: z.object({
            items: z.array(PublicContact),
            next_cursor: z.string().nullable(),
            availability: z.enum(['available', 'unavailable']),
            server_time: z.string(),
            valid_until: z.string(),
          }),
          ...errors,
        },
      },
    },
    (req) => store.read((tx) => publicList(req, tx, req.query)),
  );
  app.get(
    '/coordination-contacts/:id',
    {
      schema: {
        tags: ['directory'],
        operationId: 'getPublicCoordinationContact',
        summary: 'ID-only fresh recheck before user-initiated handoff; expiry/revocation returns unavailable404',
        params,
        response: { 200: PublicContact, ...errors },
      },
    },
    (req) => store.read((tx) => publicDetail(req, tx, req.params.id)),
  );
  app.get(
    '/staff/coordination-context',
    {
      schema: {
        ...base,
        operationId: 'getCoordinationContext',
        summary: 'Current canonical actions and explicit object scope; no implicit assignment',
        response: {
          200: z.object({
            person_id: z.string(),
            super_admin: z.boolean(),
            scope: AccessData.nullable(),
            actions: z.array(z.string()),
            centre_authority: z.literal('unavailable'),
            choices: z.object({ offices: z.array(Choice), events: z.array(Choice) }),
            server_time: z.string(),
          }),
          ...errors,
        },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const ctx = await access(req, tx);
        await auditRead(req, tx, null, 'context_read');
        // Portal pickers (designer, 15 Dec 2026): the offices and disaster events this person may give a contact, by name,
        // so nobody types an ID. Their assigned ones when the scope lists any, else every one (names only, no rights).
        const offices = await tx
          .repo(C.offices)
          .find(!ctx.person.superAdmin && ctx.acl?.office_ids.length ? { in: { id: ctx.acl.office_ids } } : { limit: CHOICES });
        const events = await tx
          .repo(C.damageEvents)
          .find(
            !ctx.person.superAdmin && ctx.acl?.event_ids.length ? { in: { id: ctx.acl.event_ids } } : { order: 'desc', limit: CHOICES },
          );
        const named = (rows: { id: string; name: string }[]) =>
          rows.map((r) => ({ id: r.id, name: r.name })).sort((a, b) => a.name.localeCompare(b.name));
        return {
          person_id: ctx.person.id,
          super_admin: !!ctx.person.superAdmin,
          scope: ctx.acl
            ? {
                lgu: ctx.acl.lgu,
                office_ids: ctx.acl.office_ids,
                barangay_ids: ctx.acl.barangay_ids,
                event_ids: ctx.acl.event_ids,
                centre_ids: ctx.acl.centre_ids,
              }
            : null,
          actions: ctx.person.superAdmin ? tabByKey('sakuna')!.actions : (ctx.person.tabs.sakuna?.items[item] ?? []),
          centre_authority: 'unavailable' as const,
          choices: { offices: named(offices), events: named(events) },
          server_time: app.deps.clock.now().toISOString(),
        };
      }),
  );
  app.get(
    '/staff/coordination-contacts',
    {
      schema: {
        ...base,
        operationId: 'listScopedCoordinationContacts',
        summary: 'Current plus every historical object scope; search/group filtered before paging; protected read audited',
        querystring: Query,
        response: { 200: z.object({ items: z.array(Contact), next_cursor: z.string().nullable(), server_time: z.string() }), ...errors },
      },
    },
    (req) => store.run((tx) => staffList(req, tx, req.query)),
  );
  app.get(
    '/staff/coordination-contacts/:id',
    {
      schema: {
        ...base,
        operationId: 'getScopedCoordinationContact',
        summary: 'Protected current/history scope and private-field permission; read audited without content',
        params,
        response: { 200: Contact, ...errors },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const { ctx, row } = await scoped(req, tx, req.params.id);
        await auditRead(req, tx, row);
        return dto(req, row, ctx);
      }),
  );
  app.post(
    '/staff/coordination-contacts',
    {
      schema: {
        ...base,
        operationId: 'createCoordinationContact',
        summary: 'Canonical hotline with unverified managed proposal; no public exposure or auto grants',
        body: Create,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => create(req, tx, req.body)),
  );
  app.post(
    '/staff/coordination-contacts/:id/adopt',
    {
      schema: {
        ...base,
        operationId: 'adoptLegacyCoordinationContact',
        summary: 'Actual Super Admin explicitly adopts canonical legacy ID as unverified, unpublished managed contact',
        params,
        body: Key.extend({ data: ContactData }).strict(),
        response: { 200: Receipt, ...errors },
      },
    },
    (req) =>
      store.run((tx) =>
        create(req, tx, { client_uuid: req.body.client_uuid, data: req.body.data }, req.params.id, req.body.expected_version),
      ),
  );
  app.patch(
    '/staff/coordination-contacts/:id',
    {
      schema: {
        ...base,
        operationId: 'editCoordinationContact',
        summary: 'Material edit/revert invalidates verification/publication; exact version/UUID; no-op preserves revision',
        params,
        body: Edit,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => edit(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/coordination-contacts/:id/verify',
    {
      schema: {
        ...base,
        operationId: 'verifyCoordinationContact',
        summary: 'Actual actor attests current source/channel; renewal clears publication; no external verification inferred',
        params,
        body: Verify,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => operate(req, tx, req.params.id, 'verify', req.body)),
  );
  app.post(
    '/staff/coordination-contacts/:id/publish',
    {
      schema: {
        ...base,
        operationId: 'publishCoordinationContact',
        summary: 'Separate explicit publication of current verification and public allowlist',
        params,
        body: Key,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => operate(req, tx, req.params.id, 'publish', req.body)),
  );
  app.post(
    '/staff/coordination-contacts/:id/withdraw',
    {
      schema: {
        ...base,
        operationId: 'withdrawCoordinationContact',
        summary: 'Immediately suppress public handoff; no publication resurrection',
        params,
        body: Reason,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => operate(req, tx, req.params.id, 'withdraw', req.body)),
  );
  app.post(
    '/staff/coordination-contacts/:id/revoke',
    {
      schema: {
        ...base,
        operationId: 'revokeCoordinationVerification',
        summary: 'Revoke current verification and publication with reason; old UUID never restores authority',
        params,
        body: Reason,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => operate(req, tx, req.params.id, 'revoke', req.body)),
  );
  app.post(
    '/staff/coordination-contacts/:id/availability',
    {
      schema: {
        ...base,
        operationId: 'reportCoordinationAvailability',
        summary: 'Separately sourced reported availability; expiry becomes unknown without implying channel failure',
        params,
        body: AvailabilityInput,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => operate(req, tx, req.params.id, 'availability', req.body)),
  );
  app.post(
    '/staff/coordination-contacts/:id/order',
    {
      schema: {
        ...base,
        operationId: 'orderCoordinationContact',
        summary: 'Set the position residents see this contact in (Edit coordination contacts); never changes verification or publication',
        description:
          'GET /coordination-contacts and the staff list sort by `order` (1 first); contacts with no order come after, in the existing order. `order: null` clears it. Exact `expected_version`; the same order again is a no-op. Audited as `coordination.order`.',
        params,
        body: OrderInput,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => operate(req, tx, req.params.id, 'order', req.body)),
  );
  app.get(
    '/staff/coordination-contacts/:id/history',
    {
      schema: {
        ...base,
        operationId: 'getCoordinationHistory',
        summary: 'Immutable snapshots redacted under current field grant; all historic scope before paging; read audited',
        params,
        querystring: page,
        response: { 200: z.object({ items: z.array(History), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const { ctx, row } = await scoped(req, tx, req.params.id, 'View coordination audit');
        const result = await tx.repo(C.directoryHistory).list({ ...req.query, where: { contact_id: row.id } });
        const privateAllowed = ctx.person.superAdmin || ctx.person.tabs.sakuna?.items[item]?.includes('View coordination private');
        await auditRead(req, tx, row, 'history_read');
        return {
          ...result,
          items: result.items.map((h) => ({
            ...h,
            actor_user_id: privateAllowed ? h.actor_user_id : null,
            reason: privateAllowed ? h.reason : null,
            snapshot: { ...dto(req, h.snapshot, ctx), verification_current: false, publication_current: false },
          })),
        };
      }),
  );
  app.get(
    '/staff/coordination-contacts/:id/audit',
    {
      schema: {
        ...base,
        operationId: 'getCoordinationProtectedAudit',
        summary: 'Reuses canonical audit; scoped append-only actor (name, role then)/revision metadata only, never raw channel or notes',
        params,
        querystring: page,
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.uuid(),
                at: z.string(),
                actor_user_id: z.string().nullable(),
                acting_person_id: z.string().nullable(),
                actor_name: z.string().nullable().meta({
                  description:
                    'Display name of the signed-in staff person who acted, as GET /staff/audit-log gives it (role-named sample staff); null when the row has none',
                }),
                actor_role: z.string().nullable().meta({
                  description:
                    'Role title that person held at the time of the action; null on rows recorded before 8 Dec 2026 (never guessed)',
                }),
                action: z.string(),
                revision: z.unknown(),
              }),
            ),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const { ctx, row } = await scoped(req, tx, req.params.id, 'View coordination audit');
        const privateAllowed = ctx.person.superAdmin || ctx.person.tabs.sakuna?.items[item]?.includes('View coordination private');
        const result = await tx.repo(C.auditLog).list({ ...req.query, where: { entity: 'coordination_contact', entity_id: row.id } });
        await auditRead(req, tx, row, 'audit_read');
        return {
          ...result,
          items: result.items.map((a) => ({
            id: a.id,
            at: a.created_at,
            actor_user_id: privateAllowed ? a.actor_user_id : null,
            acting_person_id: privateAllowed ? (a.viewing_as_person_id ?? a.actor_person_id) : null,
            // Owner, 8 Dec 2026: the contact history names who acted and their role then, for anyone who may read this
            // audit (staff names only; a resident is never an actor here).
            actor_name: a.actor_name?.trim() ? a.actor_name : null,
            actor_role: a.actor_role?.trim() ? a.actor_role : null,
            action: a.action,
            revision: a.after,
          })),
        };
      }),
  );
  for (const method of ['get', 'put'] as const) {
    const common = { ...base, params: z.object({ id: z.string().min(1).max(100) }) };
    if (method === 'get')
      app.get(
        '/staff/coordination-access/:id',
        {
          schema: {
            ...common,
            operationId: 'getCoordinationObjectScope',
            summary: 'Existing access Permissions View protects explicit contact object assignments',
            response: { 200: Assignment, ...errors },
          },
        },
        // Which contacts a staff member sees is part of their access, not a resident's data: like the rest of their page,
        // a look at it leaves no line in the audit log (26 Dec 2026). Changing it does.
        (req) =>
          store.read(async (tx) => {
            const ctx = await coordinationStaff(req, tx);
            assertSub(ctx.person, 'access', 'Permissions');
            assertCan(ctx.person, 'access', 'Permissions', 'View');
            const target = await findTarget(tx, req.params.id);
            const a = await tx.repo(C.directoryAccess).findOne({ person_id: target.person.id });
            return {
              person_id: target.person.id,
              version: a?.version ?? 0,
              scope: a
                ? { lgu: a.lgu, office_ids: a.office_ids, barangay_ids: a.barangay_ids, event_ids: a.event_ids, centre_ids: a.centre_ids }
                : null,
            };
          }),
      );
    else
      app.put(
        '/staff/coordination-access/:id',
        {
          schema: {
            ...common,
            operationId: 'assignCoordinationObjectScope',
            summary: 'Actual Super Admin explicitly assigns supported contact boundaries, never grants actions or center authority',
            body: AccessInput,
            response: { 200: Assignment, ...errors },
          },
        },
        (req) =>
          store.run(async (tx) => {
            const ctx = await coordinationStaff(req, tx);
            assertCan(ctx.actor, 'access', 'Permissions', 'Grant');
            assertCan(ctx.actor, 'access', 'Permissions', 'Revoke');
            if (!ctx.actor.superAdmin || ctx.viewingAs)
              throw new AppError(403, 'SUPER_ADMIN_ONLY', 'Actual Super Admin required for object scope policy');
            const target = await findTarget(tx, req.params.id);
            if (target.profile.super_admin) throw new AppError(403, 'SUPER_ADMIN_IMMUTABLE', 'Super Admin assignment is not editable');
            const { expected_version, ...a } = req.body;
            await validateAccess(tx, a);
            const normalized = {
              ...a,
              office_ids: [...new Set(a.office_ids)].sort(),
              barangay_ids: [...new Set(a.barangay_ids)].sort(),
              event_ids: [...new Set(a.event_ids)].sort(),
              centre_ids: [...new Set(a.centre_ids)].sort(),
            };
            const old = await tx.repo(C.directoryAccess).findOne({ person_id: target.person.id });
            if (old) assertVersion('coordination_access', old, expected_version);
            else if (expected_version !== 0) throw new AppError(409, 'VERSION_CONFLICT', 'No existing scope');
            if (old && Object.entries(normalized).every(([k, v]) => isDeepStrictEqual(old[k as keyof typeof normalized], v))) {
              markNoChange(req);
              return { person_id: target.person.id, version: old.version, scope: normalized };
            }
            const saved = old
              ? await tx.repo(C.directoryAccess).update(old.id, normalized, old.version)
              : await tx.repo(C.directoryAccess).insert({ ...normalized, person_id: target.person.id });
            await appendAudit(tx, req, {
              action: 'coordination.scope_assign',
              entity: 'coordination_access',
              entity_id: saved.id,
              before: old
                ? {
                    person_id: target.person.id,
                    version: old.version,
                    scope: {
                      lgu: old.lgu,
                      office_ids: old.office_ids,
                      barangay_ids: old.barangay_ids,
                      event_ids: old.event_ids,
                      centre_ids: old.centre_ids,
                    },
                  }
                : null,
              after: { person_id: target.person.id, version: saved.version, scope: normalized, outcome: 'applied' },
            });
            // Staff notices (owner, 27 Nov 2026): the person whose contact scope the Super Admin changed hears about it.
            await noticeAccessChanged(tx, {
              user_id: target.user.id,
              by: { user_id: ctx.user.id, role: ctx.actor.role },
              what: `Emergency contacts: ${contactsWords(normalized)}.`,
              key: `coordination-scope:${saved.id}:${saved.version}`,
            });
            return { person_id: target.person.id, version: saved.version, scope: normalized };
          }),
      );
  }
  app.get(
    '/staff/operational-access-catalogue',
    {
      schema: {
        ...base,
        operationId: 'getOperationalAccessCatalogue',
        summary: 'Canonical role/action catalog and actual domain scope contracts; exercise policies confer no authority',
        response: {
          200: z.object({
            tabs: z.array(
              z.object({ key: z.string(), subs: z.array(z.object({ label: z.string(), slug: z.string() })), actions: z.array(z.string()) }),
            ),
            bindings: z.array(
              z.object({ domain: z.string(), item: z.string(), context: z.string(), centre_authority: z.literal('unavailable') }),
            ),
            role_engine: z.literal('existing_roles_and_grants'),
            server_time: z.string(),
          }),
          ...errors,
        },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const ctx = await coordinationStaff(req, tx);
        assertSub(ctx.person, 'access', 'Permissions');
        assertCan(ctx.person, 'access', 'Permissions', 'View');
        await appendAudit(tx, req, { action: 'coordination.catalogue_read', entity: 'access_catalogue', entity_id: null });
        return {
          tabs: TABS.map((t) => ({ key: t.key, subs: t.subs, actions: t.actions })),
          bindings: [
            ['incident', 'Command & response', '/staff/command-context'],
            ['assessment', 'Damage & needs', '/staff/damage-context'],
            ['centre', 'Evacuee monitoring', '/staff/evacuation-context'],
            ['relief', 'Relief & logistics', '/staff/relief-context'],
            ['report', 'Reports & executive', '/staff/disaster-report-context'],
            ['directory', item, '/staff/coordination-context'],
          ].map(([domain, label, context]) => ({
            domain: domain!,
            item: label!,
            context: context!,
            centre_authority: 'unavailable' as const,
          })),
          role_engine: 'existing_roles_and_grants' as const,
          server_time: app.deps.clock.now().toISOString(),
        };
      }),
  );
};
