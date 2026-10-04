import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { VERIFY_CHECK_KEYS } from '../../data/collections.ts';
import { errorResponses } from '../../lib/errors.ts';
import { staffGuard } from '../access/service.ts';
import { barangayFilter } from '../reference/barangay-ref.ts';
import { ResidentRecord } from '../residents/schemas.ts';
import {
  ID_TYPES, citizenVerification, decideVerification, revokeVerification, submitVerification, verificationDetail, verificationQueue,
} from './service.ts';

const bearer = [{ bearerAuth: [] }];
const STATUSES = ['Pending Review', 'Resubmitted', 'Approved', 'Rejected', 'Revoked'] as const;

const Checks = z.object(Object.fromEntries(VERIFY_CHECK_KEYS.map((k) => [k, z.boolean()])) as Record<(typeof VERIFY_CHECK_KEYS)[number], z.ZodBoolean>)
  .meta({ id: 'VerifyChecks', description: 'The six review checks (portal verify-review.ts): details, ID photo, ID matches, face, residency, no duplicate' });
const Rejection = z.object({ reason: z.string(), fixes: z.string(), when: z.string() });

const Submission = z.object({
  id: z.string(), attempt: z.number().int(), status: z.enum(STATUSES), id_type: z.string(),
  id_scan_file_id: z.string().nullable(), selfie_file_id: z.string().nullable(), submitted_at: z.string(), decided_at: z.string().nullable(),
  decided_by: z.string().nullable(), checks: Checks.nullable(), rejection: Rejection.nullable(), source: z.enum(['app', 'seed']),
}).meta({ id: 'VerificationSubmission' });

const CitizenVerification = z.object({
  status: z.string().meta({ description: 'Account status: Unverified, Pending Review, Resubmitted, Approved or Rejected' }),
  access_level: z.enum(['Verified', 'Unverified']),
  capabilities: z.record(z.string(), z.boolean()),
  blocked: z.boolean(),
  can_submit: z.boolean(),
  next_status: z.enum(['Pending Review', 'Resubmitted']),
  waiting_days: z.number().int().nullable(),
  rejection: Rejection.nullable().meta({ description: 'The reason and what to fix, shown on the rejected screen' }),
  current: Submission.nullable(),
  attempts: z.number().int(),
  id_types: z.array(z.string()),
}).meta({ id: 'CitizenVerification' });

const QueueRow = Submission.extend({
  resident_id: z.string(), resident_no: z.string(), name: z.string(), barangay: z.string(), barangay_id: z.string(),
  account_status: z.string(), blocked: z.boolean(), waiting_days: z.number().int().nullable(), can_review: z.boolean(),
}).meta({ id: 'VerificationQueueRow' });

const DecisionResult = z.object({ submission: QueueRow, resident: ResidentRecord });

