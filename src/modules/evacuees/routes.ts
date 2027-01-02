import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { noticeOfficeAccess } from '../staff-notices/service.ts';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { C } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { can } from '../access/engine.ts';
import { assertInScope } from '../access/service.ts';
import {
  OfficeAccessItem,
  OfficeAccessPaging,
  addsOffice,
  assertNoGrantToDisabled,
  listOfficeAccess,
  scopeTarget,
  officeAccessList,
} from '../access/office-access.ts';
import { assertVersion } from '../audit/no-change.ts';
import { currentFamily, OPEN_HOMES } from '../residents/households.ts';
import { evacuationFamily, familyRecordFault, NAME_SEARCH_BUDGET, qrFamily, registrations, searchFamilies } from './identity.ts';
import {
  access,
  ownAssistance,
  assistance,
  bundle,
  commandReceipt,
  ownRequests,
  completeAssistance,
  confirmDraft,
  createDraft,
  editDraft,
  FAMILY_LIST_READS,
  item,
  listFamilies,
  listOpenRequests,
  office,
  operate,
  ownBundle,
  ownHistory,
  register,
  requestAssistance,
  scoped,
  transfer,
} from './service.ts';
import {
  OwnAssistance,
  Assistance,
  AssistanceInput,
  AssistanceRequest,
  CommandReceipt,
  OpenAssistanceRequest,
  OwnRequest,
  FamilyDisplay,
  FamilyListQuery,
  Cancel,
  CompleteInput,
  ConfirmInput,
  Draft,
  DraftCreate,
  DraftEdit,
  History,
  MutationResult,
  Operate,
  OwnBundle,
  RegistryInput,
  RequestInput,
  Reserve,
  StaffBundle,
} from './schemas.ts';

