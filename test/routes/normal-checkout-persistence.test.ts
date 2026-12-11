import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp, buildTestApp } from '../helpers.ts';
import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';
import { C } from '../../src/data/collections.ts';
it('file-store checkout survives closed application restart with immutable original, safe departed history and no replay effects', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-normal-checkout-'));
  let app: FastifyInstance | undefined;
  try {
    const config = { DATA_ADAPTER: 'file', DATA_DIR: join(dir, 'collections'), UPLOADS_DIR: join(dir, 'uploads') } as const;
    app = await buildDemoApp(config);
    const f = await normalArrivalFixture(app);
    await f.arrive();
    const key = () => ({ contract: 'S06-CHECKOUT-1', client_uuid: randomUUID(), attempt_id: randomUUID() }),
      root = '/staff/normal-checkout';
    let r = await f.call(
      'GET',
      root + '/families/' + f.aggregateId + '/source-options?contract=S06-CHECKOUT-1&member_ids=' + f.memberIds[0],
      f.operator,
    );
    assert.equal(r.statusCode, 200, r.body);
    r = await f.call('POST', root + '/drafts', f.operator, {
      ...key(),
      aggregate_id: f.aggregateId,
      expected_version: r.json().aggregate_version,
      draft_id: null,
      expected_draft_version: 0,
      selection: r.json().selection,
      departure: {
        reported_destination: { status: 'not_known_or_not_provided', detail: null },
        follow_up_note: { status: 'not_known_or_not_provided', detail: null },
      },
    });
    assert.equal(r.statusCode, 200, r.body);
    let o = r.json().original;
    r = await f.call('POST', root + '/confirmations', f.operator, {
      ...key(),
      aggregate_id: f.aggregateId,
      draft_id: o.draft_id,
      expected_draft_version: o.draft_version,
      selection_hash: o.selection_hash,
      physical_confirmed: true,
      manual_source: 'SYNTHETIC departure observed',
    });
    assert.equal(r.statusCode, 200, r.body);
    o = r.json().original;
    const body = {
      ...key(),
      aggregate_id: f.aggregateId,
      expected_version: o.aggregate_version,
      draft_id: o.draft_id,
      expected_draft_version: o.draft_version,
      selection_hash: o.selection_hash,
      confirmation_id: o.confirmation_id,
    };
    r = await f.call('POST', root + '/checkouts', f.operator, body);
    assert.equal(r.statusCode, 200, r.body);
    const original = r.json().original,
      before = {
        counter: await app.deps.store.repo(C.readinessCounters).findOne({ centre_id: f.id }),
        commands: await app.deps.store.repo(C.normalCheckoutCommands).count(),
        history: await app.deps.store.repo(C.evacuationHistory).count(),
        audit: await app.deps.store.repo(C.auditLog).count(),
      };
    await app.close();
    app = await buildTestApp(config);
    const call = async (method: 'GET' | 'POST', path: string, headers: Record<string, string>, payload?: object) =>
      app!.inject({ method, url: '/api/v1' + path, headers, ...(payload ? { payload } : {}) });
    const login = async (identifier: string) => {
      const out = await call('POST', '/auth/sign-in', {}, { method: 'password', identifier, password: 'demo' });
      assert.equal(out.statusCode, 200, out.body);
      return { authorization: 'Bearer ' + out.json().token };
    };
    const operator = await login('viewer@milagros-admin.test'),
      citizen = await login('perlita.quiambao@example.com');
    r = await call('GET', root + '/commands/' + body.client_uuid + '?contract=S06-CHECKOUT-1', operator);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json().original, original);
    assert.deepEqual(r.json().current.counters, []);
    r = await call('POST', root + '/checkouts', operator, body);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json().original, original);
    r = await call('GET', '/citizen/own-evacuation/stay-status?contract=S06-OWN-STAY-2', citizen);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().history[0].kind, 'checkout');
    assert.equal(r.json().members.filter((m: { recorded_state: string }) => m.recorded_state === 'present').length, 0);
    assert.equal((await call('GET', '/citizen/own-evacuation/arrival-status?contract=S06-OWN-ARRIVAL-1', citizen)).statusCode, 426);
    assert.deepEqual(await app.deps.store.repo(C.readinessCounters).findOne({ centre_id: f.id }), before.counter);
    assert.equal(await app.deps.store.repo(C.normalCheckoutCommands).count(), before.commands);
    assert.equal(await app.deps.store.repo(C.evacuationHistory).count(), before.history);
    assert.equal(await app.deps.store.repo(C.auditLog).count(), before.audit);
    for (const h of [operator, citizen]) assert.equal((await call('POST', '/auth/sign-out', h, {})).statusCode, 200);
  } finally {
    await app?.close();
    const target = resolve(dir);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert(basename(target).startsWith('mil-normal-checkout-'));
    await rm(target, { recursive: true, force: true });
  }
});
