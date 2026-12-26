import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C } from '../../data/collections.ts';
import { AppError, errorResponses, rethrowAuthError } from '../../lib/errors.ts';
import { AuthError, DEMO_PASSWORD } from '../../ports/auth.ts';
import { registerOptionalBody } from '../../plugins/openapi.ts';
import {
  AuthSession,
  DeviceUnregisterBody,
  OtpStartBody,
  OtpStartResponse,
  RefreshBody,
  SignInBody,
  SignInResponse,
  SignOutBody,
  SignOutResponse,
} from './schemas.ts';
import { sessionDto } from './service.ts';
import { revokeAllSessions, revokeSession, tokenVersionLookup } from './sessions.ts';

const z204 = z.null().meta({ description: 'Unregistered (or was not registered)' });
const DevAccount = z
  .object({
    kind: z.enum(['citizen', 'staff']),
    identifier: z.string().meta({ description: 'Sign in with this (email) and the demo password' }),
    mobile: z.string().nullable(),
    name: z.string(),
    role: z.string().meta({ description: 'Staff: role title; resident: account status' }),
    barangay: z.string().nullable(),
    scenario: z.string().nullable(),
  })
  .meta({ id: 'DevAccount' });
const AuthMethodsResponse = z
  .object({
    provider: z.enum(['mock', 'none', 'firebase']),
    password: z.boolean(),
    phone_otp: z.boolean(),
    refresh: z.boolean(),
    password_change: z.boolean().meta({ description: 'W11: staff can change their own password (POST /staff/me/password)' }),
    password_reset: z
      .boolean()
      .meta({ description: 'A forgotten password can be changed with a code (POST /auth/password-reset, 26 Dec 2026)' }),
    staff_password_link: z.boolean().meta({
      description: 'The Super Admin can email a staff member a link to choose a password. false: only the one-time password works.',
    }),
    staff_accounts: z.boolean().meta({
      description:
        'POST /staff/users can make a new staff sign-in on this server. false: the system administrator makes sign-ins outside the portal, and POST /staff/users answers 501 NOT_SUPPORTED',
    }),
    dev_accounts: z
      .object({ note: z.string(), items: z.array(DevAccount) })
      .optional()
      .meta({
        description:
          'v1.1.5: the seeded demo users, for dev sign-in pickers. Present ONLY with AUTH_PROVIDER=mock and NODE_ENV other than production; never in production. No passwords: `note` says every demo password is "demo".',
      }),
  })
  .meta({ id: 'AuthMethods' });

const tags = ['identity'];
/** Token optional: a stale token must not stop a client from signing in, refreshing, signing out or unregistering. */
const lenient = { lenientAuth: true };

/**
 * v1.1 sign-in sessions. Provider-neutral: every call goes through the AuthProvider port (mock password/OTP now; with
 * Firebase the client SDK signs in and the provider's ID token is the Bearer, so /auth/sign-in and /auth/otp/start
 * answer 501 NOT_SUPPORTED for methods the provider runs on the client — see `GET /auth/methods`).
 */
