import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { AppError } from '../../src/lib/errors.ts';
import type { RepositoryFactory } from '../../src/ports/repository.ts';
import { bearer, buildDemoApp, PERLITA, signIn } from '../helpers.ts';
import { coordinationFixture } from '../coordination-fixtures.ts';
import { LGU_HOTLINES, seedLguHotlines } from '../../src/modules/coordination/seed.ts';

describe('BE-S10 managed canonical contact lifecycle, privacy and explicit scope', () => {
  let app: FastifyInstance;
  let clock: ManualClock;
  let f: Awaited<ReturnType<typeof coordinationFixture>>;
  beforeEach(async () => {
    clock = new ManualClock('2026-10-16T05:30:00Z');
    app = await buildDemoApp({}, { clock });
    f = await coordinationFixture(app);
  });
  afterEach(() => app.close());
  it('the context names the offices and disaster events a person may choose: their assigned ones, else every one', async () => {
    const all = (await f.call('GET', '/staff/coordination-context', f.sa)).json();
    const office = all.choices.offices.find((o: { id: string }) => o.id === f.office.id);
    assert.equal(office?.name, f.office.name);
    assert.ok(all.choices.offices.length > 1);
    assert.ok(Array.isArray(all.choices.events));
    await f.grant(['View', 'Edit coordination contacts']);
    await f.assign();
    const mine = await f.call('GET', '/staff/coordination-context', f.viewer);
    assert.equal(mine.statusCode, 200, mine.body);
    assert.deepEqual(
      mine.json().choices.offices.map((o: { id: string }) => o.id),
      [f.office.id],
    );
  });
  it('proposal is not public; verification and publication are separate, allowlisted and server-leased', async () => {
    assert.equal((await f.call('GET', '/coordination-contacts')).json().availability, 'unavailable');
    assert.equal((await f.call('GET', '/coordination-contacts/' + f.id)).statusCode, 404);
    await f.verify();
    assert.equal((await f.call('GET', '/coordination-contacts/' + f.id)).statusCode, 404);
    await f.publish();
    const pub = await f.call('GET', '/coordination-contacts/' + f.id);
    assert.equal(pub.statusCode, 200, pub.body);
    assert.match(pub.headers['cache-control'] as string, /no-store/);
    const p = pub.json();
    assert.equal(p.phone, f.data.phone);
    assert.equal(p.dial_requires_fresh_detail, true);
    assert.equal(p.availability, 'unknown');
    assert.equal(Date.parse(p.valid_until) - Date.parse(p.server_time), 30000);
    for (const key of [
      'private_note',
      'private_location',
      'source_evidence',
      'verified_by',
      'published_by',
      'office_id',
      'centre_ids',
      'event_ids',
      'actor_user_id',
    ])
      assert.equal(key in p, false);
    for (const text of [f.data.private_note, f.data.private_location, f.data.source_evidence]) assert.equal(pub.body.includes(text), false);
    const citizen = await f.call('GET', '/coordination-contacts/' + f.id, bearer(await signIn(app, PERLITA)));
    assert.equal(citizen.statusCode, 200, citizen.body);
    assert.deepEqual(citizen.json(), p);
  });
  it('expiry is exclusive; material edits/reverts, renewal and revocation cannot restore old publication', async () => {
    const published = await f.publish();
    clock.advance(3600000);
    assert.equal((await f.call('GET', '/coordination-contacts/' + f.id)).statusCode, 404);
    clock.advance(-3600000);
    const change = await f.call('PATCH', f.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.raw()).version,
      data: { ...f.data, name: 'Synthetic edited' },
    });
    assert.equal(change.statusCode, 200, change.body);
    const revert = await f.call('PATCH', f.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.raw()).version,
      data: f.data,
    });
    assert.equal(revert.statusCode, 200, revert.body);
    assert.equal((await f.raw()).coordination!.content_revision, 3);
    assert.equal((await f.call('GET', '/coordination-contacts/' + f.id)).statusCode, 404);
    await f.publish();
    clock.advance(1000);
    const renew = await f.call('POST', f.path + '/verify', f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.raw()).version,
      attested: true,
      checked_at: clock.now().toISOString(),
      expires_at: f.until,
      evidence: 'Synthetic renewal',
    });
    assert.equal(renew.statusCode, 200, renew.body);
    assert.equal((await f.raw()).coordination!.publication, null);
    await f.call('POST', f.path + '/publish', f.sa, { client_uuid: randomUUID(), expected_version: (await f.raw()).version });
    const revoke = await f.call('POST', f.path + '/revoke', f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.raw()).version,
      reason: 'Synthetic revocation',
    });
    assert.equal(revoke.statusCode, 200, revoke.body);
    const replay = await f.call('POST', f.path + '/publish', f.sa, published.body);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json(), published.receipt);
    assert.equal((await f.call('GET', '/coordination-contacts/' + f.id)).statusCode, 404);
  });
  it('availability has independent provenance and expiry; does not certify a successful call or alter contact applicability', async () => {
    await f.publish();
    const before = await f.raw();
    const r = await f.call('POST', f.path + '/availability', f.sa, {
      client_uuid: randomUUID(),
      expected_version: before.version,
      availability: {
        value: 'reported_available',
        source_evidence: 'Synthetic shift report',
        checked_at: f.at,
        expires_at: new Date(clock.now().getTime() + 1000).toISOString(),
      },
    });
    assert.equal(r.statusCode, 200, r.body);
    const pub = (await f.call('GET', '/coordination-contacts/' + f.id)).json();
    assert.equal(pub.availability, 'reported_available');
    assert.equal(pub.content_revision, before.coordination!.content_revision);
    clock.advance(1000);
    const stale = await f.call('GET', '/coordination-contacts/' + f.id);
    assert.equal(stale.statusCode, 200, stale.body);
    assert.equal(stale.json().availability, 'unknown');
    assert.equal(stale.json().availability_checked_at, null);
    const fresh = await f.call('POST', f.path + '/availability', f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.raw()).version,
      availability: {
        value: 'reported_available',
        source_evidence: 'Synthetic fresh shift report',
        checked_at: clock.now().toISOString(),
        expires_at: f.until,
      },
    });
    assert.equal(fresh.statusCode, 200, fresh.body);
    const changed = await f.call('PATCH', f.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.raw()).version,
      data: { ...f.data, phone: '+999555000001' },
    });
    assert.equal(changed.statusCode, 200, changed.body);
    assert.equal((await f.raw()).coordination!.availability.value, 'unknown', 'old availability cannot transfer to a changed channel');
  });
  it('live test E6.4 (24 Dec 2026): a contact with no phone number cannot be marked Working; Not working still saves', async () => {
    const edited = await f.call('PATCH', f.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.raw()).version,
      data: { ...f.data, phone: null },
    });
    assert.equal(edited.statusCode, 200, edited.body);
    const report = async (value: 'reported_available' | 'reported_unavailable') =>
      f.call('POST', f.path + '/availability', f.sa, {
        client_uuid: randomUUID(),
        expected_version: (await f.raw()).version,
        availability: { value, source_evidence: 'Sample test call', checked_at: f.at, expires_at: f.until },
      });
    const working = await report('reported_available');
    assert.equal(working.statusCode, 422, working.body);
    assert.equal(working.json().error.code, 'DIRECTORY_AVAILABILITY_NO_PHONE');
    assert.equal((await f.raw()).coordination!.availability.value, 'unknown');
    const down = await report('reported_unavailable');
    assert.equal(down.statusCode, 200, down.body);
    assert.equal((await f.raw()).coordination!.availability.value, 'reported_unavailable');
  });
  it('legacy shown/number edits, IDs, clones and public lists cannot bypass managed lifecycle', async () => {
    await f.publish();
    const list = await f.call('GET', '/hotlines');
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(list.body.includes(f.data.phone), false);
    for (const method of ['GET', 'PATCH', 'DELETE']) {
      const r = await f.call(
        method,
        '/staff/hotlines/' + f.id,
        f.sa,
        method === 'PATCH' ? { shown: true, expected_version: (await f.raw()).version } : undefined,
      );
      assert.equal(r.statusCode, 409, r.body);
    }
    const clone = await f.call('POST', '/staff/hotlines', f.sa, {
      name: 'Synthetic clone',
      office: 'Synthetic',
      number: f.data.phone,
      source: 'Synthetic only',
      shown: true,
    });
    assert.equal(clone.statusCode, 409, clone.body);
    await app.deps.store.repo(C.hotlines).insert({
      name: 'Synthetic preexisting formatted clone',
      office: 'Synthetic',
      number: f.data.phone!.slice(0, 4) + ' ' + f.data.phone!.slice(4),
      kind: 'emergency',
      source: 'Synthetic',
      shown: true,
      sort: 0,
    });
    assert.equal((await f.call('GET', '/hotlines')).body.includes('Synthetic preexisting formatted clone'), false);
    const legacy = await f.call('POST', '/staff/hotlines', f.sa, {
      name: 'Synthetic adopt',
      office: 'Synthetic',
      number: '+999222000000',
      source: 'Synthetic only',
      shown: true,
    });
    assert.equal(legacy.statusCode, 201, legacy.body);
    const takeover = await f.call('POST', '/staff/coordination-contacts', f.sa, {
      client_uuid: randomUUID(),
      data: { ...f.data, phone: '+999222000000' },
    });
    assert.equal(takeover.statusCode, 409, takeover.body);
    assert.equal(takeover.json().error.code, 'DIRECTORY_LEGACY_ADOPTION_REQUIRED');
    const adopted = await f.call('POST', '/staff/coordination-contacts/' + legacy.json().id + '/adopt', f.sa, {
      client_uuid: randomUUID(),
      expected_version: legacy.json().version,
      data: { ...f.data, phone: '+999222000000' },
    });
    assert.equal(adopted.statusCode, 200, adopted.body);
    assert.equal(adopted.json().entity_id, legacy.json().id);
    assert.equal((await f.call('GET', '/coordination-contacts/' + legacy.json().id)).statusCode, 404);
    const shadow = await f.call('POST', '/staff/coordination-contacts', f.sa, {
      client_uuid: randomUUID(),
      data: { ...f.data, phone: '911' },
    });
    assert.equal(shadow.statusCode, 409, shadow.body);
    assert.equal(
      (await f.call('GET', '/hotlines')).json().items.some((x: { number: string }) => x.number === '911'),
      true,
      'unverified proposal cannot shadow distinct national fallback',
    );
  });
  it('current and historical scopes, private-field revocation and scope assignment do not inherit LGU authority', async () => {
    await f.grant();
    assert.equal((await f.call('GET', f.path, f.viewer)).statusCode, 403);
    await f.assign();
    const read = await f.call('GET', f.path, f.viewer);
    assert.equal(read.statusCode, 200, read.body);
    assert.equal(read.body.includes(f.data.private_note), false);
    const denied = await f.call('PATCH', f.path, f.viewer, { client_uuid: randomUUID(), expected_version: 1, data: f.data });
    assert.equal(denied.statusCode, 403, denied.body);
    await f.grant(['View', 'Edit coordination contacts', 'View coordination private', 'View coordination audit']);
    assert.equal((await f.call('GET', f.path, f.viewer)).json().state.data.private_note, f.data.private_note);
    const body = { client_uuid: randomUUID(), expected_version: 1, data: { ...f.data, name: 'Synthetic viewer edit' } };
    assert.equal((await f.call('PATCH', f.path, f.viewer, body)).statusCode, 200);
    await f.grant();
    assert.equal((await f.call('PATCH', f.path, f.viewer, body)).statusCode, 403);
    const history = await f.call('GET', f.path + '/history?limit=1', f.viewer);
    assert.equal(history.statusCode, 200, history.body);
    assert.equal(history.body.includes(f.data.private_note), false);
    assert.equal(history.json().items[0].actor_user_id, null);
    assert.equal(history.json().items[0].snapshot.publication_current, false);
    const otherOffice = (await app.deps.store.repo(C.offices).find({ limit: 10 })).find((o) => o.id !== f.office.id)!;
    const raw = await f.raw();
    await app.deps.store.repo(C.directoryHistory).insert({
      contact_id: f.id,
      action: 'test_scope',
      actor_user_id: raw.id,
      recorded_at: f.at,
      reason: null,
      snapshot: { ...raw, coordination: { ...raw.coordination!, data: { ...f.data, office_id: otherOffice.id } } },
    });
    assert.equal((await f.call('GET', f.path + '/history', f.viewer)).statusCode, 403);
    assert.equal((await f.call('GET', '/staff/coordination-contacts', f.viewer)).json().items.length, 0);
    await f.assign({ lgu: true, office_ids: [f.office.id], barangay_ids: [], event_ids: [], centre_ids: [] });
    assert.equal((await f.call('GET', f.path, f.viewer)).statusCode, 403, 'explicit nonempty office restriction still holds for LGU base');
  });
  it('the contact audit names who acted and the role they held then, only to callers who may read that audit', async () => {
    // The Auditor (viewer) edits once, then gets another role title; the edit keeps the title held at the time.
    await f.grant(['View', 'Edit coordination contacts', 'View coordination private', 'View coordination audit']);
    await f.assign({ lgu: true, office_ids: [], barangay_ids: [], event_ids: [], centre_ids: [] });
    const edit = await f.call('PATCH', f.path, f.viewer, {
      client_uuid: randomUUID(),
      expected_version: 1,
      data: { ...f.data, website: 'https://agency.example.invalid/edited' },
    });
    assert.equal(edit.statusCode, 200, edit.body);
    const profiles = app.deps.store.repo(C.staffProfiles);
    const profile = (await profiles.findOne({ person_id: 'viewer' }))!;
    await profiles.update(profile.id, { role_title: 'Synthetic later role' });
    await f.grant(['View', 'View coordination audit']);
    // A row written before actor_role existed reads null for the role (never guessed from today's role).
    const old = await app.deps.store.repo(C.auditLog).insert({
      actor_user_id: null,
      actor_person_id: 'sa',
      actor_name: 'Super Admin',
      viewing_as_person_id: null,
      viewing_as_name: null,
      action: 'coordination.read',
      entity: 'coordination_contact',
      entity_id: f.id,
      before: null,
      after: null,
      request_id: null,
      ip: null,
    });
    const r = await f.call('GET', f.path + '/audit?limit=50', f.viewer);
    assert.equal(r.statusCode, 200, r.body);
    const items = r.json().items as {
      id: string;
      action: string;
      actor_name: string | null;
      actor_role: string | null;
      actor_user_id: string | null;
    }[];
    const created = items.find((a) => a.action === 'coordination.create')!;
    assert.equal(created.actor_name, 'Super Admin');
    assert.equal(created.actor_role, 'Super Admin');
    const edited = items.find((a) => a.action === 'coordination.edit')!;
    assert.equal(edited.actor_name, 'Auditor');
    assert.equal(edited.actor_role, 'View-only auditor', 'the role held when the edit was made, not the later one');
    assert.equal(edited.actor_user_id, null, 'ids stay behind View coordination private');
    const legacy = items.find((a) => a.id === old.id)!;
    assert.equal(legacy.actor_name, 'Super Admin');
    assert.equal(legacy.actor_role, null);
    // The reply carries staff names and roles only: no resident data and no raw channel.
    for (const value of [f.data.phone, f.data.source_evidence, f.data.private_note, PERLITA]) assert.equal(r.body.includes(value!), false);
    // Without View coordination audit (or outside the contact's scope) nothing is returned, names included.
    await f.grant(['View', 'Edit coordination contacts']);
    const denied = await f.call('GET', f.path + '/audit', f.viewer);
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.body.includes('Super Admin'), false);
    await f.grant();
    await f.assign({ lgu: false, office_ids: [], barangay_ids: [f.bars[1]!.id], event_ids: [], centre_ids: [] });
    const outside = await f.call('GET', f.path + '/audit', f.viewer);
    assert.equal(outside.statusCode, 403, outside.body);
    assert.equal(outside.body.includes('Auditor'), false);
  });
  it('UUID/version recovery and no-op edits preserve authority; concurrent identical commands commit once', async () => {
    const count = await app.deps.store.repo(C.directoryCommands).count();
    const before = await f.raw();
    const body = { client_uuid: randomUUID(), expected_version: 1, data: { ...f.data, name: 'Synthetic concurrent' } };
    const rs = await Promise.all([
      f.call('PATCH', f.path, f.sa, body),
      f.call('PATCH', f.path, f.sa, body),
      f.call('PATCH', f.path, f.sa, { ...body, client_uuid: randomUUID() }),
    ]);
    assert.deepEqual(rs.map((r) => r.statusCode).sort(), [200, 200, 409]);
    assert.equal(await app.deps.store.repo(C.directoryCommands).count(), count + 1);
    assert.equal((await f.raw()).version, before.version + 1);
    const replay = await f.call('POST', '/staff/coordination-contacts', f.sa, f.body);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().version, 1);
    assert.equal((await f.read()).version, 2);
    assert.equal((await f.call('PATCH', f.path, f.sa, { ...body, data: f.data })).statusCode, 409);
    const current = await f.raw();
    const noop = await f.call('PATCH', f.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: current.version,
      data: current.coordination!.data,
    });
    assert.equal(noop.statusCode, 200, noop.body);
    assert.equal(noop.json().version, current.version);
  });
  it('unsafe channels, duplicate phone, future source, centre authority and visibility do not become public', async () => {
    for (const phone of ['tel:+9991234567', '+9991234567;ext=2', '+999123\r\n4567'])
      assert.equal(
        (await f.call('POST', '/staff/coordination-contacts', f.sa, { client_uuid: randomUUID(), data: { ...f.data, phone } })).statusCode,
        422,
      );
    for (const website of [
      'javascript:alert(1)',
      'http://agency.example.invalid',
      'https://user:synthetic@example.invalid',
      'https://localhost.',
      'https://127.0.0.1',
      'https://[::1]',
    ])
      assert.equal(
        (await f.call('POST', '/staff/coordination-contacts', f.sa, { client_uuid: randomUUID(), data: { ...f.data, website } }))
          .statusCode,
        422,
      );
    assert.equal((await f.call('POST', '/staff/coordination-contacts', f.sa, { client_uuid: randomUUID(), data: f.data })).statusCode, 409);
    assert.equal(
      (
        await f.call('POST', '/staff/coordination-contacts', f.sa, {
          client_uuid: randomUUID(),
          data: { ...f.data, centre_ids: [randomUUID()] },
        })
      ).statusCode,
      503,
    );
    const internal = await f.call('PATCH', f.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      data: { ...f.data, visibility: 'internal' },
    });
    assert.equal(internal.statusCode, 200, internal.body);
    await f.verify();
    assert.equal(
      (await f.call('POST', f.path + '/publish', f.sa, { client_uuid: randomUUID(), expected_version: (await f.raw()).version }))
        .statusCode,
      409,
    );
    const future = await f.call('PATCH', f.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.raw()).version,
      data: { ...f.data, source_checked_at: new Date(clock.now().getTime() + 10000).toISOString() },
    });
    assert.equal(future.statusCode, 200, future.body);
    assert.equal((await f.call('POST', f.path + '/verify', f.sa, await f.verifyBody())).statusCode, 409);
  });
  it('every new protected route rejects anonymous/wrong-role/malformed calls and protected reads audit no raw channel', async () => {
    const citizen = bearer(await signIn(app, PERLITA));
    const actions = ['verify', 'publish', 'withdraw', 'revoke', 'availability'];
    for (const path of [
      '/staff/coordination-context',
      '/staff/coordination-contacts',
      f.path,
      f.path + '/history',
      f.path + '/audit',
      '/staff/coordination-access/viewer',
      '/staff/operational-access-catalogue',
    ]) {
      assert.equal((await f.call('GET', path)).statusCode, 401, path);
      assert.equal((await f.call('GET', path, citizen)).statusCode, 403, path);
    }
    for (const suffix of actions) {
      assert.equal((await f.call('POST', f.path + '/' + suffix, f.sa, {})).statusCode, 400);
    }
    const validWrites: [string, string, unknown][] = [
      ['POST', '/staff/coordination-contacts', f.body],
      ['PATCH', f.path, { ...f.body, expected_version: 1 }],
      ['POST', f.path + '/adopt', { ...f.body, expected_version: 1 }],
      ['POST', f.path + '/verify', await f.verifyBody()],
      ['POST', f.path + '/publish', { client_uuid: randomUUID(), expected_version: 1 }],
      ['POST', f.path + '/withdraw', { client_uuid: randomUUID(), expected_version: 1, reason: 'Synthetic' }],
      ['POST', f.path + '/revoke', { client_uuid: randomUUID(), expected_version: 1, reason: 'Synthetic' }],
      [
        'POST',
        f.path + '/availability',
        {
          client_uuid: randomUUID(),
          expected_version: 1,
          availability: { value: 'unknown', source_evidence: '', checked_at: null, expires_at: null },
        },
      ],
      [
        'PUT',
        '/staff/coordination-access/viewer',
        { expected_version: 0, lgu: false, office_ids: [], barangay_ids: [], event_ids: [], centre_ids: [] },
      ],
    ];
    for (const [method, path, payload] of validWrites) {
      assert.equal((await f.call(method, path, {}, payload)).statusCode, 401, path);
      assert.equal((await f.call(method, path, citizen, payload)).statusCode, 403, path);
      assert.equal((await f.call(method, path, f.sa, {})).statusCode, 400, path);
    }
    assert.equal((await f.call('POST', '/staff/coordination-contacts', {}, f.body)).statusCode, 401);
    assert.equal((await f.call('PATCH', f.path, f.sa, {})).statusCode, 400);
    const before = await app.deps.store.repo(C.auditLog).count();
    await f.read();
    assert.equal(await app.deps.store.repo(C.auditLog).count(), before + 1);
    const logs = await f.call('GET', f.path + '/audit', f.sa);
    assert.equal(logs.statusCode, 200, logs.body);
    for (const value of [f.data.phone, f.data.source_evidence, f.data.private_note]) assert.equal(logs.body.includes(value!), false);
    const catalogue = await f.call('GET', '/staff/operational-access-catalogue', f.sa);
    assert.equal(catalogue.statusCode, 200, catalogue.body);
    assert.equal(catalogue.json().role_engine, 'existing_roles_and_grants');
    const scoped = await f.call('GET', '/staff/coordination-access/viewer', f.sa);
    assert.equal(scoped.statusCode, 200, scoped.body);
    assert.equal(scoped.json().scope, null);
    await f.assign();
    const first = (await app.deps.store.repo(C.auditLog).find({ where: { action: 'coordination.scope_assign' }, limit: 10 })).at(-1)!;
    assert.equal(first.before, null);
    assert.deepEqual((first.after as { scope: { office_ids: string[] } }).scope.office_ids, [f.office.id]);
    await f.assign({ lgu: true, office_ids: [f.office.id], barangay_ids: [], event_ids: [], centre_ids: [] });
    const changed = (await app.deps.store.repo(C.auditLog).find({ where: { action: 'coordination.scope_assign' }, limit: 10 })).find(
      (a) => (a.after as { version: number }).version === 2,
    )!;
    assert.equal((changed.before as { scope: { lgu: boolean } }).scope.lgu, false);
    assert.equal((changed.after as { scope: { lgu: boolean } }).scope.lgu, true);
    assert.equal((changed.after as { outcome: string }).outcome, 'applied');
  });
  it('fault after canonical/history/audit work rolls back the entire command with no false success', async () => {
    const store = app.deps.store;
    const original = store.run.bind(store);
    const counts = async () =>
      Promise.all([
        store.repo(C.directoryHistory).count({ contact_id: f.id }),
        store.repo(C.directoryCommands).count({ contact_id: f.id }),
        store.repo(C.auditLog).count(),
      ]);
    const before = await counts();
    store.run = (fn) =>
      original((tx) =>
        fn(
          new Proxy(tx, {
            get(target, key) {
              if (key !== 'repo') return Reflect.get(target, key);
              return (spec: Parameters<RepositoryFactory['repo']>[0]) => {
                const repository = target.repo(spec);
                return spec.name !== 'directory_commands'
                  ? repository
                  : new Proxy(repository, {
                      get(repo, method) {
                        if (method === 'insert')
                          return async () => {
                            throw new AppError(409, 'SYNTHETIC_DIRECTORY_FAULT', 'Synthetic fault before receipt insertion');
                          };
                        const value = Reflect.get(repo, method);
                        return typeof value === 'function' ? value.bind(repo) : value;
                      },
                    });
              };
            },
          }),
        ),
      );
    const body = { client_uuid: randomUUID(), expected_version: 1, data: { ...f.data, name: 'Synthetic failed change' } };
    const failed = await f.call('PATCH', f.path, f.sa, body);
    assert.equal(failed.statusCode, 409, failed.body);
    assert.equal(failed.json().error.code, 'SYNTHETIC_DIRECTORY_FAULT');
    store.run = original;
    assert.equal((await f.raw()).version, 1);
    assert.deepEqual(await counts(), before);
    const retry = await f.call('PATCH', f.path, f.sa, body);
    assert.equal(retry.statusCode, 200, retry.body);
    assert.equal((await f.raw()).version, 2);
  });
  it('actual actors, session revocation and corrupted public data fail closed', async () => {
    assert.equal((await f.call('GET', '/staff/coordination-context', f.viewer)).statusCode, 403);
    await f.grant(['View', 'View coordination private', 'View coordination audit', 'Verify coordination contacts']);
    await f.assign();
    const viewAs = await f.call('POST', f.path + '/verify', { ...f.sa, 'x-view-as': 'viewer' }, await f.verifyBody());
    assert.equal(viewAs.statusCode, 403, viewAs.body);
    assert.equal(viewAs.json().error.code, 'DIRECTORY_ACTUAL_ACTOR_REQUIRED');
    await f.publish();
    const raw = await f.raw();
    await app.deps.store.repo(C.hotlines).update(f.id, {
      coordination: {
        ...raw.coordination!,
        publication: { ...raw.coordination!.publication!, at: new Date(clock.now().getTime() + 10000).toISOString() },
      },
    });
    assert.equal((await f.call('GET', '/coordination-contacts/' + f.id)).statusCode, 404);
    await app.deps.store
      .repo(C.hotlines)
      .update(f.id, { coordination: { ...raw.coordination!, data: { ...f.data, phone: 'javascript:unsafe' } } });
    assert.equal((await f.call('GET', '/coordination-contacts/' + f.id)).statusCode, 404);
    await app.deps.store
      .repo(C.hotlines)
      .update(f.id, { coordination: { ...raw.coordination!, data: { ...f.data, centre_ids: [randomUUID()] } } });
    assert.equal((await f.call('GET', f.path, f.sa)).statusCode, 503);
    assert.equal((await f.call('GET', '/coordination-contacts/' + f.id)).statusCode, 404);
    const out = await f.call('POST', '/auth/sign-out', f.viewer, {});
    assert.equal(out.statusCode, 200, out.body);
    assert.equal((await f.call('GET', '/staff/coordination-context', f.viewer)).statusCode, 401);
  });
  it('nonempty event/barangay constraints restrict LGU scope and municipal writes need municipal base scope', async () => {
    const event = async () => {
      const r = await f.call('POST', '/staff/damage-events', f.sa, {
        client_uuid: randomUUID(),
        name: 'Synthetic directory event ' + randomUUID(),
        started_on: '2026-10-16',
        source: 'Synthetic only',
      });
      assert.equal(r.statusCode, 201, r.body);
      return r.json().id as string;
    };
    const e1 = await event();
    const e2 = await event();
    const change = await f.call('PATCH', f.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      data: { ...f.data, event_ids: [e1] },
    });
    assert.equal(change.statusCode, 200, change.body);
    await f.grant(['View', 'Edit coordination contacts', 'View coordination private', 'View coordination audit']);
    await f.assign({ lgu: true, office_ids: [f.office.id], barangay_ids: [], event_ids: [e2], centre_ids: [] });
    assert.equal((await f.call('GET', f.path, f.viewer)).statusCode, 403);
    await f.assign({ lgu: true, office_ids: [f.office.id], barangay_ids: [f.bars[1]!.id], event_ids: [], centre_ids: [] });
    assert.equal((await f.call('GET', f.path, f.viewer)).statusCode, 403);
    await f.assign({ lgu: true, office_ids: [f.office.id], barangay_ids: [], event_ids: [], centre_ids: [] });
    assert.equal((await f.call('GET', f.path, f.viewer)).statusCode, 200);
    const base = await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: [f.bars[0]!.name],
      tabs: {
        sakuna: {
          subs: ['coordination-directory'],
          items: { 'Coordination directory': ['View', 'Edit coordination contacts', 'View coordination private'] },
        },
      },
    });
    assert.equal(base.statusCode, 200, base.body);
    const municipal = await f.call('POST', '/staff/coordination-contacts', f.viewer, {
      client_uuid: randomUUID(),
      data: { ...f.data, phone: '+999444000001', barangay_ids: [] },
    });
    assert.equal(municipal.statusCode, 403, municipal.body);
  });
  it('public/staff filters happen before cursor paging; expiry/removal never falls back to stale phone', async () => {
    await f.publish();
    const g = await coordinationFixture(app);
    await g.publish();
    let cursor: string | undefined;
    const seen: string[] = [];
    do {
      const r = await f.call('GET', '/coordination-contacts?limit=1' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
      assert.equal(r.statusCode, 200, r.body);
      seen.push(...r.json().items.map((x: { id: string }) => x.id));
      cursor = r.json().next_cursor ?? undefined;
    } while (cursor);
    assert.deepEqual(new Set(seen), new Set([f.id, g.id]));
    assert.equal((await f.call('GET', '/coordination-contacts?cursor=bad')).statusCode, 400);
    // 25 Dec 2026: the search ignores accents, capitals and extra spaces, for staff and in the app.
    const found = async (path: string, headers?: Record<string, string>) => {
      const r = await f.call('GET', `${path}?search=${encodeURIComponent('  sýnthetic   AGENCY')}`, headers);
      assert.equal(r.statusCode, 200, r.body);
      return r.json().items.map((x: { id: string }) => x.id) as string[];
    };
    assert.deepEqual(new Set(await found('/coordination-contacts')), new Set([f.id, g.id]));
    assert.ok((await found('/staff/coordination-contacts', f.sa)).includes(f.id));
    const empty = await f.call('GET', '/coordination-contacts?search=not-a-contact');
    assert.equal(empty.json().items.length, 0);
    assert.equal(empty.json().availability, 'available', 'no search results is distinct from unavailable directory');
    const withdraw = await f.call('POST', f.path + '/withdraw', f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.raw()).version,
      reason: 'Synthetic withdrawal',
    });
    assert.equal(withdraw.statusCode, 200, withdraw.body);
    assert.equal((await f.call('GET', '/coordination-contacts/' + f.id)).statusCode, 404);
  });
});

