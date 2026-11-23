import assert from 'node:assert/strict';
import { it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getApps, deleteApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { buildTestApp } from '../helpers.ts';
import { FileStore } from '../../src/adapters/data/file/file-store.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import { C } from '../../src/data/collections.ts';

it(
  'loopback SDK + actual FileStore: explicit first use, ownership-only save, raw unknowns, registry parity and stale no-write',
  { skip: process.env['MILAGROS_FIREBASE_EMULATOR_TEST'] !== 'true', timeout: 90000 },
  async () => {
    for (const name of ['FIREBASE_AUTH_EMULATOR_HOST', 'FIRESTORE_EMULATOR_HOST'])
      assert.match(process.env[name] ?? '', /^127\.0\.0\.1:\d+$/);
    const project = 'demo-milagros-onboarding',
      suffix = randomUUID(),
      email = `household-${suffix}@example.test`,
      password = 'synthetic-local-only-password';
    const dir = await mkdtemp(join(tmpdir(), 'milagros-household-')),
      clock = new ManualClock(),
      ids = new SequentialIdGen(),
      store = FileStore.open(dir, clock, ids);
    const app = await buildTestApp(
      {
        AUTH_PROVIDER: 'firebase',
        FIREBASE_PROJECT_ID: project,
        FIREBASE_WEB_API_KEY: 'local',
        FIREBASE_CITIZEN_ONBOARDING: 'true',
        FIREBASE_ONBOARDING_EMAIL_ALLOWLIST: email,
      },
      { store, clock, ids },
    );
    const sdk = getApps().find((a) => a.name === `milagros-${project}`)!,
      db = getFirestore(sdk),
      auth = getAuth(sdk);
    const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: object, token?: string) =>
      app.inject({
        method,
        url: `/api/v1${path}`,
        ...(payload ? { payload } : {}),
        ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
      });
    try {
      const registration = await call('POST', '/citizen/register', {
        client_uuid: randomUUID(),
        first_name: 'Synthetic',
        last_name: 'Household',
        birthdate: '2000-01-01',
        sex: 'Prefer not',
        mobile: '09900001387',
        email,
        password,
        barangay: 'Tawad',
        terms_accepted: true,
      });
      assert.equal(registration.statusCode, 201, registration.body);
      const session = registration.json(),
        uid = session.me.user.auth_uid,
        accountId = session.me.account.id;
      // Canonical UID is obtained from local emulator only, never an external credential.
      const actualUid = uid ?? (await auth.getUserByEmail(email)).uid;
      const cloudRef = db.collection('milagros_citizens').doc(actualUid);
      const initial = (await cloudRef.get()).data()!;
      assert.equal((await store.repo(C.households).all({ owner_account_id: accountId })).length, 0);
      assert.equal((await store.repo(C.families).all({ owner_account_id: accountId })).length, 0);
      assert.ok(Object.values(initial['individual'].household).every((v) => v === null));
      const first = await call('GET', '/citizen/household', undefined, session.token);
      assert.equal(first.statusCode, 200, first.body);
      const before = first.json();
      assert.ok(before.options.housingOwnership.includes('Owned'));
      assert.equal(before.members.length, 0);
      assert.equal(before.household.otherFamilies.length, 0);
      const beforeHousehold = await store.repo(C.households).require(before.household.householdId);
      const beforeFamily = await store.repo(C.families).require(before.family.familyId);
      const historyBefore = await store.repo(C.profileChanges).all({ account_id: accountId });
      const saved = await call(
        'PUT',
        '/citizen/household',
        { expected_version: before.version, household: { housing_ownership: 'Owned' } },
        session.token,
      );
      assert.equal(saved.statusCode, 200, saved.body);
      assert.equal(saved.json().household.housingOwnership, 'Owned');
      const cloud = (await cloudRef.get()).data()!,
        wanted = { ...initial['individual'].household, housing_ownership: 'Owned' };
      assert.deepEqual(cloud['individual'].household, wanted);
      assert.equal(Object.values(wanted).filter((v) => v === null).length, 9);
      const raw = await store.repo(C.households).require(beforeHousehold.id);
      assert.deepEqual(raw.info, wanted);
      assert.equal(raw.version, beforeHousehold.version + 1);
      assert.deepEqual(await store.repo(C.families).require(beforeFamily.id), beforeFamily);
      assert.deepEqual(raw.other_families, beforeHousehold.other_families);
      const history = await store.repo(C.profileChanges).all({ account_id: accountId });
      assert.equal(history.length, historyBefore.length + 1);
      assert.equal(history.at(-1)!.field, 'household.housing_ownership');
      assert.equal(history.at(-1)!.old_value, null);
      assert.equal(history.at(-1)!.new_value, 'Owned');
      assert.deepEqual(cloud['history'], history);
      const disk = JSON.parse(await readFile(join(dir, 'households.json'), 'utf8'));
      assert.deepEqual(disk.rows.find((r: { id: string }) => r.id === raw.id).info, wanted);
      const staffIdentity = await auth.createUser({ email: `staff-${suffix}@example.test`, password });
      const staff = await store.repo(C.users).insert({
        auth_uid: staffIdentity.uid,
        kind: 'staff',
        email: staffIdentity.email!,
        mobile: null,
        display_name: 'Explicit registry staff',
        person_id: 'household-registry',
        disabled_at: null,
        token_version: 0,
        demo: false,
      });
      const staffProfile = await store.repo(C.staffProfiles).insert({
        user_id: staff.id,
        person_id: staff.person_id!,
        display_name: staff.display_name,
        role_title: 'Staff',
        role_key: null,
        super_admin: false,
        scope: ['Tawad'],
      });
      await store
        .repo(C.staffGrants)
        .insert({ staff_id: staffProfile.id, tab: 'residents', subs: ['resident-registry'], items: { 'Resident registry': ['View'] } });
      await db
        .collection('milagros_user_mappings')
        .doc(staffIdentity.uid)
        .set({ firebase_uid: staffIdentity.uid, canonical_user_id: staff.id, enabled: true });
      const login = await call('POST', '/auth/sign-in', { method: 'password', identifier: staffIdentity.email!, password });
      assert.equal(login.statusCode, 200, login.body);
      const detail = await call('GET', `/staff/residents/${accountId}`, undefined, login.json().token);
      assert.equal(detail.statusCode, 200, detail.body);
      assert.equal(detail.json().household.housingOwnership, 'Owned');
      assert.equal(detail.json().householdId, raw.id);
      const diskBefore = await readFile(join(dir, 'households.json'), 'utf8');
      const stale = await call(
        'PUT',
        '/citizen/household',
        { expected_version: before.version, household: { housing_ownership: 'Renting' } },
        session.token,
      );
      assert.equal(stale.statusCode, 409);
      assert.deepEqual((await cloudRef.get()).data(), cloud);
      assert.equal(await readFile(join(dir, 'households.json'), 'utf8'), diskBefore);
      assert.deepEqual(await store.repo(C.profileChanges).all({ account_id: accountId }), history);
      const reopened = await call('GET', '/citizen/household', undefined, session.token);
      assert.equal(reopened.json().household.householdId, raw.id);
      assert.equal(reopened.json().family.familyId, beforeFamily.id);
      assert.equal(reopened.json().household.housingOwnership, 'Owned');
      assert.equal((await store.repo(C.familyMembers).all({ family_id: beforeFamily.id })).length, 0);
      process.stdout.write('Synthetic retained local FileStore evidence directory:' + ' ' + dir + '\n');
    } finally {
      await app.close();
      await store.close();
      await deleteApp(sdk);
    }
  },
);
