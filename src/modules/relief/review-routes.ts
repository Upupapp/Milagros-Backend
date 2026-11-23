import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { Review, ReviewBody, ReviewDetail, ReviewSummary, ReviewOutcome } from './review-schemas.ts';
import { reviewQueue, reviewDetail, reviewHistory, recordReview, recoverReview } from './review.ts';
const base = { tags: ['sakuna'], security: [{ bearerAuth: [] }] },
  errors = errorResponses(400, 401, 403, 404, 409, 422, 429, 503),
  params = z.object({ id: z.uuid() });
const paging = { limit: z.coerce.number().int().min(1).max(20).default(20), cursor: z.string().max(2000).optional() };
export const reviewRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'private, no-store');
    return payload;
  });
  app.get(
    '/staff/relief-review-queue',
    {
      schema: {
        ...base,
        operationId: 'listReliefAdministrativeReviewQueue',
        summary: 'Scoped bounded current family draft administrative review queue',
        querystring: z.object({
          ...paging,
          query: z.string().max(120).optional(),
          review_status: z.enum(['all', 'unreviewed', 'needs_information', 'recommendation', 'stale']).default('all'),
        }),
        response: { 200: z.object({ items: z.array(ReviewSummary), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    (req) => store.read((tx) => reviewQueue(req, tx, req.query)),
  );
  app.get(
    '/staff/relief-requests/:id/review',
    {
      schema: {
        ...base,
        operationId: 'getReliefAdministrativeReview',
        summary: 'Current scoped draft and independent administrative review revision',
        params,
        response: { 200: ReviewDetail, ...errors },
      },
    },
    (req) => store.read((tx) => reviewDetail(req, tx, req.params.id)),
  );
  app.get(
    '/staff/relief-requests/:id/reviews',
    {
      schema: {
        ...base,
        operationId: 'listReliefAdministrativeReviews',
        summary: 'Private scoped immutable administrative review history, newest review first',
        params,
        querystring: z.object(paging),
        response: { 200: z.object({ items: z.array(Review), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    (req) => store.read((tx) => reviewHistory(req, tx, req.params.id, req.query)),
  );
  app.post(
    '/staff/relief-requests/:id/reviews',
    {
      schema: {
        ...base,
        operationId: 'recordReliefAdministrativeReview',
        summary: 'Actual authorized staff review; draft and stock remain unchanged',
        params,
        body: ReviewBody,
        response: { 200: ReviewOutcome, ...errors },
      },
    },
    (req) => store.run((tx) => recordReview(req, tx, req.params.id, req.body)),
  );
  app.get(
    '/staff/relief-review-commands/:id',
    {
      schema: {
        ...base,
        operationId: 'recoverOwnReliefAdministrativeReview',
        summary: 'Current-authorized own immutable review receipt with fresh detail; absence is not non-execution',
        params,
        response: { 200: ReviewOutcome, ...errors },
      },
    },
    (req) => store.read((tx) => recoverReview(req, tx, req.params.id)),
  );
};
