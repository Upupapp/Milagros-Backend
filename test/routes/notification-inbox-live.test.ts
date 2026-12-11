import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStore } from '../../src/adapters/data/file/file-store.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { randomIdGen } from '../../src/ports/idgen.ts';
import { C } from '../../src/data/collections.ts';
import { bearer, buildDemoApp, NICANOR, PERLITA, signIn } from '../helpers.ts';
import { caller } from '../request-helpers.ts';

it('owned unread inbox: GET side-effect free, one read/count, foreign404/anonymous401, sequential timestamp and FileStore reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'milagros-inbox-')),
    clock = new ManualClock('2026-11-02T00:00:00Z');
  const store = FileStore.open(dir, clock, randomIdGen),
    app = await buildDemoApp({}, { store, clock });
  let closed = false;
  try {
    const call = caller(app),
      h = bearer(await signIn(app, NICANOR)),
      other = bearer(await signIn(app, PERLITA));
    const me = (await call('GET', '/auth/me', h)).json(),
      otherMe = (await call('GET', '/auth/me', other)).json();
    // Local owned synthetic notification fixture only, no notifier/provider/broadcast.
    const note = await store.repo(C.notifications).insert({
      user_id: me.user.id,
      category: 'account',
      kind: 'account.welcome',
      level: 'info',
      title: 'Synthetic welcome',
      body: 'Synthetic existing account information only.',
      deep_link: 'milagros://verification',
      data: { resident_no: me.account.resident_no },
      event_id: null,
      read_at: null,
      dedupe_key: 'local-inbox-target',
    });
    const foreign = await store.repo(C.notifications).insert({
      user_id: otherMe.user.id,
      category: 'account',
      kind: 'account.welcome',
      level: 'info',
      title: 'Other synthetic welcome',
      body: 'Other own private notification.',
      deep_link: null,
      data: {},
      event_id: null,
      read_at: null,
      dedupe_key: 'local-inbox-other',
    });
    const notesBefore = await store.repo(C.notifications).all({}),
      prefsBefore = await store.repo(C.notificationPreferences).all({});
    const stable = await Promise.all([
      store.repo(C.individuals).all({}),
      store.repo(C.profileChanges).all({}),
      store.repo(C.preparednessChecklists).all({}),
      store.repo(C.preparednessHistory).all({}),
      store.repo(C.vulnerability).all({}),
      store.repo(C.emergencyContacts).all({}),
      store.repo(C.families).all({}),
      store.repo(C.households).all({}),
    ]);
    const first = await call('GET', '/citizen/notifications', h);
    assert.equal(first.statusCode, 200, first.body);
    const b = first.json(),
      item = b.items.find((i: { id: string }) => i.id === note.id);
    assert.ok(item);
    assert.equal(item.read, false);
    assert.equal(item.read_at, null);
    assert.ok(b.unread.all >= 1);
    assert.ok(b.unread.account >= 1);
    assert.ok(!b.items.some((i: { id: string }) => i.id === foreign.id));
    assert.deepEqual(await store.repo(C.notifications).all({}), notesBefore);
    assert.deepEqual(await store.repo(C.notificationPreferences).all({}), prefsBefore);
    const diskBefore = await readFile(join(dir, 'notifications.json'), 'utf8');
    assert.equal((await call('POST', `/citizen/notifications/${foreign.id}/read`, h)).statusCode, 404);
    assert.equal((await call('POST', `/citizen/notifications/${note.id}/read`, other)).statusCode, 404);
    assert.equal((await call('GET', '/citizen/notifications')).statusCode, 401);
    assert.equal((await call('POST', `/citizen/notifications/${note.id}/read`)).statusCode, 401);
    assert.equal(await readFile(join(dir, 'notifications.json'), 'utf8'), diskBefore);
    const marked = await call('POST', `/citizen/notifications/${note.id}/read`, h);
    assert.equal(marked.statusCode, 200, marked.body);
    const m = marked.json();
    assert.deepEqual(m, { ...item, read: true, read_at: clock.now().toISOString() });
    const current = (await call('GET', '/citizen/notifications', h)).json();
    assert.equal(current.unread.all, b.unread.all - 1);
    assert.equal(current.unread.account, b.unread.account - 1);
    for (const key of ['requests', 'balita', 'events', 'advisories']) assert.equal(current.unread[key], b.unread[key]);
    assert.deepEqual(
      current.items.find((i: { id: string }) => i.id === note.id),
      m,
    );
    assert.ok(!(await call('GET', '/citizen/notifications?unread=true', h)).json().items.some((i: { id: string }) => i.id === note.id));
    const row = await store.repo(C.notifications).require(note.id),
      disk = await readFile(join(dir, 'notifications.json'), 'utf8');
    clock.advance(60000);
    const repeated = await call('POST', `/citizen/notifications/${note.id}/read`, h);
    assert.equal(repeated.statusCode, 200);
    assert.deepEqual(repeated.json(), m);
    assert.deepEqual(await store.repo(C.notifications).require(note.id), row);
    assert.equal(await readFile(join(dir, 'notifications.json'), 'utf8'), disk);
    for (const old of notesBefore) if (old.id !== note.id) assert.deepEqual(await store.repo(C.notifications).require(old.id), old);
    assert.deepEqual(await store.repo(C.notificationPreferences).all({}), prefsBefore);
    assert.deepEqual(
      await Promise.all([
        store.repo(C.individuals).all({}),
        store.repo(C.profileChanges).all({}),
        store.repo(C.preparednessChecklists).all({}),
        store.repo(C.preparednessHistory).all({}),
        store.repo(C.vulnerability).all({}),
        store.repo(C.emergencyContacts).all({}),
        store.repo(C.families).all({}),
        store.repo(C.households).all({}),
      ]),
      stable,
    );
    await app.close();
    await store.close();
    closed = true;
    const fresh = FileStore.open(dir, clock, randomIdGen);
    try {
      assert.deepEqual(await fresh.repo(C.notifications).require(note.id), row);
      assert.deepEqual(await fresh.repo(C.notifications).require(foreign.id), foreign);
      assert.deepEqual(await fresh.repo(C.notificationPreferences).all({}), prefsBefore);
    } finally {
      await fresh.close();
    }
    process.stdout.write('Retained isolated inbox FileStore:' + ' ' + dir + '\n');
  } finally {
    if (!closed) {
      await app.close();
      await store.close();
    }
  }
});
