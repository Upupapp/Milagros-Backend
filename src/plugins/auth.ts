import type { FastifyInstance, FastifyRequest } from 'fastify';
import { C, type ResidentAccountRow, type UserRow } from '../data/collections.ts';
import { AppError } from '../lib/errors.ts';
import { AuthError, type Identity } from '../ports/auth.ts';
import { hasCapability } from '../modules/identity/access-level.ts';
import type { Capability } from '../modules/reference/data.ts';

export interface AuthContext {
  identity: Identity;
  /** null when the identity exists but has not registered an account yet (Firebase-style sign-up). */
  user: UserRow | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** null = guest (no Authorization header). */
    auth: AuthContext | null;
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
    const header = req.headers.authorization;
    if (!header) return;
    const m = BEARER.exec(header);
    if (!m) throw new AppError(401, 'INVALID_TOKEN', 'Authorization must be "Bearer <token>"');
    const { auth, store } = app.deps;
    let verified;
    try {
      verified = await auth.verifyToken(m[1]!);
    } catch (err) {
      if (err instanceof AuthError) throw new AppError(401, err.code, err.message);
      throw err;
    }
    const user = await store.repo(C.users).findOne({ auth_uid: verified.identity.uid });
    if (user) {
      if (user.disabled_at) throw new AppError(401, 'ACCOUNT_DISABLED', 'This account is disabled');
      if (verified.tokenVersion !== user.token_version) throw new AppError(401, 'TOKEN_REVOKED', 'Token was revoked; sign in again');
    }
    req.auth = { identity: verified.identity, user };
  });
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
    throw new AppError(403, 'ACCOUNT_NOT_VERIFIED', `This needs a verified account (${cap})`, { capability: cap, status: ctx.account.status });
  }
  return ctx;
}
