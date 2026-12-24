// Edge test J12 (25 Dec 2026): a date a person means is a Milagros date. At 01:30 on 25 December in Manila it is still
// 17:30 on the 24th in UTC, and the server refused a baby born that day as "in the future" until 8 AM. X1: in the same
// hours a relief batch good until the 24th still counted as good (the hand-out side is in relief-physical.test.ts).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { Firestore } from 'firebase-admin/firestore';
import { FirebaseAuthProvider } from '../../src/adapters/auth/firebase/provider.ts';
import type { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import type { Deps } from '../../src/container.ts';
import { C } from '../../src/data/collections.ts';
import { AppError } from '../../src/lib/errors.ts';
import { ageOn } from '../../src/modules/residents/profile.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { CitizenOnboarding } from '../../src/wiring/citizen-onboarding.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { reliefFixture } from '../relief-fixtures.ts';
import { caller, staff, verifiedCitizen, type H } from '../request-helpers.ts';

const AT = '2026-12-24T17:30:00.000Z',
  TODAY = '2026-12-25',
  TOMORROW = '2026-12-26';

describe('dates are Milagros dates between midnight and 8 AM (edge test J12)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let ana: Awaited<ReturnType<typeof verifiedCitizen>>;

  before(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock(AT) });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    ana = await verifiedCitizen(app, { first: 'Ana', last: 'Bautista', mobile: '09171230101', barangay: 'Tawad' });
  });
  after(() => app.close());

  it('staff add a baby born today to a household, aged 0; tomorrow is still refused', async () => {
    const h = (await app.deps.store.repo(C.households).find({ limit: 1 }))[0]!;
    const add = (birthdate: string) =>
      call('POST', `/staff/households/${h.id}/members`, sa, { relationship_to_head: 'Son', full_name: 'Sample Newborn', birthdate });
    assert.equal((await add(TOMORROW)).json().error?.code, 'INVALID_BIRTHDATE');
    const r = await add(TODAY);
    assert.equal(r.statusCode, 201, r.body);
    const baby = r
      .json()
      .families.flatMap((f: { members: { full_name: string; age: number }[] }) => f.members)
      .find((m: { full_name: string }) => m.full_name === 'Sample Newborn');
    assert.equal(baby.age, 0);
  });

  it('a resident adds a baby born today in the app; tomorrow is still refused', async () => {
    const add = (birthdate: string) =>
      call('POST', '/citizen/family-members', ana.h, { relationship_to_head: 'Daughter', full_name: 'Sample Baby', birthdate });
    assert.equal((await add(TOMORROW)).json().error?.code, 'INVALID_BIRTHDATE');
    const r = await add(TODAY);
    assert.equal(r.statusCode, 201, r.body);
  });

  it('a profile and a sign-up with a sign-up service on take today and refuse tomorrow', async () => {
    const deps = app.deps as { onboarding?: unknown };
    deps.onboarding = {};
    try {
      const patch = (birthdate: string) => call('PATCH', '/citizen/profile', ana.h, { personal: { birthdate } });
      assert.equal((await patch(TOMORROW)).json().error?.code, 'INVALID_BIRTHDATE');
      const r = await patch(TODAY);
      assert.notEqual(r.json().error?.code, 'INVALID_BIRTHDATE', r.body);
    } finally {
      delete deps.onboarding;
    }
    const signUps = new CitizenOnboarding({} as MemoryEngine, 'local-test', 'unused', 'any', {} as Firestore);
    // The sign-in service itself is never reached: the barangay below does not exist, and it is checked after the date.
    const withAuth = { ...app.deps, auth: Object.create(FirebaseAuthProvider.prototype) } as Deps;
    const register = (birthdate: string) =>
      signUps
        .register(withAuth, {
          client_uuid: '7f1b1c53-7a5a-4c55-9a53-0c2b1f6f2a10',
          first_name: 'Sample',
          last_name: 'Resident',
          birthdate,
          sex: 'Female',
          mobile: '09171230102',
          email: 'sample.resident@example.com',
          password: 'Sample-Pass1',
          barangay: 'No Such Barangay',
          terms_accepted: true,
        } as Parameters<CitizenOnboarding['register']>[1])
        .then(
          () => assert.fail('the unknown barangay is refused'),
          (e: unknown) => (e instanceof AppError ? { code: e.code, message: e.message } : assert.fail(String(e))),
        );
    assert.equal((await register(TOMORROW)).code, 'INVALID_BIRTHDATE');
    const today = await register(TODAY);
    assert.equal(today.code, 'VALIDATION_FAILED');
    assert.match(today.message, /barangay/i);
  });

  it('X1: a batch good until yesterday takes no stock and shows as expired; one good until today still does', async () => {
    const f = await reliefFixture(app);
    const target = (await f.call('GET', '/staff/relief-access-targets/sa', sa)).json();
    const assigned = await f.call('PUT', '/staff/relief-access/' + target.target.profile_id, sa, {
      expected_version: target.access.version,
      office_ids: [f.office.id],
      warehouse_ids: [f.w.id],
    });
    assert.equal(assigned.statusCode, 200, assigned.body);
    const batch = async (expires_on: string) => {
      const lot = await f.call('POST', '/staff/relief-lots', sa, {
        client_uuid: randomUUID(),
        data: { warehouse_id: f.w.id, item_id: f.i.id, lot_code: 'Sample ' + expires_on, expiry_kind: 'known', expires_on },
      });
      assert.equal(lot.statusCode, 200, lot.body);
      const id = lot.json().id as string;
      const opened = await f.call('POST', `/staff/relief-lots/${id}/opening`, sa, {
        client_uuid: randomUUID(),
        expected_version: 1,
        expected_item_version: f.i.version,
        fields: { quantity: '10', occurred_at: AT, source: 'Generated count sheet', reason: 'Generated opening' },
      });
      assert.equal(opened.statusCode, 200, opened.body);
      return id;
    };
    const receive = (lot: string) =>
      f.call('POST', `/staff/relief-lots/${lot}/receive`, sa, {
        client_uuid: randomUUID(),
        expected_version: 2,
        expected_item_version: f.i.version,
        fields: f.physical,
      });
    const old = await batch('2026-12-24'),
      good = await batch(TODAY);
    const refused = await receive(old);
    assert.equal(refused.statusCode, 422, refused.body);
    assert.equal(refused.json().error.details.reason, 'EXPIRED');
    const received = await receive(good);
    assert.equal(received.statusCode, 200, received.body);
    const overview = (await call('GET', '/staff/command-overview', sa)).json();
    const lots = overview.stock.data.groups.flatMap((g: { lots: { lot_id: string; expired: boolean }[] }) => g.lots);
    const expired = (id: string) => lots.find((l: { lot_id: string }) => l.lot_id === id).expired;
    assert.deepEqual([expired(old), expired(good)], [true, false]);
  });

  it('a birthday counts from midnight in Milagros, so an age rule opens on the day itself', () => {
    const at = new Date(AT);
    assert.equal(ageOn('1966-12-25', at), 60, 'turned 60 today');
    assert.equal(ageOn('1966-12-26', at), 59, 'turns 60 tomorrow');
    assert.equal(ageOn(TODAY, at), 0);
    // 23:30 on 24 December in Manila: not yet.
    assert.equal(ageOn('1966-12-25', new Date('2026-12-24T15:30:00.000Z')), 59);
    assert.equal(ageOn('2004-02-29', new Date('2026-02-27T16:30:00.000Z')), 21, '28 February in Manila');
    assert.equal(ageOn('2004-02-29', new Date('2026-02-28T16:30:00.000Z')), 22, '1 March in Manila');
    assert.equal(ageOn(null, at), null);
  });
});
