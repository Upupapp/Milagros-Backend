import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { advisoryAnalytics, centreAnalytics, incidentAnalytics } from './analytics.ts';
import { sakunaSummary } from './summary.ts';
import { reliefDistribution } from './relief-distribution.ts';
import { BarangayIds, BY_PHASE, Day, ReceivedDecided, RegisterFilters } from './routes.ts';
import { CompareOut, CompareQuery, TestDataOut } from '../overview/envelope.ts';
import { Cards, SeriesHead } from '../overview/series-schema.ts';
const series = (keys: string[], what: string) =>
  z
    .object({ ...SeriesHead, cards: Cards(keys) })
    .meta({ description: `API-DASHBOARDS §6 (GF-20): daily series for the ${what} figure cards, each under its block gate` });

const base = { tags: ['sakuna'], security: [{ bearerAuth: [] }] };
const counts = z.record(z.string(), z.number().int());
const n = z.number().int();
const block = <T extends z.ZodType>(data: T) =>
  z.object({
    status: z.enum(['available', 'partial', 'denied', 'unavailable']),
    reasons: z.array(z.string()),
    complete: z.boolean(),
    checked_at: z.string(),
    data: data.nullable(),
  });
const Excluded = z.object({ excluded_by_filter: z.literal(true) });
/** `month` above 731 days (ranges go up to 3660 days). */
const Bucket = z.enum(['day', 'week', 'month']);
const Trend = z.object({ bucket: Bucket, points: z.array(z.object({ start: z.string(), count: z.number().int() })) });
const Timing = z.object({ n, median_minutes: n.nullable(), p90_minutes: n.nullable(), basis: z.string() });
const Range = z.object({ from: z.string(), to: z.string(), basis: z.string() });
const NotAvailable = z.array(z.object({ metric: z.string(), reason: z.string() }));
const head = {
  can_export: z.boolean().meta({
    description: 'Q-56: whether the Sakuna overview export would be allowed for you (the same rule as GET /staff/overview-exports/sakuna)',
  }),
  generated_at: z.string(),
  timezone: z.literal('Asia/Manila'),
  range: Range,
  ...TestDataOut,
  compare: CompareOut,
};
const StepTiming = z.object({
  step: z.string(),
  from_phase: z.string(),
  to_phase: z.string(),
  n,
  median_minutes: n.nullable(),
  p90_minutes: n.nullable(),
  basis: z.string(),
});
const Summary = z
  .array(z.string())
  .meta({ description: 'Q-51: the fixed-template sentence for this source, when every figure it uses is available (OVERVIEW-SPEC §7.1)' });
const Levels = counts.meta({ description: 'info, warning and danger; they add up to in_effect_now' });

