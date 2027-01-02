import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { staffGuard } from '../access/service.ts';
import { barangayFilter } from '../reference/barangay-ref.ts';
import { myDuplicates, reopenDuplicate, respondToDuplicate, settleDuplicate, staffDuplicate, staffDuplicates } from './service.ts';

const bearer = [{ bearerAuth: [] }];
const SUB = { tab: 'residents', sub: 'Duplicate accounts' };

const Match = z.object({ rule: z.string(), fields: z.array(z.string()), score: z.number().int() });
const DETAILS_CHANGED =
  'True when the accounts as they are now no longer match as they did when the pair was flagged: no rule matches any more, ' +
  'or another rule, other fields or another score. The pair itself is not re-scored or settled by this.';

const CitizenDuplicate = z
  .object({
    id: z.string(),
    ref: z.string(),
    detected_at: z.string(),
    status: z.enum(['open', 'settled']),
    resolution: z.enum(['same', 'different']).nullable(),
    citizen_response: z.enum(['confirmed', 'reported']).nullable(),
    can_respond: z.boolean(),
    other: z.object({
      barangay: z.string(),
      registered_at: z.string(),
      mobile: z.string().meta({ description: 'Masked: 09XX XXX 1234' }),
      verified: z.boolean(),
    }),
    matched: z.array(z.string()).meta({ description: 'The details that matched when the pair was flagged (kept as flagged).' }),
    matched_now: z
      .array(z.string())
      .nullable()
      .meta({ description: 'The details that match now, from the two accounts as they are; null when they no longer match by any rule.' }),
    details_changed: z.boolean().meta({ description: DETAILS_CHANGED }),
  })
  .meta({
    id: 'CitizenDuplicate',
    description:
      'A duplicate alert for the verified owner (mobile duplicate_account_details_screen). Nothing private from the other account is shown.',
  });

const Side = z.object({
  account_id: z.string(),
  resident_no: z.string(),
  name: z.string(),
  kind: z.string(),
  verified: z.boolean(),
  status: z.string(),
  blocked: z.boolean(),
  fields: z.array(z.tuple([z.string(), z.string()])),
});
const StaffDuplicate = z
  .object({
    id: z.string(),
    ref: z.string(),
    barangay: z.string(),
    status: z.enum(['open', 'settled']),
    resolution: z.enum(['same', 'different']).nullable(),
    outcome: z.string(),
    match: Match.meta({ description: 'What the matcher found when it flagged the pair. Never re-scored, so renaming cannot dodge it.' }),
    match_now: Match.nullable().meta({
      description: 'The same comparison on the two accounts as they are now; null when they no longer match by any rule.',
    }),
    details_changed: z.boolean().meta({ description: DETAILS_CHANGED }),
    detected_by: z.enum(['register', 'scan']),
    detected_at: z.string(),
    citizen_response: z.enum(['confirmed', 'reported']).nullable(),
    sides: z.array(Side),
    same: z.array(z.boolean()),
    can_reopen: z.boolean(),
    merged_request_ids: z.array(z.string()),
    history: z.array(z.object({ what: z.string(), by: z.string(), at: z.string() })),
    version: z.number().int(),
  })
  .meta({
    id: 'StaffDuplicate',
    description: 'A flagged pair side by side (portal pages/duplicates.ts). No password or ID photo is shown.',
  });

