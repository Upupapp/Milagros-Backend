import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FirebaseAuthProvider, type FirebaseGateway, type FirebasePrincipal } from '../../src/adapters/auth/firebase/provider.ts';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import { AuthError } from '../../src/ports/auth.ts';
import { parseConfig } from '../../src/config/env.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStore } from '../../src/adapters/data/file/file-store.ts';
import { currentPrincipal, firebaseGateway, rethrowFirebaseIdentityError } from '../../src/adapters/auth/firebase/gateway.ts';

async function fixture(directory?: string) {
  const clock = new ManualClock(),
    ids = new SequentialIdGen();
  const store = directory ? await FileStore.open(directory, clock, ids) : new MemoryEngine(clock, ids);
  const user = await store.repo(C.users).insert({
    auth_uid: 'firebase-a',
    kind: 'citizen',
    email: 'a@example.test',
    mobile: null,
    display_name: 'Synthetic A',
    person_id: null,
    disabled_at: null,
    token_version: 0,
    demo: false,
  });
  let denied = false,
    mappedId = user.id;
  const principal = (): FirebasePrincipal => ({
    uid: user.auth_uid,
    email: user.email,
    phone: null,
    canonicalUserId: mappedId,
    authTime: 100,
  });
  const gateway: FirebaseGateway = {
    async signIn(email, password) {
      if (email !== user.email || password !== 'synthetic-password') throw new AuthError('INVALID_CREDENTIALS', 'Invalid credentials');
      return principal();
    },
    async current() {
      if (denied) throw new AuthError('INVALID_TOKEN', 'Revoked');
      return principal();
    },
  };
  const provider = new FirebaseAuthProvider(gateway, store, clock, ids, 60, 3600);
  const version = async () => (await store.repo(C.users).get(user.id))!.token_version;
  const login = () => provider.signIn(user.email!, 'synthetic-password', version);
  return {
    provider,
    store,
    clock,
    ids,
    gateway,
    user,
    version,
    login,
    revokeIdentity: () => {
      denied = true;
    },
    remap: () => {
      mappedId = 'foreign-user';
    },
  };
}

