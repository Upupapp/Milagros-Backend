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

it('quiet hours own partial PUT: GET no insert, channels/inbox preserved, validation/isolation and FileStore reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'milagros-notification-prefs-')),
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
    assert.notEqual(me.user.id, otherMe.user.id);
    assert.ok(!['Approved', 'Verified'].includes(me.account.status));
    assert.equal(await store.repo(C.notificationPreferences).count({ user_id: me.user.id }), 0);
    const beforeRows = await store.repo(C.notificationPreferences).all({});
    const stable = await Promise.all([
      store.repo(C.notifications).all({}),
      store.repo(C.individuals).all({}),
      store.repo(C.profileChanges).all({}),
      store.repo(C.preparednessChecklists).all({}),
      store.repo(C.preparednessHistory).all({}),
      store.repo(C.vulnerability).all({}),
      store.repo(C.emergencyContacts).all({}),
    ]);
    const first = await call('GET', '/citizen/notification-preferences', h);
    assert.equal(first.statusCode, 200, first.body);
    const b = first.json();
    assert.deepEqual(b.channels, {
      requests: true,
      balita: false,
      events: false,
      general_advisories: true,
      emergency_advisories: true,
      account: true,
    });
    assert.deepEqual(b.quiet_hours, { enabled: false, start: '22:00', end: '06:00' });
    assert.deepEqual(b.locked, ['emergency_advisories']);
    assert.deepEqual(await store.repo(C.notificationPreferences).all({}), beforeRows);
    const otherBefore = (await call('GET', '/citizen/notification-preferences', other)).json();
    assert.deepEqual(await store.repo(C.notificationPreferences).all({}), beforeRows);
    const saved = await call('PUT', '/citizen/notification-preferences', h, {
      quiet_hours: { enabled: true, start: '22:00', end: '06:00' },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const s = saved.json();
    assert.deepEqual(s, { ...b, quiet_hours: { enabled: true, start: '22:00', end: '06:00' } });
    const row = await store.repo(C.notificationPreferences).findOne({ user_id: me.user.id });
    assert.ok(row);
    assert.equal((await store.repo(C.notificationPreferences).all({})).length, beforeRows.length + 1);
    assert.deepEqual(row.channels, b.channels);
    assert.deepEqual(row.quiet_hours, s.quiet_hours);
    assert.deepEqual((await call('GET', '/citizen/notification-preferences', h)).json(), s);
    assert.deepEqual((await call('GET', '/citizen/notification-preferences', other)).json(), otherBefore);
    assert.equal(
      await store.repo(C.notificationPreferences).count({ user_id: otherMe.user.id }),
      beforeRows.filter((r) => r.user_id === otherMe.user.id).length,
    );
    const disk = await readFile(join(dir, 'notification_preferences.json'), 'utf8');
    for (const body of [
      { channels: { emergency_advisories: false } },
      { quiet_hours: { enabled: true, start: '22:00', end: '22:00' } },
      { quiet_hours: { enabled: true, start: '25:00', end: '06:00' } },
    ]) {
      assert.equal((await call('PUT', '/citizen/notification-preferences', h, body)).statusCode, 400);
      assert.equal(await readFile(join(dir, 'notification_preferences.json'), 'utf8'), disk);
    }
    assert.equal((await call('GET', '/citizen/notification-preferences')).statusCode, 401);
    assert.equal(
      (await call('PUT', '/citizen/notification-preferences', {}, { quiet_hours: { enabled: true, start: '22:00', end: '06:00' } }))
        .statusCode,
      401,
    );
    assert.deepEqual((await call('GET', '/citizen/notification-preferences', h)).json(), s);
    assert.deepEqual(
      await Promise.all([
        store.repo(C.notifications).all({}),
        store.repo(C.individuals).all({}),
        store.repo(C.profileChanges).all({}),
        store.repo(C.preparednessChecklists).all({}),
        store.repo(C.preparednessHistory).all({}),
        store.repo(C.vulnerability).all({}),
        store.repo(C.emergencyContacts).all({}),
      ]),
      stable,
    );
    await app.close();
    await store.close();
    closed = true;
    const fresh = FileStore.open(dir, clock, randomIdGen);
    try {
      assert.deepEqual(await fresh.repo(C.notificationPreferences).require(row.id), row);
      assert.deepEqual(await fresh.repo(C.notifications).all({}), stable[0]);
    } finally {
      await fresh.close();
    }
    process.stdout.write('Retained isolated notification preference FileStore:' + ' ' + dir + '\n');
  } finally {
    if (!closed) {
      await app.close();
      await store.close();
    }
  }
});
