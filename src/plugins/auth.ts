import type { FastifyInstance, FastifyRequest } from 'fastify';
import { C, type ResidentAccountRow, type UserRow } from '../data/collections.ts';
import { AppError, rethrowAuthError } from '../lib/errors.ts';
import type { Identity } from '../ports/auth.ts';
import { hasCapability } from '../modules/identity/access-level.ts';
import { isSessionRevoked, sessionKeyOf } from '../modules/identity/sessions.ts';
import type { Capability } from '../modules/reference/data.ts';

export interface AuthContext {
  identity: Identity;
  /** null when the identity exists but has not registered an account yet (Firebase-style sign-up). */
  user: UserRow | null;
  /** v1.1: the token's session (revocation key) and expiry; absent for contexts built outside the guard. */
  session?: { key: string | null; expiresAt: Date };
}

declare module 'fastify' {
  interface FastifyRequest {
    /** null = guest (no Authorization header). */
    auth: AuthContext | null;
  }
  interface FastifyContextConfig {
    /**
     * v1.1: on this route a bad, expired or revoked token makes the caller a guest instead of a 401 (sign-in,
     * refresh, sign-out, unregistering a device: things a client must be able to do with a stale token).
     */
    lenientAuth?: boolean;
    /** Enabled Firebase registration proves its owner from the submitted password, not a prior session. */
    onboardingRegistration?: boolean;
    /** Works while the Super Admin looks at the portal as someone else, which is to look only (choosing another person). */
    viewAs?: boolean;
    /** Open to staff who still use the one-time password the Super Admin read out: only choosing their own. */
    temporaryPassword?: boolean;
  }
}

const BEARER = /^Bearer\s+(\S+)$/i;

/**
 * Bearer → Identity (via the AuthProvider port) → user. A missing header is a guest; a bad, expired or revoked
 * token is always 401, never silently downgraded to guest.
 */
export function registerAuth(app: FastifyInstance): void {
  app.decorateRequest('auth', null);
  app.addHook('onRequest', async (req) => {
    if (app.deps.onboarding && req.routeOptions.config.onboardingRegistration) return;
    const header = req.headers.authorization;
    if (!header) return;
    try {
      req.auth = await authenticate(app, header);
      const { temporaryPassword, lenientAuth } = req.routeOptions.config;
      if (req.auth.user?.temp_password_until && !temporaryPassword && !lenientAuth)
        throw new AppError(403, 'PASSWORD_CHANGE_REQUIRED', 'Choose your own password first.');
    } catch (err) {
      if (req.routeOptions.config.lenientAuth && err instanceof AppError && err.statusCode === 401) return;
      throw err;
    }
  });
  // BE-11: a route that needs a token answers a guest 401 before its body, query or params are validated (was 400 for
  // a guest with a bad body). Routes open to guests (`security` with `{}`), lenient ones and onboarding are unchanged.
  app.addHook('preValidation', async (req) => {
    if (req.auth || req.routeOptions.config.lenientAuth || req.routeOptions.config.onboardingRegistration) return;
    if (bearerRequired(req.routeOptions.schema?.security)) throw new AppError(401, 'UNAUTHORIZED', 'Sign in required');
  });
}

/** The route's OpenAPI security needs the bearer token: every alternative names `bearerAuth` (none is `{}`). */
function bearerRequired(security: unknown): boolean {
  return Array.isArray(security) && security.length > 0 && security.every((s) => !!s && typeof s === 'object' && 'bearerAuth' in s);
}

async function authenticate(app: FastifyInstance, header: string): Promise<AuthContext> {
  const m = BEARER.exec(header);
  if (!m) throw new AppError(401, 'INVALID_TOKEN', 'Authorization must be "Bearer <token>"');
  const { auth, store } = app.deps;
  let verified;
  try {
    verified = await auth.verifyToken(m[1]!);
  } catch (err) {
    rethrowAuthError(err, 401);
  }
  const key = sessionKeyOf(verified);
  // Both checked on every request; read at once (they are independent), then checked in the same order (11 Dec 2026).
  const [revoked, user] = await Promise.all([
    key ? isSessionRevoked(store, key) : false,
    store.repo(C.users).findOne({ auth_uid: verified.identity.uid }),
  ]);
  if (revoked) throw new AppError(401, 'SESSION_REVOKED', 'This session was signed out; sign in again');
  if (user) {
    if (user.disabled_at) throw new AppError(401, 'ACCOUNT_DISABLED', 'This account is disabled');
    if (verified.tokenVersion !== user.token_version) throw new AppError(401, 'TOKEN_REVOKED', 'Token was revoked; sign in again');
  }
  return { identity: verified.identity, user, session: { key, expiresAt: verified.expiresAt } };
}

export function requireUser(req: FastifyRequest): UserRow {
  if (!req.auth) throw new AppError(401, 'UNAUTHORIZED', 'Sign in required');
  if (!req.auth.user) throw new AppError(403, 'NOT_REGISTERED', 'Finish registration first (POST /api/v1/citizen/register)');
  return req.auth.user;
}

export async function requireCitizen(req: FastifyRequest): Promise<{ user: UserRow; account: ResidentAccountRow }> {
  const user = requireUser(req);
  if (user.kind !== 'citizen') throw new AppError(403, 'CITIZEN_ONLY', 'This route is for resident accounts');
  const account = await req.server.deps.store.repo(C.residentAccounts).findOne({ user_id: user.id });
  if (!account) throw new AppError(403, 'NOT_REGISTERED', 'No resident account for this user');
  if (account.blocked) throw new AppError(403, 'ACCOUNT_BLOCKED', 'This resident account is blocked');
  return { user, account };
}

/** Enforces a §4a capability on a citizen route (e.g. Dokyu needs Verified → 403 ACCOUNT_NOT_VERIFIED). */
export async function requireCapability(req: FastifyRequest, cap: Capability) {
  const ctx = await requireCitizen(req);
  if (!hasCapability(ctx.account.status, cap)) {
    throw new AppError(403, 'ACCOUNT_NOT_VERIFIED', `This needs a verified account (${cap})`, {
      capability: cap,
      status: ctx.account.status,
    });
  }
  return ctx;
}
