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
  /** null for identities created by phone OTP (no password). */
  password: string | null;
  displayName: string;
}

export interface IssuedToken {
  token: string;
  expiresAt: Date;
  identity: Identity;
}

/** A pending phone OTP. `devCode` is set only by the mock provider (never by a real one). */
export interface OtpChallenge {
  challengeId: string;
  phone: string;
  expiresAt: Date;
  devCode: string | null;
}

/**
 * Sign-in methods a provider supports. Neutral on purpose (Aryhan, 4 Oct 2026): email/mobile + password and phone OTP
 * are both first-class. With Firebase the client SDK runs either flow and the backend only verifies the ID token;
 * the mock runs them server-side behind the same interface.
 */
export interface AuthMethods {
  password: boolean;
  phoneOtp: boolean;
}

export type TokenVersionLookup = (identity: Identity) => Promise<number>;

export interface AuthProvider {
  readonly kind: 'mock' | 'none';
  readonly methods: AuthMethods;
  /** Mock only: send (log) a one-time code to a PH mobile number. */
  startPhoneOtp(phone: string): Promise<OtpChallenge>;
  /** Mock only: check the code; creates the identity on first use of a number (as Firebase phone auth does). */
  verifyPhoneOtp(challengeId: string, code: string, tokenVersion?: TokenVersionLookup): Promise<IssuedToken & { created: boolean }>;
  /** Bearer token → identity. Throws AuthError (INVALID_TOKEN / TOKEN_EXPIRED). */
  verifyToken(token: string): Promise<VerifiedToken>;
  /** Mock only: create a sign-in identity (with Firebase the client SDK does this). Joins the caller's unit of work. */
  createIdentity(input: NewIdentity): Promise<Identity>;
  /** Mock only: email-or-mobile + password → token. */
  signIn(identifier: string, password: string, tokenVersion?: TokenVersionLookup): Promise<IssuedToken>;
  /** Mock only: mint a token for an existing identity (after register). */
  issueToken(identity: Identity, tokenVersion: number): Promise<IssuedToken>;
  findIdentity(identifier: string): Promise<Identity | null>;
}

export type AuthErrorCode =
  | 'INVALID_TOKEN'
  | 'TOKEN_EXPIRED'
  | 'INVALID_CREDENTIALS'
  | 'IDENTITY_EXISTS'
  | 'NOT_SUPPORTED'
  | 'INVALID_PHONE'
  | 'OTP_INVALID'
  | 'OTP_EXPIRED'
  | 'OTP_TOO_MANY_ATTEMPTS';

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

/** The password the mock auth adapter gives every demo identity (dev and tests only; never a real credential). */
export const DEMO_PASSWORD = 'demo';