const CommandStats = z.object({
  total: n,
  by_phase: counts.meta({ description: BY_PHASE }),
  received_decided: ReceivedDecided,
  by_type: counts,
  by_barangay: z.array(z.object({ barangay_id: z.string(), barangay: z.string(), count: n })),
  by_source: counts,
  by_staff_channel: counts,
  by_reported_urgency: counts,
  by_reviewed_severity: counts,
  resolution: z.object({ active: n, closed_resolved: n, closed_referred: n, closed_unable_to_complete: n, legacy_closed: n }),
  trend: Trend,
  timings: z.object({
    to_first_validation: Timing,
    to_first_dispatch: Timing,
    to_first_responding: Timing.meta({
      description: 'GF-24: server receipt to the first server-recorded Responding (minutes), the same rules as to_first_dispatch',
    }),
    to_closure_approved: Timing,
    to_reported_arrival: Timing,
    excluded_adopted_legacy: n,
  }),
  step_timings: z.array(StepTiming).meta({
    description:
      'DB-11: per-step median and p90 (minutes) from the case phase timeline; null figures when n < step_timings_min_n; adopted legacy excluded',
  }),
  step_timings_min_n: n,
  active_now: n
    .nullable()
    .meta({ description: 'QA3-B02: command cases active now in scope (point in time, the non-date filters applied); null past the bound' }),
  active_now_reason: z.literal('ANALYTICS_LOCAL_LIMIT').nullable(),
  active_events: z
    .array(z.object({ event_id: z.string(), name: z.string(), started_on: z.string(), active_cases: n }))
    .meta({ description: 'Command events with at least one active case in scope, newest first (no active state is stored on events)' }),
});
const LegacyStats = z.object({
  open_now: n.meta({ description: 'QA3-B02: older-app reports open now (New or Acknowledged), point in time, with the non-date filters' }),
  total: n,
  by_status: counts,
  by_type: counts,
  by_barangay: z.array(z.object({ barangay: z.string(), count: n })),
  trend: Trend,
  timings: z.object({ to_acknowledge: Timing, to_close: Timing }),
});
const Listing = z.object({
  total: n,
  sample: n,
  by_reported_status: counts,
  manual_occupancy: z.object({
    label: z.literal('reported_manual_not_admissions'),
    items: z.array(
      z.object({
        centre_id: z.string(),
        name: z.string(),
        barangay: z.string(),
        capacity: n,
        reported_occupancy: n,
        reported_status: z.string(),
        is_sample: z.boolean(),
      }),
    ),
  }),
});
const Managed = z.object({
  basis: z.enum(['assigned', 'lgu_wide']).meta({
    description:
      '`assigned`: the centers assigned to the caller for readiness. `lgu_wide`: every managed center (Super Admin, or readiness private with a whole-LGU Sakuna scope).',
  }),
  assigned_centres: n,
  evaluated_centres: n,
  reported_open_centres: n,
  current_approved_centres: n,
  unknown_centres: n,
  present_people: n.nullable(),
  present_families: n.nullable(),
  reserved_people: n.nullable(),
  approved_capacity_people: n.nullable(),
  capacity_residual_people: n.nullable(),
  by_centre: z.array(
    z.object({
      centre_id: z.string(),
      name: z.string(),
      barangay: z.string(),
      reported_status: z.string().nullable(),
      present: n,
      present_families: n,
      reserved: n,
      capacity: n,
      residual: n,
      rooms: z.array(z.object({ room_id: z.string(), label: z.string().nullable(), present: n, reserved: n, limit: n.nullable() })),
    }),
  ),
  excluded: z.array(
    z.object({
      centre_id: z.string(),
      label: z.string(),
      reasons: z.array(z.string()),
      present: n.nullable().optional().meta({
        description:
          'People recorded inside a center that is left out (its approval ended, its setup changed): in none of the totals. Null when it could not be read.',
      }),
      present_families: n.nullable().optional(),
    }),
  ),
});
const Flows = z.object({
  bucket: Bucket,
  basis: z.literal('server_recorded_history'),
  points: z.array(
    z.object({ start: z.string(), arrived_people: n, checked_out_people: n, transfer_departed_people: n, transfer_received_people: n }),
  ),
  totals: z.object({ arrived_people: n, checked_out_people: n, transfer_departed_people: n, transfer_received_people: n }),
});
const Profiles = z.object({
  total: n,
  sample_origin: n,
  by_reported_status: counts,
  excluded_synthetic: n,
  reported_capacity: z.object({ label: z.literal('reported_not_approved'), people: n.nullable(), unknown_centres: n }),
});
const Roster = z.object({
  scope: z.literal('your_evacuation_offices_and_barangays'),
  present_people: n,
  by_centre: z.array(z.object({ centre_id: z.string(), name: z.string().nullable(), present_people: n, present_families: n })),
});
const ManagedAdvisories = z.object({
  created_in_range: n,
  by_state: counts,
  by_level: counts,
  by_audience: counts,
  in_effect_now: n,
  in_effect_by_level: Levels,
  expired_published: n,
  published_in_range: n,
  published_trend: Trend,
});
const LegacyAdvisories = z.object({
  created_in_range: n,
  by_status: counts,
  by_level: counts,
  in_effect_now: n,
  in_effect_by_level: Levels,
  notices_addressed: n,
  published_in_range: n,
  published_trend: Trend,
});

