import { createHash, randomBytes } from 'node:crypto';
import { JwtError, signJwt, verifyJwt } from '../../../lib/jwt.ts';
import { hashPassword, verifyPassword } from '../../../lib/password.ts';
import { C, type MockIdentityRow } from '../../../data/collections.ts';
import {
  AuthError,
  normalizeEmail,
  normalizeMobile,
  PHONE_PROOF_MAX_AGE_S,
  type AuthProvider,
  type Identity,
  type IssuedToken,
  type NewIdentity,
  type OtpChallenge,
  type PasswordChange,
  type PasswordChanged,
  type PhoneProof,
  type TokenVersionLookup,
  type VerifiedToken,
} from '../../../ports/auth.ts';
import type { Clock } from '../../../ports/clock.ts';
import type { IdGen } from '../../../ports/idgen.ts';
import { UniqueViolationError, type DataStore, type RepositoryFactory } from '../../../ports/repository.ts';

const MOCK_ISSUER = 'milagros-mock-auth';
const OTP_TTL_S = 300;
const OTP_MAX_ATTEMPTS = 5;

interface MockAuthOptions {
  /** Lifetime of a refresh token (v1.1). Default 30 days. */
  refreshTtlSeconds?: number;
  /** The code every mock OTP challenge accepts. */
  otpCode: string;
  /** Where the "SMS" goes (the server log). */
  onOtp?: (phone: string, code: string) => void;
  /** scrypt cost (N) for new password hashes; scrypt's default (2^14) when unset. Each hash records its own cost. */
  passwordCost?: number;
}

/**
 * Local stand-in for Firebase Auth: identities live in the data store (`mock_identities`), passwords are scrypt
 * hashes, tokens are HS256 JWTs with an expiry. NOT security: refused when NODE_ENV=production.
 */
export class MockAuthProvider implements AuthProvider {
  readonly kind = 'mock' as const;
  readonly methods = { password: true, phoneOtp: true, passwordChange: true, passwordReset: true, staffAccounts: true };

  constructor(
    private readonly store: DataStore,
    private readonly clock: Clock,
    private readonly ids: IdGen,
    private readonly secret: string,
    private readonly ttlSeconds: number,
    private readonly options: MockAuthOptions = { otpCode: '123456' },
  ) {}

  async startPhoneOtp(phone: string): Promise<OtpChallenge> {
    const mobile = normalizeMobile(phone);
    if (!mobile) throw new AuthError('INVALID_PHONE', 'Use a PH mobile number (11 digits starting 09)');
    const expiresAt = new Date(this.clock.now().getTime() + OTP_TTL_S * 1000);
    const row = await this.store
      .repo(C.mockOtpChallenges)
      .insert({ mobile, expires_at: expiresAt.toISOString(), attempts: 0, consumed_at: null });
    this.options.onOtp?.(mobile, this.options.otpCode);
    return { challengeId: row.id, phone: mobile, expiresAt, devCode: this.options.otpCode };
  }

  async verifyPhoneOtp(challengeId: string, code: string, tokenVersion?: TokenVersionLookup): Promise<IssuedToken & { created: boolean }> {
    const result = await this.store.run(async (tx) => {
      const challenges = tx.repo(C.mockOtpChallenges);
      const ch = await challenges.get(challengeId);
      if (!ch || ch.consumed_at) return { error: new AuthError('OTP_INVALID', 'Unknown or used code request') };
      if (new Date(ch.expires_at) <= this.clock.now())
        return { error: new AuthError('OTP_EXPIRED', 'The code expired; request a new one') };
      if (ch.attempts >= OTP_MAX_ATTEMPTS)
        return { error: new AuthError('OTP_TOO_MANY_ATTEMPTS', 'Too many attempts; request a new code') };
      if (code !== this.options.otpCode) {
        // Persist the failed attempt (so this unit of work commits, and we report the error after).
        await challenges.update(ch.id, { attempts: ch.attempts + 1 });
        return { error: new AuthError('OTP_INVALID', 'Wrong code') };
      }
      await challenges.update(ch.id, { consumed_at: this.clock.now().toISOString(), attempts: ch.attempts + 1 });
      const existing = await tx.repo(C.mockIdentities).findOne({ mobile: ch.mobile });
      if (existing) return { identity: toIdentity(existing), created: false, mobile: ch.mobile };
      const identity = await this.createIdentity({ email: null, phone: ch.mobile, password: null, displayName: ch.mobile });
      return { identity, created: true, mobile: ch.mobile };
    });
    if ('error' in result) throw result.error;
    // BE-23: a token from a code sign-in carries the number it proved (`phone_number`), as a Firebase phone ID token does.
    const tv = tokenVersion ? await tokenVersion(result.identity) : 0;
    const issued = await this.store.run((tx) => this.mint(tx, result.identity, tv, this.ids.uuid(), result.mobile));
    return { ...issued, created: result.created };
  }

