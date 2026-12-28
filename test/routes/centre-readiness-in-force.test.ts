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
 * another person approved it. The last approval now counts until the next one, and what changed since only makes it stricter.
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

  type Change = Omit<Partial<MaterialType>, 'rooms'> & { room?: Partial<MaterialType['rooms'][number]> };
  const again = ({ room, ...change }: Change = {}, intent: 'preserve' | 'reconcile' = 'preserve'): MaterialType => ({
    ...f.material,
    ...change,
    rooms: f.material.rooms.map((r) => ({ ...r, ...room })),
    opening: { ...f.material.opening, intent },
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
    assert.deepEqual([v.in_force?.centre_limit, v.in_force?.setup_changed, v.newer_reasons], [10, false, []]);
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

  it('lower limits that wait count at once; returned, the approved ones count again', async () => {
    await send({ centre_limit: 2, room: { limit: 1, medical: 'no' } });
    let v = await f.read();
    assert.equal(v.applicability.available, true);
    assert.equal(v.in_force?.centre_limit, 2);
    assert.deepEqual(
      v.in_force?.rooms.map((r) => [r.limit, r.medical, r.accessible]),
      [
        [1, 'no', 'yes'],
        [1, 'no', 'yes'],
      ],
    );
    const door = await atTheDoor();
    assert.deepEqual([door.rooms[room1]!.available, door.rooms[room2]!.available], [false, true]);
    assert.deepEqual(door.rooms[room1]!.reasons, ['ARRIVAL_CAPACITY']);

    await f.decide('changes_requested');
    v = await f.read();
    assert.equal(v.declaration?.state, 'changes_requested');
    assert.deepEqual([v.applicability.available, v.in_force?.centre_limit], [true, 10]);
    assert.equal((await atTheDoor()).rooms[room1]!.available, true);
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

  it('a draft that says the center or a room is not ready counts at once', async () => {
    await f.save(again({ ready: 'no' }));
    const v = await f.read();
    assert.equal(v.applicability.available, false);
    assert.ok(v.applicability.reasons.includes('CENTRE_FACTS_UNKNOWN_OR_NOT_READY'));
    assert.deepEqual((await atTheDoor()).reasons, ['ARRIVAL_APPROVAL_REQUIRED']);
    const one = again();
    await f.save({ ...one, rooms: one.rooms.map((r) => (r.room_id === room1 ? { ...r, ready: 'no' as const } : r)) });
    const door = await atTheDoor();
    assert.deepEqual([door.rooms[room1]!.available, door.rooms[room2]!.available], [false, true]);
    // Blank facts of a draft that isn't finished say nothing about the center.
    await f.save(again({ centre_limit: null, ready: 'unknown', room: { limit: null, ready: 'unknown', medical: 'unknown' } }));
    assert.deepEqual([(await atTheDoor()).available, (await f.read()).in_force?.centre_limit], [true, 10]);
    assert.ok((await f.read()).newer_reasons?.includes('CENTRE_FACTS_UNKNOWN_OR_NOT_READY'));
  });

  it('withdrawn evidence, a worse assessment and another profile end the approval', async () => {
    await evidence({ limit: 10 });
    assert.equal((await atTheDoor()).available, true, 'evidence saved again leaves it standing');
    await evidence({ limit: 10, status: 'Unavailable' });
    assert.ok((await f.read()).applicability.reasons.includes('ASSESSMENT_GOT_WORSE'));
    assert.deepEqual((await atTheDoor()).reasons, ['ARRIVAL_UNAVAILABLE']);
    await evidence({ limit: 10 });
    assert.equal((await atTheDoor()).available, true);
    await evidence({ limit: 10, withdrawn: true });
    assert.ok((await f.read()).applicability.reasons.includes('EVIDENCE_NOT_CURRENT'));
    assert.deepEqual((await atTheDoor()).reasons, ['ARRIVAL_UNAVAILABLE']);
    await evidence({ limit: 10 });
    assert.equal((await atTheDoor()).available, true);

    const centre = await app.deps.store.repo(C.evacuationCentres).require(f.id);
    const moved = await f.call('PATCH', f.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: centre.version,
      profile: { ...centre.profile_state!.profile, address: 'SYNTHETIC another building' },
    });
    assert.equal(moved.statusCode, 200, moved.body);
    assert.equal((await atTheDoor()).available, false);
    const cfg = (await app.deps.store.repo(C.centreConfigurations).findOne({ centre_id: f.id }))!;
    const linked = await f.call('POST', f.configPath + '/rebind', f.sa, {
      client_uuid: randomUUID(),
      expected_version: cfg.version,
      profile_revision: (await f.raw()).profile_state!.content_revision,
    });
    assert.equal(linked.statusCode, 200, linked.body);
    assert.ok((await f.read()).applicability.reasons.includes('APPROVED_MATERIAL_CHANGED'));
    assert.deepEqual((await atTheDoor()).reasons, ['ARRIVAL_SOURCE_CHANGED']);
  });

  it('changed rooms: the stricter of the approved and the present setup counts, and a new room waits', async () => {
    await oneRoom(room1, { people: 1, accessible: 'No' });
    let v = await f.read(),
      door = await atTheDoor();
    assert.deepEqual([v.applicability.available, v.in_force?.setup_changed, v.in_force?.centre_limit], [true, true, 10]);
    assert.deepEqual([door.rooms[room1]!.person_limit, door.rooms[room1]!.accessible, door.rooms[room1]!.available], [1, 'no', false]);
    assert.equal(door.rooms[room2]!.available, true);

    // More places than were approved wait for the approval.
    await oneRoom(room1, { people: 50, accessible: 'Yes' });
    assert.equal((await atTheDoor()).rooms[room1]!.person_limit, 10);

    const added = randomUUID();
    await setup((i) => ({ ...i, rooms: [...i.rooms, { ...i.rooms[0]!, id: added, name: 'SYNTHETIC new room' }] }));
    door = await atTheDoor();
    assert.deepEqual(
      [door.available, door.rooms[added]!.available, door.rooms[added]!.reasons],
      [true, false, ['ARRIVAL_ROOM_UNAVAILABLE']],
    );
    await f.arrive([f.memberIds[1]!]);
    v = await f.read();
    assert.equal(v.counter?.counts.present, 2);
    assert.deepEqual(v.counter?.counts.rooms.map((r) => r.room_id).sort(), [room1, room2].sort(), 'it joins with the approval');

    // A room out of use is not offered, and its places are not counted.
    await oneRoom(room1, { people: 4, accessible: 'Yes' });
    await oneRoom(room2, { archived: true });
    v = await f.read();
    assert.deepEqual([v.applicability.available, v.in_force?.centre_limit], [true, 4]);
    assert.deepEqual(
      v.in_force?.rooms.map((r) => [r.room_id === room2, r.usable]).sort(),
      [
        [false, true],
        [true, false],
      ].sort(),
    );
    assert.equal((await atTheDoor(f.memberIds[2]!)).rooms[room2], undefined);
    assert.equal((await reported()).in?.capacity, 4);
  });

  it('a room with a new restriction takes nobody new, and whoever is in it stays counted', async () => {
    await oneRoom(room1, { restrictions: 'SYNTHETIC roof leaks' });
    const v = await f.read(),
      door = await atTheDoor();
    assert.deepEqual([v.applicability.available, v.counter?.counts.present], [true, 1]);
    assert.deepEqual([door.rooms[room1]!.available, door.rooms[room2]!.available], [false, true]);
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

  it('staff without the private details still read that check-in goes on, and no numbers', async () => {
    await send();
    await f.grant('viewer', ['View']);
    const v = await f.read();
    assert.deepEqual([v.in_force, v.newer_reasons, v.basis], [null, null, null]);
    assert.deepEqual(v.applicability.reasons, ['READINESS_PRIVATE_REQUIRED']);
  });

  it('the approver reads what goes on until they decide', async () => {
    const waiting = async () =>
      (await app.deps.store.repo(C.staffNotices).find({})).filter((n) => n.title.startsWith('Waiting for your approval'));
    const before = (await waiting()).length;
    await send();
    const now = await waiting();
    assert.equal(now.length, before + 1);
    assert.ok(now.some((n) => n.detail.includes('check-in goes on with what was approved last')));
  });

  it('a room that is not accessible is refused as ready for people who need help, and nothing is saved', async () => {
    const body = await f.saveBody(again({ room: { accessible: 'no' } }));
    const r = await f.call('POST', '/staff/centre-readiness/' + f.id + '/material', f.manager, body);
    assert.deepEqual([r.statusCode, r.json().error?.code], [422, 'READINESS_ROOM_NOT_ACCESSIBLE'], r.body);
    assert.equal((await f.read()).declaration?.state, 'approved');
    await f.save(again({ room: { accessible: 'no', assisted: 'no' } }));
  });
});