// Sakuna dashboard additions (owner, 30 Nov 2026): additive fields; an older client ignores them.
const ActiveIncidents = z
  .object({
    total: n.meta({
      description: 'Active command cases now (every phase but closed and legacy closed), the same set as command.data.active_now',
    }),
    awaiting_validation: n.meta({
      description:
        'Of total, the received reports still to validate (also those that need more information): not the ones already reviewed as a duplicate or not actionable. Counted over every active case, also past the 200 listed',
    }),
    with_location: n.meta({ description: 'Of total, the cases whose report carries both a latitude and a longitude' }),
    items: z
      .array(
        z.object({
          id: z.string().meta({ description: 'The command case id (opens /staff/command-incidents/{id})' }),
          reference_no: z.string(),
          type: z.enum(['sos', 'rescue', 'flood', 'fire', 'landslide', 'medical', 'road', 'other']),
          barangay: z.string().meta({ description: 'The barangay name' }),
          phase: z.enum(['received', 'validated', 'dispatched', 'responding', 'closure_review']),
          decision: z.enum(['validate', 'needs_information', 'duplicate', 'not_actionable']).nullable().meta({
            description:
              'What the review decided; null before one. A `received` report decided `duplicate` or `not_actionable` waits to be closed, not validated',
          }),
          lat: z.number().nullable().meta({ description: 'Reported latitude; null when the report has no location' }),
          lng: z.number().nullable().meta({ description: 'Reported longitude; null when the report has no location' }),
          updated_at: z.string(),
          sos: z.boolean().meta({ description: 'True for an SOS report (type sos)' }),
        }),
      )
      .meta({ description: 'Newest update first (then id), at most 200; total says how many there are' }),
  })
  .nullable()
  .meta({
    description:
      "Owner, 30 Nov 2026: the command cases active now for the Sakuna map, under the `command` block's gate and scope (Command & response View, command office and event assignment, Sakuna barangays) with the non-date filters (barangay_id, event_id, type, source). Every case listed is one you can open, so each carries its coordinates. Older-app reports (`legacy`) are not listed: they have no command phase. Null when the `command` block is denied or unavailable, or past the local bound (active_now_reason).",
  });
const InEffectItems = z
  .array(
    z.object({
      id: z.string().meta({ description: 'The S04 advisory id (opens /staff/alert-advisories/{id})' }),
      title: z.string(),
      level: z.enum(['danger', 'warning', 'info']),
      area_label: z.string().meta({
        description: '"Whole municipality" for a municipality-wide advisory, else its target communities by name, A to Z, comma-separated',
      }),
      published_at: z.string().nullable(),
      event_id: z.string().nullable().meta({ description: 'Always null: advisories are not linked to a disaster' }),
    }),
  )
  .nullable()
  .meta({
    description:
      'Owner, 30 Nov 2026: the S04 advisories in effect now that managed.data.in_effect_now counts (your advisory offices and barangays, office_id and level applied), newest publication first, at most 20. Older advisories are not listed (the app does not show them). Null when the `managed` block is denied or unavailable.',
  });
