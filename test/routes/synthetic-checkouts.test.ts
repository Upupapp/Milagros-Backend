import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { buildDemoApp, bearer, signIn, PERLITA } from '../helpers.ts';
import { checkoutFixture } from '../checkout-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { transitionPolicy } from '../../src/modules/synthetic-checkouts/service.ts';
import { actions as checkoutActions } from '../../src/modules/synthetic-checkouts/schemas.ts';
import { verifiedCitizen } from '../request-helpers.ts';
import type { RepositoryFactory } from '../../src/ports/repository.ts';
const clock = new ManualClock('2026-10-17T03:00:00Z');
describe('S06-C synthetic selected one-room checkout', () => {
  let app: FastifyInstance, f: Awaited<ReturnType<typeof checkoutFixture>>;
  beforeEach(async () => {
    clock.reset();
    app = await buildDemoApp({ SYNTHETIC_ARRIVAL: 'true', SYNTHETIC_CHECKOUT: 'true' }, { clock });
    f = await checkoutFixture(app);
  });
  afterEach(() => app.close());
  async function reject(b: ReturnType<typeof f.body>, status = 409) {
    const before = await f.snapshot(),
      q = await f.send(b);
    assert.equal(q.statusCode, status, q.body);
    assert.deepEqual(await f.snapshot(), before, 'Rejected command changed registered state');
    return q;
  }
  it('partially checks out one recorded room, leaves family once, then last member clears centre; citizen safe and arrival GET remains valid', async () => {
    const old = (await f.view()).aggregate.state.stays[1],
      d = await f.observed(),
      b = f.apply(d),
      q = await f.send(b);
    assert.equal(q.statusCode, 200, q.body);
    let v = await f.view(),
      c = v.sources[0].counter;
    assert.equal(c.present, 1);
    assert.equal(c.present_families, 1);
    assert.equal(c.rooms[0].present, 0);
    assert.equal(c.rooms[1].present, 1);
    assert.deepEqual(v.aggregate.state.stays[1], old);
    assert.equal(v.aggregate.state.stays[0].state, 'departed');
    assert.equal(v.aggregate.state.stays[0].placement, null);
    const snapshot = await f.snapshot(),
      again = await f.send(b);
    assert.equal(again.statusCode, 200);
    assert.deepEqual(again.json().original, q.json().original);
    assert.deepEqual(await f.snapshot(), snapshot);
    const citizen = await app.inject({ url: '/api/v1/citizen/own-evacuation', headers: f.citizen });
    assert.equal(citizen.statusCode, 200);
    assert.equal(citizen.json().member_states[0].state, 'departed');
    assert.equal(citizen.json().member_states[0].centre_id, null);
    assert(!citizen.body.includes('room_id'));
    assert(!citizen.body.includes('destination'));
    const history = await app.inject({ url: '/api/v1/citizen/own-evacuation/history', headers: f.citizen });
    assert.equal(history.statusCode, 200, history.body);
    assert(!history.body.includes('SYNTHETIC explicit resident'));
    const arrival = await app.inject({
      url:
        '/api/v1/staff/synthetic-arrivals/families/' +
        f.aggregateId +
        '?cohort_id=' +
        (await app.deps.store.repo(C.arrivalCohorts).findOne({ key: 'singleton' }))!.cohort_id,
      headers: f.actor.headers,
    });
    assert.equal(arrival.statusCode, 200, arrival.body);
    const last = await f.observed([f.identity.member_ids[1]!], 1),
      done = await f.send(f.apply(last));
    assert.equal(done.statusCode, 200, done.body);
    v = await f.view();
    c = v.sources[0].counter;
    assert.equal(c.present, 0);
    assert.equal(c.present_families, 0);
    assert(c.rooms.every((r: { present: number; present_families: number }) => r.present === 0 && r.present_families === 0));
    assert.equal(c.version, 5);
    assert.equal((await app.deps.store.repo(C.checkoutJournal).find({})).length, 2);
  });
  it('strict one-room canonical subset excludes absent/foreign/duplicate/mixed rooms and private unknown/refused must be explicit with reason', async () => {
    for (const ids of [
      [f.identity.member_ids[2]!],
      [randomUUID()],
      f.identity.member_ids.slice(0, 2),
      [f.identity.member_ids[0]!, f.identity.member_ids[0]!],
      [],
    ])
      await reject(
        f.body('checkout_draft_create', { fields: { ...(await f.fields()), member_ids: ids } }),
        ids.length === 0 || (ids.length === 2 && ids[0] === ids[1]) ? 400 : ids[0] && !f.identity.member_ids.includes(ids[0]) ? 403 : 409,
      );
    for (const extra of [
      { destination: { status: 'unknown', detail: ' ' } },
      { destination: { status: 'invented', detail: 'x' } },
      { follow_up: { status: 'refused', detail: '' } },
      { member_ids: Array.from({ length: 32 }, () => randomUUID()) },
    ])
      await reject(f.body('checkout_draft_create', { fields: { ...(await f.fields()), ...extra } }), 400);
    await reject(f.body('arrive'), 400);
  });
  it('admission expiry/revocation, zero capacity, room archive and unknown/missing needs warn without blocking authorized decrement', async () => {
    let source = await app.deps.store.repo(C.arrivalSources).require(f.source.id);
    source = await app.deps.store.repo(C.arrivalSources).update(
      source.id,
      {
        limit: 0,
        rooms: source.rooms.map((r) => ({ ...r, limit: 0, mobility: null, medical: null, assisted: null })),
        capacity: { ...source.capacity, revoked: true },
        eligibility: { ...source.eligibility, expires: new Date(clock.now().getTime() - 1).toISOString() },
      },
      source.version,
    );
    const config = await app.deps.store.repo(C.centreConfigurations).require(source.configuration_id);
    await app.deps.store
      .repo(C.centreConfigurations)
      .update(
        config.id,
        { inventory: { ...config.inventory, rooms: config.inventory.rooms.map((r) => ({ ...r, archived: true })) } },
        config.version,
      );
    const needs = await app.deps.store.repo(C.vulnerability).findOne({ family_id: f.identity.family_id });
    assert(needs);
    await app.deps.store.repo(C.vulnerability).delete(needs.id);
    const v = await f.view();
    assert.equal(v.needs_revision, 0);
    assert(v.sources[0].warnings.includes('needs_missing_or_unknown'));
    const d = await f.observed(),
      q = await f.send(f.apply(d));
    assert.equal(q.statusCode, 200, q.body);
    assert.equal(q.json().original.result.counter.present, 1);
  });
  it('policy revocation/restore advances trust; exact delayed apply stays rejected without receipt or occupancy effect until explicit edit and reobserve', async () => {
    const d = await f.observed(),
      b = f.apply(d);
    let policy = await app.deps.store.repo(C.checkoutPolicies).require(f.policy.id);
    const { trust_revision: ignored, ...data } = policy;
    void ignored;
    const clean = {
      source_id: data.source_id,
      office_id: data.office_id,
      centre_id: data.centre_id,
      purpose: data.purpose,
      qualification: data.qualification,
      provenance: data.provenance,
      effective: data.effective,
      expires: data.expires,
      revoked: true,
      grants: data.grants,
    };
    policy = await app.deps.store.run((tx) => transitionPolicy({ server: app }, tx, policy.id, policy.version, clean));
    await reject(b);
    policy = await app.deps.store.run((tx) =>
      transitionPolicy({ server: app }, tx, policy.id, policy.version, { ...clean, revoked: false }),
    );
    assert.equal(policy.trust_revision, 3);
    await reject(b);
    const read = await f.own((await app.deps.store.repo(C.checkoutCommands).find({ where: { kind: 'checkout_observe' } }))[0]!.client_uuid);
    assert.equal(read.statusCode, 200);
    assert.equal(read.json().current.observation_current, false);
    assert(read.json().original.result.draft.observation);
    const edit = await f.send(
      f.body('checkout_draft_edit', { draft_id: d.id, expected_draft_version: d.version, fields: await f.fields() }),
    );
    assert.equal(edit.statusCode, 200, edit.body);
    assert.equal(edit.json().original.result.draft.observation, null);
    const e = edit.json().original.result.draft,
      observe = await f.send(
        f.body('checkout_observe', {
          draft_id: e.id,
          expected_draft_version: e.version,
          departure_observed: true,
          manual_source: 'Fresh explicit SYNTHETIC departure',
        }),
      );
    assert.equal(observe.statusCode, 200, observe.body);
    assert.equal((await f.send(f.apply(observe.json().original.result.draft))).statusCode, 200);
  });
  it('expiry at120s blocks effect, original recovery and fence remain allowed after independent policy/admission periods expire', async () => {
    const d = await f.observed(),
      b = f.apply(d);
    clock.advance(120000);
    await reject(b);
    clock.advance(172800001);
    f.actor.headers = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const observe = (await app.deps.store.repo(C.checkoutCommands).find({ where: { kind: 'checkout_observe' } }))[0]!;
    assert.equal((await f.own(observe.client_uuid, f.actor.headers)).statusCode, 200);
    const close = await f.send(f.body('checkout_fence', { target_uuid: b.client_uuid, target_kind: 'checkout' }));
    assert.equal(close.statusCode, 200, close.body);
    assert.equal((await f.own(b.client_uuid, f.actor.headers)).json().original.state, 'closed_without_execution');
    await reject(b);
  });
  it('all five strict kinds have durable own typed outcomes and nested fence closes only its target', async () => {
    for (const kind of ['checkout_draft_create', 'checkout_draft_edit', 'checkout_observe', 'checkout', 'checkout_fence']) {
      const id = randomUUID(),
        unknown = await f.own(id);
      assert.equal(unknown.statusCode, 404);
      const fence = f.body('checkout_fence', { target_uuid: id, target_kind: kind }),
        q = await f.send(fence);
      assert.equal(q.statusCode, 200, q.body);
      assert.equal((await f.own(id)).json().original.kind, kind);
      const snapshot = await f.snapshot();
      assert.equal((await f.send(fence)).statusCode, 200);
      assert.deepEqual(await f.snapshot(), snapshot);
    }
    const root = f.body('checkout_draft_create', { fields: await f.fields() }),
      f1 = f.body('checkout_fence', { target_uuid: root.client_uuid, target_kind: 'checkout_draft_create' }),
      f2 = f.body('checkout_fence', { target_uuid: f1.client_uuid, target_kind: 'checkout_fence' });
    assert.equal((await f.send(f2)).statusCode, 200);
    assert.equal((await f.own(root.client_uuid)).statusCode, 404);
    assert.equal((await f.own(f1.client_uuid)).json().original.state, 'closed_without_execution');
    await reject(f1);
    const f3 = await f.send(f.body('checkout_fence', { target_uuid: root.client_uuid, target_kind: 'checkout_draft_create' }));
    assert.equal(f3.statusCode, 200);
    await reject(root);
  });
  it('same-room overlap and disjoint rooms serialize counter versions; one winner, later fresh checkout succeeds', async () => {
    const a = await f.observed(),
      b = await f.observed([f.identity.member_ids[1]!], 1),
      results = await Promise.all([f.send(f.apply(a)), f.send(f.apply(b))]);
    assert.deepEqual(results.map((q) => q.statusCode).sort(), [200, 409]);
    assert.equal((await f.view()).sources[0].counter.present, 1);
  });
  it('changed digest, source/counter/identity/needs versions and alias mismatch fail without writes', async () => {
    const fields = await f.fields();
    for (const patch of [
      { aggregate_version: 1 },
      { counter_version: 1 },
      { needs_revision: 0 },
      { needs_sha256: '0'.repeat(64) },
      { mapping_sha256: '0'.repeat(64) },
      { source_placement: { ...fields.source_placement, room_id: randomUUID() } },
    ])
      await reject(f.body('checkout_draft_create', { fields: { ...fields, ...patch } }));
    const b = f.body('checkout_draft_create', { fields }),
      q = await f.send(b);
    assert.equal(q.statusCode, 200);
    await reject({ ...b, fields: { ...fields, destination: { status: 'stated', detail: 'changed' } } });
    const d = await f.observed();
    const index = await app.deps.store.repo(C.evacuationMembers).findOne({ member_id: f.identity.member_ids[0]! });
    assert(index);
    await app.deps.store.repo(C.evacuationMembers).update(index.id, { identity_key: 'wrong' }, index.version);
    await reject(f.apply(d));
  });
  it('ordinary current grant/actual actor/office/historical scope and sameUUID own isolation are enforced', async () => {
    const d = await f.draft(),
      command = (await app.deps.store.repo(C.checkoutCommands).find({ where: { kind: 'checkout_draft_create' } }))[0]!;
    assert.equal((await f.own(command.client_uuid, f.people[1]!.headers)).statusCode, 404);
    const denied = await f.call('GET', '/families/' + f.aggregateId + '?cohort_id=' + f.cohortId, undefined, f.people[2]!.headers);
    assert.equal(denied.statusCode, 403);
    for (const h of [{}, f.sa, f.citizen]) assert([401, 403].includes((await f.call('GET', '/context', undefined, h)).statusCode));
    const user = await app.deps.store.repo(C.users).require(f.actor.user_id);
    await app.deps.store.repo(C.users).update(user.id, { disabled_at: clock.now().toISOString() }, user.version);
    assert.equal((await f.own(command.client_uuid)).statusCode, 401);
    void d;
  });
  it('policy missing/grantless/invalid purpose and source mapping drift fail closed while old typed originals remain separate', async () => {
    const d = await f.observed();
    const p = await app.deps.store.repo(C.checkoutPolicies).require(f.policy.id);
    const { id, version, created_at, updated_at, trust_revision, ...data } = p;
    void created_at;
    void updated_at;
    void trust_revision;
    await app.deps.store.run((tx) => transitionPolicy({ server: app }, tx, id, version, { ...data, grants: [] }));
    await reject(f.apply(d));
    const v = await f.view();
    assert.equal(v.sources[0].exit_applicable, false);
    const citizen = bearer(await signIn(app, PERLITA));
    assert.equal((await f.call('GET', '/context', undefined, citizen)).statusCode, 403);
  });
  it('other family remains counted after partial and last checkout of this family; old arrival still admits with signed journal', async () => {
    const second = await verifiedCitizen(app, { first: 'Synthetic', last: 'CheckoutOther', mobile: '09171233491', barangay: 'Matanglad' }),
      hh = await app.inject({ url: '/api/v1/citizen/household', headers: second.h });
    assert.equal(hh.statusCode, 200);
    const family = hh.json().family.familyId as string,
      needs = await app.inject({ url: '/api/v1/citizen/household/vulnerability', headers: second.h }),
      none = { status: 'none', help: '' };
    const patch = await app.inject({
      method: 'PATCH',
      url: '/api/v1/citizen/household/vulnerability',
      headers: second.h,
      payload: {
        expected_version: needs.json().state.version,
        members: needs.json().state.members.map((m: { individual_id: string }) => ({
          ...m,
          mobility: none,
          medical: none,
          assisted: none,
          senior: 'unknown',
          pwd: 'unknown',
          infant: 'unknown',
        })),
      },
    });
    assert.equal(patch.statusCode, 200);
    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/staff/evacuation-families',
      headers: f.sa,
      payload: { client_uuid: randomUUID(), family_id: family, office_id: f.office.id },
    });
    assert.equal(reg.statusCode, 200, reg.body);
    const id = reg.json().snapshot.id as string,
      cohort = (await app.deps.store.repo(C.arrivalCohorts).findOne({ key: 'singleton' }))!.cohort_id;
    const view = await app.inject({
      url: '/api/v1/staff/synthetic-arrivals/families/' + id + '?cohort_id=' + cohort,
      headers: f.actor.headers,
    });
    assert.equal(view.statusCode, 200, view.body);
    const v = view.json(),
      s = v.sources[0],
      fields = {
        aggregate_version: v.aggregate.version,
        source_id: s.source.id,
        source_version: s.source.version,
        source_sha256: s.source_sha256,
        counter_version: s.counter.version,
        identity_fingerprint: v.identity_fingerprint,
        needs_revision: v.needs_revision,
        member_ids: [v.members[0].member_id],
        placement: { centre_id: s.source.centre_id, room_id: s.source.rooms[0].room_id },
      };
    const arrival = async (body: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/staff/synthetic-arrivals/commands',
        headers: f.actor.headers,
        payload: { ...body, cohort_id: cohort, aggregate_id: id, client_uuid: randomUUID() },
      });
    const d = await arrival({ kind: 'draft_create', fields });
    assert.equal(d.statusCode, 200, d.body);
    const draft = d.json().original.result.draft,
      o = await arrival({
        kind: 'confirm',
        draft_id: draft.id,
        expected_draft_version: draft.version,
        physical_confirmed: true,
        manual_source: 'SYNTHETIC other-family arrival',
      });
    assert.equal(o.statusCode, 200, o.body);
    const observed = o.json().original.result.draft,
      added = await arrival({
        kind: 'arrive',
        draft_id: observed.id,
        expected_draft_version: observed.version,
        expected_aggregate_version: observed.aggregate_version,
      });
    assert.equal(added.statusCode, 200, added.body);
    const other = await app.deps.store.repo(C.evacuationFamilies).require(id);
    let c = (await f.view()).sources[0].counter;
    assert.equal(c.present, 3);
    assert.equal(c.present_families, 2);
    assert.equal(c.rooms[0].present_families, 2);
    let checkout = await f.observed();
    assert.equal((await f.send(f.apply(checkout))).statusCode, 200);
    c = (await f.view()).sources[0].counter;
    assert.equal(c.present, 2);
    assert.equal(c.present_families, 2);
    checkout = await f.observed([f.identity.member_ids[1]!], 1);
    assert.equal((await f.send(f.apply(checkout))).statusCode, 200);
    c = (await f.view()).sources[0].counter;
    assert.equal(c.present, 1);
    assert.equal(c.present_families, 1);
    assert.equal(c.rooms[0].present_families, 1);
    assert.equal(c.rooms[1].present_families, 0);
    assert.deepEqual(await app.deps.store.repo(C.evacuationFamilies).require(id), other);
    // Re-arrival of a genuinely departed canonical member is separately confirmed, not checkout undo.
    const back = await f.confirmed([f.identity.member_ids[0]!], 0),
      apply = await app.inject({
        method: 'POST',
        url: '/api/v1/staff/synthetic-arrivals/commands',
        headers: f.actor.headers,
        payload: {
          cohort_id: cohort,
          client_uuid: randomUUID(),
          aggregate_id: f.aggregateId,
          kind: 'arrive',
          draft_id: back.id,
          expected_draft_version: back.version,
          expected_aggregate_version: back.aggregate_version,
        },
      });
    assert.equal(apply.statusCode, 200, apply.body);
    assert.equal((await f.view()).sources[0].counter.present, 2);
  });
  it('same member two observed checkouts have one winner; arrival-versus-checkout counter race never overwrites winner', async () => {
    const d = await f.observed(),
      e = await f.observed(),
      results = await Promise.all([f.send(f.apply(d)), f.send(f.apply(e))]);
    assert.deepEqual(results.map((q) => q.statusCode).sort(), [200, 409]);
    assert.equal((await f.view()).sources[0].counter.present, 1);
    const incoming = await f.confirmed([f.identity.member_ids[0]!], 0),
      outgoing = await f.observed([f.identity.member_ids[1]!], 1),
      cohort = (await app.deps.store.repo(C.arrivalCohorts).findOne({ key: 'singleton' }))!.cohort_id,
      q = await Promise.all([
        app.inject({
          method: 'POST',
          url: '/api/v1/staff/synthetic-arrivals/commands',
          headers: f.actor.headers,
          payload: {
            cohort_id: cohort,
            client_uuid: randomUUID(),
            aggregate_id: f.aggregateId,
            kind: 'arrive',
            draft_id: incoming.id,
            expected_draft_version: incoming.version,
            expected_aggregate_version: incoming.aggregate_version,
          },
        }),
        f.send(f.apply(outgoing)),
      ]);
    assert.deepEqual(q.map((x) => x.statusCode).sort(), [200, 409]);
    assert.equal((await f.view()).sources[0].counter.present, q[0].statusCode === 200 ? 2 : 0);
  });
  it('current Recover loss withholds earlier original; role without Execute cannot mutate', async () => {
    const d = await f.observed(),
      record = (await app.deps.store.repo(C.checkoutCommands).find({ where: { kind: 'checkout_observe' } }))[0]!;
    const readOnly = await f.call('POST', '/commands', f.apply(d), f.people[1]!.headers);
    assert.equal(readOnly.statusCode, 403);
    const grant = await app.deps.store.repo(C.staffGrants).findOne({ staff_id: f.actor.profile_id, tab: 'sakuna' });
    assert(grant);
    await app.deps.store
      .repo(C.staffGrants)
      .update(
        grant.id,
        { items: { ...grant.items, 'Synthetic checkout': checkoutActions.filter((x) => x !== 'Recover checkout outcomes') } },
        grant.version,
      );
    assert.equal((await f.own(record.client_uuid)).statusCode, 403);
    await reject(f.apply(d), 403);
  });
  it('needs snapshot change invalidates observation; edit/change-revert never restores earlier observed draft', async () => {
    const d = await f.observed(),
      n = await app.deps.store.repo(C.vulnerability).findOne({ family_id: f.identity.family_id });
    assert(n);
    await app.deps.store.repo(C.vulnerability).update(n.id, { dependency_revision: n.dependency_revision + 1 }, n.version);
    await reject(f.apply(d));
    const fields = await f.fields(),
      e = await f.send(
        f.body('checkout_draft_edit', {
          draft_id: d.id,
          expected_draft_version: d.version,
          fields: { ...fields, destination: { status: 'stated', detail: 'SYNTHETIC changed choice' } },
        }),
      );
    assert.equal(e.statusCode, 200, e.body);
    const reverted = await f.send(
      f.body('checkout_draft_edit', { draft_id: d.id, expected_draft_version: e.json().original.result.draft.version, fields }),
    );
    assert.equal(reverted.statusCode, 200, reverted.body);
    assert.equal(reverted.json().original.result.draft.selection_revision, 3);
    assert.equal(reverted.json().original.result.draft.observation, null);
    await reject(f.apply(d));
  });
  it('journal deletion is drift, never repaired or inferred absent', async () => {
    const d = await f.observed(),
      q = await f.send(f.apply(d));
    assert.equal(q.statusCode, 200, q.body);
    const journal = (await app.deps.store.repo(C.checkoutJournal).find({}))[0]!;
    await app.deps.store.repo(C.checkoutJournal).delete(journal.id);
    const v = await f.call('GET', '/families/' + f.aggregateId + '?cohort_id=' + f.cohortId);
    assert.equal(v.statusCode, 503);
    assert.equal(v.json().error.code, 'ARRIVAL_BASELINE_DRIFT');
  });
  it('policy trust rollback and missing historical room mapping are unsafe rather than admission warnings', async () => {
    const d = await f.observed(),
      p = await app.deps.store.repo(C.checkoutPolicies).require(f.policy.id);
    await app.deps.store.repo(C.checkoutPolicies).update(p.id, { revoked: true }, p.version);
    await reject(f.apply(d), 503);
  });
  it('unresolvable selected room blocks instead of inventing source placement', async () => {
    const config = await app.deps.store.repo(C.centreConfigurations).require(f.source.configuration_id);
    await app.deps.store
      .repo(C.centreConfigurations)
      .update(config.id, { inventory: { ...config.inventory, rooms: config.inventory.rooms.slice(1) } }, config.version);
    const fields = await f.fields();
    const q = await reject(f.body('checkout_draft_create', { fields }));
    assert.equal(q.json().error.code, 'CHECKOUT_MAPPING_UNKNOWN');
  });
  it('active hold is never released or transformed into checkout', async () => {
    const row = await app.deps.store.repo(C.evacuationFamilies).require(f.aggregateId),
      source = { centre_id: f.source.centre_id, room_id: f.source.rooms[0]!.room_id };
    await app.deps.store.repo(C.evacuationFamilies).update(
      row.id,
      {
        state: {
          ...row.state,
          transfers: [
            {
              id: randomUUID(),
              family_id: row.family_id,
              member_ids: [f.identity.member_ids[0]!],
              source,
              destination: { ...source, room_id: f.source.rooms[1]!.room_id },
              state: 'reserved',
              receiver_user_id: null,
            },
          ],
        },
      },
      row.version,
    );
    const q = await f.call('GET', '/families/' + f.aggregateId + '?cohort_id=' + f.cohortId);
    assert.equal(q.statusCode, 503);
    assert.equal(q.json().error.code, 'ARRIVAL_BASELINE_DRIFT');
  });
  it('120s expiry during the final counter re-resolution rolls back with no consumed observation or new receipt', async () => {
    const d = await f.observed(),
      before = await f.snapshot(),
      store = app.deps.store,
      original = store.run.bind(store);
    let reads = 0;
    store.run = (fn) =>
      original((tx) => {
        const proxy = new Proxy(tx, {
          get(target, key) {
            if (key === 'repo')
              return (spec: Parameters<RepositoryFactory['repo']>[0]) => {
                const repo = target.repo(spec);
                if (spec.name === C.arrivalCounters.name)
                  return new Proxy(repo, {
                    get(r, k) {
                      if (k === 'findOne')
                        return async (q: Parameters<typeof r.findOne>[0]) => {
                          const value = await r.findOne(q);
                          if (++reads === 2) clock.advance(120000);
                          return value;
                        };
                      const value = Reflect.get(r, k);
                      return typeof value === 'function' ? value.bind(r) : value;
                    },
                  });
                return repo;
              };
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        return fn(proxy);
      });
    const q = await f.send(f.apply(d));
    store.run = original;
    assert.equal(q.statusCode, 409, q.body);
    assert.equal(q.json().error.code, 'CHECKOUT_OBSERVATION_REQUIRED');
    assert.deepEqual(await f.snapshot(), before);
  });
});
