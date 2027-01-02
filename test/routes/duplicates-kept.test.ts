// Duplicate accounts, 26 Dec 2026: what goes over to the account that is kept, and which one that is, when somebody has more
// than two records. Settled as the portal does it (it never sends `merge_requests: true`). Synthetic data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C, type VulnerabilityRow } from '../../src/data/collections.ts';
import { scanAll } from '../../src/modules/duplicates/matcher.ts';
import { recipientAliases } from '../../src/modules/residents/identity-aliases.ts';
import { ensureVulnerability } from '../../src/modules/residents/vulnerability.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, notesFor, staff, verifiedCitizen, withRequiredFiles, type H } from '../request-helpers.ts';

const BORN = '1988-03-15'; // of everybody that verifiedCitizen signs up

describe('duplicate accounts: what goes over to the account that is kept', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let sa: H;
  let tawad1: H;

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    // The Tawad secretary settles pairs of that one barangay.
    const { tabs } = (await call('GET', '/staff/users/tawad1', sa)).json().person;
    const { subs, items } = tabs.residents;
    const residents = { subs: [...subs, 'duplicate-accounts'], items: { ...items, 'Duplicate accounts': ['View', 'Verify'] } };
    const granted = await call('PUT', '/staff/users/tawad1/grants', sa, { tabs: { ...tabs, residents } });
    assert.equal(granted.statusCode, 200, granted.body);
    tawad1 = bearer(await signIn(app, staff('tawad1')));
  });
  after(() => app.close());

  /** A record that staff add by hand: nobody signs in with it. */
  async function madeByStaff(firstName: string, lastName: string, barangay = 'Tawad', mobile: string | null = null) {
    const who = { firstName, lastName, birthdate: BORN, sex: 'Female', barangay, mobile, classes: [] };
    const r = await call('POST', '/staff/residents', sa, who);
    assert.equal(r.statusCode, 201, r.body);
    return r.json().id as string;
  }
  /** Somebody who signs up, a minute later than the one before, with their own mobile number and e-mail address. Not verified. */
  async function signUp(first: string, last: string, mobile: string, barangay = 'Tawad') {
    clock.advance(60_000);
    const email = `${first}.${last}.${mobile.slice(-4)}@example.com`.toLowerCase();
    const who = { first_name: first, last_name: last, birthdate: BORN, sex: 'Female', mobile, email, barangay };
    const r = await call('POST', '/citizen/register', {}, { ...who, password: 'Sample-Pass2', terms_accepted: true });
    assert.equal(r.statusCode, 201, r.body);
    return (await app.deps.store.repo(C.residentAccounts).findOne({ email }))!;
  }
  /** Listed in the household by staff. */
  async function addMember(account: string, full_name: string, birthdate: string, more: object = {}) {
    const household = (await app.deps.store.repo(C.households).findOne({ owner_account_id: account }))!;
    const member = { relationship_to_head: 'Daughter', full_name, birthdate, ...more };
    const r = await call('POST', `/staff/households/${household.id}/members`, sa, member);
    assert.equal(r.statusCode, 201, r.body);
  }
  const membersOf = (account: string) => app.deps.store.repo(C.familyMembers).find({ where: { owner_account_id: account } });
  const namesOf = async (account: string) => (await membersOf(account)).map((m) => m.full_name).sort();
  const accountOf = (id: string) => app.deps.store.repo(C.residentAccounts).require(id);
  const familyOf = async (account: string) => (await app.deps.store.repo(C.families).findOne({ owner_account_id: account }))!;
  /** Somebody verified who has opened the page of their household in the app, with nobody listed yet. */
  async function verifiedWithHousehold(first: string, last: string, mobile: string) {
    const who = await verifiedCitizen(app, { first, last, mobile, barangay: 'Tawad' });
    assert.equal((await call('GET', '/citizen/household', who.h)).statusCode, 200);
    return who;
  }
  /** What is on record of the needs of everybody in the family; nobody has checked it unless `state` says so. */
  async function setNeeds(
    account: string,
    known: Partial<VulnerabilityRow['members'][number]>,
    state: VulnerabilityRow['validation']['state'] = 'needs_validation',
  ) {
    const family = await familyOf(account);
    await app.deps.store.run(async (tx) => {
      const row = await ensureVulnerability(tx, family);
      const members = row.members.map((m) => ({ ...m, ...known }));
      await tx.repo(C.vulnerability).update(row.id, { members, validation: { ...row.validation, state } });
    });
  }
  const needsOf = async (account: string) =>
    (await app.deps.store.repo(C.vulnerability).findOne({ family_id: (await familyOf(account)).id }))!;
  /** The pair in which the first account is the one that is kept. */
  async function pairOf(a: string, b: string) {
    await app.deps.background.drain();
    const d = await app.deps.store.repo(C.duplicateCandidates).findOne({ a_account_id: a, b_account_id: b });
    assert.ok(d, 'the two records are a pair');
    return d;
  }
  const settle = (id: string, decision: 'same' | 'different', by = sa) =>
    call('POST', `/staff/duplicates/${id}/resolve`, by, { decision, merge_requests: false });
  /** Settles it and answers the new line in the pair's history. */
  async function settled(id: string, decision: 'same' | 'different') {
    const r = await settle(id, decision);
    assert.equal(r.statusCode, 200, r.body);
    return r.json().history.at(-1).what as string;
  }

  /** Puts it back on hold and answers the new line in the pair's history. */
  async function reopened(id: string) {
    const r = await call('POST', `/staff/duplicates/${id}/reopen`, sa, { reason: 'Checking the two records again' });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().history.at(-1).what as string;
  }

  /** The town's old list of help given, with one released medical assistance for this person. */
  async function importPastHelp(name: string, barangay: string) {
    const csv = `Name,Barangay,Birthdate,Assistance type,Date released,Status,Amount,Reference no.\n${name},${barangay},${BORN},Medical AICS,2024-03-15,Released,3000,SAMPLE-PAST-1\n`;
    const filename = 'past-help.csv';
    const p = (
      await call('POST', '/staff/imports/tulong_history/parse', sa, { filename, content_base64: Buffer.from(csv).toString('base64') })
    ).json();
    const start = await call('POST', '/staff/imports', sa, {
      client_uuid: randomUUID(),
      kind: 'tulong_history',
      filename,
      columns: p.columns,
      mapping: p.suggested_mapping,
    });
    assert.equal(start.statusCode, 201, start.body);
    const saved = await call('POST', `/staff/imports/${start.json().id}/rows`, sa, {
      rows: p.rows.map((values: string[], i: number) => ({ row_no: p.row_numbers[i], values })),
    });
    assert.equal(saved.json().items?.[0]?.outcome, 'linked', saved.body);
    return (await app.deps.store.repo(C.requests).findOne({ source_ref: 'SAMPLE-PAST-1' }))!;
  }

  it('past help on a record that staff made comes along with what was paid: the same help can’t be had twice', async () => {
    const record = await madeByStaff('Rogelia', 'Natanggap', 'Matanglad');
    const past = await importPastHelp('Rogelia Natanggap', 'Matanglad');
    assert.equal(past.applicant_account_id, record);
    const rogelia = await verifiedCitizen(app, { first: 'Rogelia', last: 'Natanggap', mobile: '09171240001', barangay: 'Tawad' });

    const what = await settled((await pairOf(rogelia.accountId, record)).id, 'same');
    assert.match(what, new RegExp(`: 1 past Tulong record.* joined ${rogelia.residentNo}\\.`));
    const theirs = (await call('GET', `/staff/residents/${rogelia.accountId}/requests`, sa)).json();
    assert.deepEqual([theirs.items.map((r: { id: string }) => r.id), theirs.released_centavos], [[past.id], 300000]);
    const moved = await app.deps.store.repo(C.requests).require(past.id);
    const payout = (await app.deps.store.repo(C.tulongPayouts).findOne({ request_id: past.id }))!;
    assert.deepEqual([moved.applicant_user_id, payout.account_id, payout.user_id], [rogelia.userId, rogelia.accountId, rogelia.userId]);
    assert.deepEqual([moved.barangay, payout.barangay], ['Matanglad', 'Matanglad'], 'it is counted where it was given');

    const again = await call(
      'POST',
      '/citizen/requests',
      rogelia.h,
      await withRequiredFiles(app, rogelia.h, { client_uuid: randomUUID(), service_key: 'tulong_medical' }),
    );
    assert.deepEqual([again.statusCode, again.json().error?.code], [409, 'TULONG_RECEIVED'], again.body);
  });

  it('the first account is itself a closed second one: the family goes to the account that is kept', async () => {
    const record = await madeByStaff('Rosalia', 'Tatlo');
    await addMember(record, 'Una Tatlo', '2015-01-02');
    await addMember(record, 'Dalawa Tatlo', '2017-05-06');
    const rosalia = await verifiedCitizen(app, { first: 'Rosalia', last: 'Tatlo', mobile: '09171240002', barangay: 'Tawad' });
    const second = await signUp('Rosalia', 'Tatlo', '09171240003');

    await settled((await pairOf(rosalia.accountId, second.id)).id, 'same');
    const what = await settled((await pairOf(second.id, record)).id, 'same');
    assert.match(
      what,
      new RegExp(`2 household members joined ${rosalia.residentNo}, the account that is kept for ${second.resident_no}\\.`),
    );
    await settled((await pairOf(rosalia.accountId, record)).id, 'same');
    assert.deepEqual(await namesOf(rosalia.accountId), ['Dalawa Tatlo', 'Una Tatlo']);
    assert.deepEqual(await namesOf(second.id), []);
  });

  it('while nobody has said whether the first account is kept, a record made by staff waits: that pair comes first', async () => {
    const record = await madeByStaff('Selya', 'Tatlo');
    await addMember(record, 'Tatlo Tatlo', '2015-01-02');
    const first = await signUp('Selya', 'Tatlo', '09171240004');
    const second = await signUp('Selya', 'Tatlo', '09171240005', 'Matanglad');
    const asks = await pairOf(first.id, second.id);
    const pair = await pairOf(second.id, record);
    const refused = async (by: H, next: RegExp) => {
      const r = await settle(pair.id, 'same', by);
      assert.deepEqual([r.statusCode, r.json().error?.code], [409, 'FIRST_PAIR_OPEN'], r.body);
      assert.match(r.json().error.message, new RegExp(`^${asks.ref} has to be settled first: `));
      assert.match(r.json().error.message, next);
    };
    await refused(sa, new RegExp(`Open ${asks.ref} and settle it, then come back to this pair\\. Nothing was changed\\.$`));
    // The secretary of Tawad can't open that pair: the second sign-up says Matanglad.
    await refused(tawad1, /That pair belongs to Matanglad: ask somebody who handles that barangay to settle it, then come back/);
    assert.equal((await accountOf(record)).blocked, false);
    assert.deepEqual(await namesOf(record), ['Tatlo Tatlo']);

    // They turn out to be two people: the record is the second one's.
    await settled(asks.id, 'different');
    const joined = await settle(pair.id, 'same', tawad1);
    assert.equal(joined.statusCode, 200, joined.body);
    assert.deepEqual(await namesOf(second.id), ['Tatlo Tatlo']);
  });

  it('the account that was kept has been deleted since: their new sign-up is not closed as a copy of the closed one', async () => {
    const first = await verifiedCitizen(app, { first: 'Tomasa', last: 'Tatlo', mobile: '09171240006', barangay: 'Tawad' });
    const copy = await signUp('Tomasa', 'Tatlo', '09171240007');
    await settled((await pairOf(first.accountId, copy.id)).id, 'same');
    const del = await call('DELETE', '/citizen/account', first.h, { reason: 'Synthetic test' });
    for (const step of ['verify', 'complete']) {
      const done = await call('POST', `/staff/privacy-requests/${del.json().id}/${step}`, sa, { note: 'Resident ID checked at the hall' });
      assert.equal(done.statusCode, 200, done.body);
    }
    await app.deps.background.drain();
    const back = await signUp('Tomasa', 'Tatlo', '09171240008');
    const pair = await pairOf(copy.id, back.id);
    const refused = await settle(pair.id, 'same');
    assert.deepEqual([refused.statusCode, refused.json().error?.code], [409, 'FIRST_ACCOUNT_DELETED'], refused.body);
    await settled(pair.id, 'different');
    assert.equal((await accountOf(back.id)).blocked, false, 'the one account they can use');
  });

  it('the second account is the one that others were settled into: it is never closed as a copy of its own copy', async () => {
    const kept = await signUp('Urduja', 'Tatlo', '09171240009');
    const copy = await signUp('Urduja', 'Tatlo', '09171240010');
    const { id, version: _version, created_at: _created, updated_at: _updated, ...pair } = await pairOf(kept.id, copy.id);
    await settled(id, 'same');
    // The two flagged the other way round: it takes three records and a verification in between.
    const turned = { ...pair, ref: 'DUP-2026-9901', a_account_id: copy.id, b_account_id: kept.id };
    const other = await app.deps.store.run((tx) => tx.repo(C.duplicateCandidates).insert(turned));
    const refused = await settle(other.id, 'same');
    assert.deepEqual([refused.statusCode, refused.json().error?.code], [409, 'SECOND_ACCOUNT_KEPT'], refused.body);
    await settled(other.id, 'different');
    assert.deepEqual([(await accountOf(kept.id)).blocked, (await accountOf(copy.id)).blocked], [false, true]);
  });

  it('a family member listed on both records keeps what staff recorded about them, and their own account', async () => {
    const maria = await signUp('Maria', 'Magulang', '09171240011');
    const record = await madeByStaff('Lourdes', 'Magulang');
    await addMember(record, 'Maria Magulang', BORN, {
      sex: 'Female',
      occupation: 'Farmer',
      is_pwd: true,
      is_four_ps_beneficiary: true,
      four_ps_since: '2019-03',
      is_farmer: true,
      rsbsa_no: 'SAMPLE-RSBSA-1',
      linked_account_id: maria.id,
    });
    const lourdes = await verifiedWithHousehold('Lourdes', 'Magulang', '09171240012');
    await addMember(lourdes.accountId, 'maria  magulang', BORN, { occupation: 'Vendor', is_voter: true });

    const what = await settled((await pairOf(lourdes.accountId, record)).id, 'same');
    assert.match(what, /the details missing for 1 member listed on both joined/);
    const listed = await membersOf(lourdes.accountId);
    assert.equal(listed.length, 1, 'nobody is listed twice');
    const { sex, occupation, is_pwd, is_four_ps_beneficiary, is_farmer, is_voter, rsbsa_no, linked_account_id } = listed[0]!;
    assert.deepEqual([is_pwd, is_four_ps_beneficiary, is_farmer, is_voter], [true, true, true, true], 'the marks of both records');
    assert.deepEqual([sex, occupation, rsbsa_no], ['Female', 'Vendor', 'SAMPLE-RSBSA-1'], 'what the kept record says itself stays');
    assert.equal(listed[0]!.four_ps_since, '2019-03', 'the 4Ps date comes along with the mark');
    assert.equal(linked_account_id, maria.id);
    assert.deepEqual(
      (await membersOf(record)).map((m) => m.linked_account_id),
      [null],
      'an account is linked to one row only',
    );
  });

  it('a note under "Not sure" is never lost, and staff check once more what came over, also when nobody moved', async () => {
    const record = await madeByStaff('Nena', 'Magulang');
    const required = (help: string) => ({ status: 'required' as const, help });
    const notSure = (help = '') => ({ status: 'unknown' as const, help });
    await setNeeds(record, { medical: required('SYNTHETIC: insulin, kept cool'), assisted: required('SYNTHETIC: a wheelchair') });
    const nena = await verifiedWithHousehold('Nena', 'Magulang', '09171240013');
    const own = { mobility: notSure('SYNTHETIC: no stairs on a bad day'), assisted: notSure('SYNTHETIC: not alone at night') };
    await setNeeds(nena.accountId, own, 'confirmed');

    const what = await settled((await pairOf(nena.accountId, record)).id, 'same');
    assert.match(what, /what was known of their needs joined/);
    const needs = await needsOf(nena.accountId);
    const [{ medical, mobility, assisted }] = needs.members as [VulnerabilityRow['members'][number]];
    assert.deepEqual(mobility, own.mobility, 'the other record knew nothing about this');
    assert.deepEqual(medical, required('SYNTHETIC: insulin, kept cool'));
    assert.deepEqual(assisted, required('SYNTHETIC: a wheelchair; SYNTHETIC: not alone at night'));
    assert.equal(needs.validation.state, 'needs_validation', 'somebody had confirmed it before');
  });

  it('one mobile number beside two neighbors: the wrong button shows nobody the health notes of the other', async () => {
    const neighbor = await madeByStaff('Kapit', 'Bahay', 'Tawad', '09171240014');
    await addMember(neighbor, 'Anak Bahay', '2015-01-02');
    await setNeeds(neighbor, { medical: { status: 'required', help: 'SYNTHETIC: insulin, kept cool' } });
    const leader = await verifiedWithHousehold('Lider', 'Purok', '09171240014');
    const pair = await pairOf(leader.accountId, neighbor);
    assert.equal(pair.match.rule, 'mobile');
    const no = (await accountOf(neighbor)).resident_no;

    const what = await settled(pair.id, 'same');
    assert.match(what, new RegExp(`What ${no} says of the family’s care needs was not copied, .* ask the family again\\.$`));
    const seen = (await call('GET', '/citizen/household/vulnerability', leader.h)).body;
    assert.equal(seen.includes('insulin'), false, seen);
    assert.match(
      await reopened(pair.id),
      new RegExp(
        `^Reopened: Checking the two records again\\. Household members, .* went over from ${no} stay .* check both households\\.$`,
      ),
    );
    assert.deepEqual(await namesOf(leader.accountId), ['Anak Bahay'], 'as that line says');
    assert.equal((await needsOf(neighbor)).members[0]!.medical.status, 'required', 'the neighbor’s own record still has them');
  });

  it('Same person, Reopen, Same person: the other families of the house and the family itself come over once', async () => {
    const record = await madeByStaff('Ligaya', 'Bahay');
    await addMember(record, 'Unica Bahay', '2015-01-02');
    const house = (await app.deps.store.repo(C.households).findOne({ owner_account_id: record }))!;
    const other_families = [
      { family_name: 'Silong', head_name: 'Berto Silong', members: [{ name: 'Berto Silong', relationship: 'Head' }] },
      { family_name: 'Itaas', head_name: 'Celia Itaas', members: [] },
    ];
    const listed = await call('PATCH', `/staff/households/${house.id}`, sa, { other_families });
    assert.equal(listed.statusCode, 200, listed.body);
    const ligaya = await verifiedWithHousehold('Ligaya', 'Bahay', '09171240015');
    // One of the two she typed in herself.
    const own = [{ family_name: 'silong', head_name: 'Berto  Silong' }];
    assert.equal((await call('PUT', '/citizen/household', ligaya.h, { other_families: own })).statusCode, 200);

    const pair = await pairOf(ligaya.accountId, record);
    const othersOf = async () =>
      (await app.deps.store.repo(C.households).findOne({ owner_account_id: ligaya.accountId }))!.other_families.map((o) => o.family_name);
    assert.match(await settled(pair.id, 'same'), /1 household member and 1 other family of the house joined/);
    assert.deepEqual(await othersOf(), ['silong', 'Itaas']);
    await reopened(pair.id);
    assert.equal(await settled(pair.id, 'same'), 'Settled as the same person. The second sign-up cannot be verified.');
    assert.deepEqual(await othersOf(), ['silong', 'Itaas']);
    assert.deepEqual(await namesOf(ligaya.accountId), ['Unica Bahay']);
  });

  it('a second account that one pair blocks stays blocked, whatever is decided about it in another pair', async () => {
    // Rosing's second account carries the mobile number of her husband, who has an older account of his own.
    const carlos = await signUp('Carlos', 'Dalawa', '09171240016');
    const rosing = await verifiedCitizen(app, { first: 'Rosing', last: 'Dalawa', mobile: '09171240017', barangay: 'Tawad' });
    const again = await signUp('Rosing', 'Dalawa', '09171240018');
    await app.deps.store.run((tx) => tx.repo(C.residentAccounts).update(again.id, { mobile: carlos.mobile }));
    await scanAll(app.deps.store, clock);
    const hers = await pairOf(rosing.accountId, again.id);
    const his = await pairOf(carlos.id, again.id);
    const blocked = async () => (await accountOf(again.id)).blocked;
    const stays = `The second account stays blocked: ${hers.ref} settled it as the same person as another account.`;

    await settled(hers.id, 'same');
    assert.equal(await settled(his.id, 'different'), `Settled as different people. ${stays}`);
    assert.equal(await blocked(), true, 'Different people in the other pair');
    // Settled as the same person there by mistake and reopened, it is still her second account.
    await reopened(his.id);
    await settled(his.id, 'same');
    assert.equal(await reopened(his.id), `Reopened: Checking the two records again. ${stays}`);
    assert.equal(await blocked(), true, 'Reopen of the other pair');
    // The pair that blocks it lifts it.
    assert.equal(await reopened(hers.id), 'Reopened: Checking the two records again');
    assert.equal(await blocked(), false);
  });

  it('two sign-ups of one person are one resident in Settings, Barangays, as long as the pair is settled', async () => {
    const counted = async () => {
      const { items } = (await call('GET', '/staff/settings/barangays', sa)).json();
      const { residents, residents_in_app } = items.find((b: { name: string }) => b.name === 'Tawad');
      return [residents, residents_in_app] as [number, number];
    };
    const [residents, inApp] = await counted();
    const first = await signUp('Isa', 'Lamang', '09171240019');
    const pair = await pairOf(first.id, (await signUp('Isa', 'Lamang', '09171240020')).id);
    assert.deepEqual(await counted(), [residents + 2, inApp + 2], 'nobody has said yet that it is one person');
    await settled(pair.id, 'same');
    assert.deepEqual(await counted(), [residents + 1, inApp + 1]);
    await reopened(pair.id);
    assert.deepEqual(await counted(), [residents + 2, inApp + 2]);
  });

  const householdOf = async (account: string) => (await app.deps.store.repo(C.households).findOne({ owner_account_id: account }))!;
  /** The second one's household goes into the first one's, as staff do it on the page; answers the id of the one that stays. */
  async function combine(head: string, former: string) {
    const stays = (await householdOf(head)).id;
    const closes = (await householdOf(former)).id;
    const p = (await call('GET', `/staff/households/${stays}/combine?with=${closes}&head=${head}`, sa)).json();
    const r = await call('POST', `/staff/households/${stays}/combine`, sa, {
      other_id: closes,
      head_account_id: head,
      seen: p.seen,
      people: p.joining.map((j: { person: string }) => ({ person: j.person, relationship_to_head: 'Other Relative' })),
      remove_named: [],
    });
    assert.equal(r.statusCode, 200, r.body);
    return stays;
  }
  /** Who is listed in a household, with the account that each line is linked to. */
  const linesIn = async (household_id: string) =>
    (await app.deps.store.repo(C.familyMembers).find({ where: { household_id } }))
      .map((m) => [m.full_name, m.linked_account_id] as const)
      .sort(([a], [b]) => a.localeCompare(b));
  /** Whether what the one account was given counts for the other one too. */
  async function countTogether(a: string, b: string) {
    const { keys, ambiguous } = await recipientAliases(app.deps.store, [`account:${a}`]);
    assert.equal(ambiguous, false);
    return keys.includes(`account:${b}`);
  }

  it('the second record was combined into another household: its place there goes to the account that is kept', async () => {
    const head = await madeByStaff('Amparo', 'Pinuno');
    const record = await madeByStaff('Belen', 'Sumama');
    await addMember(record, 'Anak Sumama', '2015-01-02');
    const home = await combine(head, record);
    const belen = await verifiedWithHousehold('Belen', 'Sumama', '09171240021');
    const pair = await pairOf(belen.accountId, record);

    const what = await settled(pair.id, 'same');
    assert.ok(what.endsWith(` Their line in the Pinuno household is linked to ${belen.residentNo} now.`), what);
    const listed = [
      ['Anak Sumama', null],
      ['Belen Sumama', belen.accountId],
    ];
    assert.deepEqual(await linesIn(home), listed, 'nobody is listed twice');
    const marks = async () => [
      (await householdOf(belen.accountId)).combined_into ?? null,
      (await householdOf(record)).combined_into ?? null,
    ];
    assert.deepEqual(await marks(), [home, home], 'she has no second household of her own');
    assert.ok((await notesFor(app, belen.userId)).includes('household.combined'), 'she reads in the app who the head is now');
    assert.equal(await countTogether(belen.accountId, record), true);

    const no = (await accountOf(record)).resident_no;
    const again = await reopened(pair.id);
    assert.ok(
      again.includes(` The own household of ${no} is open again, with nobody else in it. Their line in the combined household`),
      again,
    );
    assert.deepEqual(await marks(), [home, null]);
    await settled(pair.id, 'different');
    assert.equal(await countTogether(belen.accountId, record), false);
    assert.deepEqual(await linesIn(home), listed);
  });

  it('the account that is kept has people of its own: staff read what to do first, and it works that way', async () => {
    const head = await madeByStaff('Corazon', 'Pinuno');
    const record = await madeByStaff('Dolores', 'Sumama');
    const home = await combine(head, record);
    const dolores = await verifiedWithHousehold('Dolores', 'Sumama', '09171240022');
    await addMember(dolores.accountId, 'Ikalawa Sumama', '2015-01-02');
    const pair = await pairOf(dolores.accountId, record);

    const refused = await settle(pair.id, 'same');
    assert.deepEqual([refused.statusCode, refused.json().error?.code], [409, 'KEPT_HOUSEHOLD_FIRST'], refused.body);
    assert.equal(
      refused.json().error.message,
      'Dolores Sumama is listed in the Pinuno household, but the account that is kept has a household of its own with other people in it. Take Dolores Sumama off the Pinuno household first, settle this pair, and then combine the two households. Nothing was changed.',
    );
    assert.equal((await accountOf(record)).blocked, false);
    assert.deepEqual(await linesIn(home), [['Dolores Sumama', record]]);

    const [line] = await app.deps.store.repo(C.familyMembers).find({ where: { household_id: home } });
    const off = await call('DELETE', `/staff/households/${home}/members/${line!.id}`, sa);
    assert.equal(off.statusCode, 200, off.body);
    await settled(pair.id, 'same');
    assert.equal(await combine(head, dolores.accountId), home);
    assert.deepEqual(await linesIn(home), [
      ['Dolores Sumama', dolores.accountId],
      ['Ikalawa Sumama', null],
    ]);
  });

  it('"Yes, this is me" about an account that was combined into another household waits for staff, who give its place on', async () => {
    const head = await madeByStaff('Esperanza', 'Pinuno');
    const flora = await verifiedCitizen(app, { first: 'Flora', last: 'Sumama', mobile: '09171240023', barangay: 'Tawad' });
    const second = await signUp('Flora', 'Sumama', '09171240024');
    const h = bearer(await signIn(app, second.email!, 'Sample-Pass2'));
    assert.equal((await call('GET', '/citizen/household', h)).statusCode, 200);
    // Taken for two people at first, so staff could combine the second one's household.
    const pair = await pairOf(flora.accountId, second.id);
    await settled(pair.id, 'different');
    const home = await combine(head, second.id);
    await reopened(pair.id);

    const answer = await call('POST', `/citizen/duplicates/${pair.id}/resolve`, flora.h, { response: 'confirmed' });
    assert.equal(answer.statusCode, 200, answer.body);
    assert.equal((await app.deps.store.repo(C.duplicateCandidates).require(pair.id)).status, 'open');
    assert.equal((await accountOf(second.id)).blocked, false);
    assert.equal(
      await settled(pair.id, 'same'),
      `Settled as the same person. The second sign-up cannot be verified. Their line in the Pinuno household is linked to ${flora.residentNo} now.`,
    );
    assert.deepEqual(await linesIn(home), [['Flora Sumama', flora.accountId]]);
  });
});
