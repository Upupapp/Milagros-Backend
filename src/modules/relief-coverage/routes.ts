import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { AppError } from '../../lib/errors.ts';
import type { FastifyRequest } from 'fastify';
import { VersionConflictError, type RepositoryFactory } from '../../ports/repository.ts';
import { C } from '../../data/collections.ts';
import { bodyHash, staffContext, currentUser } from '../relief-intake/service.ts';
import { program } from '../relief-rules/service.ts';
import { recoverMapping } from './recovery.ts';
import { authority } from './authority.ts';
import { coverageContext, page, writeCoverage, context, assertCommandScope } from './service.ts';
import { detail, decide, waitingList, backToReview, makeUpApproval } from './decision.ts';
import * as Own from './own.ts';
import * as S from './schemas.ts';
declare module 'fastify' {
  interface FastifyRequest {
    coverageRejection?: Record<string, unknown>;
  }
}

export const coverageRoutes: FastifyPluginAsyncZod = async (app) => {
  const store = app.deps.store,
    base = { tags: ['sakuna'], security: [{ bearerAuth: [] }] },
    errors = errorResponses(400, 401, 403, 404, 409, 422, 429, 503),
    intake = z.object({ intake_id: z.uuid() }),
    uuid = z.object({ uuid: z.uuid() }),
    query = (contract: string) => z.object({ contract: z.literal(contract) }).strict();
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'private, no-store');
    return payload;
  });
  app.addHook('preValidation', async (req) => {
    if (req.method !== 'POST' || req.body === undefined) return;
    req.intakeBodyHash = bodyHash(req.body);
    const parsed = z
        .object({
          contract: z.enum([S.COVERAGE, S.DECISION]),
          client_uuid: z.uuid(),
          attempt_id: z.uuid(),
          scope_id: z.uuid().optional(),
          decision: z.enum(['approve', 'decline']).optional(),
        })
        .safeParse(req.body),
      params = z.object({ intake_id: z.uuid(), entry_id: z.uuid().optional() }).safeParse(req.params);
    if (!parsed.success || !params.success) return;
    const b = parsed.data,
      url = req.routeOptions.url ?? '';
    const kind = url.endsWith('/corrections')
      ? 'correct_entry'
      : url.endsWith('/coverage-entries')
        ? 'add_entry'
        : url.endsWith('/coverage-reviews')
          ? 'review'
          : url.endsWith('/decision')
            ? b.decision
            : null;
    if (!kind || b.contract !== (url.endsWith('/decision') ? S.DECISION : S.COVERAGE) || (b.contract === S.COVERAGE && !b.scope_id)) return;
    try {
      req.coverageRejection = await store.run(async (tx) => {
        const who = await staffContext(req, tx),
          actor = who.actor,
          identity = { actor_user_id: actor.user_id, client_uuid: b.client_uuid };
        if (
          (await tx.repo(C.reliefPhysicalCommands).findOne(identity)) ||
          (await tx.repo(C.reliefCoverageCommands).findOne(identity)) ||
          (await tx.repo(C.reliefRuleCommands).findOne(identity)) ||
          (await tx.repo(C.reliefIntakeCommands).findOne(identity)) ||
          (await tx.repo(C.reliefCommands).findOne(identity))
        )
          return undefined;
        return {
          namespace: b.contract,
          kind,
          target: {
            intake_id: params.data.intake_id,
            ...(b.contract === S.COVERAGE ? { scope_id: b.scope_id } : {}),
            ...(params.data.entry_id ? { entry_id: params.data.entry_id } : {}),
          },
          actor_user_id: actor.user_id,
          acting_person_id: actor.person_id,
          client_uuid: b.client_uuid,
          attempt_id: b.attempt_id,
          request_hash: req.intakeBodyHash,
          invocation: 'rejected_no_commit',
          original_uuid: 'not_resolved_by_this_proof',
          first_dispatch_only: true,
        };
      });
    } catch (e) {
      if (!(e instanceof AppError && [401, 403].includes(e.statusCode))) throw e;
    }
  });
  app.get(
    '/citizen/relief-tracking',
    {
      schema: {
        ...base,
        operationId: 'listOwnReliefTrackingV2',
        summary: 'List current own relief tracking with unknown physical quantities kept null',
        querystring: Own.Query,
        response: { 200: Own.TrackingPage, ...errors },
      },
    },
    (req) => store.read((tx) => Own.trackingList(req, tx, req.query)),
  );
  app.get(
    '/citizen/relief-tracking/:intake_id',
    {
      schema: {
        ...base,
        operationId: 'getOwnReliefTrackingV2',
        summary: 'Read current own relief tracking without staff or protected source fields',
        params: intake,
        querystring: query(Own.OWN),
        response: { 200: Own.Tracking, ...errors },
      },
    },
    (req) => store.read((tx) => Own.trackingDetail(req, tx, req.params.intake_id)),
  );
  async function write<T>(
    req: FastifyRequest,
    namespace: string,
    kind: string,
    target: Record<string, string>,
    fn: (tx: RepositoryFactory) => Promise<T>,
  ): Promise<T> {
    req.coverageRejection = undefined;
    try {
      return await store.run(fn);
    } catch (caught) {
      const e = caught instanceof VersionConflictError ? new AppError(409, 'VERSION_CONFLICT', 'Refresh current versions') : caught;
      if (!(e instanceof AppError) || ![400, 403, 404, 409, 422].includes(e.statusCode) || !req.intakeBodyHash) throw e;
      const parsed = z.object({ contract: z.literal(namespace), client_uuid: z.uuid(), attempt_id: z.uuid() }).safeParse(req.body);
      if (!parsed.success) throw e;
      const proof = await store.run(async (tx) => {
        await currentUser(req, tx);
        const who = await staffContext(req, tx),
          actor = who.actor,
          identity = { actor_user_id: actor.user_id, client_uuid: parsed.data.client_uuid };
        if (
          (await tx.repo(C.reliefPhysicalCommands).findOne(identity)) ||
          (await tx.repo(C.reliefCoverageCommands).findOne(identity)) ||
          (await tx.repo(C.reliefRuleCommands).findOne(identity)) ||
          (await tx.repo(C.reliefIntakeCommands).findOne(identity)) ||
          (await tx.repo(C.reliefCommands).findOne(identity))
        )
          return null;
        return {
          namespace,
          kind,
          target,
          actor_user_id: actor.user_id,
          acting_person_id: actor.person_id,
          client_uuid: parsed.data.client_uuid,
          attempt_id: parsed.data.attempt_id,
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
  async function recover(req: FastifyRequest, uuid: string, namespace: string) {
    return store.run(async (tx) => {
      const who = await staffContext(req, tx),
        cmd = await tx.repo(C.reliefCoverageCommands).findOne({ actor_user_id: who.actor.user_id, client_uuid: uuid });
      if (!cmd || cmd.namespace !== namespace || cmd.acting_person_id !== who.actor.person_id)
        throw new AppError(
          404,
          namespace === S.DECISION ? 'DECISION_COMMAND_UNRESOLVED' : 'COVERAGE_COMMAND_UNRESOLVED',
          'No resolved own command; retain pending identity',
        );
      const a = await authority(req, tx, cmd.intake_id);
      await assertCommandScope(req, tx, cmd.authorization);
      if (namespace === S.COVERAGE) {
        const original = S.Original.parse(cmd.original),
          scope = await tx.repo(C.reliefCoverageScopes).require(original.scope_id);
        await program(req, tx, scope.scope.program.key, 'relief', true);
        return S.Outcome.parse({ original, current: context(a) });
      }
      return S.DecisionOutcome.parse({
        original: S.DecisionOriginal.parse(cmd.original),
        current: await detail(req, tx, cmd.intake_id, a),
      });
    });
  }
  app.get(
    '/staff/relief-operations/:intake_id/coverage-context',
    {
      schema: {
        ...base,
        operationId: 'getReliefCoverageContext',
        summary: 'Read complete bounded shared coverage and explicit source gaps',
        params: intake,
        querystring: query(S.COVERAGE),
        response: { 200: S.Context, ...errors },
      },
    },
    (req) => store.read((tx) => coverageContext(req, tx, req.params.intake_id)),
  );
  app.get(
    '/staff/relief-operations/:intake_id/coverage-sources',
    {
      schema: {
        ...base,
        operationId: 'listReliefCoverageSources',
        summary: 'Page current authorized coverage sources with a generation-bound cursor',
        params: intake,
        querystring: S.CoverageQuery,
        response: { 200: S.SourcePage, ...errors },
      },
    },
    (req) =>
      store.read(async (tx) =>
        S.SourcePage.parse(page(await authority(req, tx, req.params.intake_id), 'sources', req.query.limit, req.query.cursor)),
      ),
  );
  app.get(
    '/staff/relief-operations/:intake_id/coverage-entries',
    {
      schema: {
        ...base,
        operationId: 'listReliefCoverageEntries',
        summary: 'Page immutable coverage facts and derived supersession state',
        params: intake,
        querystring: S.CoverageQuery,
        response: { 200: S.EntryPage, ...errors },
      },
    },
    (req) =>
      store.read(async (tx) =>
        S.EntryPage.parse(page(await authority(req, tx, req.params.intake_id), 'entries', req.query.limit, req.query.cursor)),
      ),
  );
  app.post(
    '/staff/relief-operations/:intake_id/coverage-entries',
    {
      schema: {
        ...base,
        operationId: 'addReliefCoverageEntry',
        summary: 'Record explicit referenced assistance without stock effects',
        params: intake,
        body: S.Add,
        response: { 200: S.Outcome, ...errors },
      },
    },
    (req) =>
      write(req, S.COVERAGE, 'add_entry', { intake_id: req.params.intake_id, scope_id: req.body.scope_id }, (tx) =>
        writeCoverage(req, tx, req.params.intake_id, 'add_entry', req.body),
      ),
  );
  app.post(
    '/staff/relief-operations/:intake_id/coverage-entries/:entry_id/corrections',
    {
      schema: {
        ...base,
        operationId: 'correctReliefCoverageEntry',
        summary: 'Replace or void an exact fact with an immutable new revision',
        params: intake.extend({ entry_id: z.uuid() }),
        body: S.Correct,
        response: { 200: S.Outcome, ...errors },
      },
    },
    (req) =>
      write(
        req,
        S.COVERAGE,
        'correct_entry',
        { intake_id: req.params.intake_id, scope_id: req.body.scope_id, entry_id: req.params.entry_id },
        (tx) => writeCoverage(req, tx, req.params.intake_id, 'correct_entry', req.body, req.params.entry_id),
      ),
  );
  app.post(
    '/staff/relief-operations/:intake_id/coverage-reviews',
    {
      schema: {
        ...base,
        operationId: 'reviewReliefCoverage',
        summary: 'Review every source version without waiving missing operational authority',
        params: intake,
        body: S.ReviewBody,
        response: { 200: S.Outcome, ...errors },
      },
    },
    (req) =>
      write(req, S.COVERAGE, 'review', { intake_id: req.params.intake_id, scope_id: req.body.scope_id }, (tx) =>
        writeCoverage(req, tx, req.params.intake_id, 'review', req.body),
      ),
  );
  app.get(
    '/staff/relief-coverage-commands/:uuid',
    {
      schema: {
        ...base,
        operationId: 'recoverReliefCoverageCommand',
        summary: 'Recover an exact own coverage original with separately authorized current scope',
        params: uuid,
        querystring: query(S.COVERAGE),
        response: { 200: S.Outcome, ...errors },
      },
    },
    async (req) => S.Outcome.parse(await recover(req, req.params.uuid, S.COVERAGE)),
  );
  app.get(
    '/staff/relief-operations/:intake_id/decision',
    {
      schema: {
        ...base,
        operationId: 'getReliefManualDecision',
        summary: 'Read current manual decision basis and pure eligibility',
        params: intake,
        querystring: query(S.DECISION),
        response: { 200: S.Detail, ...errors },
      },
    },
    (req) => store.read((tx) => detail(req, tx, req.params.intake_id)),
  );
  app.post(
    '/staff/relief-operations/:intake_id/decision',
    {
      schema: {
        ...base,
        operationId: 'recordReliefManualDecision',
        summary: 'Record one manual decision and shared coverage claim atomically without stock movement',
        params: intake,
        body: S.Decide,
        response: { 200: S.DecisionOutcome, ...errors },
      },
    },
    (req) =>
      write(req, S.DECISION, req.body.decision, { intake_id: req.params.intake_id }, (tx) =>
        decide(req, tx, req.params.intake_id, req.body),
      ),
  );
  app.post(
    '/staff/relief-operations/:intake_id/waiting-list',
    {
      schema: {
        ...base,
        operationId: 'putReliefRequestOnWaitingList',
        summary: 'Put a request on the waiting list until the family can get its next pack',
        params: intake,
        body: S.WaitingList,
        response: { 200: S.WaitingOutcome, ...errors },
      },
    },
    (req) =>
      write(req, S.DECISION, 'waiting', { intake_id: req.params.intake_id }, (tx) => waitingList(req, tx, req.params.intake_id, req.body)),
  );
  app.post(
    '/staff/relief-operations/:intake_id/waiting-list/back-to-review',
    {
      schema: {
        ...base,
        operationId: 'takeReliefRequestOffWaitingList',
        summary:
          'Live test 24 Dec 2026: take a request off the waiting list before its next pack date; it goes back to review now and is decided as any other (Approve relief; 409 DECISION_STAGE_REQUIRED when it is not waiting)',
        params: intake,
        body: S.WaitingList,
        response: { 200: S.BackToReviewOutcome, ...errors },
      },
    },
    (req) =>
      write(req, S.DECISION, 'back_to_review', { intake_id: req.params.intake_id }, (tx) =>
        backToReview(req, tx, req.params.intake_id, req.body),
      ),
  );
  app.post(
    '/staff/relief-operations/:intake_id/make-up-approval',
    {
      schema: {
        ...base,
        operationId: 'decideReliefMakeUpPack',
        summary:
          'Relief plan 4.6 (owner, 18 Dec 2026): a second person approves or refuses a make-up pack (Approve make-up packs; never the person who asked for it: 403 RELIEF_MAKEUP_SELF_APPROVAL). Refusing needs a reason the family reads',
        params: intake,
        body: S.MakeUpApproval,
        response: { 200: S.Detail, ...errors },
      },
    },
    (req) =>
      write(req, S.DECISION, 'make_up', { intake_id: req.params.intake_id }, (tx) =>
        makeUpApproval(req, tx, req.params.intake_id, req.body),
      ),
  );
  app.get(
    '/staff/relief-decision-commands/:uuid',
    {
      schema: {
        ...base,
        operationId: 'recoverReliefDecisionCommand',
        summary: 'Recover an immutable own decision original through later intake stages',
        params: uuid,
        querystring: query(S.DECISION),
        response: { 200: S.DecisionOutcome, ...errors },
      },
    },
    async (req) => S.DecisionOutcome.parse(await recover(req, req.params.uuid, S.DECISION)),
  );
  app.get(
    '/staff/relief-mapping-command-tracking/:uuid',
    {
      schema: {
        tags: ['sakuna'],
        security: [{ bearerAuth: [] }],
        operationId: 'recoverReliefMappingAcrossStages',
        summary: 'Immutable own A mapping original with separately authorized full-stage current B context',
        params: z.object({ uuid: z.uuid() }),
        querystring: z.object({ contract: z.literal(S.MAPPING_RECOVERY) }).strict(),
        response: { 200: S.MappingOutcome, ...errorResponses(400, 401, 403, 404, 409, 429, 503) },
      },
    },
    (req) => app.deps.store.read((tx) => recoverMapping(req, tx, req.params.uuid)),
  );
};
