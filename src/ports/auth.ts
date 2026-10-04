/**
 * Authentication port. MockAuthProvider implements it now; FirebaseAuthProvider (Admin SDK token verification)
 * replaces it in the infrastructure phase (L2) with no route changes: same Bearer header, same /auth/me.
 * Roles and grants live in our own data either way; the provider only says who the caller is.
 */
export interface Identity {
  /** Provider user id (Firebase uid later). Stored as users.auth_uid. */
  uid: string;
  email: string | null;
  phone: string | null;
}

export interface VerifiedToken {
  identity: Identity;
  /** Token version claim; a mismatch with users.token_version means the token was revoked. */
  tokenVersion: number;
  expiresAt: Date;
}

export interface NewIdentity {
  email: string | null;
  phone: string | null;
  password: string;
  displayName: string;
}

export interface IssuedToken {
  token: string;
  expiresAt: Date;
  identity: Identity;
}

export interface AuthProvider {
  readonly kind: 'mock' | 'none';
  /** Bearer token → identity. Throws AuthError (INVALID_TOKEN / TOKEN_EXPIRED). */
  verifyToken(token: string): Promise<VerifiedToken>;
  /** Mock only: create a sign-in identity (with Firebase the client SDK does this). Joins the caller's unit of work. */
  createIdentity(input: NewIdentity): Promise<Identity>;
  /** Mock only: email-or-mobile + password → token. */
  signIn(identifier: string, password: string, tokenVersion?: (identity: Identity) => Promise<number>): Promise<IssuedToken>;
  /** Mock only: mint a token for an existing identity (after register). */
  issueToken(identity: Identity, tokenVersion: number): Promise<IssuedToken>;
  findIdentity(identifier: string): Promise<Identity | null>;
}

export type AuthErrorCode = 'INVALID_TOKEN' | 'TOKEN_EXPIRED' | 'INVALID_CREDENTIALS' | 'IDENTITY_EXISTS' | 'NOT_SUPPORTED';

export class AuthError extends Error {
  constructor(
    public readonly code: AuthErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

/** `0919 000 9002`, `+63 919 000 9002`, `639190009002` → `09190009002`. Returns null if not a PH mobile number. */
export function normalizeMobile(input: string): string | null {
  const digits = input.replace(/[\s\-().]/g, '');
  const m = /^(?:\+?63|0)?(9\d{9})$/.exec(digits);
  return m ? `0${m[1]}` : null;
}

export function normalizeEmail(input: string): string {
  return input.trim().toLowerCase();
}
