import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { AppError } from '../../src/lib/errors.ts';
import type { RepositoryFactory } from '../../src/ports/repository.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { buildDemoApp, bearer, signIn, PERLITA } from '../helpers.ts';
import { centreFixture } from '../centre-fixtures.ts';
describe('S05-A1 durable reported centre profile and explicit sharing', () => {
  let app: FastifyInstance;
  let clock: ManualClock;
  let f: Awaited<ReturnType<typeof centreFixture>>;
  beforeEach(async () => {
    clock = new ManualClock('2026-10-16T08:00:00Z');
    app = await buildDemoApp({}, { clock });
    f = await centreFixture(app);
  });
  afterEach(() => app.close());
  it('save stays private; explicit sharing exposes only reported fields and unknown operations', async () => {
    assert.equal((await f.call('GET', '/centre-profiles/' + f.id)).statusCode, 404);
    const empty = (await f.call('GET', '/centre-profiles')).json();
    assert.equal(empty.availability, 'unavailable');
    assert.equal(Date.parse(empty.valid_until) - Date.parse(empty.server_time), 30000);
    const staff = await f.call('GET', f.path, f.sa);
    assert.equal(staff.statusCode, 200, staff.body);
    assert.equal(staff.json().state.profile.reported_capacity, null);
    await f.publish();
    const pub = await f.call('GET', '/centre-profiles/' + f.id);
    assert.equal(pub.statusCode, 200, pub.body);
    const p = pub.json();
    assert.equal(p.reported_status, 'Open');
    assert.equal(p.reported_capacity, null);
    assert.equal(p.occupancy, null);
    assert.equal(p.usable_capacity, null);
    assert.equal(p.admission, 'unavailable');
    assert.equal(p.navigation_authority, 'unavailable');
    assert.equal(p.latitude, null);
    assert.equal(Date.parse(p.valid_until) - Date.parse(p.server_time), 30000);
    for (const k of [
      'manager',
      'contact',
      'source_evidence',
      'shared_by',
      'supplied_by',
      'services',
      'current_occupancy',
      'available',
      'status',
      'total_capacity',
    ])
      assert.equal(k in p, false);
    for (const s of [f.profile.manager, f.profile.contact, f.profile.source_evidence]) assert.equal(pub.body.includes(s), false);
    assert.match(String(pub.headers['cache-control']), /no-store/);
    assert.deepEqual((await f.call('GET', '/centre-profiles/' + f.id, bearer(await signIn(app, PERLITA)))).json(), p);
  });
  it('material edit/revert clears sharing and exclusive expiry withholds without fallback', async () => {
    await f.publish();
    clock.advance(3600000);
    assert.equal((await f.call('GET', '/centre-profiles/' + f.id)).statusCode, 404);
    clock.advance(-3600000);
    const changed = { ...f.profile, address: 'Synthetic changed address' };
    let first = true;
    for (const profile of [changed, f.profile]) {
      const r = await f.call('PATCH', f.path, f.sa, { client_uuid: randomUUID(), expected_version: (await f.raw()).version, profile });
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(r.json().public_share_ended, first, 'QA-04 M6: the receipt says when the edit ended a share in effect');
      first = false;
      assert.equal((await f.raw()).profile_state!.sharing, null);
      assert.equal((await f.call('GET', '/centre-profiles/' + f.id)).statusCode, 404);
    }
    assert.equal((await f.raw()).profile_state!.content_revision, 3);
    assert.equal((await f.call('GET', f.path, f.sa)).json().location_review, 'unconfirmed');
  });
  it('a status change alone keeps the share, the revision and the profile; residents see it at once', async () => {
    await f.publish();
    const before = (await f.raw()).profile_state!;
    const body = { client_uuid: randomUUID(), expected_version: (await f.raw()).version, reported_status: 'Full' };
    const r = await f.call('POST', f.path + '/status', f.sa, body);
    assert.equal(r.statusCode, 200, r.body);
    const after = await f.raw();
    assert.deepEqual(after.profile_state, { ...before, profile: { ...before.profile, reported_status: 'Full' } });
    const pub = await f.call('GET', '/centre-profiles/' + f.id);
    assert.equal(pub.statusCode, 200, pub.body);
    assert.equal(pub.json().reported_status, 'Full');
    assert.equal((await f.call('GET', f.path, f.sa)).json().sharing_current, true);
    assert.equal(
      (await app.deps.store.repo(C.centreHistory).find({ where: { centre_id: f.id } })).filter((h) => h.action === 'status').length,
      1,
    );
    // The same request again, and the same status again, change nothing; an old version and a made-up status are refused.
    assert.deepEqual((await f.call('POST', f.path + '/status', f.sa, body)).json(), r.json());
    const again = await f.call('POST', f.path + '/status', f.sa, { ...body, client_uuid: randomUUID(), expected_version: after.version });
    assert.equal(again.statusCode, 200, again.body);
    assert.equal((await f.raw()).version, after.version);
    const stale = await f.call('POST', f.path + '/status', f.sa, { ...body, client_uuid: randomUUID(), reported_status: 'Open' });
    assert.equal(stale.statusCode, 409, stale.body);
    const odd = await f.call('POST', f.path + '/status', f.sa, {
      client_uuid: randomUUID(),
      expected_version: after.version,
      reported_status: 'Busy',
    });
    assert.equal(odd.statusCode, 400, odd.body);
    // Someone who can only look at centers cannot change it.
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    assert.equal(
      (
        await f.call('POST', f.path + '/status', viewer, {
          client_uuid: randomUUID(),
          expected_version: after.version,
          reported_status: 'Open',
        })
      ).statusCode,
      403,
    );
  });
  it('a map pin alone keeps the revision but still ends the share; a pin with anything else does not keep it', async () => {
    await f.publish();
    const before = await f.raw();
    const pinned = { ...f.profile, latitude: 12.2188, longitude: 123.5112, location_source: 'Synthetic pin' };
    const save = async (profile: object) =>
      f.call('PATCH', f.path, f.sa, { client_uuid: randomUUID(), expected_version: (await f.raw()).version, profile });
    const r = await save(pinned);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().content_revision, before.profile_state!.content_revision);
    assert.equal(r.json().public_share_ended, true);
    const after = await f.raw();
    assert.equal(after.version, before.version + 1);
    assert.equal(after.profile_state!.profile.latitude, 12.2188);
    assert.equal(after.profile_state!.sharing, null, 'residents see a new pin only once it is shared again');
    assert.equal((await f.call('GET', '/centre-profiles/' + f.id)).statusCode, 404);
    const both = await save({ ...pinned, latitude: 12.2201, address: 'Another synthetic address' });
    assert.equal(both.json().content_revision, before.profile_state!.content_revision + 1);
  });
  it('a corrected name, manager, phone number or source keeps the revision, and with it the approval; other details do not', async () => {
    const save = async (profile: object) =>
      f.call('PATCH', f.path, f.sa, { client_uuid: randomUUID(), expected_version: (await f.raw()).version, profile });
    const revision = (await f.raw()).profile_state!.content_revision;
    let profile = { ...f.profile };
    for (const change of [
      { contact: 'Synthetic corrected number' },
      { manager: 'Synthetic new manager' },
      { name: 'Synthetic corrected name' },
      { source_evidence: 'Synthetic phone call' },
    ]) {
      profile = { ...profile, ...change };
      const r = await save(profile);
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(r.json().content_revision, revision, JSON.stringify(change));
    }
    const people = await save({ ...profile, contact: 'Synthetic other number', reported_capacity: 11 });
    assert.equal(people.json().content_revision, revision + 1, 'the number of people is what was approved');
  });
  it('immutable receipts/no-op/current GET remain separate; stale and changed UUID fail', async () => {
    const replay = await f.call('POST', f.base, f.sa, f.body);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().version, 1);
    const p = await f.publish();
    assert.deepEqual((await f.call('POST', f.base, f.sa, f.body)).json(), replay.json());
    assert.equal((await f.raw()).version, 2);
    const noop = await f.call('PATCH', f.path, f.sa, { client_uuid: randomUUID(), expected_version: 2, profile: f.profile });
    assert.equal(noop.statusCode, 200, noop.body);
    assert.equal(noop.json().version, 2);
    assert.equal(await app.deps.store.repo(C.centreHistory).count({ centre_id: f.id }), 2);
    const conflict = await f.call('POST', f.path + '/share', f.sa, { ...p.body, evidence: 'Changed UUID body' });
    assert.equal(conflict.statusCode, 409);
    assert.equal(
      (
        await f.call('PATCH', f.path, f.sa, {
          client_uuid: randomUUID(),
          expected_version: 1,
          profile: { ...f.profile, address: 'Stale update' },
        })
      ).statusCode,
      409,
    );
  });
  it('current action/private/scope revocation denies replay/history and sharing has distinct grant', async () => {
    assert.equal((await f.call('GET', f.path, f.viewer)).statusCode, 403);
    await f.grant(['View']);
    const read = await f.call('GET', f.path, f.viewer);
    assert.equal(read.statusCode, 200, read.body);
    assert.equal(read.json().state.profile.manager, '');
    assert.equal(read.body.includes(f.profile.source_evidence), false);
    assert.equal((await f.call('POST', f.path + '/share', f.viewer, await f.shareBody())).statusCode, 403);
    assert.equal((await f.call('GET', f.path + '/history', f.viewer)).statusCode, 403);
    await f.grant();
    const body = { client_uuid: randomUUID(), expected_version: 1, profile: { ...f.profile, address: 'Synthetic staff edit' } };
    const first = await f.call('PATCH', f.path, f.viewer, body);
    assert.equal(first.statusCode, 200, first.body);
    await f.grant(['View']);
    assert.equal((await f.call('PATCH', f.path, f.viewer, body)).statusCode, 403);
    await f.grant(['View', 'Edit centre profiles', 'View centre private', 'View centre history'], [f.bars[1]!.name]);
    assert.equal((await f.call('GET', f.path, f.viewer)).statusCode, 403);
    assert.equal((await f.call('GET', f.path + '/history', f.viewer)).statusCode, 403);
    assert.equal((await f.call('GET', f.base, f.viewer)).json().items.length, 0);
  });
  it('legacy endpoints cannot expose or mutate managed profiles and normalized duplicates are not clones', async () => {
    assert.equal(
      (await f.call('GET', '/evacuation-centres')).json().items.some((r: { id: string }) => r.id === f.id),
      false,
    );
    for (const method of ['GET', 'PATCH', 'DELETE']) {
      const r = await f.call(
        method,
        '/staff/evacuation-centres/' + f.id,
        f.sa,
        method === 'PATCH' ? { expected_version: 1, name: 'Escape' } : undefined,
      );
      assert.equal(r.statusCode, 409, r.body);
    }
    const dup = await f.call('POST', f.base, f.sa, {
      client_uuid: randomUUID(),
      profile: { ...f.profile, name: f.profile.name.toUpperCase() },
    });
    assert.equal(dup.statusCode, 409, dup.body);
    assert.equal(dup.body.includes(f.id), false);
  });
  it('strict validation rejects operational authority injection, incomplete coordinates and invalid sharing windows', async () => {
    for (const profile of [
      { ...f.profile, occupancy: 4 },
      { ...f.profile, latitude: 12 },
      { ...f.profile, latitude: 12, longitude: 123 },
      { ...f.profile, reported_capacity: -1 },
    ])
      assert.equal((await f.call('POST', f.base, f.sa, { client_uuid: randomUUID(), profile })).statusCode, 400);
    const b = await f.shareBody();
    // 25 Dec 2026: a capacity has a maximum, and each sharing date mistake its own answer.
    const crowded = await f.call('POST', f.base, f.sa, {
      client_uuid: randomUUID(),
      profile: { ...f.profile, reported_capacity: 10_000_001 },
    });
    assert.equal(crowded.statusCode, 400, crowded.body);
    assert.deepEqual(
      crowded.json().error.details.map((d: { path: string; message: string }) => [d.path, d.message]),
      [['/profile/reported_capacity', 'Enter a whole number up to 10,000,000']],
    );
    const from = (days: number) => new Date(app.deps.clock.now().getTime() + days * 86_400_000).toISOString();
    for (const [dates, code, details] of [
      [{ checked_at: b.expires_at }, 'CENTRE_SHARING_CHECKED_IN_FUTURE', { field: 'checked_at' }],
      [{ checked_at: from(-3), expires_at: from(-1) }, 'CENTRE_SHARING_ENDED', { field: 'expires_at' }],
      [{ expires_at: from(367) }, 'CENTRE_SHARING_TOO_LONG', { field: 'expires_at', max_days: 366 }],
    ] as const) {
      const refused = await f.call('POST', f.path + '/share', f.sa, { ...b, ...dates });
      assert.equal(refused.statusCode, 422, refused.body);
      assert.deepEqual([refused.json().error.code, refused.json().error.details], [code, details]);
    }
    assert.equal((await f.raw()).version, 1);
  });
  it('concurrent same create commits once; withdrawal never resurrects through old sharing receipt', async () => {
    const body = { client_uuid: randomUUID(), profile: { ...f.profile, name: 'Synthetic concurrent centre' } };
    const [a, b] = await Promise.all([f.call('POST', f.base, f.sa, body), f.call('POST', f.base, f.sa, body)]);
    assert.equal(a.statusCode, 200, a.body);
    assert.deepEqual(a.json(), b.json());
    const p = await f.publish();
    const r = await f.call('POST', f.path + '/withdraw', f.sa, { client_uuid: randomUUID(), expected_version: 2 });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual((await f.call('POST', f.path + '/share', f.sa, p.body)).json(), p.receipt);
    assert.equal((await f.raw()).version, 3);
    assert.equal((await f.call('GET', '/centre-profiles/' + f.id)).statusCode, 404);
  });
  it('adoption preserves canonical legacy ID/sample history without promoting old occupancy or leaking through exports', async () => {
    const old = (await app.deps.store.repo(C.evacuationCentres).find({ in: { managed_profile: [undefined, false] }, limit: 1 }))[0]!;
    const b = await app.deps.store.repo(C.barangays).findOne({ name: old.barangay });
    assert.ok(b);
    const r = await f.call('POST', f.base + '/' + old.id + '/adopt', f.sa, {
      client_uuid: randomUUID(),
      expected_version: old.version,
      profile: { ...f.profile, name: old.name, barangay_id: b.id },
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().entity_id, old.id);
    const raw = await app.deps.store.repo(C.evacuationCentres).require(old.id);
    assert.equal(raw.total_capacity, old.total_capacity);
    assert.equal(raw.current_occupancy, old.current_occupancy);
    assert.equal(raw.profile_state!.sample_origin, old.is_sample);
    assert.equal((await f.call('GET', '/centre-profiles/' + old.id)).statusCode, 404);
    const clone = await f.call('POST', '/staff/evacuation-centres', f.sa, {
      name: f.profile.name.toUpperCase(),
      barangay: f.bars[0]!.name,
      total_capacity: 2,
    });
    assert.equal(clone.statusCode, 409, clone.body);
  });
  it('historical barangay scope is required after relocation and public paging filters withheld rows first', async () => {
    const moved = await f.call('PATCH', f.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      profile: { ...f.profile, barangay_id: f.bars[1]!.id },
    });
    assert.equal(moved.statusCode, 200, moved.body);
    await f.grant(['View', 'View centre history'], [f.bars[1]!.name]);
    assert.equal((await f.call('GET', f.path, f.viewer)).statusCode, 403);
    assert.equal((await f.call('GET', f.base, f.viewer)).json().items.length, 0);
    const other = await centreFixture(app);
    await other.publish();
    const list = await f.call('GET', '/centre-profiles?limit=1');
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(list.json().items.length, 1);
    assert.equal(list.json().items[0].id, other.id);
    assert.equal(list.json().next_cursor, null);
    assert.equal((await f.call('GET', '/centre-profiles?cursor=invalid')).statusCode, 400);
  });
  it('receipt-stage fault rolls back canonical profile/history/audit and permits exact retry', async () => {
    const store = app.deps.store,
      original = store.run.bind(store),
      before = await f.raw(),
      history = await store.repo(C.centreHistory).count({ centre_id: f.id }),
      audits = await store.repo(C.auditLog).count();
    store.run = (fn) =>
      original((tx) =>
        fn(
          new Proxy(tx, {
            get(target, key) {
              if (key !== 'repo') return Reflect.get(target, key);
              return (spec: Parameters<RepositoryFactory['repo']>[0]) => {
                const repository = target.repo(spec);
                return spec.name !== 'centre_commands'
                  ? repository
                  : new Proxy(repository, {
                      get(repo, method) {
                        if (method === 'insert')
                          return async () => {
                            throw new AppError(409, 'SYNTHETIC_CENTRE_FAULT', 'Synthetic receipt fault');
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
    const body = { client_uuid: randomUUID(), expected_version: 1, profile: { ...f.profile, address: 'Fault synthetic update' } };
    try {
      const r = await f.call('PATCH', f.path, f.sa, body);
      assert.equal(r.statusCode, 409, r.body);
      assert.deepEqual(await f.raw(), before);
      assert.equal(await store.repo(C.centreHistory).count({ centre_id: f.id }), history);
      assert.equal(await store.repo(C.auditLog).count(), audits);
    } finally {
      store.run = original;
    }
    assert.equal((await f.call('PATCH', f.path, f.sa, body)).statusCode, 200);
  });
});
