import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { Deps } from '../../container.ts';
import type { Config } from '../../config/env.ts';
import { AppError } from '../../lib/errors.ts';
import { JwtError, signJwt, verifyJwt } from '../../lib/jwt.ts';
import { AuthError, normalizeEmail, normalizeMobile } from '../../ports/auth.ts';

/**
 * Sign-up contact check (Kim, 15 Dec 2026). Before an account is made, the person proves the email OR the mobile
 * number they are registering:
 * - **Email:** POST /citizen/register/email-code sends a 6-digit code (MAIL_PROVIDER); /email-code/verify checks it.
 * - **Phone:** the app verifies the number with Firebase on the device and sends that ID token to
 *   /citizen/register/phone-proof (mock auth: the token of a code sign-in), checked with `auth.verifyPhoneProof`.
 * Either answers with a `contact_token`: a signed pass naming the channel and the checked value, valid for
 * CONTACT_TTL_S, which POST /citizen/register checks against the email or mobile in its body. The pass outlives the
 * Firebase token (10 minutes) on purpose: the resident verifies on the first sign-up step and submits several steps later.
 *
 * Codes are never stored: the challenge id is a signed token holding a keyed hash of the code. Wrong tries and resend
 * waits are kept in this process (one per server); a restart only means asking for a new code.
 */
export const CODE_TTL_S = 300;
export const RESEND_WAIT_S = 60;
export const MAX_TRIES = 5;
export const CONTACT_TTL_S = 3600;

type Channel = 'email' | 'phone';
interface State {
  tries: Map<string, number>;
  lastSent: Map<string, number>;
}
const states = new WeakMap<object, State>();
function stateOf(deps: Deps): State {
  let s = states.get(deps);
  if (!s) states.set(deps, (s = { tries: new Map(), lastSent: new Map() }));
  return s;
}

/** A key of its own for this feature, derived from the server's signing secret. */
const keyOf = (deps: Deps) => createHmac('sha256', deps.secrets.filesUrl).update('signup-contact-v1').digest('base64url');
const codeHash = (deps: Deps, nonce: string, code: string) =>
  createHmac('sha256', keyOf(deps)).update(`${nonce}:${code}`).digest('base64url');
const nowS = (deps: Deps) => Math.floor(deps.clock.now().getTime() / 1000);

function prune(map: Map<string, number>, before: number) {
  if (map.size < 5000) return;
  for (const [k, v] of map) if (v < before) map.delete(k);
}

/** Masks for display: `ma•••@gmail.com`. */
export function maskEmail(email: string): string {
  const at = email.indexOf('@');
  return at < 2 ? email : `${email.slice(0, 2)}•••${email.slice(at)}`;
}

function emailBody(code: string) {
  const minutes = CODE_TTL_S / 60;
  const text =
    `Your Milagros, Masbate sign-up code is ${code}.\n\n` +
    `Enter it in the app to confirm your email. It expires in ${minutes} minutes.\n\n` +
    `If you did not try to create an account, you can ignore this email. Never share this code with anyone.`;
  const html =
    `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#1f2937;line-height:1.5">` +
    `<p>Your Milagros, Masbate sign-up code is:</p>` +
    `<p style="font-size:28px;font-weight:bold;letter-spacing:6px;margin:12px 0">${code}</p>` +
    `<p>Enter it in the app to confirm your email. It expires in ${minutes} minutes.</p>` +
    `<p style="color:#6b7280">If you did not try to create an account, you can ignore this email. Never share this code with anyone.</p>` +
    `</div>`;
  return { subject: `${code} is your Milagros sign-up code`, text, html };
}

/** What a code is for: a code sent for one is never good for the other. */
type Purpose = 'signup' | 'reset';
const SUB: Record<Purpose, string> = { signup: 'signup-email-code', reset: 'reset-email-code' };