describe('Firebase backend session boundary (injected gateway; no cloud)', () => {
  it('maps known Admin identity rejects without hiding infrastructure failures', () => {
    for (const code of [
      'auth/user-not-found',
      'auth/user-disabled',
      'auth/id-token-revoked',
      'auth/invalid-id-token',
      'auth/argument-error',
    ]) {
      assert.throws(() => rethrowFirebaseIdentityError({ code }), { code: 'INVALID_TOKEN' });
    }
    assert.throws(() => rethrowFirebaseIdentityError({ code: 'auth/id-token-expired' }), { code: 'TOKEN_EXPIRED' });
    const offline = new Error('synthetic offline');
    assert.throws(
      () => rethrowFirebaseIdentityError(offline),
      (error) => error === offline,
    );
  });
  it('issues the current session envelope with hashes only and no automatic role grants', async () => {
    const f = await fixture(),
      session = await f.login();
    assert.equal((await f.provider.verifyToken(session.token)).identity.uid, f.user.auth_uid);
    assert.ok(session.refreshToken && session.sessionId);
    const raw = JSON.stringify(await f.store.repo(C.firebaseSessions).all());
    assert.equal(raw.includes(session.token), false);
    assert.equal(raw.includes(session.refreshToken), false);
    assert.equal(await f.store.repo(C.staffGrants).count(), 0);
    assert.equal(await f.store.repo(C.mockIdentities).count(), 0);
  });
  it('rotates once; reuse closes only that session, including its access tokens', async () => {
    const f = await fixture(),
      a = await f.login(),
      b = await f.login();
    const rotated = await f.provider.refresh(a.refreshToken!, f.version);
    assert.equal(rotated.sessionId, a.sessionId);
    assert.notEqual(rotated.refreshToken, a.refreshToken);
    await assert.rejects(f.provider.refresh(a.refreshToken!, f.version), { code: 'REFRESH_REUSED' });
    await assert.rejects(f.provider.verifyToken(rotated.token), { code: 'INVALID_TOKEN' });
    await assert.rejects(f.provider.refresh(rotated.refreshToken!, f.version), { code: 'REFRESH_REVOKED' });
    assert.equal((await f.provider.verifyToken(b.token)).sessionId, b.sessionId);
  });
  it('serializes concurrent refreshes and revokes the winning replacement on reuse', async () => {
    const f = await fixture(),
      session = await f.login();
    const results = await Promise.allSettled([
      f.provider.refresh(session.refreshToken!, f.version),
      f.provider.refresh(session.refreshToken!, f.version),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const winner = results.find((r) => r.status === 'fulfilled');
    if (winner?.status === 'fulfilled') await assert.rejects(f.provider.verifyToken(winner.value.token));
  });
  it('preserves per-session revocation and account token-version refresh denial', async () => {
    const f = await fixture(),
      a = await f.login(),
      b = await f.login();
    await f.provider.revokeSession(a.sessionId!);
    await assert.rejects(f.provider.verifyToken(a.token));
    assert.equal(await f.provider.sessionOfRefreshToken(a.refreshToken!), null);
    assert.ok(await f.provider.verifyToken(b.token));
    await f.store.repo(C.users).update(f.user.id, { token_version: 1 });
    await assert.rejects(f.provider.refresh(b.refreshToken!, f.version), { code: 'REFRESH_REVOKED' });
  });
  it('fails closed on Firebase revocation, foreign mapping, disabled canonical user and demo identity', async () => {
    for (const change of ['remote', 'mapping', 'disabled', 'demo']) {
      const f = await fixture(),
        session = await f.login();
      if (change === 'remote') f.revokeIdentity();
      if (change === 'mapping') f.remap();
      if (change === 'disabled') await f.store.repo(C.users).update(f.user.id, { disabled_at: f.clock.now().toISOString() });
      if (change === 'demo') await f.store.repo(C.users).update(f.user.id, { demo: true });
      await assert.rejects(f.provider.verifyToken(session.token));
      await assert.rejects(f.provider.refresh(session.refreshToken!, f.version));
    }
  });
  it('tells only the person of an account that it is turned off: after the right password and in their own session', async () => {
    const f = await fixture(),
      session = await f.login();
    await f.store.repo(C.users).update(f.user.id, { disabled_at: f.clock.now().toISOString() });
    const off = { code: 'ACCOUNT_DISABLED' },
      unknown = { code: 'INVALID_CREDENTIALS' };
    await assert.rejects(f.login(), off);
    await assert.rejects(f.provider.verifyToken(session.token), off);
    await assert.rejects(f.provider.refresh(session.refreshToken!, f.version), off);
    await assert.rejects(f.provider.signIn(f.user.email!, 'wrong', f.version), unknown);
    // A sign-in that isn't linked to an account here hears nothing about one.
    f.remap();
    await assert.rejects(f.login(), unknown);
  });
  it('enforces expiry and does not enable OTP or identity creation', async () => {
    const f = await fixture(),
      session = await f.login();
    assert.equal(f.provider.methods.staffAccounts, false);
    f.clock.advance(61000);
    await assert.rejects(f.provider.verifyToken(session.token), { code: 'TOKEN_EXPIRED' });
    const refreshed = await f.provider.refresh(session.refreshToken!, f.version);
    assert.ok(refreshed.token);
    f.clock.advance(3601000);
    await assert.rejects(f.provider.refresh(refreshed.refreshToken!, f.version), { code: 'REFRESH_EXPIRED' });
    await assert.rejects(f.provider.startPhoneOtp(), { code: 'NOT_SUPPORTED' });
    await assert.rejects(f.provider.createIdentity(), { code: 'NOT_SUPPORTED' });
  });
  it('requires explicit Firebase config and keeps both mock and candidate production guards', () => {
    assert.throws(() => parseConfig({ AUTH_PROVIDER: 'firebase' }));
    assert.throws(() => parseConfig({ NODE_ENV: 'production', AUTH_PROVIDER: 'mock' }));
    assert.throws(() =>
      parseConfig({
        NODE_ENV: 'production',
        AUTH_PROVIDER: 'firebase',
        FIREBASE_PROJECT_ID: 'milagros-mdrrmo',
        FIREBASE_WEB_API_KEY: 'public-config',
      }),
    );
    assert.equal(
      parseConfig({ AUTH_PROVIDER: 'firebase', FIREBASE_PROJECT_ID: 'demo-milagros', FIREBASE_WEB_API_KEY: 'local' }).AUTH_PROVIDER,
      'firebase',
    );
  });
  it('session sweeping never deletes an unexpired access token when refresh lifetime is shorter', async () => {
    const f = await fixture();
    const provider = new FirebaseAuthProvider(f.gateway, f.store, f.clock, f.ids, 3600, 60);
    const session = await provider.signIn(f.user.email!, 'synthetic-password', f.version);
    f.clock.advance(61000);
    assert.equal(await provider.pruneRefreshTokens(f.clock.now(), f.clock.now()), 0);
    assert.ok(await provider.verifyToken(session.token));
    f.clock.advance(3600000);
    assert.equal(await provider.pruneRefreshTokens(f.clock.now(), f.clock.now()), 1);
    await assert.rejects(provider.verifyToken(session.token));
  });
  it('retains current sessions and revoked state across separate file-store lifetimes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'milagros-firebase-synthetic-'));
    const f = await fixture(dir);
    let reopened: FileStore | undefined;
    try {
      const a = await f.login();
      await f.store.close();
      reopened = await FileStore.open(dir, f.clock, f.ids);
      let provider = new FirebaseAuthProvider(f.gateway, reopened, f.clock, f.ids, 60, 3600);
      assert.equal((await provider.verifyToken(a.token)).identity.uid, f.user.auth_uid);
      const rotated = await provider.refresh(a.refreshToken!, async () => 0);
      await provider.revokeSession(a.sessionId!);
      await reopened.close();
      reopened = await FileStore.open(dir, f.clock, f.ids);
      provider = new FirebaseAuthProvider(f.gateway, reopened, f.clock, f.ids, 60, 3600);
      await assert.rejects(provider.verifyToken(rotated.token));
      await assert.rejects(
        provider.refresh(rotated.refreshToken!, async () => 0),
        { code: 'REFRESH_REVOKED' },
      );
    } finally {
      await reopened?.close();
      // This test created and owns the exact temporary directory; never a real/accepted cohort.
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('W11 a staff member changes their own password through Firebase (fake gateway; no cloud)', () => {
  /** Firebase as the provider sees it: changing the password refuses every sign-in time before it. */
  async function changing() {
    const f = await fixture();
    let password = 'synthetic-password';
    let now = 100;
    let validAfter = 0;
    let offline = false;
    const principal = (authTime: number): FirebasePrincipal => ({
      uid: f.user.auth_uid,
      email: f.user.email,
      phone: null,
      canonicalUserId: f.user.id,
      authTime,
    });
    f.gateway.signIn = async (_email, given) => {
      if (offline) throw new Error('synthetic offline');
      if (given !== password) throw new AuthError('INVALID_CREDENTIALS', 'Wrong');
      return principal(now);
    };
    f.gateway.current = async (_uid, authTime) => {
      if (validAfter > authTime) throw new AuthError('INVALID_TOKEN', 'Revoked');
      return principal(authTime);
    };
    f.gateway.changePassword = async (uid, _email, current, next) => {
      if (uid !== f.user.auth_uid || current !== password) throw new AuthError('INVALID_CREDENTIALS', 'Wrong');
      password = next;
      now += 50;
      validAfter = now;
    };
    const login = () => f.provider.signIn(f.user.email!, password, f.version);
    const change = (sessionId: string | null, currentPassword = 'synthetic-password') =>
      f.provider.changePassword({ uid: f.user.auth_uid, email: f.user.email, currentPassword, newPassword: 'Synthetic-Pass2', sessionId });
    const goOffline = () => {
      offline = true;
    };
    return { ...f, login, change, goOffline };
  }

  it('keeps this session, its refresh token included, and names the other ones that are still open', async () => {
    const f = await changing();
    const first = await f.login();
    const here = await f.provider.refresh(first.refreshToken!, f.version);
    const other = await f.login();
    const ended = await f.login();
    await f.provider.revokeSession(ended.sessionId!);
    const r = await f.change(here.sessionId!);
    assert.deepEqual([r.otherSessionIds, r.sessionKept], [[other.sessionId], true]);
    assert.equal((await f.provider.verifyToken(here.token)).sessionId, here.sessionId);
    assert.ok(await f.provider.refresh(here.refreshToken!, f.version));
    await assert.rejects(f.provider.verifyToken(other.token), { code: 'INVALID_TOKEN' });
  });
  it('changes nothing when the current password is wrong', async () => {
    const f = await changing();
    const here = await f.login();
    await assert.rejects(f.change(here.sessionId!, 'wrong'), { code: 'INVALID_CREDENTIALS' });
    assert.ok(await f.provider.verifyToken(here.token));
  });
  it('says the session is lost, with the reason, when the new sign-in fails after the change', async () => {
    const f = await changing();
    const here = await f.login();
    f.goOffline();
    const r = await f.change(here.sessionId!);
    assert.deepEqual([r.sessionKept, r.otherSessionIds], [false, []]);
    assert.match(String(r.sessionError), /synthetic offline/);
    await assert.rejects(f.provider.verifyToken(here.token), { code: 'INVALID_TOKEN' });
  });
  it('is offered only when the gateway can do it', async () => {
    assert.equal((await fixture()).provider.methods.passwordChange, false);
    assert.equal((await changing()).provider.methods.passwordChange, true);
  });
  it('the real gateway signs in as the person, then sets the new password with that sign-in (requests faked)', async (t) => {
    const asked: Array<{ path: string; body: Record<string, unknown> }> = [];
    let answers: Array<[number, unknown]> = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: { body: string }) => {
      asked.push({ path: new URL(url).pathname, body: JSON.parse(init.body) as Record<string, unknown> });
      const [status, json] = answers.shift()!;
      return new Response(JSON.stringify(json), { status });
    });
    const gateway = firebaseGateway('demo-synthetic-password', 'synthetic-key', 'map');
    const change = (...next: Array<[number, unknown]>) => {
      answers = next;
      return gateway.changePassword!('uid-1', 'staff@example.test', 'Synthetic-Old1', 'Synthetic-New1');
    };
    const signedIn: [number, unknown] = [200, { idToken: 'synthetic-id-token', localId: 'uid-1' }];
    await change(signedIn, [200, {}]);
    assert.deepEqual(
      asked.map((a) => a.path),
      ['/v1/accounts:signInWithPassword', '/v1/accounts:update'],
    );
    assert.deepEqual(asked[1]!.body, { idToken: 'synthetic-id-token', password: 'Synthetic-New1', returnSecureToken: true });
    const wrong = { code: 'INVALID_CREDENTIALS' };
    await assert.rejects(change([400, { error: { message: 'INVALID_LOGIN_CREDENTIALS' } }]), wrong);
    await assert.rejects(change([200, { idToken: 'synthetic-id-token', localId: 'someone-else' }]), wrong);
    await assert.rejects(change(signedIn, [400, { error: { message: 'WEAK_PASSWORD : synthetic' } }]), { code: 'WEAK_PASSWORD' });
    await assert.rejects(change([503, {}]), /unavailable/);
    await assert.rejects(change(signedIn, [500, {}]), /failed/);
  });
});

describe('Firebase principal check on every request (E2E 11 Dec 2026: the two reads at once, the checks in order)', () => {
  const AUTH_TIME = 1_765_000_000;
  const okUser = { disabled: false, tokensValidAfterTime: new Date((AUTH_TIME - 60) * 1000).toUTCString(), email: 'staff@example.test' };
  const okMapping = { enabled: true, firebase_uid: 'fb-1', canonical_user_id: 'user-1' };
  /** A read that settles only when released, recording when it started. */
  const deferred = <T>(log: string[], name: string, value: () => T) => {
    let release!: () => void;
    const settled = new Promise<void>((r) => (release = r));
    return {
      read: async () => {
        log.push(`${name}:start`);
        await settled;
        log.push(`${name}:end`);
        return value();
      },
      release: () => release(),
    };
  };
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'ok';
    } catch (e) {
      return e instanceof AuthError ? e.code : (e as Error).message;
    }
  };

  it('starts the mapping read without waiting for the user read, and still checks every time', async () => {
    const log: string[] = [];
    const user = deferred(log, 'user', () => okUser);
    const mapping = deferred(log, 'mapping', () => okMapping);
    const hydrated: string[] = [];
    const principal = currentPrincipal('fb-1', AUTH_TIME, { user: user.read, mapping: mapping.read }, async (uid) => {
      hydrated.push(uid);
    });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(log, ['user:start', 'mapping:start'], 'both reads are in flight before either answers');
    assert.deepEqual(hydrated, []);
    mapping.release();
    user.release();
    assert.deepEqual(await principal, {
      uid: 'fb-1',
      email: 'staff@example.test',
      phone: null,
      authTime: AUTH_TIME,
      canonicalUserId: 'user-1',
    });
    assert.deepEqual(hydrated, ['fb-1'], 'hydrated only after both checks passed');
  });

  it('keeps the order of the checks and their errors', async () => {
    const run = (user: () => Promise<typeof okUser>, mapping: () => Promise<Record<string, unknown> | undefined>) => {
      const hydrated: string[] = [];
      return {
        hydrated,
        result: code(currentPrincipal('fb-1', AUTH_TIME, { user, mapping }, async (uid) => void hydrated.push(uid))),
      };
    };
    const fail = (message: string) => () => Promise.reject(new Error(message));
    const revokedNow = { ...okUser, tokensValidAfterTime: new Date((AUTH_TIME + 60) * 1000).toUTCString() };
    const cases: Array<[string, ReturnType<typeof run>, string]> = [
      [
        'a refused user read wins over a failed mapping read',
        run(() => Promise.reject(new AuthError('INVALID_TOKEN', 'x')), fail('firestore down')),
        'INVALID_TOKEN',
      ],
      [
        'a failed user read wins over a missing mapping',
        run(fail('identity toolkit down'), async () => undefined),
        'identity toolkit down',
      ],
      [
        'a disabled user wins over a failed mapping read',
        run(async () => ({ ...okUser, disabled: true }), fail('firestore down')),
        'INVALID_TOKEN',
      ],
      [
        'tokens revoked after sign-in',
        run(
          async () => revokedNow,
          async () => okMapping,
        ),
        'INVALID_TOKEN',
      ],
      ['then a failed mapping read', run(async () => okUser, fail('firestore down')), 'firestore down'],
      [
        'then a missing mapping',
        run(
          async () => okUser,
          async () => undefined,
        ),
        'INVALID_CREDENTIALS',
      ],
      [
        'a mapping for another uid',
        run(
          async () => okUser,
          async () => ({ ...okMapping, firebase_uid: 'fb-2' }),
        ),
        'INVALID_CREDENTIALS',
      ],
      [
        'a turned-off mapping',
        run(
          async () => okUser,
          async () => ({ ...okMapping, enabled: false }),
        ),
        'INVALID_CREDENTIALS',
      ],
    ];
    for (const [what, c, expected] of cases) {
      assert.equal(await c.result, expected, what);
      assert.deepEqual(c.hydrated, [], `${what}: not hydrated`);
    }
  });
});
