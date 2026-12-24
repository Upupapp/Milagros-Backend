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
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: Record<string, string>;
  let viewer: Record<string, string>;
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-09-25T02:00:00.000Z') });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    viewer = bearer(await signIn(app, staff('viewer')));
  });
  afterEach(() => app.close());
  const start = (who: Record<string, string>, extra: object = {}) =>
    call('POST', '/staff/disasters', who, {
      client_uuid: randomUUID(),
      name: 'Sample typhoon',
      hazard: 'typhoon',
      level: 'signal_3',
      state: 'active',
      started_on: '2026-09-24',
      source: 'PAGASA bulletin (sample)',
      ...extra,
    });
  async function grant(items: Record<string, string[]>, scope: 'lgu' | string[] = 'lgu') {
    const subs = Object.keys(items).map((s) =>
      s
        .toLowerCase()
        .replace(/&/g, 'and')
        .replace(/[^a-z0-9]+/g, '-'),
    );
    const r = await call('PUT', '/staff/users/viewer/grants', sa, { scope, tabs: { sakuna: { subs, items } } });
    assert.equal(r.statusCode, 200, r.body);
  }

  it('starts a disaster once per name and day, and refuses a future start', async () => {
    const r = await start(sa);
    assert.equal(r.statusCode, 201, r.body);
    const d = r.json();
    assert.equal(d.hazard, 'typhoon');
    assert.equal(d.level, 'signal_3');
    assert.equal(d.state, 'active');
    assert.equal(d.ended_on, null);
    assert.equal(d.key, undefined);
    assert.equal(d.request_hash, undefined);
    assert.equal((await start(sa, { name: '  sample   TYPHOON ' })).json().error.code, 'EVENT_ALREADY_EXISTS');
    assert.equal((await start(sa, { name: 'Later typhoon', started_on: '2026-09-26' })).json().error.code, 'INVALID_EVENT_DATE');
    const audit = await app.deps.store.repo(C.auditLog).find({ where: { action: 'disaster.create' } });
    assert.equal(audit.length, 1);
  });

  it('takes the source as optional (owner, 23 Nov 2026): omitted or blank is null, a given one is kept', async () => {
    const kept = (await start(sa)).json();
    assert.equal(kept.source, 'PAGASA bulletin (sample)');
    const noSource = async (name: string, extra: object) => {
      const body = {
        client_uuid: randomUUID(),
        name,
        hazard: 'flood',
        level: 'none',
        state: 'monitoring',
        started_on: '2026-09-20',
        ...extra,
      };
      const r = await call('POST', '/staff/disasters', sa, body);
      assert.equal(r.statusCode, 201, r.body);
      assert.equal(r.json().source, null);
      // The same request again is the same disaster (idempotent), not a conflict.
      const again = await call('POST', '/staff/disasters', sa, body);
      assert.equal(again.statusCode, 201, again.body);
      assert.equal(again.json().id, r.json().id);
      return r.json();
    };
    const omitted = await noSource('Sample flood one', {});
    await noSource('Sample flood two', { source: '' });
    await noSource('Sample flood three', { source: '   ' });
    await noSource('Sample flood four', { source: null });
    assert.equal((await start(sa, { name: 'Long source', source: 'x'.repeat(1001) })).json().error.code, 'VALIDATION_FAILED');
    // Read, listed, changed, completed and reported on without one.
    assert.equal((await call('GET', `/staff/disasters/${omitted.id}`, sa)).json().disaster.source, null);
    assert.ok(
      (await call('GET', '/staff/disasters', sa))
        .json()
        .items.some((i: { disaster: { id: string; source: string | null } }) => i.disaster.id === omitted.id && i.disaster.source === null),
    );
    const up = await call('PATCH', `/staff/disasters/${omitted.id}`, sa, {
      expected_version: omitted.version,
      level: 'signal_1',
      state: 'completed',
    });
    assert.equal(up.statusCode, 200, up.body);
    assert.equal(up.json().source, null);
    assert.equal(up.json().state, 'completed');
    const keptUp = await call('PATCH', `/staff/disasters/${kept.id}`, sa, { expected_version: kept.version, level: 'signal_4' });
    assert.equal(keptUp.json().source, 'PAGASA bulletin (sample)');
    const sr = await call('POST', `/staff/disasters/${omitted.id}/sitreps`, sa, { client_uuid: randomUUID() });
    assert.equal(sr.statusCode, 201, sr.body);
    for (const format of ['csv', 'xlsx', 'pdf']) {
      const file = await call('GET', `/staff/disaster-sitreps/${sr.json().id}/export?format=${format}`, sa);
      assert.equal(file.statusCode, 200, `${format}: ${file.body.slice(0, 200)}`);
    }
    // The older damage-events route takes it as optional too.
    const ev = await call('POST', '/staff/damage-events', sa, {
      client_uuid: randomUUID(),
      name: 'Sample event without source',
      started_on: '2026-09-02',
    });
    assert.equal(ev.statusCode, 201, ev.body);
    assert.equal(ev.json().source, null);
  });

  it('lets only staff with access read disasters, and only managers change them', async () => {
    const d = (await start(sa)).json();
    assert.equal((await call('GET', '/staff/disasters')).statusCode, 401);
    assert.equal((await call('GET', '/staff/disasters', bearer(await signIn(app, PERLITA)))).statusCode, 403);
    await grant({ 'Incident reports': ['View'] });
    assert.equal((await call('GET', '/staff/disasters', viewer)).statusCode, 200);
    assert.equal((await call('GET', `/staff/disasters/${d.id}`, viewer)).statusCode, 200);
    assert.equal((await start(viewer, { name: 'Viewer typhoon' })).statusCode, 403);
    assert.equal(
      (await call('PATCH', `/staff/disasters/${d.id}`, viewer, { expected_version: d.version, level: 'signal_4' })).statusCode,
      403,
    );
    await grant({ 'Reports & executive': ['View', 'Manage disasters'] }, ['Tawad']);
    assert.equal((await start(viewer, { name: 'Viewer typhoon' })).json().error.code, 'MUNICIPAL_REVIEW_REQUIRED');
    await grant({ 'Reports & executive': ['View', 'Manage disasters'] });
    assert.equal((await start(viewer, { name: 'Viewer typhoon' })).statusCode, 201);
  });

  it('changes the level and state with version checks and an audit trail; completing records the end date', async () => {
    let d = (await start(sa)).json();
    const up = await call('PATCH', `/staff/disasters/${d.id}`, sa, { expected_version: d.version, level: 'signal_4' });
    assert.equal(up.statusCode, 200, up.body);
    assert.equal(up.json().level, 'signal_4');
    assert.equal((await call('PATCH', `/staff/disasters/${d.id}`, sa, { expected_version: d.version, level: 'signal_5' })).statusCode, 409);
    d = up.json();
    const done = await call('PATCH', `/staff/disasters/${d.id}`, sa, { expected_version: d.version, state: 'completed' });
    assert.equal(done.statusCode, 200, done.body);
    assert.equal(done.json().state, 'completed');
    assert.equal(done.json().ended_on, '2026-09-25');
    const same = await call('PATCH', `/staff/disasters/${d.id}`, sa, { expected_version: done.json().version, state: 'completed' });
    assert.equal(same.statusCode, 200);
    assert.equal(same.json().version, done.json().version);
    assert.equal(
      (
        await call('PATCH', `/staff/disasters/${d.id}`, sa, {
          expected_version: done.json().version,
          state: 'completed',
          ended_on: '2026-09-01',
        })
      ).json().error.code,
      'INVALID_END_DATE',
    );
    const reopened = await call('PATCH', `/staff/disasters/${d.id}`, sa, { expected_version: done.json().version, state: 'active' });
    assert.equal(reopened.json().ended_on, null);
    const audit = await app.deps.store.repo(C.auditLog).find({ where: { action: 'disaster.update' } });
    assert.equal(audit.length, 3);
    assert.ok(audit.every((a) => a.before && a.after));
  });

  it('Sakuna review (23 Dec 2026): a disaster started from Relief or Damage keeps its type, and a type can be corrected', async () => {
    const event = (extra: object) =>
      call('POST', '/staff/damage-events', sa, { client_uuid: randomUUID(), started_on: '2026-09-24', source: 'Sample', ...extra });
    const typed = await event({ name: 'Typed sample typhoon', hazard: 'typhoon', level: 'signal_2' });
    assert.equal(typed.statusCode, 201, typed.body);
    const read = async (id: string) => (await call('GET', `/staff/disasters/${id}`, sa)).json().disaster;
    assert.equal((await read(typed.json().id)).hazard, 'typhoon');
    assert.equal((await read(typed.json().id)).level, 'signal_2');
    const plain = (await event({ name: 'Untyped sample storm' })).json();
    assert.equal((await read(plain.id)).hazard, 'other');
    assert.equal((await event({ name: 'Bad type', hazard: 'meteor' })).statusCode, 400);
    const fixed = await call('PATCH', `/staff/disasters/${plain.id}`, sa, { expected_version: plain.version, hazard: 'flood' });
    assert.equal(fixed.statusCode, 200, fixed.body);
    assert.equal(fixed.json().hazard, 'flood');
    assert.equal((await read(plain.id)).hazard, 'flood');
    const same = await call('PATCH', `/staff/disasters/${plain.id}`, sa, { expected_version: fixed.json().version, hazard: 'flood' });
    assert.equal(same.json().version, fixed.json().version);
    const audit = await app.deps.store.repo(C.auditLog).find({ where: { action: 'disaster.update' } });
    assert.equal(audit.length, 1);
  });

  const move = (d: { id: string; version: number }, started_on: string, extra: object = {}) =>
    call('PATCH', `/staff/disasters/${d.id}`, sa, { expected_version: d.version, started_on, ...extra });

  it('server items (25 Dec 2026): the start date can be corrected, with the version check, the audit trail and the name rule', async () => {
    const d = (await start(sa)).json();
    const moved = await move(d, '2026-09-22');
    assert.equal(moved.statusCode, 200, moved.body);
    assert.equal(moved.json().started_on, '2026-09-22');
    assert.equal(moved.json().level, 'signal_3', 'nothing else changes');
    const audit = await app.deps.store.repo(C.auditLog).find({ where: { action: 'disaster.update', entity_id: d.id } });
    assert.equal(audit.length, 1);
    assert.equal((audit[0]!.before as { started_on: string }).started_on, '2026-09-24');
    assert.equal((audit[0]!.after as { started_on: string }).started_on, '2026-09-22');

    const stale = await move(d, '2026-09-21');
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, 'VERSION_CONFLICT');
    const same = await move(moved.json(), '2026-09-22');
    assert.equal(same.json().version, moved.json().version, 'the same day changes nothing');
    const future = await move(moved.json(), '2026-09-26');
    assert.equal(future.statusCode, 400);
    assert.equal(future.json().error.code, 'INVALID_EVENT_DATE');
    assert.equal(future.json().error.details.field, 'started_on');

    // One disaster per name and day: the old day is free again, and the corrected one can't move back onto a namesake.
    const second = await start(sa);
    assert.equal(second.statusCode, 201, second.body);
    const clash = await move(moved.json(), '2026-09-24');
    assert.equal(clash.statusCode, 409);
    assert.equal(clash.json().error.code, 'EVENT_ALREADY_EXISTS');
    assert.equal((await start(sa, { started_on: '2026-09-22' })).statusCode, 409, 'the corrected day is taken');

    const done = await move(moved.json(), '2026-09-22', { state: 'completed', ended_on: '2026-09-23' });
    assert.equal(done.statusCode, 200, done.body);
    const after = await move(done.json(), '2026-09-25');
    assert.equal(after.statusCode, 400);
    assert.equal(after.json().error.code, 'INVALID_END_DATE');
    assert.equal(after.json().error.details.field, 'started_on');
  });

  it('refuses a start before 2000, when starting one and when correcting one; an old one saved that way can still be edited', async () => {
    const tooEarly = { field: 'started_on', earliest: '2000-01-01' };
    for (const started_on of ['0026-12-24', '1900-01-01', '1999-12-31']) {
      const refused = await start(sa, { started_on });
      assert.equal(refused.statusCode, 400, started_on);
      assert.equal(refused.json().error.code, 'DISASTER_START_TOO_EARLY');
      assert.deepEqual(refused.json().error.details, tooEarly);
    }
    const first = await start(sa, { started_on: '2000-01-01' });
    assert.equal(first.statusCode, 201, first.body);
    const back = await move(first.json(), '1999-12-31');
    assert.equal(back.json().error.code, 'DISASTER_START_TOO_EARLY');
    assert.deepEqual(back.json().error.details, tooEarly);

    // One saved before this rule, as an imported old record is.
    const events = app.deps.store.repo(C.damageEvents),
      row = await events.require(first.json().id),
      old = await events.update(row.id, { started_on: '1991-11-05', key: 'sample typhoon:1991-11-05' }, row.version);
    const monitored = await move(old, '1991-11-05', { state: 'monitoring' });
    assert.equal(monitored.statusCode, 200, monitored.body);
    assert.deepEqual([monitored.json().state, monitored.json().started_on], ['monitoring', '1991-11-05']);
    const level = await call('PATCH', `/staff/disasters/${old.id}`, sa, { expected_version: monitored.json().version, level: 'signal_1' });
    assert.equal(level.statusCode, 200, level.body);
    assert.equal((await move(level.json(), '2024-11-05')).statusCode, 200, 'and its day can be corrected');
  });

  it('server items (25 Dec 2026): a start date is refused when the disaster has a damage report or a SitRep from before it', async () => {
    const f = await damageFixture(app, sa);
    const read = async (id: string) => (await call('GET', `/staff/disasters/${id}`, sa)).json().disaster;
    assert.equal((await move(await read(f.event.id), '2026-09-20')).statusCode, 200);
    const saved = await call('PATCH', f.path, sa, {
      client_uuid: randomUUID(),
      expected_version: f.b.assessment.version,
      data: { ...f.b.assessment.data, observed_at: '2026-09-21T03:00:00.000Z' },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const late = await move(await read(f.event.id), '2026-09-22');
    assert.equal(late.statusCode, 409, late.body);
    assert.equal(late.json().error.code, 'RECORDS_BEFORE_START');
    assert.deepEqual(late.json().error.details, {
      field: 'started_on',
      earliest: '2026-09-21',
      records: { damage_reports: 1, sitreps: 0, reports: 0, improvements: 0 },
    });
    assert.equal((await read(f.event.id)).started_on, '2026-09-20', 'nothing was saved');
    assert.equal((await move(await read(f.event.id), '2026-09-21')).statusCode, 200, 'the day of the report itself is fine');

    const d = (await start(sa)).json();
    assert.equal((await call('POST', `/staff/disasters/${d.id}/sitreps`, sa, { client_uuid: randomUUID() })).statusCode, 201);
    (app.deps.clock as ManualClock).advance(2 * 24 * 3600_000);
    sa = bearer(await signIn(app, staff('sa')));
    const sitrep = await move(d, '2026-09-26');
    assert.equal(sitrep.statusCode, 409, sitrep.body);
    assert.equal(sitrep.json().error.details.earliest, '2026-09-25');
    assert.equal(sitrep.json().error.details.records.sitreps, 1);
    assert.equal((await move(d, '2026-09-25')).statusCode, 200);
  });

  it('edge test L3 (25 Dec 2026): reopening keeps the end date it had, and completing again can put it back', async () => {
    const patch = (d: { id: string; version: number }, body: object) =>
      call('PATCH', `/staff/disasters/${d.id}`, sa, { expected_version: d.version, ...body });
    const d = (await start(sa)).json();
    const done = (await patch(d, { state: 'completed', ended_on: '2026-09-24' })).json();
    assert.deepEqual([done.ended_on, done.previous_ended_on], ['2026-09-24', null]);
    const reopened = (await patch(done, { state: 'active' })).json();
    assert.deepEqual([reopened.state, reopened.ended_on, reopened.previous_ended_on], ['active', null, '2026-09-24']);
    const [audit] = (await app.deps.store.repo(C.auditLog).find({ where: { action: 'disaster.update', entity_id: d.id } })).filter(
      (a) => (a.before as { ended_on?: string }).ended_on === '2026-09-24',
    );
    assert.ok(audit, 'the audit log has the end date too');
    // Another change meanwhile does not lose it, and neither does completing without a date (today, as before).
    const raised = (await patch(reopened, { level: 'signal_4' })).json();
    assert.equal(raised.previous_ended_on, '2026-09-24');
    const today = (await patch(raised, { state: 'completed' })).json();
    assert.deepEqual([today.ended_on, today.previous_ended_on], ['2026-09-25', '2026-09-24']);
    const back = await patch(today, { ended_on: '2026-09-24' });
    assert.equal(back.statusCode, 200, back.body);
    assert.deepEqual([back.json().state, back.json().ended_on, back.json().previous_ended_on], ['completed', '2026-09-24', null]);
    const tomorrow = await patch(back.json(), { ended_on: '2026-09-26' });
    assert.equal(tomorrow.json().error.code, 'INVALID_END_DATE');
    assert.equal(tomorrow.json().error.details.field, 'ended_on');
  });

  it('says when a disaster was completed, and a later correction does not move it', async () => {
    const clock = app.deps.clock as ManualClock;
    const patch = async (d: { id: string; version: number }, body: object) => {
      clock.advance(60_000);
      const r = await call('PATCH', `/staff/disasters/${d.id}`, sa, { expected_version: d.version, ...body });
      assert.equal(r.statusCode, 200, r.body);
      return r.json();
    };
    const d = (await start(sa)).json();
    assert.equal(d.completed_at, null);
    const done = await patch(d, { state: 'completed' });
    const at = clock.now().toISOString();
    assert.equal(done.completed_at, at);
    const fixed = await patch(await patch(done, { started_on: '2026-09-23' }), { ended_on: '2026-09-24' });
    assert.equal(fixed.completed_at, at);
    assert.ok(fixed.updated_at > at, 'the last change is later');
    const read = (await call('GET', `/staff/disasters/${d.id}`, sa)).json().disaster;
    assert.equal(read.completed_at, at);
    const reopened = await patch(fixed, { state: 'active' });
    assert.equal(reopened.completed_at, null);
    const again = await patch(reopened, { state: 'completed' });
    assert.equal(again.completed_at, clock.now().toISOString(), 'completing it again is a new time');
    // One completed before the server kept the time: not known, also after a correction.
    const rows = app.deps.store.repo(C.damageEvents);
    const old = await rows.update(d.id, { completed_at: undefined }, again.version);
    assert.equal((await call('GET', `/staff/disasters/${d.id}`, sa)).json().disaster.completed_at, null);
    assert.equal((await patch(old, { started_on: '2026-09-22' })).completed_at, null);
  });

  it('a completed disaster keeps its kind and signal level; its dates can be corrected, and marking it active frees them', async () => {
    const patch = (d: { id: string; version: number }, body: object) =>
      call('PATCH', `/staff/disasters/${d.id}`, sa, { expected_version: d.version, ...body });
    const d = (await start(sa)).json();
    // The change that completes it may still set them.
    let r = await patch(d, { state: 'completed', level: 'signal_1' });
    assert.equal(r.statusCode, 200, r.body);
    const done = r.json();
    assert.deepEqual([done.state, done.hazard, done.level], ['completed', 'typhoon', 'signal_1']);
    for (const [field, body] of [
      ['hazard', { hazard: 'flood' }],
      ['level', { level: 'signal_4' }],
      ['hazard', { hazard: 'flood', level: 'signal_4', ended_on: '2026-09-24' }],
      ['level', { state: 'completed', level: 'none' }],
    ] as const) {
      r = await patch(done, body);
      assert.equal(r.statusCode, 409, r.body);
      assert.equal(r.json().error.code, 'DISASTER_COMPLETED');
      assert.deepEqual(r.json().error.details, { field });
    }
    const kept = (await call('GET', `/staff/disasters/${d.id}`, sa)).json().disaster;
    assert.deepEqual([kept.version, kept.hazard, kept.level, kept.ended_on], [done.version, 'typhoon', 'signal_1', '2026-09-25']);
    // Sent back as they are (a form that sends every field), they are no change, and the dates are corrected.
    r = await patch(done, { hazard: 'typhoon', level: 'signal_1', started_on: '2026-09-23', ended_on: '2026-09-24' });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual([r.json().started_on, r.json().ended_on], ['2026-09-23', '2026-09-24']);
    r = await patch(r.json(), { state: 'active', hazard: 'flood', level: 'none' });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual([r.json().state, r.json().hazard, r.json().level], ['active', 'flood', 'none']);
    r = await patch(r.json(), { hazard: 'typhoon', level: 'signal_2' });
    assert.equal(r.statusCode, 200, r.body);
  });

  it('edge test L3: an end date is refused when it would cut off a damage report or a SitRep made while the disaster went on', async () => {
    const f = await damageFixture(app, sa);
    const read = async (id: string) => (await call('GET', `/staff/disasters/${id}`, sa)).json().disaster;
    const complete = async (id: string, ended_on: string) =>
      call('PATCH', `/staff/disasters/${id}`, sa, { expected_version: (await read(id)).version, state: 'completed', ended_on });
    assert.equal((await move(await read(f.event.id), '2026-09-20')).statusCode, 200);
    const saved = await call('PATCH', f.path, sa, {
      client_uuid: randomUUID(),
      expected_version: f.b.assessment.version,
      data: { ...f.b.assessment.data, observed_at: '2026-09-23T17:00:00.000Z' },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const early = await complete(f.event.id, '2026-09-23');
    assert.equal(early.statusCode, 409, early.body);
    assert.equal(early.json().error.code, 'RECORDS_AFTER_END');
    // 17:00 UTC on the 23rd is 1 AM on the 24th in Milagros.
    assert.deepEqual(early.json().error.details, { field: 'ended_on', latest: '2026-09-24', records: { damage_reports: 1, sitreps: 0 } });
    assert.equal((await read(f.event.id)).state, 'active', 'nothing was saved');
    assert.equal((await complete(f.event.id, '2026-09-24')).statusCode, 200);
    // Reopened to add damage seen the day after it ended: its own end date can still be put back, an earlier one can't.
    const reopened = await call('PATCH', `/staff/disasters/${f.event.id}`, sa, {
      expected_version: (await read(f.event.id)).version,
      state: 'active',
    });
    assert.equal(reopened.statusCode, 200, reopened.body);
    const later = await call('PATCH', f.path, sa, {
      client_uuid: randomUUID(),
      expected_version: saved.json().assessment.version,
      data: { ...f.b.assessment.data, observed_at: '2026-09-24T17:00:00.000Z' },
    });
    assert.equal(later.statusCode, 200, later.body);
    assert.deepEqual((await complete(f.event.id, '2026-09-23')).json().error.details, {
      field: 'ended_on',
      latest: '2026-09-25',
      records: { damage_reports: 1, sitreps: 0 },
    });
    const restored = await complete(f.event.id, '2026-09-24');
    assert.equal(restored.statusCode, 200, restored.body);
    assert.deepEqual([restored.json().ended_on, restored.json().previous_ended_on], ['2026-09-24', null]);

    const d = (await start(sa)).json();
    const sitrep = () => call('POST', `/staff/disasters/${d.id}/sitreps`, sa, { client_uuid: randomUUID() });
    assert.equal((await sitrep()).statusCode, 201);
    assert.deepEqual((await complete(d.id, '2026-09-24')).json().error.details.records, { damage_reports: 0, sitreps: 1 });
    assert.equal((await complete(d.id, '2026-09-25')).statusCode, 200);
    // The final SitRep is made after the end, so it doesn't stop the end date from being corrected or put back.
    (app.deps.clock as ManualClock).advance(2 * 24 * 3600_000);
    sa = bearer(await signIn(app, staff('sa')));
    assert.equal((await sitrep()).statusCode, 201);
    assert.equal((await complete(d.id, '2026-09-26')).statusCode, 200);
    assert.equal((await complete(d.id, '2026-09-25')).statusCode, 200);
  });

  it('lists active before monitoring before completed, and reads an older event as an active one', async () => {
    const old = (
      await call('POST', '/staff/damage-events', sa, {
        client_uuid: randomUUID(),
        name: 'Older event',
        started_on: '2026-09-01',
        source: 'Sample',
      })
    ).json();
    const mon = (await start(sa, { name: 'Sample flood', hazard: 'flood', level: 'none', state: 'monitoring' })).json();
    const act = (await start(sa)).json();
    const done = (await start(sa, { name: 'Finished typhoon', started_on: '2026-09-20' })).json();
    await call('PATCH', `/staff/disasters/${done.id}`, sa, { expected_version: done.version, state: 'completed' });
    const items = (await call('GET', '/staff/disasters', sa)).json().items as { disaster: { id: string; state: string; hazard: string } }[];
    assert.deepEqual(
      items.map((i) => i.disaster.id),
      [act.id, old.id, mon.id, done.id],
    );
    const older = items.find((i) => i.disaster.id === old.id)!.disaster;
    assert.equal(older.state, 'active');
    assert.equal(older.hazard, 'other');
  });

  it('says in the incident and report lists whether each disaster is open or completed (live test F4.1, FI-39)', async () => {
    const old = (
      await call('POST', '/staff/damage-events', sa, {
        client_uuid: randomUUID(),
        name: 'Older event',
        started_on: '2026-09-01',
        source: 'Sample',
      })
    ).json();
    const mon = (await start(sa, { name: 'Sample flood', hazard: 'flood', level: 'none', state: 'monitoring' })).json();
    const done = (await start(sa, { name: 'Finished typhoon', started_on: '2026-09-20' })).json();
    await call('PATCH', `/staff/disasters/${done.id}`, sa, { expected_version: done.version, state: 'completed' });
    type Listed = { id: string; state: string; open: boolean; ended_on: string | null };
    const want = (rows: Listed[]) =>
      assert.deepEqual(
        [old.id, mon.id, done.id].map((id) => {
          const r = rows.find((e) => e.id === id)!;
          return [r.state, r.open, r.ended_on];
        }),
        [
          ['active', true, null],
          ['monitoring', true, null],
          ['completed', false, '2026-09-25'],
        ],
      );
    const events = await call('GET', '/staff/command-events', sa);
    assert.equal(events.statusCode, 200, events.body);
    want(events.json().items as Listed[]);
    const context = await call('GET', '/staff/disaster-report-context', sa);
    assert.equal(context.statusCode, 200, context.body);
    want(context.json().events as Listed[]);
  });

  it('counts linked incidents and validated damage by barangay, only for what the person may see', async () => {
    const f = await damageFixture(app, sa, 'validated', { families: 12, people: 40, houses_total: 3, houses_partial: 5 });
    await damageFixture(app, sa, 'draft');
    const c = await commandFixture(app, sa);
    const row = (await app.deps.store.repo(C.commandCases).find({ limit: 1 }))[0]!;
    await app.deps.store.repo(C.commandCases).update(row.id, { event_id: f.event.id }, row.version);
    void c;
    const all = (await call('GET', `/staff/disasters/${f.event.id}`, sa)).json();
    assert.equal(all.figures.damage.validated, 1);
    assert.equal(all.figures.damage.families, 12);
    assert.equal(all.figures.damage.people, 40);
    assert.deepEqual(all.figures.damage.by_barangay, [{ barangay: 'Tawad', families: 12, people: 40, houses_total: 3, houses_partial: 5 }]);
    assert.equal(all.figures.incidents.total, 1);
    assert.equal(all.figures.incidents.open, 1);
    await grant({ 'Incident reports': ['View'] }, ['Bacolod']);
    const narrow = (await call('GET', `/staff/disasters/${f.event.id}`, viewer)).json();
    assert.equal(narrow.figures.damage, null);
    assert.equal(narrow.figures.relief, null);
    assert.equal(narrow.figures.incidents.total, row.barangay === 'Bacolod' ? 1 : 0);
  });
});
