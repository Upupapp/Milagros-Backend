import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { VersionConflictError, type RepositoryFactory } from '../../ports/repository.ts';
import { bodyHash, currentUser, staffContext } from '../relief-intake/service.ts';
import * as S from './schemas.ts';
import * as F from './service.ts';
const base = { tags: ['sakuna'], security: [{ bearerAuth: [] }] },
  errors = errorResponses(400, 401, 403, 404, 409, 422, 429, 503);
const program = z.object({ program_key: z.string().min(1) }),
  intake = z.object({ intake_id: z.uuid() }),
  uuid = z.object({ uuid: z.uuid() });
const query = (contract: string) => z.object({ contract: z.literal(contract) }).strict();
export const ruleRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'private, no-store');
    return payload;
  });
  app.addHook('preValidation', async (req) => {
    if (['POST', 'PUT'].includes(req.method) && req.body !== undefined) req.intakeBodyHash = bodyHash(req.body);
  });
  async function write<T>(
    req: FastifyRequest,
    namespace: string,
    kind: string,
    target: Record<string, string>,
    fn: (tx: RepositoryFactory) => Promise<T>,
  ): Promise<T> {
    try {
      return await store.run(fn);
    } catch (caught) {
      const e =
        caught instanceof VersionConflictError
          ? new AppError(409, 'VERSION_CONFLICT', 'Refresh current versions', { expected: caught.expected, actual: caught.actual })
          : caught;
      if (!(e instanceof AppError) || ![400, 403, 404, 409, 422].includes(e.statusCode) || !req.intakeBodyHash) throw e;
      const b = z.object({ contract: z.literal(namespace), client_uuid: z.uuid(), attempt_id: z.uuid() }).safeParse(req.body);
      if (!b.success) throw e;
      const proof = await store.run(async (tx) => {
        await currentUser(req, tx);
        const current = await staffContext(req, tx),
          actor = current.actor;
        if (
          (await tx.repo(C.reliefPhysicalCommands).findOne({ actor_user_id: actor.user_id, client_uuid: b.data.client_uuid })) ||
          (await tx.repo(C.reliefCoverageCommands).findOne({ actor_user_id: actor.user_id, client_uuid: b.data.client_uuid }))
        )
          return null;
        if (
          (await tx.repo(C.reliefRuleCommands).findOne({ actor_user_id: actor.user_id, client_uuid: b.data.client_uuid })) ||
          (await tx.repo(C.reliefIntakeCommands).findOne({ actor_user_id: actor.user_id, client_uuid: b.data.client_uuid })) ||
          (await tx.repo(C.reliefCommands).findOne({ actor_user_id: actor.user_id, client_uuid: b.data.client_uuid }))
        )
          return null;
        return {
          namespace,
          kind,
          actor_user_id: actor.user_id,
          acting_person_id: actor.person_id,
          target,
          client_uuid: b.data.client_uuid,
          attempt_id: b.data.attempt_id,
          request_hash: req.intakeBodyHash,
          invocation: 'rejected_no_commit',
          original_uuid: 'not_resolved_by_this_proof',
          first_dispatch_only: true,
        };
      });
      if (proof) throw new AppError(e.statusCode, e.code, e.message, { rejection: proof, reason: e.details });
      throw e;
    }
  }
  app.get(
    '/staff/relief-program-rule-context',
    {
      schema: {
        ...base,
        operationId: 'listReliefRulePrograms',
        summary: 'Actual assigned scoped program rule options',
        querystring: S.RuleQuery,
        response: { 200: S.RulePrograms, ...errors },
      },
    },
    (req) => store.read((tx) => F.rulePrograms(req, tx, req.query)),
  );
  app.get(
    '/staff/relief-programs/:program_key/rules',
    {
      schema: {
        ...base,
        operationId: 'getReliefProgramRules',
        summary: 'Independent raw draft and immutable active publication',
        params: program,
        querystring: query(S.RULES),
        response: { 200: S.RuleContext, ...errors },
      },
    },
    (req) => store.read((tx) => F.ruleContext(req, tx, req.params.program_key)),
  );
  app.put(
    '/staff/relief-programs/:program_key/rules/draft',
    {
      schema: {
        ...base,
        operationId: 'saveReliefRuleDraft',
        summary: 'Save exact unfinished form without changing active publication',
        params: program,
        body: S.Save,
        response: { 200: S.RuleOutcome, ...errors },
      },
    },
    (req) =>
      write(req, S.RULES, 'save_draft', { program_key: req.params.program_key }, (tx) =>
        F.writeRule(req, tx, req.params.program_key, 'save_draft', req.body),
      ),
  );
  app.get(
    '/staff/relief-programs/:program_key/rules/revoke-impact',
    {
      schema: {
        ...base,
        operationId: 'getReliefRuleRevokeImpact',
        summary: 'Count the requests that stopping the program rule would affect',
        params: program,
        querystring: query(S.RULES),
        response: { 200: S.RevokeImpact, ...errors },
      },
    },
    (req) => store.read((tx) => F.revokeImpact(req, tx, req.params.program_key)),
  );
  app.post(
    '/staff/relief-programs/:program_key/rules/publish',
    {
      schema: {
        ...base,
        operationId: 'publishReliefProgramRule',
        summary: 'Publish complete current reviewed material atomically',
        params: program,
        body: S.Publish,
        response: { 200: S.RuleOutcome, ...errors },
      },
    },
    (req) =>
      write(req, S.RULES, 'publish', { program_key: req.params.program_key }, (tx) =>
        F.writeRule(req, tx, req.params.program_key, 'publish', req.body),
      ),
  );
  // Sakuna live test S7.11 (25 Dec 2026): the next-round page moves each program in one call, so it is never left half done.
  app.post(
    '/staff/relief-programs/:program_key/rules/move',
    {
      schema: {
        ...base,
        operationId: 'moveReliefProgramRule',
        summary:
          "Move the program's published allowance to another relief operation: its saved form, with only the operation changed, saved and published in one step",
        description:
          'Same access and checks as saving and publishing. Finishes a move left half done (a draft already naming the operation). ' +
          '409 RELIEF_ALLOWANCE_DRAFT_PENDING when the saved form would change more than the operation (open the allowance and publish or undo those changes first); ' +
          '409 RULE_NOT_ACTIVE when the program gives no relief yet; 409 RELIEF_OPERATION_DRAFT or RELIEF_OPERATION_ARCHIVED for such an operation; 409 RULE_VERSION_CONFLICT on stale versions. ' +
          'The outcome original reads kind publish.',
        params: program,
        body: S.Move,
        response: { 200: S.RuleOutcome, ...errors },
      },
    },
    (req) =>
      write(req, S.RULES, 'move', { program_key: req.params.program_key }, (tx) => F.moveRule(req, tx, req.params.program_key, req.body)),
  );
  app.post(
    '/staff/relief-programs/:program_key/rules/revoke',
    {
      schema: {
        ...base,
        operationId: 'revokeReliefProgramRule',
        summary: 'Explicitly revoke active publication while preserving draft and history',
        params: program,
        body: S.Revoke,
        response: { 200: S.RuleOutcome, ...errors },
      },
    },
    (req) =>
      write(req, S.RULES, 'revoke', { program_key: req.params.program_key }, (tx) =>
        F.writeRule(req, tx, req.params.program_key, 'revoke', req.body),
      ),
  );
  app.get(
    '/staff/relief-rule-commands/:uuid',
    {
      schema: {
        ...base,
        operationId: 'recoverReliefRuleCommand',
        summary: 'Own immutable rule original with independently authorized current context',
        params: uuid,
        querystring: query(S.RULES),
        response: { 200: S.RuleOutcome, ...errors },
      },
    },
    (req) => store.read(async (tx) => S.RuleOutcome.parse(await F.recover(req, tx, req.params.uuid, S.RULES))),
  );
  app.get(
    '/staff/relief-operations/:intake_id',
    {
      schema: {
        ...base,
        operationId: 'getReliefOperationContext',
        summary: 'Separate staff mapping context; complete shared coverage remains explicit dependency',
        params: intake,
        querystring: query(S.ASSESS),
        response: { 200: S.OperationContext, ...errors },
      },
    },
    (req) => store.read((tx) => F.operationContext(req, tx, req.params.intake_id)),
  );
  app.post(
    '/staff/relief-operations/:intake_id/mapping',
    {
      schema: {
        ...base,
        operationId: 'mapReliefAssessment',
        summary: 'Bind one active program item without intake or stock mutation',
        params: intake,
        body: S.MapBody,
        response: { 200: S.MappingOutcome, ...errors },
      },
    },
    (req) => write(req, S.ASSESS, 'map', { intake_id: req.params.intake_id }, (tx) => F.map(req, tx, req.params.intake_id, req.body)),
  );
  app.get(
    '/staff/relief-operations/:intake_id/evaluation',
    {
      schema: {
        ...base,
        operationId: 'evaluateReliefAssessment',
        summary: 'Pure latest evaluation; missing complete coverage never eligible',
        params: intake,
        querystring: query(S.ASSESS),
        response: { 200: S.Evaluation, ...errors },
      },
    },
    (req) => store.read(async (tx) => (await F.operationContext(req, tx, req.params.intake_id)).evaluation!),
  );
  app.get(
    '/staff/relief-mapping-commands/:uuid',
    {
      schema: {
        ...base,
        operationId: 'recoverReliefMappingCommand',
        summary: 'Own immutable mapping original with current independent authorization',
        params: uuid,
        querystring: query(S.ASSESS),
        response: { 200: S.MappingOutcome, ...errors },
      },
    },
    (req) => store.read(async (tx) => S.MappingOutcome.parse(await F.recover(req, tx, req.params.uuid, S.ASSESS))),
  );
};