export const sessionRoutes: FastifyPluginAsyncZod = async (app) => {
  const { auth, store } = app.deps;
  const tokenVersionOf = tokenVersionLookup(store);
  const userOf = async (uid: string) => {
    const u = await store.repo(C.users).findOne({ auth_uid: uid });
    return u ? { id: u.id, kind: u.kind, display_name: u.display_name, person_id: u.person_id } : null;
  };
  /** Decided 26 Dec 2026: whoever manages staff accounts sees which ones are still used. It never stands in the way of a sign-in. */
  const noteStaffIn = async (uid: string) => {
    try {
      const u = await store.repo(C.users).findOne({ auth_uid: uid });
      if (u?.kind === 'staff' && !u.disabled_at)
        await store.run((tx) => tx.repo(C.users).update(u.id, { last_in_at: app.deps.clock.now().toISOString() }));
    } catch (err) {
      app.log.warn({ err }, 'the time of a staff sign-in could not be kept');
    }
  };
  const needMethod = (ok: boolean, what: string) => {
    if (!ok) throw new AppError(501, 'NOT_SUPPORTED', `${what} runs in the auth provider's client SDK; send its ID token as the Bearer`);
  };

  app.get(
    '/auth/methods',
    {
      schema: {
        tags,
        operationId: 'getAuthMethods',
        summary: 'Which sign-in methods this server runs (v1.1)',
        description:
          '`provider` is the configured AuthProvider. `password` / `phone_otp` true means POST /auth/sign-in accepts that method; false means the client SDK runs it. v1.1.5: with mock auth outside production, `dev_accounts` lists the demo users (no passwords).',
        response: { 200: AuthMethodsResponse },
      },
    },
    async () => {
      const base = {
        provider: auth.kind,
        password: auth.methods.password,
        phone_otp: auth.methods.phoneOtp,
        refresh: auth.kind !== 'none',
        password_change: auth.methods.passwordChange,
        password_reset: auth.methods.passwordReset,
        staff_password_link: auth.methods.passwordReset && app.deps.mail.kind !== 'none' && !!app.config.PORTAL_URL,
        staff_accounts: auth.methods.staffAccounts,
      };
      // v1.1.5: dev sign-in helper. Never in production, and only for the mock provider (whose users are all synthetic).
      if (auth.kind !== 'mock' || app.config.NODE_ENV === 'production') return base;
      return { ...base, dev_accounts: await devAccounts() };
    },
  );
  async function devAccounts() {
    const users = (await store.repo(C.users).all({ demo: true })).filter((u) => !u.disabled_at);
    const ids = users.map((u) => u.id);
    const staff = new Map((await store.repo(C.staffProfiles).find({ in: { user_id: ids } })).map((p) => [p.user_id, p]));
    const accounts = new Map((await store.repo(C.residentAccounts).find({ in: { user_id: ids } })).map((a) => [a.user_id, a]));
    const items = users
      .map((u) => {
        const a = accounts.get(u.id);
        return {
          kind: u.kind,
          identifier: u.email ?? u.mobile ?? '',
          mobile: u.mobile,
          name: u.display_name,
          role: u.kind === 'staff' ? (staff.get(u.id)?.role_title ?? 'Staff') : (a?.status ?? 'Resident'),
          barangay: a?.barangay ?? null,
          scenario: a?.demo_scenario ?? null,
        };
      })
      .filter((x) => x.identifier);
    items.sort((x, y) => x.kind.localeCompare(y.kind) || x.name.localeCompare(y.name));
    return { note: `Every demo password is "${DEMO_PASSWORD}". Dev only (mock auth, not production).`, items };
  }

  app.post(
    '/auth/otp/start',
    {
      config: lenient,
      schema: {
        tags,
        operationId: 'startOtp',
        summary: 'Phone OTP: send a code (v1.1, production route)',
        description:
          'Rate-limited per phone number and per IP. With mock auth the code is returned as `dev_code` (mock auth is refused in production).',
        body: OtpStartBody,
        response: { 200: OtpStartResponse, ...errorResponses(400, 429, 501) },
      },
    },
    async (req) => {
      needMethod(auth.methods.phoneOtp, 'Phone OTP');
      try {
        const ch = await auth.startPhoneOtp(req.body.phone);
        return {
          challenge_id: ch.challengeId,
          phone: ch.phone,
          expires_at: ch.expiresAt.toISOString(),
          dev_code: auth.kind === 'mock' ? ch.devCode : null,
        };
      } catch (err) {
        rethrowAuthError(err, 400);
      }
    },
  );

  app.post(
    '/auth/sign-in',
    {
      config: lenient,
      schema: {
        tags,
        operationId: 'signIn',
        summary: 'Sign in: email/mobile + password, or phone OTP → session (v1.1, production route)',
        description:
          'Starts a new session: an access token plus a single-use refresh token. `method: "password"` takes `identifier` (email or PH mobile) and `password`; ' +
          '`method: "otp"` takes the `challenge_id` from POST /auth/otp/start and the 6-digit `code` (first use of a number creates the identity; register next). ' +
          'Wrong credentials are 401 INVALID_CREDENTIALS (no hint whether the account exists). The right password of an account that is turned off is 401 ACCOUNT_DISABLED. ' +
          'The /dev/auth/* routes stay for local tooling.',
        body: SignInBody,
        response: { 200: SignInResponse, ...errorResponses(400, 401, 429, 501) },
      },
    },
    async (req) => {
      const body = req.body;
      try {
        if (body.method === 'password') {
          needMethod(auth.methods.password, 'Password sign-in');
          const issued = await auth.signIn(body.identifier, body.password, tokenVersionOf);
          await noteStaffIn(issued.identity.uid);
          return { ...sessionDto(issued), user: await userOf(issued.identity.uid), identity_created: false };
        }
        needMethod(auth.methods.phoneOtp, 'Phone OTP');
        const issued = await auth.verifyPhoneOtp(body.challenge_id, body.code, tokenVersionOf);
        return { ...sessionDto(issued), user: await userOf(issued.identity.uid), identity_created: issued.created };
      } catch (err) {
        rethrowAuthError(err, 401);
      }
    },
  );

  app.post(
    '/auth/refresh',
    {
      config: lenient,
      schema: {
        tags,
        operationId: 'refreshSession',
        summary: 'Exchange a refresh token for a new access token (v1.1)',
        description:
          'Rotation: the refresh token you send is spent and the response carries a new one — always store the newest. ' +
          'The session (`session_id`) stays the same. 401 codes: `REFRESH_INVALID` (unknown), `REFRESH_EXPIRED`, `REFRESH_REVOKED` (signed out, or signed out everywhere), ' +
          '`REFRESH_REUSED` (an already-spent token: the session is closed, as the token may have been copied), `ACCOUNT_DISABLED`. On any of these, sign in again. ' +
          'Send one refresh at a time per session. No Bearer needed (an expired one is ignored).',
        body: RefreshBody,
        response: { 200: AuthSession, ...errorResponses(400, 401, 429, 501) },
      },
    },
    async (req) => {
      try {
        const issued = await auth.refresh(req.body.refresh_token, tokenVersionOf);
        await noteStaffIn(issued.identity.uid);
        return { ...sessionDto(issued), user: await userOf(issued.identity.uid) };
      } catch (err) {
        if (err instanceof AuthError && err.code === 'REFRESH_REUSED' && err.sessionId) {
          await revokeSession(app.deps, err.sessionId, null, 'refresh_reuse');
        }
        if (err instanceof AuthError && err.code === 'NOT_SUPPORTED') throw new AppError(501, 'NOT_SUPPORTED', err.message);
        rethrowAuthError(err, 401);
      }
    },
  );

  registerOptionalBody('signOut');
  app.post(
    '/auth/sign-out',
    {
      config: lenient,
      // v1.1.1: no body, `{}` or an empty body sent with `Content-Type: application/json` are all accepted.
      onRequest: async (req) => {
        if (req.headers['content-length'] === '0' && !req.headers['transfer-encoding']) delete req.headers['content-type'];
      },
      schema: {
        tags,
        operationId: 'signOut',
        summary: 'Sign out this session (or every session with all: true) (v1.1)',
        description:
          'Revokes only the current session: its access tokens stop working (401 SESSION_REVOKED), its refresh token too, and devices registered with it are unregistered. ' +
          'Other phones stay signed in. The session is taken from the Bearer token, or from `refresh_token` when the access token has expired. ' +
          '`all: true` signs out every session of the account (needs a valid Bearer) and unregisters all its devices. ' +
          'Nothing valid to revoke → 200 `signed_out: "none"` (already signed out). The body is optional (v1.1.1): send none, `{}` or `{ refresh_token }`.',
        body: SignOutBody.nullish(),
        response: { 200: SignOutResponse, ...errorResponses(400, 401, 429) },
      },
    },
    async (req) => {
      const body = req.body ?? {};
      if (body.all) {
        const user = req.auth?.user;
        if (!user) throw new AppError(401, 'UNAUTHORIZED', 'Signing out everywhere needs a valid access token');
        const before = (await store.repo(C.devices).all({ user_id: user.id })).length;
        await store.run((tx) => revokeAllSessions(tx, user));
        if (req.auth?.session?.key)
          await revokeSession(app.deps, req.auth.session.key, user.auth_uid, 'sign_out', req.auth.session.expiresAt);
        return { signed_out: 'all' as const, devices_removed: before };
      }
      if (req.auth?.session?.key) {
        const r = await revokeSession(app.deps, req.auth.session.key, req.auth.identity.uid, 'sign_out', req.auth.session.expiresAt);
        return { signed_out: 'session' as const, ...r };
      }
      if (body.refresh_token) {
        const s = await auth.sessionOfRefreshToken(body.refresh_token);
        if (s) return { signed_out: 'session' as const, ...(await revokeSession(app.deps, s.sessionId, s.identity.uid, 'sign_out')) };
      }
      return { signed_out: 'none' as const, devices_removed: 0 };
    },
  );

  app.delete(
    '/devices',
    {
      config: lenient,
      schema: {
        tags,
        operationId: 'unregisterDeviceByToken',
        summary: 'Unregister a device by its push token; no valid session needed (v1.1)',
        description:
          'For sign-out flows and expired sessions: send the push token the device registered with. Works with no Bearer, or an expired/revoked one. ' +
          'Always 204 (unknown tokens included). Rate-limited per push token and per IP (auth class).',
        body: DeviceUnregisterBody,
        response: { 204: z204, ...errorResponses(400, 429) },
      },
    },
    async (req, reply) => {
      const devices = store.repo(C.devices);
      const d = await devices.findOne({ push_token: req.body.push_token });
      if (d) await devices.delete(d.id);
      return reply.code(204).send(null);
    },
  );
};
