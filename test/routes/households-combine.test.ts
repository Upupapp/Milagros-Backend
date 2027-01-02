// Two households become one (2 Jan 2027, src/modules/residents/combine.ts). Synthetic people only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';
import { C, type VulnerabilityRow } from '../../src/data/collections.ts';
import type { CombineAnswer } from '../../src/modules/residents/combine.ts';
import { recipientAliases } from '../../src/modules/residents/identity-aliases.ts';
import { ensureVulnerability } from '../../src/modules/residents/vulnerability.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { damageFixture } from '../damage-fixtures.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { caller, notesFor, staff, verifiedCitizen, type H } from '../request-helpers.ts';

type Preview = z.infer<typeof CombineAnswer>;
interface Home {
  id: string;
  family: string;
  /** The account of the head, and their own record. */
  account: string;
  head: string;
  barangay_id: string;
}
/** What staff choose on the page; left out, everybody who may be one person is two, and everybody is an other relative. */
interface Choice {
  head?: Home;
  people?: object[];
  remove_named?: string[];
}
interface Page {
  id: string;
  families: {
    members: {
      id: string;
      full_name: string;
      relationship_to_head: string;
      linked_account_id: string | null;
      four_ps_since: string | null;
    }[];
  }[];
  other_families: { family_id: string; family_name: string }[];
  counts: { families: number; residents: number };
  combined?: { household_id: string }[];
}
const peopleOf = (page: Page) => page.families[0]!.members;

/** What these tests do with households, as staff do it on the page. */
function kit(app: FastifyInstance, sa: H) {
  const call = caller(app);
  const { store } = app.deps;
  let signUps = 0;

  async function homeOf(account: string): Promise<Home> {
    const h = (await store.repo(C.households).findOne({ owner_account_id: account }))!;
    const f = (await store.repo(C.families).findOne({ owner_account_id: account }))!;
    return { id: h.id, family: f.id, account, head: f.head_individual_id, barangay_id: h.barangay_id };
  }
  /** The household of somebody whom staff added by hand: nobody signs in with it. */
  async function made(firstName: string, lastName: string, more: object = {}): Promise<Home> {
    const who = { firstName, lastName, birthdate: '1984-06-02', sex: 'Female', barangay: 'Tawad', classes: [], ...more };
    const r = await call('POST', '/staff/residents', sa, who);
    assert.equal(r.statusCode, 201, r.body);
    return homeOf(r.json().id);
  }
  /** Somebody verified who has opened their household in the app. */
  async function signedUp(first: string, last: string, barangay = 'Tawad') {
    const mobile = `0917125${String(++signUps).padStart(4, '0')}`;
    const who = await verifiedCitizen(app, { first, last, mobile, barangay });
    assert.equal((await call('GET', '/citizen/household', who.h)).statusCode, 200);
    return { ...who, home: await homeOf(who.accountId) };
  }
  /** Lists somebody in a household; answers the id of their row. */
  async function add(home: Home, full_name: string, more: object = {}): Promise<string> {
    const member = { full_name, relationship_to_head: 'Son', birthdate: '2012-01-02', ...more };
    const r = await call('POST', `/staff/households/${home.id}/members`, sa, member);
    assert.equal(r.statusCode, 201, r.body);
    return peopleOf(r.json() as Page).at(-1)!.id;
  }
  const membersIn = (home: Home) => store.repo(C.familyMembers).find({ where: { household_id: home.id } });

  const preview = (a: Home, b: Home, head?: Home, by = sa) =>
    call('GET', `/staff/households/${a.id}/combine?with=${b.id}${head ? `&head=${head.account}` : ''}`, by);
  async function looked(a: Home, b: Home, head?: Home): Promise<Preview> {
    const r = await preview(a, b, head);
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as Preview;
  }
  async function bodyOf(a: Home, b: Home, choice: Choice = {}) {
    const p = await looked(a, b, choice.head);
    const people = p.joining
      .filter((j) => j.match?.kind !== 'same')
      .map((j) => ({ person: j.person, relationship_to_head: 'Other Relative', ...(j.match ? { same_as: null } : {}) }));
    return {
      other_id: b.id,
      head_account_id: p.head,
      seen: p.seen,
      people: choice.people ?? people,
      remove_named: choice.remove_named ?? [],
    };
  }
  const send = (a: Home, body: object, by = sa) => call('POST', `/staff/households/${a.id}/combine`, by, body);
  async function combined(a: Home, b: Home, choice: Choice = {}): Promise<Page> {
    const r = await send(a, await bodyOf(a, b, choice));
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as Page;
  }
  /** Every row that a combine may write, with its version. */
  async function everything(): Promise<string> {
    const rows: { id: string; version: number }[] = [
      ...(await store.repo(C.households).all()),
      ...(await store.repo(C.families).all()),
      ...(await store.repo(C.familyMembers).all()),
      ...(await store.repo(C.individuals).all()),
      ...(await store.repo(C.residentAccounts).all()),
      ...(await store.repo(C.vulnerability).all()),
      ...(await store.repo(C.profileChanges).all()),
      ...(await store.repo(C.canonicalMemberAliases).all()),
    ];
    return rows
      .map((r) => `${r.id}:${r.version}`)
      .sort()
      .join('|');
  }
  /** The save is refused, and not one row was written. */
  async function refused(a: Home, body: object, code: string, status = 409, by = sa) {
    const was = await everything();
    const r = await send(a, body, by);
    assert.deepEqual([r.statusCode, r.json().error?.code], [status, code], r.body);
    assert.equal(await everything(), was, 'nothing is written');
    return r.json().error as { message: string; details: Record<string, unknown> | null };
  }
  const audits = (home: Home) => store.repo(C.auditLog).all({ action: 'household.combine', entity_id: home.id });
  return { homeOf, made, signedUp, add, membersIn, preview, looked, bodyOf, send, combined, everything, refused, audits };
}

