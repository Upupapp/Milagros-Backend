import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { buildDemoApp, PERLITA } from '../helpers.ts';
import { evacuationFixture } from '../evacuation-fixtures.ts';

it('S06 actual ephemeral HTTP: independent staff write and own-citizen fresh read; default admission503 and no private-note leak', async () => {
  const app = await buildDemoApp();
  try {
    const f = await evacuationFixture(app);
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
    const staff = await login('sa@milagros-admin.test');
    const citizen = await login(PERLITA);
    const fields = {
      kind: 'Synthetic assistance',
      provider: 'Synthetic team',
      occurred_at: app.deps.clock.now().toISOString(),
      follow_up: 'Synthetic check',
      citizen_summary: 'Synthetic safe own-family message',
      private_note: 'Synthetic private medical-context placeholder',
    };
    const body = { client_uuid: randomUUID(), expected_version: 1, fields };
    const headers = { authorization: 'Bearer ' + staff, 'content-type': 'application/json' };
    const first = await fetch(origin + '/api/v1' + f.path + '/assistance', { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal(first.status, 200);
    const record = (await first.json()) as { id: string };
    const retry = await fetch(origin + '/api/v1' + f.path + '/assistance', { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal(retry.status, 200);
    assert.equal(((await retry.json()) as { id: string }).id, record.id);
    const read = await fetch(origin + '/api/v1/citizen/own-evacuation', { headers: { authorization: 'Bearer ' + citizen } });
    assert.equal(read.status, 200);
    assert.equal(read.headers.get('cache-control'), 'private, no-store');
    const text = await read.text();
    assert.equal(text.includes(fields.private_note), false);
    assert.equal(text.includes(fields.citizen_summary), true);
    assert.equal(JSON.parse(text).version, 2);
    const d = await f.draft('arrival');
    const arrival = await fetch(origin + '/api/v1' + f.path + '/arrive', {
      method: 'POST',
      headers,
      body: JSON.stringify({ client_uuid: randomUUID(), expected_version: 2, draft_id: d.id, centre_versions: {} }),
    });
    assert.equal(arrival.status, 503);
    assert.equal(((await arrival.json()) as { error: { code: string } }).error.code, 'EVAC_CENTRE_AUTHORITY_UNAVAILABLE');
    const again = await fetch(origin + '/api/v1/citizen/own-evacuation', { headers: { authorization: 'Bearer ' + citizen } });
    assert.equal(((await again.json()) as { member_states: unknown[] }).member_states.length, 0);
    const forbidden = await fetch(origin + '/api/v1' + f.path + '/assistance', {
      method: 'POST',
      headers: { ...headers, authorization: 'Bearer ' + citizen },
      body: JSON.stringify({ ...body, client_uuid: randomUUID() }),
    });
    assert.equal(forbidden.status, 403);
  } finally {
    await app.close();
  }
});
