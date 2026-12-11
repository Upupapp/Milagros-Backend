import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { create } from '../../src/modules/centres/service.ts';
import { bearer, buildDemoApp, buildTestApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';

const SAMPLES = ['Sample Centre: Bacolod', 'Sample Centre: Jamorawon', 'Sample Centre: Matanglad', 'Sample Centre: Tawad'];
const STAFF_SAMPLES = ['Barangay San Antonio Hall', 'Poblacion East Covered Court', 'Tawad Elementary School'];
const DAY = 86_400_000;
interface PublicCentre {
  id: string;
  name: string;
  barangay: string;
  address: string;
  reported_capacity: number | null;
  latitude: number | null;
  reported_status: string;
  expires_at: string;
  admission: string;
}

const publicList = async (app: FastifyInstance) => {
  const res = await caller(app)('GET', '/centre-profiles?limit=50');
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as { items: PublicCentre[]; availability: string };
};
const legacyList = async (app: FastifyInstance) =>
  (await caller(app)('GET', '/evacuation-centres')).json().items as { name: string; is_sample: boolean }[];

describe('BE-09b demo seed: sample centre profiles residents see on GET /centre-profiles', () => {
  const clock = new ManualClock('2026-11-12T01:00:00.000Z');
  let app: FastifyInstance;
  const reboots: FastifyInstance[] = [];
  const reboot = async (days: number) => {
    clock.advance(days * DAY);
    const next = await buildDemoApp({ SEED_DEMO_CENTRES: 'true' }, { clock, store: app.deps.store });
    reboots.push(next);
    return next;
  };
  const history = async () => {
    const out: Record<string, string[]> = {};
    for (const r of await app.deps.store.repo(C.evacuationCentres).all({ managed_profile: true }))
      out[r.name] = (await app.deps.store.repo(C.centreHistory).all({ centre_id: r.id })).map((h) => h.action).sort();
    return out;
  };

  before(async () => {
    app = await buildDemoApp({ SEED_DEMO_CENTRES: 'true' }, { clock });
  });
  after(async () => {
    for (const r of reboots) await r.close();
    await app.close();
  });

  it('shares four sample profiles publicly, named as samples, with nothing presented as real', async () => {
    const list = await publicList(app);
    assert.equal(list.availability, 'available');
    assert.deepEqual(list.items.map((c) => c.name).sort(), SAMPLES);
    for (const c of list.items) {
      assert.equal(c.name, `Sample Centre: ${c.barangay}`);
      assert.match(c.address, /^Sample address only/);
      assert.equal(c.reported_capacity, null);
      assert.equal(c.latitude, null);
      assert.equal(c.reported_status, 'Standby');
      assert.equal(c.admission, 'unavailable');
      assert.equal(c.expires_at, new Date(clock.now().getTime() + 90 * DAY).toISOString());
      assert.equal((await caller(app)('GET', `/centre-profiles/${c.id}`)).statusCode, 200);
    }
  });

  it('marks them samples durably, and leaves the staff sample centres in GET /evacuation-centres', async () => {
    for (const r of await app.deps.store.repo(C.evacuationCentres).all({ managed_profile: true })) {
      assert.equal(r.is_sample, true);
      assert.equal(r.profile_state!.sample_origin, true);
    }
    const sa = bearer(await signIn(app, staff('sa')));
    const staffView = (await caller(app)('GET', '/staff/centre-profiles?limit=50', sa)).json().items as {
      state: { sample_origin: boolean; profile: { name: string } };
    }[];
    assert.deepEqual(
      staffView.map((c) => [c.state.profile.name, c.state.sample_origin]).sort(),
      SAMPLES.map((n) => [n, true]),
    );
    const legacy = await legacyList(app);
    assert.deepEqual(legacy.map((c) => c.name).sort(), STAFF_SAMPLES);
    assert.ok(legacy.every((c) => c.is_sample));
  });

  it('stays shared across reboots without duplicates, renews near expiry, and respects a staff withdrawal', async () => {
    assert.deepEqual(await history(), Object.fromEntries(SAMPLES.map((n) => [n, ['create', 'share']])));
    await reboot(1); // nothing to do
    assert.deepEqual(await history(), Object.fromEntries(SAMPLES.map((n) => [n, ['create', 'share']])));
    // Staff withdraw one through the route.
    const sa = bearer(await signIn(app, staff('sa')));
    const tawad = (await app.deps.store.repo(C.evacuationCentres).findOne({ name: 'Sample Centre: Tawad' }))!;
    const w = await caller(app)('POST', `/staff/centre-profiles/${tawad.id}/withdraw`, sa, {
      client_uuid: randomUUID(),
      expected_version: tawad.version,
    });
    assert.equal(w.statusCode, 200, w.body);
    const later = await reboot(69); // 20 days of sharing left: renew
    assert.equal(await app.deps.store.repo(C.evacuationCentres).count({ managed_profile: true }), 4);
    const h = await history();
    for (const n of SAMPLES.filter((x) => x !== 'Sample Centre: Tawad')) assert.deepEqual(h[n], ['create', 'share', 'share'], n);
    assert.deepEqual(h['Sample Centre: Tawad'], ['create', 'share', 'withdraw']);
    const list = await publicList(later);
    assert.equal(list.availability, 'available');
    assert.deepEqual(
      list.items.map((c) => c.name).sort(),
      SAMPLES.filter((x) => x !== 'Sample Centre: Tawad'),
    );
    assert.deepEqual((await legacyList(later)).map((c) => c.name).sort(), STAFF_SAMPLES);
  });

  it("the sample option is the seed's alone: the route refuses it, and create refuses a non-demo actor", async () => {
    const sa = bearer(await signIn(app, staff('sa')));
    const barangay = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!;
    const profile = {
      name: 'Route sample try',
      barangay_id: barangay.id,
      address: 'x',
      manager: 'x',
      contact: '',
      reported_capacity: null,
      reported_status: 'Standby',
      latitude: null,
      longitude: null,
      location_source: '',
      source_evidence: 'x',
    };
    assert.equal(
      (await caller(app)('POST', '/staff/centre-profiles', sa, { client_uuid: randomUUID(), profile, sample: true })).statusCode,
      400,
    );
    const user = (await app.deps.store.repo(C.users).findOne({ person_id: 'sa' }))!;
    const req = {
      server: app,
      auth: { identity: { uid: user.auth_uid }, user: { ...user, demo: false } },
      headers: {},
      id: 't',
      params: {},
      routeOptions: { url: '/staff/centre-profiles' },
    } as unknown as FastifyRequest;
    await assert.rejects(
      app.deps.store.run((tx) =>
        create(req, tx, { client_uuid: randomUUID(), profile: profile as never }, undefined, undefined, { sample: true }),
      ),
      (e: { code?: string }) => e.code === 'CENTRE_SAMPLE_DEMO_ONLY',
    );
  });
});

describe('BE-09b: no sample centre profiles outside the demo seed', () => {
  it('a production app and a non-demo test app share none', async () => {
    for (const overrides of [
      { NODE_ENV: 'production', AUTH_PROVIDER: 'none', SEED_DEMO_CENTRES: 'true' },
      { SEED_DEMO_CENTRES: 'true' },
    ] as const) {
      const app = await buildTestApp(overrides);
      try {
        const list = await publicList(app);
        assert.deepEqual([list.availability, list.items.length], ['unavailable', 0]);
        assert.equal(await app.deps.store.repo(C.evacuationCentres).count({ managed_profile: true }), 0);
        assert.deepEqual((await legacyList(app)).map((c) => c.name).sort(), STAFF_SAMPLES);
      } finally {
        await app.close();
      }
    }
  });
});