export const verificationRoutes: FastifyPluginAsyncZod = async (app) => {
  const store = app.deps.store;

  app.get('/citizen/verification', {
    schema: {
      tags: ['verification'], operationId: 'getMyVerification', summary: 'My verification status (waiting / rejected screens)',
      security: bearer, response: { 200: CitizenVerification, ...errorResponses(401, 403) },
    },
  }, async (req) => citizenVerification(req));

  app.post('/citizen/verification', {
    schema: {
      tags: ['verification'], operationId: 'submitVerification', summary: 'Submit (or resubmit) my verification',
      description: 'Upload the ID photo (purpose id_scan) and the selfie (purpose selfie) to POST /files first. The first submission becomes Pending Review; one after a rejection becomes Resubmitted. 409 VERIFICATION_OPEN while one is waiting, ALREADY_VERIFIED, VERIFICATION_BLOCKED for a confirmed duplicate.',
      security: bearer,
      body: z.object({ id_type: z.enum(ID_TYPES), id_scan_file_id: z.uuid(), selfie_file_id: z.uuid(), terms_accepted: z.literal(true) }),
      response: { 201: CitizenVerification, ...errorResponses(400, 401, 403, 409) },
    },
  }, async (req, reply) => {
    const out = await submitVerification(req, req.body);
    return reply.code(201).send(out);
  });

  app.get('/staff/verification-queue', {
    preHandler: staffGuard({ tab: 'residents', sub: 'Verification queue' }),
    schema: {
      tags: ['verification'], operationId: 'listVerificationQueue', summary: 'Verification queue (your barangays, oldest first)',
      description: '`status`: open (default: Pending Review and Resubmitted), all, or one status.',
      security: bearer,
      querystring: z.object({
        status: z.enum(['open', 'all', ...STATUSES]).optional(), barangay: z.string().optional(), barangay_id: z.uuid().optional(),
        q: z.string().trim().max(100).optional(), cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(50),
      }),
      response: { 200: z.object({ items: z.array(QueueRow), total: z.number().int(), next_cursor: z.string().nullable() }), ...errorResponses(400, 401, 403) },
    },
  }, async (req) => {
    const q = req.query;
    const brgy = await barangayFilter(store, { barangay: q.barangay, barangay_id: q.barangay_id });
    return verificationQueue(req, { ...(q.status ? { status: q.status } : {}), ...(q.q ? { q: q.q } : {}), ...(q.cursor ? { cursor: q.cursor } : {}), limit: q.limit }, brgy);
  });

  app.get('/staff/verification/:id', {
    preHandler: staffGuard({ tab: 'residents', sub: 'Verification queue' }),
    schema: {
      tags: ['verification'], operationId: 'getVerification', summary: 'One verification (the review page)',
      description: 'Includes the six checks, the standard rejection reasons and earlier attempts. Open the ID and selfie with GET /files/{id}/url.',
      security: bearer, params: z.object({ id: z.uuid() }),
      response: {
        200: z.object({
          submission: QueueRow, resident: ResidentRecord, history: z.array(Submission),
          checks: z.array(z.object({ key: z.string(), step: z.string(), label: z.string() })),
          rejections: z.array(z.object({ reason: z.string(), fixes: z.string() })),
        }),
        ...errorResponses(401, 403, 404),
      },
    },
  }, async (req) => verificationDetail(req, req.params.id));

  app.post('/staff/verification/:id/decision', {
    schema: {
      tags: ['verification'], operationId: 'decideVerification', summary: 'Approve or reject a verification',
      description: 'Needs the Verify action on Verification queue. Approve only with all six checks true (422 CHECKS_INCOMPLETE); reject needs a reason the resident reads and what to fix. 409 NOT_OPEN once decided, VERIFICATION_BLOCKED for a confirmed duplicate.',
      security: bearer, params: z.object({ id: z.uuid() }),
      body: z.discriminatedUnion('decision', [
        z.object({ decision: z.literal('approve'), checks: Checks }),
        z.object({ decision: z.literal('reject'), reason: z.string().trim().min(3).max(300), fixes: z.string().trim().min(3).max(500), checks: Checks.partial().optional() }),
      ]),
      response: { 200: DecisionResult, ...errorResponses(400, 401, 403, 404, 409, 422) },
    },
  }, async (req) => decideVerification(req, req.params.id, req.body));

  app.post('/staff/residents/:id/verification/revoke', {
    schema: {
      tags: ['verification'], operationId: 'revokeVerification', summary: 'Revoke a resident\'s verification',
      description: 'The resident becomes unverified (status Rejected) with the reason on record and may submit again. Requests already filed are not changed. Needs the Verify action on Verification queue.',
      security: bearer, params: z.object({ id: z.string().min(1) }), body: z.object({ reason: z.string().trim().min(10).max(300) }),
      response: { 200: z.object({ submission: Submission, resident: ResidentRecord }), ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req) => revokeVerification(req, req.params.id, req.body.reason));
};
