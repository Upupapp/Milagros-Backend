import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { requireUser } from '../../plugins/auth.ts';
import {
  ContactTokenResponse,
  Device,
  DeviceBody,
  EmailCodeBody,
  EmailCodeResponse,
  EmailCodeVerifyBody,
  Me,
  PhoneProofBody,
  RegisterBody,
  RegisterResponse,
} from './schemas.ts';
import { IdentityService, sessionDto } from './service.ts';
import { checkContactToken, exchangePhoneProof, startEmailCode, verifyEmailCode } from './signup-contact.ts';
import type { Deps } from '../../container.ts';
import { C } from '../../data/collections.ts';
import { storeVerifiedMobile } from '../residents/service.ts';

const bearer = [{ bearerAuth: [] }];

export const identityRoutes: FastifyPluginAsyncZod = async (app) => {
  const service = new IdentityService(app.deps);

  app.get(
    '/auth/me',
    {
      schema: {
        tags: ['identity'],
        operationId: 'getAuthMe',
        summary: 'Who am I: status, access_level and capabilities',
        description:
          'The inherited contract (Alignment §4a). `status` is the stored account status; `access_level` the derived tier ' +
          '(Approved/Verified → Verified, anything else → Unverified); `capabilities` the per-category gates. No token → 401 (guest is client-only).',
        security: bearer,
        response: {
          200: Me.meta({
            example: {
              registered: true,
              kind: 'citizen',
              user: {
                id: '00000000-0000-4000-8000-000000000001',
                email: 'perlita.quiambao@example.com',
                mobile: '09190009002',
                display_name: 'Perlita Quiambao',
              },
              status: 'Approved',
              access_level: 'Verified',
              capabilities: { dokyu: true, tulong: true, sakuna_incident: true, satisfaction_survey: true, community_post: true },
              account: null,
              staff: null,
            },
          }),
          ...errorResponses(401, 403),
        },
      },
    },
    async (req) => {
      if (!req.auth) throw new AppError(401, 'UNAUTHORIZED', 'Sign in required');
      return service.me(req.auth);
    },
  );

  app.post(
    '/citizen/register',
    {
      config: { onboardingRegistration: true },
      schema: {
        tags: ['identity'],
        operationId: 'registerCitizen',
        summary: 'Create a resident account (status Unverified, with a resident number MM-RES-…)',
        description:
          'Creates the resident user and resident account in one unit of work. The server assigns `resident_no` ' +
          '(MM-RES-YYYY-####). With mock auth, send `password` and no token: the identity is created and a token returned. ' +
          'Enabled Firebase onboarding requires email, password and stable client_uuid; returns201 on creation or200 on exact owner recovery. ' +
          'Incomplete registration returns503 REGISTRATION_PENDING; never repeat signup blindly. ID/selfie verification is separate.',
        security: [{}, ...bearer],
        body: RegisterBody,
        response: { 200: RegisterResponse, 201: RegisterResponse, ...errorResponses(400, 401, 409, 503) },
      },
    },
    async (req, reply) => {
      const proven = checkContactToken(app.deps, app.config, req.body);
      // A mobile proven with a code at sign-up is the account's verified number (Kim, 15 Dec 2026).
      const keep = <T extends Parameters<typeof keepVerifiedMobile>[1]>(m: T) =>
        proven === 'phone' ? keepVerifiedMobile(app.deps, m, req.log) : Promise.resolve(m);
      if (app.deps.onboarding) {
        const result = await app.deps.onboarding.register(app.deps, req.body).catch((error) => {
          if (error instanceof AppError) throw error;
          throw new AppError(503, 'REGISTRATION_PENDING', 'Registration is not finished. Retry with the same details.');
        });
        return reply.code(result.created ? 201 : 200).send({ ...sessionDto(result.issued), me: await keep(result.me) });
      }
      const registered = await service.register(req.body, req.auth);
      const { issued } = registered;
      const me = await keep(registered.me);
      if (!issued)
        return reply.code(201).send({
          token: null,
          token_type: 'Bearer' as const,
          expires_at: null,
          refresh_token: null,
          refresh_expires_at: null,
          session_id: req.auth?.session?.key ?? null,
          me,
        });
      return reply.code(201).send({ ...sessionDto(issued), me });
    },
  );

  app.post(
    '/citizen/register/email-code',
    {
      schema: {
        tags: ['identity'],
        operationId: 'sendSignupEmailCode',
        summary: 'Sign-up: email a 6-digit code to the address being registered',
        description:
          'Sign-up contact check (15 Dec 2026). Sends a code that expires in 5 minutes (MAIL_PROVIDER; 501 NOT_SUPPORTED when none). ' +
          'One send per address per 60 seconds (429 CODE_RESEND_WAIT with `retry_after_s`), plus the auth rate limits. No account is needed or made.',
        security: [{}],
        body: EmailCodeBody,
        response: { 200: EmailCodeResponse, ...errorResponses(400, 429, 501, 503) },
      },
    },
    async (req) => startEmailCode(app.deps, app.config, req.body.email),
  );

  app.post(
    '/citizen/register/email-code/verify',
    {
      schema: {
        tags: ['identity'],
        operationId: 'verifySignupEmailCode',
        summary: 'Sign-up: check the emailed code; returns a contact_token for POST /citizen/register',
        description:
          'Wrong code: 400 CODE_INVALID with `tries_left`; after 5 wrong tries or once used: 400 CODE_LOCKED; after 5 minutes: 400 CODE_EXPIRED. ' +
          'The contact_token is valid for an hour and names the checked email.',
        security: [{}],
        body: EmailCodeVerifyBody,
        response: { 200: ContactTokenResponse, ...errorResponses(400, 429) },
      },
    },
    async (req) => verifyEmailCode(app.deps, req.body.challenge_id, req.body.code),
  );

  app.post(
    '/citizen/register/phone-proof',
    {
      schema: {
        tags: ['identity'],
        operationId: 'exchangeSignupPhoneProof',
        summary: 'Sign-up: swap a phone verification for a contact_token for POST /citizen/register',
        description:
          'The app verifies the mobile number with Firebase on the device (a text-message code) and sends the Firebase ID token with the ' +
          'number it typed; the token must name that number (400 MOBILE_MISMATCH) and be at most 10 minutes old (400 PHONE_TOKEN_INVALID). ' +
          'Mock auth: the token of a code sign-in (POST /auth/otp/start + /auth/sign-in method otp).',
        security: [{}],
        body: PhoneProofBody,
        response: { 200: ContactTokenResponse, ...errorResponses(400, 429, 501) },
      },
    },
    async (req) => exchangePhoneProof(app.deps, req.body.phone_token, req.body.mobile),
  );

  app.post(
    '/devices',
    {
      schema: {
        tags: ['identity'],
        operationId: 'registerDevice',
        summary: 'Register this device for notifications',
        description:
          'Upsert by push token. Stored only: the mock notification channel (Sprint 7) records what a push would carry. ' +
          'v1.1: the device is tied to the calling session and is unregistered when that session signs out (or the account signs out everywhere / is disabled). ' +
          'A `placeholder-` token (the stand-in older app builds sent where they had no push token) is no phone: pushes skip it and it is not counted as a device, and an account keeps only the latest one.',
        security: bearer,
        body: DeviceBody,
        response: { 200: Device, 201: Device, ...errorResponses(400, 401, 403) },
      },
    },
    async (req, reply) => {
      const user = requireUser(req);
      const { device, created } = await service.upsertDevice(user, req.body, req.auth?.session?.key ?? null);
      const { id, push_token, platform, app_version, last_seen_at } = device;
      return reply.code(created ? 201 : 200).send({ id, push_token, platform, app_version, last_seen_at });
    },
  );

  app.delete(
    '/devices/:id',
    {
      schema: {
        tags: ['identity'],
        operationId: 'deleteDevice',
        summary: 'Unregister one of my devices',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        response: { 204: z.null().meta({ description: 'Deleted' }), ...errorResponses(401, 403, 404) },
      },
    },
    async (req, reply) => {
      await service.deleteDevice(requireUser(req), req.params.id);
      return reply.code(204).send(null);
    },
  );
};

/**
 * After a sign-up whose mobile was proven with a code: store it as the verified number. Best effort: the account is
 * already made, so a refusal (another account holds the number verified) leaves it unverified, to verify later from
 * Profile, rather than failing a registration that cannot be repeated.
 */
async function keepVerifiedMobile<T extends { account: { id: string; mobile_verified: boolean } | null }>(
  deps: Deps,
  me: T,
  log: { warn: (obj: object, msg: string) => void },
): Promise<T> {
  if (!me.account) return me;
  try {
    const account = await deps.store.repo(C.residentAccounts).require(me.account.id);
    if (!account.user_id || !account.mobile) return me;
    await storeVerifiedMobile(deps, account, account.user_id, account.mobile);
    return { ...me, account: { ...me.account, mobile_verified: true } };
  } catch (err) {
    log.warn({ code: err instanceof AppError ? err.code : 'ERROR' }, 'sign-up: verified mobile not stored');
    return me;
  }
}
