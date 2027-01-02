import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, PERLITA, signIn } from '../helpers.ts';
import { caller, staff, verifiedCitizen, type H } from '../request-helpers.ts';

describe('households and families (Sprint 10)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let perlita: H;
  let ana: Awaited<ReturnType<typeof verifiedCitizen>>;
  let sa: H;
  let tawad1: H;
  let mswdo2: H;

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    perlita = bearer(await signIn(app, PERLITA));
    ana = await verifiedCitizen(app, { first: 'Ana', last: 'Bautista', mobile: '09171230101', barangay: 'Tawad' });
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
  });
  after(() => app.close());

  it("the demo household carries Perlita's parents from the app; option lists come with it", async () => {
    const res = await call('GET', '/citizen/household', perlita);
    assert.equal(res.statusCode, 200, res.body);
    const b = res.json();
    assert.deepEqual(
      b.members.map((m: { firstName: string; relationshipToHead: string }) => [m.firstName, m.relationshipToHead]),
      [
        ['Anselmo Quiambao', 'Father'],
        ['Lourdes Quiambao', 'Mother'],
      ],
    );
    assert.equal(b.family.familyName, 'Quiambao');
    assert.deepEqual(
      b.family.memberIndividualIds,
      b.members.map((m: { individualId: string }) => m.individualId),
    );
    assert.equal(b.household.barangay, 'Matanglad');
    assert.ok(b.options.relationshipToHead.includes('Grandchild'));
    assert.deepEqual(b.counts, { families: 1, residents: 3 });
  });

  it('a resident encodes the household (camelCase accepted), family name and other families; changes are logged and mirrored on the profile', async () => {
    const first = (await call('GET', '/citizen/household', ana.h)).json();
    assert.equal(first.members.length, 0);
    assert.equal(first.family.familyName, 'Bautista');
    const put = await call('PUT', '/citizen/household', ana.h, {
      familyName: 'Bautista-Reyes',
      household: {
        housingOwnership: 'Owned',
        housing_type: 'Concrete',
        numberOfRooms: 3,
        water_source: 'Deep Well',
        toilet_facility: 'Water-Sealed (Own Use)',
        electricity_source: 'Solar',
        has_internet_access: true,
        monthly_income: '₱12,000',
        complete_address: 'Purok 2, Tawad',
        sitio_purok: 'Purok 2',
      },
      other_families: [{ familyName: 'Reyes', headName: 'Jun Reyes', members: [{ name: 'Mila Reyes', relationship: 'Spouse' }] }],
      expected_version: first.version,
    });
    assert.equal(put.statusCode, 200, put.body);
    const b = put.json();
    assert.equal(b.family.familyName, 'Bautista-Reyes');
    assert.equal(b.household.housingOwnership, 'Owned');
    assert.equal(b.household.numberOfRooms, 3);
    assert.equal(b.household.otherFamilies[0].headName, 'Jun Reyes');
    assert.deepEqual(b.counts, { families: 2, residents: 3 });
    const stale = await call('PUT', '/citizen/household', ana.h, { family_name: 'Nope', expected_version: first.version });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, 'VERSION_CONFLICT');
    // E2E 10 Dec 2026: the same save sent again after a lost reply (the version read before it) answers as saved, with
    // nothing written twice; a stale save that changes anything is still refused, and nothing of it is kept.
    const before = (await app.deps.store.repo(C.profileChanges).all({ account_id: ana.accountId })).length;
    const retry = await call('PUT', '/citizen/household', ana.h, {
      familyName: 'Bautista-Reyes',
      household: {
        housingOwnership: 'Owned',
        housing_type: 'Concrete',
        numberOfRooms: 3,
        water_source: 'Deep Well',
        toilet_facility: 'Water-Sealed (Own Use)',
        electricity_source: 'Solar',
        has_internet_access: true,
        monthly_income: '₱12,000',
        complete_address: 'Purok 2, Tawad',
        sitio_purok: 'Purok 2',
      },
      other_families: [{ familyName: 'Reyes', headName: 'Jun Reyes', members: [{ name: 'Mila Reyes', relationship: 'Spouse' }] }],
      expected_version: first.version,
    });
    assert.equal(retry.statusCode, 200, retry.body);
    assert.equal(retry.json().version, b.version);
    assert.equal((await app.deps.store.repo(C.profileChanges).all({ account_id: ana.accountId })).length, before);
    const half = await call('PUT', '/citizen/household', ana.h, {
      household: { water_source: 'Deep Well', toilet_facility: 'None' },
      expected_version: first.version,
    });
    assert.equal(half.json().error.code, 'VERSION_CONFLICT');
    const families = await call('PUT', '/citizen/household', ana.h, {
      other_families: [{ familyName: 'Reyes', headName: 'Jun Reyes Sr.', members: [] }],
      expected_version: first.version,
    });
    assert.equal(families.json().error.code, 'VERSION_CONFLICT');
    // 2 Jan 2027: the app has no box for the income, and an older one sends it empty with every save.
    const older = await call('PUT', '/citizen/household', ana.h, { household: { monthly_income: '', number_of_rooms: 3 } });
    assert.equal(older.statusCode, 200, older.body);
    assert.equal(older.json().household.monthlyIncome, '₱12,000');
    const kept = (await call('GET', '/citizen/household', ana.h)).json();
    assert.equal(kept.household.toiletFacility, 'Water-Sealed (Own Use)');
    assert.equal(kept.household.otherFamilies[0].headName, 'Jun Reyes');
    const bad = await call('PUT', '/citizen/household', ana.h, { household: { housing_type: 'Castle' } });
    assert.equal(bad.statusCode, 400);
    // The profile mirror (completeness) follows.
    const profile = (await call('GET', '/citizen/profile', ana.h)).json();
    assert.equal(profile.profile.familyName, 'Bautista-Reyes');
    assert.equal(profile.profile.household.waterSource, 'Deep Well');
    assert.equal(profile.completeness.household, 100);
    const changes = await app.deps.store.repo(C.profileChanges).all({ account_id: ana.accountId });
    assert.ok(changes.some((c) => c.field === 'household.other_families'));
    assert.ok(changes.some((c) => c.field === 'family_name' && c.new_value === 'Bautista-Reyes'));
    // Editing the household through the profile keeps the household row in step.
    await call('PATCH', '/citizen/profile', ana.h, { household: { waterSource: 'Shallow Well' } });
    assert.equal((await call('GET', '/citizen/household', ana.h)).json().household.waterSource, 'Shallow Well');
    const row = await app.deps.store.repo(C.households).findOne({ owner_account_id: ana.accountId });
    assert.equal(row!.info.water_source, 'Shallow Well');
  });

  it('family members: add, edit, remove; options, birthdate and duplicates are checked; only the owner can touch them', async () => {
    const add = await call('POST', '/citizen/family-members', ana.h, {
      full_name: 'Ben Bautista',
      relationship_to_head: 'Son',
      sex: 'Male',
      birthdate: '2015-06-01',
      is_pwd: true,
    });
    assert.equal(add.statusCode, 201, add.body);
    const ben = add.json();
    assert.equal(ben.firstName, 'Ben Bautista');
    assert.equal(ben.isPWD, true);
    assert.equal(ben.hasMilagrosMasbateAccount, false);
    assert.equal(
      (
        await call('POST', '/citizen/family-members', ana.h, {
          full_name: '  ben   bautista ',
          relationship_to_head: 'Son',
          birthdate: '2015-06-01',
        })
      ).json().error.code,
      'MEMBER_EXISTS',
    );
    assert.equal(
      (await call('POST', '/citizen/family-members', ana.h, { full_name: 'X', relationship_to_head: 'Cousin' })).statusCode,
      400,
    );
    assert.equal(
      (
        await call('POST', '/citizen/family-members', ana.h, {
          full_name: 'Future Kid',
          relationship_to_head: 'Son',
          birthdate: '2027-01-01',
        })
      ).json().error.code,
      'INVALID_BIRTHDATE',
    );
    const camel = await call('POST', '/citizen/family-members', ana.h, {
      fullName: 'Carla Bautista',
      relationshipToHead: 'Daughter',
      civilStatus: 'Single',
    });
    assert.equal(camel.statusCode, 201, camel.body);

    const edit = await call('PATCH', `/citizen/family-members/${ben.individualId}`, ana.h, {
      occupation: 'Student',
      expected_version: ben.version,
    });
    assert.equal(edit.statusCode, 200, edit.body);
    assert.equal(edit.json().occupation, 'Student');
    assert.equal(
      (await call('PATCH', `/citizen/family-members/${ben.individualId}`, ana.h, { occupation: 'Pupil', expected_version: ben.version }))
        .statusCode,
      409,
    );
    assert.equal((await call('PATCH', `/citizen/family-members/${ben.individualId}`, perlita, { occupation: 'Hacker' })).statusCode, 404);
    assert.equal((await call('DELETE', `/citizen/family-members/${ben.individualId}`, perlita)).statusCode, 404);

    const del = await call('DELETE', `/citizen/family-members/${camel.json().individualId}`, ana.h);
    assert.equal(del.statusCode, 200);
    const b = (await call('GET', '/citizen/household', ana.h)).json();
    assert.deepEqual(
      b.members.map((m: { firstName: string }) => m.firstName),
      ['Ben Bautista'],
    );
    const fields = (await app.deps.store.repo(C.profileChanges).all({ account_id: ana.accountId })).map((c) => c.field);
    for (const f of ['family_member.added', 'family_member.updated', 'family_member.removed']) assert.ok(fields.includes(f), f);
  });

  it('staff open a household read-only, scoped by its barangay; guests and residents cannot', async () => {
    const hid = (await call('GET', '/citizen/household', ana.h)).json().household.householdId;
    const res = await call('GET', `/staff/households/${hid}`, tawad1);
    assert.equal(res.statusCode, 200, res.body);
    const h = res.json();
    assert.equal(h.barangay, 'Tawad');
    assert.equal(h.head.name, 'Ana Bautista');
    assert.equal(h.families[0].family_name, 'Bautista-Reyes');
    assert.deepEqual(h.families[0].members[0].classes, ['Person with Disability (PWD)']);
    assert.equal(h.families[0].members[0].age, 11);
    assert.equal(h.other_families[0].family_name, 'Reyes');
    assert.deepEqual(h.counts, { families: 2, residents: 4 });
    // By resident number too; the registry detail links to it.
    assert.equal((await call('GET', `/staff/households/${ana.residentNo}`, tawad1)).json().id, hid);
    assert.equal((await call('GET', `/staff/residents/${ana.residentNo}`, tawad1)).json().householdId, hid);
    // Perlita lives in Matanglad: out of Tawad's scope.
    const perlitaHid = (await call('GET', '/citizen/household', perlita)).json().household.householdId;
    assert.equal((await call('GET', `/staff/households/${perlitaHid}`, tawad1)).statusCode, 403);
    assert.equal((await call('GET', `/staff/households/${perlitaHid}`, sa)).statusCode, 200);
    const list = (await call('GET', '/staff/households', tawad1)).json();
    assert.equal(list.items.find((i: { id: string }) => i.id === hid)?.purok, 'Purok 2');
    assert.ok(!list.items.some((i: { id: string }) => i.id === perlitaHid));
    const m = (await call('GET', '/staff/households', mswdo2)).json();
    assert.ok(
      m.items.some((i: { id: string }) => i.id === hid) && !m.items.some((i: { id: string }) => i.id === perlitaHid),
      'MSWDO staff 2 covers Tawad and Bacolod',
    );
    assert.equal((await call('GET', `/staff/households/${hid}`, perlita)).statusCode, 403);
    assert.equal((await call('GET', '/staff/households/nope', sa)).statusCode, 404);
    assert.equal((await call('GET', '/citizen/household')).statusCode, 401);
  });

  it('"4Ps member since" is kept only with the 4Ps mark, in the app and for staff (2 Jan 2027)', async () => {
    const marked = { relationship_to_head: 'Daughter', is_four_ps_beneficiary: true, four_ps_since: '2019-03' };
    const dina = await call('POST', '/citizen/family-members', ana.h, { full_name: 'Dina Bautista', ...marked });
    assert.equal(dina.statusCode, 201, dina.body);
    assert.equal(dina.json().fourPsSince, '2019-03');
    const edit = (body: object) => call('PATCH', `/citizen/family-members/${dina.json().individualId}`, ana.h, body);
    assert.equal((await edit({ occupation: 'Student' })).json().fourPsSince, '2019-03', 'sent by an app that never heard of it');
    assert.equal((await edit({ is_four_ps_beneficiary: false })).json().fourPsSince, null, 'it goes with the mark');
    const without = await edit({ four_ps_since: '2019' });
    assert.deepEqual([without.statusCode, without.json().fourPsSince], [200, null], 'a date without the mark is not kept');

    const home = (await app.deps.store.repo(C.households).findOne({ owner_account_id: ana.accountId }))!;
    const elsa = (r: Awaited<ReturnType<typeof edit>>): { id: string; four_ps_since: string | null } => {
      assert.ok(r.statusCode < 300, r.body);
      return r.json().families[0].members.find((m: { full_name: string }) => m.full_name === 'Elsa Bautista');
    };
    const added = elsa(await call('POST', `/staff/households/${home.id}/members`, sa, { full_name: 'Elsa Bautista', ...marked }));
    assert.equal(added.four_ps_since, '2019-03');
    const change = (body: object) => call('PATCH', `/staff/households/${home.id}/members/${added.id}`, sa, body);
    assert.equal(elsa(await change({ four_ps_since: '2018' })).four_ps_since, '2018', 'the year alone is enough');
    for (const [four_ps_since, message] of [
      ['2026-11', 'This month has not come yet.'],
      ['2007', '4Ps started in 2008. Check the year.'],
    ] as const) {
      const r = await change({ four_ps_since });
      assert.equal(r.statusCode, 400, r.body);
      assert.ok(r.body.includes(message), r.body);
    }
    assert.equal(elsa(await change({ is_four_ps_beneficiary: false })).four_ps_since, null);
  });

  it('a transfer moves the household and family with the resident', async () => {
    const res = await call('POST', `/staff/residents/${ana.residentNo}/transfer`, sa, { barangay: 'Bacolod', reason: 'Moved house' });
    assert.equal(res.statusCode, 200, res.body);
    const row = await app.deps.store.repo(C.households).findOne({ owner_account_id: ana.accountId });
    assert.equal(row!.barangay, 'Bacolod');
    assert.equal((await app.deps.store.repo(C.families).findOne({ owner_account_id: ana.accountId }))!.barangay, 'Bacolod');
    assert.equal((await call('GET', `/staff/households/${row!.id}`, tawad1)).statusCode, 403);
  });
});
