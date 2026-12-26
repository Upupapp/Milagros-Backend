import { initializeApp, applicationDefault, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { AuthError } from '../../../ports/auth.ts';
import type { FirebaseGateway, FirebasePrincipal } from './provider.ts';

/** Known identity rejection is controlled; transport/configuration failures are never mistaken for credentials. */
export function rethrowFirebaseIdentityError(error: unknown): never {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
  if (
    typeof code === 'string' &&
    [
      'auth/user-not-found',
      'auth/invalid-uid',
      'auth/user-disabled',
      'auth/id-token-expired',
      'auth/id-token-revoked',
      'auth/invalid-id-token',
      'auth/argument-error',
    ].includes(code)
  ) {
    throw new AuthError(code === 'auth/id-token-expired' ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN', 'Firebase identity is invalid or revoked');
  }
  throw error;
}
async function identityCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    return rethrowFirebaseIdentityError(error);
  }
}

/** What currentPrincipal reads of a Firebase user (firebase-admin `UserRecord`). */
interface FirebaseUserRecord {
  disabled: boolean;
  tokensValidAfterTime?: string | undefined;
  email?: string | undefined;
  phoneNumber?: string | undefined;
}

/**
 * The current principal for a uid, checked on every request (never cached): the Firebase user is not disabled and its
 * tokens were not revoked after `authTime`, then the app's mapping is enabled for exactly this uid; then `hydrate`.
 *
 * The two reads are independent (both need only the uid), so they are made at once (E2E 11 Dec 2026: staff saves on
 * staging took 5-7 s, and these were two sequential round trips to Google on every request). The checks and their
 * errors stay in the same order: a failed or refused user read wins over anything the mapping read found.
 */
export async function currentPrincipal(
  uid: string,
  authTime: number,
  read: { user: () => Promise<FirebaseUserRecord>; mapping: () => Promise<Record<string, unknown> | undefined> },
  hydrate?: (uid: string) => Promise<void>,
): Promise<FirebasePrincipal> {
  const [userRead, mappingRead] = await Promise.allSettled([read.user(), read.mapping()]);
  if (userRead.status === 'rejected') throw userRead.reason;
  const user = userRead.value;
  const validAfter = Date.parse(user.tokensValidAfterTime ?? '');
  if (user.disabled || !Number.isFinite(validAfter) || !Number.isFinite(authTime) || authTime <= 0 || validAfter / 1000 > authTime)
    throw new AuthError('INVALID_TOKEN', 'Firebase identity revoked');
  if (mappingRead.status === 'rejected') throw mappingRead.reason;
  const mapping = mappingRead.value;
  if (!mapping || mapping['enabled'] !== true || mapping['firebase_uid'] !== uid || typeof mapping['canonical_user_id'] !== 'string') {
    throw new AuthError('INVALID_CREDENTIALS', 'Identity is not provisioned for this application');
  }
  await hydrate?.(uid);
  return { uid, email: user.email ?? null, phone: user.phoneNumber ?? null, authTime, canonicalUserId: mapping['canonical_user_id'] };
}

