import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { block, CompareOut, CompareQuery, TestDataOut } from './envelope.ts';
import { getProcessingDays, listBudgets, removeBudget, setBudget, setProcessingDays } from './inputs.ts';
import { serviceAnalytics } from './service-analytics.ts';

/** A real calendar date (YYYY-MM-DD); 2026-02-31 is refused. */
export const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD').refine((d) => {
  const t = Date.parse(`${d}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d;
}, 'Not a real calendar date');
const base = { tags: ['overview'], security: [{ bearerAuth: [] }] };
const n = z.number().int();
const nn = z.number().nullable();
export const Head = {
  generated_at: z.string(), timezone: z.literal('Asia/Manila'), range: z.object({ from: z.string(), to: z.string(), basis: z.string() }),
  filters: z.record(z.string(), z.string().nullable()), ...TestDataOut, compare: CompareOut,
  not_available: z.array(z.object({ metric: z.string(), reason: z.string() })),
};
export const Trend = z.object({ bucket: z.enum(['day', 'week']), points: z.array(z.object({ start: z.string(), count: n })) });
const Oldest = z.object({ id: z.string(), reference_no: z.string(), type_name: z.string(), barangay: z.string(), since: z.string(), days_waiting: z.number() }).nullable();
const Days = z.object({ basis: z.string(), n, median_days: nn, p90_days: nn });

const Queue = z.object({
  by_status: z.record(z.string(), n).meta({ description: 'Requests now by stored status; each equals GET /staff/requests?status=<it> total' }), open: n, total: n,
  filed_in_range: n, filed_trend: Trend, decided_in_range: z.object({ total: n, approved: n, rejected: n }), time_to_decide: Days, released_in_range: n,
  turnaround: Days.extend({ median_working_days: nn, p90_working_days: nn, distribution_working_days: z.array(z.object({ working_days: z.string(), count: n })) }),
  within_published_time: z.object({ n, count: n, services_with_target: n }).nullable().meta({ description: 'Releases in range of services that have a target (Q-58); null when none has one' }),
  overdue_open: n.nullable().meta({ description: 'Open requests past their service target; null when no service has a target' }),
  stages: z.array(z.object({ status: z.string(), open: n, days_in_stage: Days, oldest: Oldest })),
  services: z.array(z.object({
    service_key: z.string(), item: z.string(), status: z.string(), open: n, open_with_flags: n, released_in_range: n, median_working_days: nn, p90_working_days: nn,
    target_working_days: n.nullable(), within_target: z.object({ n, count: n }).nullable(), overdue_open: n.nullable(),
  })),
  oldest_open: Oldest, working_days_note: z.literal('weekends_excluded_holidays_not_counted'),
});
const Pickup = z.object({ waiting: n, oldest: z.array(z.object({ id: z.string(), reference_no: z.string(), type_name: z.string(), barangay: z.string(), since: z.string(), days_waiting: z.number() })) });
const Fees = z.object({ basis: z.literal('paid_at'), authority: z.literal('test_payments'), payments: n, gross_centavos: n, refunded_centavos: n, net_centavos: n });
const Cash = z.object({ basis: z.literal('paid_at'), cash_released_centavos: n, cash_payouts: n, cash_payouts_without_amount: n, goods_payouts: n, service_payouts: n });
const Classes = z.object({ basis: z.string(), approved_applicants: n, by_class: z.record(z.string(), n), with_none_of_these: n, profile_not_found: n, note: z.literal('a_person_may_be_in_more_than_one') });
const Budgets = z.object({
  programmes: z.array(z.object({
    service_key: z.string(), item: z.string(), reason: z.literal('NO_BUDGET_ENTERED').nullable(),
    budget: z.object({
      id: z.string(), version: n, amount_centavos: n, period: z.object({ from: z.string(), to: z.string() }), set_by: z.string(), updated_at: z.string(),
      cash_released_centavos: n, cash_released_scope: z.enum(['whole_lgu', 'your_barangays']), set_aside_centavos: z.null(), set_aside_reason: z.literal('APPROVED_AMOUNTS_NOT_STORED'),
      remaining_centavos: n.nullable(), remaining_reason: z.literal('SCOPED_TO_BARANGAYS').nullable(),
    }).nullable(),
  })),
});
const Target = z.object({ service_key: z.string(), kind: z.string(), processing_days_max: n.nullable(), version: n, set_by: z.string().nullable(), updated_at: z.string().nullable() });
const Budget = z.object({ id: z.string(), version: n, service_key: z.string(), period: z.object({ from: z.string(), to: z.string() }), amount_centavos: n, set_by: z.string(), updated_at: z.string() });

export const overviewRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get('/staff/service-analytics', {
    schema: {
      ...base, operationId: 'getServiceAnalytics', summary: 'Dokyu or Tulong overview figures from each request\'s status history (DB-20, DB-21)',
      description: 'Blocks, each under its own sub: `queue` (Request queue / Applications; scoped as GET /staff/requests), `pickup` (Release & pickup / Payouts), Dokyu `fees` (Payments → Transactions; test payments, Q-20), Tulong `cash` (Payouts), `classes` (Applications) and `budgets` (Programs; Q-49). Range: inclusive Manila dates, default the last 30 days, at most 366. Working days exclude weekends only. Targets are the staff-entered processing_days_max (Q-58), null until set. API-DASHBOARDS.md §2.',
      querystring: z.object({ kind: z.enum(['dokyu', 'tulong']), from: Day.optional(), to: Day.optional(), barangay_id: z.string().min(1).max(64).optional(), service_key: z.string().min(1).max(120).optional(), compare: CompareQuery }),
      response: {
        200: z.object({
          contract: z.literal('service-analytics-v1'), kind: z.enum(['dokyu', 'tulong']), ...Head,
          queue: block(Queue), pickup: block(Pickup), fees: block(Fees).optional(), cash: block(Cash).optional(), classes: block(Classes).optional(), budgets: block(Budgets).optional(),
        }),
        ...errorResponses(400, 401, 403),
      },
    },
  }, async (req, reply) => { reply.header('cache-control', 'private, no-store'); return serviceAnalytics(req, req.query); });

  const Key = z.object({ key: z.string().min(1).max(120) });
  app.get('/staff/services/:key/processing-days', {
    schema: { ...base, operationId: 'getServiceProcessingDays', summary: 'A service\'s published processing time in working days, as staff entered it (Q-58)', params: Key, response: { 200: Target, ...errorResponses(401, 403, 404) } },
  }, async (req) => getProcessingDays(req, req.params.key));
  app.put('/staff/services/:key/processing-days', {
    schema: {
      ...base, operationId: 'setServiceProcessingDays', summary: 'Enter or clear a service\'s processing time in working days (Q-58; audited)',
      description: 'The catalogue\'s own "days" text is never parsed. Needs the catalogue page and Approve on the service (or Super Admin; Q-57). null clears it. Actual actor only.',
      params: Key, body: z.object({ processing_days_max: n.min(0).max(365).nullable(), expected_version: n.min(0).optional() }).strict(),
      response: { 200: Target, ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req) => setProcessingDays(req, req.params.key, req.body));
  app.get('/staff/tulong-programmes/:key/budgets', {
    schema: { ...base, operationId: 'listTulongProgrammeBudgets', summary: 'A Tulong programme\'s budgets by period (Q-49)', params: Key, response: { 200: z.object({ service_key: z.string(), item: z.string(), items: z.array(Budget) }), ...errorResponses(401, 403, 404) } },
  }, async (req) => listBudgets(req, req.params.key));
  app.put('/staff/tulong-programmes/:key/budget', {
    schema: {
      ...base, operationId: 'setTulongProgrammeBudget', summary: 'Enter a Tulong programme budget for a period (Q-49; audited)',
      description: 'Amount in centavos. One budget per programme and period start (the same start updates it); periods may not overlap (409 BUDGET_PERIOD_OVERLAP). Needs Programs and Approve on the programme (or Super Admin; Q-57). Actual actor only.',
      params: Key, body: z.object({ period_from: Day, period_to: Day, amount_centavos: n.min(0).max(1_000_000_000_000), expected_version: n.min(0).optional() }).strict(),
      response: { 200: Budget, ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req) => setBudget(req, req.params.key, req.body));
  app.delete('/staff/tulong-programmes/:key/budget', {
    schema: {
      ...base, operationId: 'removeTulongProgrammeBudget', summary: 'Remove a programme budget entered by mistake (Q-49; audited)',
      params: Key, querystring: z.object({ period_from: Day, expected_version: z.coerce.number().int().min(0).optional() }),
      response: { 200: z.object({ removed: z.literal(true) }), ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req) => removeBudget(req, req.params.key, req.query.period_from, req.query.expected_version));
};
