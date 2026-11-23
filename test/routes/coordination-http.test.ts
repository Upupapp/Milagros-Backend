import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { buildDemoApp } from '../helpers.ts';
import { coordinationFixture } from '../coordination-fixtures.ts';

it('S10 actual ephemeral HTTP staff verification/publication → guest/citizen-safe detail → material edit/revocation clears public authority', async () => {
  const app = await buildDemoApp();
  try {
    const f = await coordinationFixture(app);
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const auth = await fetch(origin + '/api/v1/dev/auth/sign-in', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'sa@milagros-admin.test', password: 'demo' }),
    });
    assert.equal(auth.status, 200);
    const { token } = (await auth.json()) as { token: string };
    const call = async (method: string, path: string, body?: unknown, status = 200) => {
      const r = await fetch(origin + '/api/v1' + path, {
        method,
        headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(r.status, status, path);
      return r.json() as Promise<Record<string, unknown>>;
    };
    await call('POST', f.path + '/verify', await f.verifyBody());
    await call('POST', f.path + '/publish', { client_uuid: randomUUID(), expected_version: (await f.raw()).version });
    const read = await fetch(origin + '/api/v1/coordination-contacts/' + f.id);
    assert.equal(read.status, 200);
    assert.match(read.headers.get('cache-control')!, /no-store/);
    const text = await read.text();
    assert.equal(text.includes(f.data.private_note), false);
    assert.equal(text.includes(f.data.source_evidence), false);
    assert.equal(JSON.parse(text).phone, f.data.phone);
    const version = (await f.raw()).version;
    await call('PATCH', f.path, { client_uuid: randomUUID(), expected_version: version, data: { ...f.data, phone: '+999333000001' } });
    assert.equal((await fetch(origin + '/api/v1/coordination-contacts/' + f.id)).status, 404);
    await call('POST', f.path + '/verify', { ...(await f.verifyBody()), evidence: 'Synthetic new-channel attestation' });
    await call('POST', f.path + '/publish', { client_uuid: randomUUID(), expected_version: (await f.raw()).version });
    await call('POST', f.path + '/revoke', {
      client_uuid: randomUUID(),
      expected_version: (await f.raw()).version,
      reason: 'Synthetic revoke',
    });
    assert.equal((await fetch(origin + '/api/v1/coordination-contacts/' + f.id)).status, 404);
    assert.equal(
      ((await (await fetch(origin + '/api/v1/coordination-contacts')).json()) as { availability: string }).availability,
      'unavailable',
    );
  } finally {
    await app.close();
  }
});
