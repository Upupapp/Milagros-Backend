import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildTestApp } from '../helpers.ts';
import { parseConfig } from '../../src/config/env.ts';

describe('health and platform', () => {
  let app: FastifyInstance;
  before(async () => {
    app = await buildTestApp();
  });
  after(() => app.close());

  it('GET /api/v1/health/live → 200', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/health/live' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.status, 'ok');
    assert.equal(typeof body.uptime_s, 'number');
  });

  it('GET /api/v1/health/ready reports the local adapters', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/health/ready' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.status, 'ok');
    // npm run test:pg-routes runs this file with the Postgres store.
    const data = process.env['MILAGROS_TEST_DATA_ADAPTER'] === 'postgres' ? 'postgres' : 'memory';
    assert.deepEqual(body.adapters, { data, auth: 'mock', storage: 'memory', notify: 'mock', payments: 'mock' });
  });

  it('unknown routes use the error envelope', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/nope?x=1' });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), { error: { code: 'NOT_FOUND', message: 'This page or action does not exist.' } });
  });

  it('every response carries a request id, honouring a safe incoming one', async () => {
    const minted = await app.inject({ method: 'GET', url: '/api/v1/health/live' });
    assert.match(String(minted.headers['x-request-id']), /^[0-9a-f-]{36}$/);
    const echoed = await app.inject({ method: 'GET', url: '/api/v1/health/live', headers: { 'x-request-id': 'portal-123' } });
    assert.equal(echoed.headers['x-request-id'], 'portal-123');
    const unsafe = await app.inject({ method: 'GET', url: '/api/v1/health/live', headers: { 'x-request-id': 'bad id <script>' } });
    assert.notEqual(unsafe.headers['x-request-id'], 'bad id <script>');
  });

  it('CORS allows the admin portal dev origin', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/health/live', headers: { origin: 'http://localhost:4200' } });
    assert.equal(res.headers['access-control-allow-origin'], 'http://localhost:4200');
  });
});

describe('BE-07 the build a server runs', () => {
  const live = async (env: Record<string, string>) => {
    const app = await buildTestApp(env);
    try {
      const r = await app.inject({ method: 'GET', url: '/api/v1/health/live' });
      assert.equal(r.statusCode, 200, r.body);
      return r.json().build;
    } finally {
      await app.close();
    }
  };
  it('reports unknown (null) when BUILD_COMMIT and BUILT_AT are unset or empty', async () => {
    assert.deepEqual(await live({}), { commit: null, built_at: null });
    assert.deepEqual(await live({ BUILD_COMMIT: '', BUILT_AT: '' }), { commit: null, built_at: null });
  });
  it('echoes them when the deployment sets them', async () => {
    assert.deepEqual(await live({ BUILD_COMMIT: '5caece7', BUILT_AT: '2026-11-12T05:00:00Z' }), {
      commit: '5caece7',
      built_at: '2026-11-12T05:00:00Z',
    });
  });
  it('refuses a malformed value at startup instead of reporting it', () => {
    for (const bad of [{ BUILD_COMMIT: 'main' }, { BUILD_COMMIT: '5CAECE7' }, { BUILD_COMMIT: 'abc' }, { BUILT_AT: 'yesterday' }])
      assert.throws(() => parseConfig(bad), Error, JSON.stringify(bad));
  });
});
