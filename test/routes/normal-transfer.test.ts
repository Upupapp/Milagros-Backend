import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp } from '../helpers.ts';
import { copyRegisteredFamilies } from '../evacuation-fixtures.ts';
import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';
import { readinessFixture } from '../readiness-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { Outcome, Options, OwnStay3, Context, Inbox } from '../../src/modules/normal-transfer/schemas.ts';
import { indexEvacuationCentres } from '../../src/modules/evacuees/centre-index.ts';
import { selectionHash } from '../../src/modules/normal-transfer/authority.ts';
import { AppError } from '../../src/lib/errors.ts';
describe('normal transfer bounded usable workflow', () => {
  let app: FastifyInstance,
    f: Awaited<ReturnType<typeof normalArrivalFixture>>,
    target: Awaited<ReturnType<typeof readinessFixture>>,
    clock: ManualClock;
  const root = '/staff/normal-transfer',
    key = () => ({ contract: 'S06-TRANSFER-1' as const, client_uuid: randomUUID(), attempt_id: randomUUID() });
  beforeEach(async (t) => {
    clock = new ManualClock('2026-10-18T00:00:00Z');
    app = await buildDemoApp({}, { clock });
    f = await normalArrivalFixture(app);
    await f.arrive(f.memberIds);
    target = await readinessFixture(app);
    if (t.name.startsWith('reserves subset')) {
      target.material.centre_limit = 1;
      target.material.rooms[0]!.limit = 1;
    }
    await target.save();
    await target.submit();
    await target.decide();
    await f.grantOps(['View', 'Register evacuees', 'Manage evacuation', 'Receive evacuation', 'View evacuee needs']);
    await assign([target.id]);
  });
  afterEach(() => app.close());
  async function assign(ids: string[]) {
    const profile = await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' });
    assert(profile);
    const acl = await app.deps.store.repo(C.evacuationAccess).findOne({ person_id: 'viewer' });
    const r = await f.call('PUT', '/staff/evacuation-office-access/' + profile.id, f.sa, {
      expected_version: acl?.version ?? 0,
      office_ids: [f.office.id],
      receiving_centre_ids: ids,
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  async function current() {
    const r = await f.call('GET', root + '/families/' + f.aggregateId + '?contract=S06-TRANSFER-1', f.operator);
    assert.equal(r.statusCode, 200, r.body);
    return Outcome.shape.current.parse(r.json());
  }
  async function options(phase: 'reserve' | 'depart' | 'receive' | 'cancel', transfer?: string, ids = [f.memberIds[0]!]) {
    const r = await f.call(
      'GET',
      root +
        '/families/' +
        f.aggregateId +
        '/options?contract=S06-TRANSFER-1&phase=' +
        phase +
        (phase === 'reserve' ? '&member_ids=' + ids.join(',') + '&limit=20' : '&transfer_id=' + transfer),
      f.operator,
    );
    assert.equal(r.statusCode, 200, r.body);
    const out = Options.parse(r.json()),
      s = phase === 'reserve' ? out.items.find((i) => i.centre_id === target.id)?.rooms[0]?.selection : out.selection;
    assert(s, JSON.stringify(out));
    return s;
  }
  async function reserve(ids = [f.memberIds[0]!]) {
    const s = await options('reserve', undefined, ids),
      body = {
        ...key(),
        aggregate_id: f.aggregateId,
        expected_version: s.aggregate_version,
        transfer_id: randomUUID(),
        selection: s,
        selection_hash: selectionHash(s),
      },
      r = await f.call('POST', root + '/reservations', f.operator, body);
    assert.equal(r.statusCode, 200, r.body);
    return { body, out: Outcome.parse(r.json()) };
  }
  async function ready(phase: 'depart' | 'receive', id: string) {
    const s = await options(phase, id),
      selection_hash = selectionHash(s),
      draftBody = {
        ...key(),
        aggregate_id: f.aggregateId,
        expected_version: s.aggregate_version,
        draft_id: null,
        expected_draft_version: 0,
        selection: s,
        selection_hash,
      };
    let r = await f.call('POST', root + '/drafts', f.operator, draftBody);
    assert.equal(r.statusCode, 200, r.body);
    const draft = Outcome.parse(r.json());
    r = await f.call('POST', root + '/confirmations', f.operator, {
      ...key(),
      aggregate_id: f.aggregateId,
      draft_id: draft.original.draft_id!,
      expected_draft_version: draft.original.draft_version,
      selection_hash,
      physical_confirmed: true,
      manual_source: 'PRIVATE synthetic physical transfer attestation',
    });
    assert.equal(r.statusCode, 200, r.body);
    const confirmed = Outcome.parse(r.json()),
      o = confirmed.original;
    return {
      draft,
      draftBody,
      confirmed,
      body: {
        ...key(),
        aggregate_id: f.aggregateId,
        expected_version: o.aggregate_version,
        transfer_id: id,
        draft_id: o.draft_id!,
        expected_draft_version: o.draft_version,
        confirmation_id: o.confirmation_id!,
        selection_hash,
      },
    };
  }
  async function physical(phase: 'depart' | 'receive', id: string) {
    const r = await ready(phase, id),
      out = await f.call('POST', root + (phase === 'depart' ? '/departures' : '/receipts'), f.operator, r.body);
    assert.equal(out.statusCode, 200, out.body);
    return { ...r, out: Outcome.parse(out.json()) };
  }
  async function own() {
    const r = await f.call('GET', '/citizen/own-evacuation/stay-status?contract=S06-OWN-STAY-3', f.citizen);
    assert.equal(r.statusCode, 200, r.body);
    assert(!r.body.includes('PRIVATE'));
    assert(!r.body.includes('room_id'));
    assert(!r.body.includes('actor_user_id'));
    return OwnStay3.parse(r.json());
  }
  it('reserves subset without arrival, departs to null placement and assigned receipt converts exact capacity; zero-delta hashes update', async () => {
    const counters = app.deps.store.repo(C.readinessCounters),
      initial = await counters.findOne({ centre_id: f.id });
    assert(initial);
    const reserved = await reserve(),
      id = reserved.body.transfer_id;
    assert(reserved.out.current.aggregate.state.stays.every((s) => s.state === 'present'));
    assert.equal(reserved.out.original.counter_results.length, 2);
    const src = await counters.require(initial.id);
    assert.equal(src.version, initial.version + 1);
    assert.deepEqual(src.counts, initial.counts);
    assert.notEqual(src.population_hash, initial.population_hash);
    assert.equal((await own()).transfers[0]!.state, 'reserved');
    const departed = await physical('depart', id);
    assert.equal(departed.out.original.draft_version, 3);
    assert.equal(departed.draft.original.aggregate_version, reserved.out.original.aggregate_version);
    assert.deepEqual(departed.draft.original.counter_results, []);
    const transit = await own();
    assert.equal(transit.members.find((m) => m.member_id === f.memberIds[0])!.recorded_state, 'in_transit');
    assert.equal(transit.members.find((m) => m.member_id === f.memberIds[0])!.centre, null);
    assert.equal(transit.members.filter((m) => m.recorded_state === 'present').length, 2);
    // Approved destination limit1 is fully reserved; receipt must not add the same person twice.
    const received = await physical('receive', id),
      dest = received.out.original.counter_results.find((c) => c.centre_id === target.id)!;
    assert.equal(dest.counts.present, 1);
    assert.equal(dest.counts.reserved, 0);
    assert.equal(dest.counts.present_families, 1);
    const final = await own();
    assert.equal(final.members.find((m) => m.member_id === f.memberIds[0])!.centre!.id, target.id);
    assert.equal(final.members.filter((m) => m.centre?.id === f.id).length, 2);
    assert.equal(final.history.filter((h) => h.kind.startsWith('transfer_')).length, 3);
    assert.equal(final.transfers[0]!.state, 'received');
    const lookup = await f.call('GET', root + '/commands/' + departed.body.client_uuid + '?contract=S06-TRANSFER-1', f.operator);
    assert.equal(lookup.statusCode, 200, lookup.body);
    assert.deepEqual(lookup.json().original, departed.out.original);
    assert.equal(lookup.json().current.aggregate.version, received.out.original.aggregate_version);
  });
  it('predeparture cancel releases reservation, preserves source people and distinct family counts and old views return426', async () => {
    const r = await reserve(),
      s = await options('cancel', r.body.transfer_id),
      hash = selectionHash(s),
      out = await f.call('POST', root + '/cancellations', f.operator, {
        ...key(),
        aggregate_id: f.aggregateId,
        expected_version: s.aggregate_version,
        transfer_id: r.body.transfer_id,
        selection: s,
        selection_hash: hash,
      });
    assert.equal(out.statusCode, 200, out.body);
    const o = Outcome.parse(out.json());
    assert(o.current.aggregate.state.stays.every((s) => s.state === 'present'));
    assert.equal(o.original.counter_results.find((c) => c.centre_id === target.id)!.counts.reserved, 0);
    const citizen = await own();
    assert.equal(citizen.transfers[0]!.state, 'cancelled');
    assert.equal(citizen.history[0]!.kind, 'transfer_cancelled');
    for (const path of [
      '/citizen/own-evacuation/stay-status?contract=S06-OWN-STAY-2',
      '/citizen/own-evacuation/arrival-status?contract=S06-OWN-ARRIVAL-1',
    ])
      assert.equal((await f.call('GET', path, f.citizen)).statusCode, 426);
  });
  it('a room added to the center they are in does not stop a move out of it', async () => {
    const counters = app.deps.store.repo(C.readinessCounters),
      before = (await counters.findOne({ centre_id: f.id }))!;
    await f.addRoom();
    const id = (await reserve()).body.transfer_id;
    await physical('depart', id);
    await physical('receive', id);
    const after = await counters.require(before.id);
    assert.equal(after.counts.present, before.counts.present - 1);
    assert.deepEqual(
      after.counts.rooms.map((r) => r.room_id),
      before.counts.rooms.map((r) => r.room_id),
    );
  });
  it('receiver assignment is mandatory including super admin; labels/inbox work empty and never reveal private staff fields', async () => {
    await assign([]);
    let r = await f.call('GET', root + '/receiving-inbox?contract=S06-TRANSFER-1&centre_id=' + target.id, f.operator);
    assert.equal(r.statusCode, 403);
    r = await f.call('GET', root + '/receiving-inbox?contract=S06-TRANSFER-1&centre_id=' + target.id, f.sa);
    assert.equal(r.statusCode, 403);
    await assign([target.id]);
    r = await f.call('GET', root + '/context?contract=S06-TRANSFER-1', f.operator);
    assert.equal(r.statusCode, 200, r.body);
    const c = Context.parse(r.json());
    assert.deepEqual(
      c.receiving_centres.map((c) => c.id),
      c.receiving_centre_ids,
    );
    r = await f.call('GET', root + '/receiving-inbox?contract=S06-TRANSFER-1&centre_id=' + target.id, f.operator);
    assert.deepEqual(Inbox.parse(r.json()).items, []);
    await reserve();
    r = await f.call('GET', root + '/receiving-inbox?contract=S06-TRANSFER-1&centre_id=' + target.id, f.operator);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(Inbox.parse(r.json()).items[0]!.display.family_name, (await current()).display.family_name);
    assert(!r.body.includes('private_needs'));
  });
  /** The receiving list of the target center: the moves it names, and the ones it only counts. */
  async function inbox() {
    const r = await f.call('GET', root + '/receiving-inbox?contract=S06-TRANSFER-1&centre_id=' + target.id, f.operator);
    assert.equal(r.statusCode, 200, r.body);
    const page = Inbox.parse(r.json());
    return { listed: page.items.map((i) => i.transfer.id), counted: page.restricted_incoming };
  }
  it('a finished move of someone since taken off the household names only who is left, and the receiving list opens', async () => {
    const [head, gone, other] = f.memberIds as [string, string, string],
      moved = (await reserve([gone, other])).body.transfer_id;
    await physical('depart', moved);
    await physical('receive', moved);
    await f.checkOut([gone]);
    await f.removeMember(gone);
    const c = await current();
    assert.deepEqual(
      c.transfers.map((t) => t.member_ids),
      [[other]],
    );
    assert.deepEqual(
      c.aggregate.state.transfers.map((t) => t.member_ids),
      [[other]],
    );
    assert.equal(JSON.stringify(c).includes(gone), false);
    const coming = (await reserve([head])).body.transfer_id;
    assert.deepEqual(await inbox(), { listed: [coming], counted: { families: 0, transfers: 0 } });
  });
  it('one household record that can not be read does not close the receiving list: a family staying there is passed over, one on its way is counted', async () => {
    const coming = (await reserve()).body.transfer_id,
      elsewhere = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!,
      breakRecord = (household: string) =>
        app.deps.store.repo(C.households).update(household, { barangay: elsewhere.name, barangay_id: elsewhere.id }),
      [staying] = await copyRegisteredFamilies(app, f.aggregateId, 1, {
        centre: { centre_id: target.id, room_id: target.inventory.rooms[0]!.id },
      });
    await app.deps.store.run((tx) => indexEvacuationCentres(tx, staying!));
    await breakRecord(staying!.household_id);
    assert.deepEqual(await inbox(), { listed: [coming], counted: { families: 0, transfers: 0 } });
    await breakRecord(f.registered.current.aggregate.household_id);
    assert.deepEqual(await inbox(), { listed: [], counted: { families: 1, transfers: 1 } });
  });
  it('stale version rejection has exact first-dispatch proof; ambiguous unknown GET and reused UUID never assert absence', async () => {
    const r = await reserve(),
      s = await options('reserve', undefined, [f.memberIds[1]!]),
      b = { ...r.body, ...key(), expected_version: 999, transfer_id: randomUUID(), selection: s, selection_hash: selectionHash(s) };
    let out = await f.call('POST', root + '/reservations', f.operator, b);
    assert.equal(out.statusCode, 409, out.body);
    assert.equal(out.json().error.details.rejection.namespace, 'S06-TRANSFER-1');
    assert.equal(out.json().error.details.rejection.attempt_id, b.attempt_id);
    out = await f.call('POST', root + '/reservations', f.operator, { ...r.body, attempt_id: randomUUID() });
    assert.equal(out.statusCode, 409);
    assert.equal(out.json().error.details?.rejection, undefined);
    assert.equal((await f.call('GET', root + '/commands/' + randomUUID() + '?contract=S06-TRANSFER-1', f.operator)).statusCode, 404);
  });
  it('expired attestation or changed counters leaves physical state and draft unconsumed; editing clears confirmation', async () => {
    const r = await reserve(),
      id = r.body.transfer_id,
      x = await ready('depart', id),
      before = await current();
    clock.advance(120001);
    let out = await f.call('POST', root + '/departures', f.operator, x.body);
    assert.equal(out.statusCode, 409);
    assert.equal((await current()).aggregate.version, before.aggregate.version);
    assert.equal((await app.deps.store.repo(C.evacuationDrafts).require(x.body.draft_id)).consumed_at, null);
    const edit = { ...x.draftBody, ...key(), draft_id: x.body.draft_id, expected_draft_version: x.confirmed.original.draft_version };
    out = await f.call('POST', root + '/drafts', f.operator, edit);
    assert.equal(out.statusCode, 200, out.body);
    assert.equal(out.json().current.drafts.find((d: { id: string }) => d.id === x.body.draft_id).confirmation, null);
    const y = await ready('depart', id),
      repo = app.deps.store.repo(C.readinessCounters),
      counter = await repo.findOne({ centre_id: target.id });
    assert(counter);
    await repo.update(counter.id, {}, counter.version);
    out = await f.call('POST', root + '/departures', f.operator, y.body);
    assert.equal(out.statusCode, 409);
    assert.equal((await app.deps.store.repo(C.evacuationDrafts).require(y.body.draft_id)).consumed_at, null);
  });
  it('all state/index/counter/draft/ledger effects roll back if final publication fails', async () => {
    const r = await reserve(),
      x = await ready('depart', r.body.transfer_id),
      before = await current(),
      store = app.deps.store,
      run = store.run.bind(store);
    store.run = (fn) =>
      run(async (tx) => {
        const repo = tx.repo.bind(tx);
        return fn({
          ...tx,
          repo: ((spec: Parameters<typeof repo>[0]) => {
            const r = repo(spec);
            return spec.name === C.readinessCounters.name
              ? new Proxy(r, {
                  get(target, key) {
                    if (key === 'update')
                      return () => {
                        throw new AppError(409, 'SYNTHETIC_PUBLICATION_FAILURE', 'Synthetic rollback');
                      };
                    return Reflect.get(target, key);
                  },
                })
              : r;
          }) as typeof tx.repo,
        });
      });
    const out = await f.call('POST', root + '/departures', f.operator, x.body);
    store.run = run;
    assert.equal(out.statusCode, 409);
    const after = await current();
    assert.deepEqual(after.aggregate, before.aggregate);
    assert.deepEqual(after.counters, before.counters);
    assert.equal(await store.repo(C.normalTransferCommands).count({ kind: 'depart' }), 0);
    assert.equal((await store.repo(C.evacuationDrafts).require(x.body.draft_id)).consumed_at, null);
  });
  it('source readiness loss does not block release/cancel; postdeparture cancellation and generic execution remain unavailable', async () => {
    const r = await reserve(),
      d = await app.deps.store.repo(C.readinessDeclarations).findOne({ centre_id: f.id });
    assert(d);
    await app.deps.store
      .repo(C.readinessDeclarations)
      .update(d.id, { state: 'draft', material: { ...d.material, ready: 'no', centre_limit: 0 } }, d.version);
    await physical('depart', r.body.transfer_id);
    const out = await f.call(
      'GET',
      root + '/families/' + f.aggregateId + '/options?contract=S06-TRANSFER-1&phase=cancel&transfer_id=' + r.body.transfer_id,
      f.operator,
    );
    assert.equal(out.statusCode, 200, out.body);
    assert.equal(out.json().selection, null);
    assert.equal(app.deps.evacuationAuthority.kind, 'unavailable');
  });
  it('lost destination suitability still permits reconciled predeparture reservation release', async () => {
    const r = await reserve(),
      repo = app.deps.store.repo(C.readinessDeclarations),
      d = await repo.findOne({ centre_id: target.id });
    assert(d);
    await repo.update(d.id, { state: 'draft' }, d.version);
    const s = await options('cancel', r.body.transfer_id),
      out = await f.call('POST', root + '/cancellations', f.operator, {
        ...key(),
        aggregate_id: f.aggregateId,
        expected_version: s.aggregate_version,
        transfer_id: r.body.transfer_id,
        selection: s,
        selection_hash: selectionHash(s),
      });
    assert.equal(out.statusCode, 200, out.body);
    assert.equal(out.json().original.transfer_state, 'cancelled');
  });
  it('a destination whose readiness was sent again goes on taking families, with the numbers approved last (28 Dec 2026)', async () => {
    const material = target.material;
    await target.save({ ...material, centre_limit: 50, opening: { ...material.opening, intent: 'preserve' } });
    await target.submit();
    const r = await f.call(
      'GET',
      root + '/families/' + f.aggregateId + '/options?contract=S06-TRANSFER-1&phase=reserve&member_ids=' + f.memberIds[0],
      f.operator,
    );
    assert.equal(r.statusCode, 200, r.body);
    const there = Options.parse(r.json()).items.find((c) => c.centre_id === target.id)!;
    assert.deepEqual([there.available, there.person_limit], [true, material.centre_limit]);
    const id = (await reserve()).body.transfer_id;
    await physical('depart', id);
    await physical('receive', id);
    assert.equal((await target.read()).counter?.counts.present, 1);
  });
  it('destination approval loss returns typed unavailable options and cannot publish a reservation', async () => {
    const s = await options('reserve'),
      repo = app.deps.store.repo(C.readinessDeclarations),
      d = await repo.findOne({ centre_id: target.id });
    assert(d);
    // A draft alone leaves the last approval in force (28 Dec 2026); one that says the center isn't ready doesn't.
    await repo.update(d.id, { state: 'draft', material: { ...d.material, ready: 'no' } }, d.version);
    let r = await f.call(
      'GET',
      root + '/families/' + f.aggregateId + '/options?contract=S06-TRANSFER-1&phase=reserve&member_ids=' + f.memberIds[0],
      f.operator,
    );
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(Options.parse(r.json()).items.find((c) => c.centre_id === target.id)!.available, false);
    r = await f.call('POST', root + '/reservations', f.operator, {
      ...key(),
      aggregate_id: f.aggregateId,
      expected_version: s.aggregate_version,
      transfer_id: randomUUID(),
      selection: s,
      selection_hash: selectionHash(s),
    });
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(await app.deps.store.repo(C.normalTransferCommands).count({ kind: 'reserve' }), 0);
  });
  it('two concurrent reservation UUIDs yield one complete commit and one definite rejection without overbooking', async () => {
    const s = await options('reserve'),
      b = { aggregate_id: f.aggregateId, expected_version: s.aggregate_version, selection: s, selection_hash: selectionHash(s) },
      results = await Promise.all(
        [1, 2].map(() => f.call('POST', root + '/reservations', f.operator, { ...key(), ...b, transfer_id: randomUUID() })),
      );
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
    assert.equal(await app.deps.store.repo(C.normalTransferCommands).count({ kind: 'reserve' }), 1);
    assert.equal((await current()).aggregate.state.transfers.length, 1);
  });
  it('durable completed aid and two citizen requests remain independent throughout transfer', async () => {
    let r = await f.call('POST', '/staff/evacuation-families/' + f.aggregateId + '/assistance', f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await current()).aggregate.version,
      fields: {
        kind: 'SYNTHETIC support',
        provider: 'SYNTHETIC staff',
        occurred_at: clock.now().toISOString(),
        follow_up: 'PRIVATE follow-up',
        citizen_summary: 'SYNTHETIC performed assistance',
        private_note: 'PRIVATE medical note',
      },
    });
    assert.equal(r.statusCode, 200, r.body);
    const aid = r.json();
    r = await f.call('POST', '/staff/evacuation-assistance/' + aid.id + '/complete', f.sa, {
      client_uuid: randomUUID(),
      expected_version: aid.version,
      source: 'SYNTHETIC durable completion',
    });
    assert.equal(r.statusCode, 200, r.body);
    const completed = r.json();
    for (const text of ['SYNTHETIC request one', 'SYNTHETIC request two'])
      assert.equal(
        (await f.call('POST', '/citizen/own-evacuation/assistance-requests', f.citizen, { client_uuid: randomUUID(), request: text }))
          .statusCode,
        200,
      );
    const requests = await app.deps.store.repo(C.evacuationRequests).find({ where: { aggregate_id: f.aggregateId } }),
      transfer = await reserve();
    await physical('depart', transfer.body.transfer_id);
    await physical('receive', transfer.body.transfer_id);
    assert.deepEqual(await app.deps.store.repo(C.evacuationAssistance).require(aid.id), completed);
    assert.deepEqual(await app.deps.store.repo(C.evacuationRequests).find({ where: { aggregate_id: f.aggregateId } }), requests);
    r = await f.call('GET', '/citizen/own-evacuation/assistance', f.citizen);
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().assistance[0].state, 'completed');
    assert(!r.body.includes('PRIVATE'));
    await own();
  });
  it('missing history cannot masquerade as complete Stay3 and current receiving revocation blocks receipt recovery', async () => {
    const r = await reserve();
    await physical('depart', r.body.transfer_id);
    const received = await physical('receive', r.body.transfer_id);
    await assign([]);
    const denied = await f.call('GET', root + '/commands/' + received.body.client_uuid + '?contract=S06-TRANSFER-1', f.operator);
    assert.equal(denied.statusCode, 403);
    const repo = app.deps.store.repo(C.evacuationHistory),
      event = await repo.findOne({ aggregate_id: f.aggregateId, action: 'transfer_reserve' });
    assert(event);
    await repo.delete(event.id);
    const out = await f.call('GET', '/citizen/own-evacuation/stay-status?contract=S06-OWN-STAY-3', f.citizen);
    assert.equal(out.statusCode, 409, out.body);
  });
  it('normal transfer needs evacuation actions and current scope, without unrelated readiness-manager permissions', async () => {
    const r = await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: 'lgu',
      tabs: {
        sakuna: {
          subs: ['evacuee-monitoring'],
          items: { 'Evacuee monitoring': ['View', 'Manage evacuation', 'Receive evacuation', 'View evacuee needs'] },
        },
      },
    });
    assert.equal(r.statusCode, 200, r.body);
    const transfer = await reserve();
    await physical('depart', transfer.body.transfer_id);
    await physical('receive', transfer.body.transfer_id);
  });
  it('generic physical endpoint cannot consume a normal transfer confirmation or enable unavailable authority', async () => {
    const r = await reserve(),
      x = await ready('depart', r.body.transfer_id),
      before = await current(),
      out = await f.call('POST', '/staff/evacuation-families/' + f.aggregateId + '/depart', f.operator, {
        client_uuid: randomUUID(),
        expected_version: before.aggregate.version,
        draft_id: x.body.draft_id,
        centre_versions: {},
      });
    assert.equal(out.statusCode, 503, out.body);
    assert.deepEqual((await current()).aggregate, before.aggregate);
    assert.equal((await app.deps.store.repo(C.evacuationDrafts).require(x.body.draft_id)).consumed_at, null);
  });
  it('fresh ordinary HTTP reserve, dropped response body recovery, depart, receive and Stay3 use only normal routes', async () => {
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const http = (method: string, path: string, headers: Record<string, string>, body?: object) =>
      fetch(origin + '/api/v1' + path, {
        method,
        headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    const selected = async (phase: 'reserve' | 'depart' | 'receive', id?: string) => {
      const r = await http(
        'GET',
        root +
          '/families/' +
          f.aggregateId +
          '/options?contract=S06-TRANSFER-1&phase=' +
          phase +
          (phase === 'reserve' ? '&member_ids=' + f.memberIds[0] + '&limit=20' : '&transfer_id=' + id),
        f.operator,
      );
      assert.equal(r.status, 200);
      const o = Options.parse(await r.json()),
        s = phase === 'reserve' ? o.items.find((c) => c.centre_id === target.id)?.rooms[0]?.selection : o.selection;
      assert(s);
      return s;
    };
    const s = await selected('reserve'),
      body = {
        ...key(),
        aggregate_id: f.aggregateId,
        expected_version: s.aggregate_version,
        transfer_id: randomUUID(),
        selection: s,
        selection_hash: selectionHash(s),
      };
    let r = await http('POST', root + '/reservations', f.operator, body);
    assert.equal(r.status, 200);
    await r.body?.cancel(); // Controlled discarded body, not uncontrolled network reliability.
    r = await http('GET', root + '/commands/' + body.client_uuid + '?contract=S06-TRANSFER-1', f.operator);
    assert.equal(r.status, 200);
    assert.equal(Outcome.parse(await r.json()).original.transfer_id, body.transfer_id);
    for (const phase of ['depart', 'receive'] as const) {
      const s = await selected(phase, body.transfer_id);
      r = await http('POST', root + '/drafts', f.operator, {
        ...key(),
        aggregate_id: f.aggregateId,
        expected_version: s.aggregate_version,
        draft_id: null,
        expected_draft_version: 0,
        selection: s,
        selection_hash: selectionHash(s),
      });
      assert.equal(r.status, 200);
      let o = Outcome.parse(await r.json()).original;
      r = await http('POST', root + '/confirmations', f.operator, {
        ...key(),
        aggregate_id: f.aggregateId,
        draft_id: o.draft_id!,
        expected_draft_version: o.draft_version,
        selection_hash: o.selection_hash,
        physical_confirmed: true,
        manual_source: 'SYNTHETIC ordinary HTTP physical stage',
      });
      assert.equal(r.status, 200);
      o = Outcome.parse(await r.json()).original;
      r = await http('POST', root + (phase === 'depart' ? '/departures' : '/receipts'), f.operator, {
        ...key(),
        aggregate_id: f.aggregateId,
        expected_version: o.aggregate_version,
        transfer_id: body.transfer_id,
        draft_id: o.draft_id!,
        expected_draft_version: o.draft_version,
        confirmation_id: o.confirmation_id!,
        selection_hash: o.selection_hash,
      });
      assert.equal(r.status, 200);
      assert.equal(Outcome.parse(await r.json()).original.transfer_state, phase === 'depart' ? 'in_transit' : 'received');
    }
    r = await http('GET', '/citizen/own-evacuation/stay-status?contract=S06-OWN-STAY-3', f.citizen);
    assert.equal(r.status, 200);
    assert.equal(OwnStay3.parse(await r.json()).transfers[0]!.state, 'received');
    assert.equal(app.deps.evacuationAuthority.kind, 'unavailable');
  });
});
