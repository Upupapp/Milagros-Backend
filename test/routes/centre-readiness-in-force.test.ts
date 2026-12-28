import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp } from '../helpers.ts';
import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';
import { readinessFixture } from '../readiness-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import type { MaterialType } from '../../src/modules/centre-readiness/schemas.ts';

/**
 * 28 Dec 2026: at an open center with people inside, sending the readiness again refused every next family at the door until
 * another person approved it. The last approval now counts until the next one, as strict as the newest version makes it. A changed
 * setup ends it, and so does a version that said the center isn't ready.
 */
describe('the approval in force while a newer version waits', () => {
  let app: FastifyInstance, f: Awaited<ReturnType<typeof normalArrivalFixture>>, clock: ManualClock, room1: string, room2: string;
  beforeEach(async () => {
    clock = new ManualClock('2026-10-18T00:00:00Z');
    app = await buildDemoApp({}, { clock });
    // Two rooms of 10 in a center of 10, approved; one person of the family is inside, in the first room.
    f = await normalArrivalFixture(app, true);
    room1 = f.inventory.rooms[0]!.id;
    room2 = f.room2!;
    await f.arrive([f.memberIds[0]!]);
    // The approver reads who is inside, so they hold the office the family is registered with.
    await app.deps.store.repo(C.evacuationAccess).insert({ person_id: 'mswdo2', office_ids: [f.office.id], receiving_centre_ids: [] });
  });
  afterEach(() => app.close());

  /** `room` changes every room, `first` only the one with somebody inside. */
  type Room = Partial<MaterialType['rooms'][number]>;
  type Change = Omit<Partial<MaterialType>, 'rooms'> & { room?: Room; first?: Room };
  const again = ({ room, first, ...change }: Change = {}): MaterialType => ({
    ...f.material,
    ...change,
    rooms: f.material.rooms.map((r) => ({ ...r, ...room, ...(r.room_id === room1 ? first : {}) })),
    opening: { ...f.material.opening, intent: 'preserve' },
  });
  async function send(change?: Change) {
    await f.save(again(change));
    await f.submit();
  }
  /** The center as the check-in desk is offered it, for the next member of the family. */
  async function atTheDoor(member = f.memberIds[1]!) {
    const r = await f.call('GET', f.root + '/aggregates/' + f.aggregateId + '/options?limit=20&member_ids=' + member, f.operator);
    assert.equal(r.statusCode, 200, r.body);
    const c = r.json().items.find((x: { centre_id: string }) => x.centre_id === f.id);
    return {
      available: c.available as boolean,
      reasons: c.reasons as string[],
      limit: c.person_limit as number | null,
      rooms: Object.fromEntries(c.rooms.map((x: { room_id: string }) => [x.room_id, x])) as Record<
        string,
        { available: boolean; reasons: string[]; person_limit: number | null; accessible: string | null }
      >,
    };
  }
  async function setup(change: (inventory: typeof f.inventory) => object) {
    const cfg = (await app.deps.store.repo(C.centreConfigurations).findOne({ centre_id: f.id }))!;
    const r = await f.call('POST', f.configPath + '/inventory', f.sa, {
      client_uuid: randomUUID(),
      expected_version: cfg.version,
      profile_revision: cfg.profile_revision,
      inventory: change(cfg.inventory as typeof f.inventory),
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  const oneRoom = (id: string, change: object) =>
    setup((i) => ({ ...i, rooms: i.rooms.map((r) => (r.id === id ? { ...r, ...change } : r)) }));
  async function evidence(change: object) {
    const cfg = (await app.deps.store.repo(C.centreConfigurations).findOne({ centre_id: f.id }))!,
      e = cfg.evidence.find((x) => x.id === f.material.evidence[0]!.id)!;
    const r = await f.call('PUT', f.configPath + '/evidence/' + e.id, f.sa, {
      client_uuid: randomUUID(),
      expected_version: e.version,
      expected_configuration_version: cfg.version,
      profile_revision: cfg.profile_revision,
      fields: { ...f.fields, ...change },
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  async function reported() {
    const r = await f.call('GET', '/staff/sakuna-analytics/evacuation-centres', f.sa);
    assert.equal(r.statusCode, 200, r.body);
    const data = r.json().managed.data;
    return {
      in: data.by_centre.find((c: { centre_id: string }) => c.centre_id === f.id) as { capacity: number; present: number } | undefined,
      out: data.excluded.find((c: { centre_id: string }) => c.centre_id === f.id) as { reasons: string[] } | undefined,
    };
  }

  it('sent again: check-in, the places and the reports go on with the approved numbers until the new ones are approved', async () => {
    const more = { centre_limit: 30, room: { limit: 20 } };
    await f.save(again(more));
    assert.equal((await atTheDoor()).available, true, 'a draft closes nothing');
    await f.submit();
    let v = await f.read();
    assert.equal(v.declaration?.state, 'submitted');
    assert.deepEqual([v.applicability.available, v.applicability.reasons], [true, []]);
    assert.deepEqual([v.in_force?.centre_limit, v.newer_reasons], [10, []]);
    const door = await atTheDoor();
    assert.deepEqual([door.available, door.reasons, door.limit, door.rooms[room1]!.person_limit], [true, [], 10, 10]);
    assert.equal((await reported()).in?.capacity, 10);

    await f.arrive([f.memberIds[1]!]);
    v = await f.read();
    assert.equal(v.counter?.counts.present, 2);
    assert.equal(v.submission_current, true, 'who came in since does not undo what was sent');
    await f.decide();
    v = await f.read();
    assert.deepEqual([v.applicability.available, v.in_force?.centre_limit, v.newer_reasons], [true, 30, null]);
    assert.equal((await atTheDoor(f.memberIds[2]!)).rooms[room1]!.person_limit, 20);
    assert.equal((await reported()).in?.capacity, 30);
  });

  it('lower limits and less help in the newest version count at once, also when it was returned', async () => {
    await send({ centre_limit: 2, room: { limit: 1, medical: 'no' } });
    const stricter = async (state: string) => {
      const v = await f.read();
      assert.equal(v.declaration?.state, state);
      assert.deepEqual([v.applicability.available, v.applicability.reasons, v.in_force?.centre_limit], [true, [], 2]);
      assert.deepEqual(
        v.in_force?.rooms.map((r) => [r.limit, r.medical, r.accessible, r.usable]),
        [
          [1, 'no', 'yes', true],
          [1, 'no', 'yes', true],
        ],
      );
      const door = await atTheDoor();
      assert.deepEqual([door.rooms[room1]!.available, door.rooms[room2]!.available], [false, true]);
      assert.deepEqual(door.rooms[room1]!.reasons, ['ARRIVAL_CAPACITY']);
    };
    await stricter('submitted');
    await f.decide('changes_requested');
    await stricter('changes_requested');
    // The next version is the newest one then: with the approved numbers again, those count.
    await f.save(again());
    assert.deepEqual([(await f.read()).in_force?.centre_limit, (await atTheDoor()).rooms[room1]!.available], [10, true]);
  });

  it('a room that is not accessible any more is not for people who need help either', async () => {
    await f.save(again({ first: { accessible: 'no', assisted: 'unknown' } }));
    const rooms = (await f.read()).in_force!.rooms,
      one = rooms.find((r) => r.room_id === room1)!,
      two = rooms.find((r) => r.room_id === room2)!;
    assert.deepEqual([one.accessible, one.assisted, one.medical, one.usable], ['no', 'no', 'yes', true]);
    assert.deepEqual([two.accessible, two.assisted], ['yes', 'yes']);
    const door = await atTheDoor();
    assert.deepEqual([door.available, door.rooms[room1]!.accessible], [true, 'no']);
  });

  it('a room with more people than a lowered limit takes nobody new, and the other rooms go on', async () => {
    await f.arrive([f.memberIds[1]!]);
    await f.save(again({ first: { limit: 1 } }));
    const v = await f.read(),
      door = await atTheDoor(f.memberIds[2]!);
    assert.deepEqual([v.applicability.available, v.applicability.reasons], [true, []]);
    assert.deepEqual([door.available, door.reasons], [true, []]);
    assert.deepEqual([door.rooms[room1]!.available, door.rooms[room1]!.reasons], [false, ['ARRIVAL_CAPACITY']]);
    await f.arrive([f.memberIds[2]!], f.id, room2);
    assert.equal((await f.read()).counter?.counts.present, 3);

    // More people than the whole center may hold: nobody new until some have left, and no new approval is needed for that.
    await f.save(again({ centre_limit: 2 }));
    assert.deepEqual((await f.read()).applicability.reasons, ['CENTRE_OVER_CAPACITY']);
    assert.deepEqual((await atTheDoor()).reasons, ['ARRIVAL_UNAVAILABLE']);
    await f.checkOut([f.memberIds[2]!]);
    assert.deepEqual((await f.read()).applicability.reasons, []);
  });

  it('a center that was never approved stays closed, sent or not', async () => {
    const other = await readinessFixture(app);
    await f.grantOps();
    const closed = async () => {
      const v = await other.read();
      assert.equal(v.applicability.available, false);
      assert.ok(v.applicability.reasons.includes('EXPLICIT_MDRRMO_APPROVAL_REQUIRED'));
      assert.equal(v.in_force, null);
      const r = await f.call('GET', f.root + '/aggregates/' + f.aggregateId + '/options?limit=20&member_ids=' + f.memberIds[1], f.operator);
      const c = r.json().items.find((x: { centre_id: string }) => x.centre_id === other.id);
      assert.deepEqual([c.available, c.reasons, c.person_limit], [false, ['ARRIVAL_APPROVAL_REQUIRED'], null]);
    };
    await closed();
    await other.save();
    await closed();
    await other.submit();
    await closed();
    await other.decide('changes_requested');
    await closed();
    await f.grant('viewer', ['View']);
    assert.deepEqual((await other.read()).applicability.reasons, ['READINESS_PRIVATE_REQUIRED', 'EXPLICIT_MDRRMO_APPROVAL_REQUIRED']);
  });

  it('an approval that ran out stops check-in, although a newer version waits', async () => {
    await f.save(again({ expires: new Date(clock.now().getTime() + 60_000).toISOString() }));
    await f.submit();
    await f.decide();
    await send();
    assert.equal((await atTheDoor()).available, true);
    clock.advance(60_001);
    const v = await f.read();
    assert.equal(v.applicability.available, false);
    for (const why of ['EXPLICIT_MDRRMO_APPROVAL_REQUIRED', 'SOURCE_ENDED']) assert.ok(v.applicability.reasons.includes(why), why);
    const door = await atTheDoor();
    assert.deepEqual([door.available, door.reasons, door.limit], [false, ['ARRIVAL_APPROVAL_REQUIRED'], null]);
    assert.ok((await reported()).out?.reasons.includes('SOURCE_ENDED'));
    await f.decide();
    assert.equal((await atTheDoor()).available, true, 'the new version opens it again');
  });

  it('the earlier end in a newer version counts, also when that version was returned', async () => {
    const soon = new Date(clock.now().getTime() + 60_000).toISOString();
    await send({ expires: soon });
    assert.equal((await f.read()).in_force?.expires, soon);
    await f.decide('changes_requested');
    assert.equal((await f.read()).in_force?.expires, soon);
    assert.equal((await atTheDoor()).available, true);
    clock.advance(60_001);
    const { reasons } = (await f.read()).applicability;
    for (const why of ['EXPLICIT_MDRRMO_APPROVAL_REQUIRED', 'SOURCE_ENDED']) assert.ok(reasons.includes(why), why);
    assert.deepEqual((await atTheDoor()).reasons, ['ARRIVAL_APPROVAL_REQUIRED']);
  });

  it('once a newer version said the center is not ready, only a new approval opens it again', async () => {
    const closed = async (state: string) => {
      const v = await f.read();
      assert.equal(v.declaration?.state, state);
      for (const why of ['EXPLICIT_MDRRMO_APPROVAL_REQUIRED', 'CENTRE_FACTS_UNKNOWN_OR_NOT_READY'])
        assert.ok(v.applicability.reasons.includes(why), state + ' ' + why);
      const door = await atTheDoor();
      assert.deepEqual([door.available, door.reasons, door.limit], [false, ['ARRIVAL_APPROVAL_REQUIRED'], null]);
    };
    await f.save(again({ ready: 'no' }));
    await closed('draft');
    // "Send again" always says ready, and a return changes nothing: the building may still be unsafe.
    await send();
    assert.deepEqual((await f.read()).newer_reasons, []);
    await closed('submitted');
    await f.decide('changes_requested');
    await closed('changes_requested');
    assert.ok((await reported()).out?.reasons.includes('EXPLICIT_MDRRMO_APPROVAL_REQUIRED'));
    await send();
    await f.decide();
    assert.deepEqual([(await f.read()).applicability.reasons, (await atTheDoor()).available], [[], true]);
    // What was said before that approval is over.
    await f.save(again());
    assert.equal((await atTheDoor()).available, true);
  });

  it('a room the newest version leaves out or says is not ready takes nobody new; a blank draft says nothing', async () => {
    const door = async () => {
      const d = await atTheDoor();
      return [d.rooms[room1]!.available, d.rooms[room2]!.available];
    };
    await f.save(again({ first: { ready: 'no' } }));
    assert.deepEqual(await door(), [false, true]);
    await f.save({ ...again(), rooms: again().rooms.filter((r) => r.room_id !== room1) });
    assert.deepEqual(await door(), [false, true]);
    assert.deepEqual((await f.read()).in_force?.rooms.map((r) => [r.room_id === room1, r.usable]).sort(), [
      [false, true],
      [true, false],
    ]);
    await f.save(again({ room: { ready: 'no' } }));
    assert.ok((await f.read()).applicability.reasons.includes('ACTIVE_ROOM_REQUIRED'));
    assert.equal((await atTheDoor()).available, false);
    await f.save(again({ centre_limit: null, ready: 'unknown', room: { limit: null, ready: 'unknown', medical: 'unknown' } }));
    assert.deepEqual([(await atTheDoor()).available, (await f.read()).in_force?.centre_limit], [true, 10]);
    assert.ok((await f.read()).newer_reasons?.includes('CENTRE_FACTS_UNKNOWN_OR_NOT_READY'));
  });

  it('a changed setup ends the approval, and no version that waits brings it back', async () => {
    await oneRoom(room2, { people: 5 });
    assert.ok((await f.read()).applicability.reasons.includes('APPROVED_MATERIAL_CHANGED'));
    let door = await atTheDoor();
    assert.deepEqual([door.available, door.reasons, door.limit], [false, ['ARRIVAL_SOURCE_CHANGED'], null]);

    await evidence({ limit: 10 });
    f.material.evidence = [{ id: f.material.evidence[0]!.id, version: 2 }];
    await send();
    const v = await f.read();
    for (const why of ['EXPLICIT_MDRRMO_APPROVAL_REQUIRED', 'APPROVED_MATERIAL_CHANGED'])
      assert.ok(v.applicability.reasons.includes(why), why);
    door = await atTheDoor();
    assert.deepEqual([door.available, door.reasons], [false, ['ARRIVAL_APPROVAL_REQUIRED']]);
    assert.ok((await reported()).out);
    await f.decide();
    assert.equal((await atTheDoor()).available, true);

    // The same when the setup changes while a version waits.
    await send();
    assert.equal((await atTheDoor()).available, true);
    await evidence({ limit: 10, withdrawn: true });
    assert.deepEqual((await atTheDoor()).reasons, ['ARRIVAL_APPROVAL_REQUIRED']);
  });

  it('people who come in while a draft is written do not stop it from being sent; a changed setup does', async () => {
    await f.save(again());
    await f.arrive([f.memberIds[1]!]);
    await f.submit();
    await f.decide();
    await f.save(again());
    await oneRoom(room2, { people: 5 });
    const r = await f.call('POST', '/staff/centre-readiness/' + f.id + '/submit', f.manager, await f.submitBody());
    assert.deepEqual([r.statusCode, r.json().error?.code], [409, 'READINESS_BASIS_CHANGED'], r.body);
  });

  it('staff without the private details read whether check-in goes on, and no numbers', async () => {
    const seen = async () => {
      await f.grant('viewer', ['View']);
      const v = await f.read();
      await f.grant('viewer');
      assert.deepEqual([v.in_force, v.newer_reasons, v.basis, v.counter], [null, null, null, null]);
      return v.applicability.reasons;
    };
    const open = ['READINESS_PRIVATE_REQUIRED'],
      ended = [...open, 'EXPLICIT_MDRRMO_APPROVAL_REQUIRED'];
    assert.deepEqual(await seen(), open);
    await send();
    assert.deepEqual(await seen(), open);
    await f.save(again({ ready: 'no' }));
    assert.deepEqual(await seen(), ended);
    await send();
    assert.deepEqual(await seen(), ended);
    await f.decide();
    assert.deepEqual(await seen(), open);
    // Approved, and the setup changed since: they read "open" here before 28 Dec 2026.
    await oneRoom(room2, { people: 5 });
    assert.deepEqual(await seen(), ended);
  });

  it('the approver reads what goes on until they decide, or that nobody is checked in', async () => {
    const approver = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'mswdo2' }))!.user_id;
    const waiting = async (words: string) =>
      (await app.deps.store.repo(C.staffNotices).find({ where: { user_id: approver } })).filter(
        (n) => n.title.startsWith('Waiting for your approval') && n.detail.includes(words),
      ).length;
    const goesOn = 'check-in goes on with what was approved last',
      opens = 'People can be checked in once you approve it.',
      before = await waiting(opens);
    await send();
    assert.deepEqual([await waiting(goesOn), await waiting(opens)], [1, before]);
    await f.save(again({ ready: 'no' }));
    await send();
    assert.deepEqual([await waiting(goesOn), await waiting(opens)], [1, before + 1]);
  });

  it('a room that is not accessible is refused as ready for people who need help, and nothing is saved', async () => {
    const body = await f.saveBody(again({ room: { accessible: 'no' } }));
    const r = await f.call('POST', '/staff/centre-readiness/' + f.id + '/material', f.manager, body);
    assert.deepEqual([r.statusCode, r.json().error?.code], [422, 'READINESS_ROOM_NOT_ACCESSIBLE'], r.body);
    assert.equal((await f.read()).declaration?.state, 'approved');
    await f.save(again({ room: { accessible: 'no', assisted: 'no' } }));
  });
});
