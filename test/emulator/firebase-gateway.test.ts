import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { mock } from 'node:test';
import { getApps, deleteApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { firebaseGateway } from '../../src/adapters/auth/firebase/gateway.ts';

const enabled = process.env['MILAGROS_FIREBASE_EMULATOR_TEST'] === 'true';
it(
  'real Firebase gateway: local Auth password + ID verification + Firestore explicit mapping and disabled identity',
  { skip: !enabled, timeout: 45000 },
  async () => {
    // Before any SDK/database call: refuse a real project or a missing/nonlocal emulator.
    for (const key of ['FIREBASE_AUTH_EMULATOR_HOST', 'FIRESTORE_EMULATOR_HOST']) {
      assert.match(process.env[key] ?? '', /^127\.0\.0\.1:\d+$/);
    }
    const project = 'demo-milagros-support',
      collection = `synthetic_mapping_${randomUUID().replaceAll('-', '')}`;
    const gateway = firebaseGateway(project, 'local-emulator-only', collection);
    const app = getApps().find((a) => a.name === `milagros-${project}`)!;
    const auth = getAuth(app),
      db = getFirestore(app),
      email = `synthetic-${randomUUID()}@example.test`;
    const user = await auth.createUser({ email, password: 'synthetic-only-password' });
    const cleanupUser = async () => {
      try {
        await auth.deleteUser(user.uid);
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'auth/user-not-found')) throw error;
      }
    };
    try {
      await assert.rejects(gateway.signIn(email, 'wrong-password'), { code: 'INVALID_CREDENTIALS' });
      await assert.rejects(gateway.signIn(email, 'synthetic-only-password'), { code: 'INVALID_CREDENTIALS' });
      await db
        .collection(collection)
        .doc(user.uid)
        .set({ firebase_uid: user.uid, canonical_user_id: 'owned-synthetic-user', enabled: true, role: 'Super Admin' });
      const principal = await gateway.signIn(email, 'synthetic-only-password');
      assert.equal(principal.uid, user.uid);
      assert.equal(principal.canonicalUserId, 'owned-synthetic-user');
      assert.equal('role' in principal, false);
      await db.collection(collection).doc(user.uid).update({ firebase_uid: 'foreign-uid' });
      await assert.rejects(gateway.current(user.uid, principal.authTime), { code: 'INVALID_CREDENTIALS' });
      await db.collection(collection).doc(user.uid).update({ firebase_uid: user.uid, enabled: false });
      await assert.rejects(gateway.current(user.uid, principal.authTime), { code: 'INVALID_CREDENTIALS' });
      await db.collection(collection).doc(user.uid).update({ enabled: true });
      await auth.updateUser(user.uid, { disabled: true });
      await assert.rejects(gateway.current(user.uid, principal.authTime), { code: 'INVALID_TOKEN' });
      await auth.updateUser(user.uid, { disabled: false });
      const raw = await fetch(
        `http://${process.env['FIREBASE_AUTH_EMULATOR_HOST']}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=local`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, password: 'synthetic-only-password', returnSecureToken: true }),
        },
      );
      const rawBody = (await raw.json()) as { idToken: string };
      const parts = rawBody.idToken.split('.');
      const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString()) as Record<string, unknown>;
      claims['aud'] = 'demo-foreign-project';
      parts[1] = Buffer.from(JSON.stringify(claims)).toString('base64url');
      const fetched = mock.method(globalThis, 'fetch', async () => Response.json({ idToken: parts.join('.') }));
      try {
        await assert.rejects(gateway.signIn(email, 'synthetic-only-password'), { code: 'INVALID_TOKEN' });
      } finally {
        fetched.mock.restore();
      }
      await auth.deleteUser(user.uid);
      await assert.rejects(gateway.current(user.uid, principal.authTime), { code: 'INVALID_TOKEN' });
    } finally {
      await db.collection(collection).doc(user.uid).delete();
      await cleanupUser();
      await deleteApp(app);
    }
  },
);
