import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { roleByKey } from '../../src/modules/access/portal/roles.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

/** S15, decided 26 Dec 2026: one checked list of the dead, injured and missing people of a disaster. */
const SUB = 'Reports & executive';
const RECORD = ['View', 'Record casualties', 'View casualty names'];
const HEALTH = ['View', 'Check dead and injured', 'View casualty names'];
const MSWDO = ['View', 'Certify missing people', 'View casualty names'];

describe('the dead, injured and missing people of a disaster', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let clock: ManualClock;
  let sa: H;
  let recorder: H;
  let checker: H;
  let event: string;
  let tawad: string;
  beforeEach(async () => {
    clock = new ManualClock('2026-12-26T04:00:00Z');
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    recorder = bearer(await signIn(app, staff('viewer')));
    checker = bearer(await signIn(app, staff('editor1')));
    await give('viewer', RECORD);
    await give('editor1', HEALTH);
    const made = await call('POST', '/staff/disasters', sa, {
      client_uuid: randomUUID(),
      name: 'Typhoon Sample',
      hazard: 'typhoon',
      level: 'signal_2',
      state: 'active',
      started_on: '2026-12-24',
    });
    assert.equal(made.statusCode, 201, made.body);
    event = made.json().id;
    tawad = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!.id;
  });
  afterEach(async () => app.close());

  async function give(who: string, actions: string[], scope: 'lgu' | string[] = 'lgu') {
    const r = await call('PUT', `/staff/users/${who}/grants`, sa, {
      scope,
      tabs: { sakuna: { subs: ['reports-and-executive'], items: { [SUB]: actions } } },
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  const person = (over: Record<string, unknown> = {}) => ({
    kind: 'injured',
    last_name: 'Dumating',
    first_name: 'Rosenda',
    middle_name: null,
    age: 42,
    sex: 'Female',
    barangay_id: tawad,
    happened_on: '2026-12-25',
    place: 'Purok 3',
    what_happened: 'A coconut tree fell on the house',
    care: 'Rural Health Unit',
    source: 'responders',
    papers: [],
    ...over,
  });
  const add = async (over: Record<string, unknown> = {}, by = recorder) =>
    call('POST', `/staff/disasters/${event}/casualties`, by, { client_uuid: randomUUID(), ...person(over) });
  const read = async (by = sa) => (await call('GET', `/staff/disasters/${event}/casualties`, by)).json();
  const check = (row: { id: string; version: number }, by: H, more: Record<string, unknown> = { decision: 'confirm' }) =>
    call('POST', `/staff/casualties/${row.id}/check`, by, { expected_version: row.version, ...more });
  const approve = (n: { dead: number; injured: number; missing: number }, by = sa) =>
    call('POST', `/staff/disasters/${event}/casualty-lists`, by, { client_uuid: randomUUID(), ...n });
  const code = (r: { json: () => { error: { code: string } } }) => r.json().error.code;

  it('each office has its part: the MDRRMO records, the heads of Health and the MSWDO check, the MDRRMO head approves', () => {
    const of = (k: string) => roleByKey(k)!.grant['sakuna']?.items[SUB] ?? [];
    for (const k of ['mdrrmo', 'mdrrmo-staff']) assert.ok(of(k).includes('Record casualties'), k);
    assert.ok(of('mdrrmo').includes('Approve casualty list'));
    assert.ok(!of('mdrrmo-staff').includes('Approve casualty list'));
    assert.deepEqual(of('health'), HEALTH);
    assert.deepEqual(of('mswdo'), MSWDO);
    for (const k of ['health-staff', 'mswdo-staff']) assert.deepEqual(of(k), [], k);
  });

  it('a person is recorded, checked by somebody else, and counted in the approved list and the next SitRep', async () => {
    const made = await add();
    assert.equal(made.statusCode, 201, made.body);
    const row = made.json().items[0];
    assert.equal(row.status, 'waiting');
    assert.equal(row.can_check, false);
    assert.deepEqual(made.json().counts.injured, { checked: 0, waiting: 1 });
    // Whoever checks is told; whoever recorded it can't check it, also with the right.
    const told = await app.deps.store.repo(C.staffNotices).find({});
    assert.ok(told.some((n) => /injured waits for your check/.test(n.title) && n.link === `/sakuna/disasters/${event}/casualties`));
    assert.equal((await approve({ dead: 0, injured: 1, missing: 0 })).statusCode, 409);
    // Whoever recorded it reads who checks it, and is never one of them (28 Dec 2026).
    const next = await call('GET', `/staff/who-can/casualty/${row.id}`, recorder);
    assert.equal(next.statusCode, 200, next.body);
    assert.deepEqual([next.json().waiting, next.json().mine, next.json().needs.action], [true, true, 'Check dead and injured']);
    const whoRecorded = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!,
      recorded = (await call('GET', '/staff/me', recorder)).json().person.name;
    assert.ok(whoRecorded && next.json().total > 0);
    assert.ok(!next.json().people.some((p: { name: string }) => p.name === recorded));
    await give('viewer', [...RECORD, 'Check dead and injured']);
    const self = await check(row, recorder);
    assert.equal(self.statusCode, 403);
    assert.equal(code(self), 'CASUALTY_SELF_CHECK');

    assert.equal((await read(checker)).items[0].can_check, true);
    const ok = await check(row, checker);
    assert.equal(ok.statusCode, 200, ok.body);
    assert.deepEqual(ok.json().counts.injured, { checked: 1, waiting: 0 });
    assert.equal((await call('GET', `/staff/who-can/casualty/${row.id}`, recorder)).json().waiting, false);
    // Opened and saved without a change: it stays checked.
    const same = await call('PATCH', `/staff/casualties/${row.id}`, recorder, {
      expected_version: ok.json().items[0].version,
      ...person(),
    });
    assert.equal(same.statusCode, 200, same.body);
    assert.deepEqual(same.json().counts.injured, { checked: 1, waiting: 0 });

    assert.equal(code(await approve({ dead: 0, injured: 2, missing: 0 })), 'CASUALTY_LIST_CHANGED');
    assert.equal((await approve({ dead: 0, injured: 1, missing: 0 }, checker)).statusCode, 403);
    const list = await approve({ dead: 0, injured: 1, missing: 0 });
    assert.equal(list.statusCode, 201, list.body);
    assert.deepEqual([list.json().list.number, list.json().list.injured, list.json().list.changed_since], [1, 1, false]);
    assert.equal(code(await approve({ dead: 0, injured: 1, missing: 0 })), 'CASUALTY_LIST_SAME');

    // One more is recorded: the SitRep keeps the approved numbers and says that one more waits.
    assert.equal((await add({ kind: 'dead', last_name: 'Sample', first_name: 'Two' })).statusCode, 201);
    const sitrep = await call('POST', `/staff/disasters/${event}/sitreps`, sa, { client_uuid: randomUUID() });
    assert.equal(sitrep.statusCode, 201, sitrep.body);
    assert.deepEqual(sitrep.json().content.casualties, { dead: 0, injured: 1, missing: 0, list_number: 1, waiting: 1 });
    for (const kind of ['csv', 'pdf', 'xlsx']) {
      const file = await call('GET', `/staff/disaster-sitreps/${sitrep.json().id}/export?format=${kind}`, sa);
      if (file.statusCode !== 404) assert.equal(file.statusCode, 200, `${kind}: ${file.body.slice(0, 200)}`);
    }
  });

  it('the MSWDO certifies the missing and not the injured; a missing person found dead is checked again', async () => {
    const missing = (await add({ kind: 'missing', what_happened: 'Went out to sea' })).json().items[0];
    assert.equal((await check(missing, checker)).statusCode, 403);
    await give('editor1', MSWDO);
    const done = await check(missing, checker);
    assert.equal(done.statusCode, 200, done.body);
    const now = done.json().items[0];
    const { client_uuid: _c, ...fields } = {
      client_uuid: '',
      ...person({ kind: 'dead', what_happened: 'Drowned', papers: ['identification'] }),
    };
    const dead = await call('PATCH', `/staff/casualties/${now.id}`, recorder, { expected_version: now.version, ...fields });
    assert.equal(dead.statusCode, 200, dead.body);
    assert.deepEqual(dead.json().counts, {
      dead: { checked: 0, waiting: 1 },
      injured: { checked: 0, waiting: 0 },
      missing: { checked: 0, waiting: 0 },
    });
    assert.equal((await check(dead.json().items[0], checker)).statusCode, 403);
  });

  it('found alive or recorded by mistake: off the list, with its history kept', async () => {
    const a = (await add({ kind: 'missing' })).json().items[0];
    const off = await call('POST', `/staff/casualties/${a.id}/take-off`, recorder, {
      expected_version: a.version,
      why: 'found_alive',
      note: 'Came home',
    });
    assert.equal(off.statusCode, 200, off.body);
    assert.deepEqual(off.json().items, []);
    const b = (await add()).json().items[0];
    const wrong = await call('POST', `/staff/casualties/${b.id}/take-off`, recorder, {
      expected_version: b.version,
      why: 'found_alive',
      note: 'x',
    });
    assert.equal(code(wrong), 'CASUALTY_NOT_MISSING');
    const history = (await call('GET', `/staff/casualties/${a.id}/history`, recorder)).json().items as { action: string; note: string }[];
    assert.deepEqual(
      history.map((h) => [h.action, h.note]),
      [
        ['record', ''],
        ['found_alive', 'Came home'],
      ],
    );
    assert.equal((await check(a, checker)).statusCode, 409);
  });

  it('a returned entry names what to correct, and the one who recorded it hears it', async () => {
    const row = (await add()).json().items[0];
    assert.equal(code(await check(row, checker, { decision: 'return' })), 'REASON_REQUIRED');
    const back = await check(row, checker, { decision: 'return', reason: 'Which clinic?' });
    assert.equal(back.statusCode, 200, back.body);
    assert.equal(back.json().items[0].status, 'returned');
    const who = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
    const told = await app.deps.store.repo(C.staffNotices).find({ where: { user_id: who.user_id } });
    assert.ok(told.some((n) => /was returned to be corrected/.test(n.title) && n.detail.includes('Which clinic?')));
    const now = back.json().items[0];
    assert.equal(code(await check(now, checker)), 'CASUALTY_NOT_WAITING');
    const { ...fields } = person({ care: 'Provincial hospital' });
    const again = await call('PATCH', `/staff/casualties/${now.id}`, recorder, { expected_version: now.version, ...fields });
    assert.equal(again.json().items[0].status, 'waiting');
    // Over an older version: refused, nothing is overwritten.
    assert.equal(
      (await call('PATCH', `/staff/casualties/${now.id}`, recorder, { expected_version: now.version, ...fields })).statusCode,
      409,
    );
  });

  it('the same name is asked about once; the same press sent twice records one person', async () => {
    const key = randomUUID();
    const twice = () => call('POST', `/staff/disasters/${event}/casualties`, recorder, { client_uuid: key, ...person() });
    assert.equal((await twice()).statusCode, 201);
    assert.equal((await twice()).statusCode, 201);
    assert.equal((await read()).items.length, 1);
    const same = await add({ first_name: 'ROSENDA', last_name: 'dumating ' });
    assert.equal(code(same), 'CASUALTY_ALREADY_LISTED');
    assert.equal((await add({ same_name_ok: true })).statusCode, 201);
    // Two people nobody could name yet are two people.
    for (let i = 0; i < 2; i++) assert.equal((await add({ last_name: '', first_name: '' })).statusCode, 201);
    assert.equal((await read()).items.length, 4);
  });

  it('counts for everybody who opens the disaster, names only with the right; barangay staff see their own people', async () => {
    await add();
    const other = (await app.deps.store.repo(C.barangays).find({})).find((b) => b.id !== tawad)!;
    await add({ kind: 'dead', last_name: 'Sample', barangay_id: other.id });
    await give('editor1', ['View']);
    const plain = await read(checker);
    assert.deepEqual(plain.items, []);
    assert.deepEqual([plain.counts.dead.waiting, plain.counts.injured.waiting], [1, 1]);
    assert.equal(JSON.stringify(plain).includes('Dumating'), false);
    const id = (await read()).items[0].id;
    assert.equal((await call('GET', `/staff/casualties/${id}/history`, checker)).statusCode, 403);

    await give('editor1', RECORD, ['Tawad']);
    const mine = await read(checker);
    assert.deepEqual(
      mine.items.map((r: { barangay: string }) => r.barangay),
      ['Tawad'],
    );
    assert.equal(mine.list, null);
    assert.equal((await add({ last_name: 'Third', barangay_id: other.id }, checker)).statusCode, 403);
  });

  it('the day is within the disaster and not later than today', async () => {
    for (const [happened_on, reason] of [
      ['2026-12-27', 'IN_FUTURE'],
      ['2026-12-23', 'BEFORE_DISASTER_STARTED'],
    ]) {
      const r = await add({ happened_on });
      assert.equal(r.statusCode, 400, r.body);
      assert.equal(r.json().error.details.reason, reason);
    }
  });
});
