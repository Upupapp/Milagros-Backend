/**
 * v1.1 auth sessions (Rhowel's M1 asks): production sign-in, refresh-token rotation, per-session sign-out, device
 * unregistration without a session, and auth rate limits per identifier with a per-IP ceiling.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { authIdentifierOf, routeClass } from '../../src/plugins/security.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';

const HOUR = 3_600_000;
type Session = {
  token: string;
  refresh_token: string;
  session_id: string;
  expires_at: string;
  refresh_expires_at: string;
  user: { id: string } | null;
};

async function session(app: FastifyInstance, identifier = PERLITA, password = 'demo'): Promise<Session> {
  const r = await app.inject({ method: 'POST', url: '/api/v1/auth/sign-in', payload: { method: 'password', identifier, password } });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
}
const me = (app: FastifyInstance, token: string) => app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: bearer(token) });
const refresh = (app: FastifyInstance, refresh_token: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: '/api/v1/auth/refresh', headers, payload: { refresh_token } });
const addDevice = (app: FastifyInstance, token: string, push_token: string) =>
  app.inject({ method: 'POST', url: '/api/v1/devices', headers: bearer(token), payload: { push_token, platform: 'android' } });
const deviceTokens = async (app: FastifyInstance) => (await app.deps.store.repo(C.devices).all()).map((d) => d.push_token).sort();

describe('v1.1 production sign-in (POST /auth/sign-in, /auth/otp/start, GET /auth/methods)', () => {
  it('password sign-in starts a session with a refresh token; wrong password is INVALID_CREDENTIALS', async () => {
    const app = await buildDemoApp();
    try {
      const { dev_accounts: dev, ...methods } = (await app.inject({ method: 'GET', url: '/api/v1/auth/methods' })).json();
      assert.deepEqual(methods, {
        provider: 'mock',
        password: true,
        phone_otp: true,
        refresh: true,
        password_change: true,
        password_reset: true,
        staff_password_link: false,
        staff_accounts: true,
      });
      assert.ok(dev.items.length > 0, 'v1.1.5: dev accounts with mock auth outside production (see v115.test.ts)');
      const s = await session(app);
      assert.ok(s.token && s.refresh_token.startsWith('mrt_') && s.session_id);
      assert.ok(new Date(s.refresh_expires_at) > new Date(s.expires_at));
      assert.equal(s.user?.id !== undefined, true);
      assert.equal((await me(app, s.token)).json().access_level, 'Verified');
      const bad = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/sign-in',
        payload: { method: 'password', identifier: PERLITA, password: 'nope' },
      });
      assert.equal(bad.statusCode, 401);
      assert.equal(bad.json().error.code, 'INVALID_CREDENTIALS');
      const unknown = await app.inject({ method: 'POST', url: '/api/v1/auth/sign-in', payload: { method: 'magic', identifier: PERLITA } });
      assert.equal(unknown.statusCode, 400);
      // A stale Bearer on the sign-in call is ignored, not a 401.
      const stale = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/sign-in',
        headers: bearer('garbage'),
        payload: { method: 'password', identifier: PERLITA, password: 'demo' },
      });
      assert.equal(stale.statusCode, 200);
    } finally {
      await app.close();
    }
  });

  it('phone OTP: start returns a challenge (dev_code with mock auth); sign-in with the code creates the identity once', async () => {
    const app = await buildDemoApp();
    try {
      const start = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/start', payload: { phone: '+63 917 555 0199' } });
      assert.equal(start.statusCode, 200, start.body);
      assert.equal(start.json().phone, '09175550199');
      const first = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/sign-in',
        payload: { method: 'otp', challenge_id: start.json().challenge_id, code: start.json().dev_code },
      });
      assert.equal(first.statusCode, 200, first.body);
      assert.equal(first.json().identity_created, true);
      assert.equal(first.json().user, null, 'not registered yet');
      assert.equal((await me(app, first.json().token)).json().registered, false);
      const again = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/sign-in',
        payload: { method: 'otp', challenge_id: start.json().challenge_id, code: start.json().dev_code },
      });
      assert.equal(again.json().error.code, 'OTP_INVALID', 'a challenge is single-use');
      const bad = await app.inject({ method: 'POST', url: '/api/v1/auth/otp/start', payload: { phone: '12345678901' } });
      assert.equal(bad.json().error.code, 'INVALID_PHONE');
    } finally {
      await app.close();
    }
  });

  it('register (mock) also returns a refresh token and session', async () => {
    const app = await buildDemoApp();
    try {
      const r = await app.inject({
        method: 'POST',
        url: '/api/v1/citizen/register',
        payload: {
          first_name: 'Juana',
          last_name: 'Sesyon',
          birthdate: '1995-03-12',
          sex: 'Female',
          mobile: '0917 555 0177',
          barangay: 'Tawad',
          password: 'Correct-Horse1',
          terms_accepted: true,
        },
      });
      assert.equal(r.statusCode, 201, r.body);
      assert.ok(r.json().refresh_token && r.json().session_id);
      assert.equal((await refresh(app, r.json().refresh_token)).statusCode, 200);
    } finally {
      await app.close();
    }
  });
});

describe('v1.1 POST /auth/refresh (rotation)', () => {
  it('rotates: new access + refresh token, same session; works with an expired Bearer attached', async () => {
    const clock = new ManualClock('2026-10-04T01:00:00Z');
    const app = await buildDemoApp({}, { clock });
    try {
      const s = await session(app);
      clock.advance(13 * HOUR);
      assert.equal((await me(app, s.token)).json().error.code, 'TOKEN_EXPIRED');
      const r = await refresh(app, s.refresh_token, bearer(s.token));
      assert.equal(r.statusCode, 200, r.body);
      const n = r.json() as Session;
      assert.equal(n.session_id, s.session_id);
      assert.notEqual(n.refresh_token, s.refresh_token);
      assert.equal((await me(app, n.token)).statusCode, 200);
    } finally {
      await app.close();
    }
  });

  it('reuse of a spent refresh token closes the session (theft); unknown / expired / signed-out-everywhere are refused', async () => {
    const clock = new ManualClock('2026-10-04T01:00:00Z');
    const app = await buildDemoApp({}, { clock });
    try {
      const s = await session(app);
      const n = (await refresh(app, s.refresh_token)).json() as Session;
      const reused = await refresh(app, s.refresh_token);
      assert.equal(reused.statusCode, 401);
      assert.equal(reused.json().error.code, 'REFRESH_REUSED');
      assert.equal((await refresh(app, n.refresh_token)).json().error.code, 'REFRESH_REVOKED', 'the newest token in that session dies too');
      assert.equal((await me(app, n.token)).json().error.code, 'SESSION_REVOKED', 'and its access tokens');

      assert.equal((await refresh(app, 'mrt_not-a-real-token-at-all')).json().error.code, 'REFRESH_INVALID');

      const old = await session(app);
      clock.advance(31 * 24 * HOUR);
      assert.equal((await refresh(app, old.refresh_token)).json().error.code, 'REFRESH_EXPIRED');

      const a = await session(app);
      assert.equal(
        (await app.inject({ method: 'POST', url: '/api/v1/auth/sign-out', headers: bearer(a.token), payload: { all: true } })).json()
          .signed_out,
        'all',
      );
      assert.equal((await refresh(app, a.refresh_token)).json().error.code, 'REFRESH_REVOKED');
    } finally {
      await app.close();
    }
  });

  it('a disabled account cannot refresh', async () => {
    const app = await buildDemoApp();
    try {
      const victim = await session(app, 'tawad1@milagros-admin.test');
      const sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
      assert.equal(
        (await app.inject({ method: 'PATCH', url: '/api/v1/staff/users/tawad1', headers: sa, payload: { disabled: true } })).statusCode,
        200,
      );
      const r = await refresh(app, victim.refresh_token);
      assert.equal(r.statusCode, 401);
      assert.match(r.json().error.code, /ACCOUNT_DISABLED|REFRESH_REVOKED/);
    } finally {
      await app.close();
    }
  });
});

describe('v1.1 POST /auth/sign-out (this session only)', () => {
  it('revokes only the current session and drops only its devices', async () => {
    const app = await buildDemoApp();
    try {
      const phoneA = await session(app);
      const phoneB = await session(app);
      assert.equal((await addDevice(app, phoneA.token, 'push-token-phone-A')).statusCode, 201);
      assert.equal((await addDevice(app, phoneB.token, 'push-token-phone-B')).statusCode, 201);
      const out = await app.inject({ method: 'POST', url: '/api/v1/auth/sign-out', headers: bearer(phoneA.token), payload: {} });
      assert.equal(out.statusCode, 200, out.body);
      assert.deepEqual(out.json(), { signed_out: 'session', devices_removed: 1 });
      assert.equal((await me(app, phoneA.token)).json().error.code, 'SESSION_REVOKED');
      assert.equal((await refresh(app, phoneA.refresh_token)).json().error.code, 'REFRESH_REVOKED');
      assert.equal((await me(app, phoneB.token)).statusCode, 200, 'the other phone stays signed in');
      assert.deepEqual(await deviceTokens(app), ['push-token-phone-B']);
      // Signing out again (stale token, nothing else) is harmless.
      const again = await app.inject({ method: 'POST', url: '/api/v1/auth/sign-out', headers: bearer(phoneA.token) });
      assert.deepEqual(again.json(), { signed_out: 'none', devices_removed: 0 });
    } finally {
      await app.close();
    }
  });

  it('with an expired access token, the refresh token identifies the session', async () => {
    const clock = new ManualClock('2026-10-04T01:00:00Z');
    const app = await buildDemoApp({}, { clock });
    try {
      const s = await session(app);
      await addDevice(app, s.token, 'push-token-expiring');
      clock.advance(13 * HOUR);
      const out = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/sign-out',
        headers: bearer(s.token),
        payload: { refresh_token: s.refresh_token },
      });
      assert.deepEqual(out.json(), { signed_out: 'session', devices_removed: 1 });
      assert.equal((await refresh(app, s.refresh_token)).json().error.code, 'REFRESH_REVOKED');
    } finally {
      await app.close();
    }
  });

  it('all: true signs out every session and unregisters every device; it needs a valid token', async () => {
    const app = await buildDemoApp();
    try {
      const a = await session(app);
      const b = await session(app);
      await addDevice(app, a.token, 'push-token-all-A');
      await addDevice(app, b.token, 'push-token-all-B');
      assert.equal((await app.inject({ method: 'POST', url: '/api/v1/auth/sign-out', payload: { all: true } })).statusCode, 401);
      const out = await app.inject({ method: 'POST', url: '/api/v1/auth/sign-out', headers: bearer(a.token), payload: { all: true } });
      assert.deepEqual(out.json(), { signed_out: 'all', devices_removed: 2 });
      assert.equal((await me(app, b.token)).json().error.code, 'TOKEN_REVOKED');
      assert.deepEqual(await deviceTokens(app), []);
    } finally {
      await app.close();
    }
  });

  it('disabling a staff user drops their devices', async () => {
    const app = await buildDemoApp();
    try {
      const victim = await session(app, 'tawad1@milagros-admin.test');
      await addDevice(app, victim.token, 'push-token-staff-tawad1');
      const sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
      await app.inject({ method: 'PATCH', url: '/api/v1/staff/users/tawad1', headers: sa, payload: { disabled: true } });
      assert.deepEqual(await deviceTokens(app), []);
    } finally {
      await app.close();
    }
  });

  it('tokens minted before v1.1 (no session id) are revoked by their jti', async () => {
    const app = await buildDemoApp();
    try {
      const identity = (await app.deps.auth.findIdentity(PERLITA))!;
      const legacy = (await app.deps.auth.verifyToken((await session(app)).token)).identity;
      assert.equal(legacy.uid, identity.uid);
      // Forge an old-style token: same signer, no sid claim.
      const { signJwt } = await import('../../src/lib/jwt.ts');
      const secret = (app.deps.auth as unknown as { secret: string }).secret;
      const now = Math.floor(Date.now() / 1000);
      const old = signJwt({ iss: 'milagros-mock-auth', sub: identity.uid, iat: now, exp: now + 3600, tv: 0, jti: 'legacy-jti-1' }, secret);
      assert.equal((await me(app, old)).statusCode, 200);
      assert.equal((await app.inject({ method: 'POST', url: '/api/v1/auth/sign-out', headers: bearer(old) })).json().signed_out, 'session');
      assert.equal((await me(app, old)).json().error.code, 'SESSION_REVOKED');
    } finally {
      await app.close();
    }
  });
});

describe('v1.1 DELETE /devices (by push token, no session needed)', () => {
  it('unregisters with no token, with an expired token and with a revoked one; unknown tokens are 204 too', async () => {
    const clock = new ManualClock('2026-10-04T01:00:00Z');
    const app = await buildDemoApp({}, { clock });
    try {
      const s = await session(app);
      await addDevice(app, s.token, 'push-token-del-1');
      await addDevice(app, s.token, 'push-token-del-2');
      await addDevice(app, s.token, 'push-token-del-3');
      const del = (push_token: string, headers: Record<string, string> = {}) =>
        app.inject({ method: 'DELETE', url: '/api/v1/devices', headers, payload: { push_token } });
      assert.equal((await del('push-token-del-1')).statusCode, 204);
      clock.advance(13 * HOUR);
      assert.equal((await del('push-token-del-2', bearer(s.token))).statusCode, 204, 'expired token ignored');
      const t = (await session(app)).token;
      await app.inject({ method: 'POST', url: '/api/v1/auth/sign-out', headers: bearer(t) });
      assert.equal((await del('push-token-del-3', bearer(t))).statusCode, 204, 'revoked token ignored');
      assert.equal((await del('push-token-never-seen')).statusCode, 204);
      assert.deepEqual(await deviceTokens(app), []);
      assert.equal(routeClass('DELETE', '/api/v1/devices'), 'auth');
      assert.equal(routeClass('DELETE', '/api/v1/devices/abc'), 'write');
    } finally {
      await app.close();
    }
  });

  it('is rate-limited per push token', async () => {
    const app = await buildDemoApp({ RATE_LIMIT: 'on', RATE_LIMIT_AUTH_PER_MIN: 2, RATE_LIMIT_AUTH_IP_PER_MIN: 50 });
    try {
      const del = () => app.inject({ method: 'DELETE', url: '/api/v1/devices', payload: { push_token: 'push-token-hammered' } });
      assert.equal((await del()).statusCode, 204);
      assert.equal((await del()).statusCode, 204);
      assert.equal((await del()).statusCode, 429);
      assert.equal(
        (await app.inject({ method: 'DELETE', url: '/api/v1/devices', payload: { push_token: 'push-token-other-1' } })).statusCode,
        204,
        'another token has its own budget',
      );
    } finally {
      await app.close();
    }
  });
});

describe('v1.1 auth rate limits: per identifier, with a per-IP ceiling', () => {
  it('normalises identifiers: mobile spellings and email case share a budget', () => {
    assert.equal(authIdentifierOf({ identifier: '0919 000 9002' }), authIdentifierOf({ identifier: '+63 919 000 9002' }));
    assert.equal(authIdentifierOf({ mobile: '639190009002' }), authIdentifierOf({ phone: '09190009002' }));
    assert.equal(
      authIdentifierOf({ identifier: ' Perlita.Quiambao@Example.com ' }),
      authIdentifierOf({ email: 'perlita.quiambao@example.com' }),
    );
    assert.match(authIdentifierOf({ refresh_token: 'mrt_secret_value_here' })!, /^r:/);
    assert.ok(!authIdentifierOf({ refresh_token: 'mrt_secret_value_here' })!.includes('secret'), 'tokens are hashed');
    assert.equal(authIdentifierOf({}), null);
  });

  it('many residents on one Wi-Fi can register and sign in; one identifier is still limited; the IP ceiling holds', async () => {
    // A fixed clock: the limits count per clock minute, so a run that crossed a minute boundary reset the window and
    // the ceiling check saw 401 instead of 429 (seen on a busy machine, 23 Nov 2026).
    const app = await buildDemoApp(
      { RATE_LIMIT: 'on', RATE_LIMIT_AUTH_PER_MIN: 3, RATE_LIMIT_AUTH_IP_PER_MIN: 12 },
      { clock: new ManualClock('2026-11-23T08:00:00.000Z') },
    );
    try {
      // Eight residents register from the same IP (previously the 4th would get 429).
      for (let i = 0; i < 8; i++) {
        const r = await app.inject({
          method: 'POST',
          url: '/api/v1/citizen/register',
          payload: {
            first_name: 'Kapitbahay',
            last_name: `Numero${i}`,
            birthdate: '1990-01-01',
            sex: 'Male',
            mobile: `0917 555 02${String(i).padStart(2, '0')}`,
            barangay: 'Tawad',
            password: 'Correct-Horse1',
            terms_accepted: true,
          },
        });
        assert.equal(r.statusCode, 201, `resident ${i}: ${r.body}`);
      }
      // One identifier: 3 attempts, then 429, even under two spellings.
      const attempt = (identifier: string) =>
        app.inject({ method: 'POST', url: '/api/v1/auth/sign-in', payload: { method: 'password', identifier, password: 'wrong' } });
      assert.equal((await attempt('0917 555 0300')).statusCode, 401);
      assert.equal((await attempt('+63 917 555 0300')).statusCode, 401);
      assert.equal((await attempt('09175550300')).statusCode, 401);
      const blocked = await attempt('0917-555-0300');
      assert.equal(blocked.statusCode, 429);
      assert.equal(blocked.json().error.code, 'RATE_LIMITED');
      // IP ceiling: 8 + 4 = 12 auth calls this minute from this IP; the next one, for a fresh identifier, is refused.
      const ceiling = await attempt('fresh.person@example.com');
      assert.equal(ceiling.statusCode, 429);
      assert.equal(ceiling.json().error.details.limit_per_minute, 12);
    } finally {
      await app.close();
    }
  });
});
