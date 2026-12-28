import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp } from '../helpers.ts';
import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';
import { readinessFixture } from '../readiness-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { AppError } from '../../src/lib/errors.ts';
import type { RepositoryFactory } from '../../src/ports/repository.ts';
import { verifiedCitizen } from '../request-helpers.ts';
/** Audit rows, without the ones this test's own reads of the center page leave. */
async function auditedWrites(app: FastifyInstance) {
  const log = app.deps.store.repo(C.auditLog);
  return (await log.count()) - (await log.count({ entity: 'centre_readiness', action: 'centre_readiness.read' }));
}

describe('S06 versioned normal arrival-only commands and own-family compatibility', () => {
  let app: FastifyInstance, f: Awaited<ReturnType<typeof normalArrivalFixture>>, clock: ManualClock;
  beforeEach(async () => {
    clock = new ManualClock('2026-10-18T00:00:00Z');
    app = await buildDemoApp({}, { clock });
    f = await normalArrivalFixture(app, true);
  });
  afterEach(() => app.close());
  const counts = async () =>
    Promise.all([
      app.deps.store.repo(C.normalArrivalCommands).count(),
      app.deps.store.repo(C.evacuationHistory).count(),
      auditedWrites(app),
      app.deps.store.repo(C.evacuationMembers).count(),
    ]);
  it('independent own assistance preserves performed records and request recovery across normal arrival without private placement fields', async () => {
    const endpoint = '/citizen/own-evacuation/assistance';
    await f.grantOps(['View', 'Register evacuees', 'Manage evacuation', 'View evacuee needs', 'Record evacuee assistance']);
    const aid = await f.call('POST', '/staff/evacuation-families/' + f.aggregateId + '/assistance', f.operator, {
      client_uuid: randomUUID(),
      expected_version: 1,
      fields: {
        kind: 'SYNTHETIC support',
        provider: 'PRIVATE provider',
        occurred_at: '2026-10-17T00:00:00Z',
        follow_up: 'PRIVATE followup',
        citizen_summary: 'SYNTHETIC safe performed support',
        private_note: 'PRIVATE note',
      },
    });
    assert.equal(aid.statusCode, 200, aid.body);
    const reqId = randomUUID(),
      request = await f.call('POST', '/citizen/own-evacuation/assistance-requests', f.citizen, {
        client_uuid: reqId,
        request: 'SYNTHETIC support request',
      });
    assert.equal(request.statusCode, 200, request.body);
    const before = await f.call('GET', endpoint, f.citizen);
    assert.equal(before.statusCode, 200, before.body);
    assert.equal(before.json().assistance[0].id, aid.json().id);
    assert.match(String(before.headers['cache-control']), /(^|, )no-store($|,)/);
    await f.arrive();
    assert.equal((await f.call('GET', '/citizen/own-evacuation', f.citizen)).statusCode, 426);
    assert.equal((await f.call('GET', '/citizen/own-evacuation/history', f.citizen)).statusCode, 426);
    const after = await f.call('GET', endpoint, f.citizen);
    assert.equal(after.statusCode, 200, after.body);
    assert.deepEqual(after.json().assistance, before.json().assistance);
    assert.deepEqual(Object.keys(after.json()).sort(), ['assistance', 'family_id', 'freshness', 'server_time', 'version']);
    assert.deepEqual(Object.keys(after.json().assistance[0]).sort(), [
      'id',
      'kind',
      'occurred_at',
      'relief_dependency',
      'state',
      'summary',
    ]);
    assert.equal(after.body.includes('PRIVATE'), false);
    assert.equal((await f.call('GET', '/citizen/own-evacuation/assistance-requests', f.citizen)).json().items[0].id, request.json().id);
    assert.equal(
      (await f.call('GET', '/citizen/own-evacuation/assistance-commands/' + reqId, f.citizen)).json().result_id,
      request.json().id,
    );
    await app.deps.store.run(async (tx) => {
      const c = await tx.repo(C.readinessCounters).findOne({ centre_id: f.id });
      assert(c);
      await tx.repo(C.readinessCounters).delete(c.id);
    });
    assert.equal((await f.call('GET', endpoint, f.citizen)).statusCode, 200);
    assert.equal((await app.inject({ url: '/api/v1' + endpoint })).statusCode, 401);
    assert.equal((await f.call('GET', endpoint, f.operator)).statusCode, 403);
    await f.call('POST', '/auth/sign-out', f.citizen, {});
    assert.equal((await f.call('GET', endpoint, f.citizen)).statusCode, 401);
  });
  it('independent assistance fails closed on ownership and household drift', async () => {
    const endpoint = '/citizen/own-evacuation/assistance',
      repo = app.deps.store.repo(C.evacuationFamilies);
    let row = await repo.require(f.aggregateId);
    row = await repo.update(row.id, { household_id: randomUUID() }, row.version);
    assert.equal((await f.call('GET', endpoint, f.citizen)).statusCode, 404);
    row = await repo.update(row.id, { household_id: f.registered.current.aggregate.household_id }, row.version);
    await repo.update(row.id, { owner_user_id: randomUUID() }, row.version);
    assert.equal((await f.call('GET', endpoint, f.citizen)).statusCode, 404);
  });
  it('independent assistance returns explicit incomplete failure on overflow and rejects blocked or token-revoked owners', async () => {
    const endpoint = '/citizen/own-evacuation/assistance',
      row = await app.deps.store.repo(C.evacuationFamilies).require(f.aggregateId);
    await app.deps.store.run(async (tx) => {
      for (let i = 0; i < 501; i++)
        await tx.repo(C.evacuationAssistance).insert({
          aggregate_id: row.id,
          actor_user_id: row.owner_user_id!,
          kind: 'SYNTHETIC aid',
          provider: 'PRIVATE',
          occurred_at: '2026-10-17T00:00:00Z',
          follow_up: '',
          citizen_summary: 'SYNTHETIC safe',
          private_note: 'PRIVATE',
          state: 'completed',
          completion_source: null,
          relief_dependency: 'unavailable',
        });
    });
    const overflow = await f.call('GET', endpoint, f.citizen);
    assert.equal(overflow.statusCode, 503, overflow.body);
    assert.equal(overflow.json().error.code, 'EVAC_ASSISTANCE_INCOMPLETE');
    assert.equal(overflow.body.includes('SYNTHETIC safe'), false);
    const accounts = app.deps.store.repo(C.residentAccounts);
    let account = await accounts.require(row.owner_account_id);
    account = await accounts.update(account.id, { blocked: true }, account.version);
    assert.equal((await f.call('GET', endpoint, f.citizen)).statusCode, 403);
    await accounts.update(account.id, { blocked: false }, account.version);
    const users = app.deps.store.repo(C.users),
      user = await users.require(row.owner_user_id!);
    await users.update(user.id, { token_version: user.token_version + 1 }, user.version);
    assert.equal((await f.call('GET', endpoint, f.citizen)).statusCode, 401);
  });
  it('independent assistance empty and unregistered results contain no physical-state inference', async () => {
    const endpoint = '/citizen/own-evacuation/assistance';
    let r = await f.call('GET', endpoint, f.citizen);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json().assistance, []);
    assert.equal(r.json().version, 1);
    await app.deps.store.repo(C.evacuationFamilies).delete(f.aggregateId);
    r = await f.call('GET', endpoint, f.citizen);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().version, 0);
    assert.deepEqual(r.json().assistance, []);
    assert.equal(r.json().family_id, f.familyId);
    assert.equal('member_states' in r.json(), false);
    assert.equal('admission_dependency' in r.json(), false);
  });
  it('normal API selected subset uses real source/needs, commits rolling counter, and citizen sees complete partial roster with safe labels', async () => {
    const before = await f.call('GET', '/citizen/own-evacuation/arrival-status?contract=S06-OWN-ARRIVAL-1', f.citizen);
    assert.equal(before.statusCode, 200, before.body);
    assert.equal(before.json().members.length, 3);
    assert.equal(
      before
        .json()
        .members.every((m: { record_present: boolean; recorded_state: unknown }) => !m.record_present && m.recorded_state === null),
      true,
    );
    const approved = (await f.read()).declaration!,
      arrived = await f.arrive();
    assert.equal(arrived.outcome.original.selection?.member_ids.length, 1);
    assert.equal(arrived.outcome.current.aggregate.state.stays.length, 1);
    assert.equal(arrived.outcome.original.counter_results[0]?.counter_version, 2);
    assert.equal(arrived.outcome.original.counter_results[0]?.opening_generation, 1);
    assert.deepEqual((await f.read()).declaration, approved);
    assert.equal((await f.read()).applicability.available, true);
    const own = await f.call('GET', '/citizen/own-evacuation/arrival-status?contract=S06-OWN-ARRIVAL-1', f.citizen);
    assert.equal(own.statusCode, 200, own.body);
    assert.equal(own.json().canonical_member_count, 3);
    assert.equal(own.json().membership_complete, true);
    assert.equal(own.json().members.filter((m: { recorded_state: string }) => m.recorded_state === 'present').length, 1);
    assert.equal(own.json().history[0].member_ids.length, 1);
    assert.equal(own.json().history[0].centre.label, f.profile.name);
    for (const word of ['room_id', 'manual_source', 'confirmation', 'identity_key', 'medical', 'staff', 'manager'])
      assert.equal(own.body.includes('"' + word + '"'), false);
    const legacy = await f.call('GET', '/citizen/own-evacuation', f.citizen);
    assert.equal(legacy.statusCode, 426, legacy.body);
    assert.equal(legacy.json().error.code, 'EVAC_CLIENT_UPDATE_REQUIRED');
    assert.equal((await f.call('GET', '/citizen/own-evacuation/history', f.citizen)).statusCode, 426);
  });
  it('same family second person/same room adds no family, another room adds room-family only', async () => {
    await f.arrive([f.memberIds[0]!]);
    await f.arrive([f.memberIds[1]!]);
    let c = (await f.read()).counter!;
    assert.equal(c.counts.present, 2);
    assert.equal(c.counts.present_families, 1);
    assert.equal(c.counts.rooms.find((r) => r.room_id === f.inventory.rooms[0]!.id)?.present_families, 1);
    await f.arrive([f.memberIds[2]!], f.id, f.room2!);
    c = (await f.read()).counter!;
    assert.equal(c.counts.present, 3);
    assert.equal(c.counts.present_families, 1);
    assert.deepEqual(
      c.counts.rooms.map((r) => r.present_families),
      [1, 1],
    );
    assert.equal(c.version, 4);
    assert.equal(c.generation, 1);
  });
  /** Saves every member's needs the way the check-in page does, through the staff route. */
  async function saveNeeds(medical: { status: string; help: string }) {
    let r = await f.call('GET', '/staff/families/' + f.familyId + '/vulnerability', f.sa);
    const needs = r.json().state;
    r = await f.call('PATCH', '/staff/families/' + f.familyId + '/vulnerability', f.sa, {
      expected_version: needs.version,
      members: needs.members.map((m: object) => ({ ...m, medical })),
      source: 'SYNTHETIC needs asked at check-in',
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  it('saving needs while some of a family is inside does not stop the rest from being checked in (16 Dec 2026)', async () => {
    await f.arrive([f.memberIds[0]!]);
    const before = (await f.read()).counter!;
    await saveNeeds({ status: 'required', help: 'SYNTHETIC daily medicine' });
    const between = await f.read();
    assert.equal(between.applicability.available, true, JSON.stringify(between.applicability));
    assert.deepEqual(between.counter, before);
    assert.notEqual(between.basis!.population_hash, before.population_hash);
    await f.arrive([f.memberIds[1]!]);
    const after = await f.read();
    assert.equal(after.counter!.counts.present, 2);
    assert.equal(after.applicability.available, true);
    // Someone inside whose needs aren't recorded is said, and the center stays open (decided 26 Dec 2026).
    await saveNeeds({ status: 'unknown', help: '' });
    const open = (await f.read()).applicability;
    assert.deepEqual([open.available, open.reasons, open.attention], [true, [], ['PERSON_NEEDS_UNKNOWN']]);
  });
  it('the team picker says who cannot see the families inside, and refuses to name them (16 Dec 2026)', async () => {
    const url = '/staff/centre-readiness/' + f.id + '/team',
      team = async () => (await f.call('GET', url, f.sa)).json(),
      sees = (t: { candidates: { person_id: string; sees_inside: boolean }[] }, id: string) =>
        t.candidates.find((c) => c.person_id === id)?.sees_inside;
    const empty = await team();
    assert.equal(sees(empty, 'viewer'), true);
    assert.equal(sees(empty, 'editor1'), true, 'an empty center asks for nothing');
    await f.arrive([f.memberIds[0]!]);
    const t = await team();
    assert.equal(sees(t, 'viewer'), true);
    assert.equal(sees(t, 'sa'), true);
    assert.equal(sees(t, 'editor1'), false, 'no evacuation office');
    assert.equal(t.approvers.find((p: { person_id: string }) => p.person_id === 'mswdo2').sees_inside, false);
    const put = await f.call('PUT', url, f.sa, {
      client_uuid: randomUUID(),
      expected_revision: t.revision,
      manager_person_id: 'mswdo2',
      approver_person_id: 'mdrrmo-head',
    });
    assert.equal(put.statusCode, 422, put.body);
    assert.equal(put.json().error.code, 'READINESS_PERSON_ACCESS');
    // B17, 26 Dec 2026: it leads to the page that gives the office, by the names in the menu.
    assert.match(
      put.json().error.message,
      /can’t see every family recorded at this center.+ Give them that office first: Access control › Admin users › .+ › Offices › Evacuees\.$/,
    );
  });
  it('a count that does not describe the people placed there still stops arrivals; an older count is matched as before', async () => {
    await f.arrive([f.memberIds[0]!]);
    const repo = app.deps.store.repo(C.readinessCounters),
      saved = (await repo.findOne({ centre_id: f.id }))!,
      reasons = async () => (await f.read()).applicability.reasons;
    let row = await repo.update(saved.id, { placement_hash: 'a'.repeat(64) }, saved.version);
    assert.deepEqual(await reasons(), ['CANONICAL_COUNTER_RECONCILIATION_REQUIRED']);
    row = await repo.update(row.id, { placement_hash: saved.placement_hash, counts: { ...saved.counts, present: 2 } }, row.version);
    assert.deepEqual(await reasons(), ['CANONICAL_COUNTER_RECONCILIATION_REQUIRED']);
    await repo.update(row.id, { placement_hash: undefined, counts: saved.counts }, row.version);
    assert.deepEqual(await reasons(), []);
    await saveNeeds({ status: 'required', help: 'SYNTHETIC daily medicine' });
    assert.deepEqual(await reasons(), ['CANONICAL_COUNTER_RECONCILIATION_REQUIRED']);
  });
  it('split family other-centre hash refresh is atomic even with unchanged previous-centre count', async () => {
    await f.arrive([f.memberIds[0]!]);
    const a = (await f.read()).counter!;
    const b = await readinessFixture(app);
    await b.save();
    await b.submit();
    await b.decide();
    await f.grantOps();
    const arrived = await f.arrive([f.memberIds[1]!], b.id, b.inventory.rooms[0]!.id);
    assert.equal(arrived.outcome.original.counter_results.length, 2);
    const after = (await f.read()).counter!;
    assert.equal(after.version, a.version + 1);
    assert.equal(after.generation, a.generation);
    assert.deepEqual(after.counts, a.counts);
    assert.notEqual(after.population_hash, a.population_hash);
    assert.equal((await f.read()).applicability.available, true);
    assert.equal((await b.read()).applicability.available, true);
  });
  it('draft save and attestation are not arrival, immutable original selection survives later draft edit', async () => {
    const draft = await f.draft(),
      confirmed = await f.confirm(draft),
      counter = (await f.read()).counter!;
    assert.equal(counter.counts.present, 0);
    assert.equal(await app.deps.store.repo(C.evacuationMembers).count(), 0);
    const selected = await f.selected([f.memberIds[1]!]),
      edit = {
        ...f.key(),
        aggregate_id: f.aggregateId,
        expected_version: 1,
        draft_id: draft.outcome.original.draft_id,
        expected_draft_version: confirmed.outcome.original.draft_version,
        selection: selected,
      };
    const r = await f.call('POST', f.root + '/drafts', f.operator, edit);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().current.drafts[0].confirmation, null);
    const recovered = await f.call('GET', f.root + '/commands/' + draft.body.client_uuid, f.operator);
    assert.equal(recovered.statusCode, 200, recovered.body);
    assert.deepEqual(recovered.json().original, draft.outcome.original);
    assert.deepEqual(recovered.json().original.selection.member_ids, [f.memberIds[0]]);
    assert.deepEqual(recovered.json().current.drafts[0].member_ids, [f.memberIds[1]]);
    const stale = await f.call('POST', f.root + '/arrivals', f.operator, await f.arrivalBody(confirmed));
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal((await f.read()).counter?.version, counter.version);
  });
  it('exact confirmation replacement and expiry cannot silently execute; fresh reconfirmation is deliberate', async () => {
    const d = await f.draft(),
      c = await f.confirm(d),
      old = await f.arrivalBody(c);
    const newer = await f.call('POST', f.root + '/confirmations', f.operator, {
      ...c.body,
      ...f.key(),
      expected_draft_version: c.outcome.original.draft_version,
    });
    assert.equal(newer.statusCode, 200, newer.body);
    assert.equal((await f.call('POST', f.root + '/arrivals', f.operator, old)).statusCode, 409);
    clock.advance(120001);
    const expired = {
      ...old,
      ...f.key(),
      expected_draft_version: newer.json().original.draft_version,
      confirmation_id: newer.json().original.confirmation_id,
    };
    const r = await f.call('POST', f.root + '/arrivals', f.operator, expired);
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.code, 'EVAC_CONFIRMATION_STALE');
    assert.equal((await f.read()).counter?.counts.present, 0);
  });
  it('known first-dispatch strict400/fine403/version409 include invocation rejection; uncertain GET404/denied recovery never does', async () => {
    const d = await f.draft(),
      before = await counts();
    const malformed = { ...d.body, ...f.key(), expected_version: 0 };
    const bad = await f.call('POST', f.root + '/drafts', f.operator, malformed);
    assert.equal(bad.statusCode, 400, bad.body);
    assert.ok(bad.json().error.details?.rejection, bad.body);
    assert.equal(bad.json().error.details.rejection.invocation, 'rejected_no_commit');
    assert.equal(bad.json().error.details.rejection.original_uuid, 'not_resolved_by_this_proof');
    assert.deepEqual(await counts(), before);
    await f.grantOps(['View', 'View evacuee needs']);
    const denied = await f.call('POST', f.root + '/drafts', f.operator, { ...d.body, ...f.key() });
    assert.equal(denied.statusCode, 403, denied.body);
    assert.equal(denied.json().error.details.rejection.first_dispatch_only, true);
    const recovery = await f.call('GET', f.root + '/commands/' + d.body.client_uuid, f.operator);
    assert.equal(recovery.statusCode, 403, recovery.body);
    assert.equal(recovery.json().error.details?.rejection, undefined);
    await f.grantOps();
    const missing = await f.call('GET', f.root + '/commands/' + randomUUID(), f.operator);
    assert.equal(missing.statusCode, 404, missing.body);
    assert.equal(missing.json().error.details?.rejection, undefined);
    const stale = await f.call('POST', f.root + '/drafts', f.operator, { ...d.body, ...f.key(), expected_version: 99 });
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().error.details.rejection.invocation, 'rejected_no_commit');
  });
  it('same UUID replay gives original and fresh current without side effects; changed body conflicts with no false rejection proof', async () => {
    const d = await f.draft(),
      before = await counts();
    const replay = await f.call('POST', f.root + '/drafts', f.operator, d.body);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json().original, d.outcome.original);
    assert.deepEqual(await counts(), before);
    const mismatch = await f.call('POST', f.root + '/drafts', f.operator, { ...d.body, attempt_id: randomUUID() });
    assert.equal(mismatch.statusCode, 409, mismatch.body);
    assert.equal(mismatch.json().error.details?.rejection, undefined);
  });
  it('source/counter/needs drift requires deliberate draft review, never old attestation reuse', async () => {
    const d = await f.draft(),
      c = await f.confirm(d),
      needs = (await app.deps.store.repo(C.vulnerability).findOne({ family_id: f.familyId }))!;
    await app.deps.store.repo(C.vulnerability).update(needs.id, { dependency_revision: needs.dependency_revision + 1 }, needs.version);
    const before = await counts(),
      r = await f.call('POST', f.root + '/arrivals', f.operator, await f.arrivalBody(c));
    assert.equal(r.statusCode, 409, r.body);
    assert.deepEqual(await counts(), before);
    assert.equal((await f.read()).counter?.version, 1);
  });
  it('post-counter fault rolls back canonical state, projections/index, counter, draft consumption, history and both command ledgers', async () => {
    const d = await f.draft(),
      c = await f.confirm(d),
      body = await f.arrivalBody(c),
      before = await counts(),
      oldCounter = (await f.read()).counter!,
      store = app.deps.store,
      run = store.run.bind(store);
    store.run = (fn) =>
      run(async (tx) => {
        const wrapped: RepositoryFactory = {
          repo: (spec) => {
            const repo = tx.repo(spec);
            return spec.name === C.normalArrivalCommands.name
              ? new Proxy(repo, {
                  get(target, key) {
                    if (key === 'insert')
                      return async () => {
                        throw new AppError(409, 'TEST_NORMAL_POST_COUNTER', 'Synthetic post-counter failure');
                      };
                    const value = Reflect.get(target, key);
                    return typeof value === 'function' ? value.bind(target) : value;
                  },
                })
              : repo;
          },
        };
        return fn(wrapped);
      });
    try {
      const r = await f.call('POST', f.root + '/arrivals', f.operator, body);
      assert.equal(r.statusCode, 409, r.body);
      assert.equal(r.json().error.code, 'TEST_NORMAL_POST_COUNTER');
    } finally {
      store.run = run;
    }
    assert.deepEqual(await counts(), before);
    assert.deepEqual((await f.read()).counter, oldCounter);
    assert.equal((await f.current()).aggregate.version, 1);
    assert.equal((await app.deps.store.repo(C.evacuationDrafts).require(body.draft_id)).consumed_at, null);
    assert.equal(await app.deps.store.repo(C.evacuationCentreRefs).count(), 0);
  });
  it('concurrent identical selection/different UUID chooses one complete arrival and one rejected loser', async () => {
    const d = await f.draft(),
      c = await f.confirm(d),
      body = await f.arrivalBody(c),
      out = await Promise.all([body, { ...body, ...f.key() }].map((b) => f.call('POST', f.root + '/arrivals', f.operator, b)));
    assert.deepEqual(out.map((r) => r.statusCode).sort(), [200, 409]);
    assert.equal((await f.read()).counter?.version, 2);
    assert.equal(await app.deps.store.repo(C.evacuationMembers).count(), 1);
  });
  it('ordinary assigned operator needs no readiness-manager or receiving-centre designation; downstream still unavailable', async () => {
    await f.assign('viewer', false, false, 1);
    const a = await f.arrive();
    assert.equal(a.outcome.current.aggregate.state.stays[0]?.state, 'present');
    const r = await f.call('POST', '/staff/evacuation-families/' + f.aggregateId + '/transfers', f.operator, {
      client_uuid: randomUUID(),
      expected_version: 2,
      transfer_id: randomUUID(),
      member_ids: [f.memberIds[0]],
      destination: { centre_id: randomUUID(), room_id: randomUUID() },
      centre_versions: {},
    });
    assert.ok([409, 503].includes(r.statusCode), r.body);
    assert.equal((await f.current()).aggregate.state.transfers.length, 0);
  });
  it('two independent canonical families competing for last capacity never overbook or partially consume the losing draft', async () => {
    await f.save({ ...f.material, centre_limit: 1, opening: { ...f.material.opening, intent: 'preserve' } });
    await f.submit();
    await f.decide();
    const who = await verifiedCitizen(app, { first: 'CapacityOther', last: 'Normal', mobile: '09172223344', barangay: 'Matanglad' }),
      other = await normalArrivalFixture(app, false, who.email, 'Sample-Pass1');
    await f.grantOps();
    const a = await f.confirm(await f.draft()),
      b = await other.confirm(await other.draft([other.memberIds[0]!], f.id, f.inventory.rooms[0]!.id)),
      aBody = await f.arrivalBody(a),
      bBody = await other.arrivalBody(b);
    const out = await Promise.all([
      f.call('POST', f.root + '/arrivals', f.operator, aBody),
      other.call('POST', other.root + '/arrivals', other.operator, bBody),
    ]);
    assert.deepEqual(out.map((r) => r.statusCode).sort(), [200, 409]);
    const counter = (await f.read()).counter!;
    assert.equal(counter.counts.present, 1);
    assert.equal(counter.counts.present_families, 1);
    assert.equal(counter.version, 2);
    const loser = out[0]!.statusCode === 409 ? aBody : bBody;
    assert.equal((await app.deps.store.repo(C.evacuationDrafts).require(loser.draft_id)).consumed_at, null);
  });
  it('unknown selected needs remain unavailable, and support requirements cannot be overridden by body booleans', async () => {
    let r = await f.call('GET', '/staff/families/' + f.familyId + '/vulnerability', f.sa);
    const needs = r.json().state;
    r = await f.call('PATCH', '/staff/families/' + f.familyId + '/vulnerability', f.sa, {
      expected_version: needs.version,
      members: needs.members.map((m: { individual_id: string }) => ({ ...m, medical: { status: 'unknown', help: '' } })),
      source: 'SYNTHETIC unresolved needs',
    });
    assert.equal(r.statusCode, 200, r.body);
    let opts = await f.call('GET', f.root + '/aggregates/' + f.aggregateId + '/options?member_ids=' + f.memberIds[0], f.operator);
    assert.equal(opts.statusCode, 200, opts.body);
    assert.ok(
      opts
        .json()
        .items.find((c: { centre_id: string }) => c.centre_id === f.id)
        .rooms[0].reasons.includes('ARRIVAL_NEEDS_UNKNOWN'),
    );
    const next = r.json().state;
    r = await f.call('PATCH', '/staff/families/' + f.familyId + '/vulnerability', f.sa, {
      expected_version: next.version,
      members: next.members.map((m: { individual_id: string }) => ({
        ...m,
        medical: { status: 'none', help: '' },
        mobility: { status: 'required', help: 'SYNTHETIC accessible support' },
      })),
      source: 'SYNTHETIC reviewed needs',
    });
    assert.equal(r.statusCode, 200, r.body);
    await f.save({
      ...f.material,
      rooms: f.material.rooms.map((room) => ({ ...room, accessible: 'no' as const, assisted: 'no' as const })),
      opening: { ...f.material.opening, intent: 'preserve' },
    });
    await f.submit();
    await f.decide();
    opts = await f.call('GET', f.root + '/aggregates/' + f.aggregateId + '/options?member_ids=' + f.memberIds[0], f.operator);
    assert.ok(
      opts
        .json()
        .items.find((c: { centre_id: string }) => c.centre_id === f.id)
        .rooms[0].reasons.includes('ARRIVAL_SUPPORT'),
    );
    assert.equal((await f.read()).counter?.counts.present, 0);
  });
  it('material replacement under preserved counter still invalidates exact reviewed arrival source', async () => {
    const c = await f.confirm(await f.draft()),
      body = await f.arrivalBody(c);
    await f.save({ ...f.material, source_revision: 'SYNTHETIC changed source', opening: { ...f.material.opening, intent: 'preserve' } });
    await f.submit();
    await f.decide();
    assert.equal((await f.read()).counter?.version, 1);
    const r = await f.call('POST', f.root + '/arrivals', f.operator, body);
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.code, 'ARRIVAL_SELECTION_CHANGED');
    assert.equal((await f.current()).aggregate.state.stays.length, 0);
  });
  it('current/historical barangay and office permissions are checked before options and original recovery', async () => {
    const d = await f.draft();
    await f.grantOps(undefined, [f.bars[1]!.name]);
    assert.equal((await f.call('GET', f.root + '/commands/' + d.body.client_uuid, f.operator)).statusCode, 403);
    await f.grantOps();
    const acl = (await app.deps.store.repo(C.evacuationAccess).findOne({ person_id: 'viewer' }))!;
    await app.deps.store.repo(C.evacuationAccess).update(acl.id, { office_ids: [] }, acl.version);
    assert.equal((await f.call('GET', f.root + '/aggregates/' + f.aggregateId, f.operator)).statusCode, 403);
  });
  it('linked canonical identity corruption and already-active selection cannot become another arrival', async () => {
    await f.arrive([f.memberIds[0]!]);
    let r = await f.call('GET', f.root + '/aggregates/' + f.aggregateId + '/options?member_ids=' + f.memberIds[0], f.operator);
    assert.ok(
      r
        .json()
        .items.find((c: { centre_id: string }) => c.centre_id === f.id)
        .rooms[0].reasons.includes('EVAC_ALREADY_ACTIVE'),
    );
    const member = await app.deps.store.repo(C.familyMembers).require(f.memberIds[1]!),
      family = await app.deps.store.repo(C.families).require(f.familyId);
    await app.deps.store.repo(C.familyMembers).update(member.id, { linked_account_id: family.owner_account_id }, member.version);
    r = await f.call('GET', f.root + '/aggregates/' + f.aggregateId + '/options?member_ids=' + f.memberIds[1], f.operator);
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.code, 'EVAC_IDENTITY_INCONSISTENT');
    assert.equal((await app.deps.store.repo(C.readinessCounters).findOne({ centre_id: f.id }))?.counts.present, 1);
  });
  it('context is arrival-only, wrong version/anonymous/staff citizen reads fail closed; legacy assistance route still works', async () => {
    let r = await f.call('GET', f.root + '/context', f.operator);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().operations.arrive, true);
    assert.equal(r.json().operations.transfer, false);
    assert.equal(r.json().source_checked, false);
    assert.equal((await f.call('GET', f.root + '/context')).statusCode, 401);
    assert.equal((await f.call('GET', '/citizen/own-evacuation/arrival-status?contract=unknown', f.citizen)).statusCode, 400);
    assert.equal((await f.call('GET', '/citizen/own-evacuation/arrival-status?contract=S06-OWN-ARRIVAL-1', f.operator)).statusCode, 403);
    await f.arrive();
    r = await f.call('POST', '/citizen/own-evacuation/assistance-requests', f.citizen, {
      client_uuid: randomUUID(),
      request: 'SYNTHETIC own independent followup',
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().state, 'requested');
  });
  it('old unclassified command never becomes typed success; view-as write and revoked-session recovery remain denied', async () => {
    const selected = await f.selected(),
      uuid = randomUUID(),
      legacy = await f.call('POST', '/staff/evacuation-families/' + f.aggregateId + '/drafts', f.operator, {
        client_uuid: uuid,
        expected_version: 1,
        fields: {
          purpose: 'arrival',
          member_ids: selected.member_ids,
          placement: selected.placement,
          transfer_id: null,
          destination: '',
          follow_up: '',
        },
      });
    assert.equal(legacy.statusCode, 200, legacy.body);
    assert.equal((await f.call('GET', f.root + '/commands/' + uuid, f.operator)).statusCode, 404);
    const b = {
        ...f.key(),
        client_uuid: uuid,
        aggregate_id: f.aggregateId,
        expected_version: 1,
        draft_id: null,
        expected_draft_version: 0,
        selection: selected,
      },
      conflict = await f.call('POST', f.root + '/drafts', f.operator, b);
    assert.equal(conflict.statusCode, 409, conflict.body);
    assert.equal(conflict.json().error.code, 'ARRIVAL_LEGACY_COMMAND');
    assert.equal(conflict.json().error.details?.rejection, undefined);
    assert.equal((await f.call('POST', f.root + '/drafts', { ...f.sa, 'x-view-as': 'viewer' }, { ...b, ...f.key() })).statusCode, 403);
    const d = await f.draft();
    assert.equal((await f.call('POST', '/auth/sign-out', f.operator, {})).statusCode, 200);
    const denied = await f.call('GET', f.root + '/commands/' + d.body.client_uuid, f.operator);
    assert.equal(denied.statusCode, 401, denied.body);
    assert.equal(denied.json().error.details?.rejection, undefined);
  });
  it('external legacy edit is reported as a conflict without rewriting immutable original or stranding known receipt recovery', async () => {
    const d = await f.draft(),
      original = d.outcome.original;
    const edited = await f.call('PUT', '/staff/evacuation-drafts/' + original.draft_id, f.operator, {
      client_uuid: randomUUID(),
      expected_version: original.draft_version,
      fields: {
        purpose: 'arrival',
        member_ids: [f.memberIds[1]],
        placement: original.selection!.placement,
        transfer_id: null,
        destination: '',
        follow_up: '',
      },
    });
    assert.equal(edited.statusCode, 200, edited.body);
    const recovered = await f.call('GET', f.root + '/commands/' + d.body.client_uuid, f.operator);
    assert.equal(recovered.statusCode, 200, recovered.body);
    assert.deepEqual(recovered.json().original, original);
    assert.equal(recovered.json().current.drafts.length, 0);
    assert.equal(recovered.json().current.draft_conflicts[0].reason, 'EXTERNAL_CHANGE');
  });
  it('sourced expiry and independently advanced rolling counter reject old confirmation without generation reset or partial writes', async () => {
    await f.save({
      ...f.material,
      expires: new Date(clock.now().getTime() + 60000).toISOString(),
      opening: { ...f.material.opening, intent: 'preserve' },
    });
    await f.submit();
    await f.decide();
    const c = await f.confirm(await f.draft()),
      counter = (await f.read()).counter!;
    await app.deps.store.repo(C.readinessCounters).update(counter.id, { counts: counter.counts }, counter.version);
    assert.equal((await f.read()).applicability.available, true);
    let r = await f.call('POST', f.root + '/arrivals', f.operator, await f.arrivalBody(c));
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.code, 'ARRIVAL_SELECTION_CHANGED');
    clock.advance(60001);
    r = await f.call('GET', f.root + '/aggregates/' + f.aggregateId + '/options?member_ids=' + f.memberIds[0], f.operator);
    assert.equal(r.statusCode, 200, r.body);
    const option = r.json().items.find((c: { centre_id: string }) => c.centre_id === f.id);
    assert.equal(option.available, false);
    assert.equal(option.counts, null);
    assert.equal(option.rooms[0].present, null);
    assert.ok(option.reasons.includes('ARRIVAL_UNAVAILABLE'));
    assert.equal((await app.deps.store.repo(C.readinessCounters).require(counter.id)).generation, 1);
    assert.equal(await app.deps.store.repo(C.evacuationMembers).count(), 0);
  });
  it('disposable corrupted owner/family/history bindings fail closed instead of exposing a mixed own-family projection', async () => {
    await f.arrive();
    let row = await app.deps.store.repo(C.evacuationFamilies).require(f.aggregateId);
    await app.deps.store.repo(C.evacuationFamilies).update(row.id, { owner_user_id: randomUUID() }, row.version);
    assert.equal((await f.call('GET', '/citizen/own-evacuation/arrival-status?contract=S06-OWN-ARRIVAL-1', f.citizen)).statusCode, 404);
    assert.equal((await f.call('GET', f.root + '/aggregates/' + f.aggregateId, f.operator)).statusCode, 409);
    const changed = await app.deps.store.repo(C.evacuationFamilies).require(row.id);
    row = await app.deps.store.repo(C.evacuationFamilies).update(row.id, { owner_user_id: row.owner_user_id }, changed.version);
    const event = (await app.deps.store.repo(C.evacuationHistory).find({ where: { aggregate_id: row.id, action: 'arrive' } }))[0]!;
    await app.deps.store
      .repo(C.evacuationHistory)
      .update(event.id, { snapshot: { ...event.snapshot, owner_user_id: randomUUID() } }, event.version);
    assert.equal((await f.call('GET', '/citizen/own-evacuation/arrival-status?contract=S06-OWN-ARRIVAL-1', f.citizen)).statusCode, 403);
  });
  it('lost readiness counter disables new admission without erasing authorized recorded placement or own history', async () => {
    const a = await f.arrive(),
      counter = (await f.read()).counter!;
    await app.deps.store.repo(C.readinessCounters).delete(counter.id);
    const current = await f.current();
    assert.equal(current.aggregate.state.stays[0]?.state, 'present');
    assert.equal(current.authority.available, false);
    assert.ok(current.authority.reasons.includes('ARRIVAL_APPROVAL_REQUIRED'));
    const own = await f.call('GET', '/citizen/own-evacuation/arrival-status?contract=S06-OWN-ARRIVAL-1', f.citizen);
    assert.equal(own.statusCode, 200, own.body);
    assert.equal(own.json().history.length, 1);
    const receipt = await f.call('GET', f.root + '/commands/' + a.body.client_uuid, f.operator);
    assert.equal(receipt.statusCode, 200, receipt.body);
    assert.deepEqual(receipt.json().original, a.outcome.original);
  });
});
