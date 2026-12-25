import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { FAMILY_LIST_READS } from '../../src/modules/evacuees/service.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { copyRegisteredFamilies, evacuationFixture, SyntheticEvacuationAuthority, syntheticCentres } from '../evacuation-fixtures.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';

interface Item {
  id: string;
  aggregate_id: string;
  family_name: string;
  centre_names: string[];
  request: string;
  created_at: string;
}
const LIST = '/staff/evacuation-assistance-requests';
const MINUTE = 60_000,
  DAY = 1440 * MINUTE;

/** C10 (25 Dec 2026): help a family asked for in the app showed only on that one family's page, so no one was told. */
describe('Help asked in the app and not answered yet, for the staff who can open the family', () => {
  let app: FastifyInstance;
  let clock: ManualClock;
  let f: Awaited<ReturnType<typeof evacuationFixture>>;
  beforeEach(async () => {
    clock = new ManualClock('2026-10-16T00:00:00.000Z');
    // Signed in for the days one of these tests waits.
    app = await buildDemoApp({ AUTH_TOKEN_TTL_S: '864000' }, { clock, evacuationAuthority: new SyntheticEvacuationAuthority(clock) });
    f = await evacuationFixture(app);
  });
  afterEach(() => app.close());

  const list = async (query = '', headers = f.sa) => {
    const r = await f.call('GET', LIST + query, headers);
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as { items: Item[]; next_cursor: string | null };
  };
  const ids = async (query = '', headers = f.sa) => (await list(query, headers)).items.map((i) => i.id);
  /** The family asks in the app, a minute after whatever happened last. */
  const ask = async (request: string) => {
    clock.advance(MINUTE);
    const r = await f.call('POST', '/citizen/own-evacuation/assistance-requests', f.citizen, { client_uuid: randomUUID(), request });
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as Item;
  };
  /** Staff record assistance for the family, a minute after whatever happened last; given just then, or at `occurred_at`. */
  const give = async (occurred_at?: string) => {
    clock.advance(MINUTE);
    const r = await f.call('POST', f.path + '/assistance', f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.current()).version,
      fields: {
        kind: 'Synthetic drinking water',
        provider: 'MSWDO Staff 2',
        occurred_at: occurred_at ?? clock.now().toISOString(),
        follow_up: 'Synthetic follow-up',
        citizen_summary: '',
        private_note: '',
      },
    });
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as { id: string; version: number };
  };
  /** A request saved directly, for a family with no app sign-in of its own in the test. */
  const askFor = (aggregate_id: string, created_at?: string) =>
    app.deps.store
      .repo(C.evacuationRequests)
      .insert(
        { aggregate_id, owner_user_id: f.identity.owner_user_id, request: 'Synthetic request', state: 'requested' },
        created_at ? { created_at } : {},
      );

  it('lists a request with the family and its center until assistance is recorded after it', async () => {
    assert.deepEqual(await list(), { items: [], next_cursor: null });
    const first = await ask('Synthetic: drinking water for five');
    const item = {
      id: first.id,
      aggregate_id: f.id,
      family_name: f.identity.display.family_name,
      centre_names: [] as string[],
      request: 'Synthetic: drinking water for five',
      created_at: first.created_at,
    };
    assert.deepEqual(await list(), { items: [item], next_cursor: null });

    await app.deps.store.repo(C.evacuationCentres).insert({
      id: f.a.id,
      name: 'Sample Center A',
      barangay: 'Matanglad',
      total_capacity: 10,
      current_occupancy: 0,
      services: [],
      amenities: [],
      contact_number: null,
      status: 'Open',
      lat: null,
      lng: null,
      is_sample: true,
    });
    await f.arriveAll();
    assert.deepEqual((await list()).items, [{ ...item, centre_names: ['Sample Center A'] }]);

    const given = await give();
    assert.deepEqual(await list(), { items: [], next_cursor: null });
    // The family's page still has it: only the list of what waits lets it go.
    assert.equal((await f.call('GET', f.path + '/assistance-requests', f.sa)).json().items.length, 1);

    // Asked again: the help given before it is no answer, nor is that help's follow-up being marked done.
    const second = await ask('Synthetic: milk for the baby');
    clock.advance(MINUTE);
    const done = await f.call('POST', `/staff/evacuation-assistance/${given.id}/complete`, f.sa, {
      client_uuid: randomUUID(),
      expected_version: given.version,
      source: 'Synthetic follow-up done',
    });
    assert.equal(done.statusCode, 200, done.body);
    const third = await ask('Synthetic: a blanket');
    assert.deepEqual(await ids(), [second.id, third.id]);
    await give();
    assert.deepEqual(await ids(), []);
  });

  it('counts help by when it was given, not by when it was typed in (25 Dec 2026)', async () => {
    clock.advance(20_000);
    const { id } = await ask('Synthetic: insulin'); // 8:01:20 AM in Milagros
    await give('2026-10-16T07:30:00+08:00');
    assert.deepEqual(await ids(), [id], 'help given before it was asked is no answer, though typed in after');
    await give('2026-10-16T08:00:00+08:00');
    assert.deepEqual(await ids(), [id], 'nor is help of the minute before');
    await give('2026-10-16T08:01:00+08:00');
    assert.deepEqual(await ids(), [], 'the form gives whole minutes, so help of the same minute is');
  });

  it('help already on record when a request is sent is no answer to it, also within the same minute (26 Dec 2026)', async () => {
    await ask('Synthetic: two blankets');
    await give();
    assert.deepEqual(await ids(), []);
    clock.advance(20_000); // still the minute the help was given in
    const again = await askFor(f.id, clock.now().toISOString());
    assert.deepEqual(await ids(), [again.id]);
    await give();
    assert.deepEqual(await ids(), []);
  });

  it('lets go of a family that went home more than 3 days ago, until it is back (25 Dec 2026)', async () => {
    const checkOut = async () => {
      clock.advance(MINUTE);
      const leave = await f.draft('departure', f.identity.member_ids, null);
      const r = await f.call('POST', f.path + '/checkout', f.sa, {
        client_uuid: randomUUID(),
        expected_version: (await f.current()).version,
        draft_id: leave.id,
        centre_versions: await f.versions(),
      });
      assert.equal(r.statusCode, 200, r.body);
    };
    await f.arriveAll();
    const asked = await ask('Synthetic: milk for the baby');
    await checkOut();
    assert.deepEqual(
      (await list()).items.map((i) => [i.id, i.centre_names]),
      [[asked.id, []]],
      'just checked out: somebody can still call them',
    );
    clock.advance(3 * DAY);
    assert.deepEqual(await ids(), [asked.id], 'not yet more than 3 days');
    clock.advance(DAY);
    assert.deepEqual(await ids(), [], '4 days');
    // Nothing was closed: the family's own page and the app still show it.
    for (const [path, headers] of [
      [f.path + '/assistance-requests', f.sa],
      ['/citizen/own-evacuation/assistance-requests', f.citizen],
    ] as const) {
      const r = await f.call('GET', path, headers);
      assert.deepEqual([r.statusCode, r.json().items?.map((i: Item) => i.id)], [200, [asked.id]], path);
    }

    const fromHome = await ask('Synthetic: rice for the house');
    assert.deepEqual(await ids(), [fromHome.id], 'asked after it left, so that check-out says nothing about it');
    const expires_at = new Date(clock.now().getTime() + 60 * MINUTE).toISOString();
    await app.deps.store.repo(syntheticCentres).update(f.a.id, { expires_at });
    await f.arriveAll();
    assert.deepEqual(await ids(), [asked.id, fromHome.id], 'back in a center');
    await checkOut();
    assert.deepEqual(await ids(), [asked.id, fromHome.id], 'the 3 days count from the last check-out');
    clock.advance(4 * DAY);
    assert.deepEqual(await ids(), []);
  });

  it('shows a family only to a person who can open its page', async () => {
    const request = await ask('Synthetic: a place near the door');
    await f.arriveAll();
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const grant = async (scope: 'lgu' | string[], sub = 'evacuee-monitoring', item = 'Evacuee monitoring') => {
      const r = await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
        scope,
        tabs: { sakuna: { subs: [sub], items: { [item]: ['View'] } } },
      });
      assert.equal(r.statusCode, 200, r.body);
    };
    /** The list and the family's own page always agree. */
    const sees = async (expected: boolean, why: string) => {
      assert.equal((await f.call('GET', f.path, viewer)).statusCode, expected ? 200 : 403, why);
      assert.deepEqual(await ids('', viewer), expected ? [request.id] : [], why);
    };
    await grant('lgu', 'command-and-response', 'Command & response');
    assert.equal((await f.call('GET', LIST)).statusCode, 401);
    for (const headers of [f.citizen, viewer]) assert.equal((await f.call('GET', LIST, headers)).statusCode, 403);

    const home = (await app.deps.store.repo(C.barangays).require(f.identity.barangay_id)).name;
    const tawad = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!;
    await grant([home]);
    await sees(false, 'no evacuation office');
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
    const acl = await f.call('PUT', '/staff/evacuation-office-access/' + profile.id, f.sa, {
      expected_version: 0,
      office_ids: [f.office.id],
      receiving_centre_ids: [],
    });
    assert.equal(acl.statusCode, 200, acl.body);
    await sees(true, 'its barangay and its office');
    await grant([tawad.name]);
    await sees(false, 'another barangay');
    // Its barangay and office are this person's; the center it is in is not.
    await grant([home]);
    await app.deps.store.repo(syntheticCentres).update(f.a.id, { barangay_id: tawad.id });
    await sees(false, 'a center in another barangay');
    await grant('lgu');
    await sees(true, 'the whole LGU');
  });

  it('leaves out a family whose page opens for no one until its record is corrected, and keeps the others', async () => {
    const [mixed, blocked] = await copyRegisteredFamilies(app, f.id, 2);
    await askFor(mixed!.id);
    await askFor(blocked!.id);
    const tawad = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!;
    const request = await ask('Synthetic: a phone charger');
    assert.equal((await ids()).length, 3);
    await app.deps.store.repo(C.households).update(mixed!.household_id, { barangay: tawad.name, barangay_id: tawad.id });
    await app.deps.store.repo(C.residentAccounts).update(blocked!.owner_account_id, { blocked: true });
    assert.deepEqual(await ids(), [request.id]);
  });

  it('gives every page to the true end, oldest first, past any number of answered ones', async () => {
    const start = clock.now().getTime();
    const at = (minutes: number) => new Date(start + minutes * MINUTE).toISOString();
    const families = [f.id, ...(await copyRegisteredFamilies(app, f.id, 4)).map((r) => r.id)];
    const open: string[] = [];
    for (let i = 0; i < 40; i++) {
      const { id } = await askFor(families[i % 5]!, at(i));
      // Assistance was recorded for the first two families halfway: what they asked before that is answered.
      if (i % 5 > 1 || i > 20) open.push(id);
    }
    for (const aggregate_id of families.slice(0, 2))
      await app.deps.store.repo(C.evacuationAssistance).insert(
        {
          aggregate_id,
          actor_user_id: randomUUID(),
          kind: 'Synthetic',
          provider: 'MSWDO Staff 2',
          occurred_at: at(20),
          follow_up: 'Synthetic',
          citizen_summary: '',
          private_note: '',
          state: 'follow_up_pending',
          completion_source: null,
          relief_dependency: 'unavailable',
        },
        { created_at: new Date(start + 20.5 * MINUTE).toISOString() },
      );
    assert.ok(open.length > 25 && open.length < 40);
    const seen: string[] = [];
    let page = await list('?limit=10');
    for (;;) {
      seen.push(...page.items.map((i) => i.id));
      if (!page.next_cursor) break;
      assert.equal(page.items.length, 10, 'a page before the last is full');
      page = await list('?limit=10&cursor=' + encodeURIComponent(page.next_cursor));
    }
    assert.deepEqual(seen, open);
    assert.equal((await list()).items.length, 25, 'the default page');

    for (const [query, code] of [
      ['limit=0', 'VALIDATION_FAILED'],
      ['limit=51', 'VALIDATION_FAILED'],
      ['cursor=nope', 'INVALID_CURSOR'],
    ] as const) {
      const r = await f.call('GET', LIST + '?' + query, f.sa);
      assert.deepEqual([r.statusCode, r.json().error.code], [400, code], query);
    }
  });

  it('says there is more when a call ends among answered requests, before the newest one', async () => {
    await app.deps.store.repo(C.evacuationRequests).insertMany(
      Array.from({ length: FAMILY_LIST_READS }, () => ({
        aggregate_id: f.id,
        owner_user_id: f.identity.owner_user_id,
        request: 'Synthetic request',
        state: 'requested' as const,
      })),
    );
    await give();
    clock.advance(MINUTE);
    const { id } = await askFor(f.id);
    const first = await list();
    assert.deepEqual(first.items, []);
    assert.ok(first.next_cursor, 'an empty page is not the end');
    const next = await list('?cursor=' + encodeURIComponent(first.next_cursor));
    assert.deepEqual([next.items.map((i) => i.id), next.next_cursor], [[id], null]);
  });
});