describe('two households into one', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let k: ReturnType<typeof kit>;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    k = kit(app, sa);
  });
  after(() => app.close());

  /** The sample viewer with these actions on Households, for the whole town or for some barangays. */
  async function viewer(actions: string[], scope: 'lgu' | string[] = 'lgu'): Promise<H> {
    const r = await call('PUT', '/staff/users/viewer/grants', sa, {
      scope,
      tabs: { residents: { subs: ['households'], items: { Households: actions } } },
    });
    assert.equal(r.statusCode, 200, r.body);
    return bearer(await signIn(app, staff('viewer')));
  }

  it('everybody of the other household comes in with the id they have, its head linked to their account, and it is closed', async () => {
    const alon = await k.made('Celia', 'Alon');
    const paolo = await k.add(alon, 'Paolo Alon');
    const liza = await k.add(alon, 'Liza Alon', {
      relationship_to_head: 'Daughter',
      birthdate: '2014-05-06',
      is_four_ps_beneficiary: true,
      four_ps_since: '2019-03',
    });
    const baybay = await k.made('Dante', 'Baybay', { sex: 'Male', birthdate: '1982-09-10' });
    const nena = await k.add(baybay, 'Nena Baybay', { relationship_to_head: 'Daughter' });

    const was = await k.everything();
    const p = await k.looked(baybay, alon);
    assert.equal(await k.everything(), was, 'looking writes nothing');
    assert.deepEqual([p.staying_id, p.head, p.people_after], [baybay.id, baybay.account, 5]);
    assert.deepEqual(
      p.households.map((h) => [h.id, h.family_name, h.head.name, h.head.available, h.barangay, h.people]),
      [
        [baybay.id, 'Baybay', 'Dante Baybay', true, 'Tawad', 2],
        [alon.id, 'Alon', 'Celia Alon', true, 'Tawad', 3],
      ],
    );
    assert.deepEqual(
      p.staying.map((x) => [x.name, x.relationship]),
      [
        ['Dante Baybay', 'Head'],
        ['Nena Baybay', 'Daughter'],
      ],
    );
    assert.deepEqual(
      p.joining.map((j) => [j.person, j.name, j.relationship_now, j.already_listed, j.match]),
      [
        ['head', 'Celia Alon', null, false, null],
        [paolo, 'Paolo Alon', 'Son', false, null],
        [liza, 'Liza Alon', 'Daughter', false, null],
      ],
    );
    assert.deepEqual([p.blocks, p.warnings.map((w) => w.code)], [[], ['COMBINE_NEEDS']]);

    const page = await k.combined(baybay, alon, {
      people: [
        { person: 'head', relationship_to_head: 'Sibling' },
        { person: paolo, relationship_to_head: 'Other Relative' },
        { person: liza, relationship_to_head: 'Other Relative' },
      ],
    });
    const rows = peopleOf(page);
    assert.equal(page.id, baybay.id);
    assert.deepEqual(
      rows.map((m) => [m.full_name, m.relationship_to_head, m.linked_account_id]),
      [
        ['Nena Baybay', 'Daughter', null],
        ['Celia Alon', 'Sibling', alon.account],
        ['Paolo Alon', 'Other Relative', null],
        ['Liza Alon', 'Other Relative', null],
      ],
    );
    assert.deepEqual([rows[0]!.id, rows[2]!.id, rows[3]!.id], [nena, paolo, liza]);
    assert.deepEqual([rows[3]!.four_ps_since, page.counts], ['2019-03', { families: 1, residents: 5 }]);
    const mark = { household_id: alon.id, family_name: 'Alon', head_name: 'Celia Alon', head_account_id: alon.account };
    assert.deepEqual(page.combined, [{ ...mark, at: clock.now().toISOString() }]);

    // Closed, not deleted: it opens the household that stayed, and nothing can be changed in it.
    const closed = await app.deps.store.repo(C.households).require(alon.id);
    const family = await app.deps.store.repo(C.families).require(alon.family);
    assert.deepEqual([closed.combined_into, family.combined_into], [baybay.id, baybay.family]);
    assert.equal((await k.membersIn(alon)).length, 0);
    for (const ref of [alon.id, alon.account]) assert.equal((await call('GET', `/staff/households/${ref}`, sa)).json().id, baybay.id);
    const old = await call('PATCH', `/staff/households/${alon.id}`, sa, { household: { number_of_rooms: 4 } });
    assert.deepEqual([old.statusCode, old.json().error?.code], [409, 'HOUSEHOLD_COMBINED'], old.body);
    assert.equal(
      old.json().error.message,
      'The Alon household was already combined with the Baybay household. Dante Baybay is the head. Open that household to make the change there.',
    );

    // One line in the record of what staff did, with ids only; the histories of both heads say it in full.
    const [line, ...more] = await k.audits(baybay);
    assert.equal(more.length, 0);
    assert.deepEqual(line!.before, {
      household_id: alon.id,
      family_id: alon.family,
      head_account_id: alon.account,
      member_ids: [paolo, liza],
    });
    assert.deepEqual(line!.after, {
      closed_household_id: alon.id,
      head_account_id: baybay.account,
      moved_member_ids: [rows[1]!.id, paolo, liza],
      removed_member_ids: [],
      removed_family_ids: [],
    });
    const changes = async (home: Home, field: string) =>
      (await app.deps.store.repo(C.profileChanges).all({ account_id: home.account })).filter((c) => c.field === field).length;
    assert.deepEqual([await changes(alon, 'family_member.removed'), await changes(alon, 'household.combined')], [2, 1]);
    assert.equal(await changes(baybay, 'family_member.added'), 4, 'Nena before, and the three who came in');
  });

  it('works the other way round too: the household of the chosen head stays, whichever one is open', async () => {
    const campo = await k.made('Elena', 'Campo');
    const dagat = await k.made('Fermin', 'Dagat', { sex: 'Male' });
    const child = await k.add(campo, 'Gino Campo');
    const page = await k.combined(campo, dagat, { head: dagat });
    assert.equal(page.id, dagat.id);
    assert.deepEqual(
      peopleOf(page).map((m) => [m.full_name, m.linked_account_id]),
      [
        ['Elena Campo', campo.account],
        ['Gino Campo', null],
      ],
    );
    assert.equal(peopleOf(page)[1]!.id, child);
    assert.equal((await app.deps.store.repo(C.households).require(campo.id)).combined_into, dagat.id);
  });

  it('proposes the head who is verified and uses the app, and says what the other choice would mean', async () => {
    const plain = await k.made('Gloria', 'Ilog');
    const { home } = await k.signedUp('Hilda', 'Isla');
    const p = await k.looked(plain, home);
    assert.deepEqual([p.head, p.staying_id], [home.account, home.id]);
    assert.deepEqual(
      p.households.map((h) => [h.head.uses_app, h.head.verified]),
      [
        [false, false],
        [true, true],
      ],
    );
    assert.ok(!p.warnings.some((w) => w.code === 'COMBINE_HEAD_NO_APP'));
    const other = await k.looked(plain, home, plain);
    assert.equal(other.head, plain.account);
    assert.ok(other.warnings.some((w) => w.code === 'COMBINE_HEAD_NO_APP'));
  });

  it('both heads are told in the app; the former head keeps a page of their own there, where nothing can be changed', async () => {
    const ines = await k.signedUp('Ines', 'Kubo');
    const lorna = await k.signedUp('Lorna', 'Langit');
    await k.combined(ines.home, lorna.home);

    assert.ok((await notesFor(app, lorna.userId)).includes('household.combined'));
    assert.ok((await notesFor(app, ines.userId)).includes('household.people_added'));
    const bell = app.deps.store.repo(C.notifications);
    assert.match((await bell.findOne({ user_id: lorna.userId, kind: 'household.combined' }))!.body, /household of Ines Kubo, who is now/);
    assert.match((await bell.findOne({ user_id: ines.userId, kind: 'household.people_added' }))!.body, /added Lorna Langit to your/);

    // Never the other household: the app would copy the name of its head into Lorna's own profile.
    const own = (await call('GET', '/citizen/household', lorna.h)).json();
    assert.equal(own.household.householdId, lorna.home.id);
    assert.deepEqual(own.members, []);
    const line = { familyId: ines.home.family, familyName: 'Kubo', headName: 'Ines Kubo', members: [] };
    assert.deepEqual(own.household.otherFamilies, [line]);

    const added = await call('POST', '/citizen/family-members', lorna.h, { full_name: 'Milo Langit', relationship_to_head: 'Son' });
    assert.deepEqual([added.statusCode, added.json().error?.code], [409, 'HOUSEHOLD_COMBINED'], added.body);
    assert.match(
      added.json().error.message,
      /^Your household was combined with the household of Ines Kubo, who is now the head\. Ask the head/,
    );
    const other_families = [{ family_name: 'Iba', head_name: 'Ibarra Iba', members: [] }];
    const families = await call('PUT', '/citizen/household', lorna.h, { other_families });
    assert.deepEqual([families.statusCode, families.json().error?.code], [409, 'HOUSEHOLD_COMBINED'], families.body);
    const relief = await call('POST', '/citizen/relief-intakes', lorna.h, {
      contract: 'S07-INTAKE-1',
      client_uuid: randomUUID(),
      attempt_id: randomUUID(),
      need: 'Synthetic need',
      program_key: null,
      catalogue_choice: null,
    });
    assert.deepEqual([relief.statusCode, relief.json().error?.code], [409, 'INTAKE_FAMILY_UNAVAILABLE'], relief.body);
    assert.deepEqual(relief.json().error.details.reason, { reason: 'HOUSEHOLD_COMBINED' });
    // The older app knows only the second reason; the newer one reads the first.
    const context = (await call('GET', '/citizen/relief-intake-context?contract=S07-INTAKE-1', lorna.h)).json();
    assert.deepEqual(
      [context.can_create, context.reasons.map((r: { code: string }) => r.code)],
      [false, ['HOUSEHOLD_COMBINED', 'INTAKE_FAMILY_UNAVAILABLE']],
    );

    const members = (await call('GET', '/citizen/household', ines.h)).json().members;
    assert.deepEqual(
      members.map((m: { firstName: string; hasMilagrosMasbateAccount: boolean }) => [m.firstName, m.hasMilagrosMasbateAccount]),
      [['Lorna Langit', true]],
    );
  });

  it('somebody listed in both is one person: counted once, and what only the other household knew stays', async () => {
    const rosa = await k.made('Rosa', 'Mais', { birthdate: '1985-01-01' });
    const jose = await k.made('Jose', 'Niyog', { birthdate: '1983-02-02', sex: 'Male' });
    const joseAtRosa = await k.add(rosa, 'Jose Niyog', { relationship_to_head: 'Spouse', birthdate: '1983-02-02', occupation: 'Fisher' });
    const benAtRosa = await k.add(rosa, 'Ben Niyog', { is_pwd: true, occupation: 'Student' });
    const rosaAtJose = await k.add(jose, 'rosa mais', { relationship_to_head: 'Spouse', birthdate: '1985-01-01' });
    const benAtJose = await k.add(jose, 'Ben Niyog');

    const p = await k.looked(jose, rosa);
    assert.deepEqual(
      p.joining.map((j) => [j.person, j.already_listed, j.match?.id, j.match?.kind]),
      [
        ['head', true, rosaAtJose, 'same'],
        [joseAtRosa, false, jose.head, 'same'],
        [benAtRosa, false, benAtJose, 'same'],
      ],
    );
    assert.equal(p.people_after, 3);

    const page = await k.combined(jose, rosa, { people: [] });
    assert.deepEqual(
      peopleOf(page).map((m) => [m.id, m.linked_account_id]),
      [
        [rosaAtJose, rosa.account],
        [benAtJose, null],
      ],
    );
    const ben = (await k.membersIn(jose)).find((m) => m.id === benAtJose)!;
    assert.deepEqual([ben.is_pwd, ben.occupation], [true, 'Student']);
    assert.equal((await app.deps.store.repo(C.individuals).require(jose.head)).occupation, 'Fisher', 'known only where he was listed');
    const after = (await k.audits(jose))[0]!.after as { moved_member_ids: string[]; removed_member_ids: string[] };
    assert.deepEqual([after.moved_member_ids, after.removed_member_ids], [[], [joseAtRosa, benAtRosa]]);
  });

  it('asks when two people may be one, and does what was answered', async () => {
    const homes = async (one: string, other: string, birthdate: string | null) => {
      const stays = await k.made('Olga', one);
      const closes = await k.made('Pilar', other);
      const there = await k.add(stays, 'Lito Sampol', { birthdate });
      return { stays, closes, there, here: await k.add(closes, 'Lito Sampol', { birthdate: null }) };
    };
    const head = { person: 'head', relationship_to_head: 'Sibling' };

    const yes = await homes('Opon', 'Orani', '2010-03-04');
    const p = await k.looked(yes.stays, yes.closes);
    assert.deepEqual(p.joining[1]!.match, { id: yes.there, name: 'Lito Sampol', kind: 'maybe' });
    assert.equal(p.people_after, 4, 'two people as long as nobody has said so');
    const unsaid = await k.bodyOf(yes.stays, yes.closes, { people: [head] });
    assert.deepEqual((await k.refused(yes.stays, unsaid, 'VALIDATION_FAILED', 400)).details, { field: 'same_as', person: yes.here });
    const noPlace = await k.bodyOf(yes.stays, yes.closes, { people: [head, { person: yes.here, same_as: null }] });
    const asked = await k.refused(yes.stays, noPlace, 'VALIDATION_FAILED', 400);
    assert.deepEqual(asked.details, { field: 'relationship_to_head', person: yes.here });
    assert.equal(asked.message, 'Choose how Lito Sampol is related to Olga Opon.');
    const one = await k.combined(yes.stays, yes.closes, { people: [head, { person: yes.here, same_as: yes.there }] });
    assert.deepEqual(
      peopleOf(one).map((m) => m.full_name),
      ['Lito Sampol', 'Pilar Orani'],
    );
    assert.equal(peopleOf(one)[0]!.id, yes.there);

    const no = await homes('Oton', 'Osmen', '2010-03-04');
    const two = await k.combined(no.stays, no.closes);
    assert.deepEqual(
      peopleOf(two)
        .filter((m) => m.full_name === 'Lito Sampol')
        .map((m) => m.id),
      [no.there, no.here],
    );

    // Two people with one name and no date of birth at all: nobody could tell them apart afterwards.
    const unknown = await homes('Oras', 'Orion', null);
    const same = await k.refused(unknown.stays, await k.bodyOf(unknown.stays, unknown.closes), 'MEMBER_EXISTS');
    assert.equal(same.message, 'Two people are named Lito Sampol. Add the date of birth of one of them first.');
  });

  it('the former head changes nothing of the house any more, and still saves what is their own', async () => {
    const elma = await k.signedUp('Elma', 'Dalisay');
    const fe = await k.signedUp('Felisa', 'Fabros');
    await k.combined(elma.home, fe.home, { head: elma.home });
    const before = (await app.deps.store.repo(C.households).require(fe.home.id)).info;
    // The app sends every detail of the house with each save, and what was never filled in as '', 0 and false.
    const own = (await call('GET', '/citizen/household', fe.h)).json();
    const house = {
      sitio_purok: own.household.sitioPurok,
      complete_address: own.household.completeAddress,
      number_of_rooms: own.household.numberOfRooms,
      has_internet_access: own.household.hasInternetAccess,
      monthly_income: own.household.monthlyIncome,
    };
    const put = (body: object) => call('PUT', '/citizen/household', fe.h, body);
    const same = await put({ family_name: own.family.familyName, household: house, expected_version: own.version });
    assert.equal(same.statusCode, 200, same.body);
    assert.deepEqual((await app.deps.store.repo(C.households).require(fe.home.id)).info, before, 'nothing was written');

    const profile = (body: object) => call('PATCH', '/citizen/profile', fe.h, body);
    const tries = [
      await put({ household: { ...house, number_of_rooms: 3 } }),
      await put({ household: { ...house, number_of_rooms: 3 }, expected_version: own.version + 5 }),
      await put({ family_name: 'Iba' }),
      await profile({ household: { number_of_rooms: 3 } }),
      await profile({ family_name: 'Iba' }),
    ];
    for (const r of tries) {
      assert.deepEqual([r.statusCode, r.json().error?.code], [409, 'HOUSEHOLD_COMBINED'], r.body);
      assert.match(r.json().error.message, /household of Elma Dalisay, who is now the head\. Ask the head to make this change\./);
    }
    const mine = await profile({ personal: { occupation: 'Vendor', sitio_purok: 'Purok 4' } });
    assert.equal(mine.statusCode, 200, mine.body);
    assert.equal((await app.deps.store.repo(C.individuals).require(fe.home.head)).occupation, 'Vendor');
  });

  it('the former head who is inside with the new family asks for help from there, and reads only their own requests', async () => {
    const gina = await k.signedUp('Gina', 'Gatdula');
    const hana = await k.signedUp('Hana', 'Hizon');
    await k.combined(gina.home, hana.home, { head: gina.home });
    const row = (await k.membersIn(gina.home))[0]!;
    const placement = { centre_id: randomUUID(), room_id: randomUUID() };
    const record = await app.deps.store.repo(C.evacuationFamilies).insert({
      family_id: gina.home.family,
      household_id: gina.home.id,
      owner_account_id: gina.accountId,
      owner_user_id: gina.userId,
      barangay_id: gina.home.barangay_id,
      office_id: (await app.deps.store.repo(C.offices).all())[0]!.id,
      state: { stays: [{ member_id: row.id, family_id: gina.home.family, placement, state: 'present' }], transfers: [] },
    });
    await app.deps.store.repo(C.evacuationMembers).insert({
      member_id: row.id,
      identity_key: `account:${hana.accountId}`,
      aggregate_id: record.id,
      family_id: gina.home.family,
      state: 'present',
      ...placement,
    });
    const path = '/citizen/own-evacuation/assistance';
    const ask = async (h: H, request: string) => {
      const client_uuid = randomUUID();
      const r = await call('POST', `${path}-requests`, h, { client_uuid, request });
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(r.json().aggregate_id, record.id, 'staff read it with the family that is inside');
      return client_uuid;
    };
    await ask(gina.h, 'Synthetic: drinking water');
    const sent = await ask(hana.h, 'Synthetic: insulin');
    const read = async (h: H) =>
      (await call('GET', `${path}-requests`, h)).json().items.map((r: { request: string }) => r.request) as string[];
    assert.deepEqual([await read(hana.h), await read(gina.h)], [['Synthetic: insulin'], ['Synthetic: drinking water']]);
    const receipt = await call('GET', `${path}-commands/${sent}`, hana.h);
    assert.equal(receipt.statusCode, 200, receipt.body);
    // The app opens the form once it reads a version: the record of the family that is inside.
    const page = (await call('GET', path, hana.h)).json();
    assert.deepEqual([page.family_id, page.version, page.assistance], [hana.home.family, record.version, []]);
  });

  it('nobody is moved out of an evacuation center, or on the way to one; the family that stays may be inside', async () => {
    const palay = await k.made('Petra', 'Palay');
    const pinya = await k.made('Paz', 'Pinya');
    const stays = app.deps.store.repo(C.evacuationMembers);
    const inside = (home: Home) =>
      stays.insert({
        member_id: home.head,
        identity_key: `account:${home.account}`,
        aggregate_id: randomUUID(),
        family_id: home.family,
        state: 'present',
        centre_id: null,
        room_id: null,
      });
    const row = await inside(pinya);
    assert.deepEqual(
      (await k.looked(palay, pinya)).blocks.map((b) => b.code),
      ['COMBINE_INSIDE_CENTER'],
    );
    const stopped = async () => (await k.refused(palay, await k.bodyOf(palay, pinya), 'COMBINE_INSIDE_CENTER')).message;
    assert.equal(await stopped(), 'The Pinya family is inside an evacuation center. Combine after they check out.');
    await stays.update(row.id, { state: 'in_transit' });
    assert.equal(await stopped(), 'The Pinya family is on the way to an evacuation center. Combine after they check out.');
    await stays.update(row.id, { state: 'departed' });
    await inside(palay);
    assert.equal((await k.combined(palay, pinya)).counts.residents, 2);
  });

  it('an open relief request comes first: any of the family that closes, an approved pack of the one that stays', async () => {
    const quezo = await k.made('Queenie', 'Quezo');
    const ramos = await k.made('Rita', 'Ramil');
    const requests = app.deps.store.repo(C.reliefIntakes);
    const ask = (home: Home, stage: 'requested' | 'under_review') =>
      requests.insert({
        owner_user_id: `synthetic-${home.account}`,
        owner_account_id: home.account,
        family_id: home.family,
        barangay_id: home.barangay_id,
        need: 'Synthetic need',
        program_key: null,
        program_label: null,
        stage,
        catalogue_choice: null,
        assessment: null,
      });
    const theirs = await ask(ramos, 'requested');
    const mine = await ask(quezo, 'under_review');
    const stopped = async () => (await k.refused(quezo, await k.bodyOf(quezo, ramos), 'COMBINE_RELIEF_OPEN')).message;
    assert.equal(await stopped(), 'The Ramil family has an open relief request. Finish or decline it first.');
    await requests.update(theirs.id, { stage: 'declined' });
    await requests.update(mine.id, { stage: 'approved' });
    assert.equal(await stopped(), 'The Quezo family has an open relief request. Finish or decline it first.');
    await requests.update(mine.id, { stage: 'under_review' });
    await k.combined(quezo, ramos);
  });

  it('a birth in the family that closes is settled first', async () => {
    const sitaw = await k.made('Selma', 'Sitaw');
    const talong = await k.made('Tina', 'Talong');
    const updates = app.deps.store.repo(C.barangayUpdates);
    const birth = await updates.insert({
      kind: 'born',
      status: 'Pending Review',
      barangay_id: talong.barangay_id,
      barangay: 'Tawad',
      event_on: '2026-10-01',
      person: null,
      family_id: talong.family,
      child: { full_name: 'Tomas Talong', sex: 'Male', relationship_to_head: 'Son' },
      moved_to: null,
      arrival: null,
      proof_kind: null,
      supporting_kind: null,
      proof_file_ids: [],
      note: '',
      client_uuid: randomUUID(),
      actor_user_id: 'synthetic-sender',
      acting_person_id: 'tawad1',
      submitted_by_name: 'Brgy. Tawad Staff 1',
      reviewed_by_user_id: null,
      reviewed_by_name: null,
      reviewed_at: null,
      decision_reason: null,
      effect: null,
    });
    const e = await k.refused(sitaw, await k.bodyOf(sitaw, talong), 'COMBINE_UPDATE_WAITING');
    assert.equal(e.message, 'A birth in the Talong family waits for review. Settle it in Barangay updates first.');
    await updates.update(birth.id, { status: 'Rejected' });
    await k.combined(sitaw, talong);
  });

  it('a household in another barangay is moved first, by somebody who covers both', async () => {
    const sampaloc = await k.made('Sonia', 'Sampaloc');
    const rattan = await k.made('Ruby', 'Rattan', { barangay: 'Bacolod' });
    const body = await k.bodyOf(sampaloc, rattan);
    assert.equal(
      (await k.refused(sampaloc, body, 'COMBINE_OTHER_BARANGAY')).message,
      'The Rattan household is recorded in Barangay Bacolod. Somebody whose access covers all barangays has to move Ruby Rattan to Barangay Tawad first.',
    );
    // Staff of one barangay learn nothing of a household elsewhere, in either direction.
    const tawad = await viewer(['View', 'Edit'], ['Tawad']);
    for (const [a, b] of [
      [sampaloc, rattan],
      [rattan, sampaloc],
    ] as const) {
      const look = await k.preview(a, b, undefined, tawad);
      assert.equal(look.statusCode, 403, look.body);
      assert.ok(!look.body.includes('Rattan'));
      assert.equal((await k.send(a, { ...body, other_id: b.id }, tawad)).statusCode, 403);
    }
    const moved = await call('POST', `/staff/residents/${rattan.account}/transfer`, sa, { barangay: 'Tawad', reason: 'Moved house' });
    assert.equal(moved.statusCode, 200, moved.body);
    await k.combined(sampaloc, rattan);
  });

  it('what was read is out of date when either household changed meanwhile', async () => {
    const upo = await k.made('Ursula', 'Upo');
    const ube = await k.made('Ulma', 'Ube');
    const body = await k.bodyOf(upo, ube);
    await k.add(ube, 'Ulan Ube');
    assert.equal(
      (await k.refused(upo, body, 'VERSION_CONFLICT')).message,
      'One of these households changed since you opened this. Read the names again.',
    );
    assert.equal((await k.combined(upo, ube)).counts.residents, 3);
  });

  it('pressed twice by the same person it is done once; anybody else, and the other head, hear that it was done', async () => {
    const vinta = await k.made('Vilma', 'Vinta');
    const wala = await k.made('Wanda', 'Walis');
    const body = await k.bodyOf(vinta, wala);
    assert.equal((await k.send(vinta, body)).statusCode, 200);
    const was = await k.everything();
    const again = await k.send(vinta, body);
    assert.deepEqual([again.statusCode, again.json().id], [200, vinta.id], again.body);
    assert.equal(await k.everything(), was);
    assert.equal((await k.audits(vinta)).length, 1);

    const done = 'The Walis household was already combined with the Vinta household. Vilma Vinta is the head.';
    const colleague = await viewer(['View', 'Edit']);
    assert.equal((await k.refused(vinta, body, 'HOUSEHOLD_COMBINED', 409, colleague)).message, done);
    const turned = { ...body, head_account_id: wala.account };
    const e = await k.refused(vinta, turned, 'HOUSEHOLD_COMBINED');
    assert.deepEqual([e.message, e.details], [done, { household_id: vinta.id, family_id: vinta.family }]);
    const look = await k.preview(vinta, wala);
    assert.deepEqual([look.statusCode, look.json().error?.code], [409, 'HOUSEHOLD_COMBINED'], look.body);
  });

  it('the former head is removed again: their own household opens, with nobody else in it', async () => {
    const yantok = await k.made('Yolanda', 'Yantok');
    const zarzue = await k.made('Zenaida', 'Zarzuela');
    const child = await k.add(zarzue, 'Zoren Zarzuela');
    const page = await k.combined(yantok, zarzue);
    const row = peopleOf(page).find((m) => m.linked_account_id === zarzue.account)!;
    const left = await call('DELETE', `/staff/households/${yantok.id}/members/${row.id}`, sa);
    assert.equal(left.statusCode, 200, left.body);
    assert.deepEqual(
      peopleOf(left.json() as Page).map((m) => m.id),
      [child],
      'the child stays where staff put it',
    );
    assert.equal((left.json() as Page).combined, undefined);
    const own = (await call('GET', `/staff/households/${zarzue.id}`, sa)).json() as Page;
    assert.deepEqual([own.id, peopleOf(own).length], [zarzue.id, 0]);
    const family = await app.deps.store.repo(C.families).require(zarzue.family);
    assert.equal(family.combined_into, null);
    assert.equal((await k.combined(yantok, zarzue)).id, yantok.id, 'and they can be combined once more');
  });

  it('a household that others were combined into goes into a third one: all of them open that one', async () => {
    const [first, second, third] = [await k.made('Aida', 'Abaka'), await k.made('Belen', 'Bakal'), await k.made('Corazon', 'Cadena')];
    await k.combined(second, first);
    const page = await k.combined(third, second);
    assert.deepEqual(page.combined!.map((c) => c.household_id).sort(), [first.id, second.id].sort());
    assert.equal((await call('GET', `/staff/households/${first.id}`, sa)).json().id, third.id);
    // The mark belongs to each former head: only the household of the one who leaves opens again.
    const aida = peopleOf(page).find((m) => m.linked_account_id === first.account)!;
    assert.equal((await call('DELETE', `/staff/households/${third.id}/members/${aida.id}`, sa)).statusCode, 200);
    const homes = app.deps.store.repo(C.households);
    assert.deepEqual([(await homes.require(first.id)).combined_into, (await homes.require(second.id)).combined_into], [null, third.id]);
  });

  it('is one household in the list, the counts and the download, and nobody is counted twice', async () => {
    const dayap = await k.made('Dolores', 'Dayap', { purok: 'Purok 3' });
    const embo = await k.made('Erlinda', 'Embo');
    await k.add(embo, 'Edgar Embo');
    const counted = async () => {
      const list = (await call('GET', '/staff/households?barangay=Tawad&limit=1', sa)).json().total as number;
      const analytics = await call('GET', `/staff/resident-analytics?barangay_id=${dayap.barangay_id}`, sa);
      const people = (await call('GET', '/staff/registry/people?barangay=Tawad&limit=1', sa)).json().total as number;
      const file = await call('GET', '/staff/registry/exports/households?format=csv&barangay=Tawad', sa);
      assert.equal(file.statusCode, 200, file.body);
      const homes = [list, analytics.json().households.data.households as number, Number(file.headers['x-export-rows'])];
      return { homes, people, file: file.body };
    };
    const was = await counted();
    await k.combined(dayap, embo, {
      people: (await k.looked(dayap, embo)).joining.map((j) => ({ person: j.person, relationship_to_head: 'Sibling' })),
    });
    const now = await counted();
    assert.deepEqual(
      now.homes,
      was.homes.map((n) => n - 1),
    );
    assert.equal(now.people, was.people);
    assert.ok(now.file.includes('Dolores Dayap (Head); Erlinda Embo (Sibling); Edgar Embo (Sibling)'), 'everybody is named once, together');
    const { items } = (await call('GET', '/staff/households?barangay=Tawad&q=Dayap', sa)).json();
    assert.deepEqual(
      items.map((i: { id: string; purok: string; members: number }) => [i.id, i.purok, i.members]),
      [[dayap.id, 'Purok 3', 3]],
    );
    const [erlinda] = (await call('GET', '/staff/registry/people?barangay=Tawad&q=Erlinda%20Embo', sa)).json().items;
    assert.deepEqual([erlinda.household_id, erlinda.household, erlinda.relationship], [dayap.id, 'Dayap household', 'Sibling']);
  });

  it('what was known of their care needs comes along, no need for help is lost, and staff check it once more', async () => {
    const gabi = await k.made('Gina', 'Gabi');
    const himbab = await k.made('Helen', 'Himbabao');
    const both = { full: 'Hugo Himbabao', birthdate: '2011-07-08' };
    const hugoHere = await k.add(gabi, both.full, { birthdate: both.birthdate });
    const hugoThere = await k.add(himbab, both.full, { birthdate: both.birthdate });
    const hilda = await k.add(himbab, 'Hilaria Himbabao', { relationship_to_head: 'Mother', birthdate: '1950-02-03' });
    const note = async (home: Home, known: Record<string, Partial<VulnerabilityRow['members'][number]>>) => {
      const family = await app.deps.store.repo(C.families).require(home.family);
      await app.deps.store.run(async (tx) => {
        const row = await ensureVulnerability(tx, family);
        const members = row.members.map((m) => ({ ...m, ...known[m.individual_id] }));
        await tx.repo(C.vulnerability).update(row.id, { members, validation: { ...row.validation, state: 'confirmed' } });
      });
    };
    const required = (help: string) => ({ status: 'required' as const, help });
    await note(gabi, { [hugoHere]: { medical: { status: 'none', help: '' } } });
    await note(himbab, {
      [himbab.head]: { mobility: required('SYNTHETIC: a cane') },
      [hugoThere]: { medical: required('SYNTHETIC: an inhaler') },
      [hilda]: { assisted: required('SYNTHETIC: a wheelchair') },
    });

    const page = await k.combined(gabi, himbab);
    const helen = peopleOf(page).find((m) => m.linked_account_id === himbab.account)!.id;
    const needs = (await app.deps.store.repo(C.vulnerability).findOne({ family_id: gabi.family }))!;
    const of = (id: string) => needs.members.find((m) => m.individual_id === id)!;
    assert.deepEqual(of(helen).mobility, required('SYNTHETIC: a cane'));
    assert.deepEqual(of(hugoHere).medical, required('SYNTHETIC: an inhaler'), '"needs none" in one household, needs help in the other');
    assert.deepEqual(of(hilda).assisted, required('SYNTHETIC: a wheelchair'));
    assert.equal(needs.validation.state, 'needs_validation');
  });

  it('families listed by name only: the other household’s own line goes by itself, the rest stays unless it is ticked', async () => {
    const jacin = await k.made('Julia', 'Jacinto');
    const kamias = await k.made('Karina', 'Kamias');
    const list = async (home: Home, other_families: object[]) => {
      const r = await call('PATCH', `/staff/households/${home.id}`, sa, { other_families });
      assert.equal(r.statusCode, 200, r.body);
    };
    await list(jacin, [
      { family_name: 'Kamias Family', head_name: 'Karina Kamias', members: [] },
      { family_name: 'Lanzon', head_name: 'Lina Lanzon', members: [{ name: 'Leo Lanzon', relationship: 'Son' }] },
    ]);
    await list(kamias, [{ family_name: 'Mabolo', head_name: 'Mina Mabolo', members: [] }]);
    const own = (await app.deps.store.repo(C.households).require(jacin.id)).other_families[0]!.family_id;

    const p = await k.looked(jacin, kamias);
    assert.deepEqual(
      p.named_only.map((n) => [n.family_name, n.people, n.looks_like_joining]),
      [
        ['Lanzon', 2, false],
        ['Mabolo', 1, false],
      ],
    );
    assert.equal(p.people_after, 5, 'two heads, and three people known by name only');
    const mabolo = p.named_only[1]!.family_id;
    const page = await k.combined(jacin, kamias, { remove_named: [mabolo] });
    assert.deepEqual(
      page.other_families.map((o) => o.family_name),
      ['Lanzon'],
    );
    assert.deepEqual(page.counts, { families: 2, residents: 4 });
    const after = (await k.audits(jacin))[0]!.after as { removed_family_ids: string[] };
    assert.deepEqual(after.removed_family_ids, [own, mabolo]);
  });

  it('somebody who died or whose account is blocked can’t be the head', async () => {
    const nara = await k.made('Norma', 'Nara');
    const oliba = await k.made('Ofelia', 'Oliba');
    await app.deps.store.repo(C.individuals).update(nara.head, { deceased_on: '2026-09-01' });
    const p = await k.looked(nara, oliba);
    assert.deepEqual([p.head, p.households[0]!.head.available, p.joining[0]!.state], [oliba.account, false, 'deceased']);
    const e = await k.refused(nara, await k.bodyOf(nara, oliba, { head: nara }), 'COMBINE_HEAD_UNAVAILABLE');
    assert.equal(e.message, 'Norma Nara is recorded as deceased. Choose Ofelia Oliba as the head.');

    const accounts = app.deps.store.repo(C.residentAccounts);
    await accounts.update(nara.account, { blocked: true });
    const blocked = await k.refused(nara, await k.bodyOf(nara, oliba), 'COMBINE_HEAD_UNAVAILABLE');
    assert.equal(blocked.message, 'The account of Norma Nara is blocked. Settle that first.');
    await accounts.update(nara.account, { blocked: false });
    await k.combined(nara, oliba);
    assert.equal((await k.membersIn(oliba))[0]!.deceased_on, '2026-09-01');
  });

  /** Asks in the app to delete the account; `done`: staff completed it, so the account is closed for good. */
  async function asksToClose(who: { h: H }, done = false) {
    const asked = await call('DELETE', '/citizen/account', who.h, { reason: 'Synthetic test' });
    for (const step of done ? ['verify', 'complete'] : []) {
      const r = await call('POST', `/staff/privacy-requests/${asked.json().id}/${step}`, sa, { note: 'Resident ID checked at the hall' });
      assert.equal(r.statusCode, 200, r.body);
    }
    await app.deps.background.drain();
    return asked.json().id as string;
  }
  const headsOf = (p: Preview) => p.households.map((h) => [h.head.available, h.head.uses_app]);

  it('who asked to close the account is not made the head; once it is closed, the household can still go into another one', async () => {
    const ulan = await k.signedUp('Ursula', 'Ulan');
    const child = await k.add(ulan.home, 'Anak Ulan');
    const wakas = await k.made('Wilma', 'Wakas');
    const id = await asksToClose(ulan);
    let p = await k.looked(ulan.home, wakas);
    assert.deepEqual(
      [p.head, headsOf(p)],
      [
        wakas.account,
        [
          [false, true],
          [true, false],
        ],
      ],
    );
    const chosen = async (code: string) => (await k.refused(wakas, await k.bodyOf(wakas, ulan.home, { head: ulan.home }), code)).message;
    assert.equal(
      await chosen('COMBINE_HEAD_LEAVING'),
      'Ursula Ulan has asked to close the account. Choose the other head, or settle that request first.',
    );

    for (const step of ['verify', 'complete']) {
      const r = await call('POST', `/staff/privacy-requests/${id}/${step}`, sa, { note: 'Resident ID checked at the hall' });
      assert.equal(r.statusCode, 200, r.body);
    }
    await app.deps.background.drain();
    assert.equal((await app.deps.store.repo(C.residentAccounts).require(ulan.accountId)).blocked, true);
    assert.equal(
      await chosen('COMBINE_HEAD_UNAVAILABLE'),
      'The account of Ursula Ulan was closed on request. Choose Wilma Wakas as the head.',
    );
    p = await k.looked(ulan.home, wakas);
    assert.deepEqual(
      [p.head, headsOf(p), p.blocks],
      [
        wakas.account,
        [
          [false, false],
          [true, false],
        ],
        [],
      ],
    );
    assert.ok(!p.warnings.some((w) => w.code === 'COMBINE_HEAD_NO_APP'), 'nobody of the two can use the app');
    assert.ok(peopleOf(await k.combined(ulan.home, wakas)).some((m) => m.id === child));
    assert.ok(!(await notesFor(app, ulan.userId)).includes('household.combined'), 'a closed account gets no notice');
  });

  it('somebody who closed an account and is on record again is one person: nothing waits for Duplicate accounts', async () => {
    const old = await k.signedUp('Yolanda', 'Ximenes');
    const child = await k.add(old.home, 'Xandra Ximenes');
    await asksToClose(old, true);
    const again = await k.made('Yolanda', 'Ximenes', { birthdate: '1988-03-15' });
    const p = await k.looked(again, old.home);
    assert.deepEqual([p.head, p.blocks, p.people_after], [again.account, [], 2]);
    assert.deepEqual(
      peopleOf(await k.combined(again, old.home)).map((m) => m.id),
      [child],
    );
    const known = await recipientAliases(app.deps.store, [`account:${again.account}`]);
    assert.equal(known.ambiguous, false);
    assert.ok(known.keys.includes(`account:${old.accountId}`), 'what the closed account was given still counts');
  });

  it('an account settled as a second one of the same person: its people can still be brought over, and it is never the head', async () => {
    const kept = await k.made('Rufina', 'Sampalok');
    const second = await k.signedUp('Rufina', 'Sampaloc');
    const child = await k.add(second.home, 'Ading Sampaloc');
    const at = app.deps.clock.now().toISOString();
    await app.deps.store.repo(C.duplicateCandidates).insert({
      ref: 'DUP-2026-9002',
      a_account_id: kept.account,
      b_account_id: second.accountId,
      barangay: 'Tawad',
      barangay_id: kept.barangay_id,
      match: { rule: 'mobile', fields: ['mobile'], score: 90 },
      detected_by: 'scan',
      status: 'settled',
      resolution: 'same',
      citizen_response: null,
      citizen_responded_at: null,
      merged_request_ids: [],
      decided_by_user_id: null,
      decided_by: null,
      decided_at: at,
      history: [],
    });
    await app.deps.store.repo(C.residentAccounts).update(second.accountId, { blocked: true });

    // With anybody else: staff are told which household it belongs to, not sent back to a pair that is already settled.
    const bayabas = await k.made('Osmunda', 'Bayabas');
    assert.match(
      (await k.looked(bayabas, second.home)).blocks.map((b) => b.message).join(' '),
      /^This record of Rufina Sampaloc was settled as a second one of Rufina Sampalok \(MM-RES-[\d-]+\)\. Combine it with the household Rufina Sampalok is in\.$/,
    );

    const p = await k.looked(second.home, kept);
    assert.deepEqual(
      [p.head, headsOf(p), p.blocks, p.people_after],
      [
        kept.account,
        [
          [false, false],
          [true, false],
        ],
        [],
        2,
      ],
    );
    const e = await k.refused(kept, await k.bodyOf(kept, second.home, { head: second.home }), 'COMBINE_HEAD_UNAVAILABLE');
    assert.equal(
      e.message,
      'This record of Rufina Sampaloc was settled as a second one of somebody in the other household. Choose Rufina Sampalok as the head.',
    );
    assert.deepEqual(
      peopleOf(await k.combined(second.home, kept)).map((m) => m.id),
      [child],
      'the child came over, and the person is not listed beside themselves',
    );
  });

  /** Duplicate accounts settled the two as one person: `kept` goes on, `second` is blocked. */
  async function settled(kept: string, second: string, ref: string) {
    const { store, clock } = app.deps;
    await store.repo(C.duplicateCandidates).insert({
      ref,
      a_account_id: kept,
      b_account_id: second,
      barangay: 'Tawad',
      barangay_id: (await store.repo(C.residentAccounts).require(kept)).barangay_id,
      match: { rule: 'mobile', fields: ['mobile'], score: 90 },
      detected_by: 'scan',
      status: 'settled',
      resolution: 'same',
      citizen_response: null,
      citizen_responded_at: null,
      merged_request_ids: [],
      decided_by_user_id: null,
      decided_by: null,
      decided_at: clock.now().toISOString(),
      history: [],
    });
    await store.repo(C.residentAccounts).update(second, { blocked: true });
  }

  it('a member listed with a record that was settled as a second one is removed there first: no pair is ever listed again', async () => {
    const pino = await k.made('Pedro', 'Pino', { sex: 'Male' });
    const old = await k.made('Anselma', 'Yakal');
    const row = await k.add(pino, 'Anselma Yakal', { birthdate: '1984-06-02', sex: 'Female', linked_account_id: old.account });
    const now = await k.signedUp('Anselma', 'Yakal');
    await settled(now.accountId, old.account, 'DUP-2026-9011');
    const said =
      'Anselma Yakal is listed in the Pino household with a record that was already settled as a second one. Remove her there first, then combine.';
    for (const head of [pino, now.home]) {
      const e = await k.refused(pino, await k.bodyOf(pino, now.home, { head }), 'ALREADY_LINKED');
      assert.equal(e.message, said);
    }
    assert.equal((await call('DELETE', `/staff/households/${pino.id}/members/${row}`, sa)).statusCode, 200);
    const page = await k.combined(pino, now.home, { head: pino });
    assert.deepEqual(
      peopleOf(page).map((m) => [m.full_name, m.linked_account_id]),
      [['Anselma Yakal', now.accountId]],
    );
  });

  it('somebody who came back is not "moved out" any more, and can be the head; a record that was not kept says nothing about it', async () => {
    const rows = app.deps.store.repo(C.familyMembers);
    const away = { moved_out_on: '2025-03-01', moved_to: 'Cebu City' };
    const born = { birthdate: '1990-03-04', sex: 'Male' };
    const lauan = await k.made('Pablo', 'Lauan');
    const line = await k.add(lauan, 'Jaime Lauan', born);
    await rows.update(line, away);
    const jaime = await k.made('Jaime', 'Lauan', born);
    await k.combined(lauan, jaime, { head: lauan });
    const back = await rows.require(line);
    assert.deepEqual([back.moved_out_on, back.moved_to, back.linked_account_id], [null, null, jaime.account]);
    const found = (await call('GET', '/staff/households?barangay=Tawad&q=Jaime%20Lauan', sa)).json().items;
    assert.deepEqual(
      found.map((h: { id: string }) => h.id),
      [lauan.id],
    );

    const molave = await k.made('Paula', 'Molave');
    await rows.update(await k.add(molave, 'Jonas Molave', born), away);
    const jonas = await k.made('Jonas', 'Molave', born);
    assert.deepEqual((await k.looked(molave, jonas, jonas)).blocks, []);
    assert.equal((await k.combined(molave, jonas, { head: jonas })).id, jonas.id);

    const tindalo = await k.made('Teodora', 'Tindalo');
    const simona = await k.made('Simona', 'Tindalo', { birthdate: '1991-05-06' });
    const hers = await k.add(tindalo, 'Simona Tindalo', { birthdate: '1991-05-06', linked_account_id: simona.account });
    const second = await k.made('Simona', 'Tindalo-Cruz', { birthdate: '1991-05-07' });
    await k.add(second, 'Bino Tindalo');
    await settled(simona.account, second.account, 'DUP-2026-9012');
    await app.deps.store.repo(C.individuals).update(second.head, { moved_out_on: '2025-03-01' });
    await k.combined(tindalo, second, { head: tindalo });
    assert.ok(!(await rows.require(hers)).moved_out_on, 'the kept account’s own record says she lives here');
  });

  it('the former head reads the evacuation plan of the family they live with now, without its remarks', async () => {
    const perla = await k.signedUp('Perlita', 'Kamagong');
    const mara = await k.signedUp('Mara', 'Ipil');
    const plan = async (home: Home, pickup: string, centre: string) => {
      const family = await app.deps.store.repo(C.families).require(home.family);
      await app.deps.store.run(async (tx) => {
        const row = await ensureVulnerability(tx, family);
        await tx
          .repo(C.vulnerability)
          .update(row.id, { plan: { ...row.plan, pickup, centre, support: `SYNTHETIC: remarks of ${pickup}` } });
      });
    };
    await plan(perla.home, 'Covered court', 'Municipal Gym');
    await plan(mara.home, 'Chapel', 'Poblacion Elementary School');
    const read = async (who: { h: H }) => (await call('GET', '/citizen/household/vulnerability', who.h)).json();
    assert.equal((await read(mara)).state.plan.pickup, 'Chapel');
    await k.combined(perla.home, mara.home, { head: perla.home });
    const now = await read(mara);
    assert.deepEqual([now.state.plan.pickup, now.state.plan.centre, now.state.plan.support], ['Covered court', 'Municipal Gym', '']);
    assert.deepEqual(now.member_ids, [mara.home.head], 'nothing else of the other family');
    assert.equal((await read(perla)).state.plan.support, 'SYNTHETIC: remarks of Covered court');
  });

  it('two accounts of one person are settled first, and nobody is listed in a third household', async () => {
    const papaya = await k.made('Perla', 'Papaya');
    const pili = await k.made('Pura', 'Pili');
    const pairs = app.deps.store.repo(C.duplicateCandidates);
    const pair = await pairs.insert({
      ref: 'DUP-2026-9001',
      a_account_id: pili.account,
      b_account_id: (await k.made('Purita', 'Pili')).account,
      barangay: 'Tawad',
      barangay_id: pili.barangay_id,
      match: { rule: 'mobile', fields: ['mobile'], score: 90 },
      detected_by: 'scan',
      status: 'open',
      resolution: null,
      citizen_response: null,
      citizen_responded_at: null,
      merged_request_ids: [],
      decided_by_user_id: null,
      decided_by: null,
      decided_at: null,
      history: [],
    });
    const e = await k.refused(papaya, await k.bodyOf(papaya, pili), 'COMBINE_DUPLICATE');
    assert.equal(e.message, 'Duplicate accounts still asks if Pura Pili has two accounts (DUP-2026-9001). Settle that first.');
    await pairs.update(pair.id, { status: 'settled', resolution: 'different' });

    const santol = await k.made('Salome', 'Santol');
    const row = await k.add(santol, 'Pura Pili', { birthdate: '1984-06-02', linked_account_id: pili.account });
    const listed = await k.refused(papaya, await k.bodyOf(papaya, pili), 'ALREADY_LINKED');
    assert.equal(listed.message, 'Pura Pili is also listed in the Santol household. Remove her there first.');
    assert.equal((await call('DELETE', `/staff/households/${santol.id}/members/${row}`, sa)).statusCode, 200);
    await k.combined(papaya, pili);
  });

  it('a household holds 30 people besides the head', async () => {
    const tisa = await k.made('Teresa', 'Tisa');
    const usok = await k.made('Umberta', 'Usok');
    const one = await k.add(tisa, 'Anak Tisa 0');
    const members = app.deps.store.repo(C.familyMembers);
    const { id: _id, version: _version, created_at: _created, updated_at: _updated, ...row } = await members.require(one);
    await members.insertMany(Array.from({ length: 29 }, (_, i) => ({ ...row, full_name: `Anak Tisa ${i + 1}`, position: i + 2 })));
    const message = 'Together there would be 31 people besides the head. A household can list up to 30.';
    assert.deepEqual((await k.looked(tisa, usok)).blocks, [{ code: 'MEMBER_LIMIT', message }]);
    assert.equal((await k.refused(tisa, await k.bodyOf(tisa, usok), 'MEMBER_LIMIT')).message, message);
  });

  it('says which damage report has to be checked again', async () => {
    const vetsin = await k.made('Violeta', 'Vetsin');
    const yero = await k.made('Yasmin', 'Yero');
    const d = await damageFixture(app, sa, 'validated', { family_ids: [yero.family] });
    const notes = (await k.looked(vetsin, yero)).warnings.filter((w) => w.code === 'COMBINE_DAMAGE').map((w) => w.message);
    assert.deepEqual(notes, [
      `The damage report of Barangay Tawad for ${d.event.name} names the Yero family. It drops out of the disaster’s totals until somebody opens it, chooses the Vetsin family and has it checked again.`,
    ]);
    await k.combined(vetsin, yero);
  });

  it('needs Edit on Households, and two households that are on record', async () => {
    const zigzag = await k.made('Zita', 'Zigzag');
    const abo = await k.made('Alma', 'Abo');
    const body = await k.bodyOf(zigzag, abo);
    const looksOnly = await viewer(['View']);
    assert.equal((await k.preview(zigzag, abo, undefined, looksOnly)).statusCode, 403);
    assert.equal((await k.send(zigzag, body, looksOnly)).statusCode, 403);
    assert.equal((await k.send(zigzag, body, {})).statusCode, 401);
    for (const r of [await k.preview(zigzag, zigzag), await k.send(zigzag, { ...body, other_id: zigzag.id })])
      assert.deepEqual([r.statusCode, r.json().error?.code], [409, 'COMBINE_SAME_HOUSEHOLD'], r.body);
    const nobody = { ...abo, id: randomUUID() };
    assert.equal((await k.preview(zigzag, nobody)).statusCode, 404);
    const stranger = await k.refused(zigzag, { ...body, head_account_id: randomUUID() }, 'VALIDATION_FAILED', 400);
    assert.equal(stranger.message, 'Choose one of the two heads as the head.');
  });
});

