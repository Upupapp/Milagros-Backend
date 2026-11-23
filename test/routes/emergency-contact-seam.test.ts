import assert from 'node:assert/strict';
import { it, mock } from 'node:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { FileStore } from '../../src/adapters/data/file/file-store.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { randomIdGen } from '../../src/ports/idgen.ts';
import { C } from '../../src/data/collections.ts';
import { CitizenOnboarding } from '../../src/wiring/citizen-onboarding.ts';
import { bearer, buildDemoApp, NICANOR, signIn } from '../helpers.ts';
import { caller } from '../request-helpers.ts';

it('local actual FileStore/cloud-hook: normal contact projection and context; cloud-before-file failure cannot refresh contact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'milagros-emergency-seam-')),
    clock = new ManualClock('2026-11-02T00:00:00Z');
  const store = FileStore.open(dir, clock, randomIdGen),
    app = await buildDemoApp({}, { store, clock });
  const noNetwork = mock.method(globalThis, 'fetch', async () => {
    throw new Error('LOCAL_TEST_NETWORK_FORBIDDEN');
  });
  try {
    const call = caller(app),
      h = bearer(await signIn(app, NICANOR));
    const me = (await call('GET', '/auth/me', h)).json(),
      accountId = me.account.id;
    const account = await store.repo(C.residentAccounts).require(accountId);
    assert.ok(!['Approved', 'Verified'].includes(account.status));
    await call('GET', '/citizen/household', h);
    const prep = (await call('GET', '/citizen/preparedness', h)).json();
    assert.equal(
      (
        await call('PATCH', '/citizen/preparedness/checklist', h, {
          expected_version: prep.checklist.version,
          tasks: { essentials: 'todo' },
        })
      ).statusCode,
      200,
    );
    const user = await store.repo(C.users).update(account.user_id!, { demo: false, record_authority: 'firestore_onboarding_v1' });
    const initialIndividual = (await store.repo(C.individuals).findOne({ account_id: accountId }))!;
    const initialHistory = await store.repo(C.profileChanges).all({ account_id: accountId });
    const timestamp = clock.now().toISOString();
    let cloud = {
      schema: 2,
      revision: 1,
      operation: randomUUID(),
      user,
      account: await store.repo(C.residentAccounts).require(accountId),
      individual: initialIndividual,
      history: initialHistory,
      registrationEvent: {
        id: randomUUID(),
        version: 1,
        created_at: timestamp,
        updated_at: timestamp,
        type: 'account.registered',
        entity: 'resident_account',
        entity_id: accountId,
        payload: { user_id: user.id, resident_no: account.resident_no },
        actor_user_id: user.id,
        request_id: null,
        dispatched_at: null,
      },
    };
    // Narrow local Firestore transaction-port double: real production hook, NO SDK/network/provider behavior claim.
    const doc = { get: async () => ({ exists: true, data: () => structuredClone(cloud) }) };
    let cloudCommits = 0;
    const db = {
      collection: () => ({ doc: () => doc }),
      runTransaction: async (
        fn: (tx: {
          get: () => Promise<{ data: () => typeof cloud }>;
          set: (_ref: unknown, value: typeof cloud) => void;
        }) => Promise<unknown>,
      ) =>
        fn({
          get: async () => ({ data: () => structuredClone(cloud) }),
          set: (_ref, value) => {
            cloud = structuredClone(value);
            cloudCommits++;
          },
        }),
    };
    const onboarding = new CitizenOnboarding(store, 'local-test', 'unused', new Set(), db as unknown as Firestore);
    await onboarding.refresh(user.auth_uid);
    const beforeProfile = (await call('GET', '/citizen/profile', h)).json();
    const beforeChecklist = await store.repo(C.preparednessChecklists).require(prep.checklist.id);
    const beforeFamilies = await store.repo(C.families).all({}),
      beforeHouseholds = await store.repo(C.households).all({});
    const contact = { name: 'Synthetic Local Contact', relationship: 'Sibling', number: '09900001401' };
    const result = await call('PATCH', '/citizen/profile', h, { expected_version: beforeProfile.version, emergency_contact: contact });
    assert.equal(result.statusCode, 200, result.body);
    const saved = result.json();
    assert.equal(saved.profile.emergencyContactName, contact.name);
    assert.equal(saved.profile.emergencyContactNumber, contact.number);
    assert.equal(saved.version, beforeProfile.version + 1);
    assert.deepEqual(saved.completeness, beforeProfile.completeness);
    const localContact = await store.repo(C.emergencyContacts).findOne({ account_id: accountId });
    assert.ok(localContact);
    assert.equal(localContact.number, contact.number);
    assert.equal(cloudCommits, 1);
    assert.equal(cloud.individual.version, saved.version);
    assert.equal(cloud.history.length, initialHistory.length + 1);
    assert.equal(cloud.history.at(-1)!.field, 'emergency_contact');
    assert.equal('emergencyContact' in cloud, false);
    assert.equal('emergency_contacts' in cloud, false);
    const checklist = await store.repo(C.preparednessChecklists).require(beforeChecklist.id);
    assert.deepEqual(checklist.tasks, beforeChecklist.tasks);
    assert.equal(checklist.context_revision, beforeChecklist.context_revision + 1);
    assert.equal(checklist.version, beforeChecklist.version + 1);
    const contextHistory = await store.repo(C.preparednessHistory).all({ entity: 'checklist', entity_id: checklist.id });
    assert.equal(contextHistory.length, 2);
    assert.equal(contextHistory.filter((row) => row.reason.endsWith(':contact')).length, 1);
    assert.deepEqual(await store.repo(C.families).all({}), beforeFamilies);
    assert.deepEqual(await store.repo(C.households).all({}), beforeHouseholds);
    const disk = JSON.parse(await readFile(join(dir, 'emergency_contacts.json'), 'utf8'));
    assert.equal(disk.rows.find((r: { account_id: string }) => r.account_id === accountId).number, contact.number);
    const frozenCloud = structuredClone(cloud),
      frozenHistory = await store.repo(C.profileChanges).all({ account_id: accountId });
    const stale = await call('PATCH', '/citizen/profile', h, {
      expected_version: beforeProfile.version,
      emergency_contact: { ...contact, name: 'Stale must not write' },
    });
    assert.equal(stale.statusCode, 409);
    assert.deepEqual(cloud, frozenCloud);
    assert.deepEqual(await store.repo(C.profileChanges).all({ account_id: accountId }), frozenHistory);
    // Independent second local fixture branch: change contact once, force failure before ANY FileStore persistence.
    const originalPersist = (store as unknown as { persist: (rows: unknown) => Promise<void> }).persist.bind(store);
    let fail = true;
    const persistFailure = mock.method(
      store as unknown as { persist: (rows: unknown) => Promise<void> },
      'persist',
      async (rows: unknown) => {
        if (fail) {
          fail = false;
          throw new Error('SYNTHETIC_BEFORE_FILE_PERSIST');
        }
        return originalPersist(rows);
      },
    );
    const next = { ...contact, name: 'Synthetic Cloud-only Attempt' };
    try {
      const failed = await call('PATCH', '/citizen/profile', h, { expected_version: saved.version, emergency_contact: next });
      assert.equal(failed.statusCode, 500);
    } finally {
      persistFailure.mock.restore();
    }
    assert.equal(cloudCommits, 2);
    assert.equal(cloud.history.at(-1)!.field, 'emergency_contact');
    assert.deepEqual(cloud.history.at(-1)!.new_value, next);
    assert.equal(cloud.individual.version, saved.version + 1);
    assert.deepEqual(await store.repo(C.emergencyContacts).require(localContact.id), localContact);
    assert.deepEqual(await store.repo(C.preparednessChecklists).require(checklist.id), checklist);
    await onboarding.refresh(user.auth_uid);
    const recovered = (await call('GET', '/citizen/profile', h)).json();
    assert.equal(recovered.version, cloud.individual.version);
    assert.equal(recovered.profile.emergencyContactName, contact.name, 'refresh cannot reconstruct file contact from cloud history');
    assert.equal((await store.repo(C.profileChanges).all({ account_id: accountId })).length, cloud.history.length);
    assert.equal((await store.repo(C.emergencyContacts).require(localContact.id)).name, contact.name);
    assert.deepEqual(await store.repo(C.preparednessChecklists).require(checklist.id), checklist);
    assert.equal(cloudCommits, 2, 'normal refresh performs no retry of attempted business write');
    process.stdout.write('Retained emergency seam fixture (synthetic failed branch preserved):' + ' ' + dir + '\n');
  } finally {
    noNetwork.mock.restore();
    await app.close();
    await store.close();
  }
});
