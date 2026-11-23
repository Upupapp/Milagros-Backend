// GF-20 to GF-26 (GRAPH-FIDELITY.md §10, API-DASHBOARDS §6): the daily series for the board charts. Synthetic demo data.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { daysOf, endOfDay, medianPerDay, perDay, statusAt, weekdayWeeks } from '../../src/modules/overview/series.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H, withRequiredFiles } from '../request-helpers.ts';

type Point = {
  date: string;
  value: number | null;
  n?: number;
  matched?: number | null;
  discrepancies?: number | null;
  share?: number | null;
};
type Card = {
  status: string;
  reasons: string[];
  data: null | {
    card: string;
    kind: string;
    points: Point[];
    value_7d_ago: number | null;
    value_30d_ago: number | null;
    null_reasons: string[];
  };
};
const sum = (c: Card) => c.data!.points.reduce((t, p) => t + (p.value ?? 0), 0);
const last = (c: Card) => c.data!.points[c.data!.points.length - 1]!.value;

describe('board series (GF-20 to GF-26)', () => {
  describe('the helpers', () => {
    const w = { today: '2026-11-11', firstDay: null };
    const range = { from: '2026-11-05', to: '2026-11-12' };
    it('end-of-day values, 7 and 30 days back, nothing after today', () => {
      const s = endOfDay('X', 'n', 'b', range, w, (end) => end);
      assert.equal(s.points.length, 8);
      assert.equal(s.points.at(-1)!.value, null, 'tomorrow is not known');
      assert.ok(s.null_reasons.includes('AFTER_TODAY'));
      assert.equal(s.value_7d_ago, Date.parse('2026-11-05T00:00:00+08:00'), 'the end of 4 Nov Manila');
      assert.equal(s.value_30d_ago, Date.parse('2026-10-13T00:00:00+08:00'));
      const before = endOfDay('X', 'n', 'b', range, { today: '2026-11-11', firstDay: '2026-11-08' }, () => 1);
      assert.deepEqual(
        before.points.slice(0, 4).map((p) => p.value),
        [null, null, null, 1],
      );
      assert.ok(before.null_reasons.includes('BEFORE_FIRST_RECORD'));
    });
    it('per day by the Manila day; a median needs 5 cases', () => {
      const p = perDay('X', 'n', 'b', range, w, [{ at: '2026-11-05T16:30:00Z' }, { at: '2026-11-05T15:00:00Z', weight: 3 }]);
      assert.deepEqual(
        p.points.slice(0, 2).map((x) => x.value),
        [3, 1],
        '15:00Z is the 5th in Manila, 16:30Z the 6th',
      );
      const m = medianPerDay(
        'X',
        'm',
        'b',
        range,
        w,
        [1, 2, 3, 4].map((v) => ({ at: '2026-11-06T02:00:00Z', value: v })),
      );
      assert.deepEqual([m.points[1]!.value, m.points[1]!.n], [null, 4]);
      const m5 = medianPerDay(
        'X',
        'm',
        'b',
        range,
        w,
        [1, 2, 3, 4, 9].map((v) => ({ at: '2026-11-06T02:00:00Z', value: v })),
      );
      assert.deepEqual([m5.points[1]!.value, m5.points[1]!.n], [3, 5]);
    });
    it('a status at an instant and the six Monday weeks', () => {
      const h = [
        { status: 'Submitted', at: '2026-11-01T00:00:00Z' },
        { status: 'Released', at: '2026-11-03T00:00:00Z' },
      ];
      assert.equal(statusAt(h, Date.parse('2026-10-31T00:00:00Z')), null);
      assert.equal(statusAt(h, Date.parse('2026-11-02T00:00:00Z')), 'Submitted');
      assert.equal(statusAt(h, Date.parse('2026-11-04T00:00:00Z')), 'Released');
      const wk = weekdayWeeks('2026-11-11', ['2026-11-10T02:00:00Z', '2026-10-01T02:00:00Z']);
      assert.equal(wk.weeks.length, 6);
      assert.equal(wk.weeks[5]!.start, '2026-11-09', 'Monday of this week');
      assert.equal(wk.from, '2026-10-05');
      assert.equal(wk.weeks[5]!.days[1]!.count, 1);
      assert.equal(wk.weeks[5]!.days[3]!.count, null, 'Thursday is after today');
      assert.equal(
        wk.weeks.flatMap((x) => x.days).reduce((t, d) => t + (d.count ?? 0), 0),
        1,
        '1 Oct is outside the six weeks',
      );
      assert.equal(daysOf({ from: '2026-10-30', to: '2026-11-02' }).join(','), '2026-10-30,2026-10-31,2026-11-01,2026-11-02');
    });
  });

  describe('over HTTP', () => {
    let app: FastifyInstance;
    let call: ReturnType<typeof caller>;
    let sa: H;
    let perlita: H;
    const clock = new ManualClock('2026-11-11T02:00:00.000Z');
    const get = async (path: string, h: H = sa) => {
      const r = await call('GET', path, h);
      assert.equal(r.statusCode, 200, r.body);
      return r.json();
    };
    before(async () => {
      app = await buildDemoApp({ SEED_DEMO_REQUESTS: 'true' }, { clock });
      call = caller(app);
      sa = bearer(await signIn(app, staff('sa')));
      perlita = bearer(await signIn(app, PERLITA));
      for (const purpose of ['School enrollment (synthetic)', 'Passport application (synthetic)']) {
        const r = await call(
          'POST',
          '/citizen/requests',
          perlita,
          await withRequiredFiles(app, perlita, {
            client_uuid: randomUUID(),
            service_key: 'mcro_live_birth',
            form_fields: {},
            purpose,
            payment_method: 'Onsite',
          }),
        );
        assert.equal(r.statusCode, 201, r.body);
      }
    });
    after(() => app.close());

    it('Dokyu: each card equals its figure; the heat grid and the split histogram add up', async () => {
      const b = await get('/staff/service-analytics?kind=dokyu&from=2026-10-13&to=2026-11-11');
      const c = b.series.cards as Record<string, Card>;
      assert.equal(b.series.today, '2026-11-11');
      assert.equal(last(c['open']!), b.queue.data.open, 'open at the end of today = open now');
      assert.equal(last(c['mark_to_release']!), b.pickup.data.waiting);
      assert.equal(sum(c['released']!), b.queue.data.released_in_range);
      assert.equal(sum(c['fees']!), b.fees.data.net_centavos);
      assert.equal(c['open']!.data!.points.length, 30);
      assert.equal(typeof c['open']!.data!.value_7d_ago, 'number');
      for (const p of c['median_turnaround']!.data!.points) if ((p.n ?? 0) < 5) assert.equal(p.value, null);
      const flagged = b.queue.data.services.reduce((t: number, s: { open_with_flags: number }) => t + s.open_with_flags, 0);
      assert.equal(last(c['waiting_requirements']!), flagged);
      for (const k of b.queue.data.turnaround.distribution_working_days) assert.equal(k.within + k.over + k.no_target, k.count);
      const wk = b.series.filed_by_weekday_week;
      assert.equal(wk.status, 'available');
      const inGrid = wk.data.weeks
        .flatMap((x: { days: Array<{ date: string; count: number | null }> }) => x.days)
        .filter((d: { date: string }) => d.date >= '2026-10-13');
      const trend = b.queue.data.filed_trend.points.filter((p: { start: string }) => p.start >= wk.data.from);
      assert.equal(
        inGrid.reduce((t: number, d: { count: number | null }) => t + (d.count ?? 0), 0),
        trend.reduce((t: number, p: { count: number }) => t + p.count, 0),
        'the grid equals filed_trend over the same days',
      );
    });

    it('Tulong: decided, cash and waiting equal their figures; months add up to the budget cash', async () => {
      const b = await get('/staff/service-analytics?kind=tulong&from=2026-10-13&to=2026-11-11');
      const c = b.series.cards as Record<string, Card>;
      assert.equal(last(c['open']!), b.queue.data.open);
      assert.equal(sum(c['decided']!), b.queue.data.decided_in_range.total);
      assert.equal(sum(c['cash']!), b.cash.data.cash_released_centavos);
      // QA5-02: Waiting for release is Approved + Mark to Release, as the card.
      assert.equal(last(c['waiting']!), b.queue.data.awaiting_release.total);
      assert.equal(typeof c['waiting']!.data!.value_7d_ago, 'number');
      assert.equal(typeof c['waiting']!.data!.value_30d_ago, 'number');
      assert.equal(c['budget_used']!.data, null);
      assert.deepEqual(c['budget_used']!.reasons, ['NO_BUDGET_ENTERED']);
      assert.equal(b.series.budget_cash_by_month.status, 'available');
      for (const p of b.series.budget_cash_by_month.data.programmes) {
        const budget = b.budgets.data.programmes.find((x: { service_key: string }) => x.service_key === p.service_key).budget;
        assert.equal(
          p.months.reduce((t: number, m: { cash_released_centavos: number }) => t + m.cash_released_centavos, 0),
          budget.cash_released_centavos,
        );
      }
    });

    it('Residents: the cards equal the queue; bands add up to waiting; claims wait for the recorded-since date', async () => {
      const b = await get('/staff/resident-analytics?from=2026-10-13&to=2026-11-11');
      const c = b.series.cards as Record<string, Card>;
      assert.equal(last(c['waiting']!), b.verification.data.waiting);
      assert.equal(last(c['resubmitted']!), b.verification.data.by_status.Resubmitted);
      assert.equal(sum(c['verified']!), b.verification.data.verified_in_range);
      assert.equal(
        b.verification.data.waiting_by_day.reduce((t: number, x: { count: number }) => t + x.count, 0),
        b.verification.data.waiting,
      );
      assert.equal(
        b.channels.data.added_in_range.find((x: { group: string }) => x.group === 'resident_accounts').count,
        b.registrations.data.registered_in_range,
      );
      const since = b.series.recorded_since.id_claimed as string;
      if (c['claimed']!.data) for (const p of c['claimed']!.data.points) if (p.date < since.slice(0, 10)) assert.equal(p.value, null);
    });

    it('Payments: counts, money and methods equal the figures; matched share only on reconciled days', async () => {
      // One day reconciled through the route (nothing paid that day) and one synthetic reconciliation with 3 matched, 1 not.
      const rec = await call('POST', '/staff/reconciliation', sa, { date: '2026-11-10' });
      assert.ok([200, 201].includes(rec.statusCode), rec.body);
      await app.deps.store.repo(C.reconciliations).insert({
        date: '2026-11-09',
        by_user_id: 'synthetic',
        by: 'Synthetic test',
        totals: [{ method: 'GCash', count: 4, amount_centavos: 40000 }],
        matched: 3,
        discrepancies: [{ provider_ref: 'SYN-1', payment_ref: null, kind: 'missing_here', ours: null, theirs: 10000 }],
      } as never);
      const b = await get('/staff/payment-analytics?from=2026-10-13&to=2026-11-11');
      const ms = (b.series.cards as Record<string, Card>)['matched_share']!.data!.points;
      assert.deepEqual(
        ms.find((p) => p.date === '2026-11-09'),
        { date: '2026-11-09', value: 75, matched: 3, discrepancies: 1, share: 75 },
      );
      assert.deepEqual(
        ms.find((p) => p.date === '2026-11-10'),
        { date: '2026-11-10', value: null, matched: 0, discrepancies: 0, share: null },
      );
      assert.deepEqual(
        ms.find((p) => p.date === '2026-11-08'),
        { date: '2026-11-08', value: null, matched: null, discrepancies: null, share: null },
      );
      // P-k6 (QA-7): the card uses the same days and basis as the series, the last day of the range included.
      await app.deps.store
        .repo(C.reconciliations)
        .insert({ date: '2026-11-11', by_user_id: 'synthetic', by: 'Synthetic test', totals: [], matched: 1, discrepancies: [] } as never);
      const b2 = await get('/staff/payment-analytics?from=2026-10-13&to=2026-11-11');
      const pts = (b2.series.cards as Record<string, Card>)['matched_share']!.data!.points.filter(
        (p) => p.matched !== null && p.matched !== undefined,
      );
      const m = pts.reduce((t, p) => t + (p.matched ?? 0), 0),
        d = pts.reduce((t, p) => t + (p.discrepancies ?? 0), 0);
      assert.deepEqual(
        [b2.reconciliation.data.matched, b2.reconciliation.data.discrepancies, b2.reconciliation.data.days_reconciled],
        [m, d, pts.length],
      );
      assert.equal(b2.reconciliation.data.matched_share, Math.round((m / (m + d)) * 1000) / 10);
      assert.ok(
        pts.some((p) => p.date === '2026-11-11'),
        'the last day is in both',
      );
      const c = b.series.cards as Record<string, Card>;
      assert.equal(sum(c['payments']!), b.collections.data.payments);
      assert.equal(sum(c['collected']!), b.collections.data.net_centavos);
      assert.equal(last(c['pending']!), b.pending.data.pending);
      const byMethod = b.series.net_by_method_by_day.data.points;
      for (const m of b.collections.data.by_method)
        assert.equal(
          byMethod.reduce((t: number, p: Record<string, number>) => t + p[m.method]!, 0),
          m.net_centavos,
          m.method,
        );
      const matched = c['matched_share']!;
      assert.equal(matched.data!.card, 'P-k6');
      const days = (await app.deps.store.repo(C.reconciliations).all()).filter((d) => d.date !== '2026-11-11'); // read before that day was added
      for (const p of matched.data!.points) {
        const r = days.find((d) => d.date === p.date);
        if (!r) {
          assert.deepEqual([p.value, p.matched, p.discrepancies, p.share], [null, null, null, null]);
          continue;
        }
        assert.deepEqual([p.matched, p.discrepancies], [r.matched, r.discrepancies.length]);
        const checked = r.matched + r.discrepancies.length;
        assert.equal(p.share, checked ? Math.round((r.matched / checked) * 1000) / 10 : null);
        assert.equal(p.value, p.share);
      }
      assert.ok(matched.data!.null_reasons.includes('NOT_RECONCILED'), 'days without a reconciliation are null with a reason');
    });

    it('Sakuna: active and SOS equal the figures; report to responding; capacity history is not stored', async () => {
      const i = await get('/staff/sakuna-analytics/incidents?from=2026-10-13&to=2026-11-11');
      assert.ok(i.command.data.timings.to_first_responding, 'GF-24');
      const ic = i.series.cards as Record<string, Card>;
      assert.equal(last(ic['active']!), i.command.data.active_now);
      assert.equal(last(ic['legacy_open']!), i.legacy.data.open_now, 'S-k1: older-app reports open now');
      assert.equal(sum(ic['sos']!), i.command.data.by_type.sos ?? 0);
      const e = await get('/staff/sakuna-analytics/evacuation-centres?from=2026-10-13&to=2026-11-11');
      const ec = e.series.cards as Record<string, Card>;
      if (e.roster.data) assert.equal(last(ec['present']!), e.roster.data.present_people);
      assert.equal(ec['capacity_left']!.data, null);
      assert.ok(['CAPACITY_HISTORY_NOT_STORED', ...ec['capacity_left']!.reasons].includes(ec['capacity_left']!.reasons[0]!));
      const a = await get('/staff/sakuna-analytics/advisories?from=2026-10-13&to=2026-11-11');
      assert.equal(last((a.series.cards as Record<string, Card>)['legacy_in_effect']!), a.legacy.data.in_effect_now);
      const s = await get('/staff/sakuna-analytics/summary?from=2026-10-13&to=2026-11-11');
      const list = await get('/staff/barangay-preparedness?limit=50');
      assert.equal(s.preparedness.data.current, list.groups.validated, 'x of 27 equals the list');
      assert.equal(s.preparedness.data.barangays_in_scope, list.total);
      assert.equal(
        s.situation_reports.data.points.reduce((t: number, p: { count: number }) => t + p.count, 0),
        s.situation_reports.data.total,
      );
    });

    it('QA5-02: Tulong waiting counts Approved and Mark to Release at each day end', async () => {
      const store = app.deps.store;
      const rows = (await store.repo(C.requests).all({ kind: 'tulong' })).filter((r) => ['Approved', 'Mark to Release'].includes(r.status));
      const b = await get('/staff/service-analytics?kind=tulong&from=2026-10-13&to=2026-11-11');
      assert.equal(last((b.series.cards as Record<string, Card>)['waiting']!), rows.length);
    });

    it('QA-5 S-k2: the previous period lists a count of 0 for a type the current period has', async () => {
      const r = await call('POST', '/citizen/incidents', perlita, {
        client_uuid: randomUUID(),
        type: 'flood',
        description: 'Synthetic flood report for the compare check',
      });
      assert.equal(r.statusCode, 201, r.body);
      const i = await get('/staff/sakuna-analytics/incidents?from=2026-11-01&to=2026-11-11&compare=previous');
      for (const block of ['command', 'legacy'] as const) {
        const cur = i[block].data as { by_type?: Record<string, number> } | null;
        const prev = i.compare.blocks[block].data as Record<string, number | null> | null;
        if (!cur || !prev || !cur.by_type) continue;
        for (const k of Object.keys(cur.by_type))
          assert.ok(`by_type.${k}` in prev, `${block}: by_type.${k} is listed in the previous period`);
      }
      const flood = (i.command.data?.by_type?.flood ?? 0) + (i.legacy.data?.by_type?.flood ?? 0);
      assert.ok(flood >= 1, 'the report is counted');
    });

    it('a series is denied with its block, never zeros', async () => {
      const tawad1 = bearer(await signIn(app, staff('tawad1')));
      const b = await get('/staff/service-analytics?kind=dokyu', tawad1);
      assert.equal(b.fees.status, 'denied');
      assert.deepEqual([b.series.cards.fees.status, b.series.cards.fees.data], ['denied', null]);
      assert.equal(b.series.cards.open.status, 'available');
    });
  });
});
