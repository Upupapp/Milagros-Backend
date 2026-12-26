import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { routeClass } from '../../src/plugins/security.ts';
import { retentionSweep } from '../../src/modules/retention/sweep.ts';
import { NICANOR, PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';

describe('hardening (Sprint 28)', () => {
  it('sends security headers and keeps personal responses out of shared caches', async () => {
    const app = await buildDemoApp();
    try {
      const h = bearer(await signIn(app, PERLITA));
      const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: h });
      assert.equal(me.headers['x-content-type-options'], 'nosniff');
      assert.equal(me.headers['x-frame-options'], 'DENY');
      assert.equal(me.headers['referrer-policy'], 'no-referrer');
      assert.equal(me.headers['cross-origin-resource-policy'], 'same-site');
      assert.match(String(me.headers['content-security-policy']), /default-src 'none'/);
      assert.equal(me.headers['cache-control'], 'no-store');
      assert.equal(me.headers['strict-transport-security'], undefined, 'HSTS only in production');
      const ac = await app.inject({ method: 'GET', url: '/api/v1/app-content' });
      assert.notEqual(ac.headers['cache-control'], 'no-store', 'public content keeps its own cache policy');
      const docs = await app.inject({ method: 'GET', url: '/docs/' });
      assert.equal(docs.headers['content-security-policy'], undefined, 'Swagger UI needs its scripts');
    } finally {
      await app.close();
    }
  });

  it('classifies routes for rate limits', () => {
    assert.equal(routeClass('POST', '/api/v1/dev/auth/sign-in'), 'auth');
    assert.equal(routeClass('POST', '/api/v1/citizen/register'), 'auth');
    assert.equal(routeClass('POST', '/api/v1/files?purpose=selfie'), 'upload');
    assert.equal(routeClass('GET', '/api/v1/posts'), 'read');
    assert.equal(routeClass('PATCH', '/api/v1/staff/faq/1'), 'write');
    assert.equal(routeClass('GET', '/api/v1/health/ready'), 'exempt');
    assert.equal(routeClass('POST', '/api/v1/payments/webhooks/mock'), 'exempt');
  });

  it('behind a trusted proxy, sign-in limits are per real client; a forged X-Forwarded-For is ignored when not trusted', async () => {
    const hit = (app: Awaited<ReturnType<typeof buildDemoApp>>, xff: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/dev/auth/sign-in',
        payload: { identifier: PERLITA, password: 'demo' },
        headers: { 'x-forwarded-for': xff },
      });
    const behindProxy = await buildDemoApp({
      RATE_LIMIT: 'on',
      RATE_LIMIT_AUTH_PER_MIN: 100,
      RATE_LIMIT_AUTH_IP_PER_MIN: 2,
      TRUST_PROXY: '1',
    });
    try {
      for (let i = 0; i < 2; i++) assert.equal((await hit(behindProxy, '203.0.113.10')).statusCode, 200);
      assert.equal((await hit(behindProxy, '203.0.113.10')).statusCode, 429, 'the same resident is limited');
      assert.equal((await hit(behindProxy, '203.0.113.20')).statusCode, 200, 'another resident behind the same proxy is not');
    } finally {
      await behindProxy.close();
    }
    const direct = await buildDemoApp({ RATE_LIMIT: 'on', RATE_LIMIT_AUTH_PER_MIN: 100, RATE_LIMIT_AUTH_IP_PER_MIN: 2 });
    try {
      assert.equal((await hit(direct, '203.0.113.30')).statusCode, 200);
      assert.equal((await hit(direct, '203.0.113.31')).statusCode, 200);
      assert.equal((await hit(direct, '203.0.113.32')).statusCode, 429, 'a client cannot dodge the limit by inventing X-Forwarded-For');
    } finally {
      await direct.close();
    }
  });

  it('rate limits per client and route class, with Retry-After, resetting each minute', async () => {
    const clock = new ManualClock('2026-10-04T01:00:10.000Z');
    const app = await buildDemoApp({ RATE_LIMIT: 'on', RATE_LIMIT_AUTH_PER_MIN: 3, RATE_LIMIT_READ_PER_MIN: 5 }, { clock });
    try {
      const signInRaw = () =>
        app.inject({ method: 'POST', url: '/api/v1/dev/auth/sign-in', payload: { identifier: PERLITA, password: 'demo' } });
      for (let i = 0; i < 3; i++) assert.equal((await signInRaw()).statusCode, 200);
      const blocked = await signInRaw();
      assert.equal(blocked.statusCode, 429);
      assert.equal(blocked.json().error.code, 'RATE_LIMITED');
      assert.equal(blocked.headers['retry-after'], '50');
      assert.equal(blocked.headers['ratelimit-remaining'], '0');
      // Reads are counted per signed-in user, not per IP.
      clock.advance(60_000);
      const p = bearer(await signIn(app, PERLITA));
      const n = bearer(await signIn(app, NICANOR));
      for (let i = 0; i < 5; i++) assert.equal((await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: p })).statusCode, 200);
      assert.equal((await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: p })).statusCode, 429);
      assert.equal(
        (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: n })).statusCode,
        200,
        'another user has their own budget',
      );
      for (let i = 0; i < 10; i++)
        assert.notEqual((await app.inject({ method: 'GET', url: '/api/v1/health/live' })).statusCode, 429, 'health is exempt');
      clock.advance(60_000);
      assert.equal((await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: p })).statusCode, 200, 'new minute');
    } finally {
      await app.close();
    }
  });

  it('caps bodies and answers malformed JSON in the error envelope', async () => {
    const app = await buildDemoApp();
    try {
      const big = await app.inject({
        method: 'POST',
        url: '/api/v1/citizen/register',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ pad: 'x'.repeat(1_100_000) }),
      });
      assert.equal(big.statusCode, 413);
      assert.equal(big.json().error.code, 'PAYLOAD_TOO_LARGE');
      const bad = await app.inject({
        method: 'POST',
        url: '/api/v1/citizen/register',
        headers: { 'content-type': 'application/json' },
        payload: '{"first_name":',
      });
      assert.equal(bad.statusCode, 400);
      assert.equal(bad.json().error.code, 'INVALID_JSON');
    } finally {
      await app.close();
    }
  });

  it('sweeps finished records past their retention period and expired generated files, and nothing else', async () => {
    const clock = new ManualClock('2026-10-04T01:00:00.000Z');
    const app = await buildDemoApp({}, { clock });
    const call = caller(app);
    try {
      const sa = bearer(await signIn(app, staff('sa')));
      const n = bearer(await signIn(app, NICANOR));
      const closed = (
        await call('POST', '/citizen/incidents', n, { client_uuid: randomUUID(), type: 'fire', description: 'Grass fire near the school' })
      ).json();
      const open = (
        await call('POST', '/citizen/incidents', n, { client_uuid: randomUUID(), type: 'flood', description: 'Water rising on the road' })
      ).json();
      assert.equal(
        (await call('POST', `/staff/incidents/${closed.ref}/transition`, sa, { to: 'Closed', remarks: 'Put out by the BFP' })).statusCode,
        200,
      );
      const exp = await call('POST', '/staff/exports', sa, { dataset: 'incidents' });
      await app.deps.background.drain();
      const fileId = (await call('GET', `/staff/exports/${exp.json().id}`, sa)).json().file_id as string;
      const rule = { keep_days: 365, action: 'delete', basis: 'Test rule' };
      assert.equal((await call('PUT', '/staff/settings/retention/incident_reports', sa, rule)).statusCode, 200);
      const first = await retentionSweep(app.deps);
      assert.deepEqual(first.deleted, {}, 'a new Delete rule waits 7 days');
      assert.ok(first.skipped.includes('incident_reports'));
      clock.advance(8 * 86_400_000);
      const second = await retentionSweep(app.deps);
      assert.deepEqual(second.deleted, { incident_reports: 0 }, 'inside the period');
      assert.ok(second.files_expired >= 1);
      assert.ok((await app.deps.store.repo(C.files).get(fileId))!.deleted_at, 'export file expired after 7 days');
      clock.advance(365 * 86_400_000);
      const r = await retentionSweep(app.deps);
      assert.deepEqual(r.deleted, { incident_reports: 1 });
      assert.ok(r.skipped.includes('audit_log') && r.skipped.includes('payments') && r.skipped.includes('resident_profiles'));
      assert.equal(await app.deps.store.repo(C.incidents).get(closed.id), null);
      assert.ok(await app.deps.store.repo(C.incidents).get(open.id), 'open incidents are never swept');
      const sa2 = bearer(await signIn(app, staff('sa')));
      assert.equal((await call('GET', '/staff/settings/retention', sa2)).json().last_sweep.deleted.incident_reports, 1);
    } finally {
      await app.close();
    }
  });
});