export const duplicateRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/citizen/duplicates',
    {
      schema: {
        tags: ['residents'],
        operationId: 'listMyDuplicates',
        summary: 'Duplicate alerts on my verified account',
        security: bearer,
        response: { 200: z.object({ items: z.array(CitizenDuplicate) }), ...errorResponses(401, 403) },
      },
    },
    async (req) => myDuplicates(req),
  );

  app.post(
    '/citizen/duplicates/:id/resolve',
    {
      schema: {
        tags: ['residents'],
        operationId: 'answerDuplicate',
        summary: 'Yes, this is me / No, this is not me',
        description:
          '`confirmed`: the other account stays unverified and can never be verified (it is not deleted). `reported`: flagged for the LGU to investigate; nothing is suspended. One answer per alert (409 ALREADY_ANSWERED).',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        body: z.object({ response: z.enum(['confirmed', 'reported']) }),
        response: { 200: CitizenDuplicate, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => respondToDuplicate(req, req.params.id, req.body.response),
  );

  app.get(
    '/staff/duplicates',
    {
      preHandler: staffGuard(SUB),
      schema: {
        tags: ['residents'],
        operationId: 'listDuplicates',
        summary: 'Flagged pairs in your barangays (reported first, then open)',
        security: bearer,
        description:
          "v1.1.1, all optional: `barangay` / `barangay_id` (403 outside your scope), `q` (pair ref, or either side's name or resident number), and `limit` + `cursor` " +
          "(the standard paging: pass the reply's `next_cursor` back). Without `limit` or `cursor` the whole list comes back as before; `total` is always the full filtered count.",
        querystring: z.object({
          status: z.enum(['open', 'settled']).optional(),
          barangay: z.string().optional(),
          barangay_id: z.uuid().optional(),
          q: z.string().trim().max(100).optional(),
          cursor: z.string().optional(),
          limit: z.coerce.number().int().min(1).max(200).optional(),
        }),
        response: {
          200: z.object({ items: z.array(StaffDuplicate), total: z.number().int(), next_cursor: z.string().nullable() }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => {
      const q = req.query;
      const barangay = await barangayFilter(req.server.deps.store, { barangay: q.barangay, barangay_id: q.barangay_id });
      return staffDuplicates(req, { status: q.status, barangay, q: q.q, cursor: q.cursor, limit: q.limit });
    },
  );

  app.get(
    '/staff/duplicates/:id',
    {
      preHandler: staffGuard(SUB),
      schema: {
        tags: ['residents'],
        operationId: 'getDuplicate',
        summary: 'One flagged pair (id or DUP ref)',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        response: { 200: StaffDuplicate, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => staffDuplicate(req, req.params.id),
  );

  app.post(
    '/staff/duplicates/:id/resolve',
    {
      preHandler: staffGuard(SUB),
      schema: {
        tags: ['residents'],
        operationId: 'settleDuplicate',
        summary: 'Same person (keep the verified account) or different people (needs Verify)',
        description:
          "Same person: the second sign-up is blocked and its open verification rejected as a duplicate; with `merge_requests` its requests move to the kept account in the same unit of work. A record that staff made (nobody signs in with it) always hands over its household members, care needs and past Tulong records; when the first account was itself settled as a second one, they go to the account that is kept there, and 409 `FIRST_PAIR_OPEN` while a pair that asks this is still open. Refused while the second account's family is inside an evacuation center or on the way to one (409 `DUPLICATE_STILL_INSIDE`). When the second account is the former head of a household that was combined into another one, its line there goes to the kept account, whose own empty household is then combined into the same one; 409 `KEPT_HOUSEHOLD_FIRST` says what has to be done first when that household isn't empty. Different people: it goes on to verification. Neither account is deleted.",
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        body: z.object({
          decision: z.enum(['same', 'different']),
          merge_requests: z.boolean().optional(),
          expected_version: z.number().int().min(1).optional(),
        }),
        response: { 200: StaffDuplicate, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => settleDuplicate(req, req.params.id, req.body),
  );

  app.post(
    '/staff/duplicates/:id/reopen',
    {
      preHandler: staffGuard(SUB),
      schema: {
        tags: ['residents'],
        operationId: 'reopenDuplicate',
        summary: 'Put a settled pair back on hold (needs Verify; not once the second sign-up is verified)',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        body: z.object({ reason: z.string().trim().min(10).max(500) }),
        response: { 200: StaffDuplicate, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => reopenDuplicate(req, req.params.id, req.body.reason),
  );
};
