import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import contract from '../fixtures/auth-me.contract.json' with { type: 'json' };
import { C } from '../../src/data/collections.ts';
import { signJwt } from '../../src/lib/jwt.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { NICANOR, PERLITA, bearer, buildDemoApp, buildTestApp, signIn } from '../helpers.ts';

const pick = (me: Record<string, unknown>) => ({ status: me.status, access_level: me.access_level, capabilities: me.capabilities });

describe('mock auth: sign-in and /auth/me', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00Z');
  before(async () => {
    app = await buildDemoApp({ AUTH_TOKEN_TTL_S: '3600' }, { clock });
  });
  after(() => app.close());

  it('verified demo citizen: /auth/me matches the §4a fixture', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: bearer(await signIn(app, PERLITA)) });
    assert.equal(res.statusCode, 200);
    const me = res.json();
    assert.deepEqual(pick(me), contract.verified);
    assert.equal(me.kind, 'citizen');
    assert.equal(me.registered, true);
    assert.equal(me.account.resident_no, 'MM-RES-2024-9002');
    assert.equal(me.account.barangay, 'Matanglad');
  });

  it('pending demo citizen: Unverified, may report incidents, no Dokyu/Tulong', async () => {
    const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: bearer(await signIn(app, NICANOR)) })).json();
    assert.deepEqual(pick(me), contract.unverified);
  });

  it('/auth/me keys are exactly the §4a field names', async () => {
    const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: bearer(await signIn(app, PERLITA)) })).json();
    for (const key of ['status', 'access_level', 'capabilities']) assert.ok(key in me, key);
    assert.deepEqual(Object.keys(me.capabilities).sort(), Object.keys(contract.verified.capabilities).sort());
  });

  it('signs in by mobile in any common format', async () => {
    for (const id of ['09190009002', '0919 000 9002', '+63 919 000 9002']) {
      const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: bearer(await signIn(app, id)) })).json();
      assert.equal(me.account.resident_no, 'MM-RES-2024-9002', id);
    }
  });

  it('staff demo users sign in; /auth/me reports kind staff with no citizen tier', async () => {
    const me = (
      await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: bearer(await signIn(app, 'mswdo2@milagros-admin.test')) })
    ).json();
    assert.equal(me.kind, 'staff');
    assert.deepEqual(me.staff, { person_id: 'mswdo2', display_name: 'MSWDO Staff 2' });
    assert.equal(me.access_level, null);
    assert.equal(me.capabilities.dokyu, false);
  });

  it('wrong password and unknown user both → 401 INVALID_CREDENTIALS with the same message', async () => {
    const a = await app.inject({ method: 'POST', url: '/api/v1/dev/auth/sign-in', payload: { identifier: PERLITA, password: 'nope' } });
    const b = await app.inject({
      method: 'POST',
      url: '/api/v1/dev/auth/sign-in',
      payload: { identifier: 'ghost@example.com', password: 'demo' },
    });
    assert.equal(a.statusCode, 401);
    assert.equal(b.statusCode, 401);
    assert.equal(a.json().error.code, 'INVALID_CREDENTIALS');
    assert.equal(a.json().error.message, b.json().error.message);
  });

  it('sign-in validates its body', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/dev/auth/sign-in', payload: { identifier: 'x' } });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error.code, 'VALIDATION_FAILED');
  });

  it('no token → 401 on /auth/me (guest is client-only)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/me' });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().error.code, 'UNAUTHORIZED');
  });

  it('malformed header, garbage token, tampered token, foreign-secret token → 401 INVALID_TOKEN', async () => {
    const good = await signIn(app, PERLITA);
    const [h, p, s] = good.split('.');
    const tampered = `${h}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p!, 'base64url').toString()), sub: 'someone-else' })).toString('base64url')}.${s}`;
    const foreign = signJwt({ iss: 'milagros-mock-auth', sub: 'x', iat: 1791080000, exp: 1791090000 }, 'z'.repeat(40));
    for (const authorization of ['Token abc', 'Bearer', 'Bearer not.a.jwt', `Bearer ${tampered}`, `Bearer ${foreign}`]) {
      const res = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization } });
      assert.equal(res.statusCode, 401, authorization);
      assert.equal(res.json().error.code, 'INVALID_TOKEN', authorization);
    }
  });

  it('an invalid token is 401 even on public routes (never silently downgraded to guest)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/barangays', headers: { authorization: 'Bearer junk' } });
    assert.equal(res.statusCode, 401);
  });

  it('expired token → 401 TOKEN_EXPIRED', async () => {
    const token = await signIn(app, PERLITA);
    clock.advance(3600 * 1000);
    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: bearer(token) });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().error.code, 'TOKEN_EXPIRED');
    clock.set('2026-10-04T01:00:00Z');
  });

  it('bumping token_version revokes earlier tokens; disabling the user blocks sign-in and tokens', async () => {
    const users = app.deps.store.repo(C.users);
    const token = await signIn(app, 'tawad1@milagros-admin.test');
    const u = (await users.findOne({ person_id: 'tawad1' }))!;
    await users.update(u.id, { token_version: u.token_version + 1 });
    const revoked = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: bearer(token) });
    assert.equal(revoked.json().error.code, 'TOKEN_REVOKED');
    const fresh = await signIn(app, 'tawad1@milagros-admin.test');
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: bearer(fresh) })).statusCode, 200);

    await users.update(u.id, { disabled_at: '2026-10-04T01:00:00Z' });
    assert.equal(
      (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: bearer(fresh) })).json().error.code,
      'ACCOUNT_DISABLED',
    );
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/v1/dev/auth/sign-in',
      payload: { identifier: 'tawad1@milagros-admin.test', password: 'demo' },
    });
    assert.equal(blocked.statusCode, 401);
    assert.equal(blocked.json().error.code, 'ACCOUNT_DISABLED');
    await users.update(u.id, { disabled_at: null });
  });

  it('GET /dev/users lists the synthetic demo accounts like the portal picker', async () => {
    const body = (await app.inject({ method: 'GET', url: '/api/v1/dev/users' })).json();
    assert.equal(body.password, 'demo');
    assert.deepEqual(
      body.citizens.map((c: { resident_no: string }) => c.resident_no),
      [
        'MM-RES-2024-9001',
        'MM-RES-2024-9002',
        'MM-RES-2024-9002-DUP',
        // v1.1.1: portal E2E residents in Tawad and Bacolod.
        'MM-RES-2024-9101',
        'MM-RES-2024-9102',
        'MM-RES-2024-9103',
        'MM-RES-2024-9103-DUP',
        'MM-RES-2024-9111',
        'MM-RES-2024-9112',
        'MM-RES-2024-9113',
        'MM-RES-2024-9113-DUP',
      ],
    );
    assert.deepEqual(
      body.staff.map((s: { person_id: string }) => s.person_id),
      [
        'sa',
        'mswdo2',
        'mswdo-head',
        'tawad1',
        'editor1',
        'viewer',
        'mdrrmo-head',
        'mdrrmo1',
        'treasurer1',
        'tawadtreas',
        'mcr1',
        'mcr-head',
        'mio1',
        'miostaff1',
        'mpdc1',
      ],
    ); // v1.1.6: + server-side Treasurers; BE-12: + the portal's MSWDO Head; Sakuna step 7: + the MPDC head (7799c6d), Civil Registrar staff (its head since 25 Dec 2026); BE-13: + Information office head and staff; BE-14 (proposed): + the portal's MDRRMO Head and Staff 1 (a446300)
    const sa = body.staff.find((s: { person_id: string }) => s.person_id === 'sa');
    assert.equal(sa.super_admin, true);
    assert.equal(sa.tabs, 14);
    for (const c of body.citizens) assert.match(c.email, /@example\.com$/, 'synthetic emails only');
  });

  it('auth routes are documented with bearer security', async () => {
    const doc = (await app.inject({ method: 'GET', url: '/openapi.json' })).json();
    assert.deepEqual(doc.paths['/api/v1/auth/me'].get.security, [{ bearerAuth: [] }]);
    assert.ok(doc.components.securitySchemes.bearerAuth);
    for (const p of [
      '/api/v1/citizen/register',
      '/api/v1/devices',
      '/api/v1/devices/{id}',
      '/api/v1/dev/auth/sign-in',
      '/api/v1/dev/users',
    ])
      assert.ok(doc.paths[p], p);
  });
});

