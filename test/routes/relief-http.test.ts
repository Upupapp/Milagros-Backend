import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { buildDemoApp, PERLITA } from '../helpers.ts';
import { reliefFixture } from '../relief-fixtures.ts';

it('S07 actual ephemeral HTTP: citizen durable draft/edit, staff fresh read, default submission503 and no stock claims', async () => {
  const app = await buildDemoApp();
  try {
    const f = await reliefFixture(app);
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    async function login(identifier: string) {
      const r = await fetch(origin + '/api/v1/dev/auth/sign-in', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier, password: 'demo' }),
      });
      assert.equal(r.status, 200);
      return ((await r.json()) as { token: string }).token;
    }
    const citizen = await login(PERLITA);
    const staff = await login('sa@milagros-admin.test');
    const headers = { authorization: 'Bearer ' + citizen, 'content-type': 'application/json' };
    const body = { client_uuid: randomUUID(), fields: f.fields };
    const save = await fetch(origin + '/api/v1/citizen/own-relief-drafts', { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal(save.status, 200);
    const receipt = (await save.json()) as { entity_id: string; version: number };
    const retry = await fetch(origin + '/api/v1/citizen/own-relief-drafts', { method: 'POST', headers, body: JSON.stringify(body) });
    assert.deepEqual(await retry.json(), receipt);
    const ownRead = await fetch(origin + '/api/v1/citizen/own-relief-drafts/' + receipt.entity_id, { headers });
    assert.equal(ownRead.status, 200);
    const ownDto = (await ownRead.json()) as { version: number; need: string; citizen_note: string };
    const edit = await fetch(origin + '/api/v1/citizen/own-relief-drafts/' + receipt.entity_id, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        client_uuid: randomUUID(),
        expected_version: ownDto.version,
        fields: { quantity: '0.125', need: ownDto.need, citizen_note: ownDto.citizen_note },
      }),
    });
    assert.equal(edit.status, 200);
    const read = await fetch(origin + '/api/v1/staff/relief-requests/' + receipt.entity_id, {
      headers: { authorization: 'Bearer ' + staff },
    });
    assert.equal(read.status, 200);
    assert.match(read.headers.get('cache-control')!, /no-store/);
    const current = (await read.json()) as { quantity: string; version: number; phase: string };
    assert.equal(current.quantity, '0.125');
    assert.equal(current.version, 2);
    assert.equal(current.phase, 'draft');
    const submit = await fetch(origin + '/api/v1/citizen/own-relief-drafts/' + receipt.entity_id + '/submit', {
      method: 'POST',
      headers,
      body: JSON.stringify({ client_uuid: randomUUID(), expected_version: 2 }),
    });
    assert.equal(submit.status, 503);
    assert.equal(((await submit.json()) as { error: { code: string } }).error.code, 'RELIEF_POLICY_UNAVAILABLE');
    const own = await fetch(origin + '/api/v1/citizen/own-relief-drafts/' + receipt.entity_id, { headers });
    assert.equal(own.status, 200);
    const data = (await own.json()) as { submitted: boolean; entitlement: string; dependency: string };
    assert.equal(data.submitted, false);
    assert.equal(data.entitlement, 'not_inferred');
    assert.equal(data.dependency, 'unavailable');
    assert.equal('on_hand' in data, false);
  } finally {
    await app.close();
  }
});
