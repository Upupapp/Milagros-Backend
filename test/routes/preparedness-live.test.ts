import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStore } from '../../src/adapters/data/file/file-store.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { randomIdGen } from '../../src/ports/idgen.ts';
import { C } from '../../src/data/collections.ts';
import { bearer, buildDemoApp, NICANOR, signIn } from '../helpers.ts';
import { caller } from '../request-helpers.ts';

it('normal unverified own checklist uses existing family, saves only essentials and persists one history; stale save is no-write', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'milagros-preparedness-')),
    clock = new ManualClock('2026-11-02T00:00:00Z');
  const store = FileStore.open(dir, clock, randomIdGen),
    app = await buildDemoApp({}, { store, clock });
  let closed = false;
  try {
    const call = caller(app),
      citizen = bearer(await signIn(app, NICANOR));
    const principal = await call('GET', '/auth/me', citizen);
    assert.equal(principal.statusCode, 200);
    const accountId = principal.json().account.id;
    const account = await store.repo(C.residentAccounts).require(accountId);
    assert.ok(!['Approved', 'Verified'].includes(account.status));
    // Explicit local fixture setup creates existing family BEFORE the preparedness slice.
    const familyResponse = await call('GET', '/citizen/household', citizen);
    assert.equal(familyResponse.statusCode, 200);
    const family = familyResponse.json();
    assert.equal(await store.repo(C.preparednessChecklists).count({ owner_account_id: accountId }), 0);
    const familyBefore = await store.repo(C.families).all({}),
      householdBefore = await store.repo(C.households).all({});
    const individualBefore = await store.repo(C.individuals).all({}),
      profileHistoryBefore = await store.repo(C.profileChanges).all({});
    const first = await call('GET', '/citizen/preparedness', citizen);
    assert.equal(first.statusCode, 200, first.body);
    const b = first.json();
    assert.equal(b.checklist.owner_account_id, accountId);
    assert.equal(b.checklist.family_id, family.family.familyId);
    assert.equal(b.checklist.household_id, family.household.householdId);
    assert.deepEqual(b.checklist.tasks, {
      contact: 'unknown',
      support: 'unknown',
      plan: 'unknown',
      essentials: 'unknown',
      centre: 'unknown',
    });
    assert.equal(b.checklist.context_revision, 1);
    assert.equal(b.public_risk.state, 'unavailable');
    assert.equal(b.public_risk.reason, 'unassessed');
    assert.equal(await store.repo(C.preparednessHistory).count({ entity: 'checklist', entity_id: b.checklist.id }), 0);
    const saved = await call('PATCH', '/citizen/preparedness/checklist', citizen, {
      expected_version: b.checklist.version,
      tasks: { essentials: 'todo' },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const s = saved.json();
    assert.deepEqual(s.checklist.tasks, { ...b.checklist.tasks, essentials: 'todo' });
    assert.equal(s.checklist.id, b.checklist.id);
    assert.equal(s.checklist.version, b.checklist.version + 1);
    const history = await store.repo(C.preparednessHistory).all({ entity: 'checklist', entity_id: b.checklist.id });
    assert.equal(history.length, 1);
    assert.equal(history[0]!.reason, 'citizen:explicit_save');
    assert.equal(history[0]!.actor_user_id, account.user_id);
    assert.deepEqual(history[0]!.before, b.checklist);
    assert.deepEqual(history[0]!.after, s.checklist);
    const diskBefore = await readFile(join(dir, 'preparedness_checklists.json'), 'utf8');
    const stale = await call('PATCH', '/citizen/preparedness/checklist', citizen, {
      expected_version: b.checklist.version,
      tasks: { essentials: 'done' },
    });
    assert.equal(stale.statusCode, 409);
    assert.equal(await readFile(join(dir, 'preparedness_checklists.json'), 'utf8'), diskBefore);
    assert.deepEqual(await store.repo(C.preparednessHistory).all({ entity: 'checklist', entity_id: b.checklist.id }), history);
    const reopened = await call('GET', '/citizen/preparedness', citizen);
    assert.deepEqual(reopened.json(), s);
    assert.deepEqual(await store.repo(C.families).all({}), familyBefore);
    assert.deepEqual(await store.repo(C.households).all({}), householdBefore);
    assert.deepEqual(await store.repo(C.individuals).all({}), individualBefore);
    assert.deepEqual(await store.repo(C.profileChanges).all({}), profileHistoryBefore);
    await app.close();
    await store.close();
    closed = true;
    const fresh = FileStore.open(dir, clock, randomIdGen);
    try {
      assert.deepEqual(await fresh.repo(C.preparednessChecklists).require(b.checklist.id), s.checklist);
      assert.deepEqual(await fresh.repo(C.preparednessHistory).all({ entity: 'checklist', entity_id: b.checklist.id }), history);
    } finally {
      await fresh.close();
    }
    process.stdout.write('Retained isolated preparedness FileStore:' + ' ' + dir + '\n');
  } finally {
    if (!closed) {
      await app.close();
      await store.close();
    }
  }
});
