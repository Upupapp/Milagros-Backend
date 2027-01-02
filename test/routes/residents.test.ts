import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { completeness, individualFromAccount, addMonths } from '../../src/modules/residents/profile.ts';
import { NICANOR, PERLITA, bearer, buildDemoApp, multipart, signIn } from '../helpers.ts';

const staff = (id: string) => `${id}@milagros-admin.test`;
type H = Record<string, string>;

describe('resident master profile (Sprint 8)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let perlita: H;
  let nicanor: H;
  const call = (method: string, url: string, headers: H, payload?: unknown) =>
    app.inject({
      method: method as 'GET',
      url: `/api/v1${url}`,
      headers,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  async function photo(h: H) {
    const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#39c' } })
      .png()
      .toBuffer();
    const mp = multipart({ purpose: 'profile_photo' }, { data: png, contentType: 'image/png' });
    return (await app.inject({ method: 'POST', url: '/api/v1/files', headers: { ...h, ...mp.headers }, payload: mp.payload })).json()
      .id as string;
  }

  before(async () => {
    app = await buildDemoApp({}, { clock });
    perlita = bearer(await signIn(app, PERLITA));
    nicanor = bearer(await signIn(app, NICANOR));
  });
  after(() => app.close());

  it('GET /citizen/profile returns the mobile Individual JSON with server-computed completeness', async () => {
    const res = await call('GET', '/citizen/profile', perlita);
    assert.equal(res.statusCode, 200, res.body);
    const p = res.json();
    assert.equal(p.account.resident_no, 'MM-RES-2024-9002');
    assert.equal(p.profile.personal.firstName, 'Perlita');
    assert.equal(p.profile.personal.middleName, '', 'strings are "" not null, as in the app');
    assert.equal(p.profile.personal.educationalAttainment, 'Senior High School');
    assert.equal(p.profile.personal.isFourPsBeneficiary, true);
    assert.equal(p.profile.emergencyContactName, 'Rogelio Escano');
    assert.deepEqual(p.completeness, {
      overall: 74,
      personal: 100,
      family: 100,
      household: 13,
      sections: { personal: 'Complete', family: 'Complete', household: 'In Progress' },
    });
    assert.deepEqual(p.locks, { name: true, barangay: true });
    // Every key the mobile Individual.fromJson reads is present.
    for (const k of [
      'individualId',
      'firstName',
      'middleName',
      'lastName',
      'suffix',
      'sex',
      'birthdate',
      'civilStatus',
      'mobile',
      'email',
      'barangay',
      'sitioPurok',
      'completeAddress',
      'occupation',
      'educationalAttainment',
      'maidenName',
      'placeOfBirth',
      'schoolName',
      'yearOrGradeLevel',
      'degreeProgramOrCourse',
      'lastSchoolAverageGrade',
      'communityInvolvement',
      'postGraduationPlans',
      'isSeniorCitizen',
      'isPWD',
      'isSoloParent',
      'isVoter',
      'isFourPsBeneficiary',
      'fourPsSince',
      'photoPath',
      'photoBytesBase64',
      'photoRemoved',
      'documentPaths',
      'relationshipToHead',
      'hasMilagrosMasbateAccount',
      'linkedCitizenAccountId',
      'familyId',
      'householdId',
      'source',
    ]) {
      assert.ok(k in p.profile.personal, k);
    }
    assert.equal((await call('GET', '/citizen/profile', bearer(await signIn(app, staff('sa'))))).statusCode, 403);
    assert.equal((await call('GET', '/citizen/profile', {})).statusCode, 401);
  });

  it('completeness follows the mobile formula (personal 40 / family 30 / household 30)', () => {
    const base = {
      id: 'i0',
      version: 1,
      created_at: '',
      updated_at: '',
      ...individualFromAccount({
        id: 'a',
        user_id: 'u',
        first_name: 'A',
        middle_name: null,
        last_name: 'B',
        suffix: null,
        birthdate: null,
        sex: null,
        email: null,
        mobile: null,
        barangay: 'Tawad',
        barangay_id: 'x',
        purok: null,
        address: null,
        civil_status: null,
        occupation: null,
      } as never),
    };
    assert.equal(completeness(base).overall, Math.round((0.3 * 0.4 + 0.3 + (1 / 8) * 0.3) * 100));
    const full = {
      ...base,
      id: 'i',
      version: 1,
      created_at: '',
      updated_at: '',
      sex: 'Male',
      birthdate: '1990-01-01',
      civil_status: 'Single',
      mobile: '0917',
      sitio_purok: 'P1',
      complete_address: 'X',
      occupation: 'Farmer',
      household: {
        sitio_purok: 'P1',
        complete_address: 'X',
        housing_ownership: 'Owned',
        housing_type: 'Wood',
        number_of_rooms: 2,
        water_source: 'Deep Well',
        toilet_facility: 'Open Pit',
        electricity_source: 'Solar',
        has_internet_access: false,
        monthly_income: null,
      },
    };
    assert.equal(completeness(full).overall, 100);
  });

  it('PATCH /citizen/profile updates fields, recomputes completeness, mirrors the account and keeps history', async () => {
    const res = await call('PATCH', '/citizen/profile', nicanor, {
      personal: { sitioPurok: 'Purok 4', isVoter: true, educationalAttainment: 'Vocational' },
      household: {
        housingOwnership: 'Owned',
        housingType: 'Wood',
        waterSource: 'Deep Well',
        toiletFacility: 'Open Pit',
        electricitySource: 'Solar',
        sitioPurok: 'Purok 4',
        completeAddress: 'Purok 4, Jamorawon',
      },
      emergencyContact: { name: 'Sample Contact', relationship: 'Spouse', number: '0918 000 9001' },
    });
    assert.equal(res.statusCode, 200, res.body);
    const p = res.json();
    assert.equal(p.profile.personal.sitioPurok, 'Purok 4');
    assert.equal(p.profile.emergencyContactNumber, '09180009001');
    assert.equal(p.completeness.household, 100);
    assert.ok(p.changed.includes('sitio_purok') && p.changed.includes('emergency_contact'));
    const account = (await app.deps.store.repo(C.residentAccounts).findOne({ resident_no: 'MM-RES-2024-9001' }))!;
    assert.equal(account.purok, 'Purok 4');
    assert.equal(account.profile_completeness, p.completeness.overall);
    const me = (await call('GET', '/auth/me', nicanor)).json();
    assert.equal(me.account.profile_completeness, p.completeness.overall);
    assert.ok((await app.deps.store.repo(C.profileChanges).count({ account_id: account.id })) >= 4);
  });

  it('validates option lists and dates', async () => {
    for (const body of [
      { personal: { civilStatus: 'Complicated' } },
      { personal: { birthdate: '04/02/2001' } },
      { household: { waterSource: 'River' } },
      { emergencyContact: { name: 'X', relationship: 'Y', number: '123' } },
    ]) {
      assert.equal((await call('PATCH', '/citizen/profile', nicanor, body)).statusCode, 400, JSON.stringify(body));
    }
  });

  it('the name is locked after verification; an unverified resident may still correct it', async () => {
    const locked = await call('PATCH', '/citizen/profile', perlita, { personal: { firstName: 'Perla' } });
    assert.equal(locked.statusCode, 409);
    assert.equal(locked.json().error.code, 'NAME_LOCKED');
    assert.equal(
      (await call('PATCH', '/citizen/profile', perlita, { personal: { firstName: 'Perlita' } })).statusCode,
      200,
      'same value is fine',
    );
    const open = await call('PATCH', '/citizen/profile', nicanor, { personal: { middleName: 'Reyes' } });
    assert.equal(open.statusCode, 200);
    assert.equal(open.json().profile.personal.middleName, 'Reyes');
  });

  it('a verified resident cannot move barangay themselves; an unverified one can (by name or id)', async () => {
    assert.equal(
      (await call('PATCH', '/citizen/profile', perlita, { personal: { barangay: 'Tawad' } })).json().error.code,
      'BARANGAY_LOCKED',
    );
    const b = (await call('GET', '/barangays', {})).json().items.find((x: { name: string }) => x.name === 'Bara');
    const moved = await call('PATCH', '/citizen/profile', nicanor, { personal: { barangay_id: b.id } });
    assert.equal(moved.json().account.barangay, 'Bara');
    await call('PATCH', '/citizen/profile', nicanor, { personal: { barangay: 'Jamorawon' } });
  });

  it('stale expected_version → 409', async () => {
    const v = (await call('GET', '/citizen/profile', nicanor)).json().version;
    assert.equal(
      (await call('PATCH', '/citizen/profile', nicanor, { personal: { occupation: 'Seaweed Farmer' }, expected_version: v })).statusCode,
      200,
    );
    assert.equal(
      (await call('PATCH', '/citizen/profile', nicanor, { personal: { occupation: 'Fisherman' }, expected_version: v })).json().error.code,
      'VERSION_CONFLICT',
    );
    await call('PATCH', '/citizen/profile', nicanor, { personal: { occupation: 'Fisherman' } });
  });

  it('profile photo: set, then a 6-month cooldown; removing does not reset it', async () => {
    const f1 = await photo(perlita);
    const set = await call('PUT', '/citizen/profile/photo', perlita, { file_id: f1 });
    assert.equal(set.statusCode, 200, set.body);
    assert.equal(set.json().next_change_allowed_at, addMonths(clock.now().toISOString(), 6).toISOString());
    const f2 = await photo(perlita);
    const again = await call('PUT', '/citizen/profile/photo', perlita, { file_id: f2 });
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().error.code, 'PHOTO_COOLDOWN');
    const removed = await call('DELETE', '/citizen/profile/photo', perlita);
    assert.equal(removed.json().photo.file_id, null);
    assert.equal(removed.json().photo.on_cooldown, true);
    assert.equal(
      (await call('PUT', '/citizen/profile/photo', nicanor, { file_id: f2 })).json().error.code,
      'FILE_INVALID',
      'not your file',
    );
    clock.advance(184 * 86_400_000);
    perlita = bearer(await signIn(app, PERLITA));
    nicanor = bearer(await signIn(app, NICANOR));
    assert.equal((await call('PUT', '/citizen/profile/photo', perlita, { file_id: f2 })).statusCode, 200);
  });
});

