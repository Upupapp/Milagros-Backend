import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { ELIGIBILITY } from '../../src/modules/relief-intake/schemas.ts';
import { damageFixture } from '../damage-fixtures.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { staff, type H } from '../request-helpers.ts';

/**
 * S9, decided 26 Dec 2026: in a disaster, families on a list that was approved once get their relief at a counter, without a
 * request in the app. The pack counts like any other one. The viewer holds Approve, Release and Distribute relief here.
 */
describe('relief by list', () => {
  let app: FastifyInstance;
  let clock: ManualClock;
  let f: Awaited<ReturnType<typeof physicalFixture>>;
  let family: { id: string; barangay_id: string; barangay: string; head_individual_id: string };
  let event: string;
  beforeEach(async () => {
    clock = new ManualClock('2026-12-26T04:00:00Z');
    app = await buildDemoApp({}, { clock });
    f = await physicalFixture(app, { stock: '25.000' });
    const own = await f.okay('GET', '/citizen/relief-intake-context?contract=S07-INTAKE-1', f.citizen);
    family = await app.deps.store.repo(C.families).require(own.family.id);
    const made = await f.call('POST', '/staff/disasters', f.sa, {
      client_uuid: randomUUID(),
      name: 'Typhoon Sample',
      hazard: 'typhoon',
      level: 'signal_2',
      state: 'active',
      started_on: '2026-12-24',
    });
    assert.equal(made.statusCode, 201, made.body);
    event = made.json().id;
    await setEvent(event);
  });
  afterEach(() => app.close());

  /** The operation belongs to this disaster (null: to none). */
  async function setEvent(event_id: string | null) {
    const cycle = await app.deps.store.repo(C.reliefCycles).require(f.cycle.id);
    f.cycle.version = (await app.deps.store.repo(C.reliefCycles).update(cycle.id, { event_id }, cycle.version)).version;
  }
  /** Somebody of the family is inside a center now. */
  const checkIn = async (familyId = family.id, state: 'present' | 'departed' = 'present') =>
    app.deps.store.repo(C.evacuationMembers).insert({
      member_id: randomUUID(),
      identity_key: randomUUID(),
      aggregate_id: randomUUID(),
      family_id: familyId,
      state,
      centre_id: state === 'present' ? randomUUID() : null,
      room_id: state === 'present' ? randomUUID() : null,
    });
  const send = (path: string, body: unknown, by: H = f.reviewer) => f.call('POST', path, by, body);
  const make = (over: Record<string, unknown> = {}, by: H = f.reviewer) =>
    send(
      `/staff/relief-cycles/${f.cycle.id}/lists`,
      { client_uuid: randomUUID(), program_key: f.svc.key, sources: ['centers'], ...over },
      by,
    );
  const page = async (r: Awaited<ReturnType<typeof make>>, status = 200) => {
    assert.equal(r.statusCode, status, r.body);
    return r.json();
  };
  const refused = (r: Awaited<ReturnType<typeof make>>, status: number, code: string) => {
    assert.equal(r.statusCode, status, r.body);
    assert.equal(r.json().error.code, code, r.body);
    return r.json().error;
  };
  /** An approved list with the family on it. */
  async function approved() {
    await checkIn();
    const p = await page(await make(), 201);
    return page(await send(`/staff/relief-lists/${p.list.id}/approve`, { expected_version: p.list.version, families: p.families.length }));
  }
  const handOut = async (p: { families: { id: string }[] }, over: Record<string, unknown> = {}, by: H = f.reviewer) =>
    send(
      `/staff/relief-list-families/${p.families[0]!.id}/hand-out`,
      { client_uuid: randomUUID(), lot_id: f.lot.id, receiver_member_id: await head(p.families[0]!.id), ...over },
      by,
    );
  const counter = (row: string) => f.okay('GET', '/staff/relief-list-families/' + row, f.reviewer);
  const head = async (row: string) => (await counter(row)).members.find((m: { is_head: boolean }) => m.is_head).id as string;
  const stock = async () => (await app.deps.store.repo(C.reliefLots).require(f.lot.id)).on_hand_atoms;

  it('takes the families that are inside a center now, and nobody gets anything before the list is approved', async () => {
    await checkIn();
    await checkIn(randomUUID());
    const other = (await app.deps.store.repo(C.families).find({})).find((x) => x.id !== family.id)!;
    await checkIn(other.id, 'departed');
    const start = await f.okay('GET', `/staff/relief-cycles/${f.cycle.id}/lists`, f.reviewer);
    assert.equal(start.why_not, null);
    assert.deepEqual(
      start.programs.map((p: { key: string; quantity: string }) => [p.key, p.quantity]),
      [[f.svc.key, '10.000']],
    );
    const p = await page(await make(), 201);
    assert.equal(p.list.status, 'draft');
    assert.equal(p.list.name, 'List 1');
    assert.deepEqual(
      p.families.map((x: { family_id: string; source: string; quantity: string }) => [x.family_id, x.source, x.quantity]),
      [[family.id, 'centers', '10.000']],
    );
    assert.equal(p.stopped, 'NOT_APPROVED');
    assert.equal(refused(await handOut(p), 409, 'RELIEF_LIST_STOPPED').details.reason, 'NOT_APPROVED');
    // Whoever may only read it reads who approves it: the very people who can (28 Dec 2026).
    const next = await f.okay('GET', `/staff/who-can/relief-list/${p.list.id}`, f.reviewer),
      approver = (await f.okay('GET', '/staff/me', f.reviewer)).person.name;
    assert.deepEqual([next.waiting, next.needs.action], [true, 'Approve relief']);
    assert.ok(next.people.some((x: { name: string }) => x.name === approver));
    // The approver has to see the number they approve.
    refused(
      await send(`/staff/relief-lists/${p.list.id}/approve`, { expected_version: p.list.version, families: 5 }),
      409,
      'RELIEF_LIST_CHANGED',
    );
    const ok = await page(await send(`/staff/relief-lists/${p.list.id}/approve`, { expected_version: p.list.version, families: 1 }));
    assert.equal(ok.list.status, 'approved');
    assert.equal(ok.stopped, null);
    assert.equal((await f.okay('GET', `/staff/who-can/relief-list/${p.list.id}`, f.reviewer)).waiting, false);
    assert.deepEqual(
      ok.batches.map((b: { id: string; usable: boolean }) => [b.id, b.usable]),
      [[f.lot.id, true]],
    );
    // Who hands out from it: with a warehouse of their own that has the item, and nobody else (28 Dec 2026).
    const hands = async () => await f.okay('GET', `/staff/who-can/relief-hand-out/${p.list.id}`, f.reviewer),
      holder = async () =>
        (
          await f.okay('GET', '/staff/who-can?tab=sakuna&item=Relief%20%26%20logistics&actions=Distribute%20relief', f.reviewer)
        ).rights[0].people.some((x: { name: string }) => x.name === approver),
      gives = await hands();
    assert.deepEqual([gives.waiting, gives.needs.action], [true, 'Distribute relief']);
    assert.ok(gives.people.some((x: { name: string }) => x.name === approver));
    assert.ok(await holder());
    const store = app.deps.store.repo(C.reliefAccess),
      acl = (await store.findOne({ person_id: 'viewer' }))!;
    await store.update(acl.id, { warehouse_ids: [] }, acl.version);
    assert.ok(!(await hands()).people.some((x: { name: string }) => x.name === approver), 'the packs come out of a warehouse');
    assert.equal(await holder(), false);
    await store.update(acl.id, { warehouse_ids: acl.warehouse_ids }, acl.version + 1);
    assert.equal(await holder(), true);
    // A batch that has less than one pack left, or is past its date, can't be handed out: nobody is named for it.
    const lots = app.deps.store.repo(C.reliefLots),
      lot = await lots.require(f.lot.id),
      names = async () => (await hands()).people.length;
    assert.ok((await names()) > 0);
    const less = await lots.update(lot.id, { on_hand_atoms: '9999' }, lot.version);
    assert.equal(await names(), 0, 'less than one pack is left');
    const old = await lots.update(
      lot.id,
      { on_hand_atoms: lot.on_hand_atoms, expiry_kind: 'known', expires_on: '2020-01-01' },
      less.version,
    );
    assert.equal(await names(), 0, 'the batch is past its date');
    await lots.update(lot.id, { expiry_kind: lot.expiry_kind, expires_on: lot.expires_on }, old.version);
    assert.ok((await names()) > 0);
    // A second list of the same program finds nobody new.
    refused(await make(), 409, 'RELIEF_LIST_EMPTY');
  });

  it('takes the families of an approved damage report of the same disaster only', async () => {
    refused(await make({ sources: ['damage'] }), 409, 'RELIEF_LIST_EMPTY');
    const d = await damageFixture(app, f.sa, 'validated', { family_ids: [family.id] }, family.barangay);
    refused(await make({ sources: ['damage'] }), 409, 'RELIEF_LIST_EMPTY');
    await setEvent(d.event.id);
    const p = await page(await make({ sources: ['centers', 'damage'] }), 201);
    assert.deepEqual(
      p.families.map((x: { family_id: string; source: string }) => [x.family_id, x.source]),
      [[family.id, 'damage']],
    );
  });

  it('one press hands the pack out: the stock goes down, the same press sent twice changes nothing', async () => {
    const p = await approved();
    const body = { client_uuid: randomUUID() };
    const given = await page(await handOut(p, body));
    assert.equal(given.list.given, 1);
    assert.equal(given.families[0].handout.quantity, '10.000');
    assert.equal(given.families[0].handout.can_undo, true);
    assert.ok(given.families[0].handout.received_by);
    assert.equal(await stock(), '15000');
    const again = await page(await handOut(p, body));
    assert.equal(again.list.given, 1);
    assert.equal(await stock(), '15000');
    refused(await handOut(p), 409, 'RELIEF_LIST_GIVEN');
    const lists = await f.okay('GET', `/staff/relief-cycles/${f.cycle.id}/lists`, f.reviewer);
    assert.deepEqual(lists.served_family_ids, [family.id]);
    // For the next hand-out day the family may stand on a new list; the allowance says there when it can get its next pack.
    const next = await page(await make(), 201);
    assert.deepEqual([next.list.name, next.families.length], ['List 2', 1]);
    await page(await send(`/staff/relief-lists/${next.list.id}/approve`, { expected_version: next.list.version, families: 1 }));
    refused(await handOut(next), 409, 'RELIEF_LIST_NOT_NOW');
    // The stock history has its line, and the report of what was handed out counts the family.
    const moves = await app.deps.store.repo(C.reliefStockMovements).find({ where: { lot_id: f.lot.id, kind: 'stock_release' } });
    assert.equal(moves.length, 1);
    const report = await f.okay('GET', '/staff/sakuna-analytics/relief-distribution', f.sa);
    assert.deepEqual([report.totals.releases, report.totals.families, report.totals.releases_without_family], [1, 1, 0]);
  });

  it('a pack by list counts for the family’s own request, and the other way round', async () => {
    const p = await approved();
    await page(await handOut(p));
    const c = await counter(p.families[0].id);
    assert.equal(c.last_pack.quantity, '10.000');
    const eligibility = await f.okay('GET', '/citizen/relief-eligibility?contract=' + ELIGIBILITY, f.citizen);
    const mine = eligibility.programs.find((x: { program: { key: string } }) => x.program.key === f.svc.key);
    assert.equal(mine.last_pack_date, '2026-12-26');
  });

  it('a family with an approved pack waiting under its own request gets that one, not a second one by list', async () => {
    await f.approved();
    const p = await approved();
    const e = refused(await handOut(p), 409, 'RELIEF_LIST_NOT_NOW');
    assert.ok(e.details.reason);
    assert.equal(await stock(), '25000');
  });

  it('a hand-out by mistake is undone on the same day: the stock is back and the pack can be handed out again', async () => {
    const p = await approved();
    const given = await page(await handOut(p));
    const undo = (reason = 'Wrong family') => send(`/staff/relief-list-handouts/${given.families[0].handout.id}/undo`, { reason });
    const back = await page(await undo());
    assert.equal(back.list.given, 0);
    assert.equal(back.families[0].handout, null);
    assert.equal(await stock(), '25000');
    await page(await undo());
    assert.equal(await stock(), '25000');
    assert.equal((await f.okay('GET', '/staff/sakuna-analytics/relief-distribution', f.sa)).totals.releases, 0);
    const twice = await page(await handOut(p));
    assert.equal(twice.list.given, 1);
    assert.equal(await stock(), '15000');
    // The next day it is too late: a count corrects the stock then.
    clock.set('2026-12-26T17:00:00Z');
    f.reviewer = bearer(await signIn(app, staff('viewer')));
    refused(
      await send(`/staff/relief-list-handouts/${twice.families[0].handout.id}/undo`, { reason: 'Late' }),
      409,
      'RELIEF_LIST_UNDO_LATE',
    );
  });

  it('a family is added by hand with the reason, stands on one list only, and can be taken off until it got its pack', async () => {
    const p = await page(await make({ sources: [] }), 201);
    assert.equal(p.families.length, 0);
    refused(
      await send(`/staff/relief-lists/${p.list.id}/approve`, { expected_version: p.list.version, families: 0 }),
      409,
      'RELIEF_LIST_EMPTY',
    );
    const head = await app.deps.store.repo(C.individuals).require(family.head_individual_id);
    const found = await f.okay(
      'GET',
      `/staff/relief-lists/${p.list.id}/families-to-add?q=${encodeURIComponent(head.first_name)}`,
      f.reviewer,
    );
    assert.ok(found.items.some((x: { family_id: string; people: number }) => x.family_id === family.id && x.people > 0));
    const add = (list: string) => send(`/staff/relief-lists/${list}/families`, { family_id: family.id, reason: 'Isolated by the flood' });
    const one = await page(await add(p.list.id));
    assert.deepEqual([one.families[0].source, one.families[0].reason], ['hand', 'Isolated by the flood']);
    assert.ok(one.list.version > p.list.version, 'an approver with the old page has to read it again');
    const second = await page(await make({ sources: [], name: 'North side' }), 201);
    assert.equal(refused(await add(second.list.id), 409, 'RELIEF_LIST_FAMILY_LISTED').details.list, 'List 1');
    const ok = await page(await send(`/staff/relief-lists/${p.list.id}/approve`, { expected_version: one.list.version, families: 1 }));
    const given = await page(await handOut(ok));
    refused(
      await send(`/staff/relief-list-families/${given.families[0].id}/remove`, { expected_version: given.families[0].version }),
      409,
      'RELIEF_LIST_USED',
    );
    refused(await send(`/staff/relief-lists/${p.list.id}/discard`, { expected_version: given.list.version }), 409, 'RELIEF_LIST_USED');
    const left = await page(await send(`/staff/relief-lists/${second.list.id}/discard`, { expected_version: second.list.version }));
    assert.deepEqual(
      left.items.map((l: { name: string }) => l.name),
      ['List 1'],
    );
  });

  it('only who is assigned to the program can approve; somebody else with the right reads what is missing', async () => {
    await checkIn();
    const p = await page(await make(), 201);
    assert.deepEqual([p.can.approve, p.can.approve_needs], [true, null]);
    const assignments = app.deps.store.repo(C.reliefIntakeAssignments);
    for (const a of await assignments.find({ where: { person_id: 'viewer', active: true } }))
      await assignments.update(a.id, { active: false }, a.version);
    const now = await f.okay('GET', '/staff/relief-lists/' + p.list.id, f.reviewer);
    assert.deepEqual([now.can.make, now.can.approve, now.can.approve_needs], [true, false, 'ASSIGNMENT']);
    refused(
      await send(`/staff/relief-lists/${p.list.id}/approve`, { expected_version: p.list.version, families: 1 }),
      403,
      'RULE_ASSIGNMENT_REQUIRED',
    );
  });

  it('needs an open operation of a disaster that has not ended', async () => {
    await checkIn();
    await setEvent(null);
    assert.equal(refused(await make(), 409, 'RELIEF_LIST_OPERATION').details.reason, 'NO_DISASTER');
    await setEvent(event);
    const row = await app.deps.store.repo(C.damageEvents).require(event);
    await app.deps.store.repo(C.damageEvents).update(event, { state: 'completed' }, row.version);
    assert.equal(refused(await make(), 409, 'RELIEF_LIST_OPERATION').details.reason, 'DISASTER_ENDED');
    assert.equal((await f.okay('GET', `/staff/relief-cycles/${f.cycle.id}/lists`, f.reviewer)).why_not, 'DISASTER_ENDED');
  });

  it('staff of another barangay neither see nor serve the family, and only staff of the whole town approve', async () => {
    const p = await approved();
    const elsewhere = (await app.deps.store.repo(C.barangays).find({})).find((b) => b.id !== family.barangay_id)!;
    await f.okay('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: [elsewhere.name],
      tabs: {
        sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View', 'Approve relief', 'Distribute relief'] } },
        tulong: { subs: ['programs', 'applications'], items: { [f.svc.item]: ['View', 'Approve'] } },
      },
    });
    f.reviewer = bearer(await signIn(app, staff('viewer')));
    const seen = await f.okay('GET', '/staff/relief-lists/' + p.list.id, f.reviewer);
    assert.equal(seen.families.length, 0);
    assert.equal(seen.list.families, 1);
    const r = await send(`/staff/relief-list-families/${p.families[0].id}/hand-out`, {
      client_uuid: randomUUID(),
      lot_id: f.lot.id,
      receiver_member_id: family.head_individual_id,
    });
    assert.equal(r.statusCode, 403, r.body);
    assert.equal(await stock(), '25000');
  });

  it('View alone reads a list; it makes, approves and hands out nothing', async () => {
    const p = await approved();
    await f.okay('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View'] } } },
    });
    f.reviewer = bearer(await signIn(app, staff('viewer')));
    const seen = await f.okay('GET', '/staff/relief-lists/' + p.list.id, f.reviewer);
    assert.deepEqual(seen.can, { make: false, approve: false, approve_needs: null, hand_out: false });
    assert.deepEqual(seen.batches, []);
    refused(await make({ sources: [] }), 403, 'MISSING_ACTION');
    refused(await handOut(p), 403, 'MISSING_ACTION');
  });
});
