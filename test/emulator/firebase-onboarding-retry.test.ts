import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it, mock } from 'node:test';
import { getApps, deleteApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { buildTestApp } from '../helpers.ts';

it(
  'definitive precreation signup rejection and proven absence permit one explicit same-key retry',
  { skip: process.env['MILAGROS_FIREBASE_EMULATOR_TEST'] !== 'true', timeout: 60000 },
  async () => {
    for (const key of ['FIREBASE_AUTH_EMULATOR_HOST', 'FIRESTORE_EMULATOR_HOST'])
      assert.match(process.env[key] ?? '', /^127\.0\.0\.1:\d+$/);
    const project = 'demo-milagros-onboarding',
      email = `retry-${randomUUID()}@example.test`;
    const app = await buildTestApp({
      AUTH_PROVIDER: 'firebase',
      FIREBASE_PROJECT_ID: project,
      FIREBASE_WEB_API_KEY: 'local',
      FIREBASE_CITIZEN_ONBOARDING: 'true',
      FIREBASE_ONBOARDING_EMAIL_ALLOWLIST: email,
    });
    const sdk = getApps().find((a) => a.name === `milagros-${project}`)!;
    const body = {
      client_uuid: randomUUID(),
      first_name: 'Synthetic',
      last_name: 'Retry',
      birthdate: '2009-01-01',
      sex: 'Prefer not',
      mobile: '09900001239',
      email,
      password: 'synthetic-password-only',
      barangay: 'Tawad',
      terms_accepted: true,
    };
    const original = globalThis.fetch;
    let rejectOnce = true,
      signupDispatches = 0;
    const transport = mock.method(globalThis, 'fetch', (async (...args: Parameters<typeof fetch>) => {
      if (String(args[0]).includes('accounts:signUp?')) {
        signupDispatches++;
        if (rejectOnce) {
          rejectOnce = false;
          return Response.json({ error: { message: 'OPERATION_NOT_ALLOWED' } }, { status: 400 });
        }
      }
      return original(...args);
    }) as typeof fetch);
    try {
      const first = await app.inject({ method: 'POST', url: '/api/v1/citizen/register', payload: body });
      assert.equal(first.statusCode, 503, `HTTP ${first.statusCode}; body omitted`);
      await assert.rejects(getAuth(sdk).getUserByEmail(email), { code: 'auth/user-not-found' });
      const retry = await app.inject({ method: 'POST', url: '/api/v1/citizen/register', payload: body });
      assert.equal(
        retry.statusCode,
        201,
        'explicit same-key retry after definitive rejection/absence must recover: ' + `HTTP ${retry.statusCode}; body omitted`,
      );
      assert.equal(signupDispatches, 2, 'one rejected call, one actual creation; no automatic replay');
      const repeated = await app.inject({ method: 'POST', url: '/api/v1/citizen/register', payload: body });
      assert.equal(repeated.statusCode, 200);
      assert.equal(repeated.json().me.account.id, retry.json().me.account.id);
      assert.equal(signupDispatches, 2);
    } finally {
      transport.mock.restore();
      await app.close();
      await deleteApp(sdk);
    }
  },
);
