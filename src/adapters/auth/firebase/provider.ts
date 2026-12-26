import { createHash, randomBytes } from 'node:crypto';
import { C } from '../../../data/collections.ts';
import {
  AuthError,
  PHONE_PROOF_MAX_AGE_S,
  type AuthProvider,
  type Identity,
  type IssuedToken,
  type OtpChallenge,
  type PasswordChange,
  type PasswordChanged,
  type PhoneProof,
  type TokenVersionLookup,
  type VerifiedToken,
} from '../../../ports/auth.ts';
import type { Clock } from '../../../ports/clock.ts';
import type { IdGen } from '../../../ports/idgen.ts';
import type { DataStore, RepositoryFactory } from '../../../ports/repository.ts';

export interface FirebasePrincipal extends Identity {
  canonicalUserId: string;
  authTime: number;
}
/** Verifies Firebase identity AND the explicitly provisioned Firestore UID mapping. No role grants. */
export interface FirebaseGateway {
  signIn(email: string, password: string): Promise<FirebasePrincipal>;
  current(uid: string, authTime: number): Promise<FirebasePrincipal>;
  enrollmentIdentity?(
    email: string,
    password: string,
    create: boolean,
  ): Promise<{ uid: string; email: string | null; phone: string | null; authTime: number }>;
  /** BE-23: verify a Firebase ID token (Admin SDK, revocation checked) and give its `phone_number` and `auth_time` (seconds). */
  phoneToken?(idToken: string): Promise<{ phone: string | null; authTime: number }>;
  /**
   * W11: sets a new password as the person themselves (their own sign-in with the current one, no Admin rights). Throws
   * AuthError INVALID_CREDENTIALS when the current password is wrong or belongs to another uid, WEAK_PASSWORD when
   * Firebase refuses the new one. Firebase then ends every session that started before the change.
   */
  changePassword?(uid: string, email: string, currentPassword: string, newPassword: string): Promise<void>;
  /**
   * Sets a password with the server's own Admin rights (needs `firebaseauth.users.update`); there only when the settings turn
   * it on (FIREBASE_PASSWORD_RESET). Throws AuthError WEAK_PASSWORD or INVALID_TOKEN. Firebase then ends every session.
   */
  setPassword?(uid: string, newPassword: string): Promise<void>;
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export class FirebaseAuthProvider implements AuthProvider {
  readonly kind = 'firebase' as const;
  get methods() {
    return {
      password: true,
      phoneOtp: false,
      passwordChange: this.gateway.changePassword !== undefined,
      passwordReset: this.gateway.setPassword !== undefined,
      staffAccounts: false,
    };
  }
  async enrollmentIdentity(email: string, password: string, create: boolean) {
    if (!this.gateway.enrollmentIdentity) throw new AuthError('NOT_SUPPORTED', 'Registration unavailable');
    return this.gateway.enrollmentIdentity(email, password, create);
  }
  constructor(
    private readonly gateway: FirebaseGateway,
    private readonly store: DataStore,
    private readonly clock: Clock,
    private readonly ids: IdGen,
    private readonly accessTtl: number,
    private readonly refreshTtl: number,
  ) {}

  private async principal(uid: string, authTime: number) {
    const p = await this.gateway.current(uid, authTime);
    const user = await this.store.repo(C.users).get(p.canonicalUserId);
    if (p.uid !== uid || !user || user.auth_uid !== uid || user.demo) {
      throw new AuthError('INVALID_CREDENTIALS', 'Identity is not provisioned for this application');
    }
    // Only the account's own person gets this far (the right password, or a session of theirs), so they may hear that it
    // is turned off instead of being told that their password is wrong.
    if (user.disabled_at) throw new AuthError('ACCOUNT_DISABLED', 'This account is disabled');
    return p;
  }
  async signIn(email: string, password: string, version?: TokenVersionLookup): Promise<IssuedToken> {
    const signed = await this.gateway.signIn(email, password);
    const p = await this.principal(signed.uid, signed.authTime);
    return this.store.run((tx) => this.mint(tx, p, version ? version(p) : Promise.resolve(0), this.ids.uuid()));
  }
  private async mint(tx: RepositoryFactory, p: FirebasePrincipal, version: Promise<number>, sessionId: string): Promise<IssuedToken> {
    const now = this.clock.now().getTime(),
      token = `mbs_${randomBytes(32).toString('base64url')}`;
    const refreshToken = `mbr_${randomBytes(32).toString('base64url')}`;
    const expiresAt = new Date(now + this.accessTtl * 1000),
      refreshExpiresAt = new Date(now + this.refreshTtl * 1000);
    await tx.repo(C.firebaseSessions).insert({
      access_hash: hash(token),
      refresh_hash: hash(refreshToken),
      session_id: sessionId,
      auth_uid: p.uid,
      token_version: await version,
      auth_time: p.authTime,
      access_expires_at: expiresAt.toISOString(),
      refresh_expires_at: refreshExpiresAt.toISOString(),
      used_at: null,
      revoked_at: null,
    });
    return { token, refreshToken, expiresAt, refreshExpiresAt, sessionId, identity: { uid: p.uid, email: p.email, phone: p.phone } };
  }
  async verifyToken(token: string): Promise<VerifiedToken> {
    const row = await this.store.repo(C.firebaseSessions).findOne({ access_hash: hash(token) });
    if (!row || row.revoked_at) throw new AuthError('INVALID_TOKEN', 'Invalid session');
    if (row.access_expires_at <= this.clock.now().toISOString()) throw new AuthError('TOKEN_EXPIRED', 'Session expired');
    const p = await this.principal(row.auth_uid, row.auth_time);
    return {
      identity: { uid: p.uid, email: p.email, phone: p.phone },
      tokenVersion: row.token_version,
      expiresAt: new Date(row.access_expires_at),
      sessionId: row.session_id,
      tokenId: null,
    };
  }
  async refresh(token: string, version?: TokenVersionLookup): Promise<IssuedToken> {
    const prior = await this.store.repo(C.firebaseSessions).findOne({ refresh_hash: hash(token) });
    if (!prior) throw new AuthError('REFRESH_INVALID', 'Invalid refresh token');
    const p = await this.principal(prior.auth_uid, prior.auth_time);
    const tv = version ? await version(p) : prior.token_version;
    const result = await this.store.run(async (tx) => {
      const repo = tx.repo(C.firebaseSessions),
        row = (await repo.get(prior.id))!;
      if (row.revoked_at || tv !== row.token_version) return { error: new AuthError('REFRESH_REVOKED', 'Session revoked') };
      if (row.used_at) {
        for (const own of await repo.all({ session_id: row.session_id }))
          if (!own.revoked_at) await repo.update(own.id, { revoked_at: this.clock.now().toISOString() });
        return { error: new AuthError('REFRESH_REUSED', 'Refresh token already spent', row.session_id) };
      }
      if (row.refresh_expires_at <= this.clock.now().toISOString()) return { error: new AuthError('REFRESH_EXPIRED', 'Session expired') };
      await repo.update(row.id, { used_at: this.clock.now().toISOString() });
      return { issued: await this.mint(tx, p, Promise.resolve(tv), row.session_id) };
    });
    if ('error' in result) throw result.error;
    return result.issued;
  }
  async sessionOfRefreshToken(token: string) {
    const row = await this.store.repo(C.firebaseSessions).findOne({ refresh_hash: hash(token) });
    if (!row || row.revoked_at || row.refresh_expires_at <= this.clock.now().toISOString()) return null;
    const p = await this.principal(row.auth_uid, row.auth_time);
    return { sessionId: row.session_id, identity: { uid: p.uid, email: p.email, phone: p.phone } };
  }
  async revokeSession(id: string) {
    await this.store.run(async (tx) => {
      const repo = tx.repo(C.firebaseSessions);
      for (const row of await repo.all({ session_id: id }))
        if (!row.revoked_at) await repo.update(row.id, { revoked_at: this.clock.now().toISOString() });
    });
  }
  /**
   * W11. The change makes Firebase refuse every sign-in time before it (`tokensValidAfterTime`, checked on each request),
   * this session's included. So the person is signed in again with the new password and that sign-in time is written on
   * this session's rows. When that last step fails the password is changed all the same, and only the session is lost.
   */
  async changePassword(input: PasswordChange): Promise<PasswordChanged> {
    if (!this.gateway.changePassword || !input.email) throw new AuthError('NOT_SUPPORTED', 'Password change is unavailable');
    await this.gateway.changePassword(input.uid, input.email, input.currentPassword, input.newPassword);
    let authTime: number | null = null;
    let sessionError: unknown;
    try {
      const again = await this.gateway.signIn(input.email, input.newPassword);
      if (again.uid === input.uid) authTime = again.authTime;
    } catch (err) {
      sessionError = err;
    }
    return this.store.run(async (tx) => {
      const repo = tx.repo(C.firebaseSessions);
      const now = this.clock.now().toISOString();
      const rows = (await repo.all({ auth_uid: input.uid })).filter((r) => !r.revoked_at);
      const own = rows.filter((r) => r.session_id === input.sessionId);
      if (authTime !== null) for (const r of own) await repo.update(r.id, { auth_time: authTime });
      // Sessions that had already ended (expired, or signed out everywhere) are not counted again.
      const version = own[0]?.token_version;
      const live = rows.filter(
        (r) =>
          (r.access_expires_at > now || (!r.used_at && r.refresh_expires_at > now)) &&
          (version === undefined || r.token_version === version),
      );
      return {
        otherSessionIds: [...new Set(live.map((r) => r.session_id))].filter((id) => id !== input.sessionId),
        sessionKept: authTime !== null && own.length > 0,
        ...(sessionError ? { sessionError } : {}),
      };
    });
  }
  async setPassword(uid: string, newPassword: string): Promise<void> {
    if (!this.gateway.setPassword) throw new AuthError('NOT_SUPPORTED', 'Setting a new password is unavailable');
    await this.gateway.setPassword(uid, newPassword);
  }
  async pruneRefreshTokens(now: Date, before: Date) {
    return this.store.run(async (tx) => {
      let n = 0;
      for (const row of await tx.repo(C.firebaseSessions).all()) {
        const spent = row.used_at ?? row.revoked_at;
        if (
          row.access_expires_at <= now.toISOString() &&
          (row.refresh_expires_at <= now.toISOString() || (spent && spent < before.toISOString()))
        ) {
          await tx.repo(C.firebaseSessions).delete(row.id);
          n++;
        }
      }
      return n;
    });
  }
  /** BE-23: the phone number a Firebase phone sign-in proved. The ID token is the app's, from FirebaseAuth phone sign-in. */
  async verifyPhoneProof(token: string): Promise<PhoneProof> {
    if (!this.gateway.phoneToken) throw new AuthError('NOT_SUPPORTED', 'Phone verification is unavailable');
    const proof = await this.gateway.phoneToken(token);
    if (this.clock.now().getTime() / 1000 - proof.authTime > PHONE_PROOF_MAX_AGE_S)
      throw new AuthError('TOKEN_EXPIRED', 'The code was entered too long ago');
    return { phone: proof.phone };
  }
  async findIdentity(): Promise<Identity | null> {
    return null;
  }
  async createIdentity(): Promise<Identity> {
    throw new AuthError('NOT_SUPPORTED', 'Firebase account provisioning is required');
  }
  async issueToken(): Promise<IssuedToken> {
    throw new AuthError('NOT_SUPPORTED', 'Sign in through Firebase Email/Password');
  }
  async startPhoneOtp(): Promise<OtpChallenge> {
    throw new AuthError('NOT_SUPPORTED', 'Phone sign-in is outside this integration');
  }
  async verifyPhoneOtp(): Promise<IssuedToken & { created: boolean }> {
    throw new AuthError('NOT_SUPPORTED', 'Phone sign-in is outside this integration');
  }
}