const NeedKey = z.enum(['infant', 'senior', 'pwd', 'medical', 'mobility', 'assisted_evacuation']);
const NeedCounts = z.object({ infant: n, senior: n, pwd: n, medical: n, mobility: n, assisted_evacuation: n });
const SupportNeeds = z
  .object({
    families_sheltered: n.meta({ description: 'Families with at least one member checked in now (as families_sheltered)' }),
    families_with_record: n.meta({ description: 'Of those, the families with a household vulnerability record' }),
    needs: z.array(z.object({ key: NeedKey, label: z.string(), families: n })).meta({
      description:
        'Every recorded need, always in this order: infant (Infant), senior (Senior citizen), pwd (Person with disability): a member marked "yes"; medical (Medical support during evacuation), mobility (Help with walking or moving), assisted_evacuation (Help to evacuate): a member whose support is "required". A family counts once per need and may count in several; "unknown" counts in none. Pregnancy and nursing are not recorded.',
    }),
    by_centre: z.array(z.object({ centre_id: z.string(), needs: NeedCounts })).meta({
      description:
        'Per center with anyone checked in (as roster.data.by_centre), families with each need; a family with members in two centers counts in both',
    }),
  })
  .nullable()
  .meta({
    description:
      'Owner, 30 Nov 2026: the recorded support needs of the families checked in now, from their household vulnerability records (any member). Needs Evacuee monitoring "View evacuee needs" as well as the roster; null otherwise (support_needs_reason).',
  });

