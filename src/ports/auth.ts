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
  /**
   * The sign-in session this token belongs to (v1.1). Survives refreshes; revoking it signs out that device only.
   * Mock: the `sid` claim. Firebase (later): `${uid}:${auth_time}` (auth_time is fixed per sign-in, kept across refreshes).
   * null for tokens minted before v1.1; those are revoked by `tokenId` instead.
   */
  sessionId: string | null;
  /** Unique id of this token (`jti`), or null if the provider has none. */
  tokenId: string | null;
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
  /** v1.1: opaque, single-use refresh token for POST /auth/refresh (null if the provider refreshes on the client). */
  refreshToken: string | null;
  refreshExpiresAt: Date | null;
  sessionId: string | null;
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
  /** W11: a signed-in staff member can change their own password here (POST /staff/me/password). */
  passwordChange: boolean;
  /** `setPassword` works: a forgotten password (POST /auth/password-reset) and a staff member's first one (26 Dec 2026). */
  passwordReset: boolean;
  /** `createIdentity` works, so POST /staff/users can make a new staff sign-in. False: they are made outside the portal. */
  staffAccounts: boolean;
}

export interface PasswordChanged {
  /** This identity's other live sessions, for the caller to revoke. */
  otherSessionIds: string[];
  /** The calling session still works. */
  sessionKept: boolean;
  /** Why it does not, when the provider could not keep it (for the server log). */
  sessionError?: unknown;
}
export interface PasswordChange {
  uid: string;
  /** The sign-in email the provider knows this identity by. */
  email: string | null;
  currentPassword: string;
  newPassword: string;
  /** The session making the change, which stays signed in. */
  sessionId: string | null;
}

export type TokenVersionLookup = (identity: Identity) => Promise<number>;

export interface AuthProvider {
  readonly kind: 'mock' | 'none' | 'firebase';
  readonly methods: AuthMethods;
  /** Mock only: send (log) a one-time code to a PH mobile number. */
  startPhoneOtp(phone: string): Promise<OtpChallenge>;
  /** Mock only: check the code; creates the identity on first use of a number (as Firebase phone auth does). */
  verifyPhoneOtp(challengeId: string, code: string, tokenVersion?: TokenVersionLookup): Promise<IssuedToken & { created: boolean }>;
  /** Bearer token → identity. Throws AuthError (INVALID_TOKEN / TOKEN_EXPIRED / ACCOUNT_DISABLED). */
  verifyToken(token: string): Promise<VerifiedToken>;
  /** Mock only: create a sign-in identity (with Firebase the client SDK does this). Joins the caller's unit of work. */
  createIdentity(input: NewIdentity): Promise<Identity>;
  /** Mock only: email-or-mobile + password → token. */
  signIn(identifier: string, password: string, tokenVersion?: TokenVersionLookup): Promise<IssuedToken>;
  /** Mock only: mint a token for an existing identity (after register). */
  issueToken(identity: Identity, tokenVersion: number): Promise<IssuedToken>;
  findIdentity(identifier: string): Promise<Identity | null>;
  /**
   * v1.1: exchange a refresh token for a new access token in the same session. The mock rotates: the presented
   * refresh token is spent and a new one returned; presenting a spent one again is treated as theft (REFRESH_REUSED,
   * with `sessionId` on the error so the caller can revoke that session). Firebase later: securetoken exchange.
   */
  refresh(refreshToken: string, tokenVersion?: TokenVersionLookup): Promise<IssuedToken>;
  /** v1.1: the session a refresh token belongs to, if the token is known and unexpired (sign-out without a valid access token). */
  sessionOfRefreshToken(refreshToken: string): Promise<{ sessionId: string; identity: Identity } | null>;
  /** v1.1: make the session's refresh tokens unusable (the app also denylists its access tokens). Firebase later: revokeRefreshTokens(uid). */
  revokeSession(sessionId: string): Promise<void>;
  /**
   * v1.1.1 (daily `auth.sessions.sweep`): delete stored refresh tokens that can no longer matter: expired ones, and
   * spent or revoked ones older than `spentBefore` (kept until then so reuse detection still answers REFRESH_REUSED).
   * Returns how many were removed. Firebase later: nothing is stored locally, so 0.
   */
  pruneRefreshTokens(now: Date, spentBefore: Date): Promise<number>;
  /**
   * BE-23: a token that proves the holder just verified a phone number with a one-time code, for
   * POST /citizen/profile/mobile/verified. Firebase: an ID token from phone sign-in, checked with the Admin SDK; its
   * `phone_number` claim is the number. Mock: a token from POST /auth/sign-in with `method: "otp"`, which carries a
   * `phone_number` claim. `phone` is null when the token is valid but carries no verified number. A token issued more
   * than PHONE_PROOF_MAX_AGE_S ago is refused (TOKEN_EXPIRED). Throws AuthError (INVALID_TOKEN, TOKEN_EXPIRED,
   * NOT_SUPPORTED).
   */
  verifyPhoneProof(token: string): Promise<PhoneProof>;
  /**
   * W11: checks the current password, then sets the new one. Throws AuthError: INVALID_CREDENTIALS (the current password
   * is wrong; nothing changed), WEAK_PASSWORD (the provider refused the new one), NOT_SUPPORTED.
   */
  changePassword(input: PasswordChange): Promise<PasswordChanged>;
  /**
   * Sets a password without the current one: the caller has checked who asks (a code, a link, or the Super Admin), and ends
   * the sessions itself. Throws AuthError: WEAK_PASSWORD, INVALID_TOKEN (no such identity), NOT_SUPPORTED.
   */
  setPassword(uid: string, newPassword: string): Promise<void>;
}

/** BE-23: what a phone proof says. `phone` is as the provider gives it (`+639…` from Firebase, `09…` from the mock). */
export interface PhoneProof {
  phone: string | null;
}

/** BE-23: a phone proof must be fresh: the code was entered at most this long ago. */
export const PHONE_PROOF_MAX_AGE_S = 600;

type AuthErrorCode =
  | 'INVALID_TOKEN'
  | 'TOKEN_EXPIRED'
  | 'INVALID_CREDENTIALS'
  | 'ACCOUNT_DISABLED'
  | 'IDENTITY_EXISTS'
  | 'WEAK_PASSWORD'
  | 'NOT_SUPPORTED'
  | 'INVALID_PHONE'
  | 'OTP_INVALID'
  | 'OTP_EXPIRED'
  | 'OTP_TOO_MANY_ATTEMPTS'
  | 'REFRESH_INVALID'
  | 'REFRESH_EXPIRED'
  | 'REFRESH_REUSED'
  | 'REFRESH_REVOKED';

export class AuthError extends Error {
  constructor(
    public readonly code: AuthErrorCode,
    message: string,
    /** Set on REFRESH_REUSED: the session the stolen token belongs to. */
    public readonly sessionId: string | null = null,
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