describe('dev routes are absent unless AUTH_PROVIDER=mock outside production', () => {
  it('AUTH_PROVIDER=none: /dev/* → 404 and every token → 401', async () => {
    const app = await buildTestApp({ AUTH_PROVIDER: 'none' });
    for (const [method, url] of [
      ['POST', '/api/v1/dev/auth/sign-in'],
      ['GET', '/api/v1/dev/users'],
    ] as const) {
      const res = await app.inject({ method, url, payload: method === 'POST' ? { identifier: PERLITA, password: 'demo' } : undefined });
      assert.equal(res.statusCode, 404, url);
    }
    const doc = (await app.inject({ method: 'GET', url: '/openapi.json' })).json();
    assert.ok(!Object.keys(doc.paths).some((p) => p.includes('/dev/')), 'no dev paths in the spec');
    const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: bearer('a.b.c') });
    assert.equal(me.statusCode, 401);
    await app.close();
  });

  it('NODE_ENV=production refuses mock auth at boot', async () => {
    await assert.rejects(buildTestApp({ NODE_ENV: 'production' }), /mock auth is not allowed/);
  });

  it('NODE_ENV=production with AUTH_PROVIDER=none: /dev/* unreachable', async () => {
    const app = await buildTestApp({ NODE_ENV: 'production', AUTH_PROVIDER: 'none' });
    const res = await app.inject({ method: 'GET', url: '/api/v1/dev/users' });
    assert.equal(res.statusCode, 404);
    await app.close();
  });
});
