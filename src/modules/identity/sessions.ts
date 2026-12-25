import { C, type UserRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { Identity, VerifiedToken } from '../../ports/auth.ts';
import type { DataStore, RepositoryFactory } from '../../ports/repository.ts';
import type { AuthProvider } from '../../ports/auth.ts';
import type { Clock } from '../../ports/clock.ts';

/**
 * Sign-in sessions (v1.1), provider-neutral.
 * - One session: `revokeSession` lists its key in `auth_revocations` (the auth guard refuses its tokens), asks the
 *   provider to kill its refresh tokens, and drops the devices it registered.
 * - Every session of a user (sign out everywhere, disable, removal, account closure): `revokeAllSessions` bumps
 *   `users.token_version` (every token and refresh token issued so far stops working) and drops all their devices.
 */

/** The revocation key of a token: its session id, else `jti:<token id>` for tokens minted before v1.1. */
export function sessionKeyOf(v: Pick<VerifiedToken, 'sessionId' | 'tokenId'>): string | null {
  return v.sessionId ?? (v.tokenId ? `jti:${v.tokenId}` : null);
}

export async function isSessionRevoked(store: RepositoryFactory, key: string): Promise<boolean> {
  return (await store.repo(C.authRevocations).get(key)) !== null;
}

const FALLBACK_KEEP_MS = 31 * 86_400_000;

export async function revokeSession(
  deps: { store: DataStore; auth: AuthProvider; clock: Clock },
  key: string,
  authUid: string | null,
  reason: 'sign_out' | 'refresh_reuse' | 'password_change',
  keepUntil?: Date,
): Promise<{ devices_removed: number }> {
  const expires_at = (keepUntil ?? new Date(deps.clock.now().getTime() + FALLBACK_KEEP_MS)).toISOString();
  const removed = await deps.store.run(async (tx) => {
    const list = tx.repo(C.authRevocations);
    if (!(await list.get(key))) await list.insert({ id: key, auth_uid: authUid, reason, expires_at });
    const devices = tx.repo(C.devices);
    const mine = await devices.all({ session_id: key });
    for (const d of mine) await devices.delete(d.id);
    return mine.length;
  });
  if (!key.startsWith('jti:')) await deps.auth.revokeSession(key);
  return { devices_removed: removed };
}

/** Joins the caller's unit of work. `patch` rides on the same user update (e.g. `disabled_at`). */
export async function revokeAllSessions(tx: RepositoryFactory, user: UserRow, patch: Partial<UserRow> = {}): Promise<UserRow> {
  const saved = await tx.repo(C.users).update(user.id, { ...patch, token_version: user.token_version + 1 });
  const devices = tx.repo(C.devices);
  for (const d of await devices.all({ user_id: user.id })) await devices.delete(d.id);
  return saved;
}

/** Token-version lookup for the provider: current `users.token_version`; a disabled account cannot get a token. */
export function tokenVersionLookup(store: RepositoryFactory) {
  return async (identity: Identity): Promise<number> => {
    const u = await store.repo(C.users).findOne({ auth_uid: identity.uid });
    if (u?.disabled_at) throw new AppError(401, 'ACCOUNT_DISABLED', 'This account is disabled');
    return u?.token_version ?? 0;
  };
}

/** Spent or revoked refresh tokens are kept this long so a replay still answers REFRESH_REUSED / REFRESH_REVOKED. */
const SPENT_REFRESH_KEEP_MS = 7 * 86_400_000;

interface SessionSweepResult {
  at: string;
  revocations_pruned: number;
  refresh_tokens_pruned: number;
}

/**
 * v1.1.1: daily job `auth.sessions.sweep`. A revocation row can go once no token of that session can still be
 * presented: past its own `expires_at` and past `created_at + AUTH_TOKEN_TTL_S` (every access token of the session
 * was minted before the revocation, and refresh is refused for a revoked session). Refresh tokens: see
 * AuthProvider.pruneRefreshTokens. The last run is kept in system setting `auth_sessions_sweep`.
 */
export async function sweepSessions(
  deps: { store: DataStore; auth: AuthProvider; clock: Clock },
  accessTtlSeconds: number,
): Promise<SessionSweepResult> {
  const now = deps.clock.now();
  const nowMs = now.getTime();
  const revocations_pruned = await deps.store.run(async (tx) => {
    const list = tx.repo(C.authRevocations);
    let n = 0;
    for (const r of await list.all()) {
      const until = Math.max(Date.parse(r.expires_at), Date.parse(r.created_at) + accessTtlSeconds * 1000);
      if (until <= nowMs) {
        await list.delete(r.id);
        n++;
      }
    }
    return n;
  });
  const refresh_tokens_pruned = await deps.auth.pruneRefreshTokens(now, new Date(nowMs - SPENT_REFRESH_KEEP_MS));
  const result = { at: now.toISOString(), revocations_pruned, refresh_tokens_pruned };
  await deps.store.run(async (tx) => {
    const cur = await tx.repo(C.systemSettings).findOne({ key: 'auth_sessions_sweep' });
    if (cur) await tx.repo(C.systemSettings).update(cur.id, { value: result });
    else await tx.repo(C.systemSettings).insert({ key: 'auth_sessions_sweep', value: result });
  });
  return result;
}
