import { JwtError, signJwt, verifyJwt } from '../../../lib/jwt.ts';
import { hashPassword, verifyPassword } from '../../../lib/password.ts';
import { C, type MockIdentityRow } from '../../../data/collections.ts';
import {
  AuthError,
  normalizeEmail,
  normalizeMobile,
  type AuthProvider,
  type Identity,
  type IssuedToken,
  type NewIdentity,
  type OtpChallenge,
  type TokenVersionLookup,
  type VerifiedToken,
} from '../../../ports/auth.ts';
import type { Clock } from '../../../ports/clock.ts';
import type { IdGen } from '../../../ports/idgen.ts';
import { UniqueViolationError, type DataStore } from '../../../ports/repository.ts';

export const MOCK_ISSUER = 'milagros-mock-auth';
export const DEMO_PASSWORD = 'demo';
export const OTP_TTL_S = 300;
export const OTP_MAX_ATTEMPTS = 5;

export interface MockAuthOptions {
  /** The code every mock OTP challenge accepts. */
  otpCode: string;
  /** Where the "SMS" goes (the server log). */
  onOtp?: (phone: string, code: string) => void;
}

/**
 * Local stand-in for Firebase Auth: identities live in the data store (`mock_identities`), passwords are scrypt
 * hashes, tokens are HS256 JWTs with an expiry. NOT security: refused when NODE_ENV=production.
 */
export class MockAuthProvider implements AuthProvider {
  readonly kind = 'mock' as const;
  readonly methods = { password: true, phoneOtp: true };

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
    const row = await this.store.repo(C.mockOtpChallenges).insert({ mobile, expires_at: expiresAt.toISOString(), attempts: 0, consumed_at: null });
    this.options.onOtp?.(mobile, this.options.otpCode);
    return { challengeId: row.id, phone: mobile, expiresAt, devCode: this.options.otpCode };
  }

  async verifyPhoneOtp(challengeId: string, code: string, tokenVersion?: TokenVersionLookup): Promise<IssuedToken & { created: boolean }> {
    const result = await this.store.run(async (tx) => {
      const challenges = tx.repo(C.mockOtpChallenges);
      const ch = await challenges.get(challengeId);
      if (!ch || ch.consumed_at) return { error: new AuthError('OTP_INVALID', 'Unknown or used code request') };
      if (new Date(ch.expires_at) <= this.clock.now()) return { error: new AuthError('OTP_EXPIRED', 'The code expired; request a new one') };
      if (ch.attempts >= OTP_MAX_ATTEMPTS) return { error: new AuthError('OTP_TOO_MANY_ATTEMPTS', 'Too many attempts; request a new code') };
      if (code !== this.options.otpCode) {
        // Persist the failed attempt (so this unit of work commits, and we report the error after).
        await challenges.update(ch.id, { attempts: ch.attempts + 1 });
        return { error: new AuthError('OTP_INVALID', 'Wrong code') };
      }
      await challenges.update(ch.id, { consumed_at: this.clock.now().toISOString(), attempts: ch.attempts + 1 });
      const existing = await tx.repo(C.mockIdentities).findOne({ mobile: ch.mobile });
      if (existing) return { identity: toIdentity(existing), created: false };
      const identity = await this.createIdentity({ email: null, phone: ch.mobile, password: null, displayName: ch.mobile });
      return { identity, created: true };
    });
    if ('error' in result) throw result.error;
    const issued = await this.issueToken(result.identity, tokenVersion ? await tokenVersion(result.identity) : 0);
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
      return { identity: toIdentity(row), tokenVersion: typeof claims.tv === 'number' ? claims.tv : 0, expiresAt: new Date(claims.exp * 1000) };
    } catch (err) {
      if (err instanceof AuthError) throw err;
      if (err instanceof JwtError && err.reason === 'expired') throw new AuthError('TOKEN_EXPIRED', 'Token expired');
      throw new AuthError('INVALID_TOKEN', 'Invalid token');
    }
  }

  async createIdentity(input: NewIdentity): Promise<Identity> {
    const email = input.email ? normalizeEmail(input.email) : null;
    const mobile = input.phone ? normalizeMobile(input.phone) : null;
    try {
      const row = await this.identities.insert({
        id: this.ids.uuid(),
        email,
        mobile,
        password_hash: input.password === null ? null : await hashPassword(input.password),
        display_name: input.displayName,
      });
      return toIdentity(row);
    } catch (err) {
      if (err instanceof UniqueViolationError) throw new AuthError('IDENTITY_EXISTS', 'An account with this email or mobile already exists');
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

  async issueToken(identity: Identity, tokenVersion: number): Promise<IssuedToken> {
    const iat = Math.floor(this.clock.now().getTime() / 1000);
    const exp = iat + this.ttlSeconds;
    const token = signJwt({ iss: MOCK_ISSUER, sub: identity.uid, iat, exp, tv: tokenVersion, jti: this.ids.uuid() }, this.secret);
    return { token, expiresAt: new Date(exp * 1000), identity };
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
  readonly methods = { password: false, phoneOtp: false };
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
}

function toIdentity(row: MockIdentityRow): Identity {
  return { uid: row.id, email: row.email, phone: row.mobile };
}
