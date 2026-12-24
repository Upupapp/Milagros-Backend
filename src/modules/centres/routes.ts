import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C } from '../../data/collections.ts';
import { errorResponses } from '../../lib/errors.ts';
import { can } from '../access/engine.ts';
import {
  Create,
  Edit,
  EditReceipt,
  Key,
  Sharing,
  StatusChange,
  ProfileWrite,
  Receipt,
  StaffCentre,
  PublicCentre,
  Query,
} from './schemas.ts';
import { access, item, audit, create, edit, setStatus, share, scoped, dto, staffList, publicList, publicDetail } from './service.ts';
const tags = ['centres'];
const base = { tags, security: [{ bearerAuth: [] }] };
const errors = errorResponses(400, 401, 403, 404, 409, 422, 429, 503);
const params = z.object({ id: z.uuid() });
export const centreProfileRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'private, no-store');
    return payload;
  });
  app.get(
    '/centre-profiles',
    {
      schema: {
        tags,
        operationId: 'listSharedCentreProfiles',
        summary: 'Explicitly shared reported center profiles; no admission or navigation authority',
        querystring: Query,
        response: {
          200: z.object({
            items: z.array(PublicCentre),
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
    '/centre-profiles/:id',
    {
      schema: {
        tags,
        operationId: 'getSharedCentreProfile',
        summary: 'Fresh allowlisted center profile; withheld or expired returns404',
        params,
        response: { 200: PublicCentre, ...errors },
      },
    },
    (req) => store.read((tx) => publicDetail(req, tx, req.params.id)),
  );
  app.get(
    '/staff/centre-profile-context',
    {
      schema: {
        ...base,
        operationId: 'getCentreProfileContext',
        summary: 'Current center-profile actions; no automatic grants or operational authority',
        response: {
          200: z.object({
            person_id: z.string(),
            actions: z.array(z.string()),
            operational_authority: z.literal('unavailable'),
            server_time: z.string(),
          }),
          ...errors,
        },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const ctx = await access(req, tx);
        await audit(req, tx, null, 'context_read');
        return {
          person_id: ctx.person.id,
          actions: [
            'View',
            'Edit centre profiles',
            'Share centre profiles',
            'View centre private',
            'View centre history',
            'Import centre profiles',
          ].filter((a) => can(ctx.person, 'sakuna', item, a)),
          operational_authority: 'unavailable' as const,
          server_time: app.deps.clock.now().toISOString(),
        };
      }),
  );
  app.get(
    '/staff/centre-profiles',
    {
      schema: {
        ...base,
        operationId: 'listManagedCentreProfiles',
        summary: 'Current and historical scoped center profiles; private fields require separate action',
        querystring: Query,
        response: { 200: z.object({ items: z.array(StaffCentre), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    (req) => store.run((tx) => staffList(req, tx, req.query)),
  );
  app.get(
    '/staff/centre-profiles/:id',
    {
      schema: {
        ...base,
        operationId: 'getManagedCentreProfile',
        summary: 'Durable canonical center profile with actual source and unavailable authority',
        params,
        response: { 200: StaffCentre, ...errors },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const { ctx, row } = await scoped(req, tx, req.params.id);
        await audit(req, tx, row);
        return dto(req, row, ctx);
      }),
  );
  app.post(
    '/staff/centre-profiles',
    {
      schema: {
        ...base,
        operationId: 'createManagedCentreProfile',
        summary: 'Save unpublished reported profile; never auto-publication or admission',
        body: Create,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => create(req, tx, req.body)),
  );
  app.post(
    '/staff/centre-profiles/:id/adopt',
    {
      schema: {
        ...base,
        operationId: 'adoptLegacyCentreProfile',
        summary: 'Actual Super Admin explicitly adopts canonical legacy ID without promoting sample authority',
        params,
        body: Key.extend({ profile: ProfileWrite }).strict(),
        response: { 200: Receipt, ...errors },
      },
    },
    (req) =>
      store.run((tx) =>
        create(req, tx, { client_uuid: req.body.client_uuid, profile: req.body.profile }, req.params.id, req.body.expected_version),
      ),
  );
  app.patch(
    '/staff/centre-profiles/:id',
    {
      schema: {
        ...base,
        operationId: 'editManagedCentreProfile',
        summary: 'Material edit or revert clears sharing; version and bound UUID required',
        description:
          'Any material change (status and capacity included) clears the public share, so the app stops listing the center until it is shared again. `public_share_ended` says whether this edit did that.',
        params,
        body: Edit,
        response: { 200: EditReceipt, ...errors },
      },
    },
    (req) => store.run((tx) => edit(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/centre-profiles/:id/status',
    {
      schema: {
        ...base,
        operationId: 'setManagedCentreStatus',
        summary: 'Reported status only; sharing, setup links and readiness approval are kept',
        description:
          'Changes Standby, Open, Full or Closed and nothing else. A center shared with residents stays shared and shows the new status at once. The same status again is a no-op.',
        params,
        body: StatusChange,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => setStatus(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/centre-profiles/:id/share',
    {
      schema: {
        ...base,
        operationId: 'shareManagedCentreProfile',
        summary: 'Separate actual-actor attested time-bounded safe field sharing; no contact or coordinate endorsement',
        params,
        body: Sharing,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => share(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/centre-profiles/:id/withdraw',
    {
      schema: {
        ...base,
        operationId: 'withdrawManagedCentreProfile',
        summary: 'Withhold public profile; original receipts cannot restore sharing',
        params,
        body: Key,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => share(req, tx, req.params.id, req.body, true)),
  );
  app.get(
    '/staff/centre-profiles/:id/history',
    {
      schema: {
        ...base,
        operationId: 'getManagedCentreProfileHistory',
        summary: 'Immutable snapshots with current historical scope and private-field redaction',
        params,
        querystring: Query,
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.uuid(),
                version: z.number().int(),
                created_at: z.string(),
                updated_at: z.string(),
                centre_id: z.uuid(),
                action: z.string(),
                actor_user_id: z.uuid().nullable(),
                snapshot: StaffCentre,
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
        const { ctx, row } = await scoped(req, tx, req.params.id, 'View centre history');
        const result = await tx.repo(C.centreHistory).list({ where: { centre_id: row.id }, ...req.query });
        await audit(req, tx, row, 'history_read');
        return {
          ...result,
          items: result.items.map((h) => ({
            ...h,
            actor_user_id: can(ctx.person, 'sakuna', item, 'View centre private') ? h.actor_user_id : null,
            snapshot: { ...dto(req, h.snapshot, ctx), sharing_current: false },
          })),
        };
      }),
  );
};
