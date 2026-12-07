import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C } from '../../data/collections.ts';
import { AppError, errorResponses, rethrowAuthError } from '../../lib/errors.ts';
import { DEMO_PASSWORD } from '../../ports/auth.ts';
import { DEMO_STAFF } from '../../seed/demo-staff.ts';
import { TABS } from '../access/portal/nav.ts';
import { accessLevelOf } from '../identity/access-level.ts';
import { sessionDto } from '../identity/service.ts';
import { fullName } from '../../lib/format-name.ts';
import { sessionFields } from '../identity/schemas.ts';
import { sweepSessions, tokenVersionLookup } from '../identity/sessions.ts';
import { cleanupOrphans } from '../files/service.ts';
import { isAdjustable } from '../../ports/clock.ts';

const SignInBody = z
  .object({
    identifier: z.string().trim().min(3).max(254).meta({ description: 'Email or mobile', example: 'perlita.quiambao@example.com' }),
    password: z.string().min(1).max(128).meta({ example: 'demo' }),
  })
  .meta({ id: 'DevSignInRequest' });

const SignInResponse = z
  .object({
    token: z.string(),
    token_type: z.literal('Bearer'),
    expires_at: z.string(),
    refresh_token: sessionFields.refresh_token.optional(),
    refresh_expires_at: sessionFields.refresh_expires_at.optional(),
    session_id: sessionFields.session_id.optional(),
    user: z
      .object({ id: z.string(), kind: z.enum(['citizen', 'staff']), display_name: z.string(), person_id: z.string().nullable() })
      .nullable()
      .meta({ description: 'null when the identity has not registered an account yet' }),
  })
  .meta({ id: 'DevSignInResponse' });

const DemoUsers = z
  .object({
    password: z.string(),
    citizens: z.array(
      z.object({
        resident_no: z.string(),
        name: z.string(),
        email: z.string().nullable(),
        mobile: z.string().nullable(),
        barangay: z.string(),
        status: z.string(),
        access_level: z.enum(['Unverified', 'Verified']),
        scenario: z.string().nullable(),
      }),
    ),
    staff: z.array(
      z.object({
        person_id: z.string(),
        name: z.string(),
        role: z.string(),
        email: z.string().nullable(),
        super_admin: z.boolean(),
        scope: z.union([z.literal('lgu'), z.array(z.string())]),
        tabs: z.number().int().meta({ description: 'Tabs granted, of 14' }),
      }),
    ),
  })
  .meta({ id: 'DevUsers', description: 'The demo accounts, like the Admin Portal sign-in picker. Synthetic only.' });

/**
 * Dev-only routes. Registered ONLY when AUTH_PROVIDER=mock and NODE_ENV is not production (production refuses mock
 * auth at config time as well). Tests assert they 404 otherwise.
 */