export const sakunaAnalyticsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('cache-control', 'private, no-store');
    return payload;
  });
  await app.register(summaryRoutes);
  await app.register(reliefDistributionRoutes);
  app.get(
    '/staff/sakuna-analytics/incidents',
    {
      schema: {
        ...base,
        operationId: 'getIncidentAnalytics',
        summary: 'Incident figures per store from stored records, with server-recorded timings (Sakuna v2 §3)',
        description:
          'Blocks `command` (Command & response scope) and `legacy` (Incident reports scope) are each available, denied or unavailable (local bound: ANALYTICS_LOCAL_LIMIT). Range: inclusive Manila dates, default the last 90 days (as the register), at most 3660 (10 years, for historical imports). Timings: medians and p90 in minutes from server receipt to the first server-recorded validation, dispatch and approved closure; adopted legacy cases are excluded from timings; "arrived" uses staff-entered times and says so.',
        querystring: z.object({
          from: RegisterFilters.from,
          to: RegisterFilters.to,
          barangay_id: RegisterFilters.barangay_id,
          event_id: RegisterFilters.event_id,
          type: RegisterFilters.type,
          source: RegisterFilters.source,
          compare: CompareQuery,
        }),
        response: {
          200: z.object({
            contract: z.literal('sakuna-analytics-incidents-v1'),
            ...head,
            filters: z.record(z.string(), z.string().nullable()),
            command: block(z.union([CommandStats, Excluded])),
            legacy: block(z.union([LegacyStats, Excluded])),
            active: ActiveIncidents,
            not_available: NotAvailable,
            summary: Summary,
            series: series(['active', 'legacy_open', 'sos', 'legacy_sos', 'median_to_dispatch'], 'incident'),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => incidentAnalytics(req, req.query),
  );

  app.get(
    '/staff/sakuna-analytics/evacuation-centres',
    {
      schema: {
        ...base,
        operationId: 'getCentreAnalytics',
        summary: 'Evacuation center figures: manual listing, admission-backed occupancy, daily evacuee flows (Sakuna v2 §3)',
        description:
          "`listing`: legacy centers (Evacuation centers), occupancy typed in by hand and labeled so. `profiles`: managed center profiles as reported (Center profiles, the sub behind the Evacuation centers page). `roster`: people recorded present per center within the caller's evacuation office and barangay scope (Evacuee monitoring; no office: denied EVAC_OFFICE_UNASSIGNED). `managed`: managed centers with approved readiness and a counter (Center readiness, View readiness private): every managed center for a Super Admin or a whole-LGU Sakuna scope (`basis: lgu_wide`), otherwise the centers assigned to the caller (`basis: assigned`); others are excluded with reasons, never zero; a narrower scope with no assigned readiness center: denied READINESS_CENTRE_UNASSIGNED. `flows`: people arriving, checking out and transferring per day from the immutable evacuation history (Evacuee monitoring, office and barangay scope). Synthetic-arrival centers are excluded.",
        querystring: z.object({
          from: Day.optional(),
          to: Day.optional(),
          barangay_id: z.string().min(1).max(64).optional(),
          compare: CompareQuery,
        }),
        response: {
          200: z.object({
            contract: z.literal('sakuna-analytics-centres-v1'),
            ...head,
            filters: z.record(z.string(), z.string().nullable()),
            listing: block(Listing),
            profiles: block(Profiles),
            roster: block(Roster),
            managed: block(Managed),
            flows: block(Flows),
            open_centres: n.nullable().meta({
              description:
                "Owner, 30 Nov 2026: centers with anyone checked in now (the roster's centers: Evacuee monitoring, your evacuation offices and barangays; synthetic-arrival centers excluded). Null when the roster is denied or unavailable",
            }),
            families_sheltered: n.nullable().meta({
              description:
                "Owner, 30 Nov 2026: families with at least one member checked in now, under the roster's scope (each family once, even across centers). New as a total: roster.data.by_centre[].present_families is per center, and managed.data.present_families counts only approved readiness centers. Null when the roster is denied or unavailable",
            }),
            support_needs: SupportNeeds,
            support_needs_reason: z.enum(['ROSTER_NOT_AVAILABLE', 'NEEDS_NOT_GRANTED']).nullable().meta({
              description: 'Why support_needs is null: the roster is denied or unavailable, or you do not hold "View evacuee needs"',
            }),
            not_available: NotAvailable,
            summary: Summary,
            series: series(['present', 'capacity_left'], 'evacuation center'),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => centreAnalytics(req, req.query),
  );

  app.get(
    '/staff/sakuna-analytics/advisories',
    {
      schema: {
        ...base,
        operationId: 'getAdvisoryAnalytics',
        summary: 'Advisory figures for S04 and legacy advisories (Sakuna v2 §3)',
        description:
          'State and level totals count advisories created in the range; trends count publications in the range. S04 needs an advisory office assignment (none: denied ALERT_OFFICE_UNASSIGNED). `managed` is the set GET /staff/alert-advisories lists (the board and the library); `legacy` is older advisories (GET /advisories), which neither lists and the app does not show, so add them to `managed` only as a separate, labeled figure. `summary` counts `managed` only (BE-14, QA-04 M3). No scheduled state, no category and no real delivery data exist (see not_available).',
        querystring: z.object({
          from: Day.optional(),
          to: Day.optional(),
          office_id: z.uuid().optional(),
          level: z.enum(['info', 'warning', 'danger']).optional(),
          event_id: RegisterFilters.event_id.meta({
            description:
              'Owner, 30 Nov 2026: accepted for the Sakuna dashboard, but advisories carry no disaster link, so it is not applied; when sent, not_available says so (metric event_id)',
          }),
          compare: CompareQuery,
        }),
        response: {
          200: z.object({
            contract: z.literal('sakuna-analytics-advisories-v1'),
            ...head,
            filters: z.record(z.string(), z.string().nullable()),
            managed: block(ManagedAdvisories),
            legacy: block(LegacyAdvisories),
            in_effect_items: InEffectItems,
            not_available: NotAvailable,
            summary: Summary,
            series: series(['in_effect', 'legacy_in_effect'], 'advisory'),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => advisoryAnalytics(req, req.query),
  );
};

const DamageSummary = z.object({
  basis: z.string(),
  barangays_assessed: n,
  assessments_submitted: n,
  barangays_in_scope: n,
  by_barangay: z.array(z.object({ barangay_id: z.string(), barangay: z.string(), submitted: n })),
});
const StockSummary = z.object({
  authority: z.literal('test_only'),
  lots: n,
  low_stock_lots: n,
  unknown_lots: n.meta({
    description: 'Lots with no declared opening: low stock unknown, never counted as not low (the block is partial)',
  }),
  items_low: z.array(
    z.object({
      lot_id: z.string(),
      lot_code: z.string(),
      item_id: z.string(),
      item: z.string(),
      warehouse_id: z.string(),
      warehouse: z.string(),
      available: z.string().nullable(),
      line: z.string(),
      unit_code: z.string(),
    }),
  ),
});
const ReliefSummary = z.object({
  basis: z.string(),
  authority: z.literal('test_only'),
  releases_in_range: n,
  pending_review: n
    .nullable()
    .meta({ description: 'Relief requests in the review queue now (= GET /staff/relief-review-queue items); null with a reason' }),
  pending_review_reason: z
    .enum(['ANALYTICS_LOCAL_LIMIT', 'NOT_BY_BARANGAY', 'NOT_BY_EVENT'])
    .nullable()
    .meta({ description: 'NOT_BY_EVENT (owner, 30 Nov 2026): with event_id, the review queue is not split by disaster' }),
  by_warehouse: z.array(z.object({ warehouse_id: z.string(), warehouse: z.string(), releases: n })),
  relief_by_barangay: z
    .array(
      z.object({
        barangay_id: z.string(),
        barangay: z.string(),
        releases: n.meta({ description: 'Releases in the range for families of this barangay' }),
        families: n.meta({ description: 'Distinct families those releases went to' }),
      }),
    )
    .meta({
      description:
        "Owner, 30 Nov 2026: the releases counted in releases_in_range, by the barangay each was authorized for (the relief intake's barangay); barangays with at least one release, most releases first (then most families, then name). Only barangays in your Sakuna scope and, with barangay_id, that barangay",
    }),
  relief_by_item: z
    .array(
      z.object({
        item: z.string().meta({ description: 'The relief item name' }),
        quantity: z.string().meta({ description: 'Exact decimal string: the released quantities added up' }),
        unit: z.string().meta({ description: 'The unit code the quantity is in; an item released in two units has a row per unit' }),
      }),
    )
    .meta({
      description: 'Owner, 30 Nov 2026: what the releases counted in releases_in_range gave out, per item and unit, item name A to Z',
    }),
});

const summaryRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/staff/sakuna-analytics/summary',
    {
      schema: {
        ...base,
        operationId: 'getSakunaSummaryAnalytics',
        summary: 'Damage assessments submitted, low-stock lots and relief releases for the Sakuna overview (DB-12)',
        description:
          '`damage`: barangays with a submitted or validated assessment whose latest submission falls in the range (Damage & needs View + damage office; none: denied DAMAGE_OFFICE_UNASSIGNED). `stock`: lots at or below their item low-stock line, now (Relief & logistics View + relief office; test_only until Q-26; lots with no opening make it partial SOME_LOTS_UNKNOWN). `relief`: physical relief releases recorded in the range (Relief & logistics). Each block has its own gate; 403 NO_ACCESS only with neither sub. Range default: the last 90 days.',
        querystring: z.object({
          from: Day.optional(),
          to: Day.optional(),
          barangay_id: z.string().min(1).max(64).optional().meta({
            description:
              '`damage` of that barangay, `relief` handed out to its families from any warehouse the caller may see (30 Dec 2026; before, only warehouses standing in it), `pending_review` its own families’ requests (null NOT_BY_BARANGAY before), `stock` of the warehouses in it',
          }),
          event_id: RegisterFilters.event_id.meta({
            description:
              'Owner, 30 Nov 2026: the `relief` block: releases whose relief intake is mapped to a relief cycle linked to this disaster ("none": to no disaster); the review queue is then not counted (NOT_BY_EVENT). Sakuna review, 23 Dec 2026: `damage` counts only this disaster’s assessments and `situation_reports` only its saved reports. `stock` and `preparedness` belong to no disaster and are not filtered',
          }),
          compare: CompareQuery,
        }),
        response: {
          200: z.object({
            contract: z.literal('sakuna-analytics-summary-v1'),
            ...head,
            filters: z.record(z.string(), z.string().nullable()),
            damage: block(DamageSummary),
            stock: block(StockSummary),
            relief: block(ReliefSummary),
            not_available: NotAvailable,
            preparedness: block(
              z.object({
                basis: z.literal('validated_and_current_today'),
                barangays_in_scope: n,
                current: n,
                by_group: z.object({ validated: n, pending: n, stale: n, unassessed: n }),
              }),
            ).meta({
              description:
                'GF-26 (S-s5): barangays with a validated assessment current today, of the barangays in scope (= GET /staff/barangay-preparedness groups.validated); Barangay preparedness View',
            }),
            situation_reports: block(
              z.object({
                basis: z.literal('created_at'),
                kind: z.literal('situation'),
                total: n,
                bucket: z.literal('day'),
                points: z.array(z.object({ start: z.string(), count: n })),
              }),
            ).meta({
              description:
                'GF-26 (S-s8): saved situation reports per day you may open (Reports & executive View, each report access-checked)',
            }),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      return sakunaSummary(req, req.query);
    },
  );
};

const ItemFigures = {
  item_id: z.string(),
  item: z.string().meta({ description: 'The relief item name' }),
  unit: z.string().meta({ description: 'The unit code; an item released in two units has a row per unit' }),
  quantity: z.string().meta({ description: 'Exact decimal string: the released quantities added up' }),
  releases: n,
};
const reliefDistributionRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/staff/sakuna-analytics/relief-distribution',
    {
      schema: {
        ...base,
        operationId: 'getSakunaReliefDistribution',
        summary: 'Relief distribution report: relief releases in a period by barangay and item, with the newest releases',
        description:
          "Owner, 1 Dec 2026 (Reports & executive › Relief distribution). The physical relief releases recorded in the range (stock_release movements in your relief warehouses, as the Sakuna overview's relief block counts them), grouped by the barangay each release was authorized for and by item and unit, with totals and the newest 25 releases. Relief & logistics View and a relief office are required (none: 403 RELIEF_OFFICE_UNASSIGNED); only barangays in your Sakuna scope are named, and a release with no recorded barangay or one outside your barangays is counted under left_out (without barangay_ids). Families are counted, never named. Range default: the last 90 days.",
        querystring: z.object({
          from: Day.optional(),
          to: Day.optional(),
          barangay_ids: BarangayIds,
          event_id: RegisterFilters.event_id.meta({
            description: 'Releases whose relief intake is mapped to a relief cycle linked to this disaster ("none": to no disaster)',
          }),
        }),
        response: {
          200: z.object({
            contract: z.literal('sakuna-relief-distribution-v1'),
            generated_at: z.string(),
            timezone: z.literal('Asia/Manila'),
            range: Range,
            filters: z.object({ barangay_ids: z.array(z.string()), event_id: z.string().nullable() }),
            authority: z.literal('test_only'),
            ...TestDataOut,
            totals: z.object({
              releases: n,
              families: n.meta({ description: 'Distinct families the releases went to' }),
              releases_without_family: n,
              barangays: n,
            }),
            by_barangay: z
              .array(
                z.object({
                  barangay_id: z.string(),
                  barangay: z.string(),
                  releases: n,
                  families: n,
                  items: z.array(z.object(ItemFigures)),
                }),
              )
              .meta({ description: 'Most releases first, then most families, then name' }),
            by_item: z.array(z.object({ ...ItemFigures, families: n, barangays: n })).meta({ description: 'Item name A to Z, then unit' }),
            newest: z
              .array(
                z.object({
                  recorded_at: z.string(),
                  barangay: z.string(),
                  item: z.string(),
                  quantity: z.string(),
                  unit: z.string(),
                  warehouse: z.string(),
                }),
              )
              .meta({ description: 'The newest 25 releases in the report, newest first; no family or person is named' }),
            left_out: z.object({ no_barangay_recorded: n, outside_your_barangays: n }),
            not_available: NotAvailable,
          }),
          ...errorResponses(400, 401, 403, 409),
        },
      },
    },
    async (req) => reliefDistribution(req, req.query),
  );
};
