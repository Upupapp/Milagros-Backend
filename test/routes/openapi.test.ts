import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildTestApp } from '../helpers.ts';

describe('OpenAPI', () => {
  let app: FastifyInstance;
  before(async () => {
    app = await buildTestApp();
  });
  after(() => app.close());

  it('GET /openapi.json serves an OpenAPI 3.1 document', async () => {
    const res = await app.inject({ method: 'GET', url: '/openapi.json' });
    assert.equal(res.statusCode, 200);
    const doc = res.json();
    assert.equal(doc.openapi, '3.1.0');
    assert.equal(doc.info.title, 'Milagros Backend API');
    assert.ok(doc.paths['/api/v1/health/live']?.get, 'health/live documented');
    assert.ok(doc.paths['/api/v1/health/ready']?.get, 'health/ready documented');
    assert.equal(doc.paths['/openapi.json'], undefined, 'the spec route itself is hidden');
  });

  it('every operation has an operationId, a summary, a 2xx schema, and a 4xx when it takes input or auth', async () => {
    const doc = (await app.inject({ method: 'GET', url: '/openapi.json' })).json();
    for (const [path, ops] of Object.entries<
      Record<
        string,
        {
          operationId?: string;
          summary?: string;
          responses?: Record<string, unknown>;
          parameters?: unknown[];
          requestBody?: unknown;
          security?: unknown[];
        }
      >
    >(doc.paths)) {
      for (const [method, op] of Object.entries(ops)) {
        assert.ok(op.operationId, `${method.toUpperCase()} ${path} needs an operationId`);
        assert.ok(op.summary, `${method.toUpperCase()} ${path} needs a summary`);
        assert.ok(
          Object.keys(op.responses ?? {}).some((c) => c.startsWith('2')),
          `${method.toUpperCase()} ${path} needs a 2xx schema`,
        );
        const takesInput = (op.parameters?.length ?? 0) > 0 || op.requestBody !== undefined || (op.security?.length ?? 0) > 0;
        if (takesInput) {
          assert.ok(
            Object.keys(op.responses ?? {}).some((c) => c.startsWith('4')),
            `${method.toUpperCase()} ${path} needs a documented 4xx`,
          );
        }
      }
    }
  });

  it('GET /docs renders the Swagger UI from local assets', async () => {
    const res = await app.inject({ method: 'GET', url: '/docs/' });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'] as string, /text\/html/);
    assert.match(res.body, /swagger/i);
    assert.doesNotMatch(res.body, /https?:\/\/(?!localhost)[^"']*\.js/, 'no CDN scripts');
  });
});
