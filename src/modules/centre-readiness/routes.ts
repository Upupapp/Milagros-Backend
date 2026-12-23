import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { C } from '../../data/collections.ts';
import { View, Outcome, SaveBody, SubmitBody, DecideBody, AssignBody, Team, TeamBody, DeclarationView } from './schemas.ts';
import { access, actions } from './basis.ts';
import { can } from '../access/engine.ts';
import { view, centres, save, submit, decide, assign, team, setTeam, recover, history } from './service.ts';
const base = { tags: ['centre-readiness'], security: [{ bearerAuth: [] }] },
  errors = errorResponses(400, 401, 403, 404, 409, 422, 429, 503),
  params = z.object({ id: z.uuid() }),
  paging = { limit: z.coerce.number().int().min(1).max(20).default(20), cursor: z.string().max(2000).optional() };
export const centreReadinessRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'private, no-store');
    return payload;
  });
  app.get(
    '/staff/centre-readiness/context',
    {
      schema: {
        ...base,
        operationId: 'getCentreReadinessContext',
        summary: 'Current authenticated readiness identity, action catalog and canonical MDRRMO reference; no grants inferred',
        response: {
          200: z.object({
            contract: z.literal('S05-READINESS-1'),
            actor: z.object({ user_id: z.uuid(), person_id: z.string(), viewing_as: z.boolean() }),
            actions: z.array(z.string()),
            mdrrmo_office: z.object({ id: z.uuid(), version: z.number().int(), name: z.string() }).nullable(),
            physical_execution: z.enum(['unavailable', 'arrival_only']),
            server_time: z.string(),
          }),
          ...errors,
        },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const ctx = await access(req, tx),
          o = await tx.repo(C.offices).findOne({ key: 'mdrrmo' });
        return {
          contract: 'S05-READINESS-1' as const,
          actor: { user_id: ctx.user.id, person_id: ctx.person.id, viewing_as: !!ctx.viewingAs },
          actions: actions.filter((a) => can(ctx.person, 'sakuna', 'Centre readiness', a)),
          mdrrmo_office: o ? { id: o.id, version: o.version, name: o.name } : null,
          physical_execution: 'arrival_only' as const,
          server_time: app.deps.clock.now().toISOString(),
        };
      }),
  );
  app.get(
    '/staff/centre-readiness-centres',
    {
      schema: {
        ...base,
        operationId: 'listAssignedReadinessCentres',
        summary: 'Bounded currently assigned managed centers under current and historical scope',
        querystring: z.object({ ...paging, query: z.string().max(120).optional() }),
        response: {
          200: z.object({
            items: z.array(z.object({ id: z.uuid(), name: z.string(), barangay: z.string(), profile_revision: z.number().int() })),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    (req) => store.read((tx) => centres(req, tx, req.query, true)),
  );
  app.get(
    '/staff/centre-readiness/:id',
    {
      schema: {
        ...base,
        operationId: 'getCentreReadiness',
        summary: 'Fresh sourced applicability and arrival-only support; exact versioned operation guards still required',
        params,
        response: { 200: View, ...errors },
      },
    },
    (req) => store.read((tx) => view(req, tx, req.params.id)),
  );
  app.post(
    '/staff/centre-readiness/:id/material',
    {
      schema: {
        ...base,
        operationId: 'saveCentreReadinessMaterial',
        summary: 'Assigned manager or MDRRMO prepares an exact sourced material revision, never physical presence',
        params,
        body: SaveBody,
        response: { 200: Outcome, ...errors },
      },
    },
    (req) => store.run((tx) => save(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/centre-readiness/:id/submit',
    {
      schema: {
        ...base,
        operationId: 'submitCentreReadiness',
        summary: 'Assigned manager or MDRRMO submits exact current material and canonical opening for approval',
        params,
        body: SubmitBody,
        response: { 200: Outcome, ...errors },
      },
    },
    (req) => store.run((tx) => submit(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/centre-readiness/:id/decisions',
    {
      schema: {
        ...base,
        operationId: 'decideCentreReadiness',
        summary: 'Designated MDRRMO approves or requests changes; approval cannot move or admit a person',
        params,
        body: DecideBody,
        response: { 200: Outcome, ...errors },
      },
    },
    (req) => store.run((tx) => decide(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/staff/centre-readiness/:id/assignments/:personId',
    {
      schema: {
        ...base,
        operationId: 'assignCentreReadinessRoles',
        summary: 'Actual scoped Access Permissions administrator assigns explicit center roles; no action inheritance or self-escalation',
        params: params.extend({ personId: z.string().min(1) }),
        body: AssignBody,
        response: { 200: Outcome, ...errors },
      },
    },
    (req) => store.run((tx) => assign(req, tx, req.params.id, req.params.personId, req.body)),
  );
  app.get(
    '/staff/centre-readiness/:id/team',
    {
      schema: {
        ...base,
        operationId: 'getCentreReadinessTeam',
        summary: 'Who sends this center for approval and who approves it, with the people an administrator can choose',
        params,
        response: { 200: Team, ...errors },
      },
    },
    (req) => store.read((tx) => team(req, tx, req.params.id)),
  );
  app.put(
    '/staff/centre-readiness/:id/team',
    {
      schema: {
        ...base,
        operationId: 'setCentreReadinessTeam',
        summary: 'Sets the manager and the approver of a center together; two different people, never oneself',
        description:
          'Needs Grant (to add) or Revoke (to take away) on Access control › Permissions. Whoever held either role and is not named loses it. Each person newly named gets a staff notice; their own access is never changed.',
        params,
        body: TeamBody,
        response: { 200: Team, ...errors },
      },
    },
    (req) => store.run((tx) => setTeam(req, tx, req.params.id, req.body)),
  );
  app.get(
    '/staff/centre-readiness/:id/history',
    {
      schema: {
        ...base,
        operationId: 'listCentreReadinessHistory',
        summary: 'Scoped immutable material/submission/decision history with private projection',
        params,
        querystring: z.object(paging),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.uuid(),
                action: z.string(),
                recorded_at: z.string(),
                actor_user_id: z.uuid().nullable(),
                acting_person_id: z.string().nullable(),
                snapshot: DeclarationView,
              }),
            ),
            next_cursor: z.string().nullable(),
          }),
          ...errors,
        },
      },
    },
    (req) => store.read((tx) => history(req, tx, req.params.id, req.query)),
  );
  app.get(
    '/staff/centre-readiness-commands/:id',
    {
      schema: {
        ...base,
        operationId: 'recoverOwnCentreReadinessCommand',
        summary: 'Own immutable namespaced receipt and fresh current scope; missing is unresolved, never global non-execution proof',
        params,
        response: { 200: Outcome, ...errors },
      },
    },
    (req) => store.read((tx) => recover(req, tx, req.params.id)),
  );
};