describe('BE-03 staff-set order of the public coordination contacts', () => {
  let app: FastifyInstance;
  let clock: ManualClock;
  beforeEach(async () => {
    clock = new ManualClock('2026-10-16T05:30:00Z');
    app = await buildDemoApp({}, { clock });
  });
  afterEach(() => app.close());
  const order = (f: Awaited<ReturnType<typeof coordinationFixture>>, value: number | null, version: number, headers = f.sa) =>
    f.call('POST', f.path + '/order', headers, { client_uuid: randomUUID(), expected_version: version, order: value });
  const names = async (
    f: Awaited<ReturnType<typeof coordinationFixture>>,
    path = '/coordination-contacts',
    headers?: Record<string, string>,
  ) => {
    const r = await f.call('GET', path, headers);
    assert.equal(r.statusCode, 200, r.body);
    return (r.json().items as { name?: string; state?: { data: { name: string } } }[]).map((i) => i.name ?? i.state!.data.name);
  };
  it('residents and staff see the order staff set; unordered contacts follow in the existing order; publication is untouched', async () => {
    const a = await coordinationFixture(app),
      b = await coordinationFixture(app),
      c = await coordinationFixture(app);
    for (const f of [a, b, c]) await f.publish();
    const before = await names(a);
    assert.equal(before.length, 3);
    const [first, second, third] = before as [string, string, string];
    const byName = new Map([a, b, c].map((f) => [f.data.name, f]));
    const last = byName.get(third)!,
      top = byName.get(first)!;
    const published = await last.raw();
    const r = await order(last, 1, published.version);
    assert.equal(r.statusCode, 200, r.body);
    const after = await last.raw();
    assert.equal(after.coordination!.order, 1);
    assert.equal(after.coordination!.content_revision, published.coordination!.content_revision);
    assert.deepEqual(after.coordination!.publication, published.coordination!.publication);
    assert.deepEqual(after.coordination!.verification, published.coordination!.verification);
    assert.equal(r.json().content_revision, published.coordination!.content_revision);
    assert.deepEqual(await names(a), [third, first, second], 'ordered first, then the unordered ones in their existing order');
    assert.equal((await order(top, 2, (await top.raw()).version)).statusCode, 200);
    assert.deepEqual(await names(a), [third, first, second]);
    assert.deepEqual(await names(a, '/staff/coordination-contacts', a.sa), [third, first, second], 'the staff list uses the same order');
    assert.equal((await order(last, null, (await last.raw()).version)).statusCode, 200);
    assert.equal((await last.raw()).coordination!.order, null);
    assert.deepEqual(
      await names(a),
      [first, second, third],
      'cleared: back among the unordered ones, in the existing order, after the ordered contact',
    );
    const audit = await app.deps.store.repo(C.auditLog).find({ where: { action: 'coordination.order', entity_id: last.id }, limit: 10 });
    assert.equal(audit.length, 2);
    const history = await app.deps.store.repo(C.directoryHistory).find({ where: { contact_id: last.id, action: 'order' }, limit: 10 });
    assert.equal(history.length, 2);
  });
  it('the same order again changes nothing; a stale version is refused; an edit keeps the order', async () => {
    const f = await coordinationFixture(app);
    const first = await order(f, 3, (await f.raw()).version);
    assert.equal(first.statusCode, 200, first.body);
    const v = (await f.raw()).version;
    const same = await order(f, 3, v);
    assert.equal(same.statusCode, 200, same.body);
    assert.equal((await f.raw()).version, v);
    const stale = await order(f, 4, v - 1);
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().error.code, 'VERSION_CONFLICT');
    const edit = await f.call('PATCH', f.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.raw()).version,
      data: { ...f.data, name: 'Synthetic renamed' },
    });
    assert.equal(edit.statusCode, 200, edit.body);
    assert.equal((await f.raw()).coordination!.order, 3);
  });
  it('validates the order and needs Edit coordination contacts on the contact', async () => {
    const f = await coordinationFixture(app);
    const v = (await f.raw()).version;
    for (const bad of [0, 1000, 1.5, '1'])
      assert.equal(
        (await f.call('POST', f.path + '/order', f.sa, { client_uuid: randomUUID(), expected_version: v, order: bad })).statusCode,
        400,
        String(bad),
      );
    assert.equal(
      (await f.call('POST', f.path + '/order', f.sa, { client_uuid: randomUUID(), expected_version: v })).statusCode,
      400,
      'order is required (null clears it)',
    );
    assert.equal(
      (await f.call('POST', f.path + '/order', {}, { client_uuid: randomUUID(), expected_version: v, order: 1 })).statusCode,
      401,
    );
    assert.equal((await order(f, 1, v, bearer(await signIn(app, PERLITA)))).statusCode, 403, 'residents cannot reorder');
    await f.grant(['View']);
    await f.assign();
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const denied = await order(f, 1, v, viewer);
    assert.equal(denied.statusCode, 403, denied.body);
    await f.grant();
    const allowed = await order(f, 1, v, bearer(await signIn(app, 'viewer@milagros-admin.test')));
    assert.equal(allowed.statusCode, 200, allowed.body);
    assert.equal(
      (
        await f.call('POST', '/staff/coordination-contacts/' + randomUUID() + '/order', f.sa, {
          client_uuid: randomUUID(),
          expected_version: 1,
          order: 1,
        })
      ).statusCode,
      404,
    );
  });
});