describe('two households into one: a pack that still waits on a relief list', () => {
  it('the pack is handed out first; afterwards the closed family goes on no list', async () => {
    const clock = new ManualClock('2026-12-26T04:00:00Z');
    const app = await buildDemoApp({}, { clock });
    try {
      const sa = bearer(await signIn(app, staff('sa')));
      const k = kit(app, sa);
      const pila = await k.signedUp('Lista', 'Pila', 'Matanglad');
      const stays = await k.made('Stella', 'Tabing', { barangay: 'Matanglad' });
      const f = await physicalFixture(app, { email: pila.email, stock: '20.000' });
      const post = async (path: string, body: object, by: H = f.reviewer) => {
        const r = await f.call('POST', path, by, body);
        assert.ok(r.statusCode < 300, r.body);
        return r.json();
      };
      const disaster = { name: 'Typhoon Sample', hazard: 'typhoon', level: 'signal_2', state: 'active', started_on: '2026-12-24' };
      const event = await post('/staff/disasters', { client_uuid: randomUUID(), ...disaster }, sa);
      const cycles = app.deps.store.repo(C.reliefCycles);
      const cycle = await cycles.require(f.cycle.id);
      await cycles.update(cycle.id, { event_id: event.id }, cycle.version);
      const newList = async () =>
        (await post(`/staff/relief-cycles/${cycle.id}/lists`, { client_uuid: randomUUID(), program_key: f.svc.key, sources: [] })).list;
      const family = { family_id: pila.home.family, reason: 'Isolated by the flood' };
      const path = `/staff/relief-lists/${(await newList()).id}`;
      let page = await post(`${path}/families`, family);

      const choice = { head: stays };
      const waits = async () => (await k.refused(stays, await k.bodyOf(stays, pila.home, choice), 'COMBINE_RELIEF_LIST')).message;
      const first =
        'The Pila family is on the relief list “List 1”. Hand out their pack, or ask somebody who approves relief to take them off the list.';
      assert.equal(await waits(), first);
      // The same when it is the family that stays: the pack was worked out for the people it has now.
      const other = { head: pila.home };
      assert.equal((await k.refused(stays, await k.bodyOf(stays, pila.home, other), 'COMBINE_RELIEF_LIST')).message, first);
      page = await post(`${path}/approve`, { expected_version: page.list.version, families: 1 });
      assert.equal(await waits(), first);
      const row = `/staff/relief-list-families/${page.families[0].id}`;
      const counter = await f.okay('GET', row, f.reviewer);
      await post(`${row}/hand-out`, { client_uuid: randomUUID(), lot_id: f.lot.id, receiver_member_id: counter.members[0].id });

      const eligibility = '/citizen/relief-eligibility?contract=S07-RELIEF-ELIGIBILITY-1';
      const offered = async () => (await f.okay('GET', eligibility, f.citizen)).programs.length as number;
      assert.ok((await offered()) > 0);
      assert.equal((await k.combined(stays, pila.home, choice)).id, stays.id);
      assert.equal(await offered(), 0, 'the former head is promised nothing that only the head can ask for');
      const closed = await f.call('POST', `/staff/relief-lists/${(await newList()).id}/families`, f.reviewer, family);
      assert.deepEqual([closed.statusCode, closed.json().error?.code], [409, 'HOUSEHOLD_COMBINED'], closed.body);
    } finally {
      await app.close();
    }
  });

  it('a list made from a damage report takes the family that the people are in now, once', async () => {
    const app = await buildDemoApp({}, { clock: new ManualClock('2026-12-26T04:00:00Z') });
    try {
      const sa = bearer(await signIn(app, staff('sa')));
      const k = kit(app, sa);
      const una = await k.signedUp('Isabel', 'Una', 'Matanglad');
      const dalawa = await k.made('Delia', 'Dalawa', { barangay: 'Matanglad' });
      const stays = await k.made('Stella', 'Tabing', { barangay: 'Matanglad' });
      const f = await physicalFixture(app, { email: una.email });
      // The report names both families; each goes into the third one afterwards.
      const d = await damageFixture(app, sa, 'validated', { family_ids: [una.home.family, dalawa.family] }, 'Matanglad');
      const cycles = app.deps.store.repo(C.reliefCycles);
      const cycle = await cycles.require(f.cycle.id);
      await cycles.update(cycle.id, { event_id: d.event.id }, cycle.version);
      for (const closes of [una.home, dalawa]) await k.combined(stays, closes, { head: stays });

      const body = { client_uuid: randomUUID(), program_key: f.svc.key, sources: ['damage'] };
      const made = await f.call('POST', `/staff/relief-cycles/${cycle.id}/lists`, f.reviewer, body);
      assert.equal(made.statusCode, 201, made.body);
      assert.deepEqual(
        made.json().families.map((x: { family_id: string; source: string }) => [x.family_id, x.source]),
        [[stays.family, 'damage']],
      );
    } finally {
      await app.close();
    }
  });
});
