// Dashboards DB-04, DB-10, DB-11: compare=previous, test_data, in-effect advisories by level and per-step timings,
// added to the Sakuna v2 analytics without changing what a v1.5 client reads.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';
import { commandFixture } from '../command-fixtures.ts';
import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';
import { STEP_MIN_N, stepTimings } from '../../src/modules/sakuna-insights/analytics.ts';
import { figures, previousRange } from '../../src/modules/overview/envelope.ts';

type Clock = { set(iso: string): void };
const t = (min: number) => new Date(Date.parse('2026-10-01T00:00:00Z') + min * 60_000).toISOString();
/** One case: received at minute 0, then each phase at the given minute. */
const kase = (steps: Record<string, number>) => ({
  received_at: t(0),
  public_updates: [{ phase: 'received', recorded_at: t(0) }, ...Object.entries(steps).map(([phase, m]) => ({ phase, recorded_at: t(m) }))],
});

describe('Dashboards: Sakuna analytics extensions (DB-04, DB-10, DB-11)', () => {
  it('step timings: median and p90 per step match a hand-computed fixture; fewer than 5 cases give null figures', () => {
    // received→validated: 10, 20, 30, 40, 50 → median 30 (3rd), p90 50 (ceil(4.5)=5th).
    const cases = [10, 20, 30, 40, 50].map((v) => kase({ validated: v, dispatched: v + 5 }));
    const steps = stepTimings(cases);
    assert.deepEqual(
      steps.map((s) => s.step),
      [
        'received_to_validated',
        'validated_to_dispatched',
        'dispatched_to_responding',
        'responding_to_closure_review',
        'closure_review_to_closed',
      ],
    );
    assert.deepEqual(steps[0], {
      step: 'received_to_validated',
      from_phase: 'received',
      to_phase: 'validated',
      n: 5,
      median_minutes: 30,
      p90_minutes: 50,
      basis: 'server_recorded_at',
    });
    assert.equal(steps[1]!.n, 5);
    assert.equal(steps[1]!.median_minutes, 5);
    assert.deepEqual([steps[2]!.n, steps[2]!.median_minutes, steps[2]!.p90_minutes], [0, null, null], 'no case reached responding');
    // Four cases: n is shown, the figures are not.
    const four = stepTimings(cases.slice(0, 4));
    assert.equal(STEP_MIN_N, 5);
    assert.deepEqual([four[0]!.n, four[0]!.median_minutes, four[0]!.p90_minutes], [4, null, null]);
    // A step counts from the first time `from` was reached to the first `to` after it; a reopened case counts once.
    const reopened = kase({ validated: 10, dispatched: 30, responding: 60, closure_review: 100, closed: 200 });
    reopened.public_updates.push({ phase: 'validated', recorded_at: t(300) }, { phase: 'dispatched', recorded_at: t(400) });
    const r = stepTimings([reopened, reopened, reopened, reopened, reopened]);
    assert.deepEqual(
      r.map((s) => s.median_minutes),
      [10, 20, 30, 40, 100],
    );
  });

  it('previous period and figure paths', () => {
    assert.deepEqual(previousRange({ from: '2026-10-13', to: '2026-11-11', basis: 'x' }), {
      from: '2026-09-13',
      to: '2026-10-12',
      basis: 'x',
    });
    assert.deepEqual(previousRange({ from: '2026-03-01', to: '2026-03-01', basis: 'x' }), {
      from: '2026-02-28',
      to: '2026-02-28',
      basis: 'x',
    });
    assert.deepEqual(
      figures(
        { total: 2, by: { a: 1 }, median: null, trend: [{ start: 'x', count: 1 }], s: [{ step: 'k', n: 3, label: 'x' }] },
        { skip: ['trend'], arrays: { s: 'step' } },
      ),
      { total: 2, 'by.a': 1, median: null, 's.k.n': 3 },
    );
  });

  describe('over HTTP', () => {
    let app: FastifyInstance;
    let call: ReturnType<typeof caller>;
    let sa: H;
    beforeEach(async () => {
      app = await buildDemoApp();
      call = caller(app);
      sa = bearer(await signIn(app, staff('sa')));
    });
    afterEach(() => app.close());
    const get = async (path: string, h: H, status = 200) => {
      const r = await call('GET', path, h);
      assert.equal(r.statusCode, status, r.body);
      return r.json();
    };
    const at = async (iso: string) => {
      (app.deps.clock as unknown as Clock).set(iso);
      sa = bearer(await signIn(app, staff('sa')));
    };

    it('incidents: compare=previous returns the previous period per block, under the same gates; test_data is set', async () => {
      await at('2026-10-09T15:00:00Z'); // 23:00 Manila; the next read is 01:00 the next Manila day
      const f = await commandFixture(app, sa);
      const legacy = (desc: string) =>
        call('POST', '/citizen/incidents', f.citizen, { client_uuid: randomUUID(), type: 'flood', description: desc });
      assert.equal((await legacy('Synthetic report on the first day')).statusCode, 201);
      await at('2026-10-09T17:00:00Z');
      for (const d of ['Synthetic report one on the second day', 'Synthetic report two on the second day'])
        assert.equal((await legacy(d)).statusCode, 201);
      const plain = await get('/staff/sakuna-analytics/incidents?from=2026-10-10&to=2026-10-10', sa);
      assert.equal(plain.compare, null, 'no compare unless asked');
      assert.equal(plain.test_data, true);
      assert.ok(plain.test_data_reasons.includes('MOCK_SIGN_IN'), plain.test_data_reasons);
      const body = await get('/staff/sakuna-analytics/incidents?from=2026-10-10&to=2026-10-10&compare=previous', sa);
      assert.equal(body.legacy.data.total, 2);
      assert.equal(body.command.data.total, 0);
      assert.deepEqual(body.compare.range, { from: '2026-10-09', to: '2026-10-09' });
      assert.equal(body.compare.basis, 'previous_period');
      assert.equal(body.compare.blocks.legacy.data.total, 1);
      assert.equal(body.compare.blocks.command.data.total, 1);
      assert.equal(body.compare.blocks.command.data['by_source.resident_app'], 1);
      assert.equal(body.compare.blocks.command.data['step_timings.received_to_validated.n'], 0);
      assert.ok(
        !Object.keys(body.compare.blocks.command.data).some((k) => k.startsWith('trend') || k.startsWith('by_barangay')),
        'no trends or lists',
      );
      // v1.5 fields are unchanged; the new ones are additive.
      assert.ok(body.command.data.timings.to_first_dispatch);
      assert.equal(body.command.data.step_timings.length, 5);
      assert.equal(body.command.data.step_timings_min_n, 5);
      // A denied block stays denied in the previous period: never 0.
      const auditor = await get(
        '/staff/sakuna-analytics/incidents?from=2026-10-10&to=2026-10-10&compare=previous',
        bearer(await signIn(app, staff('viewer'))),
      );
      assert.equal(auditor.command.status, 'denied');
      assert.equal(auditor.compare.blocks.command.status, 'denied');
      assert.equal(auditor.compare.blocks.command.data, null);
      assert.equal(auditor.compare.blocks.legacy.data.total, 1);
      assert.equal((await call('GET', '/staff/sakuna-analytics/incidents?compare=next', sa)).statusCode, 400);
    });

    it('incidents: a closed case appears in every step it went through; one case is too few for figures', async () => {
      await commandFixture(app, sa, 'closed');
      const body = await get('/staff/sakuna-analytics/incidents', sa);
      const steps = body.command.data.step_timings as Array<{ step: string; n: number; median_minutes: number | null }>;
      const validated = steps.find((s) => s.step === 'received_to_validated')!;
      assert.equal(validated.n, 1);
      assert.equal(validated.median_minutes, null, 'n < 5');
      assert.equal(steps.find((s) => s.step === 'closure_review_to_closed')!.n, 1);
    });

    it('advisories: in effect by level adds up to in effect now, per block; compare leaves point-in-time figures out', async () => {
      for (const [level, publish] of [
        ['info', true],
        ['warning', true],
        ['warning', true],
        ['danger', false],
      ] as const) {
        const d = await call('POST', '/staff/advisories', sa, {
          title: `Synthetic ${level} advisory`,
          body: 'Synthetic advisory body for dashboard tests',
          level,
        });
        assert.equal(d.statusCode, 201, d.body);
        if (publish)
          assert.equal(
            (await call('POST', `/staff/advisories/${d.json().id}/publish?expected_version=${d.json().version}`, sa)).statusCode,
            200,
          );
      }
      const body = await get('/staff/sakuna-analytics/advisories?compare=previous', sa);
      for (const b of ['legacy', 'managed'] as const) {
        const d = body[b].data;
        assert.deepEqual(Object.keys(d.in_effect_by_level).sort(), ['danger', 'info', 'warning']);
        assert.equal(d.in_effect_by_level.info + d.in_effect_by_level.warning + d.in_effect_by_level.danger, d.in_effect_now, b);
        assert.equal(
          d.published_in_range,
          d.published_trend.points.reduce((s: number, p: { count: number }) => s + p.count, 0),
          b,
        );
      }
      assert.ok(body.legacy.data.in_effect_by_level.warning >= 2);
      assert.equal(
        body.legacy.data.in_effect_by_level.danger,
        body.legacy.data.in_effect_now - body.legacy.data.in_effect_by_level.info - body.legacy.data.in_effect_by_level.warning,
      );
      const keys = Object.keys(body.compare.blocks.legacy.data);
      assert.ok(keys.includes('created_in_range') && keys.includes('published_in_range'));
      assert.ok(!keys.some((k) => k.startsWith('in_effect') || k.startsWith('expired')), keys.join());
    });

    it('evacuation centres: flow totals are the sum of the points; only flows are compared', async () => {
      const f = await normalArrivalFixture(app);
      await f.arrive();
      const body = await get('/staff/sakuna-analytics/evacuation-centres?compare=previous', f.operator);
      const flows = body.flows.data;
      assert.equal(
        flows.totals.arrived_people,
        flows.points.reduce((s: number, p: { arrived_people: number }) => s + p.arrived_people, 0),
      );
      assert.ok(flows.totals.arrived_people >= 1);
      assert.deepEqual(Object.keys(body.compare.blocks), ['flows']);
      assert.deepEqual(Object.keys(body.compare.blocks.flows.data).sort(), [
        'totals.arrived_people',
        'totals.checked_out_people',
        'totals.transfer_departed_people',
        'totals.transfer_received_people',
      ]);
    });
  });
});
