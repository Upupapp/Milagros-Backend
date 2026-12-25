import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { copyRegisteredFamilies, evacuationFixture, SyntheticEvacuationAuthority, syntheticCentres } from '../evacuation-fixtures.ts';
import { ensureVulnerability } from '../../src/modules/residents/vulnerability.ts';
import { safeEvacuationExport } from '../../src/modules/evacuees/service.ts';
import { createDeps } from '../../src/container.ts';

describe('BE-S06 HTTP, atomic commands and own-family projection', () => {
  let app: FastifyInstance;
  let clock: ManualClock;
  let authority: SyntheticEvacuationAuthority;
  let f: Awaited<ReturnType<typeof evacuationFixture>>;
  beforeEach(async () => {
    clock = new ManualClock('2026-10-16T00:00:00.000Z');
    authority = new SyntheticEvacuationAuthority(clock);
    app = await buildDemoApp({}, { clock, evacuationAuthority: authority });
    f = await evacuationFixture(app);
  });
  afterEach(() => app.close());
  it('a registered family whose account has no app sign-in can still arrive at a centre and check out', async () => {
    const account = await app.deps.store.repo(C.residentAccounts).require(f.identity.owner_account_id);
    await app.deps.store.repo(C.residentAccounts).update(account.id, { user_id: null });
    await f.arriveAll();
    const leave = await f.draft('departure', f.identity.member_ids, null);
    const row = await f.current();
    const out = await f.call('POST', f.path + '/checkout', f.sa, {
      client_uuid: randomUUID(),
      expected_version: row.version,
      draft_id: leave.id,
      centre_versions: await f.versions(),
    });
    assert.equal(out.statusCode, 200, out.body);
  });
  it('registry and identity lookup are not arrival; default authority is unavailable without side effects', async () => {
    assert.equal(f.registered.snapshot.state.stays.length, 0);
    const lookup = await f.call('GET', `/staff/evacuation-family-identities/${f.identity.family_id}?office_id=${f.office.id}`, f.sa);
    assert.equal(lookup.statusCode, 200, lookup.body);
    assert.equal(lookup.json().arrival_confirmed, false);
    const { UnavailableEvacuationAuthority } = await import('../../src/ports/evacuation-authority.ts');
    app.deps.evacuationAuthority = new UnavailableEvacuationAuthority();
    const d = await f.draft('arrival');
    const row = await f.current();
    const count = await app.deps.store.repo(C.evacuationCommands).count();
    const r = await f.call('POST', f.path + '/arrive', f.sa, {
      client_uuid: randomUUID(),
      expected_version: row.version,
      draft_id: d.id,
      centre_versions: await f.versions(),
    });
    assert.equal(r.statusCode, 503, r.body);
    assert.equal((await f.current()).version, row.version);
    assert.equal(await app.deps.store.repo(C.evacuationCommands).count(), count);
    assert.equal((await app.deps.store.repo(C.evacuationDrafts).require(d.id)).consumed_at, null);
    assert.equal(await app.deps.store.repo(C.evacuationMembers).count(), 0);
    assert.equal((await app.deps.store.repo(syntheticCentres).require(f.a.id)).present, 0);
  });
  it('UUID replay preserves original snapshot, current read advances, changed payload conflicts without new audit', async () => {
    const d = await f.draft('arrival');
    const body = { client_uuid: randomUUID(), expected_version: 1, draft_id: d.id, centre_versions: await f.versions() };
    const first = await f.call('POST', f.path + '/arrive', f.sa, body);
    assert.equal(first.statusCode, 200, first.body);
    const audit = await app.deps.store.repo(C.auditLog).count();
    const retry = await f.call('POST', f.path + '/arrive', f.sa, body);
    assert.equal(retry.statusCode, 200, retry.body);
    assert.deepEqual(retry.json().snapshot, first.json().snapshot);
    assert.equal(await app.deps.store.repo(C.auditLog).count(), audit);
    const conflict = await f.call('POST', f.path + '/arrive', f.sa, { ...body, expected_version: 2 });
    assert.equal(conflict.statusCode, 409, conflict.body);
    assert.equal(conflict.json().error.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal((await app.deps.store.repo(syntheticCentres).require(f.a.id)).present, 3);
  });
  it('durable selection edit/revert clears confirmation and old source changes cannot revive it', async () => {
    const d = await f.draft('arrival');
    const fields = {
      purpose: d.purpose,
      member_ids: [f.identity.member_ids[0]],
      placement: d.placement,
      transfer_id: null,
      destination: d.destination,
      follow_up: d.follow_up,
    };
    const edit = await f.call('PUT', '/staff/evacuation-drafts/' + d.id, f.sa, {
      client_uuid: randomUUID(),
      expected_version: d.version,
      fields,
    });
    assert.equal(edit.statusCode, 200, edit.body);
    assert.equal(edit.json().confirmation, null);
    const reverted = await f.call('PUT', '/staff/evacuation-drafts/' + d.id, f.sa, {
      client_uuid: randomUUID(),
      expected_version: edit.json().version,
      fields: { ...fields, member_ids: d.member_ids },
    });
    assert.equal(reverted.statusCode, 200, reverted.body);
    assert.equal(reverted.json().confirmation, null);
    assert.equal(reverted.json().selection_revision, 3);
    const operate = await f.call('POST', f.path + '/arrive', f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      draft_id: d.id,
      centre_versions: await f.versions(),
    });
    assert.equal(operate.statusCode, 409, operate.body);
    const household = await app.deps.store.repo(C.households).require(f.identity.household_id);
    await app.deps.store
      .repo(C.households)
      .update(household.id, { info: { ...household.info, complete_address: 'Synthetic changed address' } });
    const confirm = await f.call('POST', '/staff/evacuation-drafts/' + d.id + '/confirm', f.sa, {
      client_uuid: randomUUID(),
      expected_version: reverted.json().version,
      physical_confirmed: true,
      identity: { kind: 'manual', source: 'Synthetic' },
    });
    assert.equal(confirm.statusCode, 409, confirm.body);
    assert.equal(confirm.json().error.code, 'EVAC_SOURCE_CHANGED');
  });
  it('expiry and unavailable demo QR fail without creating attendance', async () => {
    const d = await f.draft('arrival');
    clock.advance(120000);
    const expired = await f.call('POST', f.path + '/arrive', f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      draft_id: d.id,
      centre_versions: await f.versions(),
    });
    assert.equal(expired.statusCode, 409, expired.body);
    assert.equal(expired.json().error.code, 'EVAC_CONFIRMATION_STALE');
    const qr = await f.call('POST', '/staff/evacuation-qr-lookup', f.sa, { office_id: f.office.id, token: 'unapproved-demo' });
    assert.equal(qr.statusCode, 503, qr.body);
  });
  it('fault after synthetic counter update rolls back counters, member rows, consumed draft, audit and ledger', async () => {
    const d = await f.draft('arrival');
    const count = await app.deps.store.repo(C.auditLog).count();
    const commands = await app.deps.store.repo(C.evacuationCommands).count();
    authority.failAfterWrite = true;
    const body = { client_uuid: randomUUID(), expected_version: 1, draft_id: d.id, centre_versions: await f.versions() };
    const failed = await f.call('POST', f.path + '/arrive', f.sa, body);
    assert.equal(failed.statusCode, 409, failed.body);
    assert.equal((await app.deps.store.repo(syntheticCentres).require(f.a.id)).present, 0);
    assert.equal((await f.current()).version, 1);
    assert.equal((await app.deps.store.repo(C.evacuationDrafts).require(d.id)).consumed_at, null);
    assert.equal(await app.deps.store.repo(C.auditLog).count(), count + 1, 'only the read audit of current() (item 16)');
    assert.equal(await app.deps.store.repo(C.evacuationCommands).count(), commands);
    assert.equal(await app.deps.store.repo(C.evacuationMembers).count(), 0);
    authority.failAfterWrite = false;
    const retry = await f.call('POST', f.path + '/arrive', f.sa, body);
    assert.equal(retry.statusCode, 200, retry.body);
  });
  it('competing arrivals allow one commit and identical simultaneous retries share one result', async () => {
    const d = await f.draft('arrival');
    const body = { client_uuid: randomUUID(), expected_version: 1, draft_id: d.id, centre_versions: await f.versions() };
    const responses = await Promise.all([
      f.call('POST', f.path + '/arrive', f.sa, body),
      f.call('POST', f.path + '/arrive', f.sa, body),
      f.call('POST', f.path + '/arrive', f.sa, { ...body, client_uuid: randomUUID() }),
    ]);
    assert.deepEqual(responses.map((r) => r.statusCode).sort(), [200, 200, 409]);
    assert.equal((await app.deps.store.repo(syntheticCentres).require(f.a.id)).present, 3);
    assert.equal(await app.deps.store.repo(C.evacuationMembers).count(), 3);
  });
  it('partial transfer reserve/depart/actual receive and checkout synchronize private owner reads and both counters', async () => {
    await f.arriveAll();
    const transferId = randomUUID();
    const ids = f.identity.member_ids.slice(0, 2);
    let row = await f.current();
    const reserved = await f.call('POST', f.path + '/transfers', f.sa, {
      client_uuid: randomUUID(),
      expected_version: row.version,
      transfer_id: transferId,
      member_ids: ids,
      destination: f.place(f.b),
      centre_versions: await f.versions(),
    });
    assert.equal(reserved.statusCode, 200, reserved.body);
    assert.equal((await app.deps.store.repo(syntheticCentres).require(f.a.id)).present, 3);
    assert.equal((await app.deps.store.repo(syntheticCentres).require(f.b.id)).reserved, 2);
    const depart = await f.draft('departure', ids, null, transferId);
    row = await f.current();
    const departed = await f.call('POST', f.path + '/depart', f.sa, {
      client_uuid: randomUUID(),
      expected_version: row.version,
      draft_id: depart.id,
      centre_versions: await f.versions(),
    });
    assert.equal(departed.statusCode, 200, departed.body);
    const transit = await f.call('GET', '/citizen/own-evacuation', f.citizen);
    assert.equal(transit.statusCode, 200, transit.body);
    assert.equal(transit.json().member_states.filter((s: { state: string }) => s.state === 'in_transit').length, 2);
    assert.equal((await app.deps.store.repo(syntheticCentres).require(f.a.id)).present, 1);
    assert.equal((await app.deps.store.repo(syntheticCentres).require(f.b.id)).present, 0);
    const receipt = await f.draft('receipt', ids, f.place(f.b), transferId);
    row = await f.current();
    const received = await f.call('POST', f.path + '/receive', f.sa, {
      client_uuid: randomUUID(),
      expected_version: row.version,
      draft_id: receipt.id,
      centre_versions: await f.versions(),
    });
    assert.equal(received.statusCode, 200, received.body);
    assert.equal((await app.deps.store.repo(syntheticCentres).require(f.b.id)).present, 2);
    assert.equal((await app.deps.store.repo(syntheticCentres).require(f.b.id)).reserved, 0);
    const leave = await f.draft('departure', [ids[0]!], null);
    row = await f.current();
    const out = await f.call('POST', f.path + '/checkout', f.sa, {
      client_uuid: randomUUID(),
      expected_version: row.version,
      draft_id: leave.id,
      centre_versions: await f.versions(),
    });
    assert.equal(out.statusCode, 200, out.body);
    const own = await f.call('GET', '/citizen/own-evacuation', f.citizen);
    assert.equal(own.json().member_states.filter((s: { state: string }) => s.state === 'departed').length, 1);
    assert.equal((await app.deps.store.repo(syntheticCentres).require(f.b.id)).present, 1);
    const history = await f.call('GET', f.path + '/history?limit=2', f.sa);
    assert.equal(history.statusCode, 200, history.body);
    assert.equal(history.json().items.length, 2);
    assert.ok(history.json().next_cursor);
  });
  it('provider/time/follow-up persists; own projection strips private needs/notes; request never grants occupancy', async () => {
    const body = {
      client_uuid: randomUUID(),
      expected_version: 1,
      fields: {
        kind: 'Synthetic assistance',
        provider: 'Synthetic team',
        occurred_at: clock.now().toISOString(),
        follow_up: 'Synthetic follow-up',
        citizen_summary: 'Synthetic own-family safe summary',
        private_note: 'Synthetic private staff note',
      },
    };
    const record = await f.call('POST', f.path + '/assistance', f.sa, body);
    assert.equal(record.statusCode, 200, record.body);
    assert.equal(record.json().relief_dependency, 'unavailable');
    const own = await f.call('GET', '/citizen/own-evacuation', f.citizen);
    assert.equal(own.statusCode, 200, own.body);
    assert.equal(own.body.includes('Synthetic private staff note'), false);
    assert.equal(own.body.includes('private_needs'), false);
    assert.equal(own.json().assistance.length, 1);
    const requestBody = { client_uuid: randomUUID(), request: 'Synthetic assistance request, no staff action' };
    const request = await f.call('POST', '/citizen/own-evacuation/assistance-requests', f.citizen, requestBody);
    assert.equal(request.statusCode, 200, request.body);
    assert.equal(
      (await f.call('POST', '/citizen/own-evacuation/assistance-requests', f.citizen, requestBody)).json().id,
      request.json().id,
    );
    assert.equal((await f.current()).state.stays.length, 0);
    const complete = await f.call('POST', `/staff/evacuation-assistance/${record.json().id}/complete`, f.sa, {
      client_uuid: randomUUID(),
      expected_version: record.json().version,
      source: 'Synthetic follow-up evidence',
    });
    assert.equal(complete.statusCode, 200, complete.body);
    assert.equal(complete.json().state, 'completed');
    assert.equal(await app.deps.store.repo(C.evacuationAssistanceHistory).count(), 2);
  });
  it('current actions, office/barangay scope, field permissions and UUID replay are rechecked after revocation', async () => {
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    assert.equal((await f.call('GET', f.path, viewer)).statusCode, 403);
    const grant = async (actions: string[], scope: 'lgu' | string[] = 'lgu') => {
      const r = await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
        scope,
        tabs: { sakuna: { subs: ['evacuee-monitoring'], items: { 'Evacuee monitoring': actions } } },
      });
      assert.equal(r.statusCode, 200, r.body);
    };
    await grant(['View', 'Register evacuees', 'Manage evacuation']);
    assert.equal((await f.call('GET', f.path, viewer)).statusCode, 403);
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
    const acl = await f.call('PUT', '/staff/evacuation-office-access/' + profile.id, f.sa, {
      expected_version: 0,
      office_ids: [f.office.id],
      receiving_centre_ids: [],
    });
    assert.equal(acl.statusCode, 200, acl.body);
    const read = await f.call('GET', f.path, viewer);
    assert.equal(read.statusCode, 200, read.body);
    assert.equal(read.json().private_needs, null);
    const body = {
      client_uuid: randomUUID(),
      expected_version: 1,
      fields: {
        purpose: 'arrival',
        member_ids: f.identity.member_ids,
        placement: f.place(f.a),
        transfer_id: null,
        destination: 'Synthetic',
        follow_up: 'Synthetic',
      },
    };
    const draft = await f.call('POST', f.path + '/drafts', viewer, body);
    assert.equal(draft.statusCode, 200, draft.body);
    await grant(['View']);
    assert.equal((await f.call('POST', f.path + '/drafts', viewer, body)).statusCode, 403);
    await grant(['View', 'Manage evacuation'], ['Tawad']);
    assert.equal((await f.call('GET', f.path, viewer)).statusCode, 403);
    assert.equal((await f.call('GET', '/staff/evacuation-families?limit=1', viewer)).json().items.length, 0);
    const citizen = await f.call('POST', f.path + '/drafts', f.citizen, body);
    assert.equal(citizen.statusCode, 403, citizen.body);
    const other = bearer(await signIn(app, 'nicanor.sarmiento@example.com'));
    const unrelated = await f.call('GET', '/citizen/own-evacuation', other);
    assert.equal(unrelated.body.includes(f.id), false);
  });
  it('synthetic capacity, current needs revision and readiness fail without consuming physical confirmation', async () => {
    await app.deps.store.repo(syntheticCentres).update(f.a.id, { capacity: 2 });
    const d = await f.draft('arrival');
    const send = async (draftId: string) =>
      f.call('POST', f.path + '/arrive', f.sa, {
        client_uuid: randomUUID(),
        expected_version: 1,
        draft_id: draftId,
        centre_versions: await f.versions(),
      });
    const capacity = await send(d.id);
    assert.equal(capacity.statusCode, 409, capacity.body);
    assert.equal(capacity.json().error.code, 'TEST_CAPACITY');
    const family = await app.deps.store.repo(C.families).require(f.identity.family_id);
    const needs = await ensureVulnerability(app.deps.store, family);
    await app.deps.store.repo(C.vulnerability).update(needs.id, {
      members: needs.members.map((m, i) => (i ? m : { ...m, mobility: { status: 'required', help: 'Synthetic mobility support' } })),
      dependency_revision: needs.dependency_revision + 1,
    });
    const stale = await send(d.id);
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().error.code, 'EVAC_SOURCE_CHANGED');
    await app.deps.store.repo(syntheticCentres).update(f.a.id, { capacity: 10, accessible: false });
    const fresh = await f.draft('arrival');
    const inaccessible = await send(fresh.id);
    assert.equal(inaccessible.statusCode, 409, inaccessible.body);
    assert.equal(inaccessible.json().error.code, 'TEST_READINESS');
    await app.deps.store.repo(syntheticCentres).update(f.a.id, { accessible: true, expires_at: clock.now().toISOString() });
    const expired = await send(fresh.id);
    assert.equal(expired.statusCode, 409, expired.body);
    assert.equal(expired.json().error.code, 'TEST_READINESS');
    assert.equal((await app.deps.store.repo(C.evacuationDrafts).require(fresh.id)).consumed_at, null);
  });
  it('actual destination actor needs receiving assignment; viewing-as cannot attest or receive', async () => {
    await f.arriveAll();
    const id = randomUUID();
    let row = await f.current();
    const reserved = await f.call('POST', f.path + '/transfers', f.sa, {
      client_uuid: randomUUID(),
      expected_version: row.version,
      transfer_id: id,
      member_ids: f.identity.member_ids,
      destination: f.place(f.b),
      centre_versions: await f.versions(),
    });
    assert.equal(reserved.statusCode, 200, reserved.body);
    const departure = await f.draft('departure', f.identity.member_ids, null, id);
    row = await f.current();
    assert.equal(
      (
        await f.call('POST', f.path + '/depart', f.sa, {
          client_uuid: randomUUID(),
          expected_version: row.version,
          draft_id: departure.id,
          centre_versions: await f.versions(),
        })
      ).statusCode,
      200,
    );
    const grant = await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['evacuee-monitoring'], items: { 'Evacuee monitoring': ['View', 'Receive evacuation'] } } },
    });
    assert.equal(grant.statusCode, 200, grant.body);
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
    let acl = await f.call('PUT', '/staff/evacuation-office-access/' + profile.id, f.sa, {
      expected_version: 0,
      office_ids: [f.office.id],
      receiving_centre_ids: [],
    });
    assert.equal(acl.statusCode, 200, acl.body);
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const receipt = await f.draft('receipt', f.identity.member_ids, f.place(f.b), id, viewer);
    row = await f.current();
    const body = { client_uuid: randomUUID(), expected_version: row.version, draft_id: receipt.id, centre_versions: await f.versions() };
    const denied = await f.call('POST', f.path + '/receive', viewer, body);
    assert.equal(denied.statusCode, 403, denied.body);
    assert.equal(denied.json().error.code, 'EVAC_RECEIVING_SCOPE');
    const impersonation = await f.call('POST', f.path + '/receive', { ...f.sa, 'x-view-as': 'viewer' }, body);
    assert.equal(impersonation.statusCode, 403, impersonation.body);
    acl = await f.call('PUT', '/staff/evacuation-office-access/' + profile.id, f.sa, {
      expected_version: acl.json().version,
      office_ids: [f.office.id],
      receiving_centre_ids: [f.b.id],
    });
    assert.equal(acl.statusCode, 200, acl.body);
    const received = await f.call('POST', f.path + '/receive', viewer, body);
    assert.equal(received.statusCode, 200, received.body);
    assert.equal(received.json().snapshot.state.transfers[0].receiver_user_id, profile.user_id);
  });
  it('private assistance history/export and citizen requests cannot expose other people or grant staff writes', async () => {
    const privateText = 'Synthetic private needs detail';
    const r = await f.call('POST', f.path + '/assistance', f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      fields: {
        kind: 'Synthetic',
        provider: 'Synthetic provider',
        occurred_at: clock.now().toISOString(),
        follow_up: 'Synthetic follow-up',
        citizen_summary: 'Safe synthetic summary',
        private_note: privateText,
      },
    });
    assert.equal(r.statusCode, 200, r.body);
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['evacuee-monitoring'], items: { 'Evacuee monitoring': ['View'] } } },
    });
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
    await f.call('PUT', '/staff/evacuation-office-access/' + profile.id, f.sa, {
      expected_version: 0,
      office_ids: [f.office.id],
      receiving_centre_ids: [],
    });
    const history = await f.call('GET', `/staff/evacuation-assistance/${r.json().id}/history`, viewer);
    assert.equal(history.statusCode, 200, history.body);
    assert.equal(history.body.includes(privateText), false);
    const exported = await safeEvacuationExport(app.deps.store, f.identity.owner_user_id);
    assert.equal(JSON.stringify(exported).includes(privateText), false);
    assert.equal(exported.assistance.length, 1);
    const other = (await app.deps.store.repo(C.residentAccounts).findOne({ email: 'nicanor.sarmiento@example.com' }))!;
    assert.equal((await safeEvacuationExport(app.deps.store, other.user_id!)).current, null);
    for (let i = 0; i < 3; i++)
      assert.equal(
        (
          await f.call('POST', '/citizen/own-evacuation/assistance-requests', f.citizen, {
            client_uuid: randomUUID(),
            request: 'Synthetic request ' + i,
          })
        ).statusCode,
        200,
      );
    assert.equal(
      (
        await f.call('POST', '/citizen/own-evacuation/assistance-requests', f.citizen, {
          client_uuid: randomUUID(),
          request: 'Synthetic rate-bound request',
        })
      ).statusCode,
      429,
    );
    const attempts = await f.call('POST', f.path + '/checkout', f.citizen, {
      client_uuid: randomUUID(),
      expected_version: 2,
      draft_id: randomUUID(),
      centre_versions: {},
    });
    assert.equal(attempts.statusCode, 403, attempts.body);
    const own = await f.call('GET', '/citizen/own-evacuation/history?limit=1', f.citizen);
    assert.equal(own.statusCode, 200, own.body);
    assert.equal(own.body.includes('actor_user_id'), false);
    assert.equal(own.body.includes(privateText), false);
    assert.equal(own.json().next_cursor, null, 'private staff events must be excluded before own-history pagination');
  });
  it('linked canonical person cannot be admitted twice through different family-member IDs; checkout releases that lock', async () => {
    const account = (await app.deps.store.repo(C.residentAccounts).findOne({ email: 'nicanor.sarmiento@example.com' }))!;
    const member = (await app.deps.store.repo(C.familyMembers).find({ where: { family_id: f.identity.family_id }, limit: 1 }))[0]!;
    await app.deps.store.repo(C.familyMembers).update(member.id, { linked_account_id: account.id });
    await f.arriveAll();
    await assert.rejects(
      app.deps.store.repo(C.familyMembers).delete(member.id),
      (e) => e instanceof Error && e.message.includes('Check out or reconcile'),
    );
    await assert.rejects(
      app.deps.store.repo(C.familyMembers).update(member.id, { linked_account_id: null }),
      (e) => e instanceof Error && e.message.includes('Check out or reconcile'),
    );
    const other = await evacuationFixture(app, account.email!, 'demo');
    const d = await other.draft('arrival', [other.identity.member_ids[0]!]);
    const send = async () =>
      other.call('POST', other.path + '/arrive', other.sa, {
        client_uuid: randomUUID(),
        expected_version: 1,
        draft_id: d.id,
        centre_versions: await other.versions(),
      });
    const duplicate = await send();
    assert.equal(duplicate.statusCode, 409, duplicate.body);
    assert.equal(duplicate.json().error.code, 'EVAC_ALREADY_ACTIVE');
    const leave = await f.draft('departure', [member.id], null);
    const out = await f.call('POST', f.path + '/checkout', f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.current()).version,
      draft_id: leave.id,
      centre_versions: await f.versions(),
    });
    assert.equal(out.statusCode, 200, out.body);
    const admitted = await send();
    assert.equal(admitted.statusCode, 200, admitted.body);
    assert.equal(admitted.json().snapshot.state.stays[0].member_id, other.identity.member_ids[0]);
    // The departed alias in the original family is historical; updating another member must not steal the active key.
    const next = await f.draft('departure', [f.identity.member_ids[0]!], null);
    const nextOut = await f.call('POST', f.path + '/checkout', f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.current()).version,
      draft_id: next.id,
      centre_versions: await f.versions(),
    });
    assert.equal(nextOut.statusCode, 200, nextOut.body);
    const active = await app.deps.store.repo(C.evacuationMembers).findOne({ identity_key: `account:${account.id}` });
    assert.equal(active?.aggregate_id, other.id);
    assert.equal(active?.state, 'present');
  });
  it('synthetic authority cannot be configured outside test and endpoints reject unauthenticated access', async () => {
    assert.throws(() => createDeps({ ...app.config, NODE_ENV: 'development' }, { evacuationAuthority: authority }), /test-only/);
    assert.equal((await f.call('GET', '/citizen/own-evacuation')).statusCode, 401);
    assert.equal((await f.call('GET', '/staff/evacuation-context')).statusCode, 401);
  });
  it('legacy identity deletes roll back while admitted, corrections remain possible, and checkout permits member removal', async () => {
    await f.arriveAll();
    const tx = app.deps.store;
    const code = (e: unknown) => e instanceof Error && e.message.includes('Check out or reconcile');
    await assert.rejects(tx.repo(C.individuals).delete(f.identity.member_ids[0]!), code);
    await assert.rejects(tx.repo(C.families).delete(f.identity.family_id), code);
    await assert.rejects(tx.repo(C.households).delete(f.identity.household_id), code);
    await assert.rejects(tx.repo(C.residentAccounts).delete(f.identity.owner_account_id), code);
    assert.ok(await tx.repo(C.families).get(f.identity.family_id));
    assert.equal((await tx.repo(syntheticCentres).require(f.a.id)).present, 3);
    const member = (await tx.repo(C.familyMembers).find({ where: { family_id: f.identity.family_id }, limit: 1 }))[0]!;
    await tx.repo(C.familyMembers).update(member.id, { full_name: 'Synthetic corrected member' });
    const denied = await f.call('DELETE', '/citizen/family-members/' + member.id, f.citizen);
    assert.equal(denied.statusCode, 409, denied.body);
    assert.equal(denied.json().error.code, 'EVAC_ACTIVE_IDENTITY');
    const d = await f.draft('departure', f.identity.member_ids, null);
    const out = await f.call('POST', f.path + '/checkout', f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.current()).version,
      draft_id: d.id,
      centre_versions: await f.versions(),
    });
    assert.equal(out.statusCode, 200, out.body);
    await tx.repo(C.familyMembers).delete(member.id);
    assert.equal(await tx.repo(C.familyMembers).get(member.id), null);
    assert.equal((await tx.repo(syntheticCentres).require(f.a.id)).present, 0);
  });
  it('historical centre scope is rechecked before detail, history, pagination and immutable UUID recovery', async () => {
    const tx = app.deps.store;
    const target = (await tx.repo(C.barangays).findOne({ name: 'Tawad' }))!;
    await tx.repo(syntheticCentres).update(f.b.id, { barangay_id: target.id });
    await f.arriveAll();
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const grant = async (scope: 'lgu' | string[]) => {
      const r = await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
        scope,
        tabs: { sakuna: { subs: ['evacuee-monitoring'], items: { 'Evacuee monitoring': ['View', 'Manage evacuation'] } } },
      });
      assert.equal(r.statusCode, 200, r.body);
    };
    await grant('lgu');
    const profile = (await tx.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
    const acl = await f.call('PUT', '/staff/evacuation-office-access/' + profile.id, f.sa, {
      expected_version: 0,
      office_ids: [f.office.id],
      receiving_centre_ids: [],
    });
    assert.equal(acl.statusCode, 200, acl.body);
    const transferId = randomUUID();
    const body = {
      client_uuid: randomUUID(),
      expected_version: (await f.current()).version,
      transfer_id: transferId,
      member_ids: f.identity.member_ids,
      destination: f.place(f.b),
      centre_versions: await f.versions(),
    };
    const first = await f.call('POST', f.path + '/transfers', viewer, body);
    assert.equal(first.statusCode, 200, first.body);
    const cancelled = await f.call('POST', f.path + '/cancel-transfer', f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.current()).version,
      transfer_id: transferId,
      centre_versions: await f.versions(),
    });
    assert.equal(cancelled.statusCode, 200, cancelled.body);
    const replay = await f.call('POST', f.path + '/transfers', viewer, body);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json().snapshot, first.json().snapshot);
    assert.equal(replay.json().current.aggregate.version, cancelled.json().snapshot.version);
    const home = await tx.repo(C.barangays).require(f.identity.barangay_id);
    await grant([home.name]);
    for (const suffix of ['', '/history', '/assistance']) {
      const read = await f.call('GET', f.path + suffix, viewer);
      assert.equal(read.statusCode, 403, read.body);
      assert.equal(read.body.includes(f.b.id), false);
    }
    const list = await f.call('GET', '/staff/evacuation-families?limit=1', viewer);
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(list.json().items.length, 0);
    assert.equal(list.json().next_cursor, null);
    const denied = await f.call('POST', f.path + '/transfers', viewer, body);
    assert.equal(denied.statusCode, 403, denied.body);
    assert.equal(denied.body.includes(f.b.id), false);
    await grant('lgu');
    const { UnavailableEvacuationAuthority } = await import('../../src/ports/evacuation-authority.ts');
    app.deps.evacuationAuthority = new UnavailableEvacuationAuthority();
    const unavailable = await f.call('GET', f.path, viewer);
    assert.equal(unavailable.statusCode, 503, unavailable.body);
    assert.equal(unavailable.body.includes(f.b.id), false);
    const own = await f.call('GET', '/citizen/own-evacuation', f.citizen);
    assert.equal(own.statusCode, 200, own.body);
  });

  // Edge check X3 (25 Dec 2026): the list read every registered family first and refused past 500, for good.
  it('the family list opens past 500 families: every page to the true end, and each filter before the page', async () => {
    await copyRegisteredFamilies(app, f.id, 510);
    type Page = { items: { aggregate: { id: string } }[]; next_cursor: string | null };
    const list = async (query: string, headers = f.sa) => {
      const r = await f.call('GET', '/staff/evacuation-families?' + query, headers);
      assert.equal(r.statusCode, 200, r.body);
      return r.json() as Page;
    };
    const first = await list('');
    assert.equal(first.items.length, 25, 'the default page is as before');
    const seen: string[] = [];
    let page = await list('limit=50');
    // Registered while the list is being read: it comes at the end, and nothing already read comes again.
    clock.advance(1000);
    await app.deps.store.repo(syntheticCentres).update(f.b.id, {
      barangay_id: (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!.id,
    });
    const late = (await copyRegisteredFamilies(app, f.id, 1, { last_name: 'Zaragosa', barangay: 'Tawad', centre: f.place(f.b) }))[0]!;
    for (;;) {
      seen.push(...page.items.map((i) => i.aggregate.id));
      if (!page.next_cursor) break;
      assert.equal(page.items.length, 50, 'a page before the last is full');
      page = await list('limit=50&cursor=' + encodeURIComponent(page.next_cursor));
    }
    assert.equal(seen.length, 512);
    assert.equal(new Set(seen).size, 512);
    assert.equal(seen.at(-1), late.id);

    const tawad = `barangay_id=${late.barangay_id}`;
    for (const filter of [
      `centre_id=${f.b.id}`,
      'barangay=Tawad',
      tawad,
      'status=inside',
      'q=' + encodeURIComponent('ZARAGÓSA'),
      `${tawad}&status=inside&q=zara`,
    ]) {
      const p = await list('limit=1&' + filter);
      assert.deepEqual([p.items.map((i) => i.aggregate.id), p.next_cursor], [[late.id], null], filter);
    }
    const waiting = await list('limit=50&status=none');
    assert.equal(waiting.items.length, 50);
    assert.ok(waiting.next_cursor);
    assert.deepEqual(await list(`centre_id=${f.a.id}`), { items: [], next_cursor: null });
    assert.deepEqual(await list('barangay=Tawad&status=left'), { items: [], next_cursor: null });
    for (const [filter, code] of [
      ['barangay=Nowhere', 'VALIDATION_FAILED'],
      ['q=z', 'VALIDATION_FAILED'],
      ['status=lost', 'VALIDATION_FAILED'],
      ['cursor=nope', 'INVALID_CURSOR'],
    ] as const) {
      const r = await f.call('GET', '/staff/evacuation-families?' + filter, f.sa);
      assert.deepEqual([r.statusCode, r.json().error.code], [400, code], filter);
    }

    // Someone limited to one barangay reads only its families, and may not ask for another one's.
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const granted = await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: ['Tawad'],
      tabs: { sakuna: { subs: ['evacuee-monitoring'], items: { 'Evacuee monitoring': ['View'] } } },
    });
    assert.equal(granted.statusCode, 200, granted.body);
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
    const acl = await f.call('PUT', '/staff/evacuation-office-access/' + profile.id, f.sa, {
      expected_version: 0,
      office_ids: [f.office.id],
      receiving_centre_ids: [],
    });
    assert.equal(acl.statusCode, 200, acl.body);
    const own = await list('limit=1', viewer);
    assert.deepEqual([own.items.map((i) => i.aggregate.id), own.next_cursor], [[late.id], null]);
    const home = await app.deps.store.repo(C.barangays).require(f.identity.barangay_id);
    const refused = await f.call('GET', '/staff/evacuation-families?barangay=' + encodeURIComponent(home.name), viewer);
    assert.deepEqual([refused.statusCode, refused.json().error.code], [403, 'OUT_OF_SCOPE']);
  });
  it('a family whose household record can not be read is marked in the list, and the others stay', async () => {
    const [mixed, blocked] = await copyRegisteredFamilies(app, f.id, 2);
    const tawad = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!;
    await app.deps.store.repo(C.households).update(mixed!.household_id, { barangay: tawad.name, barangay_id: tawad.id });
    await app.deps.store.repo(C.residentAccounts).update(blocked!.owner_account_id, { blocked: true });
    const r = await f.call('GET', '/staff/evacuation-families', f.sa);
    assert.equal(r.statusCode, 200, r.body);
    const items = new Map(
      (
        r.json().items as {
          aggregate: { id: string };
          display: { family_name: string; members: unknown[] };
          identity_current: boolean;
          private_needs: unknown;
          family_check?: { code: string; message: string };
        }[]
      ).map((i) => [i.aggregate.id, i]),
    );
    assert.equal(items.size, 3);
    assert.equal(items.get(f.id)!.family_check, undefined);
    assert.ok(items.get(f.id)!.display.members.length);
    for (const [row, code, status] of [
      [mixed!, 'EVAC_IDENTITY_INCONSISTENT', 409],
      [blocked!, 'EVAC_ACCOUNT_BLOCKED', 403],
    ] as const) {
      const item = items.get(row.id)!;
      assert.equal(item.family_check?.code, code);
      assert.ok(item.family_check?.message);
      assert.deepEqual([item.display.members, item.identity_current, item.private_needs], [[], false, null]);
      const open = await f.call('GET', '/staff/evacuation-families/' + row.id, f.sa);
      assert.deepEqual([open.statusCode, open.json().error.code], [status, code]);
    }
  });
  // Second reader, 25 Dec 2026: the family's name showed to a person who doesn't cover the barangay its account is in now.
  it('a family whose account moved to another barangay is marked only for a person who covers both', async () => {
    const [moved] = await copyRegisteredFamilies(app, f.id, 1, { last_name: 'Zaragosa', barangay: 'Tawad' });
    const [stays] = await copyRegisteredFamilies(app, f.id, 1, { last_name: 'Manalastas', barangay: 'Tawad' });
    const away = (await app.deps.store.repo(C.barangays).findOne({ name: 'Matanglad' }))!;
    await app.deps.store.repo(C.residentAccounts).update(moved!.owner_account_id, { barangay: away.name, barangay_id: away.id });

    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const cover = async (scope: string[]) => {
      const granted = await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
        scope,
        tabs: { sakuna: { subs: ['evacuee-monitoring'], items: { 'Evacuee monitoring': ['View'] } } },
      });
      assert.equal(granted.statusCode, 200, granted.body);
    };
    await cover(['Tawad']);
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
    const acl = await f.call('PUT', '/staff/evacuation-office-access/' + profile.id, f.sa, {
      expected_version: 0,
      office_ids: [f.office.id],
      receiving_centre_ids: [],
    });
    assert.equal(acl.statusCode, 200, acl.body);
    const list = async (query = '') => {
      const r = await f.call('GET', '/staff/evacuation-families' + query, viewer);
      assert.equal(r.statusCode, 200, r.body);
      return new Map(
        (r.json().items as { aggregate: { id: string }; family_check?: { code: string } }[]).map((i) => [
          i.aggregate.id,
          i.family_check?.code,
        ]),
      );
    };
    for (const query of ['', '?q=zaragosa', '?barangay=Tawad'])
      assert.deepEqual([...(await list(query))], query === '?q=zaragosa' ? [] : [[stays!.id, undefined]], query);
    // Covering Matanglad too also shows the family registered there from the start.
    await cover(['Tawad', 'Matanglad']);
    assert.deepEqual(
      await list(),
      new Map([
        [f.id, undefined],
        [moved!.id, 'EVAC_IDENTITY_INCONSISTENT'],
        [stays!.id, undefined],
      ]),
    );
  });
});
