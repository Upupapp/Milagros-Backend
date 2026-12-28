import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp } from '../helpers.ts';
import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { Outcome, Options, OwnStay } from '../../src/modules/normal-checkout/schemas.ts';
import { AppError } from '../../src/lib/errors.ts';
import { readinessFixture } from '../readiness-fixtures.ts';
import { verifiedCitizen } from '../request-helpers.ts';
describe('normal checkout exact scoped exit', () => {
  let app: FastifyInstance, f: Awaited<ReturnType<typeof normalArrivalFixture>>, clock: ManualClock;
  const root = '/staff/normal-checkout',
    key = () => ({ contract: 'S06-CHECKOUT-1' as const, client_uuid: randomUUID(), attempt_id: randomUUID() }),
    departure = {
      reported_destination: { status: 'not_known_or_not_provided' as const, detail: null },
      follow_up_note: { status: 'recorded' as const, detail: 'PRIVATE synthetic follow-up' },
    };
  beforeEach(async () => {
    clock = new ManualClock('2026-10-18T00:00:00Z');
    app = await buildDemoApp({}, { clock });
    f = await normalArrivalFixture(app, true);
    await f.arrive(f.memberIds.slice(0, 2));
    await f.arrive([f.memberIds[2]!], f.id, f.room2!);
  });
  afterEach(() => app.close());
  async function current() {
    const r = await f.call('GET', root + '/families/' + f.aggregateId + '?contract=S06-CHECKOUT-1', f.operator);
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  }
  async function select(ids = [f.memberIds[0]!]) {
    const r = await f.call(
      'GET',
      root + '/families/' + f.aggregateId + '/source-options?contract=S06-CHECKOUT-1&member_ids=' + ids.join(','),
      f.operator,
    );
    assert.equal(r.statusCode, 200, r.body);
    return Options.parse(r.json());
  }
  async function draft(ids = [f.memberIds[0]!]) {
    const s = await select(ids);
    assert.ok(s.selection, JSON.stringify(s));
    const body = {
      ...key(),
      aggregate_id: f.aggregateId,
      expected_version: s.aggregate_version,
      draft_id: null,
      expected_draft_version: 0,
      selection: s.selection,
      departure,
    };
    const r = await f.call('POST', root + '/drafts', f.operator, body);
    assert.equal(r.statusCode, 200, r.body);
    return { body, out: Outcome.parse(r.json()) };
  }
  async function confirmed(ids = [f.memberIds[0]!]) {
    const d = await draft(ids),
      o = d.out.original,
      body = {
        ...key(),
        aggregate_id: f.aggregateId,
        draft_id: o.draft_id,
        expected_draft_version: o.draft_version,
        selection_hash: o.selection_hash,
        physical_confirmed: true as const,
        manual_source: 'PRIVATE synthetic physical departure attestation',
      },
      r = await f.call('POST', root + '/confirmations', f.operator, body);
    assert.equal(r.statusCode, 200, r.body);
    const out = Outcome.parse(r.json()),
      c = out.original;
    return {
      draft: d,
      out,
      body: {
        ...key(),
        aggregate_id: f.aggregateId,
        expected_version: c.aggregate_version,
        draft_id: c.draft_id,
        expected_draft_version: c.draft_version,
        confirmation_id: c.confirmation_id!,
        selection_hash: c.selection_hash,
      },
    };
  }
  async function exit(ids = [f.memberIds[0]!]) {
    const c = await confirmed(ids),
      r = await f.call('POST', root + '/checkouts', f.operator, c.body);
    assert.equal(r.statusCode, 200, r.body);
    return { ...c, result: Outcome.parse(r.json()) };
  }
  it('partial, last room and last family atomically decrement persons/distinct families with immutable originals and empty current', async () => {
    const before = await current(),
      a = await exit();
    assert.equal(a.result.original.selection.aggregate_version, before.aggregate.version);
    assert.equal(a.result.original.aggregate_version, before.aggregate.version + 1);
    assert.equal(a.result.original.draft_version, 3);
    assert.equal(a.out.original.counter_results.length, 0);
    assert.equal(a.draft.out.original.counter_results.length, 0);
    const c = a.result.original.counter_results[0]!;
    assert.equal(c.counts.present, 2);
    assert.equal(c.counts.present_families, 1);
    assert.equal(c.counts.rooms.find((r) => r.room_id === f.inventory.rooms[0]!.id)!.present_families, 1);
    assert.equal(c.opening_generation, 1);
    const b = await exit([f.memberIds[1]!]);
    assert.equal(
      b.result.original.counter_results[0]!.counts.rooms.find((r) => r.room_id === f.inventory.rooms[0]!.id)!.present_families,
      0,
    );
    assert.equal(b.result.original.counter_results[0]!.counts.present_families, 1);
    const last = await exit([f.memberIds[2]!]);
    assert.equal(last.result.original.counter_results[0]!.counts.present, 0);
    assert.equal(last.result.original.counter_results[0]!.counts.present_families, 0);
    assert.deepEqual(last.result.current.counters, []);
    assert.equal(last.result.current.counters_complete, true);
    assert.equal(last.result.current.authority.status, 'unavailable');
    assert.equal(last.result.current.capabilities.checkout, false);
    const recovery = await f.call('GET', root + '/commands/' + a.body.client_uuid + '?contract=S06-CHECKOUT-1', f.operator);
    assert.equal(recovery.statusCode, 200, recovery.body);
    assert.deepEqual(recovery.json().original, a.result.original);
    assert.equal(recovery.json().current.aggregate.version, last.result.current.aggregate.version);
    const replay = await f.call('POST', root + '/checkouts', f.operator, a.body);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json().original, a.result.original);
    assert.equal(await app.deps.store.repo(C.normalCheckoutCommands).count({ kind: 'checkout' }), 3);
  });
  it('someone who left and was taken off the household stops nobody: the same staff member, with others inside and after everyone left', async () => {
    const [head, gone, other] = f.memberIds as [string, string, string],
      opens = async () => {
        for (const path of [
          f.root + '/aggregates/' + f.aggregateId,
          root + '/families/' + f.aggregateId + '?contract=S06-CHECKOUT-1',
          '/staff/normal-transfer/families/' + f.aggregateId + '?contract=S06-TRANSFER-1',
        ]) {
          const r = await f.call('GET', path, f.operator);
          assert.equal(r.statusCode, 200, path + ' ' + r.body);
          assert.deepEqual(
            r.json().display.members.map((m: { member_id: string }) => m.member_id),
            [head, other],
          );
          // The portal refuses an answer that names anyone who is not in the family beside it.
          assert.equal(r.body.includes(gone), false, path);
        }
      };
    // Their own saves name her too: the used ones that checked her in and out, and one for her check-out never used.
    const unused = (await draft([gone])).out.original.draft_id;
    await exit([gone]);
    await f.removeMember(gone);
    await opens();
    assert.deepEqual(
      (await current()).draft_conflicts.map((d: { draft_id: string }) => d.draft_id),
      [unused],
    );
    const page = await f.call('GET', '/staff/evacuation-families/' + f.aggregateId, f.operator);
    assert.equal(page.json().identity_current, true, page.body);
    await exit([head]);
    await exit([other]);
    await opens();
    const back = await f.arrive([head]);
    assert.equal(back.outcome.current.aggregate.state.stays.find((s) => s.member_id === head)?.state, 'present');
    const record = await app.deps.store.repo(C.evacuationFamilies).require(f.aggregateId),
      { placement } = record.state.stays.find((s) => s.member_id === head)!;
    assert.equal(record.state.stays.find((s) => s.member_id === gone)?.state, 'departed', 'her own stay is kept');
    // Someone still inside who isn't in the family is a mismatch: nothing more may be recorded, as before.
    const stays = record.state.stays.map((s) => (s.member_id === gone ? { ...s, state: 'present' as const, placement } : s));
    await app.deps.store.repo(C.evacuationFamilies).update(record.id, { state: { ...record.state, stays } }, record.version);
    let refused = await f.call('GET', f.root + '/aggregates/' + f.aggregateId, f.operator);
    assert.deepEqual([refused.statusCode, refused.json().error.code], [409, 'ARRIVAL_IDENTITY_CHANGED']);
    refused = await f.call('GET', root + '/families/' + f.aggregateId + '?contract=S06-CHECKOUT-1', f.operator);
    assert.deepEqual([refused.statusCode, refused.json().error.code], [409, 'CHECKOUT_RECONCILIATION_REQUIRED']);
  });
  it('live test D6.8 (25 Dec 2026): the counts name every room, not only the ones this family is in', async () => {
    const cfg = (await app.deps.store.repo(C.centreConfigurations).findOne({ centre_id: f.id }))!;
    const path = root + '/families/' + f.aggregateId + '?contract=S06-CHECKOUT-1';
    const named = async () => {
      const r = await f.call('GET', path + '&room_names=true', f.operator);
      assert.equal(r.statusCode, 200, r.body);
      const read = r.json().counter_reads[0];
      assert.deepEqual(
        read.room_names,
        read.result.counts.rooms.map((r: { room_id: string }) => ({
          room_id: r.room_id,
          name: cfg.inventory.rooms.find((v) => v.id === r.room_id)!.name,
        })),
      );
      return read;
    };
    assert.ok((await named()).room_names.length >= 2);
    // The only member in the second room leaves it: the room stays named.
    await exit([f.memberIds[2]!]);
    const after = await named();
    assert.ok(after.room_names.some((r: { room_id: string }) => r.room_id === f.room2));
    // Not asked for: the read keeps the exact keys the deployed portal checks.
    assert.equal('room_names' in (await current()).counter_reads[0], false);
    assert.equal((await f.call('GET', path + '&room_names=yes', f.operator)).statusCode, 400);
  });
  it('own stay2 has complete privacy-safe arrival/checkout history and persistent V1 update boundary; assistance/requests remain independent', async () => {
    await exit();
    let r = await f.call('GET', '/citizen/own-evacuation/stay-status?contract=S06-OWN-STAY-2', f.citizen);
    assert.equal(r.statusCode, 200, r.body);
    const own = OwnStay.parse(r.json());
    assert.equal(own.canonical_member_count, f.memberIds.length);
    assert.equal(own.members.find((m) => m.member_id === f.memberIds[0])!.recorded_state, 'departed');
    assert.equal(own.members.find((m) => m.member_id === f.memberIds[0])!.centre, null);
    assert.equal(own.history[0]!.centre_role, 'checked_out_from');
    assert.equal(own.history.length, 3);
    assert(!r.body.includes('PRIVATE'));
    assert(!r.body.includes('room_id'));
    r = await f.call('GET', '/citizen/own-evacuation/arrival-status?contract=S06-OWN-ARRIVAL-1', f.citizen);
    assert.equal(r.statusCode, 426, r.body);
    await f.arrive([f.memberIds[0]!]);
    assert.equal((await f.call('GET', '/citizen/own-evacuation/arrival-status?contract=S06-OWN-ARRIVAL-1', f.citizen)).statusCode, 426);
    for (const path of ['/citizen/own-evacuation/assistance', '/citizen/own-evacuation/assistance-requests'])
      assert.equal((await f.call('GET', path, f.citizen)).statusCode, 200);
  });
  it('expired and closed admission, reduced limits and archived recorded room do not prevent independently reconciled exit', async () => {
    const repo = app.deps.store.repo(C.readinessDeclarations),
      d = await repo.findOne({ centre_id: f.id });
    assert(d);
    await repo.update(
      d.id,
      { state: 'draft', material: { ...d.material, expires: '2026-10-17T00:00:00Z', centre_limit: 0, ready: 'no' } },
      d.version,
    );
    const cfg = await app.deps.store.repo(C.centreConfigurations).findOne({ centre_id: f.id });
    assert(cfg);
    await app.deps.store
      .repo(C.centreConfigurations)
      .update(cfg.id, { inventory: { ...cfg.inventory, rooms: cfg.inventory.rooms.map((r) => ({ ...r, archived: true })) } }, cfg.version);
    const s = await select();
    assert.equal(s.selection!.source.inventory_status, 'archived');
    await exit();
  });
  it('a room added while people are inside holds nobody there or at the door: only the new room waits for the approval', async () => {
    const rooms = async () => (await f.read()).counter!.counts.rooms.map((r) => r.room_id),
      counted = await rooms();
    await f.addRoom();
    assert.ok((await select()).selection);
    const e = await exit();
    assert.equal(e.result.original.counter_results[0]!.counts.present, 2);
    assert.equal((await current()).counters_complete, true);
    // The room joins the count with the next approval, not by itself.
    assert.deepEqual(await rooms(), counted);
    const r = await f.call('GET', f.root + '/aggregates/' + f.aggregateId + '/options?member_ids=' + f.memberIds[0], f.operator);
    assert.equal(r.statusCode, 200, r.body);
    const here = r.json().items.find((c: { centre_id: string }) => c.centre_id === f.id);
    // 28 Dec 2026: the approved rooms go on taking families; until then the whole center closed its door.
    assert.deepEqual([here.available, here.reasons], [true, []]);
    const open = here.rooms.filter((room: { available: boolean }) => room.available).map((room: { room_id: string }) => room.room_id);
    assert.equal(here.rooms.length, counted.length + 1);
    assert.ok(open.length && open.every((id: string) => counted.includes(id)));
    await f.arrive([f.memberIds[0]!]);
    assert.deepEqual(await rooms(), counted);
    assert.equal((await f.read()).applicability.available, true);
  });
  it('an approval can be finished while people keep leaving; one whose setup changed has to be sent again', async () => {
    // The approver reads who is inside, so they hold the office the families are registered with.
    await app.deps.store.repo(C.evacuationAccess).insert({ person_id: 'mswdo2', office_ids: [f.office.id], receiving_centre_ids: [] });
    const send = async () => {
      await f.save({ ...f.material, opening: { ...f.material.opening, intent: 'preserve' } });
      await f.submit();
      assert.equal((await f.read()).submission_current, true);
    };
    await send();
    await exit();
    assert.equal((await f.read()).submission_current, true);
    await f.decide();
    const approved = await f.read();
    assert.deepEqual(approved.applicability.reasons, []);
    assert.equal(approved.counter!.counts.present, 2);
    assert.equal(approved.submission_current, null);
    await f.arrive([f.memberIds[0]!]);
    await send();
    await f.addRoom();
    assert.equal((await f.read()).submission_current, false);
    const refused = await f.call('POST', '/staff/centre-readiness/' + f.id + '/decisions', f.mdrrmo, await f.decideBody());
    assert.deepEqual([refused.statusCode, refused.json().error?.code], [409, 'READINESS_BASIS_CHANGED'], refused.body);
  });
  it('mixed room, missing population counter and corrupted index cannot invent a writable selection or zero count', async () => {
    const mixed = await select([f.memberIds[0]!, f.memberIds[2]!]);
    assert.equal(mixed.selection, null);
    assert.equal(mixed.authority.reasons[0]!.code, 'ONE_SOURCE_ROOM_REQUIRED');
    const repo = app.deps.store.repo(C.readinessCounters),
      c = await repo.findOne({ centre_id: f.id });
    assert(c);
    await repo.delete(c.id);
    const s = await select();
    assert.equal(s.selection, null);
    assert.equal(s.counter_reads[0]!.status, 'unavailable');
    assert.deepEqual(s.counters, []);
    assert.equal(s.counters_complete, false);
    const index = await app.deps.store.repo(C.evacuationStateIndex).findOne({ aggregate_id: f.aggregateId });
    assert(index);
    await app.deps.store.repo(C.evacuationStateIndex).update(index.id, { state_hash: 'wrong' }, index.version);
    assert.equal((await f.call('GET', root + '/families/' + f.aggregateId + '?contract=S06-CHECKOUT-1', f.operator)).statusCode, 409);
  });
  it('missing recorded room retains typed historical readonly provenance but never authorizes a replacement', async () => {
    const repo = app.deps.store.repo(C.centreConfigurations),
      cfg = await repo.findOne({ centre_id: f.id });
    assert(cfg);
    await repo.update(
      cfg.id,
      { inventory: { ...cfg.inventory, rooms: cfg.inventory.rooms.filter((r) => r.id !== f.inventory.rooms[0]!.id) } },
      cfg.version,
    );
    const s = await select();
    assert.equal(s.selection, null);
    assert.equal(s.source!.room_id, f.inventory.rooms[0]!.id);
    assert.equal(s.source!.inventory_status, 'unresolved');
    assert.equal(s.source!.label_source, 'recorded_snapshot');
    assert.equal(s.source!.readonly, true);
    assert.equal(s.counters_complete, false);
  });
  it('first definite rejection proof matches request; known UUID conflict and unknown lookup have none', async () => {
    const d = await draft(),
      b = { ...d.body, ...key(), expected_version: 999 },
      r = await f.call('POST', root + '/drafts', f.operator, b);
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.details.rejection.namespace, 'S06-CHECKOUT-1');
    assert.equal(r.json().error.details.rejection.attempt_id, b.attempt_id);
    const changed = await f.call('POST', root + '/drafts', f.operator, { ...d.body, attempt_id: randomUUID() });
    assert.equal(changed.statusCode, 409);
    assert.equal(changed.json().error.details?.rejection, undefined);
    const unknown = await f.call('GET', root + '/commands/' + randomUUID() + '?contract=S06-CHECKOUT-1', f.operator);
    assert.equal(unknown.statusCode, 404);
    assert.equal(unknown.json().error.details?.rejection, undefined);
  });
  it('confirmation expiry and concurrent counter changes leave aggregate, counters, receipt and draft unconsumed', async () => {
    const c = await confirmed(),
      before = await current();
    clock.advance(120001);
    let r = await f.call('POST', root + '/checkouts', f.operator, c.body);
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.code, 'CHECKOUT_CONFIRMATION_EXPIRED');
    assert.equal((await current()).aggregate.version, before.aggregate.version);
    assert.equal(await app.deps.store.repo(C.normalCheckoutCommands).count({ kind: 'checkout' }), 0);
    const next = await confirmed(),
      repo = app.deps.store.repo(C.readinessCounters),
      counter = await repo.findOne({ centre_id: f.id });
    assert(counter);
    await repo.update(counter.id, {}, counter.version);
    r = await f.call('POST', root + '/checkouts', f.operator, next.body);
    assert.equal(r.statusCode, 409);
    assert.equal((await app.deps.store.repo(C.evacuationDrafts).require(next.body.draft_id)).consumed_at, null);
  });
  it('all writes roll back when final counter publication fails', async () => {
    const c = await confirmed(),
      before = await current(),
      store = app.deps.store,
      run = store.run.bind(store);
    store.run = async (fn) =>
      run(async (tx) => {
        const repo = tx.repo.bind(tx);
        return fn({
          ...tx,
          repo: ((spec: Parameters<typeof repo>[0]) => {
            const r = repo(spec);
            if (spec.name !== C.readinessCounters.name) return r;
            return new Proxy(r, {
              get(target, p) {
                if (p === 'update')
                  return () => {
                    throw new AppError(409, 'SYNTHETIC_PUBLICATION_FAILURE', 'Synthetic rollback');
                  };
                return Reflect.get(target, p);
              },
            });
          }) as typeof tx.repo,
        });
      });
    const r = await f.call('POST', root + '/checkouts', f.operator, c.body);
    store.run = run;
    assert.equal(r.statusCode, 409, r.body);
    const after = await current();
    assert.deepEqual(after.aggregate, before.aggregate);
    assert.deepEqual(after.counters, before.counters);
    assert.equal(await store.repo(C.normalCheckoutCommands).count({ kind: 'checkout' }), 0);
    assert.equal((await store.repo(C.evacuationDrafts).require(c.body.draft_id)).consumed_at, null);
  });
  it('notes require deliberate choices and own routes reject missing auth, citizens, stale sessions and unknown contracts', async () => {
    const s = await select(),
      body = {
        ...key(),
        aggregate_id: f.aggregateId,
        expected_version: s.aggregate_version,
        draft_id: null,
        expected_draft_version: 0,
        selection: s.selection,
        departure: {
          reported_destination: { status: 'recorded', detail: ' ' },
          follow_up_note: { status: 'not_known_or_not_provided', detail: null },
        },
      };
    assert.equal((await f.call('POST', root + '/drafts', f.operator, body)).statusCode, 400);
    const url = root + '/context?contract=S06-CHECKOUT-1';
    assert.equal((await app.inject({ url: '/api/v1' + url })).statusCode, 401);
    assert.equal((await f.call('GET', url, f.citizen)).statusCode, 403);
    assert.equal((await f.call('GET', root + '/context?contract=wrong', f.operator)).statusCode, 400);
    await f.call('POST', '/auth/sign-out', f.operator, {});
    assert.equal((await f.call('GET', url, f.operator)).statusCode, 401);
  });
  it('other-centre full population hash advances atomically although its numerical occupancy stays unchanged', async () => {
    await exit([f.memberIds[2]!]);
    const b = await readinessFixture(app);
    await b.save();
    await b.submit();
    await b.decide();
    await f.grantOps();
    await f.arrive([f.memberIds[2]!], b.id, b.inventory.rooms[0]!.id);
    const repo = app.deps.store.repo(C.readinessCounters),
      before = await repo.findOne({ centre_id: b.id });
    assert(before);
    const e = await exit();
    assert.equal(e.result.original.counter_results.length, 2);
    const after = await repo.require(before.id);
    assert.equal(after.version, before.version + 1);
    assert.equal(after.generation, before.generation);
    assert.deepEqual(after.counts, before.counts);
    assert.notEqual(after.population_hash, before.population_hash);
  });
  it('another family remaining in the source room keeps its own distinct-family count', async () => {
    const who = await verifiedCitizen(app, { first: 'Other', last: 'SyntheticCheckout', mobile: '09178887777', barangay: 'Matanglad' }),
      other = await normalArrivalFixture(app, false, who.email, 'Sample-Pass1');
    await f.grantOps();
    await other.arrive([other.memberIds[0]!], f.id, f.inventory.rooms[0]!.id);
    const e = await exit(f.memberIds.slice(0, 2)),
      c = e.result.original.counter_results.find((c) => c.centre_id === f.id)!;
    assert.equal(c.counts.present_families, 2);
    assert.equal(c.counts.rooms.find((r) => r.room_id === f.inventory.rooms[0]!.id)!.present_families, 1);
    assert.equal((await app.deps.store.repo(C.evacuationFamilies).require(other.aggregateId)).state.stays[0]!.state, 'present');
  });
  it('a family inside whose account was closed meanwhile is counted as before and stops nobody else at the center', async () => {
    const who = await verifiedCitizen(app, { first: 'Closed', last: 'SyntheticCheckout', mobile: '09178887778', barangay: 'Matanglad' }),
      other = await normalArrivalFixture(app, false, who.email, 'Sample-Pass1');
    await f.grantOps();
    await other.arrive([other.memberIds[0]!], f.id, f.inventory.rooms[0]!.id);
    const before = await f.read();
    assert.equal(before.counter!.counts.present, 4);
    // A pair settled as the same person, or the resident's own "Yes, this is me"; a deletion request turns the sign-in off too.
    await app.deps.store.repo(C.residentAccounts).update(who.accountId, { blocked: true });
    await app.deps.store.repo(C.users).update(who.userId, { disabled_at: clock.now().toISOString() });
    const after = await f.read();
    assert.deepEqual(after.basis?.counts, before.basis!.counts);
    assert.deepEqual(after.applicability, before.applicability);
    const e = await exit();
    assert.equal(e.result.original.counter_results.find((c) => c.centre_id === f.id)!.counts.present, 3);
    await f.arrive([f.memberIds[0]!]);
    assert.equal((await f.read()).counter!.counts.present, 4);
    // Nothing is given to the family itself: its own steps wait until the account is put right.
    for (const path of [
      f.root + '/aggregates/' + other.aggregateId + '/options?member_ids=' + other.memberIds[0],
      root + '/families/' + other.aggregateId + '?contract=S06-CHECKOUT-1',
    ]) {
      const r = await f.call('GET', path, f.operator);
      assert.deepEqual([r.statusCode, r.json().error?.code], [403, 'EVAC_ACCOUNT_BLOCKED'], path);
    }
  });
  it('two competing UUIDs for one exact confirmed selection yield one checkout without double decrement', async () => {
    const c = await confirmed(),
      responses = await Promise.all([
        f.call('POST', root + '/checkouts', f.operator, c.body),
        f.call('POST', root + '/checkouts', f.operator, { ...c.body, ...key() }),
      ]);
    assert.deepEqual(responses.map((r) => r.statusCode).sort(), [200, 409]);
    assert.equal(await app.deps.store.repo(C.normalCheckoutCommands).count({ kind: 'checkout' }), 1);
    assert.equal((await current()).counters[0].counts.present, 2);
  });
  it('editing confirmed notes advances selection revision, invalidates token and preserves immutable original', async () => {
    const c = await confirmed(),
      o = c.out.original,
      r = await f.call('POST', root + '/drafts', f.operator, {
        ...c.draft.body,
        ...key(),
        draft_id: o.draft_id,
        expected_draft_version: o.draft_version,
        departure: { ...departure, follow_up_note: { status: 'not_known_or_not_provided', detail: null } },
      });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().original.draft_version, 3);
    const d = r.json().current.drafts[0];
    assert.equal(d.selection_revision, 2);
    assert.equal(d.confirmation, null);
    assert.equal((await f.call('POST', root + '/checkouts', f.operator, c.body)).statusCode, 409);
    const original = await f.call('GET', root + '/commands/' + c.draft.body.client_uuid + '?contract=S06-CHECKOUT-1', f.operator);
    assert.deepEqual(original.json().original, c.draft.out.original);
  });
  it('current permission and canonical projection drift block commit and do not reveal another actor receipt', async () => {
    const c = await confirmed();
    await f.grantOps(['View', 'View evacuee needs']);
    assert.equal((await f.call('POST', root + '/checkouts', f.operator, c.body)).statusCode, 403);
    await f.grantOps();
    assert.equal(
      (await f.call('GET', root + '/commands/' + c.out.original.client_uuid + '?contract=S06-CHECKOUT-1', f.sa)).statusCode,
      404,
    );
    const p = await app.deps.store.repo(C.evacuationMembers).findOne({ member_id: f.memberIds[0] });
    assert(p);
    await app.deps.store.repo(C.evacuationMembers).update(p.id, { room_id: randomUUID() }, p.version);
    const s = await select();
    assert.equal(s.selection, null);
    assert.equal(s.counters_complete, false);
    assert.equal((await f.call('POST', root + '/checkouts', f.operator, c.body)).statusCode, 409);
    assert.equal(await app.deps.store.repo(C.normalCheckoutCommands).count({ kind: 'checkout' }), 0);
  });
  it('ordinary native generic registry supports Stay2 without a hidden typed registry prerequisite', async () => {
    const who = await verifiedCitizen(app, { first: 'Native', last: 'RegistrySynthetic', mobile: '09178886666', barangay: 'Matanglad' }),
      h = await f.call('GET', '/citizen/household', who.h);
    assert.equal(h.statusCode, 200, h.body);
    const familyId = h.json().family.familyId,
      r = await f.call('POST', '/staff/evacuation-families', f.operator, {
        client_uuid: randomUUID(),
        family_id: familyId,
        office_id: f.office.id,
      });
    assert.equal(r.statusCode, 200, r.body);
    const id = r.json().snapshot.id;
    assert.equal(await app.deps.store.repo(C.normalArrivalCommands).count({ aggregate_id: id }), 0);
    const own = await f.call('GET', '/citizen/own-evacuation/stay-status?contract=S06-OWN-STAY-2', who.h);
    assert.equal(own.statusCode, 200, own.body);
    assert.equal(own.json().registered, true);
    assert.deepEqual(own.json().history, []);
    assert.equal(own.json().members[0].record_present, false);
  });
  it('historical arrival and checkout centre labels fall back only to immutable recorded provenance after final departure', async () => {
    await exit(f.memberIds.slice(0, 2));
    await exit([f.memberIds[2]!]);
    await app.deps.store.repo(C.evacuationCentres).delete(f.id);
    const r = await f.call('GET', '/citizen/own-evacuation/stay-status?contract=S06-OWN-STAY-2', f.citizen);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().history.length, 4);
    assert(r.json().history.every((e: { centre_label_source: string }) => e.centre_label_source === 'recorded_snapshot'));
    assert(r.json().members.every((m: { centre: unknown }) => m.centre === null));
    assert(!r.body.includes('PRIVATE'));
  });
});
describe('normal checkout: why a center count cannot be read (E2E 10 Dec 2026, flow 06)', () => {
  let app: FastifyInstance, f: Awaited<ReturnType<typeof normalArrivalFixture>>;
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-18T00:00:00Z') });
    f = await normalArrivalFixture(app, true);
    await f.arrive(f.memberIds.slice(0, 2));
  });
  afterEach(() => app.close());
  const read = async () => {
    const r = await f.call('GET', '/staff/normal-checkout/families/' + f.aggregateId + '?contract=S06-CHECKOUT-1', f.operator);
    assert.equal(r.statusCode, 200, r.body);
    const c = r.json();
    assert.equal(c.counter_reads[0].status, 'unavailable');
    assert.equal(c.authority.status, 'needs_reconciliation');
    // The center is named in the read itself (the source options need Manage evacuation).
    const centre = await app.deps.store.repo(C.evacuationCentres).require(f.id);
    assert.equal(c.counter_reads[0].centre_label, centre.profile_state?.profile.name ?? centre.name);
    assert.ok(c.counter_reads[0].centre_label);
    return c.counter_reads[0].reasons.map((x: { code: string; detail: string }) => `${x.code}: ${x.detail}`);
  };
  it('says the placement index is incomplete instead of only "contact the coordinator"', async () => {
    await app.deps.store.run((tx) => tx.repo(C.evacuationStateIndex).insert({ aggregate_id: randomUUID(), state_hash: 'orphan' }));
    const [reason] = await read();
    assert.match(reason, /^POPULATION_RECONCILIATION_REQUIRED: The center's counts need to be checked and matched/);
    assert.match(reason, /Contact the coordinator/);
  });
  it('says the center has no opening count yet', async () => {
    const counter = (await app.deps.store.repo(C.readinessCounters).findOne({ centre_id: f.id }))!;
    await app.deps.store.run((tx) => tx.repo(C.readinessCounters).delete(counter.id));
    assert.deepEqual(await read(), [
      'POPULATION_RECONCILIATION_REQUIRED: This center has no opening count yet: no readiness with an opening count has been approved for it. Contact the coordinator.',
    ]);
  });
});
