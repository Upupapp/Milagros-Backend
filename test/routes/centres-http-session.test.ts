import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { C } from '../../src/data/collections.ts';
import { buildDemoApp, bearer, signIn } from '../helpers.ts';
import { centreFixture } from '../centre-fixtures.ts';
it('S05-A1 actual ephemeral HTTP share then edit withholds safe projection', async () => {
  const app = await buildDemoApp();
  try {
    const f = await centreFixture(app);
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const auth = await fetch(origin + '/api/v1/dev/auth/sign-in', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'sa@milagros-admin.test', password: 'demo' }),
    });
    assert.equal(auth.status, 200);
    const token = ((await auth.json()) as { token: string }).token;
    const command = async (method: string, path: string, body: unknown) => {
      const r = await fetch(origin + '/api/v1' + path, {
        method,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 200, await r.text());
    };
    await command('POST', f.path + '/share', await f.shareBody());
    const pub = await fetch(origin + '/api/v1/centre-profiles/' + f.id);
    assert.equal(pub.status, 200);
    const text = await pub.text();
    assert.equal(text.includes(f.profile.manager), false);
    assert.equal(text.includes(f.profile.source_evidence), false);
    assert.match(pub.headers.get('cache-control')!, /no-store/);
    await command('PATCH', f.path, {
      client_uuid: randomUUID(),
      expected_version: 2,
      profile: { ...f.profile, address: 'HTTP changed synthetic address' },
    });
    assert.equal((await fetch(origin + '/api/v1/centre-profiles/' + f.id)).status, 404);
  } finally {
    await app.close();
  }
});
it('S05-A1 unit-of-work rechecks token after initial auth', async () => {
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
    const h = bearer(await signIn(app, 'sa@milagros-admin.test'));
    const r = await app.inject({ url: '/api/v1/staff/centre-profile-context', headers: { ...h, 'x-synthetic-revoke': 'now' } });
    assert.equal(r.statusCode, 401, r.body);
    assert.equal(intercepted, 1);
  } finally {
    await app.close();
  }
});
