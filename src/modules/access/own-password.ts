import type { FastifyRequest } from 'fastify';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { AuthError } from '../../ports/auth.ts';
import { appendAudit } from '../audit/audit.ts';
import { revokeSession } from '../identity/sessions.ts';
import { requireStaff } from './service.ts';

/**
 * W11: a signed-in staff member changes their own password (any role; no permission needed). The provider checks the
 * current password itself, so a borrowed session is not enough. Every other session of theirs is then signed out; this
 * one stays (`session_kept` false when the provider could not keep it: the portal then asks for a new sign-in).
 * The passwords, and anything about them, stay out of the audit row, the errors and the logs.
 */
export async function changeOwnPassword(req: FastifyRequest, body: { current_password: string; new_password: string }) {
  const { user, profile, viewingAs } = await requireStaff(req);
  const { deps } = req.server;
  const until = user.temp_password_until;
  if (until && until <= deps.clock.now().toISOString())
    throw new AppError(403, 'ONE_TIME_PASSWORD_EXPIRED', 'This one-time password no longer works. Ask the Super Admin for a new one.');
  if (viewingAs) throw new AppError(403, 'VIEW_AS_FORBIDDEN', 'You can change only your own password.');
  if (!deps.auth.methods.passwordChange) throw new AppError(501, 'NOT_SUPPORTED', 'Changing your password is not available on this server');
  if (body.new_password === body.current_password)
    throw new AppError(400, 'PASSWORD_SAME', 'Choose a password that is different from the current one.');
  const { identity, session } = req.auth!;
  let changed;
  try {
    changed = await deps.auth.changePassword({
      uid: identity.uid,
      email: identity.email,
      currentPassword: body.current_password,
      newPassword: body.new_password,
      sessionId: session?.key ?? null,
    });
  } catch (err) {
    // 400, not 401: the portal ends the session on a 401, and this session is fine.
    if (err instanceof AuthError && err.code === 'INVALID_CREDENTIALS')
      throw new AppError(400, 'CURRENT_PASSWORD_WRONG', 'The current password is not right.');
    if (err instanceof AuthError && err.code === 'WEAK_PASSWORD')
      throw new AppError(400, 'VALIDATION_FAILED', err.message, [{ path: '/new_password', message: err.message }]);
    if (err instanceof AuthError && err.code === 'NOT_SUPPORTED') throw new AppError(501, 'NOT_SUPPORTED', err.message);
    throw err;
  }
  for (const id of changed.otherSessionIds) await revokeSession(deps, id, user.auth_uid, 'password_change');
  if (!changed.sessionKept) req.log.warn({ err: changed.sessionError }, 'password changed, but this session could not be kept');
  const sessions_ended = changed.otherSessionIds.length;
  await deps.store.run(async (tx) => {
    if (until) await tx.repo(C.users).update(user.id, { temp_password_until: null });
    await appendAudit(tx, req, {
      action: 'staff_user.password_change',
      entity: 'staff_user',
      entity_id: profile.person_id,
      after: { sessions_ended },
    });
  });
  return { changed: true as const, sessions_ended, session_kept: changed.sessionKept };
}
