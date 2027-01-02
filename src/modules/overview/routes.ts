import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { block, CompareOut, CompareQuery, TestDataOut } from './envelope.ts';
import { getProcessingDays, listBudgets, removeBudget, setBudget, setProcessingDays } from './inputs.ts';
import { TULONG_AGE_BANDS, serviceAnalytics } from './service-analytics.ts';
import { residentAnalytics } from './resident-analytics.ts';
import { paymentAnalytics } from './payment-analytics.ts';
import { overviewExport, type Format } from './exports.ts';
import { OVERVIEW_PAGES } from './policy.ts';
import { SOURCES } from '../sakuna-insights/register.ts';
import { Cards, SeriesHead, gated } from './series-schema.ts';
import { SECTORS } from '../registry/people.ts';

/** A real calendar date (YYYY-MM-DD); 2026-02-31 is refused. */
const Day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
  .refine((d) => {
    const t = Date.parse(`${d}T00:00:00Z`);
    return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d;
  }, 'Not a real calendar date');
const base = { tags: ['overview'], security: [{ bearerAuth: [] }] };
const n = z.number().int();
const nn = z.number().nullable();
const Head = {
  can_export: z.boolean().meta({
    description:
      'Q-56: whether GET /staff/overview-exports/{page} would let you export this overview (the same rule); the portal shows Export summary exactly then',
  }),
  generated_at: z.string(),
  timezone: z.literal('Asia/Manila'),
  range: z.object({ from: z.string(), to: z.string(), basis: z.string() }),
  filters: z.record(z.string(), z.string().nullable()),
  ...TestDataOut,
  compare: CompareOut,
  not_available: z.array(z.object({ metric: z.string(), reason: z.string() })),
  summary: z.array(z.string()).meta({
    description:
      'Q-51: up to three fixed-template sentences built only from available blocks (OVERVIEW-SPEC §7); the export prints the same',
  }),
};
const Trend = z.object({ bucket: z.enum(['day', 'week']), points: z.array(z.object({ start: z.string(), count: n })) });
const HoursWaiting = n.meta({
  description: 'Whole hours waited so far (3 h 45 min is 3): say the wait from this, not from the rounded days',
});
const Oldest = z
  .object({
    id: z.string(),
    reference_no: z.string(),
    type_name: z.string(),
    barangay: z.string(),
    since: z.string(),
    days_waiting: z.number(),
    hours_waiting: HoursWaiting,
  })
  .nullable();
const Days = z.object({ basis: z.string(), n, median_days: nn, p90_days: nn });