  private get identities() {
    return this.store.repo(C.mockIdentities);
  }

  async verifyToken(token: string): Promise<VerifiedToken> {
    try {
      const claims = verifyJwt(token, this.secret, Math.floor(this.clock.now().getTime() / 1000));
      if (claims.iss !== MOCK_ISSUER) throw new JwtError('malformed');
      const row = await this.identities.get(claims.sub);
      if (!row) throw new AuthError('INVALID_TOKEN', 'Unknown identity');
      return {
        identity: toIdentity(row),
        tokenVersion: typeof claims.tv === 'number' ? claims.tv : 0,
        expiresAt: new Date(claims.exp * 1000),
        sessionId: typeof claims.sid === 'string' ? claims.sid : null,
        tokenId: typeof claims.jti === 'string' ? claims.jti : null,
      };
    } catch (err) {
      if (err instanceof AuthError) throw err;
      if (err instanceof JwtError && err.reason === 'expired') throw new AuthError('TOKEN_EXPIRED', 'Token expired');
      throw new AuthError('INVALID_TOKEN', 'Invalid token');
    }
  }

  /** BE-23: the `phone_number` claim of a fresh mock token (one from a code sign-in); null on a password token. */
  async verifyPhoneProof(token: string): Promise<PhoneProof> {
    let claims: ReturnType<typeof verifyJwt>;
    const now = Math.floor(this.clock.now().getTime() / 1000);
    try {
      claims = verifyJwt(token, this.secret, now);
    } catch (err) {
      if (err instanceof JwtError && err.reason === 'expired') throw new AuthError('TOKEN_EXPIRED', 'Token expired');
      throw new AuthError('INVALID_TOKEN', 'Invalid token');
    }
    if (claims.iss !== MOCK_ISSUER) throw new AuthError('INVALID_TOKEN', 'Invalid token');
    if (typeof claims.iat !== 'number' || now - claims.iat > PHONE_PROOF_MAX_AGE_S)
      throw new AuthError('TOKEN_EXPIRED', 'The code was entered too long ago');
    return { phone: typeof claims.phone_number === 'string' ? claims.phone_number : null };
  }

  async createIdentity(input: NewIdentity): Promise<Identity> {
    const email = input.email ? normalizeEmail(input.email) : null;
    const mobile = input.phone ? normalizeMobile(input.phone) : null;
    try {
      const row = await this.identities.insert({
        id: this.ids.uuid(),
        email,
        mobile,
        password_hash: input.password === null ? null : await hashPassword(input.password, this.options.passwordCost),
        display_name: input.displayName,
      });
      return toIdentity(row);
    } catch (err) {
      if (err instanceof UniqueViolationError)
        throw new AuthError('IDENTITY_EXISTS', 'An account with this email or mobile already exists');
      throw err;
    }
  }

  async findIdentity(identifier: string): Promise<Identity | null> {
    const row = await this.lookup(identifier);
    return row ? toIdentity(row) : null;
  }

  async signIn(identifier: string, password: string, tokenVersion?: TokenVersionLookup): Promise<IssuedToken> {
    const row = await this.lookup(identifier);
    // Same error for unknown identifier and wrong password (no account enumeration).
    if (!row || !row.password_hash || !(await verifyPassword(password, row.password_hash))) {
      throw new AuthError('INVALID_CREDENTIALS', 'Wrong email/mobile or password');
    }
    const identity = toIdentity(row);
    return this.issueToken(identity, tokenVersion ? await tokenVersion(identity) : 0);
  }

  /** A new sign-in session: access token + first refresh token. */
  async issueToken(identity: Identity, tokenVersion: number): Promise<IssuedToken> {
    return this.store.run((tx) => this.mint(tx, identity, tokenVersion, this.ids.uuid()));
  }

