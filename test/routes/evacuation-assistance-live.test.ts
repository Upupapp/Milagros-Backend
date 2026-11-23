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

it('canonical head assistance-only full clone preserves unknown facts/pickup; context/history/stale disk and FileStore reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'milagros-assistance-')),
    clock = new ManualClock('2026-11-02T00:00:00Z');
  const store = FileStore.open(dir, clock, randomIdGen),
    app = await buildDemoApp({}, { store, clock });
  let closed = false;
  try {
    const call = caller(app),
      h = bearer(await signIn(app, NICANOR)),
      me = (await call('GET', '/auth/me', h)).json();
    assert.ok(!['Approved', 'Verified'].includes(me.account.status));
    await call('GET', '/citizen/household', h);
    const p = (await call('GET', '/citizen/preparedness', h)).json();
    assert.equal(
      (await call('PATCH', '/citizen/preparedness/checklist', h, { expected_version: p.checklist.version, tasks: { essentials: 'todo' } }))
        .statusCode,
      200,
    );
    const initial = (await call('GET', '/citizen/household/vulnerability', h)).json();
    const prior = await call('PATCH', '/citizen/household/vulnerability', h, {
      expected_version: initial.state.version,
      preferences: { pickup: 'Synthetic staging pickup point only' },
    });
    assert.equal(prior.statusCode, 200, prior.body);
    const b = prior.json(),
      headId = b.identity.head_individual_id;
    const head = b.state.members.find((m: { individual_id: string }) => m.individual_id === headId);
    assert.ok(head);
    assert.equal(b.state.members.length, 1);
    assert.equal(b.assisted, 'unknown');
    for (const key of ['medical', 'mobility', 'assisted']) assert.deepEqual(head[key], { status: 'unknown', help: '' });
    for (const key of ['senior', 'pwd', 'infant']) assert.equal(head[key], 'unknown');
    const stable = await Promise.all([
      store.repo(C.families).all({}),
      store.repo(C.households).all({}),
      store.repo(C.familyMembers).all({}),
      store.repo(C.individuals).all({}),
      store.repo(C.profileChanges).all({}),
      store.repo(C.emergencyContacts).all({}),
    ]);
    const beforeChecklist = await store.repo(C.preparednessChecklists).require(p.checklist.id);
    const beforeContextHistory = await store.repo(C.preparednessHistory).all({ entity: 'checklist', entity_id: p.checklist.id });
    const beforeDomainHistory = await store.repo(C.vulnerabilityHistory).all({ family_id: b.state.family_id });
    const help = 'Synthetic staging assistance: accompany me to the pickup point.';
    const selected = { ...structuredClone(head), assisted: { status: 'required', help } };
    const result = await call('PATCH', '/citizen/household/vulnerability', h, { expected_version: b.state.version, members: [selected] });
    assert.equal(result.statusCode, 200, result.body);
    const s = result.json();
    assert.equal(s.state.id, b.state.id);
    assert.equal(s.state.version, b.state.version + 1);
    assert.equal(s.state.dependency_revision, b.state.dependency_revision + 1);
    assert.equal(s.assisted, 'required');
    assert.deepEqual(
      s.state.members,
      b.state.members.map((m: { individual_id: string }) => (m.individual_id === headId ? selected : m)),
    );
    assert.deepEqual(s.state.preferences, b.state.preferences);
    assert.deepEqual(s.state.plan, b.state.plan);
    assert.deepEqual(s.state.checks, b.state.checks);
    assert.deepEqual(s.state.validation, b.state.validation);
    assert.equal(s.state.validation.state, 'needs_validation');
    assert.deepEqual(s.identity, b.identity);
    assert.deepEqual(s.member_ids, b.member_ids);
    assert.deepEqual(s.contact, b.contact);
    assert.deepEqual(s.location, b.location);
    const domain = await store.repo(C.vulnerabilityHistory).all({ family_id: b.state.family_id });
    assert.equal(domain.length, beforeDomainHistory.length + 1);
    const addition = domain.find((row) => !beforeDomainHistory.some((old) => old.id === row.id))!;
    assert.equal(addition.actor_user_id, me.user.id);
    assert.deepEqual(addition.before, b.state);
    assert.deepEqual(addition.after, s.state);
    const checklist = await store.repo(C.preparednessChecklists).require(p.checklist.id);
    assert.deepEqual(checklist.tasks, beforeChecklist.tasks);
    assert.equal(checklist.version, beforeChecklist.version + 1);
    assert.equal(checklist.context_revision, beforeChecklist.context_revision + 1);
    const context = await store.repo(C.preparednessHistory).all({ entity: 'checklist', entity_id: p.checklist.id });
    assert.equal(context.length, beforeContextHistory.length + 1);
    const contextAddition = context.find((row) => !beforeContextHistory.some((old) => old.id === row.id))!;
    assert.ok(contextAddition.reason.endsWith(':support,plan'));
    const disk = await readFile(join(dir, 'family_vulnerability.json'), 'utf8');
    const stale = await call('PATCH', '/citizen/household/vulnerability', h, {
      expected_version: b.state.version,
      members: [{ ...selected, assisted: { status: 'none', help: '' } }],
    });
    assert.equal(stale.statusCode, 409);
    assert.equal(await readFile(join(dir, 'family_vulnerability.json'), 'utf8'), disk);
    assert.deepEqual(await store.repo(C.vulnerabilityHistory).all({ family_id: b.state.family_id }), domain);
    assert.deepEqual(await store.repo(C.preparednessChecklists).require(p.checklist.id), checklist);
    assert.deepEqual((await call('GET', '/citizen/household/vulnerability', h)).json(), s);
    assert.deepEqual(
      await Promise.all([
        store.repo(C.families).all({}),
        store.repo(C.households).all({}),
        store.repo(C.familyMembers).all({}),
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
      assert.deepEqual(await fresh.repo(C.vulnerabilityHistory).all({ family_id: b.state.family_id }), domain);
      assert.deepEqual(await fresh.repo(C.preparednessChecklists).require(p.checklist.id), checklist);
    } finally {
      await fresh.close();
    }
    process.stdout.write('Retained isolated assistance FileStore:' + ' ' + dir + '\n');
  } finally {
    if (!closed) {
      await app.close();
      await store.close();
    }
  }
});
