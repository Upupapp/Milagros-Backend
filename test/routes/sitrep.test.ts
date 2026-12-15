// Sakuna step 3 (Kim, 19 Nov 2026): the SitRep schedule (1 h at Signal no. 3-5, 6 h at Signal no. 1-2, 12 h while
// monitoring), who may change it, and when a disaster's next SitRep is due. Sample data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { tierOf } from '../../src/modules/disasters/sitrep.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';
import { damageFixture } from '../damage-fixtures.ts';

describe('Sakuna step 3: SitRep schedule', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: Record<string, string>;
  let clock: ManualClock;
  beforeEach(async () => {
    clock = new ManualClock('2026-11-19T02:00:00.000Z');
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  afterEach(() => app.close());

  it('maps levels to intervals: Signal no. 3 to 5 highest, 1 and 2 middle, no signal or Monitoring monitoring, completed none', () => {
    for (const l of ['signal_3', 'signal_4', 'signal_5']) assert.equal(tierOf({ state: 'active', level: l }), 'highest');
    for (const l of ['signal_1', 'signal_2']) assert.equal(tierOf({ state: 'active', level: l }), 'middle');
    assert.equal(tierOf({ state: 'active', level: 'none' }), 'monitoring');
    assert.equal(tierOf({ state: 'monitoring', level: 'signal_4' }), 'monitoring');
    assert.equal(tierOf({ state: 'completed', level: 'signal_4' }), null);
  });

  it('starts at 1, 6 and 12 hours; the MDRRMO head and the Super Admin change it, MDRRMO staff cannot', async () => {
    const s = (await call('GET', '/staff/sitrep-schedule', sa)).json();
    assert.deepEqual([s.highest_hours, s.middle_hours, s.monitoring_hours, s.version], [1, 6, 12, 0]);
    assert.deepEqual(s.levels, { highest: ['signal_3', 'signal_4', 'signal_5'], middle: ['signal_1', 'signal_2'], monitoring: ['none'] });
    const worker = bearer(await signIn(app, staff('mdrrmo1')));
    assert.equal(
      (
        await call('PUT', '/staff/sitrep-schedule', worker, {
          expected_version: 0,
          highest_hours: 2,
          middle_hours: 6,
          monitoring_hours: 12,
        })
      ).statusCode,
      403,
    );
    const head = bearer(await signIn(app, staff('mdrrmo-head')));
    const put = await call('PUT', '/staff/sitrep-schedule', head, {
      expected_version: 0,
      highest_hours: 2,
      middle_hours: 6,
      monitoring_hours: 12,
    });
    assert.equal(put.statusCode, 200, put.body);
    assert.equal(put.json().highest_hours, 2);
    assert.equal(
      (
        await call('PUT', '/staff/sitrep-schedule', sa, { expected_version: 0, highest_hours: 3, middle_hours: 6, monitoring_hours: 12 })
      ).json().error.code,
      'VERSION_CONFLICT',
    );
    assert.equal(
      (
        await call('PUT', '/staff/sitrep-schedule', sa, {
          expected_version: put.json().version,
          highest_hours: 0,
          middle_hours: 6,
          monitoring_hours: 12,
        })
      ).statusCode,
      400,
    );
    assert.equal((await app.deps.store.repo(C.auditLog).find({ where: { action: 'sitrep.schedule' } })).length, 1);
  });

  it('a disaster is due one interval after it was recorded, then after its latest SitRep, and says when it is overdue', async () => {
    const f = await damageFixture(app, sa, 'validated', { families: 10, people: 30 });
    let d = (await call('GET', `/staff/disasters/${f.event.id}`, sa)).json();
    assert.equal(d.sitrep.tier, 'monitoring');
    assert.equal(d.sitrep.every_hours, 12);
    const up = await call('PATCH', `/staff/disasters/${f.event.id}`, sa, { expected_version: f.event.version, level: 'signal_3' });
    assert.equal(up.statusCode, 200, up.body);
    d = (await call('GET', `/staff/disasters/${f.event.id}`, sa)).json();
    assert.equal(d.sitrep.tier, 'highest');
    assert.equal(d.sitrep.every_hours, 1);
    assert.equal(d.sitrep.count, 0);
    assert.equal(d.sitrep.next_due_at, new Date(Date.parse(d.disaster.created_at) + 3600_000).toISOString());
    assert.equal(d.sitrep.overdue, false);
    clock.advance(2 * 3600_000);
    assert.equal((await call('GET', `/staff/disasters/${f.event.id}`, sa)).json().sitrep.overdue, true);
    const end = clock.now().toISOString();
    const made = await call('POST', '/staff/disaster-reports', sa, {
      client_uuid: randomUUID(),
      event_id: f.event.id,
      kind: 'situation',
      office_ids: [f.office.id],
      barangay_ids: [f.barangay.id],
      from: end,
      through: end,
      cutoff: null,
      source_basis: 'current_scoped',
    });
    assert.equal(made.statusCode, 201, made.body);
    d = (await call('GET', `/staff/disasters/${f.event.id}`, sa)).json();
    assert.equal(d.sitrep.count, 1);
    assert.equal(d.sitrep.overdue, false);
    assert.deepEqual(
      d.sitrep.reports.map((r: { number: number }) => r.number),
      [1],
    );
    assert.equal(d.sitrep.next_due_at, new Date(Date.parse(d.sitrep.last_at) + 3600_000).toISOString());
    const done = await call('PATCH', `/staff/disasters/${f.event.id}`, sa, { expected_version: up.json().version, state: 'completed' });
    assert.equal(done.statusCode, 200, done.body);
    d = (await call('GET', `/staff/disasters/${f.event.id}`, sa)).json();
    assert.equal(d.sitrep.tier, null);
    assert.equal(d.sitrep.next_due_at, null);
    assert.equal(d.sitrep.overdue, false);
  });

  it('shows no SitRep block to staff who cannot open Reports & executive', async () => {
    const f = await damageFixture(app, sa);
    // MDRRMO staff open Reports & executive since 15 Dec 2026; the sample viewer does not.
    const worker = bearer(await signIn(app, staff('viewer')));
    const d = (await call('GET', `/staff/disasters/${f.event.id}`, worker)).json();
    assert.equal(d.sitrep, null);
    const head = bearer(await signIn(app, staff('mdrrmo-head')));
    assert.notEqual((await call('GET', `/staff/disasters/${f.event.id}`, head)).json().sitrep, null);
  });
});
