import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { VersionConflictError, type RepositoryFactory } from '../../ports/repository.ts';
import { conflictDetails } from '../../lib/version-conflict.ts';
import * as S from './schemas.ts';
import * as F from './service.ts';

const base = { tags: ['sakuna'], security: [{ bearerAuth: [] }] },
  errors = errorResponses(400, 401, 403, 404, 409, 422, 429, 503);
const id = z.object({ id: z.uuid() }),
  uuid = z.object({ uuid: z.uuid() }),
  person = z.object({ person_id: z.string().min(1) });
const contract = <T extends string>(value: T) => z.object({ contract: z.literal(value) }).strict();
export const intakeRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'private, no-store');
    return payload;
  });
  app.addHook('preValidation', async (req) => {
    if (['POST', 'PATCH', 'PUT'].includes(req.method) && req.body !== undefined) req.intakeBodyHash = F.bodyHash(req.body);
  });
  // Only definite rolled-back service rejections receive proof. Authentication, GET absence,
  // malformed dispatch, unknown errors, prior UUIDs and persistence failures remain uncertain.
  async function write<T>(req: FastifyRequest, kind: string, namespace: string, fn: (tx: RepositoryFactory) => Promise<T>): Promise<T> {
    try {
      return await store.run(fn);
    } catch (caught) {
      const e =
        caught instanceof VersionConflictError
          ? new AppError(409, 'VERSION_CONFLICT', 'The record changed; compare current detail', conflictDetails(caught, req))
          : caught;
      if (!(e instanceof AppError) || ![400, 409, 422].includes(e.statusCode) || !req.intakeBodyHash) throw e;
      const b = z.object({ contract: z.literal(namespace), client_uuid: z.uuid(), attempt_id: z.uuid() }).safeParse(req.body);
      if (!b.success) throw e;
      const proof = await store.run(async (tx) => {
        const user = await F.currentUser(req, tx);
        if (
          (await tx.repo(C.reliefPhysicalCommands).findOne({ actor_user_id: user.id, client_uuid: b.data.client_uuid })) ||
          (await tx.repo(C.reliefCoverageCommands).findOne({ actor_user_id: user.id, client_uuid: b.data.client_uuid }))
        )
          return null;
        if (namespace !== S.INTAKE) {
          const profile = await tx.repo(C.staffProfiles).findOne({ user_id: user.id });
          if (!profile || profile.person_id !== req.staffCtx?.person.id) return null;
        }
        if (
          (await tx.repo(C.reliefIntakeCommands).findOne({ actor_user_id: user.id, client_uuid: b.data.client_uuid })) ||
          (await tx.repo(C.reliefCommands).findOne({ actor_user_id: user.id, client_uuid: b.data.client_uuid })) ||
          (await tx.repo(C.reliefRuleCommands).findOne({ actor_user_id: user.id, client_uuid: b.data.client_uuid }))
        )
          return null;
        return {
          namespace,
          kind,
          actor_user_id: user.id,
          ...(namespace !== S.INTAKE && req.staffCtx ? { acting_person_id: req.staffCtx.person.id } : {}),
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
    '/citizen/relief-intake-context',
    {
      schema: {
        ...base,
        operationId: 'getOwnReliefIntakeContext',
        summary: 'Current own canonical family; free need requires no ration configuration',
        querystring: contract(S.INTAKE),
        response: { 200: S.OwnContext, ...errors },
      },
    },
    (req) => store.read((tx) => F.ownContext(req, tx)),
  );
  app.get(
    '/citizen/relief-eligibility',
    {
      schema: {
        ...base,
        operationId: 'getOwnReliefEligibility',
        summary: 'What the family can get from each relief program now, and its open request',
        querystring: S.EligibilityQuery,
        response: { 200: S.OwnEligibility, ...errors },
      },
    },
    (req) => store.read((tx) => F.ownEligibility(req, tx, req.query)),
  );
  app.get(
    '/citizen/relief-programs',
    {
      schema: {
        ...base,
        operationId: 'listSafeReliefIntakePrograms',
        summary: 'Published optional program labels; unconfigured relief choices stay empty',
        querystring: S.IntakeQuery,
        response: { 200: S.Catalogue, ...errors },
      },
    },
    (req) => store.read((tx) => F.catalogue(req, tx, req.query)),
  );
  app.post(
    '/citizen/relief-intakes',
    {
      schema: {
        ...base,
        operationId: 'createOwnReliefIntake',
        summary: 'Save a private free need draft for the current own family',
        body: S.Create,
        response: { 200: S.IntakeOutcome, ...errors },
      },
    },
    (req) => write(req, 'create', S.INTAKE, (tx) => F.writeOwn(req, tx, 'create', null, req.body)),
  );
  app.patch(
    '/citizen/relief-intakes/:id',
    {
      schema: {
        ...base,
        operationId: 'editOwnReliefIntakeNeed',
        summary: 'Edit draft need only; preserve hidden choices and references',
        params: id,
        body: S.Edit,
        response: { 200: S.IntakeOutcome, ...errors },
      },
    },
    (req) => write(req, 'edit', S.INTAKE, (tx) => F.writeOwn(req, tx, 'edit', req.params.id, req.body)),
  );
  app.post(
    '/citizen/relief-intakes/:id/submit',
    {
      schema: {
        ...base,
        operationId: 'submitOwnReliefIntake',
        summary: 'Submit a need for assessment without eligibility or stock claims',
        params: id,
        body: S.Submit,
        response: { 200: S.IntakeOutcome, ...errors },
      },
    },
    (req) => write(req, 'submit', S.INTAKE, (tx) => F.writeOwn(req, tx, 'submit', req.params.id, req.body)),
  );
  app.post(
    '/citizen/relief-intakes/:id/appeal',
    {
      schema: {
        ...base,
        operationId: 'appealOwnReliefDecline',
        summary:
          'Relief plan 4.8 (owner, 18 Dec 2026): appeal a declined request once, within 30 days (Manila, inclusive), with a reason; it goes back to staff as Appeal under review',
        params: id,
        body: S.Appeal,
        response: { 200: S.IntakeOutcome, ...errors },
      },
    },
    (req) => write(req, 'appeal', S.INTAKE, (tx) => F.appealOwn(req, tx, req.params.id, req.body)),
  );
  app.get(
    '/citizen/relief-intakes',
    {
      schema: {
        ...base,
        operationId: 'listOwnReliefIntakes',
        summary: 'Current own intakes and safe stage histories',
        querystring: S.OwnQuery,
        response: { 200: S.OwnList, ...errors },
      },
    },
    (req) => store.read((tx) => F.ownList(req, tx, req.query)),
  );
  app.get(
    '/citizen/relief-intakes/:id',
    {
      schema: {
        ...base,
        operationId: 'getOwnReliefIntake',
        summary: 'Safe own detail and stage history',
        params: id,
        querystring: contract(S.OWN),
        response: { 200: S.OwnIntake, ...errors },
      },
    },
    (req) => store.read((tx) => F.ownDetail(req, tx, req.params.id)),
  );
  app.get(
    '/citizen/relief-intake-commands/:uuid',
    {
      schema: {
        ...base,
        operationId: 'recoverOwnReliefIntakeCommand',
        summary: 'Immutable own original plus currently authorized intake; unknown is uncertain',
        params: uuid,
        querystring: contract(S.INTAKE),
        response: { 200: S.IntakeOutcome, ...errors },
      },
    },
    (req) => store.read((tx) => F.recoverOwn(req, tx, req.params.uuid)),
  );
  app.get(
    '/staff/relief-intake-context',
    {
      schema: {
        ...base,
        operationId: 'getReliefAssessmentContext',
        summary: 'Actual assignments and independent current fine actions',
        querystring: contract(S.ASSESS),
        response: { 200: S.StaffContext, ...errors },
      },
    },
    (req) => store.read((tx) => F.staffContext(req, tx)),
  );
  app.get(
    '/staff/relief-intakes',
    {
      schema: {
        ...base,
        operationId: 'listAssignedReliefIntakes',
        summary:
          'Complete scoped submitted intake queue, oldest first, filtered before the page; resident drafts excluded; no limit on their number',
        description:
          'A page holds `limit` requests unless the list ends: `next_cursor` is null only at the end, whatever the size of the list. One request reads at most ' +
          `${F.QUEUE_READS} intakes, so with a filter that few of them match a page can hold fewer, or none, with \`next_cursor\` set: follow it to go on. ` +
          'A cursor belongs to its filters, assignments and access: with others, 400 INVALID_CURSOR. A request whose family record needs correcting is listed ' +
          'with `family_check`, without naming the family; opening it gives the same reason.',
        querystring: S.QueueQuery,
        response: { 200: S.StaffQueue, ...errors },
      },
    },
    (req) => store.read((tx) => F.queue(req, tx, req.query)),
  );
  app.get(
    '/staff/relief-intakes/:id',
    {
      schema: {
        ...base,
        operationId: 'getAssignedReliefIntake',
        summary: 'Current family and assignment; draft is not visible',
        params: id,
        querystring: contract(S.ASSESS),
        response: { 200: S.StaffDetail, ...errors },
      },
    },
    (req) => store.read((tx) => F.staffDetail(req, tx, req.params.id)),
  );
  app.post(
    '/staff/relief-intakes/:id/start-assessment',
    {
      schema: {
        ...base,
        operationId: 'startAssignedReliefIntakeAssessment',
        summary: 'Record review start only; no rule or stock prerequisite or effect',
        params: id,
        body: S.Start,
        response: { 200: S.AssessmentOutcome, ...errors },
      },
    },
    (req) => write(req, 'start_assessment', S.ASSESS, (tx) => F.start(req, tx, req.params.id, req.body)),
  );
  app.get(
    '/staff/relief-assessment-commands/:uuid',
    {
      schema: {
        ...base,
        operationId: 'recoverReliefAssessmentCommand',
        summary: 'Own immutable review original plus independently scoped current',
        params: uuid,
        querystring: contract(S.ASSESS),
        response: { 200: S.AssessmentOutcome, ...errors },
      },
    },
    (req) => store.read((tx) => F.recoverAssessment(req, tx, req.params.uuid)),
  );
  app.get(
    '/staff/relief-intake-assignments/:person_id',
    {
      schema: {
        ...base,
        operationId: 'getReliefIntakeAssignmentControl',
        summary: 'Normal visible target assignment control; person_id is explicit',
        params: person,
        querystring: contract(S.ASSIGN),
        response: { 200: S.AssignmentControl, ...errors },
      },
    },
    (req) => store.read((tx) => F.assignmentControl(req, tx, req.params.person_id)),
  );
  app.put(
    '/staff/relief-intake-assignments/:person_id',
    {
      schema: {
        ...base,
        operationId: 'setReliefIntakeAssignment',
        summary: 'Actual Grant or Revoke changes one versioned binding; no implicit fine grants',
        params: person,
        body: S.AssignBody,
        response: { 200: S.AssignmentOutcome, ...errors },
      },
    },
    (req) => write(req, req.body.active ? 'assign' : 'revoke', S.ASSIGN, (tx) => F.assign(req, tx, req.params.person_id, req.body)),
  );
  app.get(
    '/staff/relief-intake-assignment-commands/:uuid',
    {
      schema: {
        ...base,
        operationId: 'recoverReliefIntakeAssignmentCommand',
        summary: 'Own immutable assignment original and current authorized target',
        params: uuid,
        querystring: contract(S.ASSIGN),
        response: { 200: S.AssignmentOutcome, ...errors },
      },
    },
    (req) => store.read((tx) => F.recoverAssignment(req, tx, req.params.uuid)),
  );
};
