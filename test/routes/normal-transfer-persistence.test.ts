import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp, buildTestApp } from '../helpers.ts';
import { normalTransferFixture } from '../normal-transfer-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { OwnStay3 } from '../../src/modules/normal-transfer/schemas.ts';
it('normal file transfer, cancellation and immutable own originals survive a closed normal app restart without domain replay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-normal-transfer-'));
  let app: FastifyInstance | undefined,
    passed = false;
  try {
    const config = { DATA_ADAPTER: 'file', DATA_DIR: join(dir, 'collections'), UPLOADS_DIR: join(dir, 'uploads') } as const;
    app = await buildDemoApp(config);
    const f = await normalTransferFixture(app),
      r = await f.reserve(),
      departed = await f.physical('depart', r.body.transfer_id),
      received = await f.physical('receive', r.body.transfer_id),
      cancel = await f.reserve([f.memberIds[1]!]),
      cancelBody = await f.cancelBody(cancel.body.transfer_id);
    let out = await f.call('POST', f.root + '/cancellations', f.operator, cancelBody);
    assert.equal(out.statusCode, 200, out.body);
    const before = {
      counters: await app.deps.store.repo(C.readinessCounters).find({}),
      aggregate: await app.deps.store.repo(C.evacuationFamilies).require(f.aggregateId),
      commands: await app.deps.store.repo(C.normalTransferCommands).find({}),
      history: await app.deps.store.repo(C.evacuationHistory).find({}),
      audits: await app.deps.store.repo(C.auditLog).find({}),
    };
    const keyNames = ['.auth-secret', '.files-secret', '.payments-secret', '.wallet-key', '.id-signing-key.pem'].filter((n) =>
        existsSync(join(config.DATA_DIR, n)),
      ),
      keys = await Promise.all(keyNames.map((n) => readFile(join(config.DATA_DIR, n))));
    await app.close();
    app = await buildTestApp(config);
    const call = async (method: 'GET' | 'POST', path: string, headers: Record<string, string>, payload?: object) =>
        app!.inject({ method, url: '/api/v1' + path, headers, ...(payload ? { payload } : {}) }),
      login = async (identifier: string) => {
        const r = await call('POST', '/auth/sign-in', {}, { method: 'password', identifier, password: 'demo' });
        assert.equal(r.statusCode, 200, r.body);
        return { authorization: 'Bearer ' + r.json().token };
      };
    const operator = await login('viewer@milagros-admin.test'),
      citizen = await login('perlita.quiambao@example.com');
    for (const x of [r, departed, received]) {
      out = await call('GET', f.root + '/commands/' + x.body.client_uuid + '?contract=S06-TRANSFER-1', operator);
      assert.equal(out.statusCode, 200, out.body);
      assert.deepEqual(out.json().original, x.out.original);
      assert.equal(out.json().current.aggregate.version, before.aggregate.version);
    }
    out = await call('POST', f.root + '/receipts', operator, received.body);
    assert.equal(out.statusCode, 200, out.body);
    assert.deepEqual(out.json().original, received.out.original);
    out = await call('GET', '/citizen/own-evacuation/stay-status?contract=S06-OWN-STAY-3', citizen);
    assert.equal(out.statusCode, 200, out.body);
    const own = OwnStay3.parse(out.json());
    assert.deepEqual(own.transfers.map((t) => t.state).sort(), ['cancelled', 'received']);
    assert.equal(own.members.filter((m) => m.centre?.id === f.id).length, 2);
    assert.equal(own.members.filter((m) => m.centre?.id === f.destination.id).length, 1);
    assert.equal(own.history.filter((h) => h.kind.startsWith('transfer_')).length, 5);
    for (const suffix of ['assistance', 'assistance-requests'])
      assert.equal((await call('GET', '/citizen/own-evacuation/' + suffix, citizen)).statusCode, 200);
    assert.deepEqual(await app.deps.store.repo(C.readinessCounters).find({}), before.counters);
    assert.deepEqual(await app.deps.store.repo(C.evacuationFamilies).require(f.aggregateId), before.aggregate);
    assert.deepEqual(await app.deps.store.repo(C.normalTransferCommands).find({}), before.commands);
    assert.deepEqual(await app.deps.store.repo(C.evacuationHistory).find({}), before.history);
    assert.deepEqual(await app.deps.store.repo(C.auditLog).find({}), before.audits);
    for (const [i, n] of keyNames.entries()) assert(keys[i]!.equals(await readFile(join(config.DATA_DIR, n))));
    for (const h of [operator, citizen]) {
      assert.equal((await call('POST', '/auth/sign-out', h, {})).statusCode, 200);
      assert.equal((await call('GET', '/auth/me', h)).statusCode, 401);
    }
    passed = true;
  } finally {
    await app?.close();
    if (passed) {
      const target = resolve(dir);
      assert.equal(dirname(target), resolve(tmpdir()));
      assert(basename(target).startsWith('mil-normal-transfer-'));
      await rm(target, { recursive: true, force: true });
    }
  }
});
