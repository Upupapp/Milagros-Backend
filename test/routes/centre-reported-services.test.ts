import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import type { ProfileData } from '../../src/modules/centres/schemas.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { buildDemoApp } from '../helpers.ts';
import { centreFixture } from '../centre-fixtures.ts';
import { importFixture } from '../centre-import-fixtures.ts';
const unknown = {
  water: 'unknown',
  hygiene: 'unknown',
  medical_support: 'unknown',
  generator: 'unknown',
  food: 'unknown',
  child_friendly_space: 'unknown',
  accessible_zones: 'unknown',
  security: 'unknown',
  relief: 'unknown',
} as const;
const reported = { ...unknown, water: 'available', generator: 'unavailable' } as const;
describe('reported services under explicit profile sharing', () => {
  let app: FastifyInstance;
  let clock: ManualClock;
  let f: Awaited<ReturnType<typeof centreFixture>>;
  beforeEach(async () => {
    clock = new ManualClock('2026-11-04T05:00:00Z');
    app = await buildDemoApp({}, { clock });
    f = await centreFixture(app);
  });
  afterEach(() => app.close());
  async function edit(profile: ProfileData) {
    const body = { client_uuid: randomUUID(), expected_version: (await f.raw()).version, profile };
    const response = await f.call('PATCH', f.path, f.sa, body);
    assert.equal(response.statusCode, 200, response.body);
    return { body, response };
  }
  it('legacy storage stays absent while public list/detail normalize unknown and share check time', async () => {
    const before = await f.raw();
    assert.equal('reported_services' in before.profile_state!.profile, false);
    clock.advance(1000);
    const share = await f.shareBody();
    clock.advance(2000);
    assert.equal((await f.call('POST', f.path + '/share', f.sa, share)).statusCode, 200);
    const detail = (await f.call('GET', '/centre-profiles/' + f.id)).json(),
      list = (await f.call('GET', '/centre-profiles')).json();
    assert.deepEqual(detail.reported_services, unknown);
    assert.equal(detail.services_checked_at, share.checked_at);
    assert.notEqual(detail.services_checked_at, detail.shared_at);
    assert.deepEqual(
      list.items.find((r: { id: string }) => r.id === f.id),
      detail,
    );
    assert.equal('reported_services' in (await f.raw()).profile_state!.profile, false);
  });
  it('rejects partial extra null and invalid maps without canonical effects', async () => {
    const before = await f.raw();
    for (const services of [null, { water: 'available' }, { ...unknown, extra: 'available' }, { ...unknown, water: 'Ready' }]) {
      const r = await f.call('PATCH', f.path, f.sa, {
        client_uuid: randomUUID(),
        expected_version: before.version,
        profile: { ...f.profile, reported_services: services },
      });
      assert.equal(r.statusCode, 400, r.body);
    }
    assert.deepEqual(await f.raw(), before);
  });
  it('service edit hides public facts until deliberate re-share; expiry and withdrawal remove facts', async () => {
    await f.publish();
    await edit({ ...f.profile, reported_services: reported });
    assert.equal((await f.call('GET', '/centre-profiles/' + f.id)).statusCode, 404);
    assert.equal(
      (await f.call('GET', '/centre-profiles')).json().items.some((r: { id: string }) => r.id === f.id),
      false,
    );
    await f.publish();
    const r = await f.call('GET', '/centre-profiles/' + f.id),
      p = r.json();
    assert.deepEqual(p.reported_services, reported);
    assert.equal(p.occupancy, null);
    assert.equal(p.usable_capacity, null);
    assert.equal(p.admission, 'unavailable');
    for (const secret of [f.profile.contact, f.profile.manager, f.profile.source_evidence]) assert.equal(r.body.includes(secret), false);
    assert.match(String(r.headers['cache-control']), /no-store/);
    clock.advance(3600000);
    assert.equal((await f.call('GET', '/centre-profiles/' + f.id)).statusCode, 404);
    clock.advance(-3600000);
    assert.equal(
      (await f.call('POST', f.path + '/withdraw', f.sa, { client_uuid: randomUUID(), expected_version: (await f.raw()).version }))
        .statusCode,
      200,
    );
    assert.equal((await f.call('GET', '/centre-profiles/' + f.id)).statusCode, 404);
  });
  it('legacy omission preserves services and original command binding; explicit unknown clears', async () => {
    await edit({ ...f.profile, reported_services: reported });
    await f.publish();
    const current = await f.raw();
    const noop = await edit(f.profile);
    assert.equal(noop.response.json().version, current.version);
    assert.ok((await f.raw()).profile_state!.sharing);
    const omitted = await edit({ ...f.profile, address: 'Synthetic legacy address change' });
    assert.deepEqual((await f.raw()).profile_state!.profile.reported_services, reported);
    assert.equal((await f.raw()).profile_state!.sharing, null);
    const cleared = await edit({ ...f.profile, reported_services: unknown });
    assert.deepEqual((await f.raw()).profile_state!.profile.reported_services, unknown);
    assert.deepEqual((await f.call('PATCH', f.path, f.sa, omitted.body)).json(), omitted.response.json());
    assert.equal((await f.raw()).version, cleared.response.json().version);
    assert.equal(
      (await f.call('PATCH', f.path, f.sa, { ...omitted.body, profile: { ...omitted.body.profile, reported_services: reported } }))
        .statusCode,
      409,
    );
  });
  it('CSV updates preserve service reports and immutable row replay without changing CSV format', async () => {
    const i = await importFixture(app);
    const save = await i.call('PATCH', i.path, i.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      profile: { ...i.profile, reported_services: reported },
    });
    assert.equal(save.statusCode, 200, save.body);
    const preview = await i.preview([
      { ...i.fields, centre_id: i.id, expected_version: '2', name: i.profile.name, address: 'Synthetic CSV legacy update' },
    ]);
    const uuid = randomUUID(),
      result = await i.commit(preview, 0, 'Update', uuid, i.sa, true);
    assert.equal(result.json().status, 'Saved', result.body);
    assert.deepEqual((await i.raw()).profile_state!.profile.reported_services, reported);
    const before = await i.raw();
    assert.deepEqual((await i.commit(preview, 0, 'Update', uuid, i.sa, true)).json(), result.json());
    assert.deepEqual(await i.raw(), before);
  });
  it('create and adoption accept exact reports without changing legacy physical fields', async () => {
    const created = await f.call('POST', f.base, f.sa, {
      client_uuid: randomUUID(),
      profile: { ...f.profile, name: 'Synthetic services new ' + randomUUID(), reported_services: reported },
    });
    assert.equal(created.statusCode, 200, created.body);
    assert.deepEqual(
      (await app.deps.store.repo(C.evacuationCentres).require(created.json().entity_id)).profile_state!.profile.reported_services,
      reported,
    );
    const old = (await app.deps.store.repo(C.evacuationCentres).find({ in: { managed_profile: [undefined, false] }, limit: 1 }))[0]!;
    const bar = await app.deps.store.repo(C.barangays).findOne({ name: old.barangay });
    assert.ok(bar);
    const retained = await app.deps.store
      .repo(C.evacuationCentres)
      .update(
        old.id,
        { profile_state: { ...(await f.raw()).profile_state!, profile: { ...f.profile, reported_services: reported } } },
        old.version,
      );
    const adopted = await f.call('POST', f.base + '/' + old.id + '/adopt', f.sa, {
      client_uuid: randomUUID(),
      expected_version: retained.version,
      profile: { ...f.profile, name: old.name, barangay_id: bar.id },
    });
    assert.equal(adopted.statusCode, 200, adopted.body);
    const actual = await app.deps.store.repo(C.evacuationCentres).require(old.id);
    assert.equal(actual.current_occupancy, old.current_occupancy);
    assert.equal(actual.total_capacity, old.total_capacity);
    assert.deepEqual(actual.profile_state!.profile.reported_services, reported);
  });
});