  /**
   * Rotation: the refresh token is single-use. Spent → REFRESH_REUSED and the whole session's refresh tokens are
   * revoked (a copy is in someone else's hands). Revoked session or a later token_version → REFRESH_REVOKED.
   */
  async refresh(refreshToken: string, tokenVersion?: TokenVersionLookup): Promise<IssuedToken> {
    const hash = sha256(refreshToken);
    const found = await this.store.repo(C.mockRefreshTokens).findOne({ token_hash: hash });
    if (!found) throw new AuthError('REFRESH_INVALID', 'Unknown refresh token; sign in again');
    const identityRow = await this.identities.get(found.identity_id);
    if (!identityRow) throw new AuthError('REFRESH_INVALID', 'Unknown identity; sign in again');
    const identity = toIdentity(identityRow);
    const tv = tokenVersion ? await tokenVersion(identity) : found.token_version;
    const result = await this.store.run(async (tx) => {
      const tokens = tx.repo(C.mockRefreshTokens);
      const row = (await tokens.get(found.id))!;
      const now = this.clock.now();
      if (row.revoked_at) return { error: new AuthError('REFRESH_REVOKED', 'This session was signed out; sign in again') };
      if (row.used_at) {
        for (const t of await tokens.all({ session_id: row.session_id }))
          if (!t.revoked_at) await tokens.update(t.id, { revoked_at: now.toISOString() });
        return {
          error: new AuthError(
            'REFRESH_REUSED',
            'This refresh token was already used; the session is closed. Sign in again',
            row.session_id,
          ),
        };
      }
      if (new Date(row.expires_at) <= now) return { error: new AuthError('REFRESH_EXPIRED', 'The session expired; sign in again') };
      if (tv !== row.token_version) return { error: new AuthError('REFRESH_REVOKED', 'Signed out everywhere; sign in again') };
      await tokens.update(row.id, { used_at: now.toISOString() });
      return { issued: await this.mint(tx, identity, tv, row.session_id) };
    });
    if ('error' in result) throw result.error;
    return result.issued;
  }

  async sessionOfRefreshToken(refreshToken: string): Promise<{ sessionId: string; identity: Identity } | null> {
    const row = await this.store.repo(C.mockRefreshTokens).findOne({ token_hash: sha256(refreshToken) });
    if (!row || row.revoked_at || new Date(row.expires_at) <= this.clock.now()) return null;
    const ident = await this.identities.get(row.identity_id);
    return ident ? { sessionId: row.session_id, identity: toIdentity(ident) } : null;
  }

  async revokeSession(sessionId: string): Promise<void> {
    await this.store.run(async (tx) => {
      const tokens = tx.repo(C.mockRefreshTokens);
      const now = this.clock.now().toISOString();
      for (const t of await tokens.all({ session_id: sessionId })) if (!t.revoked_at) await tokens.update(t.id, { revoked_at: now });
    });
  }

  async changePassword(input: PasswordChange): Promise<PasswordChanged> {
    const row = await this.identities.get(input.uid);
    if (!row?.password_hash || !(await verifyPassword(input.currentPassword, row.password_hash)))
      throw new AuthError('INVALID_CREDENTIALS', 'Wrong password');
    const password_hash = await hashPassword(input.newPassword, this.options.passwordCost);
    return this.store.run(async (tx) => {
      // The version guard: two changes at once, both checked against the old password, cannot both win.
      await tx.repo(C.mockIdentities).update(row.id, { password_hash }, row.version);
      const now = this.clock.now().toISOString();
      const tokens = await tx.repo(C.mockRefreshTokens).all({ identity_id: row.id });
      // Sessions closed earlier (signed out, signed out everywhere, expired) are not counted again.
      const version = tokens.find((t) => t.session_id === input.sessionId)?.token_version;
      const live = tokens.filter(
        (t) => !t.revoked_at && !t.used_at && t.expires_at > now && (version === undefined || t.token_version === version),
      );
      return {
        otherSessionIds: [...new Set(live.map((t) => t.session_id))].filter((id) => id !== input.sessionId),
        sessionKept: true,
      };
    });
  }

  async setPassword(uid: string, newPassword: string): Promise<void> {
    const row = await this.identities.get(uid);
    if (!row) throw new AuthError('INVALID_TOKEN', 'No such identity');
    await this.identities.update(row.id, { password_hash: await hashPassword(newPassword, this.options.passwordCost) });
  }