describe('BE-06 the LGU published hotlines are seeded as verified, published public contacts', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-11-12T05:00:00Z') });
  });
  afterEach(() => app.close());
  it('lists the six numbers in the LGU order, in E.164, with the LGU source; 911 stays on the older list', async () => {
    const r = await app.inject({ url: '/api/v1/coordination-contacts?limit=50' });
    assert.equal(r.statusCode, 200, r.body);
    const items = r.json().items as {
      name: string;
      phone: string;
      public_source_label: string;
      availability: string;
      jurisdiction: string[];
    }[];
    assert.deepEqual(
      items.map((i) => [i.name, i.phone]),
      [
        ['MDRRMO Milagros, Masbate', '+639632260916'],
        ['Municipal Health Office', '+639319990458'],
        ['Bureau of Fire Protection', '+639213571676'],
        ['PNP Milagros, Masbate', '+639985986045'],
        ['Philippine Coast Guard', '+639466324458'],
        ['LGU main line (Office of the Mayor)', '+63565782035'],
      ],
    );
    for (const i of items) {
      assert.equal(i.public_source_label, 'Municipality of Milagros website, milagrosmasbate.gov.ph/company (checked 2 Oct 2026)');
      assert.equal(i.availability, 'unknown');
      assert.deepEqual(i.jurisdiction, []);
    }
    const legacy = await app.inject({ url: '/api/v1/hotlines' });
    assert.equal(legacy.statusCode, 200, legacy.body);
    assert.ok(
      (legacy.json().items as { number: string }[]).some((h) => h.number === '911'),
      '911 is still the protected fallback',
    );
  });
  it('is idempotent and never overwrites what staff changed', async () => {
    assert.equal((await seedLguHotlines(app.deps.store)).added, 0);
    const sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
    const row = (await app.deps.store.repo(C.hotlines).findOne({ managed_directory: true, number: LGU_HOTLINES[0]!.phone }))!;
    const edit = await app.inject({
      method: 'PATCH',
      url: '/api/v1/staff/coordination-contacts/' + row.id,
      headers: sa,
      payload: {
        client_uuid: randomUUID(),
        expected_version: row.version,
        data: { ...row.coordination!.data, name: 'MDRRMO operations (staff edit)' },
      },
    });
    assert.equal(edit.statusCode, 200, edit.body);
    assert.equal((await seedLguHotlines(app.deps.store)).added, 0);
    assert.equal((await app.deps.store.repo(C.hotlines).require(row.id)).coordination!.data.name, 'MDRRMO operations (staff edit)');
    assert.equal(
      (await app.deps.store.repo(C.hotlines).find({ where: { managed_directory: true }, limit: 50 })).length,
      LGU_HOTLINES.length,
    );
  });
});
