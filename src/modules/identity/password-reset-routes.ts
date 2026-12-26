import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { NewPassword, PASSWORD_RULE } from '../../lib/password-policy.ts';
import { errorResponses } from '../../lib/errors.ts';
import { finishReset, giveOneTimePassword, resetByPhone, sendStaffLink, startResetCode, verifyResetCode } from './password-reset.ts';

const open = [{}];
const Pass = z
  .object({
    reset_token: z
      .string()
      .meta({ description: 'Send it with the new password to POST /auth/password-reset. Works once, for 15 minutes.' }),
    expires_at: z.iso.datetime(),
  })
  .meta({ id: 'PasswordResetPass' });

/** A forgotten password, and the first one of a staff member (decided 26 Dec 2026). All 501 while the server can't set passwords. */
export const passwordResetRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/auth/password-reset/email-code',
    {
      config: { lenientAuth: true },
      schema: {
        tags: ['identity'],
        operationId: 'sendPasswordResetCode',
        summary: 'Forgotten password: email a 6-digit code to a resident',
        description:
          'The answer is the same whether or not the email has an account, so say "If this email has an account, a code is on its way". Expires in 5 minutes; one per address per 60 seconds (429 CODE_RESEND_WAIT), plus the auth rate limits. Staff ask the Super Admin.',
        security: open,
        body: z.object({ email: z.string().trim().min(3).max(200) }),
        response: {
          200: z.object({
            challenge_id: z.string(),
            sent_to: z.string(),
            expires_at: z.iso.datetime(),
            resend_after_s: z.number().int(),
            dev_code: z.string().nullable().meta({ description: 'Only where nothing is really sent (MAIL_PROVIDER=log)' }),
          }),
          ...errorResponses(400, 429, 501),
        },
      },
    },
    async (req) => startResetCode(req, app.config, req.body.email),
  );
  app.post(
    '/auth/password-reset/email-code/verify',
    {
      config: { lenientAuth: true },
      schema: {
        tags: ['identity'],
        operationId: 'verifyPasswordResetCode',
        summary: 'Forgotten password: check the emailed code',
        description: '400 CODE_INVALID (`tries_left`), CODE_LOCKED after 5 wrong tries or once used, CODE_EXPIRED after 5 minutes.',
        security: open,
        body: z.object({ challenge_id: z.string().min(1).max(2000), code: z.string().trim().min(1).max(12) }),
        response: { 200: Pass, ...errorResponses(400, 429, 501) },
      },
    },
    async (req) => verifyResetCode(app.deps, req.body.challenge_id, req.body.code),
  );
  app.post(
    '/auth/password-reset/phone',
    {
      config: { lenientAuth: true },
      schema: {
        tags: ['identity'],
        operationId: 'proveMobileForPasswordReset',
        summary: 'Forgotten password: a mobile number the resident verified before',
        description:
          'As POST /citizen/register/phone-proof: the app verifies the number with Firebase on the device and sends that token. 404 NO_ACCOUNT_FOR_NUMBER when no account has the number verified; only whoever holds the number gets that far.',
        security: open,
        body: z.object({ phone_token: z.string().min(1).max(4000), mobile: z.string().trim().min(5).max(20) }),
        response: { 200: Pass, ...errorResponses(400, 404, 429, 501) },
      },
    },
    async (req) => resetByPhone(app.deps, req.body.phone_token, req.body.mobile),
  );
  app.post(
    '/auth/password-reset',
    {
      config: { lenientAuth: true },
      schema: {
        tags: ['identity'],
        operationId: 'finishPasswordReset',
        summary: 'Set the new password, with the pass of a code or the link of a staff email',
        description:
          'Every session of the account is signed out. 400 RESET_EXPIRED, RESET_USED (used, or a newer password was set), RESET_INVALID, VALIDATION_FAILED (`/new_password`; the pass then still works).',
        security: open,
        body: z.object({
          reset_token: z.string().min(1).max(2000),
          new_password: NewPassword.meta({ description: PASSWORD_RULE.replace('`/password`', '`/new_password`'), example: 'Sample-Pass2' }),
        }),
        response: {
          200: z.object({ changed: z.literal(true), account: z.enum(['resident', 'staff']) }),
          ...errorResponses(400, 429, 501),
        },
      },
    },
    async (req) => finishReset(req, req.body.reset_token, req.body.new_password),
  );
  const staffParams = z.object({ id: z.string().min(1) });
  app.post(
    '/staff/users/:id/password-link',
    {
      schema: {
        tags: ['access'],
        operationId: 'sendStaffPasswordLink',
        summary: 'Email a staff member a link to choose their password',
        description:
          'Super Admin only, not while viewing as someone else, never for oneself. The link works once, for 24 hours. 409 NO_MAILBOX for an address that can’t receive email, ACCOUNT_OFF for an account that is turned off. The link itself is never returned. Audited.',
        security: [{ bearerAuth: [] }],
        params: staffParams,
        response: {
          200: z.object({ sent_to: z.string(), expires_at: z.iso.datetime() }),
          ...errorResponses(401, 403, 404, 409, 501, 503),
        },
      },
    },
    async (req) => sendStaffLink(req, app.config, req.params.id),
  );
  app.post(
    '/staff/users/:id/one-time-password',
    {
      schema: {
        tags: ['access'],
        operationId: 'giveStaffOneTimePassword',
        summary: 'A one-time password for a staff member without a mailbox',
        description:
          'Super Admin only, never for another Super Admin (409 SUPER_ADMIN_LINK_ONLY) or oneself. Shown in this answer only. It replaces their password, signs them out, and for 24 hours opens nothing but POST /staff/me/password. Audited without the password.',
        security: [{ bearerAuth: [] }],
        params: staffParams,
        response: {
          200: z.object({ password: z.string(), expires_at: z.iso.datetime() }),
          ...errorResponses(401, 403, 404, 409, 501),
        },
      },
    },
    async (req, reply) => {
      const given = await giveOneTimePassword(req, req.params.id);
      return reply.header('cache-control', 'no-store').send(given);
    },
  );
};