export const devRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', async (req) => {
    if (app.config.SYNTHETIC_ARRIVAL && req.method === 'POST' && req.routeOptions.url === '/api/v1/dev/clock')
      throw new AppError(503, 'ARRIVAL_CLOCK_FIXED', 'Sample arrival periods cannot be renewed or moved back.');
  });
  const { auth, store } = app.deps;
  const tokenVersionOf = tokenVersionLookup(store);

  app.post(
    '/dev/auth/sign-in',
    {
      schema: {
        tags: ['dev'],
        operationId: 'devSignIn',
        summary: 'Mock sign-in (email or mobile + password) → Bearer token',
        description: `Demo accounts use the password "${DEMO_PASSWORD}". Exists only with AUTH_PROVIDER=mock outside production.`,
        body: SignInBody,
        response: { 200: SignInResponse, ...errorResponses(400, 401) },
      },
    },
    async (req) => {
      try {
        const issued = await auth.signIn(req.body.identifier, req.body.password, tokenVersionOf);
        const user = await store.repo(C.users).findOne({ auth_uid: issued.identity.uid });
        return {
          ...sessionDto(issued),
          user: user ? { id: user.id, kind: user.kind, display_name: user.display_name, person_id: user.person_id } : null,
        };
      } catch (err) {
        rethrowAuthError(err, 401);
      }
    },
  );

  app.post(
    '/dev/auth/otp/start',
    {
      schema: {
        tags: ['dev'],
        operationId: 'devOtpStart',
        summary: 'Mock phone OTP: request a code',
        description:
          'The mock "sends" the code to the server log and returns it as `dev_code`. Firebase phone auth replaces this on the client later.',
        body: z.object({ phone: z.string().trim().min(10).max(20).meta({ example: '0919 000 9002' }) }).meta({ id: 'DevOtpStartRequest' }),
        response: {
          200: z
            .object({ challenge_id: z.string(), phone: z.string(), expires_at: z.string(), dev_code: z.string().nullable() })
            .meta({ id: 'DevOtpStartResponse' }),
          ...errorResponses(400),
        },
      },
    },
    async (req) => {
      try {
        const ch = await auth.startPhoneOtp(req.body.phone);
        return { challenge_id: ch.challengeId, phone: ch.phone, expires_at: ch.expiresAt.toISOString(), dev_code: ch.devCode };
      } catch (err) {
        rethrowAuthError(err, 400);
      }
    },
  );

  app.post(
    '/dev/auth/otp/verify',
    {
      schema: {
        tags: ['dev'],
        operationId: 'devOtpVerify',
        summary: 'Mock phone OTP: exchange the code for a Bearer token',
        description: 'First use of a number creates the identity (registered: false until POST /citizen/register with the token).',
        body: z.object({ challenge_id: z.string().min(1), code: z.string().regex(/^\d{6}$/) }).meta({ id: 'DevOtpVerifyRequest' }),
        response: {
          200: SignInResponse.extend({ identity_created: z.boolean() }).meta({ id: 'DevOtpVerifyResponse' }),
          ...errorResponses(400, 401),
        },
      },
    },
    async (req) => {
      try {
        const issued = await auth.verifyPhoneOtp(req.body.challenge_id, req.body.code, tokenVersionOf);
        const user = await store.repo(C.users).findOne({ auth_uid: issued.identity.uid });
        return {
          ...sessionDto(issued),
          user: user ? { id: user.id, kind: user.kind, display_name: user.display_name, person_id: user.person_id } : null,
          identity_created: issued.created,
        };
      } catch (err) {
        rethrowAuthError(err, 401);
      }
    },
  );

  app.get(
    '/dev/users',
    {
      schema: {
        tags: ['dev'],
        operationId: 'devListUsers',
        summary: 'Demo accounts (residents and staff) for local sign-in',
        response: { 200: DemoUsers },
      },
    },
    async () => {
      const users = await store.repo(C.users).all({ demo: true });
      const accounts = await store.repo(C.residentAccounts).all();
      const citizens = users
        .filter((u) => u.kind === 'citizen')
        .flatMap((u) => {
          const a = accounts.find((x) => x.user_id === u.id);
          return a
            ? [
                {
                  resident_no: a.resident_no,
                  name: fullName(a),
                  email: u.email,
                  mobile: u.mobile,
                  barangay: a.barangay,
                  status: a.status,
                  access_level: accessLevelOf(a.status),
                  scenario: a.demo_scenario,
                },
              ]
            : [];
        })
        .sort((a, b) => a.resident_no.localeCompare(b.resident_no));
      const staff = users
        .filter((u) => u.kind === 'staff' && u.person_id)
        .flatMap((u) => {
          const p = DEMO_STAFF.find((x) => x.id === u.person_id);
          return p
            ? [
                {
                  person_id: p.id,
                  name: p.name,
                  role: p.role,
                  email: u.email,
                  super_admin: p.superAdmin,
                  scope: p.scope,
                  tabs: p.superAdmin ? TABS.length : Object.keys(p.tabs).length,
                },
              ]
            : [];
        })
        .sort((a, b) => DEMO_STAFF.findIndex((p) => p.id === a.person_id) - DEMO_STAFF.findIndex((p) => p.id === b.person_id));
      return { password: DEMO_PASSWORD, citizens, staff };
    },
  );

  app.post(
    '/dev/files/cleanup',
    {
      schema: {
        tags: ['dev'],
        operationId: 'devCleanupFiles',
        summary: 'Run the orphan-file cleanup now',
        description:
          'Deletes uploads never attached to a record after FILES_ORPHAN_HOURS, and stray stored objects. (Scheduled by the job queue from Sprint 7.)',
        response: { 200: z.object({ orphans: z.number().int(), strays: z.number().int() }) },
      },
    },
    async () => cleanupOrphans(app.deps, app.config.FILES_ORPHAN_HOURS),
  );

  const Sent = z.object({
    id: z.string(),
    at: z.string(),
    notification_id: z.string().nullable(),
    user_id: z.string().nullable(),
    device_id: z.string().nullable(),
    transport: z.enum(['push', 'sms', 'email']),
    to: z.string().nullable(),
    status: z.enum(['sent', 'failed', 'no_device', 'muted', 'paused']),
    error: z.string().nullable(),
    provider: z.string(),
    payload: z.unknown().meta({ description: 'The FCM v1 `message` a real push would have carried' }),
  });

  app.get(
    '/dev/notifications/sent',
    {
      schema: {
        tags: ['dev'],
        operationId: 'devNotificationsSent',
        summary: 'What the mock channel would have sent (newest first)',
        description: 'Runs pending events/jobs first. Filter by `identifier` (email or mobile) or `user_id`.',
        querystring: z.object({
          identifier: z.string().optional(),
          user_id: z.string().optional(),
          limit: z.coerce.number().int().min(1).max(500).default(50),
        }),
        response: { 200: z.object({ items: z.array(Sent) }), ...errorResponses(400) },
      },
    },
    async (req) => {
      await app.deps.background.drain();
      let userId = req.query.user_id;
      if (req.query.identifier) {
        const id = req.query.identifier.trim().toLowerCase();
        const u = (await store.repo(C.users).all()).find((x) => x.email === id || x.mobile === id);
        userId = u?.id ?? '__none__';
      }
      const rows = (await store.repo(C.deliveryLog).all(userId ? { user_id: userId } : {})).sort(
        (a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id),
      );
      return {
        items: rows.slice(0, req.query.limit).map((r) => ({
          id: r.id,
          at: r.created_at,
          notification_id: r.notification_id,
          user_id: r.user_id,
          device_id: r.device_id,
          transport: r.transport,
          to: r.to,
          status: r.status,
          error: r.error,
          provider: r.provider,
          payload: r.payload,
        })),
      };
    },
  );

  const ClockState = z.object({ now: z.string(), offset_ms: z.number(), adjustable: z.boolean() });
  const clockState = () => ({
    now: app.deps.clock.now().toISOString(),
    offset_ms: isAdjustable(app.deps.clock) ? app.deps.clock.offset() : 0,
    adjustable: isAdjustable(app.deps.clock),
  });

  app.get(
    '/dev/clock',
    {
      schema: {
        tags: ['dev'],
        operationId: 'devGetClock',
        summary: 'Server time (with any time-travel offset)',
        response: { 200: ClockState },
      },
    },
    async () => clockState(),
  );

  app.post(
    '/dev/clock',
    {
      schema: {
        tags: ['dev'],
        operationId: 'devSetClock',
        summary: 'Time travel: set, advance or reset the server clock',
        description:
          'Moves the injected clock (expiry, appeal windows, orphan cleanup, token expiry all follow it), then runs due jobs. ' +
          '`advance` takes a duration like `30d`, `2h`, `15m`, `90s`. Note: advancing past the token TTL expires existing tokens.',
        body: z
          .object({
            set: z.iso.datetime({ offset: true }).optional(),
            advance: z
              .string()
              .regex(/^\d+(ms|s|m|h|d)$/)
              .optional()
              .meta({ example: '30d' }),
            reset: z.boolean().optional(),
          })
          .refine((b) => [b.set, b.advance, b.reset].filter((x) => x !== undefined).length === 1, {
            message: 'send exactly one of set, advance, reset',
          }),
        response: {
          200: ClockState.extend({ drained: z.object({ events: z.number(), jobs: z.number() }) }),
          ...errorResponses(400, 409, 503),
        },
      },
    },
    async (req) => {
      const clock = app.deps.clock;
      if (!isAdjustable(clock)) throw new AppError(409, 'CLOCK_FIXED', 'This server clock cannot be moved');
      if (req.body.reset) clock.reset();
      else if (req.body.set) clock.set(req.body.set);
      else if (req.body.advance) clock.advance(parseDuration(req.body.advance));
      const drained = await app.deps.background.drain();
      return { ...clockState(), drained };
    },
  );

  app.post(
    '/dev/jobs/run',
    {
      schema: {
        tags: ['dev'],
        operationId: 'devRunJobs',
        summary: 'Dispatch pending events and run due jobs now',
        response: { 200: z.object({ events: z.number(), jobs: z.number() }) },
      },
    },
    async () => app.deps.background.drain(),
  );

  app.post(
    '/dev/jobs/auth-sessions-sweep',
    {
      schema: {
        tags: ['dev'],
        operationId: 'devRunSessionsSweep',
        summary: 'Run the session sweep now (v1.1.1; normally daily)',
        description:
          'Prunes revoked-session rows and refresh tokens that can no longer matter (see the `auth.sessions.sweep` job). Move time with POST /dev/clock first to see it act.',
        response: { 200: z.object({ at: z.string(), revocations_pruned: z.number().int(), refresh_tokens_pruned: z.number().int() }) },
      },
    },
    async () => sweepSessions(app.deps, app.config.AUTH_TOKEN_TTL_S),
  );
};

const UNIT: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3600_000, d: 86_400_000 };
function parseDuration(s: string): number {
  const m = /^(\d+)(ms|s|m|h|d)$/.exec(s);
  if (!m) throw new AppError(400, 'VALIDATION_FAILED', 'bad duration');
  return Number(m[1]) * UNIT[m[2]!]!;
}