const base = { tags: ['sakuna'], security: [{ bearerAuth: [] }] };
const errors = errorResponses(400, 401, 403, 404, 409, 422, 426, 429, 503);
const params = z.object({ id: z.uuid() });
const paging = z.object({ limit: z.coerce.number().int().min(1).max(50).default(25), cursor: z.string().optional() });
const Identity = z.object({
  display: FamilyDisplay,
  family_id: z.uuid(),
  household_id: z.uuid(),
  member_ids: z.array(z.uuid()),
  fingerprint: z.string(),
  identity: z.enum(['verified_account', 'manual_confirmation_required', 'verified_resident_qr']),
  app_sign_in: z.boolean().meta({
    description:
      'False for a family in the household records with no resident app sign-in (added by staff or imported). It can be ' +
      'registered (owner decision, 10 Dec 2026); staff confirm who they are in person, and no app notice reaches them.',
  }),
  registration: z
    .object({ id: z.uuid().nullable(), present_member_ids: z.array(z.uuid()) })
    .nullable()
    .meta({
      description:
        "The family's evacuation registration, or null when it has none yet. `id` is null when an office outside the " +
        "person's evacuation offices registered it. `present_member_ids` are the members checked in at a center now.",
    }),
  arrival_confirmed: z.literal(false),
  admission_authorized: z.literal(false),
});
/** evacuationFamily's codes for a family that cannot be registered as it stands (identity.ts). */
const UNAVAILABLE_IDENTITY = ['EVAC_ACCOUNT_BLOCKED', 'EVAC_IDENTITY_INCONSISTENT'];
export const evacuationRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'private, no-store');
    return payload;
  });
  app.get(
    '/staff/evacuation-offices',
    {
      schema: {
        ...base,
        operationId: 'listScopedEvacuationOffices',
        summary: 'Canonical assigned office labels; assignments confer no actions',
        querystring: paging,
        response: {
          200: z.object({ items: z.array(z.object({ id: z.uuid(), name: z.string() })), next_cursor: z.string().nullable() }),
          ...errors,
        },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const ctx = await access(req, tx);
        const page = await tx.repo(C.offices).list({ ...req.query, ...(ctx.offices ? { in: { id: ctx.offices } } : {}) });
        return { ...page, items: page.items.map((o) => ({ id: o.id, name: o.name })) };
      }),
  );
  app.get(
    '/staff/evacuation-family-identities',
    {
      schema: {
        ...base,
        operationId: 'listScopedEvacuationFamilyIdentities',
        summary: 'Current canonical family picker under registration and office scope; no resident-directory grant',
        querystring: paging.extend({
          office_id: z.uuid(),
          q: z
            .string()
            .trim()
            .max(100)
            .refine((s) => s.length !== 1, 'Type at least 2 letters of the name')
            .optional()
            .meta({
              description:
                'Name search (E2E 11 Dec 2026): at least 2 characters (empty means no search), ignoring case and accents. ' +
                'Matches a family whose family name, head\'s name (also as "Last, First") or any member\'s name contains it. ' +
                `Reads at most ${NAME_SEARCH_BUDGET} of the office's families per request, so a page can hold fewer than limit ` +
                'families, or none, while next_cursor is set: follow next_cursor until it is null to search them all.',
            }),
        }),
        response: {
          200: z.object({
            items: z.array(Identity),
            next_cursor: z.string().nullable(),
            unavailable: z
              .number()
              .int()
              .nonnegative()
              .meta({
                description:
                  'Families on this page left out because they cannot be registered as they stand: a blocked or turned-off ' +
                  'account, or a household record that needs correcting. A family with no resident app sign-in is listed, ' +
                  'with app_sign_in false. GET /staff/evacuation-family-identities/{id} gives the reason for one family.',
              }),
          }),
          ...errors,
        },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const ctx = await access(req, tx, 'Register evacuees');
        office(ctx, req.query.office_id);
        await tx.repo(C.offices).require(req.query.office_id);
        const bars = (await tx.repo(C.barangays).find({})).filter((b) => ctx.person.scope === 'lgu' || ctx.person.scope.includes(b.name));
        const { limit, cursor, q } = req.query;
        const barangayIds = bars.map((b) => b.id);
        const page = q
          ? await searchFamilies(tx, barangayIds, q, limit, cursor)
          : await tx
              .repo(C.families)
              .list({ in: { barangay_id: barangayIds, ...OPEN_HOMES }, limit, cursor })
              .then((p) => ({ families: p.items, next_cursor: p.next_cursor }));
        // E2E 10 Dec 2026: one family whose identity is unavailable made the whole picker answer 403 ("Current resident
        // identity is unavailable"), for every staff member and the Super Admin. Such a family is left out of the page and
        // counted instead; the single-family lookup still gives the reason.
        const items: Array<z.infer<typeof Identity>> = [];
        let unavailable = 0;
        const registered = await registrations(
          tx,
          page.families.map((f) => f.id),
          ctx.offices,
        );
        for (const family of page.families) {
          try {
            items.push({
              ...(await evacuationFamily(tx, family.id)),
              registration: registered.get(family.id) ?? null,
              arrival_confirmed: false,
              admission_authorized: false,
            });
          } catch (e) {
            if (!familyRecordFault(e, UNAVAILABLE_IDENTITY)) throw e; // also a part of the record that is gone (26 Dec 2026)
            unavailable++;
          }
        }
        return { items, next_cursor: page.next_cursor, unavailable };
      }),
  );
  app.get(
    '/staff/evacuation-assistance-commands/:id',
    {
      schema: {
        ...base,
        operationId: 'recoverOwnStaffEvacuationAssistanceCommand',
        summary: 'Actual actor UUID-only receipt; fresh scope/action; no private command payload',
        params,
        response: { 200: CommandReceipt, ...errors },
      },
    },
    (req) => store.read((tx) => commandReceipt(req, tx, req.params.id, false)),
  );
  app.get(
    '/citizen/own-evacuation/assistance-commands/:id',
    {
      schema: {
        ...base,
        operationId: 'recoverOwnEvacuationAssistanceRequestCommand',
        summary: 'Own current family UUID-only request receipt; no replay',
        params,
        response: { 200: CommandReceipt, ...errors },
      },
    },
    (req) => store.read((tx) => commandReceipt(req, tx, req.params.id, true)),
  );
  app.get(
    '/citizen/own-evacuation/assistance-requests',
    {
      schema: {
        ...base,
        operationId: 'listOwnEvacuationAssistanceRequests',
        summary: 'Current owner safe request history before paging; no staff fields',
        querystring: paging,
        response: { 200: z.object({ items: z.array(OwnRequest), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    (req) => store.read((tx) => ownRequests(req, tx, req.query)),
  );
  app.get(
    '/staff/evacuation-context',
    {
      schema: {
        ...base,
        operationId: 'getEvacuationContext',
        summary: 'Current explicit scope and unavailable S05 authority; no capacity or arrival assertion',
        response: {
          200: z.object({
            office_ids: z.array(z.uuid()).nullable(),
            receiving_centre_ids: z.array(z.uuid()).nullable(),
            admission: z.enum(['unavailable', 'test_only']),
            relief: z.literal('unavailable'),
            server_time: z.string(),
          }),
          ...errors,
        },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const ctx = await access(req, tx);
        return {
          office_ids: ctx.offices,
          receiving_centre_ids: ctx.receiving,
          admission: app.deps.evacuationAuthority.kind,
          relief: 'unavailable' as const,
          server_time: app.deps.clock.now().toISOString(),
        };
      }),
  );
  app.get(
    '/staff/evacuation-office-access',
    {
      schema: {
        ...base,
        operationId: 'listEvacuationOfficeAccess',
        summary: 'Actual Super Admin reads current explicit office/receiving-center assignments with versions, and the office catalog',
        querystring: OfficeAccessPaging,
        response: { 200: officeAccessList(OfficeAccessItem.extend({ receiving_centre_ids: z.array(z.uuid()) })), ...errors },
      },
    },
    async (req) =>
      store.read(async (tx) => {
        const { requireStaff } = await import('../access/service.ts');
        const ctx = await requireStaff(req);
        if (!ctx.actor.superAdmin || ctx.viewingAs) throw new AppError(403, 'SUPER_ADMIN_ONLY', 'Actual Super Admin required');
        return listOfficeAccess(tx, C.evacuationAccess, req.query, (r) => ({ receiving_centre_ids: [...r.receiving_centre_ids].sort() }));
      }),
  );
  app.put(
    '/staff/evacuation-office-access/:id',
    {
      schema: {
        ...base,
        operationId: 'assignEvacuationOfficeAccess',
        summary: 'Super Admin only; explicit assignments never grant actions',
        params,
        body: z
          .object({
            expected_version: z.number().int().nonnegative(),
            office_ids: z.array(z.uuid()).max(100),
            receiving_centre_ids: z.array(z.uuid()).max(100),
          })
          .strict(),
        response: { 200: z.object({ id: z.uuid(), version: z.number().int() }), ...errors },
      },
    },
    async (req) =>
      store.run(async (tx) => {
        const { requireStaff } = await import('../access/service.ts');
        const ctx = await requireStaff(req);
        if (!ctx.actor.superAdmin || ctx.viewingAs) throw new AppError(403, 'SUPER_ADMIN_ONLY', 'Actual Super Admin required');
        // Never more for a turned-off account; taking scope away stays allowed.
        const profile = await tx.repo(C.staffProfiles).require(req.params.id);
        const target = await scopeTarget(tx, profile);
        for (const id of req.body.office_ids) await tx.repo(C.offices).require(id);
        const existing = await tx.repo(C.evacuationAccess).findOne({ person_id: profile.person_id });
        if (existing) assertVersion('evacuation_office_access', existing, req.body.expected_version);
        else if (req.body.expected_version !== 0) throw new AppError(409, 'VERSION_CONFLICT', 'No existing access row');
        const data = {
          person_id: profile.person_id,
          office_ids: [...new Set(req.body.office_ids)].sort(),
          receiving_centre_ids: [...new Set(req.body.receiving_centre_ids)].sort(),
        };
        assertNoGrantToDisabled(
          target,
          addsOffice(existing?.office_ids ?? [], data.office_ids) ||
            addsOffice(existing?.receiving_centre_ids ?? [], data.receiving_centre_ids),
        );
        if (
          existing &&
          isDeepStrictEqual(existing.office_ids, data.office_ids) &&
          isDeepStrictEqual(existing.receiving_centre_ids, data.receiving_centre_ids)
        ) {
          const { markNoChange } = await import('../audit/no-change.ts');
          markNoChange(req);
          return { id: existing.id, version: existing.version };
        }
        const result = existing
          ? await tx.repo(C.evacuationAccess).update(existing.id, data, existing.version)
          : await tx.repo(C.evacuationAccess).insert(data);
        const { appendAudit } = await import('../audit/audit.ts');
        await appendAudit(tx, req, { action: 'evacuation.assign_scope', entity: 'evacuation_access', entity_id: result.id, after: data });
        await noticeOfficeAccess(tx, {
          user_id: target.user.id,
          by: { user_id: ctx.user.id, role: ctx.actor.role },
          area: 'Evacuees',
          before: existing?.office_ids ?? [],
          after: data.office_ids,
          ...(isDeepStrictEqual(existing?.receiving_centre_ids ?? [], data.receiving_centre_ids)
            ? {}
            : { also: `Receiving centers: ${data.receiving_centre_ids.length}.` }),
          key: `evacuation-offices:${result.id}:${result.version}`,
        });
        return { id: result.id, version: result.version };
      }),
  );
  app.get(
    '/staff/evacuation-family-identities/:id',
    {
      schema: {
        ...base,
        operationId: 'lookupEvacuationFamilyIdentity',
        summary: 'Canonical current scoped identity only; never admission',
        params,
        querystring: z.object({ office_id: z.uuid() }),
        response: { 200: Identity, ...errors },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const ctx = await access(req, tx, 'Register evacuees');
        office(ctx, req.query.office_id);
        await tx.repo(C.offices).require(req.query.office_id);
        // A family QR that a phone saved before the households were combined opens the family its people are in now.
        const family = (await currentFamily(tx, req.params.id)) ?? (await tx.repo(C.families).require(req.params.id));
        const b = await tx.repo(C.barangays).require(family.barangay_id);
        assertInScope(ctx.person, 'sakuna', b.name);
        return {
          ...(await evacuationFamily(tx, family.id)),
          registration: (await registrations(tx, [family.id], ctx.offices)).get(family.id) ?? null,
          arrival_confirmed: false as const,
          admission_authorized: false as const,
        };
      }),
  );
  app.post(
    '/staff/evacuation-qr-lookup',
    {
      schema: {
        ...base,
        operationId: 'lookupEvacuationResidentQr',
        summary: 'Current scoped Resident ID lookup; demo QR unavailable; no arrival side effect',
        body: z.object({ token: z.string().min(1).max(4000), office_id: z.uuid() }).strict(),
        response: { 200: Identity, ...errors },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const ctx = await access(req, tx, 'Register evacuees');
        office(ctx, req.body.office_id);
        const result = await qrFamily(tx, app.deps.idSigner, req.body.token, app.deps.clock.now(), app.config.ID_QR_APPROVED);
        const b = await tx.repo(C.barangays).require(result.barangay_id);
        assertInScope(ctx.person, 'sakuna', b.name);
        const { appendAudit } = await import('../audit/audit.ts');
        await appendAudit(tx, req, {
          action: 'evacuation.identity_lookup',
          entity: 'family',
          entity_id: result.family_id,
          after: { arrival_confirmed: false },
        });
        return { ...result, registration: (await registrations(tx, [result.family_id], ctx.offices)).get(result.family_id) ?? null };
      }),
  );
  app.post(
    '/staff/evacuation-families',
    {
      schema: {
        ...base,
        operationId: 'registerEvacuationFamilyIdentity',
        summary: 'Registry only, not physical arrival; actor UUID retry-safe',
        body: RegistryInput,
        response: { 200: MutationResult, ...errors },
      },
    },
    (req) => store.run((tx) => register(req, tx, req.body)),
  );
  app.get(
    '/staff/evacuation-families',
    {
      schema: {
        ...base,
        operationId: 'listScopedEvacuationFamilies',
        summary: 'Registered families in current and recorded scope, oldest first, filtered before the page; no limit on their number',
        description:
          'A page holds `limit` families unless the list ends: `next_cursor` is null only at the end, whatever the size of the list. One request reads at most ' +
          `${FAMILY_LIST_READS} families, so with a filter that few of them match a page can hold fewer, or none, with \`next_cursor\` set: follow it to go on. ` +
          'Keep the filters the same while following a cursor. A family whose household record needs correcting is listed with `family_check`.',
        querystring: FamilyListQuery,
        response: { 200: z.object({ items: z.array(StaffBundle), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    (req) => store.read((tx) => listFamilies(req, tx, req.query)),
  );
  app.get(
    '/staff/evacuation-families/:id',
    {
      schema: {
        ...base,
        operationId: 'getScopedEvacuationFamily',
        summary: 'Fresh current scope and field permission checked',
        params,
        response: { 200: StaffBundle, ...errors },
      },
    },
    (req) => store.read(async (tx) => bundle(req, tx, (await scoped(req, tx, req.params.id)).row)),
  );
  app.get(
    '/staff/evacuation-families/:id/history',
    {
      schema: {
        ...base,
        operationId: 'getScopedEvacuationHistory',
        summary: 'Immutable original aggregate history; current full scope before pagination',
        params,
        querystring: paging,
        response: { 200: z.object({ items: z.array(History), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    (req) =>
      store.read(async (tx) => {
        await scoped(req, tx, req.params.id);
        return tx.repo(C.evacuationHistory).list({ ...req.query, where: { aggregate_id: req.params.id } });
      }),
  );
  app.post(
    '/staff/evacuation-families/:id/drafts',
    {
      schema: {
        ...base,
        operationId: 'createEvacuationDraft',
        summary: 'Own durable selected-member draft; no placement or occupancy side effect',
        params,
        body: DraftCreate,
        response: { 200: Draft, ...errors },
      },
    },
    (req) => store.run((tx) => createDraft(req, tx, req.params.id, req.body)),
  );
  app.get(
    '/staff/evacuation-drafts/:id',
    {
      schema: {
        ...base,
        operationId: 'getOwnEvacuationDraft',
        summary: 'Own current scoped draft only',
        params,
        response: { 200: Draft, ...errors },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const draft = await tx.repo(C.evacuationDrafts).require(req.params.id);
        const { ctx } = await scoped(req, tx, draft.aggregate_id, draft.purpose === 'receipt' ? 'Receive evacuation' : 'Manage evacuation');
        if (draft.actor_user_id !== ctx.user.id) throw new AppError(404, 'NOT_FOUND', 'No own draft');
        return draft;
      }),
  );
  app.put(
    '/staff/evacuation-drafts/:id',
    {
      schema: {
        ...base,
        operationId: 'editOwnEvacuationDraft',
        summary: 'Selection edit/revert increments revision and clears confirmation',
        params,
        body: DraftEdit,
        response: { 200: Draft, ...errors },
      },
    },
    (req) => store.run((tx) => editDraft(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/evacuation-drafts/:id/confirm',
    {
      schema: {
        ...base,
        operationId: 'attestEvacuationPhysicalEvent',
        summary: 'Actual authenticated staff physical attestation, not QR arrival inference; expires after120seconds',
        params,
        body: ConfirmInput,
        response: { 200: Draft, ...errors },
      },
    },
    (req) => store.run((tx) => confirmDraft(req, tx, req.params.id, req.body)),
  );
  for (const action of ['arrive', 'depart', 'receive', 'checkout'] as const)
    app.post(
      `/staff/evacuation-families/:id/${action}`,
      {
        schema: {
          ...base,
          operationId: `evacuation_${action}`,
          summary: 'Atomic UUID/version/confirmation/authority transaction; unavailable S05 returns503 without changes',
          params,
          body: Operate,
          response: { 200: MutationResult, ...errors },
        },
      },
      (req) => store.run((tx) => operate(req, tx, req.params.id, action, req.body)),
    );
  app.post(
    '/staff/evacuation-families/:id/transfers',
    {
      schema: {
        ...base,
        operationId: 'reserveEvacuationTransfer',
        summary: 'Destination reservation only; never receiving arrival',
        params,
        body: Reserve,
        response: { 200: MutationResult, ...errors },
      },
    },
    (req) => store.run((tx) => transfer(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/evacuation-families/:id/cancel-transfer',
    {
      schema: {
        ...base,
        operationId: 'cancelReservedEvacuationTransfer',
        summary: 'Before departure only; no fabricated return',
        params,
        body: Cancel,
        response: { 200: MutationResult, ...errors },
      },
    },
    (req) => store.run((tx) => transfer(req, tx, req.params.id, req.body, true)),
  );
  app.post(
    '/staff/evacuation-families/:id/assistance',
    {
      schema: {
        ...base,
        operationId: 'recordEvacuationAssistance',
        summary: 'Performed provider/time/follow-up; explicit unavailable relief linkage',
        params,
        body: AssistanceInput,
        response: { 200: Assistance, ...errors },
      },
    },
    (req) => store.run((tx) => assistance(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/evacuation-assistance/:id/complete',
    {
      schema: {
        ...base,
        operationId: 'completeEvacuationAssistanceFollowup',
        summary: 'Versioned durable follow-up completion; no relief delivery inference',
        params,
        body: CompleteInput,
        response: { 200: Assistance, ...errors },
      },
    },
    (req) => store.run((tx) => completeAssistance(req, tx, req.params.id, req.body)),
  );
  app.get(
    '/staff/evacuation-families/:id/assistance',
    {
      schema: {
        ...base,
        operationId: 'listScopedEvacuationAssistance',
        summary: 'Current scope and private needs field grant before paging',
        params,
        querystring: paging,
        response: { 200: z.object({ items: z.array(Assistance), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const { ctx } = await scoped(req, tx, req.params.id);
        const page = await tx.repo(C.evacuationAssistance).list({ ...req.query, where: { aggregate_id: req.params.id } });
        return {
          ...page,
          items: page.items.map((r) => (can(ctx.person, 'sakuna', item, 'View evacuee needs') ? r : { ...r, private_note: '' })),
        };
      }),
  );
  app.get(
    '/staff/evacuation-families/:id/assistance-requests',
    {
      schema: {
        ...base,
        operationId: 'listScopedEvacuationAssistanceRequests',
        summary: 'Resident requests grant no staff transaction authority',
        params,
        querystring: paging,
        response: { 200: z.object({ items: z.array(AssistanceRequest), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    (req) =>
      store.read(async (tx) => {
        await scoped(req, tx, req.params.id);
        return tx.repo(C.evacuationRequests).list({ ...req.query, where: { aggregate_id: req.params.id } });
      }),
  );
  app.get(
    '/staff/evacuation-assistance-requests',
    {
      schema: {
        ...base,
        operationId: 'listOpenEvacuationAssistanceRequests',
        summary: 'Help asked in the app and not answered yet, oldest first, of the families this person can open',
        description:
          'A request leaves this list once help was given to its family (`occurred_at` of `POST /staff/evacuation-families/{id}/assistance`) ' +
          'in or after the minute it was sent, and recorded after it was sent. It also leaves 3 days after the last check-out of a family that went home after asking, and ' +
          'is back when the family returns; nothing is closed. A page holds `limit` requests unless the list ends. One call reads at most ' +
          `${FAMILY_LIST_READS} requests, the answered ones too, so a page can hold fewer, or none, with \`next_cursor\` set: follow it to go on.`,
        querystring: paging,
        response: { 200: z.object({ items: z.array(OpenAssistanceRequest), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    (req) => store.read((tx) => listOpenRequests(req, tx, req.query)),
  );
  app.get(
    '/staff/evacuation-assistance/:id/history',
    {
      schema: {
        ...base,
        operationId: 'getEvacuationAssistanceHistory',
        summary: 'Original follow-up history under current field/scope permissions',
        params,
        querystring: paging,
        response: {
          200: z.object({
            items: z.array(z.object({ id: z.uuid(), version: z.number().int(), created_at: z.string(), snapshot: Assistance })),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const assistance = await tx.repo(C.evacuationAssistance).require(req.params.id);
        const { ctx } = await scoped(req, tx, assistance.aggregate_id);
        const page = await tx.repo(C.evacuationAssistanceHistory).list({ ...req.query, where: { assistance_id: assistance.id } });
        return {
          ...page,
          items: page.items.map((h) => ({
            ...h,
            snapshot: can(ctx.person, 'sakuna', item, 'View evacuee needs') ? h.snapshot : { ...h.snapshot, private_note: '' },
          })),
        };
      }),
  );
  app.get(
    '/citizen/own-evacuation/assistance',
    {
      schema: {
        ...base,
        operationId: 'getOwnFamilyEvacuationAssistance',
        summary: 'Independent current own safe assistance; no physical placement or admission dependency',
        response: { 200: OwnAssistance, ...errors },
      },
    },
    (req) => store.read((tx) => ownAssistance(req, tx)),
  );
  app.get(
    '/citizen/own-evacuation',
    {
      schema: {
        ...base,
        operationId: 'getOwnFamilyEvacuation',
        summary: 'Current own family only; allowlisted projection excludes private needs/notes/other residents',
        response: { 200: OwnBundle, ...errors },
      },
    },
    (req) => store.read((tx) => ownBundle(req, tx)),
  );
  app.get(
    '/citizen/own-evacuation/history',
    {
      schema: {
        ...base,
        operationId: 'getOwnFamilyEvacuationHistory',
        summary: 'Own current canonical members only; private staff events/actors and removed members withheld',
        querystring: paging,
        response: {
          200: z.object({
            items: z.array(z.object({ version: z.number().int(), at: z.string(), member_states: OwnBundle.shape.member_states })),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    (req) => store.read((tx) => ownHistory(req, tx, req.query)),
  );
  app.post(
    '/citizen/own-evacuation/assistance-requests',
    {
      schema: {
        ...base,
        operationId: 'requestOwnEvacuationAssistance',
        summary: 'Own family assistance request only, rate bound and UUID retry-safe',
        body: RequestInput,
        response: { 200: AssistanceRequest, ...errors },
      },
    },
    (req) => store.run((tx) => requestAssistance(req, tx, req.body)),
  );
};