const Queue = z.object({
  by_status: z
    .record(z.string(), n)
    .meta({ description: 'Requests now by stored status; each equals GET /staff/requests?status=<it> total' }),
  open: n,
  total: n,
  filed_in_range: n,
  filed_by_status: z.record(z.string(), n).meta({ description: 'Requests filed in range, by their status now' }),
  filed_trend: Trend,
  decided_in_range: z.object({ total: n, approved: n, rejected: n }),
  time_to_decide: Days,
  released_in_range: n,
  turnaround: Days.extend({
    median_working_days: nn,
    p90_working_days: nn,
    distribution_working_days: z.array(
      z.object({
        working_days: z.string(),
        count: n,
        within: n.meta({
          description:
            'GF-22: released requests in this bucket whose processing time (to Mark to Release, or to the release when direct) was within their own service published time',
        }),
        over: n.meta({ description: 'GF-22: over their own service published time' }),
        no_target: n.meta({ description: 'GF-22: their service publishes no processing time (within + over + no_target = count)' }),
      }),
    ),
  }),
  ready_in_range: n.meta({
    description: 'Requests that reached Mark to Release (or a release directly) in range: the end of the processing time (QA1-05)',
  }),
  to_ready: z.object({ basis: z.string(), n, median_working_days: nn, p90_working_days: nn }),
  within_published_time: z
    .object({ basis: z.literal('submitted_to_mark_to_release'), n, count: n, services_with_target: n })
    .nullable()
    .meta({
      description:
        'Requests that became ready in range, of services with a target (Q-58); {n: 0} when nothing did; null when no service has a target',
    }),
  overdue_open: n.nullable().meta({
    description: 'Requests still being processed (not at Mark to Release) past their service target; null when no service has a target',
  }),
  awaiting_release: z
    .object({
      statuses: z.array(z.string()),
      total: n,
      items: z.array(
        Oldest.unwrap().extend({
          status: z.string(),
          amount_approved_centavos: nn.optional().meta({
            description: 'Tulong only: the amount the office approved, in centavos; null when none was recorded',
          }),
        }),
      ),
    })
    .meta({ description: 'Approved or at Mark to Release, oldest approval first (at most 50; total is all)' }),
  stages: z.array(z.object({ status: z.string(), open: n, days_in_stage: Days, oldest: Oldest })),
  services: z.array(
    z.object({
      service_key: z.string(),
      item: z.string(),
      status: z.string(),
      switched_off: z.boolean().meta({
        description:
          'DOKYU-TWO-SERVICES.md: a Dokyu service taken out of the app (Archived). Listed only while it has requests here (open now, or filed or moved in range); always false in Tulong',
      }),
      open: n,
      open_with_flags: n,
      released_in_range: n,
      median_working_days: nn,
      p90_working_days: nn,
      ready_in_range: n,
      median_working_days_to_ready: nn,
      target_working_days: n.nullable(),
      within_target: z.object({ n, count: n }).nullable(),
      overdue_open: n.nullable(),
    }),
  ),
  oldest_open: Oldest,
  working_days_note: z.literal('weekends_excluded_holidays_not_counted'),
});
const Pickup = z.object({
  waiting: n,
  oldest: z
    .array(
      z.object({
        id: z.string(),
        reference_no: z.string(),
        type_name: z.string(),
        barangay: z.string(),
        since: z.string(),
        days_waiting: z.number(),
        hours_waiting: HoursWaiting,
      }),
    )
    .meta({ description: 'Oldest first, at most 50; waiting is the total' }),
});
const Fees = z.object({
  basis: z.literal('paid_at'),
  authority: z.literal('test_payments'),
  payments: n,
  gross_centavos: n,
  refunded_centavos: n,
  net_centavos: n,
});
const Cash = z.object({
  basis: z.literal('paid_at'),
  cash_released_centavos: n,
  cash_payouts: n,
  cash_payouts_without_amount: n,
  goods_payouts: n,
  service_payouts: n,
});
const SCell = z.object({
  value: n.nullable(),
  display: z.string(),
  suppressed: z.enum(['under_5', 'hidden', 'range']).nullable(),
  range: z
    .object({ min: n, max: n })
    .nullable()
    .meta({ description: 'For a hidden or combined count: the values the published figures allow (public, never a guess)' }),
});
const Classes = z.object({
  basis: z.string(),
  approved_applicants: n,
  by_class: z.record(z.string(), n),
  with_none_of_these: n,
  profile_not_found: n,
  note: z.literal('a_person_may_be_in_more_than_one'),
  by_age: z
    .array(
      z.object({
        band: z.enum(TULONG_AGE_BANDS),
        count: n.nullable().meta({ description: 'null when suppressed: show display as is' }),
        ...SCell.omit({ value: true }).shape,
      }),
    )
    .meta({
      description:
        'People served by age: each approved applicant once, by age today (Manila) from the profile date of birth; no date of birth or no profile is not_recorded. The bands add up to approved_applicants. Small numbers (owner, 30 Nov 2026), on the whole selection: with 1 to 4 approved applicants every band is hidden (count null, display "hidden") and by_age_hidden_table is true; otherwise a band of 1 to 4 is count null, suppressed under_5, display "<5", and 0 or 5 and more show exactly. None approved: every band 0',
    }),
  by_age_hidden_table: z.boolean().meta({ description: 'True when the age bands are hidden whole (show by_age_sentence instead)' }),
  by_age_sentence: z
    .string()
    .nullable()
    .meta({ description: '"Too few residents in this selection to show safely" when the age bands are hidden whole' }),
});
const Budgets = z.object({
  incomplete: z
    .boolean()
    .meta({ description: 'True when a program was left out (reason ANALYTICS_LOCAL_LIMIT); the block is then partial' }),
  programmes: z.array(
    z.object({
      service_key: z.string(),
      item: z.string(),
      reason: z.enum(['NO_BUDGET_ENTERED', 'ANALYTICS_LOCAL_LIMIT']).nullable(),
      budget: z
        .object({
          id: z.string(),
          version: n,
          amount_centavos: n,
          period: z.object({ from: z.string(), to: z.string() }),
          set_by: z.string(),
          updated_at: z.string(),
          cash_released_centavos: n,
          cash_payouts_without_amount: n.meta({
            description: 'Cash payouts in the period with no stored amount: the peso figure is then not complete (QA2-07)',
          }),
          cash_released_scope: z.enum(['whole_lgu', 'your_barangays']),
          set_aside_centavos: z.null(),
          set_aside_reason: z.literal('APPROVED_AMOUNTS_NOT_STORED'),
          remaining_centavos: n.nullable(),
          remaining_reason: z.literal('SCOPED_TO_BARANGAYS').nullable(),
        })
        .nullable(),
    }),
  ),
});
const WeekdayWeeks = z
  .object({
    basis: z.literal('submitted_at'),
    from: z.string(),
    to: z.string(),
    not_filtered_by_dates: z.literal(true),
    weekdays: z.array(z.string()),
    weeks: z.array(
      z.object({
        start: z.string().meta({ description: 'Monday' }),
        days: z.array(
          z.object({
            date: z.string(),
            weekday: n.meta({ description: '1 Monday … 7 Sunday' }),
            count: n.nullable().meta({ description: 'null for a day after today' }),
          }),
        ),
      }),
    ),
  })
  .meta({
    description: 'GF-21: requests filed per weekday in the last six Monday-start weeks (this week included), whatever the dates above',
  });
