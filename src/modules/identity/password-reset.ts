import { createHmac, randomBytes, randomInt } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { Config } from '../../config/env.ts';
import type { Deps } from '../../container.ts';
import { C, type UserRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { JwtError, signJwt, verifyJwt } from '../../lib/jwt.ts';
import { AuthError, normalizeEmail } from '../../ports/auth.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { appendAudit } from '../audit/audit.ts';
import { findTarget } from '../access/admin.ts';
import { requireStaff } from '../access/service.ts';
import { revokeAllSessions } from './sessions.ts';
import { CODE_TTL_S, codeChallenge, maskEmail, openCodeChallenge, provedMobile, RESEND_WAIT_S } from './signup-contact.ts';

/**
 * A forgotten password, and the first password of a staff member (decided 26 Dec 2026).
 * - **Residents** prove their email, or the mobile number they verified, with the same codes as at sign-up, and get a pass
 *   (`reset_token`) that sets one new password.
 * - **Staff** get a link by email from the Super Admin, or, without a mailbox, a one-time password the Super Admin reads out
 *   once: with it they can do nothing but choose their own password (plugins/auth.ts).
 *
 * A pass or link names the user's `token_version`. Setting a password signs out every session, which raises it, so each works
 * once and a new password ends the ones that were sent before. Nobody is told whether an email has an account. Passwords,
 * codes, passes and links never reach the audit log or the server log.
 */
export const RESET_TTL_S = 15 * 60;
export const LINK_TTL_S = 24 * 3600;
export const ONE_TIME_TTL_MS = 24 * 3600 * 1000;

const keyOf = (deps: Deps) => createHmac('sha256', deps.secrets.filesUrl).update('password-reset-v1').digest('base64url');
const nowS = (deps: Deps) => Math.floor(deps.clock.now().getTime() / 1000);
const isoAt = (s: number) => new Date(s * 1000).toISOString();

function needReset(deps: Deps) {
  if (!deps.auth.methods.passwordReset)
    throw new AppError(501, 'NOT_SUPPORTED', 'A forgotten password can’t be changed here yet. Ask the municipal hall for help.');
}
const pass = (deps: Deps, user: UserRow, kind: 'resident' | 'staff', ttl: number) => {
  const now = nowS(deps);
  return {
    token: signJwt({ sub: 'password-reset', k: kind, u: user.id, tv: user.token_version, iat: now, exp: now + ttl }, keyOf(deps)),
    expires_at: isoAt(now + ttl),
  };
};

/** The user as saved now: a resident who signed up through the cloud register is read from there first, as at sign-in. */
async function fresh(deps: Deps, user: UserRow | null): Promise<UserRow | null> {
  if (user?.record_authority !== 'firestore_onboarding_v1' || !deps.onboarding) return user;
  await deps.onboarding.refresh(user.auth_uid);
  return deps.store.repo(C.users).get(user.id);
}
/** A resident account that can still sign in. Staff ask the Super Admin. */
const canReset = (user: UserRow | null): user is UserRow => !!user && user.kind === 'citizen' && !user.disabled_at;

/** POST /auth/password-reset/email-code: the same answer whether or not the email has an account. */
export async function startResetCode(req: FastifyRequest, config: Config, rawEmail: string) {
  const { deps } = req.server;
  needReset(deps);
  const email = normalizeEmail(rawEmail);
  if (!email) throw new AppError(400, 'VALIDATION_FAILED', 'Enter a valid email address.');
  if (deps.mail.kind === 'none') throw new AppError(501, 'NOT_SUPPORTED', 'Email codes are not available yet. Use your mobile number.');
  const { challenge_id, code, nonce, sent, expires_at } = codeChallenge(deps, 'reset', email);
  sent();
  const known = canReset(await deps.store.repo(C.users).findOne({ email }));
  // Not awaited: the time an email takes would tell that the account exists.
  if (known)
    void deps.mail
      .send(`reset-${nonce}`, { to: email, ...codeMail(code) })
      .catch((err: unknown) => req.log.error({ err }, 'the password code could not be emailed'));
  return {
    challenge_id,
    sent_to: maskEmail(email),
    expires_at,
    resend_after_s: RESEND_WAIT_S,
    dev_code: known && deps.mail.kind === 'log' && config.NODE_ENV !== 'production' ? code : null,
  };
}

/** POST /auth/password-reset/email-code/verify. */
export async function verifyResetCode(deps: Deps, challengeId: string, code: string) {
  needReset(deps);
  const email = openCodeChallenge(deps, 'reset', challengeId, code);
  const user = await fresh(deps, await deps.store.repo(C.users).findOne({ email }));
  if (!canReset(user)) throw new AppError(400, 'CODE_INVALID', 'That code is not right. Check the email and try again.');
  const { token, expires_at } = pass(deps, user, 'resident', RESET_TTL_S);
  return { reset_token: token, expires_at };
}

/** POST /auth/password-reset/phone. Whoever holds the number may hear that no account has it verified. */
export async function resetByPhone(deps: Deps, phoneToken: string, rawMobile: string) {
  needReset(deps);
  const mobile = await provedMobile(deps, phoneToken, rawMobile);
  const accounts = (await deps.store.repo(C.residentAccounts).all({ mobile })).filter((a) => a.mobile_verified_at && a.user_id);
  const users = (await Promise.all(accounts.map(async (a) => fresh(deps, await deps.store.repo(C.users).get(a.user_id!))))).filter(
    canReset,
  );
  if (users.length !== 1)
    throw new AppError(404, 'NO_ACCOUNT_FOR_NUMBER', 'No account has this number verified. Use the email of your account instead.');
  const { token, expires_at } = pass(deps, users[0]!, 'resident', RESET_TTL_S);
  return { reset_token: token, expires_at };
}

const USED = 'This link or code was already used, or a newer password was set. Ask for a new one.';
async function openPass(deps: Deps, token: string): Promise<{ user: UserRow; kind: 'resident' | 'staff' }> {
  let claims: Record<string, unknown>;
  try {
    claims = verifyJwt(token, keyOf(deps), nowS(deps));
  } catch (err) {
    if (err instanceof JwtError && err.reason === 'expired')
      throw new AppError(400, 'RESET_EXPIRED', 'This took too long, so it no longer works. Ask for a new one.');
    throw new AppError(400, 'RESET_INVALID', 'This link is not complete. Open it again from the email, or ask for a new one.');
  }
  const user = claims['sub'] === 'password-reset' ? await fresh(deps, await deps.store.repo(C.users).get(String(claims['u']))) : null;
  if (!user || user.disabled_at) throw new AppError(400, 'RESET_INVALID', 'This link no longer works. Ask for a new one.');
  if (user.token_version !== claims['tv']) throw new AppError(400, 'RESET_USED', USED);
  return { user, kind: claims['k'] === 'staff' ? 'staff' : 'resident' };
}

/** Sets the password and signs out every session, in one place for all three ways. */
async function setPassword(
  req: FastifyRequest,
  user: UserRow,
  password: string,
  action: string,
  tempUntil: string | null,
  path = '/new_password',
) {
  const { deps } = req.server;
  // First the sessions: that spends the pass, so two presses can't both go on to set a password.
  const stamped = await deps.store.run(async (tx) => {
    const current = await tx.repo(C.users).require(user.id);
    if (current.token_version !== user.token_version) throw new AppError(400, 'RESET_USED', USED);
    return revokeAllSessions(tx, current);
  });
  try {
    await deps.auth.setPassword(user.auth_uid, password);
  } catch (err) {
    // The password is still the old one: the pass works again, and so do the sessions.
    await deps.store.run(async (tx) => {
      await tx.repo(C.users).update(user.id, { token_version: user.token_version }, stamped.version);
    });
    if (err instanceof AuthError && err.code === 'WEAK_PASSWORD')
      throw new AppError(400, 'VALIDATION_FAILED', err.message, [{ path, message: err.message }]);
    if (err instanceof AuthError && err.code === 'NOT_SUPPORTED') throw new AppError(501, 'NOT_SUPPORTED', err.message);
    throw err;
  }
  await deps.store.run(async (tx) => {
    if (user.kind === 'staff') await tx.repo(C.users).update(user.id, { temp_password_until: tempUntil });
    await appendAudit(tx, req, {
      action,
      entity: user.kind === 'staff' ? 'staff_user' : 'resident',
      entity_id: await entityId(tx, user),
      after: {},
    });
  });
}
async function entityId(tx: RepositoryFactory, user: UserRow) {
  if (user.kind === 'staff') return user.person_id ?? user.id;
  return (await tx.repo(C.residentAccounts).findOne({ user_id: user.id }))?.id ?? user.id;
}

/** POST /auth/password-reset: the new password, with a resident's pass or a staff member's link. */
export async function finishReset(req: FastifyRequest, token: string, password: string) {
  needReset(req.server.deps);
  const { user, kind } = await openPass(req.server.deps, token);
  await setPassword(req, user, password, kind === 'staff' ? 'staff_user.password_set' : 'resident.password_reset', null);
  return { changed: true as const, account: kind };
}

/** Only the Super Admin, as themselves, and never for their own account or one that is turned off. */
async function target(req: FastifyRequest, id: string) {
  const ctx = await requireStaff(req);
  if (ctx.viewingAs) throw new AppError(403, 'VIEW_AS_FORBIDDEN', 'Stop viewing as another person first.');
  if (!ctx.actor.superAdmin) throw new AppError(403, 'SUPER_ADMIN_ONLY', 'Only the Super Admin can give someone a new password.');
  needReset(req.server.deps);
  const t = await findTarget(req.server.deps.store, id);
  if (t.profile.person_id === ctx.actor.id) throw new AppError(403, 'SELF_EDIT', 'Change your own password in My account.');
  if (t.user.disabled_at) throw new AppError(409, 'ACCOUNT_OFF', 'This account is turned off. Turn it on first.');
  return { ctx, t };
}

/** Addresses that can never receive an email (RFC 2606): sample accounts, and staff without a mailbox. */
const noMailbox = (email: string | null) => !email || /@(.+\.)?(invalid|test|example|localhost)$/i.test(email);

/** POST /staff/users/:id/password-link. */
export async function sendStaffLink(req: FastifyRequest, config: Config, id: string) {
  const { deps } = req.server;
  const { t } = await target(req, id);
  if (deps.mail.kind === 'none' || !config.PORTAL_URL)
    throw new AppError(501, 'NOT_SUPPORTED', 'This server can’t send emails yet. Give a one-time password instead.');
  if (noMailbox(t.user.email) && deps.mail.kind !== 'log')
    throw new AppError(409, 'NO_MAILBOX', 'This account has no email that can receive a message. Give a one-time password instead.');
  const { token, expires_at } = pass(deps, t.user, 'staff', LINK_TTL_S);
  // After the #, so the link's secret part is never sent to, or written down by, the server that shows the page.
  const link = `${config.PORTAL_URL}/set-password#t=${token}`;
  try {
    await deps.mail.send(`staff-link-${randomBytes(12).toString('base64url')}`, {
      to: t.user.email!,
      ...linkMail(t.profile.display_name, link),
    });
  } catch {
    throw new AppError(503, 'MAIL_UNAVAILABLE', 'The email could not be sent. Try again, or give a one-time password.');
  }
  await deps.store.run((tx) =>
    appendAudit(tx, req, {
      action: 'staff_user.password_link',
      entity: 'staff_user',
      entity_id: t.profile.person_id,
      after: { expires_at },
    }),
  );
  return { sent_to: maskEmail(t.user.email!), expires_at };
}

/** Easy to read out and to type: no 0/O, 1/l/I. Ends in the capital, small letter and digit the rule asks for. */
const LETTERS = 'abcdefghjkmnpqrstuvwxyz',
  DIGITS = '23456789';
const pick = (from: string, n: number) => Array.from({ length: n }, () => from[randomInt(0, from.length)]).join('');
export const oneTimePassword = () => `${pick(LETTERS, 1).toUpperCase()}${pick(LETTERS, 3)}-${pick(DIGITS, 4)}-${pick(LETTERS, 4)}`;

/** POST /staff/users/:id/one-time-password: shown once; it only opens the page where they choose their own. */
export async function giveOneTimePassword(req: FastifyRequest, id: string) {
  const { deps } = req.server;
  const { t } = await target(req, id);
  if (t.profile.super_admin)
    throw new AppError(409, 'SUPER_ADMIN_LINK_ONLY', 'A Super Admin gets a link by email, never a password that someone else has seen.');
  const password = oneTimePassword();
  const until = new Date(deps.clock.now().getTime() + ONE_TIME_TTL_MS).toISOString();
  await setPassword(req, t.user, password, 'staff_user.one_time_password', until);
  return { password, expires_at: until };
}

const box = (inner: string) =>
  `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#1f2937;line-height:1.5">${inner}</div>`;
const escape = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
function codeMail(code: string) {
  const minutes = CODE_TTL_S / 60,
    ignore = 'If you did not ask for this, ignore this email: your password stays as it is. Never share this code with anyone.';
  return {
    subject: `${code} is your Milagros code for a new password`,
    text: `Your Milagros, Masbate code for a new password is ${code}.\n\nEnter it in the app. It expires in ${minutes} minutes.\n\n${ignore}`,
    html: box(
      `<p>Your Milagros, Masbate code for a new password is:</p>` +
        `<p style="font-size:28px;font-weight:bold;letter-spacing:6px;margin:12px 0">${code}</p>` +
        `<p>Enter it in the app. It expires in ${minutes} minutes.</p><p style="color:#6b7280">${ignore}</p>`,
    ),
  };
}
function linkMail(name: string, link: string) {
  const how = 'The link works once, for 24 hours. If it no longer works, ask the Super Admin for a new one.',
    ignore = 'If you do not work at the Municipality of Milagros, ignore this email.';
  return {
    subject: 'Choose your password for the Milagros admin portal',
    text: `Hello ${name},\n\nChoose your password for the Milagros admin portal:\n${link}\n\n${how}\n\n${ignore}`,
    html: box(
      `<p>Hello ${escape(name)},</p><p>Choose your password for the Milagros admin portal:</p>` +
        `<p style="margin:16px 0"><a href="${escape(link)}">Choose my password</a></p><p>${how}</p><p style="color:#6b7280">${ignore}</p>`,
    ),
  };
}
