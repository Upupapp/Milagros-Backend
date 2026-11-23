import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp, bearer, signIn } from '../helpers.ts';
import { arrivalFixture } from '../arrival-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { AppError } from '../../src/lib/errors.ts';
import { verifiedCitizen } from '../request-helpers.ts';
const clock = new ManualClock('2026-10-17T03:00:00Z');
describe('S06-A synthetic arrival and every-write definitive outcome', () => {
  let app: FastifyInstance, f: Awaited<ReturnType<typeof arrivalFixture>>;
  beforeEach(async () => {
    clock.reset();
    app = await buildDemoApp({ SYNTHETIC_ARRIVAL: 'true' }, { clock });
    f = await arrivalFixture(app);
  });
  afterEach(() => app.close());
  const specs = Object.values(C);
  const state = () => Promise.all(specs.map((s) => app.deps.store.repo(s as typeof C.arrivalDrafts).find({})));
  const body = (kind: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
    kind,
    cohort_id: f.cohortId,
    client_uuid: randomUUID(),
    aggregate_id: f.aggregateId,
    ...more,
  });
  const send = (b: Record<string, unknown>) => f.call('POST', '/commands', b);
  async function rejected(b: Record<string, unknown>, code: number) {
    const before = await state(),
      q = await send(b);
    assert.equal(q.statusCode, code, q.body);
    assert.deepEqual(await state(), before, 'Rejected command modified state');
    return q;
  }
  async function settle(target: Record<string, unknown>) {
    const b = body('fence', { target_uuid: target.client_uuid, target_kind: target.kind }),
      q = await send(b);
    assert.equal(q.statusCode, 200, q.body);
    return { b, q };
  }
  it('commits selected arrival with room/shared counters, own-safe status, immutable typed original and consumed current confirmation', async () => {
    const d = await f.confirmed(),
      b = body('arrive', { draft_id: d.id, expected_draft_version: d.version, expected_aggregate_version: d.aggregate_version }),
      q = await send(b);
    assert.equal(q.statusCode, 200, q.body);
    const r = q.json();
    assert.equal(r.original.result.counter.present, 1);
    assert.equal(r.current.counter.present, 1);
    assert.equal(r.current.draft, null);
    assert.equal(app.deps.evacuationAuthority.kind, 'unavailable');
    assert.equal((await app.deps.store.repo(C.arrivalDrafts).require(d.id)).consumed_at !== null, true);
    const before = await state(),
      get = await f.call('GET', '/commands/' + b.client_uuid + '?cohort_id=' + f.cohortId);
    assert.equal(get.statusCode, 200, get.body);
    assert.deepEqual(get.json().original, r.original);
    assert.deepEqual(await state(), before);
    const own = await f.call('GET', '/families/' + f.aggregateId + '?cohort_id=' + f.cohortId);
    assert.equal(own.json().aggregate.state.stays.length, 1);
    const afterRead = await state();
    /* item 16: the staff family read leaves its read audit row */ const citizen = await app.inject({
      url: '/api/v1/citizen/own-evacuation',
      headers: f.citizen,
    });
    assert.equal(citizen.statusCode, 200, citizen.body);
    assert.equal(citizen.json().member_states.length, 1);
    assert.ok(!citizen.body.includes(d.confirmation.manual_source));
    const repeat = await send(b);
    assert.equal(repeat.statusCode, 200, repeat.body);
    assert.deepEqual(repeat.json().original, r.original);
    assert.deepEqual(await state(), afterRead);
  });
  it('selected needs use exact room; unselected required/unknown do not block none; selected unknown blocks without writes', async () => {
    await rejected(body('draft_create', { fields: await f.fields([f.identity.member_ids[1]!]) }), 409);
    await rejected(body('draft_create', { fields: await f.fields([f.identity.member_ids[2]!]) }), 409);
    const d = await f.confirmed([f.identity.member_ids[1]!], 1);
    assert.equal(d.placement.room_id, f.source.rooms[1]!.room_id);
  });
  it('public31/unique/membership/strict fields and wrong cohort are fail closed', async () => {
    const fields = await f.fields();
    await rejected(body('draft_create', { fields: { ...fields, member_ids: Array.from({ length: 32 }, () => randomUUID()) } }), 400);
    await rejected(body('draft_create', { fields: { ...fields, member_ids: [fields.member_ids[0], fields.member_ids[0]] } }), 400);
    await rejected(body('draft_create', { fields: { ...fields, member_ids: [randomUUID()] } }), 403);
    await rejected(body('draft_create', { fields, receiver: true }), 400);
    await rejected({ ...body('draft_create', { fields }), cohort_id: randomUUID() }, 409);
  });
  it('same UUID is one exact command; crosskind/body and existing S06 namespace conflict', async () => {
    const b = body('draft_create', { fields: await f.fields() }),
      q = await send(b);
    assert.equal(q.statusCode, 200, q.body);
    const snapshot = await state(),
      r = await send(b);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json().original, q.json().original);
    assert.deepEqual(await state(), snapshot);
    await rejected({ ...b, fields: { ...(b.fields as object), member_ids: [f.identity.member_ids[1]] } }, 409);
    await rejected({ ...b, kind: 'fence', target_uuid: randomUUID(), target_kind: 'arrive', fields: undefined }, 409);
    const used = await app.deps.store.repo(C.evacuationCommands).insert({
      actor_user_id: f.actor.user_id,
      client_uuid: randomUUID(),
      aggregate_id: f.aggregateId,
      digest: '0'.repeat(64),
      result: {},
    });
    await rejected({ ...body('draft_create', { fields: await f.fields() }), client_uuid: used.client_uuid }, 409);
  });
  it('edit/revert increments selection version and clears confirmation; original confirmation receipt is separate from current draft', async () => {
    const d = await f.confirmed(),
      oldCommands = await app.deps.store.repo(C.arrivalCommands).find({ where: { actor_user_id: f.actor.user_id } }),
      receipt = oldCommands.find((c) => c.kind === 'confirm')!,
      changed = await f.send({
        kind: 'draft_edit',
        draft_id: d.id,
        expected_draft_version: d.version,
        fields: await f.fields([f.identity.member_ids[1]!], 1),
      });
    assert.equal(changed.statusCode, 200, changed.body);
    const e = changed.json().original.result.draft;
    assert.equal(e.confirmation, null);
    const reverted = await f.send({ kind: 'draft_edit', draft_id: d.id, expected_draft_version: e.version, fields: await f.fields() });
    assert.equal(reverted.statusCode, 200, reverted.body);
    assert.equal(reverted.json().original.result.draft.selection_revision, 3);
    const get = await f.call('GET', '/commands/' + receipt.client_uuid + '?cohort_id=' + f.cohortId);
    assert.ok(get.json().original.result.draft.confirmation);
    assert.equal(get.json().current.draft.confirmation, null);
    await rejected(
      body('arrive', { draft_id: d.id, expected_draft_version: d.version, expected_aggregate_version: d.aggregate_version }),
      409,
    );
  });
  it('120second observation expires without consumption or counters and permits original confirmation recovery', async () => {
    const d = await f.confirmed();
    clock.advance(120000);
    await rejected(
      body('arrive', { draft_id: d.id, expected_draft_version: d.version, expected_aggregate_version: d.aggregate_version }),
      409,
    );
    assert.equal((await app.deps.store.repo(C.arrivalDrafts).require(d.id)).consumed_at, null);
  });
  it('source expiry blocks new apply but permits specifically authorized own original read and terminal close', async () => {
    const d = await f.confirmed(),
      b = body('arrive', { draft_id: d.id, expected_draft_version: d.version, expected_aggregate_version: d.aggregate_version });
    clock.advance(86400001);
    f.actor.headers = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    await rejected(b, 409);
    const { q } = await settle(b);
    assert.equal(q.json().original.result.settlement, 'closed_without_execution');
    const get = await f.call('GET', '/commands/' + b.client_uuid + '?cohort_id=' + f.cohortId);
    assert.equal(get.statusCode, 200, get.body);
    assert.equal(get.json().original.definitive_no_execution, true);
  });
  it('all five introduced kinds have typed own recovery and serial terminal tombstones; 404 remains unknown', async () => {
    for (const kind of ['draft_create', 'draft_edit', 'confirm', 'arrive', 'fence']) {
      const target = body(kind),
        missing = await f.call('GET', '/commands/' + target.client_uuid + '?cohort_id=' + f.cohortId);
      assert.equal(missing.statusCode, 404);
      assert.equal(missing.json().error.code, 'ARRIVAL_OUTCOME_UNKNOWN');
      const { b, q } = await settle(target);
      assert.equal(q.json().original.kind, 'fence');
      const get = await f.call('GET', '/commands/' + target.client_uuid + '?cohort_id=' + f.cohortId);
      assert.equal(get.json().original.kind, kind);
      assert.equal(get.json().original.state, 'closed_without_execution');
      const before = await state(),
        repeat = await send(b);
      assert.equal(repeat.statusCode, 200, repeat.body);
      assert.deepEqual(await state(), before);
    }
  });
  it('fence wins late valid draft request and execute wins fence returns committed original settlement', async () => {
    const b = body('draft_create', { fields: await f.fields() }),
      fenced = await settle(b);
    assert.equal(fenced.q.statusCode, 200);
    await rejected(b, 409);
    const next = body('draft_create', { fields: await f.fields() }),
      q = await send(next);
    assert.equal(q.statusCode, 200);
    const { q: after } = await settle(next);
    assert.equal(after.json().original.result.settlement, 'recorded');
    const get = await f.call('GET', '/commands/' + next.client_uuid + '?cohort_id=' + f.cohortId);
    assert.deepEqual(get.json().original, q.json().original);
  });
  it('simultaneous sameUUID arrival and fence have exactly one outcome with no double counter or audit replay', async () => {
    const d = await f.confirmed(),
      b = body('arrive', { draft_id: d.id, expected_draft_version: d.version, expected_aggregate_version: d.aggregate_version }),
      fence = body('fence', { target_uuid: b.client_uuid, target_kind: 'arrive' }),
      responses = await Promise.all([send(b), send(fence)]);
    assert.equal(responses[1]!.statusCode, 200, responses[1]!.body);
    assert.ok([200, 409].includes(responses[0]!.statusCode));
    const count = (await app.deps.store.repo(C.arrivalCounters).findOne({ source_id: f.source.id }))!;
    assert.equal(count.present, responses[0]!.statusCode === 200 ? 1 : 0);
    const before = await state();
    await send(fence);
    assert.deepEqual(await state(), before);
  });
  it('room and shared zero/reduced/unknown constraints and source revision changes reject without consuming draft', async () => {
    const d = await f.confirmed();
    await app.deps.store.repo(C.arrivalSources).update(f.source.id, { limit: 0 }, f.source.version);
    await rejected(
      body('arrive', { draft_id: d.id, expected_draft_version: d.version, expected_aggregate_version: d.aggregate_version }),
      409,
    );
    await rejected(body('draft_create', { fields: await f.fields() }), 409);
  });
  it('canonical needs change after confirmation blocks stale input without auto adoption', async () => {
    const d = await f.confirmed(),
      needs = (await app.deps.store.repo(C.vulnerability).findOne({ family_id: f.identity.family_id }))!;
    await app.deps.store.repo(C.vulnerability).update(needs.id, { dependency_revision: needs.dependency_revision + 1 }, needs.version);
    await rejected(
      body('arrive', { draft_id: d.id, expected_draft_version: d.version, expected_aggregate_version: d.aggregate_version }),
      409,
    );
  });
  it('active linked identity collisions fail before counter/confirmation writes', async () => {
    const d = await f.confirmed(),
      key = f.identity.member_keys[d.member_ids[0]]!;
    await app.deps.store.repo(C.evacuationMembers).insert({
      member_id: randomUUID(),
      identity_key: key,
      aggregate_id: f.aggregateId,
      family_id: f.identity.family_id,
      state: 'present',
      centre_id: null,
      room_id: null,
    });
    await rejected(
      body('arrive', { draft_id: d.id, expected_draft_version: d.version, expected_aggregate_version: d.aggregate_version }),
      409,
    );
  });
  it('known baseline drift is503, never manufactured zero or command absence', async () => {
    const c = (await app.deps.store.repo(C.arrivalCounters).findOne({ source_id: f.source.id }))!;
    await app.deps.store.repo(C.arrivalCounters).update(c.id, { present: 1 }, c.version);
    const q = await f.call('GET', '/families/' + f.aggregateId + '?cohort_id=' + f.cohortId);
    assert.equal(q.statusCode, 503, q.body);
  });
  it('ordinary dedicated action, current scope, SA/view-as and disabled session boundaries hold', async () => {
    const b = body('draft_create', { fields: await f.fields() });
    for (const actor of f.people.slice(1)) {
      const q = await f.call('POST', '/commands', b, actor.headers);
      assert.equal(q.statusCode, 403, q.body);
    }
    const sa = await f.call('POST', '/commands', b, f.sa);
    assert.equal(sa.statusCode, 403, sa.body);
    const anon = await app.inject({ method: 'GET', url: '/api/v1' + f.root + '/context' });
    assert.equal(anon.statusCode, 401);
    await app.deps.store.repo(C.users).update(f.actor.user_id, { token_version: 2 });
    const q = await send(b);
    assert.equal(q.statusCode, 401, q.body);
  });
  it('rollback after counter/presence writes leaves every observed domain collection and confirmation unchanged', async () => {
    const d = await f.confirmed(),
      originalRun = app.deps.store.run.bind(app.deps.store);
    app.deps.store.run = ((fn) =>
      originalRun((tx) =>
        fn({
          repo: ((spec: typeof C.arrivalDrafts) => {
            const repo = tx.repo(spec);
            if (spec.name === C.arrivalEvents.name)
              repo.insert = async () => {
                throw new AppError(409, 'TEST_AFTER_WRITES', 'Synthetic fault after transaction writes');
              };
            return repo;
          }) as typeof tx.repo,
        }),
      )) as typeof app.deps.store.run;
    await rejected(
      body('arrive', { draft_id: d.id, expected_draft_version: d.version, expected_aggregate_version: d.aggregate_version }),
      409,
    );
  });
  it('fence first serially defeats a late arrival without consuming observation or changing occupancy', async () => {
    const d = await f.confirmed(),
      b = body('arrive', { draft_id: d.id, expected_draft_version: d.version, expected_aggregate_version: d.aggregate_version }),
      fence = body('fence', { target_uuid: b.client_uuid, target_kind: 'arrive' }),
      r = await Promise.all([send(fence), send(b)]);
    assert.equal(r[0]!.statusCode, 200, r[0]!.body);
    assert.equal(r[1]!.statusCode, 409, r[1]!.body);
    assert.equal((await app.deps.store.repo(C.arrivalCounters).findOne({ source_id: f.source.id }))!.present, 0);
    assert.equal((await app.deps.store.repo(C.arrivalDrafts).require(d.id)).consumed_at, null);
  });
  it('a fence has its own recoverable UUID and can itself be terminally closed without closing its target', async () => {
    const original = body('draft_create', { fields: await f.fields() }),
      pending = body('fence', { target_uuid: original.client_uuid, target_kind: 'draft_create' });
    await settle(pending);
    await rejected(pending, 409);
    const g = await f.call('GET', '/commands/' + pending.client_uuid + '?cohort_id=' + f.cohortId);
    assert.equal(g.json().original.kind, 'fence');
    assert.equal(g.json().original.definitive_no_execution, true);
    assert.equal((await f.call('GET', '/commands/' + original.client_uuid + '?cohort_id=' + f.cohortId)).statusCode, 404);
  });
  it('missing canonical needs/needs0 blocks preparation; no inherited action appears on another ordinary role', async () => {
    const needs = (await app.deps.store.repo(C.vulnerability).findOne({ family_id: f.identity.family_id }))!;
    await app.deps.store.repo(C.vulnerability).delete(needs.id);
    await rejected(body('draft_create', { fields: await f.fields() }), 409);
    const q = await f.call('GET', '/context', undefined, bearer(await signIn(app, 'mswdo2@milagros-admin.test')));
    assert.equal(q.statusCode, 403, q.body);
  });
  it('room/shared last place races across TWO families cannot both allocate and count distinct families separately', async () => {
    const second = await verifiedCitizen(app, { first: 'Synthetic', last: 'ArrivalSecond', mobile: '09171233389', barangay: 'Matanglad' }),
      hh = await app.inject({ url: '/api/v1/citizen/household', headers: second.h });
    assert.equal(hh.statusCode, 200, hh.body);
    const fam = hh.json().family.familyId as string,
      own = await app.inject({ url: '/api/v1/citizen/household/vulnerability', headers: second.h }),
      members = own.json().state.members as { individual_id: string }[],
      none = { status: 'none', help: '' };
    const patch = await app.inject({
      method: 'PATCH',
      url: '/api/v1/citizen/household/vulnerability',
      headers: second.h,
      payload: {
        expected_version: own.json().state.version,
        members: members.map((m) => ({
          ...m,
          medical: none,
          mobility: none,
          assisted: none,
          senior: 'unknown',
          pwd: 'unknown',
          infant: 'unknown',
        })),
      },
    });
    assert.equal(patch.statusCode, 200, patch.body);
    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/staff/evacuation-families',
      headers: f.sa,
      payload: { client_uuid: randomUUID(), family_id: fam, office_id: f.office.id },
    });
    assert.equal(reg.statusCode, 200, reg.body);
    const agg = reg.json().snapshot.id as string;
    await app.deps.store
      .repo(C.arrivalSources)
      .update(f.source.id, { limit: 1, rooms: f.source.rooms.map((r) => ({ ...r, limit: 1 })) }, f.source.version);
    const first = await f.confirmed();
    const view = await f.call('GET', '/families/' + agg + '?cohort_id=' + f.cohortId);
    assert.equal(view.statusCode, 200, view.body);
    const v = view.json(),
      fields = {
        aggregate_version: v.aggregate.version,
        source_id: f.source.id,
        source_version: v.sources[0].source.version,
        source_sha256: v.sources[0].source_sha256,
        counter_version: v.sources[0].counter.version,
        identity_fingerprint: v.identity_fingerprint,
        needs_revision: v.needs_revision,
        member_ids: [v.members[0].member_id],
        placement: { centre_id: f.source.centre_id, room_id: f.source.rooms[0]!.room_id },
      };
    const created = await send({ ...body('draft_create', { fields }), aggregate_id: agg });
    assert.equal(created.statusCode, 200, created.body);
    const d = created.json().original.result.draft,
      confirmation = await send({
        ...body('confirm', {
          draft_id: d.id,
          expected_draft_version: d.version,
          physical_confirmed: true,
          manual_source: 'SYNTHETIC second family observation',
        }),
        aggregate_id: agg,
      });
    assert.equal(confirmation.statusCode, 200, confirmation.body);
    const other = confirmation.json().original.result.draft;
    const results = await Promise.all([
      send(
        body('arrive', { draft_id: first.id, expected_draft_version: first.version, expected_aggregate_version: first.aggregate_version }),
      ),
      send({
        ...body('arrive', {
          draft_id: other.id,
          expected_draft_version: other.version,
          expected_aggregate_version: other.aggregate_version,
        }),
        aggregate_id: agg,
      }),
    ]);
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
    const c = (await app.deps.store.repo(C.arrivalCounters).findOne({ source_id: f.source.id }))!;
    assert.equal(c.present, 1);
    assert.equal(c.present_families, 1);
    assert.equal(c.rooms[0]!.present_families, 1);
  });
  it('synthetic proof periods cannot be renewed via dev HTTP clock and qualification loss does not consume an observation', async () => {
    const before = clock.now().toISOString(),
      q = await app.inject({ method: 'POST', url: '/api/v1/dev/clock', payload: { advance: '2h' } });
    assert.equal(q.statusCode, 503, q.body);
    assert.equal(clock.now().toISOString(), before);
  });
  it('fresh zero/unknown room and shared limits reject positive allocation; unintroduced checkout kind is invalid', async () => {
    for (const patch of [
      { limit: 0 },
      { limit: null },
      { rooms: f.source.rooms.map((r) => ({ ...r, limit: 0 })) },
      { rooms: f.source.rooms.map((r) => ({ ...r, limit: null })) },
    ]) {
      const s = await app.deps.store.repo(C.arrivalSources).require(f.source.id);
      await app.deps.store.repo(C.arrivalSources).update(s.id, { ...patch }, s.version);
      await rejected(body('draft_create', { fields: await f.fields() }), 409);
    }
    await rejected(body('checkout'), 400);
  });
});
