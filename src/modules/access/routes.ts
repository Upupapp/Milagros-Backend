import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { NewPassword, PASSWORD_RULE } from '../../lib/password-policy.ts';
import { changeOwnPassword } from './own-password.ts';
import { sidebar, type Person } from './engine.ts';
import { requireStaff } from './service.ts';

export const TabGrantSchema = z
  .object({ subs: z.array(z.string()), items: z.record(z.string(), z.array(z.string())) })
  .meta({ id: 'TabGrant' });
export const ScopeSchema = z.union([z.literal('lgu'), z.array(z.string())]).meta({ id: 'Scope', description: "'lgu' or barangay names" });
export const PersonSchema = z
  .object({
    id: z.string().meta({ example: 'mswdo2' }),
    name: z.string(),
    role: z.string(),
    roleKey: z.string().optional(),
    superAdmin: z.boolean(),
    scope: ScopeSchema,
    tabs: z.record(z.string(), TabGrantSchema),
  })
  .meta({ id: 'Person', description: "The Admin Portal's Person shape (core/access.ts)" });

const SidebarTab = z.object({
  key: z.string(),
  label: z.string(),
  cluster: z.string(),
  lgu_only: z.boolean(),
  actions: z.array(z.string()),
  subs: z.array(z.object({ label: z.string(), slug: z.string() })),
  visible_barangays: z.array(z.string()).nullable().meta({ description: 'null = all 27' }),
});

/**
 * The portal asks for this again every few minutes and compares the two answers whole: when they differ, the person's access
 * changed and its open pages start over (a check-in too). So no time or counter goes in here.
 */
export const StaffMe = z
  .object({
    person: PersonSchema,
    sidebar: z.array(SidebarTab),
    viewing_as: z.object({ person_id: z.string(), name: z.string() }).nullable(),
    actor: z.object({ person_id: z.string(), name: z.string() }),
  })
  .meta({ id: 'StaffMe', description: 'Access of the person that applies (the viewed-as person during view-as).' });

export function staffMeDto(person: Person, viewingAs: { person_id: string; name: string } | null, actor: Person) {
  return { person, sidebar: sidebar(person), viewing_as: viewingAs, actor: { person_id: actor.id, name: actor.name } };
}

export const accessRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/staff/me',
    {
      schema: {
        tags: ['access'],
        operationId: 'getStaffMe',
        summary: 'My staff access: Person (grants tree, scope) and sidebar',
        description:
          'Super Admins may send `X-View-As: <person id>` to see the portal as someone else (start it with `POST /staff/view-as/{id}`; every write while viewing as is audited under the real actor).',
        security: [{ bearerAuth: [] }],
        headers: z.object({ 'x-view-as': z.string().optional() }),
        response: { 200: StaffMe, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => {
      const ctx = await requireStaff(req);
      return staffMeDto(
        ctx.person,
        ctx.viewingAs ? { person_id: ctx.viewingAs.person_id, name: ctx.viewingAs.display_name } : null,
        ctx.actor,
      );
    },
  );
  app.post(
    '/staff/me/password',
    {
      config: { temporaryPassword: true },
      schema: {
        tags: ['access'],
        operationId: 'changeMyStaffPassword',
        summary: 'Change my own password (any signed-in staff member)',
        description:
          'W11. Your other sessions are signed out (`sessions_ended`) and this one stays; `session_kept` false means you have to sign in again. ' +
          '400: CURRENT_PASSWORD_WRONG, PASSWORD_SAME, VALIDATION_FAILED. 403 VIEW_AS_FORBIDDEN while viewing as someone else; ONE_TIME_PASSWORD_EXPIRED after 24 hours. ' +
          'With a one-time password every other route answers 403 PASSWORD_CHANGE_REQUIRED until this one is used. ' +
          '501 when this server cannot change passwords (`password_change` of GET /auth/methods). Limited like sign-in.',
        security: [{ bearerAuth: [] }],
        body: z.object({
          current_password: z.string().min(1).max(128).meta({ example: 'Sample-Pass1' }),
          new_password: NewPassword.meta({
            description: PASSWORD_RULE.replace('`/password`', '`/new_password`'),
            example: 'Sample-Pass2',
          }),
        }),
        response: {
          200: z.object({ changed: z.literal(true), sessions_ended: z.number().int(), session_kept: z.boolean() }),
          ...errorResponses(400, 401, 403, 429, 501),
        },
      },
    },
    async (req) => changeOwnPassword(req, req.body),
  );
};
