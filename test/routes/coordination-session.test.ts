import assert from 'node:assert/strict';
import { it } from 'node:test';
import { C } from '../../src/data/collections.ts';
import { buildDemoApp, bearer, signIn } from '../helpers.ts';

it('S10 rechecks current token authority inside protected contact and access-policy units of work', async () => {
  let intercepted = 0;
  const app = await buildDemoApp({}, {}, (a) => {
    a.addHook('preHandler', async (req) => {
      if (req.headers['x-synthetic-revoke'] === 'now' && req.auth?.user) {
        intercepted++;
        const u = await a.deps.store.repo(C.users).require(req.auth.user.id);
        await a.deps.store.repo(C.users).update(u.id, { token_version: u.token_version + 1 });
      }
    });
  });
  try {
    for (const path of ['/staff/coordination-context', '/staff/operational-access-catalogue', '/staff/coordination-access/viewer']) {
      const h = bearer(await signIn(app, 'sa@milagros-admin.test'));
      const response = await app.inject({ url: '/api/v1' + path, headers: { ...h, 'x-synthetic-revoke': 'now' } });
      assert.equal(response.statusCode, 401, response.body);
      assert.equal(response.json().error.code, 'TOKEN_REVOKED');
    }
    assert.equal(intercepted, 3, 'all requests passed initial authentication before the owned fixture revoked authority');
  } finally {
    await app.close();
  }
});