/** A new code for `email`, not sent yet; 429 CODE_RESEND_WAIT within a minute of the last one. */
export function codeChallenge(deps: Deps, purpose: Purpose, email: string) {
  const state = stateOf(deps),
    now = nowS(deps);
  const slot = `${purpose}:${email}`,
    last = state.lastSent.get(slot);
  if (last !== undefined && now - last < RESEND_WAIT_S) {
    const wait = RESEND_WAIT_S - (now - last);
    throw new AppError(429, 'CODE_RESEND_WAIT', `Wait ${wait} seconds before asking for a new code.`, { retry_after_s: wait });
  }
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const nonce = randomBytes(12).toString('base64url');
  const challenge_id = signJwt(
    { sub: SUB[purpose], em: email, n: nonce, h: codeHash(deps, nonce, code), iat: now, exp: now + CODE_TTL_S },
    keyOf(deps),
  );
  const sent = () => {
    prune(state.lastSent, now - RESEND_WAIT_S);
    state.lastSent.set(slot, now);
  };
  return { challenge_id, code, nonce, sent, expires_at: new Date((now + CODE_TTL_S) * 1000).toISOString() };
}

/** POST /citizen/register/email-code. */
export async function startEmailCode(deps: Deps, config: Config, rawEmail: string) {
  const email = normalizeEmail(rawEmail);
  if (!email) throw new AppError(400, 'VALIDATION_FAILED', 'Enter a valid email address.');
  if (deps.mail.kind === 'none') throw new AppError(501, 'NOT_SUPPORTED', 'Email codes are not available yet. Use your mobile number.');
  const { challenge_id, code, nonce, sent, expires_at } = codeChallenge(deps, 'signup', email);
  try {
    await deps.mail.send(`signup-${nonce}`, { to: email, ...emailBody(code) });
  } catch {
    throw new AppError(503, 'MAIL_UNAVAILABLE', 'The code could not be sent. Try again, or use your mobile number.');
  }
  sent();
  return {
    challenge_id,
    sent_to: maskEmail(email),
    expires_at,
    resend_after_s: RESEND_WAIT_S,
    // Only where nothing is really sent (MAIL_PROVIDER=log, refused in production).
    dev_code: deps.mail.kind === 'log' && config.NODE_ENV !== 'production' ? code : null,
  };
}

function contactToken(deps: Deps, channel: Channel, value: string) {
  const now = nowS(deps);
  return {
    contact_token: signJwt({ sub: 'signup-contact', ch: channel, v: value, iat: now, exp: now + CONTACT_TTL_S }, keyOf(deps)),
    channel,
    expires_at: new Date((now + CONTACT_TTL_S) * 1000).toISOString(),
  };
}

/** The email a code was sent to, when `rawCode` is that code: it can be checked once. */
export function openCodeChallenge(deps: Deps, purpose: Purpose, challengeId: string, rawCode: string): string {
  let claims: Record<string, unknown>;
  try {
    claims = verifyJwt(challengeId, keyOf(deps), nowS(deps));
  } catch (err) {
    if (err instanceof JwtError && err.reason === 'expired')
      throw new AppError(400, 'CODE_EXPIRED', 'This code has expired. Send a new code.');
    throw new AppError(400, 'CODE_INVALID', 'That code is not right. Check the email and try again.');
  }
  if (claims['sub'] !== SUB[purpose] || typeof claims['n'] !== 'string' || typeof claims['em'] !== 'string')
    throw new AppError(400, 'CODE_INVALID', 'That code is not right. Check the email and try again.');
  const nonce = claims['n'],
    state = stateOf(deps);
  const tries = state.tries.get(nonce) ?? 0;
  if (tries >= MAX_TRIES) throw new AppError(400, 'CODE_LOCKED', 'Too many wrong tries. Send a new code.');
  const code = rawCode.trim();
  const expected = Buffer.from(String(claims['h'] ?? ''));
  const given = Buffer.from(codeHash(deps, nonce, code));
  if (!/^\d{6}$/.test(code) || expected.length !== given.length || !timingSafeEqual(expected, given)) {
    prune(state.tries, 0);
    state.tries.set(nonce, tries + 1);
    const left = MAX_TRIES - tries - 1;
    if (left <= 0) throw new AppError(400, 'CODE_LOCKED', 'Too many wrong tries. Send a new code.');
    throw new AppError(400, 'CODE_INVALID', 'That code is not right. Check the email and try again.', { tries_left: left });
  }
  // Single use: the same code cannot be checked again.
  state.tries.set(nonce, MAX_TRIES);
  return claims['em'];
}

