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

it('own unconfirmed pickup: first insert no checklist delta, partial save context/history, stale no-write and FileStore reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'milagros-pickup-')),
    clock = new ManualClock('2026-11-02T00:00:00Z');
  const store = FileStore.open(dir, clock, randomIdGen),
    app = await buildDemoApp({}, { store, clock });
  let closed = false;
  try {
    const call = caller(app),
      h = bearer(await signIn(app, NICANOR)),
      me = (await call('GET', '/auth/me', h)).json(),
      accountId = me.account.id;
    assert.ok(!['Approved', 'Verified'].includes(me.account.status));
    const hh = (await call('GET', '/citizen/household', h)).json();
    const initial = (await call('GET', '/citizen/preparedness', h)).json();
    assert.equal(
      (
        await call('PATCH', '/citizen/preparedness/checklist', h, {
          expected_version: initial.checklist.version,
          tasks: { essentials: 'todo' },
        })
      ).statusCode,
      200,
    );
    const checklist = await store.repo(C.preparednessChecklists).require(initial.checklist.id);
    const historyBefore = await store.repo(C.preparednessHistory).all({ entity: 'checklist', entity_id: checklist.id });
    const stable = await Promise.all([
      store.repo(C.families).all({}),
      store.repo(C.households).all({}),
      store.repo(C.individuals).all({}),
      store.repo(C.profileChanges).all({}),
      store.repo(C.emergencyContacts).all({}),
    ]);
    assert.equal(await store.repo(C.vulnerability).count({ family_id: hh.family.familyId }), 0);
    const first = await call('GET', '/citizen/household/vulnerability', h);
    assert.equal(first.statusCode, 200, first.body);
    const b = first.json();
    assert.equal(b.state.family_id, hh.family.familyId);
    assert.equal(b.state.household_id, hh.household.householdId);
    assert.equal(b.state.owner_account_id, accountId);
    assert.deepEqual(b.state.preferences, { pickup: '', transport: '', support: '', centre: '' });
    assert.deepEqual(b.state.plan, { pickup: '', transport: '', support: '', centre: '', team: '' });
    assert.equal(b.state.validation.state, 'needs_validation');
    assert.equal(b.state.dependency_revision, 1);
    assert.ok(Object.values(b.state.checks).every((v) => v === null));
    assert.equal(b.state.members.length, 1);
    for (const member of b.state.members) {
      for (const key of ['medical', 'mobility', 'assisted']) assert.deepEqual(member[key], { status: 'unknown', help: '' });
      for (const key of ['senior', 'pwd', 'infant']) assert.equal(member[key], 'unknown');
    }
    assert.deepEqual(await store.repo(C.preparednessChecklists).require(checklist.id), checklist);
    assert.deepEqual(await store.repo(C.preparednessHistory).all({ entity: 'checklist', entity_id: checklist.id }), historyBefore);
    assert.equal(await store.repo(C.vulnerabilityHistory).count({ family_id: hh.family.familyId }), 0);
    const preference = 'Synthetic staging pickup point only';
    const saved = await call('PATCH', '/citizen/household/vulnerability', h, {
      expected_version: b.state.version,
      preferences: { pickup: preference },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const s = saved.json();
    assert.deepEqual(s.state.preferences, { ...b.state.preferences, pickup: preference });
    assert.deepEqual(s.state.plan, b.state.plan);
    assert.deepEqual(s.state.members, b.state.members);
    assert.deepEqual(s.state.checks, b.state.checks);
    assert.deepEqual(s.state.validation, b.state.validation);
    assert.equal(s.state.dependency_revision, 2);
    assert.equal(s.state.version, b.state.version + 1);
    assert.equal(s.assisted, 'unknown');
    const domainHistory = await store.repo(C.vulnerabilityHistory).all({ family_id: hh.family.familyId });
    assert.equal(domainHistory.length, 1);
    assert.equal(domainHistory[0]!.actor_user_id, me.user.id);
    assert.deepEqual(domainHistory[0]!.before, b.state);
    assert.deepEqual(domainHistory[0]!.after, s.state);
    const updatedChecklist = await store.repo(C.preparednessChecklists).require(checklist.id);
    assert.deepEqual(updatedChecklist.tasks, checklist.tasks);
    assert.equal(updatedChecklist.version, checklist.version + 1);
    assert.equal(updatedChecklist.context_revision, checklist.context_revision + 1);
    const updatedHistory = await store.repo(C.preparednessHistory).all({ entity: 'checklist', entity_id: checklist.id });
    assert.equal(updatedHistory.length, historyBefore.length + 1);
    assert.equal(updatedHistory.filter((r) => r.reason.endsWith(':plan,centre')).length, 1);
    const bytes = await readFile(join(dir, 'family_vulnerability.json'), 'utf8');
    assert.equal(
      (
        await call('PATCH', '/citizen/household/vulnerability', h, {
          expected_version: b.state.version,
          preferences: { pickup: 'Stale must not write' },
        })
      ).statusCode,
      409,
    );
    assert.equal(await readFile(join(dir, 'family_vulnerability.json'), 'utf8'), bytes);
    assert.deepEqual(await store.repo(C.vulnerabilityHistory).all({ family_id: hh.family.familyId }), domainHistory);
    assert.deepEqual(await store.repo(C.preparednessChecklists).require(checklist.id), updatedChecklist);
    assert.deepEqual((await call('GET', '/citizen/household/vulnerability', h)).json(), s);
    assert.deepEqual(
      await Promise.all([
        store.repo(C.families).all({}),
        store.repo(C.households).all({}),
        store.repo(C.individuals).all({}),
        store.repo(C.profileChanges).all({}),
        store.repo(C.emergencyContacts).all({}),
      ]),
      stable,
    );
    await app.close();
    await store.close();
    closed = true;
    const fresh = FileStore.open(dir, clock, randomIdGen);
    try {
      assert.deepEqual(await fresh.repo(C.vulnerability).require(s.state.id), s.state);
      assert.deepEqual(await fresh.repo(C.preparednessChecklists).require(checklist.id), updatedChecklist);
      assert.deepEqual(await fresh.repo(C.vulnerabilityHistory).all({ family_id: hh.family.familyId }), domainHistory);
    } finally {
      await fresh.close();
    }
    process.stdout.write('Retained isolated pickup FileStore:' + ' ' + dir + '\n');
  } finally {
    if (!closed) {
      await app.close();
      await store.close();
    }
  }
});
