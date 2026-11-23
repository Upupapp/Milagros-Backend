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
import { rethrowFirebaseIdentityError } from '../../src/adapters/auth/firebase/gateway.ts';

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
  it('enforces expiry and does not enable OTP or identity creation', async () => {
    const f = await fixture(),
      session = await f.login();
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