/** POST /citizen/register/email-code/verify. */
export const verifyEmailCode = (deps: Deps, challengeId: string, code: string) =>
  contactToken(deps, 'email', openCodeChallenge(deps, 'signup', challengeId, code));

/** The mobile number that a Firebase phone sign-in (or a mock code sign-in) proved, when it is the one that was typed. */
export async function provedMobile(deps: Deps, phoneToken: string, rawMobile: string): Promise<string> {
  const mobile = normalizeMobile(rawMobile);
  if (!mobile) throw new AppError(400, 'MOBILE_NOT_PH', 'Use a Philippine mobile number (09XX XXX XXXX).');
  let phone: string | null;
  try {
    phone = (await deps.auth.verifyPhoneProof(phoneToken)).phone;
  } catch (err) {
    if (!(err instanceof AuthError)) throw err;
    if (err.code === 'NOT_SUPPORTED') throw new AppError(501, 'NOT_SUPPORTED', 'Text-message codes are not available yet. Use your email.');
    throw new AppError(
      400,
      'PHONE_TOKEN_INVALID',
      err.code === 'TOKEN_EXPIRED' ? 'That took too long. Send a new code.' : 'The code could not be checked. Send a new code.',
    );
  }
  if (!phone || normalizeMobile(phone) !== mobile)
    throw new AppError(400, 'MOBILE_MISMATCH', 'The verified number is not the mobile number in your details. Check it and try again.');
  return mobile;
}

/** POST /citizen/register/phone-proof. */
export const exchangePhoneProof = async (deps: Deps, phoneToken: string, mobile: string) =>
  contactToken(deps, 'phone', await provedMobile(deps, phoneToken, mobile));

/**
 * POST /citizen/register: with SIGNUP_CONTACT_VERIFICATION=required the body must carry a pass for its own email or
 * mobile; with `off`, a pass that is sent is still checked.
 */
export function checkContactToken(
  deps: Deps,
  config: Config,
  body: { contact_token?: string | undefined; email?: string | undefined; mobile: string },
) {
  const token = body.contact_token;
  if (!token) {
    if (config.SIGNUP_CONTACT_VERIFICATION === 'required')
      throw new AppError(400, 'CONTACT_NOT_VERIFIED', 'Verify your mobile number or email with a code first.');
    return null;
  }
  let claims: Record<string, unknown>;
  try {
    claims = verifyJwt(token, keyOf(deps), nowS(deps));
  } catch (err) {
    if (err instanceof JwtError && err.reason === 'expired')
      throw new AppError(400, 'CONTACT_EXPIRED', 'Your verification has expired. Verify your mobile number or email again.');
    throw new AppError(400, 'CONTACT_NOT_VERIFIED', 'Verify your mobile number or email with a code first.');
  }
  const channel = claims['ch'];
  const matches =
    claims['sub'] === 'signup-contact' &&
    ((channel === 'email' && !!body.email && normalizeEmail(body.email) === claims['v']) ||
      (channel === 'phone' && normalizeMobile(body.mobile) === claims['v']));
  if (!matches)
    throw new AppError(400, 'CONTACT_MISMATCH', 'The verified mobile number or email is not the one in your details. Verify it again.');
  return channel as Channel;
}
