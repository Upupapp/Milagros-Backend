import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { requireUser } from '../../plugins/auth.ts';
import { Device, DeviceBody, Me, RegisterBody, RegisterResponse } from './schemas.ts';
import { IdentityService, sessionDto } from './service.ts';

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
      if (app.deps.onboarding) {
        const result = await app.deps.onboarding.register(app.deps, req.body).catch((error) => {
          if (error instanceof AppError) throw error;
          throw new AppError(503, 'REGISTRATION_PENDING', 'Registration is not finished. Retry with the same details.');
        });
        return reply.code(result.created ? 201 : 200).send({ ...sessionDto(result.issued), me: result.me });
      }
      const { me, issued } = await service.register(req.body, req.auth);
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