/** Existing Firebase project only. This gateway never creates identities, mappings or roles. */
export function firebaseGateway(
  projectId: string,
  apiKey: string,
  mappingCollection: string,
  hydrate?: (uid: string) => Promise<void>,
  passwordReset = false,
): FirebaseGateway {
  const authEmulator = process.env['FIREBASE_AUTH_EMULATOR_HOST'];
  const firestoreEmulator = process.env['FIRESTORE_EMULATOR_HOST'];
  if ((authEmulator || firestoreEmulator) && (!projectId.startsWith('demo-') || !authEmulator || !firestoreEmulator)) {
    throw new Error('Emulator testing requires a demo project and both local emulators');
  }
  for (const host of [authEmulator, firestoreEmulator]) {
    if (host && !/^(127\.0\.0\.1|localhost):\d+$/.test(host)) throw new Error('Emulators must use explicit loopback hosts');
  }
  const name = `milagros-${projectId}`;
  const app =
    getApps().find((a) => a.name === name) ??
    initializeApp({ projectId, ...(authEmulator ? {} : { credential: applicationDefault() }) }, name);
  const auth = getAuth(app),
    db = getFirestore(app);
  const current = (uid: string, authTime: number): Promise<FirebasePrincipal> =>
    currentPrincipal(
      uid,
      authTime,
      {
        user: () => identityCall(() => auth.getUser(uid)),
        mapping: async () => (await db.collection(mappingCollection).doc(uid).get()).data(),
      },
      hydrate,
    );
  return {
    current,
    async enrollmentIdentity(email, password, create) {
      const origin = authEmulator ? `http://${authEmulator}/identitytoolkit.googleapis.com` : 'https://identitytoolkit.googleapis.com';
      const response = await fetch(`${origin}/v1/accounts:${create ? 'signUp' : 'signInWithPassword'}?key=${encodeURIComponent(apiKey)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ email, password, returnSecureToken: true }),
      });
      const body = (await response.json()) as { idToken?: unknown; error?: { message?: string } };
      if (!response.ok) {
        // Definitive absence is used only by registration recovery; never expose it through ordinary sign-in.
        if (
          create &&
          response.status === 400 &&
          /^(OPERATION_NOT_ALLOWED|INVALID_EMAIL|INVALID_PASSWORD|WEAK_PASSWORD|PASSWORD_DOES_NOT_MEET_REQUIREMENTS)( |:|$)/.test(
            body.error?.message ?? '',
          )
        )
          throw new Error('ENROLLMENT_SIGNUP_REJECTED');
        if (create && body.error?.message === 'EMAIL_EXISTS') throw new AuthError('IDENTITY_EXISTS', 'An account already exists');
        if (!create && body.error?.message === 'EMAIL_NOT_FOUND') throw new Error('ENROLLMENT_IDENTITY_ABSENT');
        if (response.status >= 500 || response.status === 429) throw new Error('ENROLLMENT_PROVIDER_UNAVAILABLE');
        throw new AuthError('INVALID_CREDENTIALS', 'Unable to verify registration ownership');
      }
      if (typeof body.idToken !== 'string') throw new Error('ENROLLMENT_PROVIDER_UNAVAILABLE');
      const verified = await identityCall(() => auth.verifyIdToken(body.idToken as string, true));
      const user = await identityCall(() => auth.getUser(verified.uid));
      if (user.disabled || user.email?.toLowerCase() !== email.toLowerCase())
        throw new AuthError('INVALID_CREDENTIALS', 'Invalid registration owner');
      return { uid: user.uid, email: user.email ?? null, phone: user.phoneNumber ?? null, authTime: verified.auth_time };
    },
    async phoneToken(idToken) {
      const verified = await identityCall(() => auth.verifyIdToken(idToken, true));
      return { phone: typeof verified.phone_number === 'string' ? verified.phone_number : null, authTime: verified.auth_time };
    },
    async changePassword(uid, email, currentPassword, newPassword) {
      const origin = authEmulator ? `http://${authEmulator}/identitytoolkit.googleapis.com` : 'https://identitytoolkit.googleapis.com';
      const account = async (method: 'signInWithPassword' | 'update', payload: Record<string, unknown>) => {
        const response = await fetch(`${origin}/v1/accounts:${method}?key=${encodeURIComponent(apiKey)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(15000),
          body: JSON.stringify({ ...payload, returnSecureToken: true }),
        });
        const body = (await response.json()) as { idToken?: unknown; localId?: unknown; error?: { message?: string } };
        return { status: response.status, body };
      };
      const signed = await account('signInWithPassword', { email: email.trim(), password: currentPassword });
      if (signed.status >= 500 || signed.status === 429) throw new Error('Firebase authentication unavailable');
      if (signed.status !== 200 || typeof signed.body.idToken !== 'string' || signed.body.localId !== uid)
        throw new AuthError('INVALID_CREDENTIALS', 'Wrong password');
      const updated = await account('update', { idToken: signed.body.idToken, password: newPassword });
      if (updated.status === 200) return;
      if (/^(WEAK_PASSWORD|PASSWORD_DOES_NOT_MEET_REQUIREMENTS|INVALID_PASSWORD)( |:|$)/.test(updated.body.error?.message ?? ''))
        throw new AuthError('WEAK_PASSWORD', 'This new password is not accepted. Choose a stronger one.');
      throw new Error('Firebase password change failed');
    },
    ...(passwordReset
      ? {
          async setPassword(uid: string, newPassword: string) {
            try {
              await identityCall(() => auth.updateUser(uid, { password: newPassword }));
            } catch (error) {
              const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
              if (code === 'auth/invalid-password' || code === 'auth/password-does-not-meet-requirements')
                throw new AuthError('WEAK_PASSWORD', 'This new password is not accepted. Choose a stronger one.');
              throw error;
            }
          },
        }
      : {}),
    async signIn(email, password) {
      if (!email.includes('@')) throw new AuthError('INVALID_CREDENTIALS', 'Use the provisioned email and password');
      const origin = authEmulator ? `http://${authEmulator}/identitytoolkit.googleapis.com` : 'https://identitytoolkit.googleapis.com';
      const response = await fetch(`${origin}/v1/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ email: email.trim(), password, returnSecureToken: true }),
      });
      if (!response.ok) {
        if (response.status >= 500 || response.status === 429) throw new Error('Firebase authentication unavailable');
        throw new AuthError('INVALID_CREDENTIALS', 'Wrong email or password');
      }
      const body = (await response.json()) as { idToken?: unknown };
      if (typeof body.idToken !== 'string') throw new AuthError('INVALID_TOKEN', 'Missing identity token');
      // Admin verification binds issuer/audience to this app's project and checks revocation.
      const idToken = body.idToken;
      const verified = await identityCall(() => auth.verifyIdToken(idToken, true));
      return current(verified.uid, verified.auth_time);
    },
  };
}
