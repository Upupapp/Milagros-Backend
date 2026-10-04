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
  type VerifiedToken,
} from '../../../ports/auth.ts';
import type { Clock } from '../../../ports/clock.ts';
import type { IdGen } from '../../../ports/idgen.ts';
import { UniqueViolationError, type DataStore } from '../../../ports/repository.ts';

export const MOCK_ISSUER = 'milagros-mock-auth';
export const DEMO_PASSWORD = 'demo';

/**
 * Local stand-in for Firebase Auth: identities live in the data store (`mock_identities`), passwords are scrypt
 * hashes, tokens are HS256 JWTs with an expiry. NOT security: refused when NODE_ENV=production.
 */
export class MockAuthProvider implements AuthProvider {
  readonly kind = 'mock' as const;

  constructor(
    private readonly store: DataStore,
    private readonly clock: Clock,
    private readonly ids: IdGen,
    private readonly secret: string,
    private readonly ttlSeconds: number,
  ) {}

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
        password_hash: await hashPassword(input.password),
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

  async signIn(identifier: string, password: string, tokenVersion?: (identity: Identity) => Promise<number>): Promise<IssuedToken> {
    const row = await this.lookup(identifier);
    // Same error for unknown identifier and wrong password (no account enumeration).
    if (!row || !(await verifyPassword(password, row.password_hash))) {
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
