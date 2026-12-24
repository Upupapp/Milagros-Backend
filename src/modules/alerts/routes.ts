import { isDeepStrictEqual } from 'node:util';
import { noticeOfficeAccess } from '../staff-notices/service.ts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { scanPage } from '../../lib/pagination.ts';
import { cursorAfter } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { assertCan, assertInScope, requireStaff, staffGuard } from '../access/service.ts';
import {
  OfficeAccessItem,
  OfficeAccessPaging,
  addsOffice,
  assertNoGrantToDisabled,
  assignmentTarget,
  listOfficeAccess,
  officeAccessList,
  officeAccessReadGuard,
} from '../access/office-access.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import {
  access,
  communityScope,
  guard,
  officeAllowed,
  scoped,
  snapshotScope,
  visibleCommunityIds,
  visiblePage,
  withheldReason,
} from './access.ts';
import {
  adopt,
  bundle,
  completeFollowup,
  create,
  mutate,
  notificationRead,
  ownerChoices,
  ownerReference,
  publicDto,
  publicRead,
} from './service.ts';
import { receipt, send, smsNeeds } from './delivery.ts';
import { writeCommunity, writeMembership } from './targeting.ts';
import { listMembers, memberCounts, searchCandidates } from './members.ts';
import {
  Alert,
  Audience,
  Bundle,
  Candidate,
  Community,
  CommunityData,
  Create,
  Decision,
  Adopt,
  Publish,
  Delivery,
  Edit,
  Followup,
  FollowupInput,
  History,
  Key,
  Member,
  Membership,
  OutreachInput,
  Provenance,
  Public,
  Review,
  Send,
  Supersede,
} from './schemas.ts';
import { assertWithin } from '../../lib/row-limits.ts';
import { displayName } from '../../lib/format-name.ts';
const base = { tags: ['sakuna'], security: [{ bearerAuth: [] }] };
const errors = errorResponses(400, 401, 403, 404, 409, 503);
const params = z.object({ id: z.uuid() });
const paging = { limit: z.coerce.number().int().min(1).max(50).default(25), cursor: z.string().optional() };
/** Rows one request of a list checked row by row reads at most; past it the page ends there, with a next one. */
const SCAN_BUDGET = 5000;
export const alertRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;
  app.get(
    '/staff/alert-context',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getAlertContext',
        summary: 'Canonical advisory scope and honest provider dependency',
        response: {
          200: z.object({
            offices: z.array(z.object({ id: z.uuid(), name: z.string() })),
            barangays: z.array(z.object({ id: z.uuid(), name: z.string() })),
            provider: z.enum(['unavailable', 'sandbox', 'semaphore', 'firebase-twilio']).meta({
              description:
                'BE-17: `semaphore` (Semaphore) and `firebase-twilio` (the Firebase Send Messages with Twilio extension) send the SMS channel only (push is not sent from the send form; it follows publication). `sandbox` is the test exercise transport; `unavailable` refuses sending.',
            }),
            server_time: z.string(),
            notice: z.string(),
            withheld_reason: z.enum(['ALERT_OFFICE_UNASSIGNED']).nullable().meta({
              description:
                'BE-14: why this may hold nothing for you. ALERT_OFFICE_UNASSIGNED: no advisory office is assigned to you (PUT /staff/alert-office-access/{personId}, Access control), so no advisory, office or community is in your scope; null otherwise (the Super Admin sees every office).',
            }),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const ctx = await access(req, store);
      const offices = await store.repo(C.offices).find(ctx.offices ? { in: { id: ctx.offices } } : {});
      const barangays = (await store.repo(C.barangays).find({})).filter(
        (b) => ctx.person.scope === 'lgu' || ctx.person.scope.includes(b.name),
      );
      return {
        withheld_reason: withheldReason(ctx.offices),
        offices,
        barangays,
        provider: app.deps.alertTransport.kind,
        server_time: app.deps.clock.now().toISOString(),
        notice:
          'Communities and memberships from the registry are separate from free-text purok. No complete population or delivery is assumed.',
      };
    },
  );
  app.get(
    '/staff/alert-followup-owners',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listAlertFollowupOwners',
        summary: 'Staff who may own a follow-up for this community, by name; no contacts/directory',
        description:
          'E2E 10 Dec 2026: for the follow-up form, so the owner is chosen rather than typed. Exactly the people POST /staff/alert-advisories/{id}/followup accepts as owner_person_id for this community (and GET /staff/alert-followup-owners/{personId} resolves): an enabled staff account with the community’s advisory office (a Super Admin needs none), its barangay in scope, and Advisories & alerts with View. Sorted by display_name. Needs Manage advisory followup for the community, as the lookup does.',
        querystring: z.object({ community_id: z.uuid() }),
        response: {
          200: z.object({ items: z.array(z.object({ person_id: z.string(), display_name: z.string() })) }),
          ...errors,
        },
      },
    },
    (req) => store.read((tx) => ownerChoices(req, tx, req.query.community_id)),
  );
  app.get(
    '/staff/alert-followup-owners/:personId',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'resolveAlertFollowupOwner',
        summary: 'Minimal canonical staff name under current office/community authority; no contacts/directory',
        params: z.object({ personId: z.string().min(1) }),
        querystring: z.object({ community_id: z.uuid() }),
        response: {
          200: z.object({ person_id: z.string(), display_name: z.string(), office_id: z.uuid(), community_id: z.uuid() }),
          ...errors,
        },
      },
    },
    (req) => ownerReference(req, store, req.params.personId, req.query.community_id),
  );
  app.get(
    '/staff/alert-target-accounts/:userId',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'resolveAlertTargetAccount',
        summary: 'Minimal registered identity for an explicitly authorized community; no contacts or residency verification inference',
        params: z.object({ userId: z.uuid() }),
        querystring: z.object({ community_id: z.uuid() }),
        response: {
          200: z.object({
            user_id: z.uuid(),
            account_id: z.uuid(),
            display_name: z.string(),
            barangay_id: z.uuid(),
            registered: z.literal(true),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const { community } = await communityScope(req, store, req.query.community_id, 'Manage advisory targeting');
      const user = await store.repo(C.users).require(req.params.userId);
      const a = await store.repo(C.residentAccounts).findOne({ user_id: user.id });
      if (!a || user.kind !== 'citizen' || user.disabled_at || a.blocked || a.barangay_id !== community.barangay_id)
        throw new AppError(404, 'NOT_FOUND', "There is no active resident account in this community's barangay.");
      return {
        user_id: user.id,
        account_id: a.id,
        display_name: displayName(a),
        barangay_id: a.barangay_id,
        registered: true as const,
      };
    },
  );
  app.get(
    '/staff/alert-office-access',
    {
      preHandler: staffGuard(officeAccessReadGuard),
      schema: {
        ...base,
        operationId: 'listAlertOfficeAccess',
        summary: 'Current explicit advisory office assignments with versions, and the office catalog; never grants actions',
        querystring: OfficeAccessPaging,
        response: { 200: officeAccessList(OfficeAccessItem), ...errors },
      },
    },
    async (req) => listOfficeAccess(store, C.alertAccess, req.query, () => ({})),
  );
  app.put(
    '/staff/alert-office-access/:personId',
    {
      preHandler: staffGuard({ tab: 'access', sub: 'Permissions', item: 'Permissions', action: 'Grant' }),
      schema: {
        ...base,
        operationId: 'setAlertOfficeAccess',
        summary: 'Explicit advisory office assignment without automatic grants',
        params: z.object({ personId: z.string().min(1) }),
        body: z.object({ expected_version: z.number().int().min(0), office_ids: z.array(z.uuid()).max(27) }).strict(),
        response: { 200: z.object({ person_id: z.string(), office_ids: z.array(z.uuid()), version: z.number().int() }), ...errors },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const ctx = await requireStaff(req);
        assertCan(ctx.person, 'access', 'Permissions', 'Revoke');
        const t = await assignmentTarget(tx, ctx, req.params.personId);
        const ids = [...new Set(req.body.office_ids)].sort();
        if (ids.length !== req.body.office_ids.length) throw new AppError(400, 'DUPLICATE_OFFICE', 'Choose unique offices');
        for (const id of ids) await tx.repo(C.offices).require(id);
        const old = await tx.repo(C.alertAccess).findOne({ person_id: req.params.personId });
        if (old) assertVersion('alert_office_access', old, req.body.expected_version);
        else if (req.body.expected_version !== 0) throw new AppError(409, 'VERSION_CONFLICT', 'Initial office version must be0');
        assertNoGrantToDisabled(t, addsOffice(old?.office_ids ?? [], ids));
        if (old && isDeepStrictEqual(old.office_ids, ids)) {
          markNoChange(req);
          return old;
        }
        const saved = old
          ? await tx.repo(C.alertAccess).update(old.id, { office_ids: ids }, old.version)
          : await tx.repo(C.alertAccess).insert({ person_id: req.params.personId, office_ids: ids });
        await appendAudit(tx, req, {
          action: 'alert.office_access',
          entity: 'alert_office_access',
          entity_id: saved.id,
          before: old,
          after: saved,
        });
        await noticeOfficeAccess(tx, {
          user_id: t.user.id,
          by: { user_id: ctx.user.id, role: ctx.actor.role },
          area: 'Advisories & alerts',
          before: old?.office_ids ?? [],
          after: ids,
          key: `alert-offices:${saved.id}:${saved.version}`,
        });
        return saved;
      }),
  );
  app.get(
    '/staff/alert-communities',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listAlertCommunities',
        summary: 'Canonical communities, current office/barangay scope before paging',
        querystring: z.object(paging),
        response: {
          200: z.object({
            items: z.array(
              Community.extend({ member_count: z.number().int().meta({ description: 'BE-16: active memberships in this community' }) }),
            ),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const ctx = await access(req, store);
      const bs = (await store.repo(C.barangays).find({})).filter((b) => ctx.person.scope === 'lgu' || ctx.person.scope.includes(b.name));
      const page = await store
        .repo(C.alertCommunities)
        .list({ ...req.query, in: { barangay_id: bs.map((b) => b.id), ...(ctx.offices ? { office_id: ctx.offices } : {}) } });
      return { ...page, items: await memberCounts(store, page.items) };
    },
  );
  app.get(
    '/staff/alert-communities/:id/members',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listAlertCommunityMembers',
        summary: 'BE-16: active members of one scoped community, with the total; minimal identity, no contacts',
        params,
        querystring: z.object(paging),
        response: { 200: z.object({ items: z.array(Member), next_cursor: z.string().nullable(), total: z.number().int() }), ...errors },
      },
    },
    (req) => listMembers(req, store, req.params.id, req.query),
  );
  app.get(
    '/staff/alert-communities/:id/candidates',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'searchAlertCommunityCandidates',
        summary:
          "BE-16: registered residents of the community's barangay whose name or resident number contains q (at most 20), with any membership they hold",
        params,
        querystring: z.object({ q: z.string().max(100) }),
        response: { 200: z.object({ items: z.array(Candidate) }), ...errors },
      },
    },
    (req) => searchCandidates(req, store, req.params.id, req.query.q),
  );
  app.post(
    '/staff/alert-communities',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'createAlertCommunity',
        summary: 'Sourced canonical community, no geometry inferred',
        body: z.object({ client_uuid: z.uuid(), data: CommunityData }).strict(),
        response: { 201: Community, ...errors },
      },
    },
    async (req, reply) => reply.code(201).send(await store.run((tx) => writeCommunity(req, tx, null, req.body))),
  );
  app.get(
    '/staff/alert-communities/:id',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getAlertCommunity',
        summary: 'Scoped canonical community and source version',
        params,
        response: { 200: Community, ...errors },
      },
    },
    async (req) => (await communityScope(req, store, req.params.id)).community,
  );
  app.patch(
    '/staff/alert-communities/:id',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'editAlertCommunity',
        summary: 'Versioned source/community edit; previous approvals become inapplicable',
        params,
        body: Key.extend({ data: CommunityData }).strict(),
        response: { 200: Community, ...errors },
      },
    },
    (req) => store.run((tx) => writeCommunity(req, tx, req.params.id, req.body)),
  );
  // BE-21 (owner, 18 Nov 2026, "Allow overlapping groups"): a membership is per (community, resident). These two are the routes for it.
  const memberParams = z.object({ id: z.uuid(), userId: z.uuid() });
  app.put(
    '/staff/alert-communities/:id/members/:userId',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'setAlertCommunityMember',
        summary:
          "BE-21: add, renew or remove (active false) one resident's membership of this community; their other communities are not touched",
        params: memberParams,
        body: z
          .object({
            client_uuid: z.uuid(),
            expected_version: z.number().int().min(0).meta({
              description:
                "This community's membership version for the resident (`membership.version` from the candidates search, or `version` from the members list); 0 when they were never in it.",
            }),
            provenance: Provenance,
            active: z.boolean(),
          })
          .strict(),
        response: { 200: Membership, ...errors },
      },
    },
    (req) => store.run((tx) => writeMembership(req, tx, req.params.userId, { ...req.body, community_id: req.params.id })),
  );
  app.get(
    '/staff/alert-communities/:id/members/:userId',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getAlertCommunityMember',
        summary: "BE-21: one resident's membership of this community (active or removed); minimal, no recipient contacts",
        params: memberParams,
        response: { 200: Membership, ...errors },
      },
    },
    async (req) => {
      const { community } = await communityScope(req, store, req.params.id, 'Manage advisory targeting');
      const m = await store.repo(C.alertMemberships).findOne({ community_id: community.id, user_id: req.params.userId });
      if (!m) throw new AppError(404, 'NOT_FOUND', 'No sourced membership');
      return m;
    },
  );
  app.put(
    '/staff/alert-memberships/:userId',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        deprecated: true,
        operationId: 'setAlertMembership',
        summary:
          "Deprecated (BE-21): use PUT /staff/alert-communities/{id}/members/{userId}. Sets the membership of the community in the body only, with that membership's version; it no longer moves the resident out of other communities",
        params: z.object({ userId: z.uuid() }),
        body: z
          .object({
            client_uuid: z.uuid(),
            expected_version: z.number().int().min(0),
            community_id: z.uuid(),
            provenance: Provenance,
            active: z.boolean(),
          })
          .strict(),
        response: { 200: Membership, ...errors },
      },
    },
    (req) => store.run((tx) => writeMembership(req, tx, req.params.userId, req.body)),
  );
  app.get(
    '/staff/alert-memberships/:userId',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        deprecated: true,
        operationId: 'getAlertMembership',
        summary:
          "Deprecated (BE-21): use GET /staff/alert-communities/{id}/members/{userId}. The resident's most recently changed membership among the communities in your scope",
        params: z.object({ userId: z.uuid() }),
        response: { 200: Membership, ...errors },
      },
    },
    async (req) => {
      const held = (await store.repo(C.alertMemberships).find({ where: { user_id: req.params.userId } })).sort((a, b) =>
        b.updated_at.localeCompare(a.updated_at),
      );
      if (!held.length) throw new AppError(404, 'NOT_FOUND', 'No sourced membership');
      let refused: unknown;
      for (const m of held) {
        try {
          await communityScope(req, store, m.community_id, 'Manage advisory targeting');
          return m;
        } catch (error) {
          if (!(error instanceof AppError && error.statusCode === 403)) throw error;
          refused ??= error;
        }
      }
      throw refused;
    },
  );
  app.get(
    '/staff/alert-targeting-history/:kind/:id',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listAlertTargetingHistory',
        summary: 'Immutable source checks under current and historical office/barangay scope',
        params: z.object({ kind: z.enum(['community', 'membership']), id: z.uuid() }),
        querystring: z.object(paging),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.uuid(),
                version: z.number().int(),
                created_at: z.string(),
                updated_at: z.string(),
                target_id: z.uuid(),
                kind: z.enum(['community', 'membership']),
                office_id: z.uuid(),
                barangay_id: z.uuid(),
                actor_user_id: z.string(),
                acting_person_id: z.string(),
                recorded_at: z.string(),
                snapshot: z.union([Community, Membership]),
              }),
            ),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const communityId =
        req.params.kind === 'community' ? req.params.id : (await store.repo(C.alertMemberships).require(req.params.id)).community_id;
      const { ctx } = await communityScope(req, store, communityId, 'Manage advisory targeting');
      const bs = (await store.repo(C.barangays).find({})).filter((b) => ctx.person.scope === 'lgu' || ctx.person.scope.includes(b.name));
      return store.repo(C.alertTargetHistory).list({
        ...req.query,
        where: { kind: req.params.kind, target_id: req.params.id },
        in: { barangay_id: bs.map((b) => b.id), ...(ctx.offices ? { office_id: ctx.offices } : {}) },
      });
    },
  );
  app.post(
    '/staff/alert-advisories',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'createAlertAdvisory',
        summary: 'Canonical private advisory draft with explicit source/action/audience',
        body: Create,
        response: { 201: Bundle, ...errors },
      },
    },
    async (req, reply) => reply.code(201).send(await store.run((tx) => create(req, tx, req.body))),
  );
  app.get(
    '/staff/alert-advisories',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listAlertAdvisories',
        summary: 'Full authorized advisory scope/filter before cursor pagination',
        querystring: z.object({
          ...paging,
          state: Alert.shape.state.optional(),
          office_id: z.uuid().optional(),
          level: z.enum(['info', 'warning', 'danger']).optional(),
        }),
        response: {
          200: z.object({
            items: z.array(Alert),
            next_cursor: z.string().nullable(),
            withheld_reason: z.enum(['ALERT_OFFICE_UNASSIGNED']).nullable().meta({
              description:
                'BE-14: why this may hold nothing for you. ALERT_OFFICE_UNASSIGNED: no advisory office is assigned to you (PUT /staff/alert-office-access/{personId}, Access control), so no advisory, office or community is in your scope; null otherwise (the Super Admin sees every office).',
            }),
          }),
          ...errors,
        },
      },
    },
    (req) => store.read((tx) => visiblePage(req, tx, req.query)),
  );
  app.get(
    '/staff/alert-advisories/:id',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getAlertAdvisory',
        summary: 'Current source/content approval and separate outreach recovery',
        params,
        response: { 200: Bundle, ...errors },
      },
    },
    async (req) => bundle(req, store, (await scoped(req, store, req.params.id)).advisory),
  );
  app.get(
    '/staff/alert-advisories/:id/audience',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getAlertAudience',
        summary: 'Known registered eligibility, unresolved membership, channel gaps and the texts a send needs; no delivery assertion',
        params,
        response: { 200: Audience, ...errors },
      },
    },
    async (req) => {
      const { advisory } = await scoped(req, store, req.params.id);
      return { ...(await bundle(req, store, advisory)).audience, sms: await smsNeeds(app.deps, store, advisory) };
    },
  );
  app.patch(
    '/staff/alert-advisories/:id',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'editAlertAdvisory',
        summary: 'Content/audience/validity/channel edits invalidate review and approval',
        params,
        body: Edit,
        response: { 200: Bundle, ...errors },
      },
    },
    (req) => store.run((tx) => mutate(req, tx, req.params.id, 'edit', req.body)),
  );
  for (const [action, body] of [
    ['review', Review],
    ['approve', Review],
    ['publish', Publish],
    ['withdraw', Decision],
    ['supersede', Supersede],
    ['outreach', OutreachInput],
    ['followup', FollowupInput],
  ] as const)
    app.post(
      `/staff/alert-advisories/:id/${action}`,
      {
        preHandler: staffGuard(guard),
        schema: {
          ...base,
          operationId: `${action}AlertAdvisory`,
          summary: `Explicit scoped advisory ${action}; record version and content applicability remain separate`,
          params,
          body,
          response: { 200: Bundle, ...errors },
        },
      },
      (req) => store.run((tx) => mutate(req, tx, req.params.id, action, req.body as never)),
    );
  app.get(
    '/staff/alert-advisories/:id/history',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listAlertHistory',
        summary: 'Current and historical full scope enforced before history pagination',
        params,
        querystring: z.object(paging),
        response: {
          200: z.object({ items: z.array(History), next_cursor: z.string().nullable(), withheld_scopes: z.boolean() }),
          ...errors,
        },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const { ctx } = await scoped(req, tx, req.params.id);
        const rows = await tx.repo(C.alertHistory).find({ where: { advisory_id: req.params.id }, limit: 1001 });
        assertWithin(rows.length, 1000, 'advisory history records', { message: 'Local history scope limit1000 reached' });
        const ids: string[] = [];
        for (const h of rows) {
          try {
            await snapshotScope(ctx, tx, h.snapshot);
            ids.push(h.id);
          } catch (error) {
            if (!(error instanceof AppError && error.statusCode === 403)) throw error;
          }
        }
        const page = await tx.repo(C.alertHistory).list({ ...req.query, where: { advisory_id: req.params.id }, in: { id: ids } });
        return { ...page, withheld_scopes: ids.length !== rows.length };
      }),
  );
  app.get(
    '/staff/alert-advisories/:id/followups',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listAlertFollowups',
        summary: 'Private accountable coverage follow-up, scope before pagination',
        params,
        querystring: z.object(paging),
        response: { 200: z.object({ items: z.array(Followup), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    async (req) => {
      await scoped(req, store, req.params.id);
      return store
        .repo(C.alertFollowups)
        .list({ ...req.query, where: { advisory_id: req.params.id }, in: { community_id: await visibleCommunityIds(req, store) } });
    },
  );
  app.post(
    '/staff/alert-followups/:id/complete',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'completeAlertFollowup',
        summary: 'Sourced explicit task completion, not provider receipt or coverage override',
        params,
        body: Key.extend({ advisory_expected_version: z.number().int().min(1), source: z.string().trim().min(1).max(2000) }).strict(),
        response: { 200: Followup, ...errors },
      },
    },
    (req) => store.run((tx) => completeFollowup(req, tx, req.params.id, req.body)),
  );
  app.get(
    '/staff/alert-followups/:id/history',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listAlertFollowupHistory',
        summary: 'Immutable private task lifecycle and original evidence',
        params,
        querystring: z.object(paging),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.uuid(),
                version: z.number().int(),
                created_at: z.string(),
                updated_at: z.string(),
                followup_id: z.uuid(),
                advisory_id: z.uuid(),
                recorded_at: z.string(),
                actor_user_id: z.string(),
                acting_person_id: z.string(),
                snapshot: Followup,
              }),
            ),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const f = await store.repo(C.alertFollowups).require(req.params.id);
      await scoped(req, store, f.advisory_id);
      await communityScope(req, store, f.community_id);
      return store.repo(C.alertFollowupHistory).list({ ...req.query, where: { followup_id: f.id } });
    },
  );
  const deliveryResult = z.object({
    advisory_version: z.number().int(),
    queued_count: z.number().int().meta({ description: 'How many messages this send queued (`deliveries` names the first 200 at most)' }),
    over_daily_limit_count: z.number().int().meta({
      description:
        'How many of them the daily SMS limit is expected to stop today. They fail with SMS_DAILY_CAP_REACHED, and sending the advisory again another day takes them all up',
    }),
    deliveries: z.array(Delivery).meta({ description: 'The first messages queued, 200 at most. Read GET …/deliveries for all of them' }),
    skipped: z.record(z.string(), z.number().int()),
  });
  app.post(
    '/staff/alert-advisories/:id/send',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'sendAlertAdvisory',
        summary: 'Explicit sandbox send only; default unavailable503 is not queued/sent success',
        params,
        body: Send,
        response: { 200: deliveryResult, ...errors },
      },
    },
    (req) => store.run((tx) => send(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/alert-advisories/:id/retry',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'retryFailedAlertAttempts',
        summary: 'Retry only explicit safe failed attempts, never unknown/accepted/delivered',
        params,
        body: Send.extend({ delivery_ids: z.array(z.uuid()).min(1).max(100) }).strict(),
        response: { 200: deliveryResult, ...errors },
      },
    },
    (req) => store.run((tx) => send(req, tx, req.params.id, req.body, req.body.delivery_ids)),
  );
  app.get(
    '/staff/alert-advisories/:id/deliveries',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listAlertDeliveryAttempts',
        summary: 'Restricted sandbox provider facts, not population reach or outreach',
        params,
        querystring: z.object(paging),
        response: { 200: z.object({ items: z.array(Delivery), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    async (req) => {
      await scoped(req, store, req.params.id, 'Send advisory');
      return store.repo(C.alertDeliveries).list({ ...req.query, where: { advisory_id: req.params.id } });
    },
  );
  app.get(
    '/staff/alert-deliveries/:id/history',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listAlertDeliveryHistory',
        summary: 'Immutable attempt history preserves safe retry and unknown outcomes',
        params,
        querystring: z.object(paging),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.uuid(),
                version: z.number().int(),
                created_at: z.string(),
                updated_at: z.string(),
                delivery_id: z.uuid(),
                attempt_id: z.uuid(),
                recorded_at: z.string(),
                action: z.string(),
                snapshot: Delivery,
              }),
            ),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const d = await store.repo(C.alertDeliveries).require(req.params.id);
      await scoped(req, store, d.advisory_id, 'Send advisory');
      return store.repo(C.alertDeliveryHistory).list({ ...req.query, where: { delivery_id: d.id } });
    },
  );
  app.get(
    '/staff/alert-deliveries/:id/receipts',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listAlertSignedReceipts',
        summary: 'Retained sandbox receipt facts and nonapplied historical/order reasons',
        params,
        querystring: z.object(paging),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.uuid(),
                version: z.number().int(),
                created_at: z.string(),
                updated_at: z.string(),
                provider: z.literal('sandbox'),
                event_id: z.uuid(),
                payload_hash: z.string(),
                delivery_id: z.uuid(),
                attempt_id: z.uuid(),
                provider_ref: z.string(),
                state: z.enum(['provider_accepted', 'provider_delivered', 'failed']),
                occurred_at: z.string(),
                recorded_at: z.string(),
                error: z.string().nullable(),
                retry_safe: z.boolean(),
                applied: z.boolean(),
                reason: z.string(),
              }),
            ),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const d = await store.repo(C.alertDeliveries).require(req.params.id);
      await scoped(req, store, d.advisory_id, 'Send advisory');
      return store.repo(C.alertReceipts).list({ ...req.query, where: { delivery_id: d.id } });
    },
  );
  app.post(
    '/staff/alert-legacy-advisories/:id/adopt',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'adoptLegacyAdvisory',
        summary: 'Preserve canonical ID/text and retained source; historical publication is not S04 approval',
        params,
        body: Adopt,
        response: { 200: Bundle, ...errors },
      },
    },
    (req) => store.run((tx) => adopt(req, tx, req.params.id, req.body)),
  );
  app.get(
    '/staff/alert-legacy-advisories',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'listLegacyAdvisorySources',
        summary: 'Legacy registry for explicit adoption, never implied approval or delivery',
        querystring: z.object({ ...paging, office_id: z.uuid() }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.uuid(),
                version: z.number().int(),
                title: z.string(),
                status: z.enum(['Draft', 'Published', 'Archived']),
                audience_barangays: z.array(z.string()),
                review: z.literal('not_established'),
              }),
            ),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const ctx = await access(req, store);
      officeAllowed(ctx.offices, req.query.office_id);
      await store.repo(C.offices).require(req.query.office_id);
      const page = await scanPage(
        store.repo(C.advisories),
        {},
        { limit: req.query.limit, cursor: req.query.cursor ?? null, budget: SCAN_BUDGET },
        (rows) =>
          Promise.resolve(
            rows.filter(
              (a) =>
                !a.alert_managed &&
                (ctx.person.scope === 'lgu' ||
                  (a.audience_barangays.length > 0 && a.audience_barangays.every((b) => ctx.person.scope.includes(b)))),
            ),
          ),
        (a) => Promise.resolve(a),
      );
      return {
        items: page.items.map((a) => ({
          id: a.id,
          version: a.version,
          title: a.title,
          status: a.status,
          audience_barangays: a.audience_barangays,
          review: 'not_established' as const,
        })),
        next_cursor: page.after ? cursorAfter(page.after) : null,
      };
    },
  );
  app.get(
    '/staff/alert-advisories/:id/legacy-source',
    {
      preHandler: staffGuard(guard),
      schema: {
        ...base,
        operationId: 'getRetainedLegacyAdvisorySource',
        summary: 'Original legacy identity/status/text/timestamps retained without S04 approval inference',
        params,
        response: {
          200: z.object({
            advisory_id: z.uuid(),
            recorded_at: z.string(),
            actor_user_id: z.string(),
            source: z.object({
              id: z.uuid(),
              version: z.number().int(),
              created_at: z.string(),
              updated_at: z.string(),
              title: z.string(),
              body: z.string(),
              level: z.enum(['info', 'warning', 'danger']),
              audience_barangays: z.array(z.string()),
              status: z.enum(['Draft', 'Published', 'Archived']),
              created_by: z.string(),
              published_at: z.string().nullable(),
              published_by: z.string().nullable(),
              expires_at: z.string().nullable(),
              notified: z.number().int(),
            }),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const { ctx } = await scoped(req, store, req.params.id);
      const old = await store.repo(C.alertLegacySources).findOne({ advisory_id: req.params.id });
      if (!old) throw new AppError(404, 'NOT_FOUND', 'No legacy source for this advisory');
      if (!old.source.audience_barangays.length && ctx.person.scope !== 'lgu')
        throw new AppError(403, 'OUT_OF_SCOPE', 'Historical municipality source requires full scope');
      for (const name of old.source.audience_barangays) assertInScope(ctx.person, 'sakuna', name);
      return old;
    },
  );
  for (const guest of [false, true]) {
    const prefix = guest ? '/public' : '/citizen';
    app.get(
      `${prefix}/alert-advisories/:id`,
      {
        schema: {
          ...base,
          security: guest ? [] : base.security,
          operationId: guest ? 'getPublicMunicipalityAdvisory' : 'getOwnTargetedAdvisory',
          summary: guest
            ? 'Only explicitly municipality-wide public content'
            : 'Current account targeting and expiry/withdrawal rechecked on every read',
          params,
          response: { 200: Public, ...errors },
        },
      },
      async (req, reply) => {
        reply.header('Cache-Control', 'private, no-store');
        return Public.parse(await publicRead(req, req.params.id, guest));
      },
    );
    app.get(
      `${prefix}/alert-feed`,
      {
        schema: {
          ...base,
          security: guest ? [] : base.security,
          operationId: guest ? 'listPublicMunicipalityAdvisories' : 'listOwnTargetedAdvisories',
          summary: 'Fresh authorized feed; empty is not an all-clear or complete population assertion',
          querystring: z.object(paging),
          response: {
            200: z.object({
              items: z.array(Public),
              next_cursor: z.string().nullable(),
              server_time: z.string(),
              complete_population: z.literal('unknown'),
            }),
            ...errors,
          },
        },
      },
      async (req, reply) =>
        store.read(async () => {
          const who = guest ? null : await requireCitizen(req);
          const mine = new Set(
            who ? (await store.repo(C.alertMemberships).find({ where: { user_id: who.user.id } })).map((m) => m.community_id) : [],
          );
          // Any number of advisories (edge check, 25 Dec 2026: the feed read them all for every page, and past 500 of them,
          // expired ones included, no resident could list one). A community advisory is looked at only when it reached this
          // resident or is meant for a community they are in; `publicDto` then decides, as for a single one.
          const page = await scanPage(
            store.repo(C.alertAdvisories),
            { in: { state: ['Published', 'Withdrawn', 'Superseded'] } },
            { limit: req.query.limit, cursor: req.query.cursor ?? null, budget: SCAN_BUDGET },
            async (rows) => {
              const targeted = guest ? [] : rows.filter((a) => a.content.audience !== 'municipality_public').map((a) => a.id);
              const received = new Set(
                who && targeted.length
                  ? (
                      await store
                        .repo(C.alertRecipients)
                        .project({ where: { user_id: who.user.id }, in: { advisory_id: targeted } }, ['advisory_id'])
                    ).map((r) => r.advisory_id)
                  : [],
              );
              return rows.filter(
                (a) =>
                  a.content.audience === 'municipality_public' || received.has(a.id) || a.content.community_ids.some((id) => mine.has(id)),
              );
            },
            async (a) => {
              try {
                return Public.parse(await publicDto(req, store, a, guest));
              } catch (error) {
                if (error instanceof AppError && error.statusCode === 404) return null;
                throw error;
              }
            },
          );
          reply.header('Cache-Control', 'private, no-store');
          return {
            items: page.items,
            next_cursor: page.after ? cursorAfter(page.after) : null,
            server_time: app.deps.clock.now().toISOString(),
            complete_population: 'unknown' as const,
          };
        }),
    );
  }
  app.get(
    '/citizen/alert-notifications/:id',
    {
      schema: {
        ...base,
        operationId: 'resolveOwnAlertNotification',
        summary: 'Own canonical S04 notification target only; legacy/missing references never open canned warnings',
        params,
        response: { 200: Public, ...errors },
      },
    },
    async (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return Public.parse(await notificationRead(req, req.params.id));
    },
  );
};
/** Signature covers exact bytes; parser is encapsulated to this webhook plugin. */
export const alertWebhookRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));
  app.post(
    '/webhooks/alerts/sandbox',
    {
      schema: {
        tags: ['sakuna'],
        operationId: 'receiveSandboxAlertReceipt',
        summary: 'Raw-byte authenticated sandbox receipt with replay/order checks; default runtime unavailable',
        body: z.string().max(10000),
        response: {
          200: z.object({ received: z.boolean(), duplicate: z.boolean(), applied: z.boolean() }),
          ...errorResponses(400, 401, 404, 409, 503),
        },
      },
    },
    (req) => receipt(app.deps, req.body, req.headers),
  );
};