const BudgetMonths = z
  .object({
    basis: z.literal('paid_at'),
    range_to: z.string(),
    programmes: z.array(
      z.object({
        service_key: z.string(),
        item: z.string(),
        period: z.object({ from: z.string(), to: z.string() }),
        cash_released_scope: z.string(),
        months: z.array(z.object({ month: z.string().meta({ description: 'YYYY-MM' }), cash_released_centavos: n })),
      }),
    ),
  })
  .meta({
    description: 'GF-23: cash released per month of each shown budget period; the months add up to the budget cash_released_centavos',
  });
const ServiceSeries = z
  .object({
    ...SeriesHead,
    cards: Cards([
      'open',
      'released',
      'mark_to_release',
      'median_turnaround',
      'waiting_requirements',
      'fees',
      'decided',
      'cash',
      'budget_used',
      'median_to_decide',
      'waiting',
    ]),
    filed_by_weekday_week: gated(WeekdayWeeks),
    budget_cash_by_month: gated(BudgetMonths).optional().meta({ description: 'Tulong only' }),
  })
  .meta({ description: 'API-DASHBOARDS §6 (GF-20, GF-21, GF-23): daily series for the board charts, each under its block gate' });
const Target = z.object({
  service_key: z.string(),
  kind: z.string(),
  processing_days_max: n.nullable(),
  version: n,
  set_by: z.string().nullable(),
  updated_at: z.string().nullable(),
});
const Budget = z.object({
  id: z.string(),
  version: n,
  service_key: z.string(),
  period: z.object({ from: z.string(), to: z.string() }),
  amount_centavos: n,
  note: z.string().nullable(),
  set_by: z.string(),
  updated_at: z.string(),
});
const BudgetChange = z.object({
  action: z.enum(['set', 'removed']),
  at: z.string(),
  by: z.string(),
  period: z.object({ from: z.string(), to: z.string() }),
  from_centavos: n.nullable(),
  to_centavos: n.nullable(),
  note: z.string().nullable(),
});
export const overviewRoutes: FastifyPluginAsyncZod = async (app) => {
  await app.register(sectionRoutes);
  await app.register(overviewExportRoutes);
  app.get(
    '/staff/service-analytics',
    {
      schema: {
        ...base,
        operationId: 'getServiceAnalytics',
        summary: "Dokyu or Tulong overview figures from each request's status history (DB-20, DB-21)",
        description:
          'Blocks, each under its own sub: `queue` (Request queue / Applications; scoped as GET /staff/requests), `pickup` (Release & pickup / Payouts), Dokyu `fees` (Payments → Transactions; test payments, Q-20), Tulong `cash` (Payouts), `classes` (Applications; with `by_age`, people served by age, small numbers shown as "<5" or hidden) and `budgets` (Programs; Q-49). Range: inclusive Manila dates, default the last 30 days, at most 366. Working days exclude weekends only. Targets are the staff-entered processing_days_max (Q-58), null until set. API-DASHBOARDS.md §2.',
        querystring: z.object({
          kind: z.enum(['dokyu', 'tulong']),
          from: Day.optional(),
          to: Day.optional(),
          barangay_id: z.string().min(1).max(64).optional(),
          service_key: z.string().min(1).max(120).optional(),
          compare: CompareQuery,
        }),
        response: {
          200: z.object({
            contract: z.literal('service-analytics-v1'),
            kind: z.enum(['dokyu', 'tulong']),
            ...Head,
            queue: block(Queue),
            pickup: block(Pickup),
            fees: block(Fees).optional(),
            cash: block(Cash).optional(),
            classes: block(Classes).optional(),
            budgets: block(Budgets).optional(),
            series: ServiceSeries,
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      return serviceAnalytics(req, req.query);
    },
  );

  const Key = z.object({ key: z.string().min(1).max(120) });
  app.get(
    '/staff/services/:key/processing-days',
    {
      schema: {
        ...base,
        operationId: 'getServiceProcessingDays',
        summary: "A service's published processing time in working days, as staff entered it (Q-58)",
        params: Key,
        response: { 200: Target, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => getProcessingDays(req, req.params.key),
  );
  app.put(
    '/staff/services/:key/processing-days',
    {
      schema: {
        ...base,
        operationId: 'setServiceProcessingDays',
        summary: "Enter or clear a service's processing time in working days (Q-58; audited)",
        description:
          'The catalog\'s own "days" text is never parsed. Needs the catalog page and Approve on the service (or Super Admin; Q-57). null clears it. Actual actor only.',
        params: Key,
        body: z.object({ processing_days_max: n.min(0).max(365).nullable(), expected_version: n.min(0).optional() }).strict(),
        response: { 200: Target, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => setProcessingDays(req, req.params.key, req.body),
  );
  app.get(
    '/staff/tulong-programmes/:key/budgets',
    {
      schema: {
        ...base,
        operationId: 'listTulongProgrammeBudgets',
        summary: "A Tulong program's budgets by period (Q-49)",
        params: Key,
        response: {
          200: z.object({
            service_key: z.string(),
            item: z.string(),
            items: z.array(Budget),
            history: z.array(BudgetChange).meta({ description: 'Every change, newest first, from the audit log' }),
          }),
          ...errorResponses(401, 403, 404),
        },
      },
    },
    async (req) => listBudgets(req, req.params.key),
  );
  app.put(
    '/staff/tulong-programmes/:key/budget',
    {
      schema: {
        ...base,
        operationId: 'setTulongProgrammeBudget',
        summary: 'Enter a Tulong program budget for a period (Q-49; audited)',
        description:
          'Amount in centavos. One budget per program and period start (the same start updates it); periods may not overlap (409 BUDGET_PERIOD_OVERLAP). Needs Programs and Approve on the program (or Super Admin; Q-57). Actual actor only.',
        params: Key,
        body: z
          .object({
            period_from: Day,
            period_to: Day,
            amount_centavos: n.min(1).max(1_000_000_000_000).meta({ description: 'Above 0 (QA2-05), at most ₱10,000,000,000' }),
            note: z.string().max(200).optional().meta({ description: 'Optional, at most 200 characters; kept in the change history' }),
            expected_version: n.min(0).optional(),
          })
          .strict(),
        response: { 200: Budget, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => setBudget(req, req.params.key, req.body),
  );
  app.delete(
    '/staff/tulong-programmes/:key/budget',
    {
      schema: {
        ...base,
        operationId: 'removeTulongProgrammeBudget',
        summary: 'Remove a program budget entered by mistake (Q-49; audited)',
        params: Key,
        querystring: z.object({ period_from: Day, expected_version: z.coerce.number().int().min(0).optional() }),
        response: { 200: z.object({ removed: z.literal(true) }), ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => removeBudget(req, req.params.key, req.query.period_from, req.query.expected_version),
  );
};

// ---------------------------------------------------------------- D3: residents and payments
const Suppressed = z
  .object({
    rows: z.array(z.string()),
    columns: z.array(z.string()),
    cells: z.array(z.array(SCell)),
    row_totals: z.array(SCell),
    column_totals: z.array(SCell),
    total: n,
    hidden_table: z.boolean(),
    sentence: z
      .string()
      .nullable()
      .meta({ description: '"Too few residents in this selection to show safely" when the whole table is hidden' }),
    rule: z.object({ primary: z.string(), complementary: z.string(), totals: z.string(), table: z.string(), combined: z.string() }),
  })
  .meta({
    description:
      'Q-17, safe against the totals and across tables (API-DASHBOARDS §3.1): per barangay "<5" for 1–4, its row and column hidden, totals with a hidden count hidden, the table hidden when a count could still be worked out; several barangays are summed from their published tables (exact or a range). Show display as is',
  });
const Registrations = z.object({
  registered: n,
  registered_in_range: n,
  by_week: Trend,
  by_barangay: z.array(z.object({ barangay_id: z.string(), barangay: z.string(), registered: n })),
  note: z.literal('counts_only_no_population'),
});
const Verification = z.object({
  waiting: n,
  by_status: z.record(z.string(), n),
  oldest_waiting_days: nn,
  oldest_waiting_hours: nn.meta({ description: 'The same wait in whole hours' }),
  waiting_by_age: z.array(z.object({ band: z.string(), count: n })),
  waiting_by_day: z
    .array(z.object({ band: z.enum(['today', '1_day', '2_days_or_more']), count: n }))
    .meta({ description: 'GF-25: the board bands by Manila calendar days since submission (interim until Q-68); they add up to waiting' }),
  waiting_by_day_basis: z
    .literal('days_since_submission')
    .meta({ description: 'The bands count Manila calendar days since submission (the board bands, interim until Kim answers Q-68)' }),
  verified_in_range: n,
  rejected_in_range: n,
  time_to_verify: Days,
});
const Funnel = z.object({
  basis: z.string(),
  signed_up: n,
  submitted_verification: n,
  verified: n,
  id_issued: n.nullable(),
  id_issued_reason: z.enum(['NO_ACCESS', 'DIGITAL_ID_SCOPE_NARROWER']).nullable(),
  id_claimed: n.nullable(),
  id_claimed_reason: z.enum(['NO_ACCESS', 'DIGITAL_ID_SCOPE_NARROWER', 'NOT_RECORDED']).nullable(),
  id_claimed_recorded_since: z.string().nullable(),
});
const DigitalId = z.object({
  scope: z.string(),
  issued: n,
  by_status: z.record(z.string(), n),
  claimed: n.nullable(),
  not_claimed: n.nullable(),
  not_recorded: n,
  recorded_since: z.string().nullable(),
  claimed_basis: z.string(),
  verified_without_id: n.nullable(),
  verified_without_id_reason: z.literal('ANALYTICS_LOCAL_LIMIT').nullable(),
});
const Channels = z.object({
  resident_accounts: z.object({ app: n, basis: z.string() }),
  staff_entered_people: z.object({
    walk_in: n.nullable(),
    outreach: n.nullable(),
    not_recorded: n.nullable(),
    basis: z.string(),
    reason: z
      .literal('ANALYTICS_LOCAL_LIMIT')
      .nullable()
      .meta({ description: 'QA3-B08: past the bound the split is null and the block partial; the account count stays' }),
  }),
  recorded_since: z.string().nullable(),
  groups: z
    .array(
      z.object({
        key: z.enum(['resident_accounts', 'staff_entered_people']),
        label: z.string(),
        rows: z.array(z.object({ channel: z.enum(['app', 'walk_in', 'outreach', 'not_recorded']), count: n.nullable() })),
        recorded_since: z.string().nullable(),
      }),
    )
    .meta({ description: 'UX-42: two kinds of record shown as two lists; never add them together' }),
  not_summable: z.literal(true),
  added_in_range: z
    .array(
      z.object({
        group: z.enum(['resident_accounts', 'staff_entered_people']),
        channel: z.enum(['app', 'walk_in', 'outreach', 'not_recorded']),
        count: n.nullable(),
      }),
    )
    .meta({
      description:
        'GF-25: records added in the range by kind and channel (accounts by created_at, staff-entered people by created_at); the two groups are never summed; null past the household bound',
    }),
});
const Households = z.object({
  households: n,
  with_another_member_on_the_app: n.nullable(),
  with_another_member_reason: z.string().nullable(),
  note: z.string(),
});
const Demographics = z.object({
  basis: z.string(),
  unit: z.literal('barangay'),
  barangays: n,
  hidden_barangays: n,
  age_by_sex: Suppressed,
  not_stated: z.string().nullable().meta({
    description:
      'The line for under the table: who is in the "Not stated" column (sex not recorded yet, or prefers not to say), with numbers only where they may be shown; null when nobody is, or the table is hidden',
  }),
});
const PayRow = z.object({
  ref: z.string(),
  request_ref: z.string(),
  item: z.string(),
  barangay: z.string(),
  method: z.string(),
  amount_centavos: n,
  refunded_centavos: n,
  status: z.string(),
  created_at: z.string(),
  paid_at: z.string().nullable(),
  or_number: z.string().nullable().meta({ description: 'The paper Official Receipt number, when the cashier recorded one' }),
});
const Collections = z.object({
  basis: z.literal('paid_at'),
  payments: n,
  gross_centavos: n,
  refunded_centavos: n,
  net_centavos: n,
  average_centavos: n.nullable(),
  by_method: z.array(z.object({ method: z.string(), payments: n, net_centavos: n })),
  e_wallet_share: z.object({ e_wallet_net_centavos: n, of_net_centavos: n }).nullable(),
  by_service: z.array(z.object({ item: z.string(), payments: n, net_centavos: n })),
  net_by_day: z.object({ bucket: z.enum(['day', 'week']), points: z.array(z.object({ start: z.string(), net_centavos: n })) }),
  recent: z.array(PayRow),
});
const States = z.object({
  basis: z.literal('created_at'),
  started: n,
  by_status: z.record(z.string(), n),
  problems: z.object({ failed: n, expired: n, refunded: n }),
});
const Pending = z.object({ meaning: z.literal('started_not_yet_paid'), pending: n, oldest: z.array(PayRow) });
const Recon = z.object({
  basis: z.string(),
  days_in_range: n,
  days_reconciled: n,
  matched: n,
  discrepancies: n,
  by_kind: z.record(z.string(), n),
  matched_share: z.number().nullable().meta({
    description:
      'P-k6: matched ÷ (matched + discrepancies) over the reconciled days, percent with one decimal; the same days and basis as series.cards.matched_share; null when nothing was checked',
  }),
});
const NetByMethodByDay = z
  .object({
    basis: z.literal('paid_at'),
    bucket: z.literal('day'),
    methods: z.array(z.string()),
    points: z.array(z.object({ date: z.string(), GCash: n, Maya: n, Onsite: n })),
  })
  .meta({ description: 'GF-26: net centavos per method per day; the days add up to collections.by_method' });
const RangeQuery = { from: Day.optional(), to: Day.optional(), barangay_id: z.string().min(1).max(64).optional(), compare: CompareQuery };
const Method = z.enum(['GCash', 'Maya', 'Onsite']);
/** The Residents overview's sector filter (owner, 7 Dec 2026): the registry's sector keys (GET /staff/registry/people `sector`). */
const Sector = z.enum(SECTORS);
const SectorQuery = Sector.optional().meta({
  description:
    "Sectors filter: every figure counts only residents in this sector, by the registry's rule (the record's flags; senior also by age 60+; living people who have not moved out). `households` counts the households with at least one member in it. Scope is unchanged. Any other value is 400 VALIDATION_FAILED",
});

const sectionRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/staff/resident-analytics',
    {
      schema: {
        ...base,
        operationId: 'getResidentAnalytics',
        summary: 'Residents overview figures: registered, verification, funnel, Resident IDs, channels, age × sex (DB-30)',
        description:
          'Counts only: no census or population figure (Q-52). Blocks: `registrations`, `funnel`, `channels`, `demographics` (Resident registry), `verification` (Verification queue), `households` (Households), `digital_id` (Resident ID tab, key `digital-id` → Resident IDs). Age × sex is suppressed on the server (Q-17). Resident ID claimed and the staff registration channel are recorded from `recorded_since`; older records are "not recorded" (Q-53, Q-60). Default range 30 days. API-DASHBOARDS.md §3. Optional `sector` (owner, 7 Dec 2026) narrows every figure to the residents in that sector; it is echoed as `sector` and `filters.sector`.',
        querystring: z.object({ ...RangeQuery, sector: SectorQuery }),
        response: {
          200: z.object({
            contract: z.literal('resident-analytics-v1'),
            ...Head,
            sector: Sector.nullable().meta({
              description: 'The sector every figure is counted for (the `sector` asked); null for every resident',
            }),
            registrations: block(Registrations),
            verification: block(Verification),
            funnel: block(Funnel),
            digital_id: block(DigitalId),
            channels: block(Channels),
            households: block(Households),
            demographics: block(Demographics),
            series: z
              .object({
                ...SeriesHead,
                recorded_since: z.object({ id_claimed: z.string().nullable() }),
                cards: Cards(['waiting', 'verified', 'claimed', 'median_to_verify', 'resubmitted']),
              })
              .meta({ description: 'API-DASHBOARDS §6 (GF-20): daily series for the Residents figure cards, each under its block gate' }),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      return residentAnalytics(req, req.query);
    },
  );

  app.get(
    '/staff/payment-analytics',
    {
      schema: {
        ...base,
        operationId: 'getPaymentAnalytics',
        summary: 'Payments overview figures; test payments only (DB-32, Q-20)',
        description:
          'Blocks `collections` (paid in range, net of refunds, by method and service), `states` (payments started in range by stored state), `pending` (now; "started, not yet paid"), all under Transactions; `reconciliation` (Reconciliation, LGU-wide only). Always test_data with MOCK_PAYMENTS and test_payments_only. No bank transfer, deposits or treasury confirmation. API-DASHBOARDS.md §3.2.',
        querystring: z.object({
          ...RangeQuery,
          method: Method.optional().meta({
            description: 'One payment method; reconciliation is not by method and is then unavailable (NOT_BY_METHOD)',
          }),
        }),
        response: {
          200: z.object({
            contract: z.literal('payment-analytics-v1'),
            ...Head,
            test_payments_only: z.literal(true),
            collections: block(Collections),
            states: block(States),
            reconciliation: block(Recon),
            pending: block(Pending),
            series: z
              .object({
                ...SeriesHead,
                cards: Cards(['collected', 'payments', 'pending', 'failed_or_expired', 'e_wallet_share', 'matched_share', 'refunded']),
                net_by_method_by_day: gated(NetByMethodByDay),
              })
              .meta({
                description:
                  'API-DASHBOARDS §6 (GF-20, GF-26): daily series for the Payments figure cards and P-1, each under its block gate',
              }),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      return paymentAnalytics(req, req.query);
    },
  );
};

// ---------------------------------------------------------------- Q-50: overview exports
const EXPORT_TYPES: Record<Format, string> = {
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
const overviewExportRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/staff/overview-exports/:page',
    {
      schema: {
        ...base,
        operationId: 'exportOverview',
        summary: "An overview's figures as .pdf, .xlsx or .docx, with the page's filters, gates and scope (Q-50; audited)",
        description:
          'Pages: sakuna, dokyu, tulong, residents, payments. The same reads as the overview, so a block the caller cannot see is written as not available, and age × sex and the Tulong age bands (`classes.by_age`) keep their suppression. `prepared_for` (optional, trimmed, at most 120 characters) is printed in the header and recorded in the audit (overview.export). Who may export (Q-56, interim): Sakuna, Export reports; Residents, the Export action; Dokyu, Tulong and Payments: 403 EXPORT_POLICY_PENDING. A refused export is audited (overview.export_refused). Actual actor only. Above 5,000 rows: 409 EXPORT_TOO_LARGE.',
        params: z.object({ page: z.enum(OVERVIEW_PAGES) }),
        querystring: z.object({
          format: z.enum(['pdf', 'xlsx', 'docx']),
          prepared_for: z.string().max(200).optional().meta({ description: 'Free text, at most 120 characters after trimming' }),
          from: Day.optional(),
          to: Day.optional(),
          barangay_id: z.string().min(1).max(64).optional(),
          service_key: z.string().min(1).max(120).optional(),
          // QA2-02: exactly the filters of the page's JSON endpoints; each applies where its endpoint takes it.
          type: z.string().max(40).optional(),
          source: z.enum(SOURCES).optional(),
          event_id: z.union([z.uuid(), z.literal('none')]).optional(),
          office_id: z.uuid().optional(),
          level: z.enum(['info', 'warning', 'danger']).optional(),
          method: Method.optional(),
          sector: SectorQuery,
        }),
        response: { 200: z.any().meta({ description: 'The file bytes' }), ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req, reply) => {
      const { format, ...q } = req.query;
      const r = await overviewExport(req, req.params.page, format, q);
      return reply
        .header('content-type', EXPORT_TYPES[format])
        .header('content-disposition', `attachment; filename="${r.filename}"`)
        .header('x-export-rows', String(r.rows))
        .header('cache-control', 'no-store')
        .header('x-content-type-options', 'nosniff')
        .send(Buffer.from(r.bytes));
    },
  );
};
