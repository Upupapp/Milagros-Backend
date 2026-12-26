import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { buildDemoApp, buildTestApp } from '../helpers.ts';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { FirebaseAuthProvider, type FirebaseGateway, type FirebasePrincipal } from '../../src/adapters/auth/firebase/provider.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import { AuthError } from '../../src/ports/auth.ts';

it('normal Firebase-provider session envelope reaches assigned support reply and own citizen readback (synthetic gateway)', async () => {
  const clock = new ManualClock(),
    ids = new SequentialIdGen(),
    store = new MemoryEngine(clock, ids);
  const seeded = await buildDemoApp({}, { store, clock, ids });
  await seeded.close();
  const citizen = (await store.repo(C.users).findOne({ email: 'rosario.villanueva@example.com' }))!;
  const staff = (await store.repo(C.users).findOne({ person_id: 'mswdo2' }))!;
  const people = [citizen, staff];
  const mapped = new Map<string, FirebasePrincipal>();
  for (const u of people) {
    const uid = `synthetic-firebase-${u.id}`;
    await store.repo(C.users).update(u.id, { auth_uid: uid, demo: false });
    mapped.set(uid, { uid, email: u.email, phone: u.mobile, canonicalUserId: u.id, authTime: 100 });
  }
  const profile = (await store.repo(C.staffProfiles).findOne({ user_id: staff.id }))!;
  const grant = await store.repo(C.staffGrants).findOne({ staff_id: profile.id, tab: 'support' });
  const permissions = { subs: ['problem-reports'], items: { 'Problem reports': ['View', 'Reply'] } };
  if (grant) await store.repo(C.staffGrants).update(grant.id, permissions);
  else await store.repo(C.staffGrants).insert({ staff_id: profile.id, tab: 'support', ...permissions });
  const gateway: FirebaseGateway = {
    async signIn(email, password) {
      const p = [...mapped.values()].find((x) => x.email === email);
      if (!p || password !== 'synthetic-password') throw new AuthError('INVALID_CREDENTIALS', 'Invalid credentials');
      return p;
    },
    async current(uid) {
      const p = mapped.get(uid);
      if (!p) throw new AuthError('INVALID_TOKEN', 'Invalid identity');
      return p;
    },
  };
  const auth = new FirebaseAuthProvider(gateway, store, clock, ids, 60, 3600);
  const app = await buildTestApp(
    { AUTH_PROVIDER: 'firebase', FIREBASE_PROJECT_ID: 'demo-milagros-support', FIREBASE_WEB_API_KEY: 'local' },
    { store, clock, ids, auth },
  );
  const call = (method: 'GET' | 'POST', url: string, token?: string, payload?: object) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
      ...(payload ? { payload } : {}),
    });
  try {
    const methods = (await call('GET', '/auth/methods')).json();
    assert.deepEqual(methods, {
      provider: 'firebase',
      password: true,
      phone_otp: false,
      refresh: true,
      password_change: false,
      password_reset: false,
      staff_password_link: false,
      staff_accounts: false,
    });
    const login = async (email: string) => {
      const r = await call('POST', '/auth/sign-in', undefined, { method: 'password', identifier: email, password: 'synthetic-password' });
      assert.equal(r.statusCode, 200, r.body);
      return r.json();
    };
    const a = await login(citizen.email!),
      s = await login(staff.email!);
    assert.equal(a.token_type, 'Bearer');
    assert.ok(a.session_id && a.refresh_token);
    const created = await call('POST', '/citizen/problem-reports', a.token, {
      client_uuid: randomUUID(),
      category: 'App issue',
      text: 'Synthetic Firebase session support report.',
    });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().id;
    const reply = await call('POST', `/staff/problem-reports/${id}/reply`, s.token, { text: 'Synthetic assigned staff reply.' });
    assert.equal(reply.statusCode, 200, reply.body);
    const own = (await call('GET', '/citizen/problem-reports', a.token)).json().items.find((r: { id: string }) => r.id === id);
    assert.equal(own.status, 'Replied');
    assert.equal(own.replies.length, 1);
    assert.equal(own.replies[0].id, reply.json().replies[0].id);
    assert.equal((await call('POST', '/auth/sign-out', a.token, { refresh_token: a.refresh_token })).json().signed_out, 'session');
    assert.equal((await call('GET', '/auth/me', a.token)).statusCode, 401);
    assert.equal((await call('POST', '/auth/refresh', undefined, { refresh_token: a.refresh_token })).statusCode, 401);
    assert.equal((await call('GET', '/auth/me', s.token)).statusCode, 200);
    assert.equal((await call('GET', '/dev/users')).statusCode, 404);
    const noPhone = await call('POST', '/auth/otp/start', undefined, { phone: '09170000000' });
    assert.equal(noPhone.statusCode, 501);
    // An account that is turned off is told so (before: "wrong password"), but only its own person: after the right
    // password, or in a session that was still open.
    await store.repo(C.users).update(staff.id, { disabled_at: clock.now().toISOString() });
    const again = (password: string) => call('POST', '/auth/sign-in', undefined, { method: 'password', identifier: staff.email, password });
    const refused = [
      await again('synthetic-password'),
      await call('GET', '/auth/me', s.token),
      await call('POST', '/auth/refresh', undefined, { refresh_token: s.refresh_token }),
      await again('wrong-password'),
    ];
    assert.deepEqual(
      refused.map((r) => [r.statusCode, r.json().error.code]),
      [
        [401, 'ACCOUNT_DISABLED'],
        [401, 'ACCOUNT_DISABLED'],
        [401, 'ACCOUNT_DISABLED'],
        [401, 'INVALID_CREDENTIALS'],
      ],
    );
  } finally {
    await app.close();
    await store.close();
  }
});
