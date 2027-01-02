// Somebody who is listed as a member of another household, while their own is empty, is one of its people and no second
// household (2 Jan 2027, src/modules/registry/people.ts `householdsOnPaper`): the list, the counts and the files agree.
// Synthetic people only.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

interface Home {
  id: string;
  /** The account of the head, and their own record. */
  account: string;
  head: string;
  name: string;
  birthdate: string;
}

describe('a person listed in another household, with an empty household of their own', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;

  before(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-04T01:00:00.000Z') });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  after(() => app.close());

  const store = () => app.deps.store;
  /** Somebody staff added to the registry: they get a household of their own. */
  async function made(firstName: string, lastName: string, more: object = {}): Promise<Home> {
    const who = { firstName, lastName, birthdate: '1984-06-02', sex: 'Female', barangay: 'Tawad', classes: [], ...more };
    const r = await call('POST', '/staff/residents', sa, who);
    assert.equal(r.statusCode, 201, r.body);
    const account = r.json().id as string;
    const family = (await store().repo(C.families).findOne({ owner_account_id: account }))!;
    return {
      id: family.household_id,
      account,
      head: family.head_individual_id,
      name: `${firstName} ${lastName}`,
      birthdate: who.birthdate,
    };
  }
  /** Lists somebody in a household; answers the id of their row. */
  async function add(home: Home, full_name: string, more: object = {}): Promise<string> {
    const member = { full_name, relationship_to_head: 'Son', birthdate: '2012-01-02', ...more };
    const r = await call('POST', `/staff/households/${home.id}/members`, sa, member);
    assert.equal(r.statusCode, 201, r.body);
    return (r.json().families[0].members as { id: string }[]).at(-1)!.id;
  }
  const link = (home: Home, who: Home, relationship_to_head = 'Spouse') =>
    add(home, who.name, { relationship_to_head, birthdate: who.birthdate, linked_account_id: who.account });
  const remove = async (home: Home, row: string) => {
    const r = await call('DELETE', `/staff/households/${home.id}/members/${row}`, sa);
    assert.equal(r.statusCode, 200, r.body);
  };

  /** How many households there are, in the list, on the overview and in the file; and how many people. */
  async function counted(place = 'Tawad', more = '') {
    const barangay = (await store().repo(C.barangays).findOne({ name: place }))!;
    const list = await call('GET', `/staff/households?barangay=${place}&limit=1${more}`, sa);
    const overview = await call('GET', `/staff/resident-analytics?barangay_id=${barangay.id}${more}`, sa);
    const people = await call('GET', `/staff/registry/people?barangay=${place}&limit=1${more}`, sa);
    const file = await call('GET', `/staff/registry/exports/households?format=csv&barangay=${place}${more}`, sa);
    for (const r of [list, overview, people, file]) assert.equal(r.statusCode, 200, r.body);
    return {
      homes: [list.json().total as number, overview.json().households.data.households as number, Number(file.headers['x-export-rows'])],
      people: people.json().total as number,
      file: file.body,
    };
  }
  const plus = (homes: number[], n: number) => homes.map((x) => x + n);
  /** The lines of a household in the file: the number in Members, and the names. */
  const inFile = (file: string, household: string) =>
    file
      .split('\r\n')
      .filter((line) => line.startsWith(`${household},`))
      .map((line) => ({
        members: Number(/,Tawad,[^,]*,(\d+),/.exec(line)?.[1]),
        names: line.slice(line.lastIndexOf(',') + 1).split('; '),
      }));
  const personNamed = async (name: string) =>
    (await call('GET', `/staff/registry/people?barangay=Tawad&life=all&q=${encodeURIComponent(name)}`, sa)).json().items[0];

  it('counts once, as a member there: in the list, the counts, the file and on their own page', async () => {
    const juan = await made('Juan', 'Kamias', { sex: 'Male' });
    await add(juan, 'Ben Kamias');
    const ana = await made('Ana', 'Molina');
    const was = await counted();
    await link(juan, ana);
    const now = await counted();
    assert.deepEqual(now.homes, plus(was.homes, -1));
    assert.equal(now.people, was.people, 'nobody is lost, and nobody counts twice');
    assert.deepEqual(inFile(now.file, 'Kamias household'), [
      { members: 3, names: ['Juan Kamias (Head)', 'Ben Kamias (Son)', 'Ana Molina (Spouse)'] },
    ]);
    assert.deepEqual(inFile(now.file, 'Molina household'), []);
    // their name opens the household they live in, and no second one
    assert.deepEqual(
      (await call('GET', '/staff/households?barangay=Tawad&q=Molina', sa)).json().items.map((h: { id: string }) => h.id),
      [juan.id],
    );
    const row = await personNamed('Ana Molina');
    assert.deepEqual([row.household_id, row.household, row.relationship], [juan.id, 'Kamias household', 'Spouse']);
    // "Open the household" on their page opens the one they live in.
    assert.equal((await call('GET', `/staff/residents/${ana.account}`, sa)).json().householdId, juan.id);
    assert.equal((await call('GET', `/staff/residents/${juan.account}`, sa)).json().householdId, juan.id);
  });

  it('the list finds a household by anybody who lives there, and the page says who signs in to the app', async () => {
    const jose = await made('Jose', 'Hanapin', { sex: 'Male' });
    const nena = await made('Nena', 'Ibang-apelyido');
    await link(jose, nena);
    const gone = await add(jose, 'Berto Umalis Hanapbuhay');
    await store().repo(C.familyMembers).update(gone, { moved_out_on: '2026-09-01' });
    const find = async (q: string) =>
      (await call('GET', `/staff/households?q=${encodeURIComponent(q)}`, sa)).json().items as { id: string; found_member: string | null }[];
    // by the name of a member, in any order, or by that member's own resident number
    const no = (await store().repo(C.residentAccounts).get(nena.account))!.resident_no;
    for (const q of ['Nena', 'ibang-apelyido, nena', no])
      assert.deepEqual(
        (await find(q)).map((h) => [h.id, h.found_member]),
        [[jose.id, 'Nena Ibang-apelyido']],
        q,
      );
    // by the head: nobody else needs to be named
    assert.deepEqual(
      (await find('Jose Hanapin')).map((h) => [h.id, h.found_member]),
      [[jose.id, null]],
    );
    assert.deepEqual(await find('Berto Umalis'), [], 'somebody who moved out is not found there');

    const page = await call('GET', `/staff/households/${jose.id}`, sa);
    assert.equal(page.json().head.uses_app, false, 'staff made the record');
    assert.deepEqual(
      (page.json().families[0].members as { uses_app: boolean }[]).map((m) => m.uses_app),
      [false, false],
    );
    await store().repo(C.residentAccounts).update(nena.account, { user_id: 'user-hanapin' });
    const again = await call('GET', `/staff/households/${jose.id}`, sa);
    assert.deepEqual(
      (again.json().families[0].members as { uses_app: boolean }[]).map((m) => m.uses_app),
      [true, false],
    );
  });

  it('removed from the other household, their own is back in every list', async () => {
    const lito = await made('Lito', 'Balete', { sex: 'Male' });
    const nora = await made('Nora', 'Yakal');
    const was = await counted();
    const row = await link(lito, nora);
    assert.deepEqual((await counted()).homes, plus(was.homes, -1));
    await remove(lito, row);
    const now = await counted();
    assert.deepEqual([now.homes, now.people], [was.homes, was.people]);
    assert.deepEqual(inFile(now.file, 'Yakal household'), [{ members: 1, names: ['Nora Yakal (Head)'] }]);
    assert.equal((await call('GET', `/staff/residents/${nora.account}`, sa)).json().householdId, nora.id);
  });

  it('their own household counts while somebody is listed in it, or another family', async () => {
    const mario = await made('Mario', 'Talisay', { sex: 'Male' });
    const celia = await made('Celia', 'Apitong');
    await link(mario, celia);
    const empty = await counted();

    const child = await add(celia, 'Carlo Apitong');
    const withChild = await counted();
    assert.deepEqual(withChild.homes, plus(empty.homes, 1));
    assert.equal(withChild.people, empty.people + 1);
    assert.deepEqual(inFile(withChild.file, 'Apitong household'), [{ members: 2, names: ['Celia Apitong (Head)', 'Carlo Apitong (Son)'] }]);
    assert.deepEqual(
      inFile(withChild.file, 'Talisay household'),
      [{ members: 1, names: ['Mario Talisay (Head)'] }],
      'she is named once, in her own',
    );
    await remove(celia, child);
    assert.deepEqual((await counted()).homes, empty.homes);

    const families = async (other_families: object[]) => {
      const r = await call('PATCH', `/staff/households/${celia.id}`, sa, { other_families });
      assert.equal(r.statusCode, 200, r.body);
    };
    await families([{ family_name: 'Lauan', head_name: 'Pablo Lauan', members: [] }]);
    const withFamily = await counted();
    assert.deepEqual(withFamily.homes, plus(empty.homes, 1));
    assert.deepEqual(inFile(withFamily.file, 'Apitong household'), [
      { members: 2, names: ['Celia Apitong (Head)', 'Pablo Lauan (Head of the Lauan family)'] },
    ]);
    await families([]);
    assert.deepEqual((await counted()).homes, empty.homes);
  });

  it('a blocked account changes nothing; somebody who died is not named, and adds no household', async () => {
    const pedro = await made('Pedro', 'Guijo', { sex: 'Male' });
    const sol = await made('Sol', 'Dao');
    const row = await link(pedro, sol);
    const linked = await counted();
    await store().repo(C.residentAccounts).update(sol.account, { blocked: true });
    const blocked = await counted();
    assert.deepEqual([blocked.homes, blocked.people], [linked.homes, linked.people]);
    assert.deepEqual(inFile(blocked.file, 'Guijo household'), [{ members: 2, names: ['Pedro Guijo (Head)', 'Sol Dao (Spouse)'] }]);

    // As an approved barangay update writes it: in the household and on their own record.
    await store().repo(C.familyMembers).update(row, { deceased_on: '2026-09-01' });
    await store().repo(C.individuals).update(sol.head, { deceased_on: '2026-09-01' });
    const died = await counted();
    assert.deepEqual(died.homes, linked.homes);
    assert.equal(died.people, linked.people - 1);
    assert.deepEqual(inFile(died.file, 'Guijo household'), [{ members: 1, names: ['Pedro Guijo (Head)'] }]);
    assert.deepEqual(inFile(died.file, 'Dao household'), []);
  });

  it('somebody who moved out of the other household only has their own again', async () => {
    const rico = await made('Rico', 'Malugai', { sex: 'Male' });
    const tess = await made('Tess', 'Bitaog');
    const was = await counted();
    const row = await link(rico, tess, 'Sibling');
    await store().repo(C.familyMembers).update(row, { moved_out_on: '2026-09-01' });
    const now = await counted();
    assert.deepEqual([now.homes, now.people], [was.homes, was.people]);
    assert.deepEqual(inFile(now.file, 'Bitaog household'), [{ members: 1, names: ['Tess Bitaog (Head)'] }]);
    assert.deepEqual(inFile(now.file, 'Malugai household'), [{ members: 1, names: ['Rico Malugai (Head)'] }]);
  });

  it('in two barangays each one keeps its household: every barangay has its own list', async () => {
    const vic = await made('Vic', 'Anahaw', { sex: 'Male' });
    const weng = await made('Weng', 'Buri', { barangay: 'Bacolod' });
    const was = [(await counted()).homes, (await counted('Bacolod')).homes];
    await link(vic, weng);
    assert.deepEqual([(await counted()).homes, (await counted('Bacolod')).homes], was);
  });

  it('with a sector chosen, the household they live in is the one that counts', async () => {
    const pia = await made('Pia', 'Mabolo');
    const luz = await made('Luz', 'Narra', { birthdate: '1950-02-03' });
    const seniors = '&sector=senior';
    const was = await counted('Tawad', seniors);
    await link(pia, luz, 'Mother');
    const now = await counted('Tawad', seniors);
    assert.deepEqual([now.homes, now.people], [was.homes, was.people], 'one household with a senior before, one after');
    const found = async (q: string) =>
      (await call('GET', `/staff/households?barangay=Tawad${seniors}&q=${q}`, sa)).json().items.map((h: { id: string }) => h.id);
    assert.deepEqual([await found('Mabolo'), await found('Narra')], [[pia.id], [pia.id]]);
  });

  it('the empty household of an account settled as a second one of the same person is left out everywhere', async () => {
    const kept = await made('Quirina', 'Dalandan');
    const was = await counted();
    const second = await made('Quirina', 'Dalandan-Cruz', { birthdate: '1984-06-03' });
    assert.deepEqual((await counted()).homes, plus(was.homes, 1));
    await store()
      .repo(C.duplicateCandidates)
      .insert({
        ref: 'DUP-2026-9003',
        a_account_id: kept.account,
        b_account_id: second.account,
        barangay: 'Tawad',
        barangay_id: (await store().repo(C.residentAccounts).require(kept.account)).barangay_id,
        match: { rule: 'mobile', fields: ['mobile'], score: 90 },
        detected_by: 'scan',
        status: 'settled',
        resolution: 'same',
        citizen_response: null,
        citizen_responded_at: null,
        merged_request_ids: [],
        decided_by_user_id: null,
        decided_by: null,
        decided_at: '2026-10-04T01:00:00.000Z',
        history: [],
      });
    await store().repo(C.residentAccounts).update(second.account, { blocked: true });
    const now = await counted();
    assert.deepEqual([now.homes, now.people], [was.homes, was.people]);
    assert.equal((await call('GET', `/staff/residents/${second.account}`, sa)).json().householdId, kept.id);

    // The household of the kept account goes into another one: one household less, and the empty one doesn't come back for it.
    const third = await made('Tomasa', 'Kalumpang');
    const before = await counted();
    const look = (await call('GET', `/staff/households/${third.id}/combine?with=${kept.id}&head=${third.account}`, sa)).json();
    const r = await call('POST', `/staff/households/${third.id}/combine`, sa, {
      other_id: kept.id,
      head_account_id: third.account,
      seen: look.seen,
      people: look.joining.map((j: { person: string }) => ({ person: j.person, relationship_to_head: 'Other Relative' })),
      remove_named: [],
    });
    assert.equal(r.statusCode, 200, r.body);
    const after = await counted();
    assert.deepEqual([after.homes, after.people], [plus(before.homes, -1), before.people]);
  });

  it('combining the empty household into the one they live in changes no number', async () => {
    const dino = await made('Dino', 'Lumbayao', { sex: 'Male' });
    const faye = await made('Faye', 'Kalumpit');
    await link(dino, faye);
    const was = await counted();
    const look = await call('GET', `/staff/households/${dino.id}/combine?with=${faye.id}&head=${dino.account}`, sa);
    assert.equal(look.statusCode, 200, look.body);
    const { head, seen } = look.json() as { head: string; seen: string };
    const body = { other_id: faye.id, head_account_id: head, seen, people: [], remove_named: [] };
    const r = await call('POST', `/staff/households/${dino.id}/combine`, sa, body);
    assert.equal(r.statusCode, 200, r.body);
    const now = await counted();
    assert.deepEqual([now.homes, now.people], [was.homes, was.people]);
    assert.deepEqual(inFile(now.file, 'Lumbayao household'), [{ members: 2, names: ['Dino Lumbayao (Head)', 'Faye Kalumpit (Spouse)'] }]);
  });
});
