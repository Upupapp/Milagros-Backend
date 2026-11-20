// Sakuna step 2 (Kim, 19 Nov 2026): disasters with a signal level and state, and the figures each person may see.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn, PERLITA } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';
import { damageFixture } from '../damage-fixtures.ts';
import { commandFixture } from '../command-fixtures.ts';

describe('Sakuna step 2: disasters', () => {
  let app: FastifyInstance; let call: ReturnType<typeof caller>; let sa: Record<string, string>; let viewer: Record<string, string>;
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-09-25T02:00:00.000Z') }); call = caller(app);
    sa = bearer(await signIn(app, staff('sa'))); viewer = bearer(await signIn(app, staff('viewer')));
  });
  afterEach(() => app.close());
  const start = (who: Record<string, string>, extra: object = {}) => call('POST', '/staff/disasters', who, {
    client_uuid: randomUUID(), name: 'Sample typhoon', hazard: 'typhoon', level: 'signal_3', state: 'active', started_on: '2026-09-24', source: 'PAGASA bulletin (sample)', ...extra,
  });
  async function grant(items: Record<string, string[]>, scope: 'lgu' | string[] = 'lgu') {
    const subs = Object.keys(items).map((s) => s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-'));
    const r = await call('PUT', '/staff/users/viewer/grants', sa, { scope, tabs: { sakuna: { subs, items } } }); assert.equal(r.statusCode, 200, r.body);
  }

  it('starts a disaster once per name and day, and refuses a future start', async () => {
    const r = await start(sa); assert.equal(r.statusCode, 201, r.body);
    const d = r.json(); assert.equal(d.hazard, 'typhoon'); assert.equal(d.level, 'signal_3'); assert.equal(d.state, 'active'); assert.equal(d.ended_on, null);
    assert.equal(d.key, undefined); assert.equal(d.request_hash, undefined);
    assert.equal((await start(sa, { name: '  sample   TYPHOON ' })).json().error.code, 'EVENT_ALREADY_EXISTS');
    assert.equal((await start(sa, { name: 'Later typhoon', started_on: '2026-09-26' })).json().error.code, 'INVALID_EVENT_DATE');
    const audit = await app.deps.store.repo(C.auditLog).find({ where: { action: 'disaster.create' } }); assert.equal(audit.length, 1);
  });

  it('lets only staff with access read disasters, and only managers change them', async () => {
    const d = (await start(sa)).json();
    assert.equal((await call('GET', '/staff/disasters')).statusCode, 401);
    assert.equal((await call('GET', '/staff/disasters', bearer(await signIn(app, PERLITA)))).statusCode, 403);
    await grant({ 'Incident reports': ['View'] });
    assert.equal((await call('GET', '/staff/disasters', viewer)).statusCode, 200);
    assert.equal((await call('GET', `/staff/disasters/${d.id}`, viewer)).statusCode, 200);
    assert.equal((await start(viewer, { name: 'Viewer typhoon' })).statusCode, 403);
    assert.equal((await call('PATCH', `/staff/disasters/${d.id}`, viewer, { expected_version: d.version, level: 'signal_4' })).statusCode, 403);
    await grant({ 'Reports & executive': ['View', 'Manage disasters'] }, ['Tawad']);
    assert.equal((await start(viewer, { name: 'Viewer typhoon' })).json().error.code, 'MUNICIPAL_REVIEW_REQUIRED');
    await grant({ 'Reports & executive': ['View', 'Manage disasters'] });
    assert.equal((await start(viewer, { name: 'Viewer typhoon' })).statusCode, 201);
  });

  it('changes the level and state with version checks and an audit trail; completing records the end date', async () => {
    let d = (await start(sa)).json();
    const up = await call('PATCH', `/staff/disasters/${d.id}`, sa, { expected_version: d.version, level: 'signal_4' }); assert.equal(up.statusCode, 200, up.body);
    assert.equal(up.json().level, 'signal_4');
    assert.equal((await call('PATCH', `/staff/disasters/${d.id}`, sa, { expected_version: d.version, level: 'signal_5' })).statusCode, 409);
    d = up.json();
    const done = await call('PATCH', `/staff/disasters/${d.id}`, sa, { expected_version: d.version, state: 'completed' }); assert.equal(done.statusCode, 200, done.body);
    assert.equal(done.json().state, 'completed'); assert.equal(done.json().ended_on, '2026-09-25');
    const same = await call('PATCH', `/staff/disasters/${d.id}`, sa, { expected_version: done.json().version, state: 'completed' }); assert.equal(same.statusCode, 200);
    assert.equal(same.json().version, done.json().version);
    assert.equal((await call('PATCH', `/staff/disasters/${d.id}`, sa, { expected_version: done.json().version, state: 'completed', ended_on: '2026-09-01' })).json().error.code, 'INVALID_END_DATE');
    const reopened = await call('PATCH', `/staff/disasters/${d.id}`, sa, { expected_version: done.json().version, state: 'active' });
    assert.equal(reopened.json().ended_on, null);
    const audit = await app.deps.store.repo(C.auditLog).find({ where: { action: 'disaster.update' } }); assert.equal(audit.length, 3);
    assert.ok(audit.every((a) => a.before && a.after));
  });

  it('lists active before monitoring before completed, and reads an older event as an active one', async () => {
    const old = (await call('POST', '/staff/damage-events', sa, { client_uuid: randomUUID(), name: 'Older event', started_on: '2026-09-01', source: 'Sample' })).json();
    const mon = (await start(sa, { name: 'Sample flood', hazard: 'flood', level: 'none', state: 'monitoring' })).json();
    const act = (await start(sa)).json();
    const done = (await start(sa, { name: 'Finished typhoon', started_on: '2026-09-20' })).json();
    await call('PATCH', `/staff/disasters/${done.id}`, sa, { expected_version: done.version, state: 'completed' });
    const items = (await call('GET', '/staff/disasters', sa)).json().items as { disaster: { id: string; state: string; hazard: string } }[];
    assert.deepEqual(items.map((i) => i.disaster.id), [act.id, old.id, mon.id, done.id]);
    const older = items.find((i) => i.disaster.id === old.id)!.disaster; assert.equal(older.state, 'active'); assert.equal(older.hazard, 'other');
  });

  it('counts linked incidents and validated damage by barangay, only for what the person may see', async () => {
    const f = await damageFixture(app, sa, 'validated', { families: 12, people: 40, houses_total: 3, houses_partial: 5 });
    await damageFixture(app, sa, 'draft');
    const c = await commandFixture(app, sa);
    const row = (await app.deps.store.repo(C.commandCases).find({ limit: 1 }))[0]!;
    await app.deps.store.repo(C.commandCases).update(row.id, { event_id: f.event.id }, row.version);
    void c;
    const all = (await call('GET', `/staff/disasters/${f.event.id}`, sa)).json();
    assert.equal(all.figures.damage.validated, 1); assert.equal(all.figures.damage.families, 12); assert.equal(all.figures.damage.people, 40);
    assert.deepEqual(all.figures.damage.by_barangay, [{ barangay: 'Tawad', families: 12, people: 40, houses_total: 3, houses_partial: 5 }]);
    assert.equal(all.figures.incidents.total, 1); assert.equal(all.figures.incidents.open, 1);
    await grant({ 'Incident reports': ['View'] }, ['Bacolod']);
    const narrow = (await call('GET', `/staff/disasters/${f.event.id}`, viewer)).json();
    assert.equal(narrow.figures.damage, null); assert.equal(narrow.figures.relief, null);
    assert.equal(narrow.figures.incidents.total, row.barangay === 'Bacolod' ? 1 : 0);
  });
});
