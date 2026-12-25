// Sakuna v2 §3: analytics from stored records, one block per source, under each source's own permission and scope.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { manilaDate } from '../../src/lib/time.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';
import { commandFixture } from '../command-fixtures.ts';
import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';
import { buckets, timing } from '../../src/modules/sakuna-insights/analytics.ts';

type Clock = { set(iso: string): void };

describe('Sakuna analytics (Sakuna v2 §3)', () => {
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

  it('median and p90 are nearest-rank over real values, null when there are none', () => {
    assert.deepEqual(timing([], 'x'), { n: 0, median_minutes: null, p90_minutes: null, basis: 'x' });
    assert.deepEqual(timing([30, 10, 20], 'x'), { n: 3, median_minutes: 20, p90_minutes: 30, basis: 'x' });
    assert.equal(buckets({ from: '2026-01-01', to: '2026-01-30', basis: '' }).bucket, 'day');
    const w = buckets({ from: '2026-01-01', to: '2026-06-30', basis: '' });
    assert.equal(w.bucket, 'week');
    assert.equal(w.starts[0], '2025-12-29', 'weeks start on Monday');
    assert.equal(buckets({ from: '2024-11-21', to: '2026-11-20', basis: '' }).bucket, 'week', '731 days is still weekly');
    const m = buckets({ from: '2016-11-25', to: '2026-11-20', basis: '' });
    assert.equal(m.bucket, 'month', 'ten years are monthly');
    assert.deepEqual([m.starts[0], m.starts[1], m.starts.at(-1), m.starts.length], ['2016-11-01', '2016-12-01', '2026-11-01', 121]);
    assert.equal(m.startOf('2020-02-29'), '2020-02-01');
  });

  it('counts command cases and legacy reports per store, with server-recorded timings', async () => {
    await at('2026-10-10T01:00:00Z');
    const f = await commandFixture(app, sa);
    const legacy = await call('POST', '/citizen/incidents', f.citizen, {
      client_uuid: randomUUID(),
      type: 'fire',
      description: 'Synthetic legacy analytics report',
    });
    assert.equal(legacy.statusCode, 201, legacy.body);
    await at('2026-10-10T01:30:00Z');
    const v = await f.request(
      'POST',
      `${f.path}/verify`,
      { client_uuid: randomUUID(), expected_version: f.bundle.incident.version, triage: f.triage },
      sa,
    );
    assert.equal(v.incident.phase, 'validated');
    const ack = await call('POST', `/staff/incidents/${legacy.json().id}/transition`, sa, { to: 'Acknowledged' });
    assert.equal(ack.statusCode, 200, ack.body);
    const body = await get('/staff/sakuna-analytics/incidents?from=2026-10-10&to=2026-10-10', sa);
    assert.equal(body.range.basis, 'server_received_at');
    const c = body.command.data;
    assert.equal(body.command.status, 'available');
    assert.equal(c.total, 1);
    assert.equal(c.by_phase.validated, 1);
    assert.equal(c.by_source.resident_app, 1);
    assert.equal(c.by_reviewed_severity.high, 1);
    assert.equal(c.resolution.active, 1);
    assert.equal(c.timings.to_first_validation.n, 1);
    assert.ok(Math.abs(c.timings.to_first_validation.median_minutes - 30) <= 1, JSON.stringify(c.timings));
    assert.equal(c.timings.to_closure_approved.n, 0);
    assert.equal(c.timings.to_closure_approved.median_minutes, null);
    assert.equal(c.timings.to_reported_arrival.basis, 'staff_reported_occurred_at');
    assert.deepEqual(c.trend, { bucket: 'day', points: [{ start: '2026-10-10', count: 1 }] });
    const l = body.legacy.data;
    assert.equal(l.total, 1);
    assert.equal(l.by_status.Acknowledged, 1);
    assert.ok(Math.abs(l.timings.to_acknowledge.median_minutes - 30) <= 1);
    assert.ok(body.not_available.some((x: { metric: string }) => x.metric === 'incident_occurred_at'));
    // A day outside the range counts nothing; the range is echoed and zero-filled.
    const empty = await get('/staff/sakuna-analytics/incidents?from=2026-10-01&to=2026-10-03', sa);
    assert.equal(empty.command.data.total, 0);
    assert.deepEqual(
      empty.command.data.trend.points.map((p: { count: number }) => p.count),
      [0, 0, 0],
    );
  });

  it('a closed case is resolved only by its reviewed outcome; a filter that rules out a store says so', async () => {
    await commandFixture(app, sa, 'closed');
    const body = await get('/staff/sakuna-analytics/incidents', sa);
    assert.equal(body.command.data.resolution.closed_resolved, 1);
    assert.equal(body.command.data.timings.to_closure_approved.n, 1);
    const filtered = await get('/staff/sakuna-analytics/incidents?source=resident', sa);
    assert.deepEqual(filtered.legacy.data, { excluded_by_filter: true });
  });

  it('keeps each store under its own gate and validates the range', async () => {
    const f = await commandFixture(app, sa);
    await call('POST', '/citizen/incidents', f.citizen, {
      client_uuid: randomUUID(),
      type: 'flood',
      description: 'Synthetic legacy analytics report',
    });
    const auditor = bearer(await signIn(app, staff('viewer')));
    const body = await get('/staff/sakuna-analytics/incidents', auditor);
    assert.equal(body.command.status, 'denied');
    assert.equal(body.command.data, null);
    assert.equal(body.legacy.status, 'available');
    // Kim 20 Nov 2026: historical ranges of up to 10 years are accepted; longer gets the plain 400.
    assert.equal((await call('GET', '/staff/sakuna-analytics/incidents?from=2024-01-01&to=2026-01-01', sa)).statusCode, 200, '2 years');
    // BE-27: up to today (Manila), so the report filed just now is in range on any day the suite runs.
    const today = manilaDate(app.deps.clock.now()),
      tenYearsBack = `${Number(today.slice(0, 4)) - 10}${today.slice(4)}`;
    const decade = await call('GET', `/staff/sakuna-analytics/incidents?from=${tenYearsBack}&to=${today}`, sa);
    assert.equal(decade.statusCode, 200, decade.body);
    assert.equal(decade.json().legacy.data.trend.bucket, 'month');
    assert.equal(
      decade.json().legacy.data.trend.points.reduce((n: number, p: { count: number }) => n + p.count, 0),
      body.legacy.data.trend.points.reduce((n: number, p: { count: number }) => n + p.count, 0),
      'the same reports, grouped by month',
    );
    for (const path of ['incidents', 'summary']) {
      const long = await call('GET', `/staff/sakuna-analytics/${path}?from=2015-01-01&to=2026-06-01`, sa);
      assert.equal(long.statusCode, 400, `${path}: over 3660 days`);
      assert.equal(long.json().error.message, 'Choose a range of at most 3660 days');
    }
    assert.equal((await call('GET', '/staff/sakuna-analytics/incidents?from=2026-02-01&to=2026-01-01', sa)).statusCode, 400);
    assert.equal((await call('GET', '/staff/sakuna-analytics/incidents?type=volcano', sa)).statusCode, 400);
    for (const path of ['incidents', 'evacuation-centres', 'advisories'])
      assert.equal((await call('GET', `/staff/sakuna-analytics/${path}?from=2026-02-31`, sa)).statusCode, 400, `${path}: not a real date`);
    // View without a command office: denied with the reason, never "available, 0".
    assert.equal(
      (
        await call('PUT', '/staff/users/viewer/grants', sa, {
          scope: 'lgu',
          tabs: {
            sakuna: {
              subs: ['command-and-response', 'incident-reports'],
              items: { 'Command & response': ['View'], 'Incident reports': ['View'] },
            },
          },
        })
      ).statusCode,
      200,
    );
    const unassigned = await get('/staff/sakuna-analytics/incidents', bearer(await signIn(app, staff('viewer'))));
    assert.equal(unassigned.command.status, 'denied');
    assert.deepEqual(unassigned.command.reasons, ['COMMAND_OFFICE_UNASSIGNED']);
    assert.equal(unassigned.command.data, null);
    // No range: the last 90 Manila days, the register's default.
    const def = (await get('/staff/sakuna-analytics/incidents', sa)).range;
    assert.equal((Date.parse(def.to) - Date.parse(def.from)) / 86_400_000, 89);
    const editor = bearer(await signIn(app, staff('editor1')));
    assert.equal((await call('GET', '/staff/sakuna-analytics/incidents', editor)).statusCode, 403);
  });

  it('evacuation centres: manual listing labelled, admission-backed occupancy and daily flows from real arrivals', async () => {
    const f = await normalArrivalFixture(app);
    const before = await get('/staff/sakuna-analytics/evacuation-centres', f.operator);
    await f.arrive();
    const body = await get('/staff/sakuna-analytics/evacuation-centres', f.operator);
    assert.equal(body.managed.status === 'available' || body.managed.status === 'partial', true, JSON.stringify(body.managed));
    const centre = body.managed.data.by_centre.find((c: { centre_id: string }) => c.centre_id === f.id);
    assert.ok(centre, JSON.stringify(body.managed.data));
    assert.equal(centre.present, 1);
    assert.equal(centre.present_families, 1);
    assert.equal(centre.residual, centre.capacity - 1);
    assert.equal(body.managed.data.present_people, (before.managed.data.present_people ?? 0) + 1);
    const today = body.flows.data.points.at(-1);
    assert.equal(today.arrived_people, 1);
    const rosterCentre = body.roster.data.by_centre.find((c: { centre_id: string }) => c.centre_id === f.id);
    assert.equal(rosterCentre.present_people, 1, 'roster: people recorded present in the operator scope');
    assert.equal(body.flows.data.basis, 'server_recorded_history');
    // The legacy listing is labelled as manual and sample rows are counted.
    const listing = await get('/staff/sakuna-analytics/evacuation-centres', sa);
    assert.equal(listing.listing.data.manual_occupancy.label, 'reported_manual_not_admissions');
    assert.equal(
      listing.listing.data.sample,
      listing.listing.data.manual_occupancy.items.filter((i: { is_sample: boolean }) => i.is_sample).length,
    );
    // The Auditor sees the listing, not the private readiness counters nor the evacuee flows.
    const auditor = bearer(await signIn(app, staff('viewer')));
    await call('PUT', '/staff/users/viewer/grants', sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['evacuation-centres'], items: { 'Evacuation centres': ['View'] } } },
    });
    const a = await get('/staff/sakuna-analytics/evacuation-centres', bearer(await signIn(app, staff('viewer'))));
    assert.equal(a.listing.status, 'available');
    assert.equal(a.profiles.status, 'denied');
    assert.equal(a.managed.status, 'denied');
    assert.equal(a.flows.status, 'denied');
    assert.equal(a.roster.status, 'denied');
    void auditor;
    // Centre profiles (the sub behind the Evacuation centres page) gives the managed-centre totals as reported.
    await call('PUT', '/staff/users/viewer/grants', sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['centre-profiles'], items: { 'Centre profiles': ['View'] } } },
    });
    const desk = await get('/staff/sakuna-analytics/evacuation-centres', bearer(await signIn(app, staff('viewer'))));
    assert.equal(desk.profiles.status, 'available', JSON.stringify(desk.profiles));
    assert.ok(desk.profiles.data.total >= 1);
    assert.equal(desk.profiles.data.reported_capacity.label, 'reported_not_approved');
    // Evacuee monitoring with no evacuation office: roster and flows are denied with the reason.
    await call('PUT', '/staff/users/viewer/grants', sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['evacuee-monitoring'], items: { 'Evacuee monitoring': ['View'] } } },
    });
    const profile = await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' });
    const accessRow = await app.deps.store.repo(C.evacuationAccess).findOne({ person_id: 'viewer' });
    await call('PUT', `/staff/evacuation-office-access/${profile!.id}`, sa, {
      expected_version: accessRow?.version ?? 0,
      office_ids: [],
      receiving_centre_ids: [],
    });
    const noOffice = await get('/staff/sakuna-analytics/evacuation-centres', bearer(await signIn(app, staff('viewer'))));
    assert.deepEqual(noOffice.roster.reasons, ['EVAC_OFFICE_UNASSIGNED']);
    assert.deepEqual(noOffice.flows.reasons, ['EVAC_OFFICE_UNASSIGNED']);
  });

  it('centre occupancy: LGU-wide authority reads every managed centre without an assignment; a narrower scope still needs one', async () => {
    const f = await normalArrivalFixture(app);
    await f.arrive();
    const centre = await app.deps.store.repo(C.evacuationCentres).require(f.id);
    assert.equal(
      await app.deps.store.repo(C.readinessAssignments).findOne({ centre_id: f.id, person_id: 'sa' }),
      null,
      'the Super Admin holds no assignment',
    );
    // Super Admin: every managed centre, with its approved capacity and the people present.
    const all = await get('/staff/sakuna-analytics/evacuation-centres', sa);
    assert.ok(['available', 'partial'].includes(all.managed.status), JSON.stringify(all.managed));
    assert.equal(all.managed.data.basis, 'lgu_wide');
    const row = all.managed.data.by_centre.find((c: { centre_id: string }) => c.centre_id === f.id);
    assert.ok(row, JSON.stringify(all.managed.data));
    assert.equal(row.present, 1);
    assert.equal(row.capacity, 10);
    assert.equal(row.barangay, centre.barangay);
    // The barangay filter still applies.
    const other = (await app.deps.store.repo(C.barangays).find({})).find((b) => b.name !== centre.barangay)!;
    const elsewhere = await get(`/staff/sakuna-analytics/evacuation-centres?barangay_id=${other.id}`, sa);
    assert.equal(elsewhere.managed.data.basis, 'lgu_wide');
    assert.equal(
      [...elsewhere.managed.data.by_centre, ...elsewhere.managed.data.excluded].some((c: { centre_id: string }) => c.centre_id === f.id),
      false,
    );
    // The MDRRMO Head (readiness private, whole-LGU scope, no assignment) reads it too.
    assert.equal(await app.deps.store.repo(C.readinessAssignments).findOne({ centre_id: f.id, person_id: 'mdrrmo-head' }), null);
    const head = await get('/staff/sakuna-analytics/evacuation-centres', bearer(await signIn(app, staff('mdrrmo-head'))));
    assert.ok(['available', 'partial'].includes(head.managed.status), JSON.stringify(head.managed));
    assert.equal(head.managed.data.basis, 'lgu_wide');
    const headRow = head.managed.data.by_centre.find((c: { centre_id: string }) => c.centre_id === f.id);
    assert.ok(headRow, JSON.stringify(head.managed.data));
    assert.equal(headRow.present, 1);
    // Barangay-scoped staff with the same readiness actions and no assignment keep the 403 reason.
    const scoped = await call('PUT', '/staff/users/tawad1/grants', sa, {
      scope: [centre.barangay],
      tabs: { sakuna: { subs: ['centre-readiness'], items: { 'Centre readiness': ['View', 'View readiness private'] } } },
    });
    assert.equal(scoped.statusCode, 200, scoped.body);
    const narrow = await get('/staff/sakuna-analytics/evacuation-centres', bearer(await signIn(app, staff('tawad1'))));
    assert.equal(narrow.managed.status, 'denied');
    assert.deepEqual(narrow.managed.reasons, ['READINESS_CENTRE_UNASSIGNED']);
    assert.equal(narrow.managed.data, null);
  });

  it('a center whose approval ended is left out of the totals, but not the people inside it', async () => {
    const f = await normalArrivalFixture(app);
    await f.arrive(f.memberIds);
    const centres = async () => (await get('/staff/sakuna-analytics/evacuation-centres', sa)).managed.data;
    const before = await centres();
    const here = (c: { centre_id: string }) => c.centre_id === f.id;
    assert.equal(before.by_centre.find(here).present, f.memberIds.length);
    const repo = app.deps.store.repo(C.readinessDeclarations),
      approval = (await repo.findOne({ centre_id: f.id }))!;
    await repo.update(approval.id, { material: { ...approval.material, expires: '2026-01-01T00:00:00Z' } }, approval.version);
    const after = await centres();
    const left = after.excluded.find(here);
    assert.ok(left.reasons.includes('SOURCE_ENDED'), JSON.stringify(left));
    assert.deepEqual([left.present, left.present_families], [f.memberIds.length, 1]);
    assert.equal(after.by_centre.some(here), false);
    assert.equal(after.present_people ?? 0, before.present_people - f.memberIds.length, 'the totals stay as they were made');
  });

  it('advisories: S04 and legacy blocks, no scheduled or category figures', async () => {
    const draft = await call('POST', '/staff/advisories', sa, {
      title: 'Synthetic test advisory',
      body: 'Synthetic advisory body for analytics tests',
      level: 'warning',
    });
    assert.equal(draft.statusCode, 201, draft.body);
    const pub = await call('POST', `/staff/advisories/${draft.json().id}/publish?expected_version=${draft.json().version}`, sa);
    assert.equal(pub.statusCode, 200, pub.body);
    const body = await get('/staff/sakuna-analytics/advisories', sa);
    assert.equal(body.legacy.status, 'available');
    assert.ok(body.legacy.data.by_status.Published >= 1);
    assert.ok(body.legacy.data.by_level.warning >= 1);
    assert.ok(body.legacy.data.in_effect_now >= 1);
    assert.equal(body.managed.status, 'available');
    assert.deepEqual(Object.keys(body.managed.data.by_state).sort(), [
      'Approved',
      'Draft',
      'In_review',
      'Published',
      'Superseded',
      'Withdrawn',
    ]);
    assert.deepEqual(body.not_available.map((x: { metric: string }) => x.metric).sort(), ['category', 'delivery', 'scheduled']);
    // The Auditor holds Advisories & alerts View but no advisory office: S04 is denied with the reason, not 0.
    const auditor = await get('/staff/sakuna-analytics/advisories', bearer(await signIn(app, staff('viewer'))));
    assert.equal(auditor.managed.status, 'denied');
    assert.deepEqual(auditor.managed.reasons, ['ALERT_OFFICE_UNASSIGNED']);
    assert.equal(auditor.legacy.status, 'available');
    const tawad = bearer(await signIn(app, staff('tawad1')));
    assert.equal((await call('GET', '/staff/sakuna-analytics/advisories', tawad)).statusCode, 403);
    const count = await app.deps.store.repo(C.advisories).count({});
    assert.ok(count >= 1);
  });
});