  async pruneRefreshTokens(now: Date, spentBefore: Date): Promise<number> {
    const nowIso = now.toISOString();
    const cutoff = spentBefore.toISOString();
    return this.store.run(async (tx) => {
      const tokens = tx.repo(C.mockRefreshTokens);
      let n = 0;
      for (const t of await tokens.all()) {
        const spentAt = t.used_at ?? t.revoked_at;
        if (t.expires_at <= nowIso || (spentAt !== null && spentAt < cutoff)) {
          await tokens.delete(t.id);
          n++;
        }
      }
      return n;
    });
  }

  private async mint(
    tx: RepositoryFactory,
    identity: Identity,
    tokenVersion: number,
    sessionId: string,
    provedPhone?: string,
  ): Promise<IssuedToken> {
    const nowMs = this.clock.now().getTime();
    const iat = Math.floor(nowMs / 1000);
    const exp = iat + this.ttlSeconds;
    const claims = {
      iss: MOCK_ISSUER,
      sub: identity.uid,
      iat,
      exp,
      tv: tokenVersion,
      sid: sessionId,
      jti: this.ids.uuid(),
      ...(provedPhone ? { phone_number: provedPhone } : {}),
    };
    const token = signJwt(claims, this.secret);
    const refreshToken = `mrt_${randomBytes(32).toString('base64url')}`;
    const refreshExpiresAt = new Date(nowMs + (this.options.refreshTtlSeconds ?? 30 * 86400) * 1000);
    await tx.repo(C.mockRefreshTokens).insert({
      token_hash: sha256(refreshToken),
      session_id: sessionId,
      identity_id: identity.uid,
      token_version: tokenVersion,
      expires_at: refreshExpiresAt.toISOString(),
      used_at: null,
      revoked_at: null,
    });
    return { token, expiresAt: new Date(exp * 1000), identity, refreshToken, refreshExpiresAt, sessionId };
  }

  private async lookup(identifier: string): Promise<MockIdentityRow | null> {
    const id = identifier.trim();
    if (id.includes('@')) return this.identities.findOne({ email: normalizeEmail(id) });
    const mobile = normalizeMobile(id);
    return mobile ? this.identities.findOne({ mobile }) : null;
  }
}

/** AUTH_PROVIDER=none: nobody can authenticate (and the dev routes are not registered). */
export class NoAuthProvider implements AuthProvider {
  readonly kind = 'none' as const;
  readonly methods = { password: false, phoneOtp: false, passwordChange: false, passwordReset: false, staffAccounts: false };
  async startPhoneOtp(): Promise<OtpChallenge> {
    throw new AuthError('NOT_SUPPORTED', 'No auth provider configured');
  }
  async verifyPhoneOtp(): Promise<IssuedToken & { created: boolean }> {
    throw new AuthError('NOT_SUPPORTED', 'No auth provider configured');
  }
  async verifyToken(): Promise<VerifiedToken> {
    throw new AuthError('INVALID_TOKEN', 'No auth provider configured');
  }
  async createIdentity(): Promise<Identity> {
    throw new AuthError('NOT_SUPPORTED', 'No auth provider configured');
  }
  async signIn(): Promise<IssuedToken> {
    throw new AuthError('NOT_SUPPORTED', 'No auth provider configured');
  }
  async issueToken(): Promise<IssuedToken> {
    throw new AuthError('NOT_SUPPORTED', 'No auth provider configured');
  }
  async findIdentity(): Promise<Identity | null> {
    return null;
  }
  async refresh(): Promise<IssuedToken> {
    throw new AuthError('NOT_SUPPORTED', 'No auth provider configured');
  }
  async pruneRefreshTokens(): Promise<number> {
    return 0;
  }

  async sessionOfRefreshToken(): Promise<null> {
    return null;
  }
  async revokeSession(): Promise<void> {}
  async changePassword(): Promise<PasswordChanged> {
    throw new AuthError('NOT_SUPPORTED', 'No auth provider configured');
  }
  async setPassword(): Promise<void> {
    throw new AuthError('NOT_SUPPORTED', 'No auth provider configured');
  }
  async verifyPhoneProof(): Promise<PhoneProof> {
    throw new AuthError('NOT_SUPPORTED', 'No auth provider configured');
  }
}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

function toIdentity(row: MockIdentityRow): Identity {
  return { uid: row.id, email: row.email, phone: row.mobile };
}
