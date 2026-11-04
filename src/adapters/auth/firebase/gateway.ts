import { initializeApp, applicationDefault, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { AuthError } from '../../../ports/auth.ts';
import type { FirebaseGateway, FirebasePrincipal } from './provider.ts';

/** Known identity rejection is controlled; transport/configuration failures are never mistaken for credentials. */
export function rethrowFirebaseIdentityError(error: unknown): never {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
  if (typeof code === 'string' && ['auth/user-not-found', 'auth/invalid-uid', 'auth/user-disabled',
    'auth/id-token-expired', 'auth/id-token-revoked', 'auth/invalid-id-token', 'auth/argument-error'].includes(code)) {
    throw new AuthError(code === 'auth/id-token-expired' ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN', 'Firebase identity is invalid or revoked');
  }
  throw error;
}
async function identityCall<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (error) { return rethrowFirebaseIdentityError(error); }
}

/** Existing Firebase project only. This gateway never creates identities, mappings or roles. */
export function firebaseGateway(projectId: string, apiKey: string, mappingCollection: string): FirebaseGateway {
  const authEmulator = process.env['FIREBASE_AUTH_EMULATOR_HOST'];
  const firestoreEmulator = process.env['FIRESTORE_EMULATOR_HOST'];
  if ((authEmulator || firestoreEmulator) && (!projectId.startsWith('demo-') || !authEmulator || !firestoreEmulator)) {
    throw new Error('Emulator testing requires a demo project and both local emulators');
  }
  for (const host of [authEmulator, firestoreEmulator]) {
    if (host && !/^(127\.0\.0\.1|localhost):\d+$/.test(host)) throw new Error('Emulators must use explicit loopback hosts');
  }
  const name = `milagros-${projectId}`;
  const app = getApps().find(a => a.name === name) ?? initializeApp({ projectId, ...(authEmulator ? {} : { credential: applicationDefault() }) }, name);
  const auth = getAuth(app), db = getFirestore(app);
  const current = async (uid: string, authTime: number): Promise<FirebasePrincipal> => {
    const user = await identityCall(() => auth.getUser(uid));
    const validAfter = Date.parse(user.tokensValidAfterTime ?? '');
    if (user.disabled || !Number.isFinite(validAfter) || !Number.isFinite(authTime) || authTime <= 0 || validAfter / 1000 > authTime) throw new AuthError('INVALID_TOKEN', 'Firebase identity revoked');
    const mapping = (await db.collection(mappingCollection).doc(uid).get()).data();
    if (!mapping || mapping['enabled'] !== true || mapping['firebase_uid'] !== uid || typeof mapping['canonical_user_id'] !== 'string') {
      throw new AuthError('INVALID_CREDENTIALS', 'Identity is not provisioned for this application');
    }
    return { uid, email: user.email ?? null, phone: user.phoneNumber ?? null, authTime, canonicalUserId: mapping['canonical_user_id'] };
  };
  return {
    current,
    async signIn(email, password) {
      if (!email.includes('@')) throw new AuthError('INVALID_CREDENTIALS', 'Use the provisioned email and password');
      const origin = authEmulator ? `http://${authEmulator}/identitytoolkit.googleapis.com` : 'https://identitytoolkit.googleapis.com';
      const response = await fetch(`${origin}/v1/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ email: email.trim(), password, returnSecureToken: true }),
      });
      if (!response.ok) {
        if (response.status >= 500 || response.status === 429) throw new Error('Firebase authentication unavailable');
        throw new AuthError('INVALID_CREDENTIALS', 'Wrong email or password');
      }
      const body = await response.json() as { idToken?: unknown };
      if (typeof body.idToken !== 'string') throw new AuthError('INVALID_TOKEN', 'Missing identity token');
      // Admin verification binds issuer/audience to this app's project and checks revocation.
      const idToken = body.idToken;
      const verified = await identityCall(() => auth.verifyIdToken(idToken, true));
      return current(verified.uid, verified.auth_time);
    },
  };
}
