import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildTestApp } from '../helpers.ts';

describe('browser mutation CORS contract', () => {
  let app: FastifyInstance;
  const origins = ['http://localhost:8817', 'http://127.0.0.1:8817'];
  before(async () => {
    app = await buildTestApp({ CORS_ORIGINS: origins.join(',') });
  });
  after(() => app.close());
  for (const method of ['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE']) {
    it(`advertises ${method} for each allowed mobile origin, not only status204`, async () => {
      for (const origin of origins) {
        const r = await app.inject({
          method: 'OPTIONS',
          url: '/api/v1/citizen/household/vulnerability',
          headers: { origin, 'access-control-request-method': method, 'access-control-request-headers': 'authorization,content-type' },
        });
        assert.equal(r.statusCode, 204, r.body);
        assert.equal(r.headers['access-control-allow-origin'], origin);
        assert.ok(
          String(r.headers['access-control-allow-methods'])
            .split(',')
            .map((m) => m.trim())
            .includes(method),
        );
        assert.match(String(r.headers['access-control-allow-headers']), /authorization/i);
        assert.notEqual(r.headers['access-control-allow-credentials'], 'true');
      }
    });
  }
  it('does not broaden the origin allowlist', async () => {
    const r = await app.inject({
      method: 'OPTIONS',
      url: '/api/v1/citizen/household/vulnerability',
      headers: { origin: 'http://untrusted.test', 'access-control-request-method': 'PATCH' },
    });
    assert.equal(r.headers['access-control-allow-origin'], undefined);
  });
  it('continues denying unauthenticated mutations after successful preflight', async () => {
    for (const input of [
      {
        method: 'PATCH' as const,
        url: '/api/v1/citizen/household/vulnerability',
        payload: { expected_version: 1, preferences: { pickup: 'Synthetic denied input' } },
      },
      { method: 'PUT' as const, url: '/api/v1/citizen/household', payload: {} },
      { method: 'DELETE' as const, url: '/api/v1/citizen/family-members/not-owned' },
    ]) {
      const r = await app.inject({ ...input, headers: { origin: origins[0]! } });
      assert.equal(r.statusCode, 401, r.body);
    }
  });
});
