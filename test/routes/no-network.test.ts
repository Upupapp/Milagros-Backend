import assert from 'node:assert/strict';
import net from 'node:net';
import { describe, it, mock } from 'node:test';
import { buildTestApp } from '../helpers.ts';

// Acceptance (S1): no network calls at runtime. Boot the app and exercise it with outbound fetch and
// sockets trapped; any attempt fails the test.
describe('no outbound network at runtime', () => {
  it('boots and serves without fetch or sockets', async () => {
    const fetchSpy = mock.method(globalThis, 'fetch', async () => {
      throw new Error('outbound fetch attempted');
    });
    const connectSpy = mock.method(net.Socket.prototype, 'connect', function () {
      throw new Error('outbound socket attempted');
    });
    try {
      const app = await buildTestApp();
      for (const url of ['/api/v1/health/live', '/api/v1/health/ready', '/openapi.json', '/docs/']) {
        const res = await app.inject({ method: 'GET', url });
        assert.ok(res.statusCode < 500, `${url} → ${res.statusCode}`);
      }
      await app.close();
      assert.equal(fetchSpy.mock.callCount(), 0);
      assert.equal(connectSpy.mock.callCount(), 0);
    } finally {
      fetchSpy.mock.restore();
      connectSpy.mock.restore();
    }
  });
});
