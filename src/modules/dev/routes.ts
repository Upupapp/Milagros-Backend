import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { AuthError } from '../../ports/auth.ts';
import { DEMO_PASSWORD } from '../../adapters/auth/mock/mock-auth.ts';
import { PEOPLE } from '../access/portal/people.ts';
import { TABS } from '../access/portal/nav.ts';
import { accessLevelOf } from '../identity/access-level.ts';
import { fullName } from '../identity/service.ts';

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
  const { auth, store } = app.deps;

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
        const issued = await auth.signIn(req.body.identifier, req.body.password, async (identity) => {
          const u = await store.repo(C.users).findOne({ auth_uid: identity.uid });
          if (u?.disabled_at) throw new AppError(401, 'ACCOUNT_DISABLED', 'This account is disabled');
          return u?.token_version ?? 0;
        });
        const user = await store.repo(C.users).findOne({ auth_uid: issued.identity.uid });
        return {
          token: issued.token,
          token_type: 'Bearer' as const,
          expires_at: issued.expiresAt.toISOString(),
          user: user ? { id: user.id, kind: user.kind, display_name: user.display_name, person_id: user.person_id } : null,
        };
      } catch (err) {
        if (err instanceof AuthError) throw new AppError(401, err.code, err.message);
        throw err;
      }
    },
  );

  app.get(
    '/dev/users',
    {
      schema: {
        tags: ['dev'],
        operationId: 'devListUsers',
        summary: 'Demo accounts (citizens and staff) for local sign-in',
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
            ? [{ resident_no: a.resident_no, name: fullName(a), email: u.email, mobile: u.mobile, barangay: a.barangay, status: a.status, access_level: accessLevelOf(a.status), scenario: a.demo_scenario }]
            : [];
        })
        .sort((a, b) => a.resident_no.localeCompare(b.resident_no));
      const staff = users
        .filter((u) => u.kind === 'staff' && u.person_id)
        .flatMap((u) => {
          const p = PEOPLE.find((x) => x.id === u.person_id);
          return p
            ? [{ person_id: p.id, name: p.name, role: p.role, email: u.email, super_admin: p.superAdmin, scope: p.scope, tabs: p.superAdmin ? TABS.length : Object.keys(p.tabs).length }]
            : [];
        })
        .sort((a, b) => PEOPLE.findIndex((p) => p.id === a.person_id) - PEOPLE.findIndex((p) => p.id === b.person_id));
      return { password: DEMO_PASSWORD, citizens, staff };
    },
  );
};
