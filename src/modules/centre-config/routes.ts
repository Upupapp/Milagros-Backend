import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C } from '../../data/collections.ts';
import { errorResponses, AppError } from '../../lib/errors.ts';
import { can } from '../access/engine.ts';
import { actions, access, centre, scoped, view, create, change, recover, item } from './service.ts';
import { BoundKey, EvidenceWrite, InventoryWrite, Policy, Receipt, View, Page } from './schemas.ts';
import { assertWithin } from '../../lib/row-limits.ts';
const base = { tags: ['sakuna'], security: [{ bearerAuth: [] }] },
  errors = errorResponses(400, 401, 403, 404, 409, 422, 503),
  params = z.object({ id: z.uuid() });
export const centreConfigurationRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'private, no-store');
    return payload;
  });
  app.get(
    '/staff/centre-configuration-context',
    {
      schema: {
        ...base,
        operationId: 'getCentreConfigurationContext',
        summary: 'Dedicated current configuration actions; official approval and admission unavailable',
        response: {
          200: z.object({
            person_id: z.string(),
            actions: z.array(z.string()),
            approval_available: z.literal(false),
            operational_authority: z.literal('unavailable'),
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
          person_id: ctx.person.id,
          actions: actions.filter((a) => can(ctx.person, 'sakuna', item, a)),
          approval_available: false as const,
          operational_authority: 'unavailable' as const,
          server_time: app.deps.clock.now().toISOString(),
        };
      }),
  );
  app.get(
    '/staff/centre-configuration-centres',
    {
      schema: {
        ...base,
        operationId: 'listConfigurationCanonicalCentres',
        summary: 'Safe canonical managed center picker; current and historical scope before paging',
        querystring: Page,
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.uuid(),
                name: z.string(),
                barangay: z.string(),
                profile_revision: z.number().int(),
                configuration_id: z.uuid().nullable(),
              }),
            ),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const ctx = await access(req, tx),
          bars = (await tx.repo(C.barangays).find({}))
            .filter((b) => ctx.person.scope === 'lgu' || ctx.person.scope.includes(b.name))
            .map((b) => b.name),
          rows = await tx.repo(C.evacuationCentres).find({ where: { managed_profile: true }, in: { barangay: bars }, limit: 501 });
        assertWithin(rows.length, 500, 'center configuration records', { message: 'Narrow center scope' });
        const ids = [];
        for (const row of rows) {
          try {
            await centre(req, tx, row.id);
            ids.push(row.id);
          } catch (e) {
            if (!(e instanceof AppError && e.statusCode === 403)) throw e;
          }
        }
        const page = await tx.repo(C.evacuationCentres).list({ ...req.query, in: { id: ids } });
        return {
          ...page,
          items: await Promise.all(
            page.items.map(async (r) => ({
              id: r.id,
              name: r.name,
              barangay: r.barangay,
              profile_revision: r.profile_state!.content_revision,
              configuration_id: (await tx.repo(C.centreConfigurations).findOne({ centre_id: r.id }))?.id ?? null,
            })),
          ),
        };
      }),
  );
  app.get(
    '/staff/centre-configuration-offices',
    {
      schema: {
        ...base,
        operationId: 'listConfigurationProposedOfficeReferences',
        summary: 'Canonical proposal labels only; no office assignments or receiving authority',
        querystring: Page,
        response: {
          200: z.object({ items: z.array(z.object({ id: z.uuid(), name: z.string() })), next_cursor: z.string().nullable() }),
          ...errors,
        },
      },
    },
    (req) =>
      store.read(async (tx) => {
        await access(req, tx, 'Edit configuration policy');
        const page = await tx.repo(C.offices).list(req.query);
        return { ...page, items: page.items.map((o) => ({ id: o.id, name: o.name })) };
      }),
  );
  app.post(
    '/staff/centre-configurations',
    {
      schema: {
        ...base,
        operationId: 'createCentreConfiguration',
        summary: 'Create private configuration on canonical center; unknown-ID actor UUID recovery',
        body: z.object({ client_uuid: z.uuid(), centre_id: z.uuid(), profile_revision: z.number().int().positive() }).strict(),
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => create(req, tx, req.body)),
  );
  app.get(
    '/staff/centre-configuration-commands/:id',
    {
      schema: {
        ...base,
        operationId: 'getOwnCentreConfigurationReceipt',
        summary: 'Minimal actual-user original receipt under current original action/scope, never raw payload',
        params,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.read((tx) => recover(req, tx, req.params.id)),
  );
  app.get(
    '/staff/centre-configurations/:id',
    {
      schema: {
        ...base,
        operationId: 'getCentreConfiguration',
        summary: 'Fresh configuration and private-field projection; no official approval or physical authority',
        params,
        response: { 200: View, ...errors },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const a = await scoped(req, tx, req.params.id);
        return view(req, a.row, a.profile, a.ctx);
      }),
  );
  app.get(
    '/staff/centre-configurations/:id/history',
    {
      schema: {
        ...base,
        operationId: 'getCentreConfigurationHistory',
        summary: 'Immutable full configuration snapshots with current historical scope and field redaction',
        params,
        querystring: Page,
        response: {
          200: z.object({
            items: z.array(
              z.object({ id: z.uuid(), action: z.string(), actor_user_id: z.uuid().nullable(), recorded_at: z.string(), snapshot: View }),
            ),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const a = await scoped(req, tx, req.params.id, 'View configuration history'),
          page = await tx.repo(C.centreConfigHistory).list({ ...req.query, where: { configuration_id: a.row.id } });
        return {
          ...page,
          items: page.items.map((h) => ({
            id: h.id,
            action: h.action,
            actor_user_id: can(a.ctx.person, 'sakuna', item, 'View private configuration evidence') ? h.actor_user_id : null,
            recorded_at: h.created_at,
            snapshot: view(req, h.snapshot, a.profile, a.ctx, a.row),
          })),
        };
      }),
  );
  const bodies = {
    inventory: BoundKey.extend({ inventory: InventoryWrite }).strict(),
    policy: BoundKey.extend({ policy: Policy }).strict(),
    submit: BoundKey,
    withdraw: BoundKey,
    rebind: BoundKey,
  };
  for (const kind of ['inventory', 'policy', 'submit', 'withdraw', 'rebind'] as const)
    app.post(
      `/staff/centre-configurations/:id/${kind}`,
      {
        schema: {
          ...base,
          operationId: 'changeCentreConfiguration_' + kind,
          summary: 'Versioned configuration ' + kind + ' only; submit/withdraw is not official review',
          params,
          body: bodies[kind],
          response: { 200: Receipt, ...errors },
        },
      },
      (req) => store.run((tx) => change(req, tx, req.params.id, kind, req.body)),
    );
  app.post(
    '/staff/centre-configurations/:id/evidence',
    {
      schema: {
        ...base,
        operationId: 'createCentreConfigurationEvidence',
        summary: 'Private text-reference evidence only, expected configuration version, actual recorder and unverified claimed authority',
        params,
        body: BoundKey.extend({ fields: EvidenceWrite }).strict(),
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => change(req, tx, req.params.id, 'evidence', req.body)),
  );
  app.put(
    '/staff/centre-configurations/:id/evidence/:evidence_id',
    {
      schema: {
        ...base,
        operationId: 'editCentreConfigurationEvidence',
        summary: 'Expected evidence and configuration versions; revision change invalidates proposal',
        params: params.extend({ evidence_id: z.uuid() }),
        body: BoundKey.extend({ expected_configuration_version: z.number().int().positive(), fields: EvidenceWrite }).strict(),
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => change(req, tx, req.params.id, 'evidence', { ...req.body, evidence_id: req.params.evidence_id })),
  );
};