describe('staff resident registry (Sprint 8)', () => {
  let app: FastifyInstance;
  const call = (method: string, url: string, headers: H, payload?: unknown) =>
    app.inject({
      method: method as 'GET',
      url: `/api/v1${url}`,
      headers,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  before(async () => {
    app = await buildDemoApp();
  });
  after(() => app.close());

  it('lists residents in the portal ResidentRecord shape, filtered by scope, barangay, status and q', async () => {
    const sa = bearer(await signIn(app, staff('sa')));
    const all = (await call('GET', '/staff/residents', sa)).json();
    assert.equal(all.total, 11, 'the 3 mobile demo residents + 8 portal E2E residents (v1.1.1)');
    const perl = all.items.find((r: { residentNo: string }) => r.residentNo === 'MM-RES-2024-9002');
    assert.equal(perl.status, 'Verified');
    assert.equal(perl.queue, 'Approved');
    assert.deepEqual(perl.classes, ['4Ps Beneficiary']);
    assert.equal(perl.education, 'Senior High School');
    assert.equal((await call('GET', '/staff/residents?status=Unverified', sa)).json().total, 6);
    assert.equal((await call('GET', '/staff/residents?status=Pending%20Review', sa)).json().total, 6);
    assert.equal((await call('GET', '/staff/residents?barangay=Jamorawon', sa)).json().total, 1);
    const b = (await call('GET', '/barangays', {})).json().items.find((x: { name: string }) => x.name === 'Matanglad');
    assert.equal((await call('GET', `/staff/residents?barangay_id=${b.id}`, sa)).json().total, 2);
    assert.equal((await call('GET', '/staff/residents?q=sarmiento', sa)).json().total, 1);
    assert.equal((await call('GET', '/staff/residents?q=9002', sa)).json().total, 2);
    const page = (await call('GET', '/staff/residents?limit=2', sa)).json();
    assert.equal(page.items.length, 2);
    const page2 = (await call('GET', `/staff/residents?limit=2&cursor=${page.next_cursor}`, sa)).json();
    assert.equal(page2.items.length, 2);
    assert.notEqual(page2.items[0].id, page.items[0].id);
    assert.notEqual(page2.next_cursor, null, '11 residents: more pages follow');
    // Brgy. Tawad staff see only the 4 Tawad E2E residents (v1.1.1), none of Matanglad/Jamorawon.
    const tawad = (await call('GET', '/staff/residents', bearer(await signIn(app, staff('tawad1'))))).json();
    assert.equal(tawad.total, 4);
    assert.ok(tawad.items.every((r: { barangay: string }) => r.barangay === 'Tawad'));
    assert.equal((await call('GET', '/staff/residents', bearer(await signIn(app, staff('editor1'))))).json().error.code, 'NO_ACCESS');
  });

  it('detail: out of scope → 403; includes emergency contact and history', async () => {
    const sa = bearer(await signIn(app, staff('sa')));
    const d = await call('GET', '/staff/residents/MM-RES-2024-9002', sa);
    assert.equal(d.statusCode, 200, d.body);
    assert.deepEqual(d.json().emergency, { name: 'Rogelio Escano', relationship: 'Brother', phone: '09190009012' });
    assert.equal(
      (await call('GET', '/staff/residents/MM-RES-2024-9002', bearer(await signIn(app, staff('tawad1'))))).json().error.code,
      'OUT_OF_SCOPE',
    );
    assert.equal((await call('GET', '/staff/residents/nope', sa)).statusCode, 404);
  });

  it('edit needs the Edit action; name locked; barangay goes through transfer', async () => {
    const viewer = bearer(await signIn(app, staff('viewer')));
    const no = await call('PATCH', '/staff/residents/MM-RES-2024-9001', viewer, { occupation: 'Farmer' });
    assert.equal(no.statusCode, 403);
    assert.equal(no.json().error.message, 'Needs the Edit action on Resident registry');
    const sa = bearer(await signIn(app, staff('sa')));
    const ok = await call('PATCH', '/staff/residents/MM-RES-2024-9001', sa, {
      occupation: 'Farmer',
      classes: ['Registered Voter', 'Solo Parent'],
      education: 'High School',
    });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().occupation, 'Farmer');
    assert.deepEqual(ok.json().classes, ['Solo Parent', 'Registered Voter']);
    assert.equal((await call('PATCH', '/staff/residents/MM-RES-2024-9001', sa, { firstName: 'Nic' })).json().error.code, 'NAME_LOCKED');
    // Standards batch 2: the edit form sends the suffix; the stored one (none here) changes nothing, another is locked.
    for (const suffix of [null, '', '  ']) {
      const same = await call('PATCH', '/staff/residents/MM-RES-2024-9001', sa, { suffix, occupation: 'Farmer' });
      assert.equal(same.statusCode, 200, same.body);
    }
    const sfx = await call('PATCH', '/staff/residents/MM-RES-2024-9001', sa, { suffix: 'Jr.' });
    assert.equal(sfx.statusCode, 409);
    assert.equal(sfx.json().error.code, 'NAME_LOCKED');
    assert.equal(sfx.json().error.details.field, 'suffix');
    assert.equal((await call('PATCH', '/staff/residents/MM-RES-2024-9001', sa, { suffix: 'x'.repeat(11) })).statusCode, 400);
    assert.equal((await call('PATCH', '/staff/residents/MM-RES-2024-9001', sa, { barangay: 'Bara' })).json().error.code, 'USE_TRANSFER');
    const hist = (await call('GET', '/staff/residents/MM-RES-2024-9001', sa)).json().history;
    assert.equal(hist[0].by, 'Super Admin');
    assert.ok(hist.some((h: { field: string }) => h.field === 'occupation'));
    const log = (await call('GET', '/staff/audit-log?action=resident.update&limit=1', sa)).json().items[0];
    // Item 16: the audit names the changed field; the values are withheld (the resident's history keeps them).
    assert.equal(log.before.occupation, '[withheld]');
    assert.equal(log.after.occupation, '[withheld]');
    assert.ok(log.after.changed.includes('occupation'));
  });

  it('transfer needs Edit and whole-LGU scope; files and scope follow the resident; the resident is notified', async () => {
    const sa = bearer(await signIn(app, staff('sa')));
    // A barangay-scoped editor (tawad1 given Edit on the registry) cannot transfer.
    const cur = (await call('GET', '/staff/users/tawad1', sa)).json().person.tabs;
    cur.residents.items['Resident registry'] = ['View', 'Verify', 'Edit'];
    await call('PUT', '/staff/users/tawad1/grants', sa, { tabs: cur });
    const t1 = bearer(await signIn(app, staff('tawad1')));
    assert.equal(
      (await call('POST', '/staff/residents/MM-RES-2024-9001/transfer', t1, { barangay: 'Tawad', reason: 'Moved' })).json().error.code,
      'LGU_SCOPE_REQUIRED',
    );
    const nic = bearer(await signIn(app, NICANOR));
    await app.inject({ method: 'POST', url: '/api/v1/devices', headers: nic, payload: { push_token: 'fcm-nicanor', platform: 'android' } });
    const res = await call('POST', '/staff/residents/MM-RES-2024-9001/transfer', sa, { barangay: 'Tawad', reason: 'Moved to Tawad' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().barangay, 'Tawad');
    assert.equal(
      (await call('POST', '/staff/residents/MM-RES-2024-9001/transfer', sa, { barangay: 'Tawad', reason: 'again' })).json().error.code,
      'SAME_BARANGAY',
    );
    // Now in Tawad: Tawad staff see him.
    assert.equal((await call('GET', '/staff/residents/MM-RES-2024-9001', t1)).statusCode, 200);
    const sent = (await call('GET', `/dev/notifications/sent?identifier=${NICANOR}`, {})).json().items;
    assert.ok(sent.some((s: { payload: { data: { kind: string } } }) => s.payload?.data.kind === 'resident.transferred'));
  });
});
