import { it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { buildDemoApp } from '../helpers.ts';
import { reliefFixture } from '../relief-fixtures.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
async function cleanup(dir: string) {
  if (dirname(resolve(dir)) !== resolve(tmpdir()) || !basename(dir).startsWith('mil-stock-restart-'))
    throw Error('Unexpected generated cleanup path');
  await rm(dir, { recursive: true, force: true });
}
it('fresh OS process recovers normal received stock/original while ledger and balances persist', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-stock-restart-')),
    data = join(dir, 'data');
  let app;
  try {
    app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: data, UPLOADS_DIR: join(dir, 'uploads') });
    const f = await reliefFixture(app),
      lot = await f.call('POST', '/staff/relief-lots', f.sa, {
        client_uuid: randomUUID(),
        data: { ...f.lotData, lot_code: randomUUID(), expiry_kind: 'not_applicable' },
      });
    assert.equal(lot.statusCode, 200, lot.body);
    const path = '/staff/relief-lots/' + lot.json().id;
    const opening = {
      client_uuid: randomUUID(),
      expected_version: 1,
      expected_item_version: 1,
      fields: {
        quantity: '0',
        source: 'Generated empty warehouse declaration',
        reason: 'Explicit generated zero',
        occurred_at: app.deps.clock.now().toISOString(),
      },
    };
    assert.equal((await f.call('POST', path + '/opening', f.sa, opening)).statusCode, 200);
    const body = {
      client_uuid: randomUUID(),
      expected_version: 2,
      expected_item_version: 1,
      fields: { ...f.physical, quantity: '2.5', occurred_at: app.deps.clock.now().toISOString() },
    };
    const received = await f.call('POST', path + '/receive', f.sa, body);
    assert.equal(received.statusCode, 200, received.body);
    const original = received.json().original;
    await app.close();
    const source = `import assert from 'node:assert/strict';import {buildTestApp} from './test/helpers.ts';const i=JSON.parse(process.env.STOCK_RESTART_INPUT);const app=await buildTestApp({DATA_ADAPTER:'file',DATA_DIR:i.data,UPLOADS_DIR:i.uploads});try{const get=await app.inject({url:'/api/v1/staff/relief-stock-commands/'+i.body.client_uuid,headers:i.headers});assert.equal(get.statusCode,200,get.body);assert.deepEqual(get.json().original,i.original);assert.equal(get.json().current.balance.on_hand,'2.500');const replay=await app.inject({method:'POST',url:'/api/v1'+i.path+'/receive',headers:i.headers,payload:i.body});assert.equal(replay.statusCode,200,replay.body);assert.deepEqual(replay.json().original,i.original);const ledger=await app.inject({url:'/api/v1/staff/relief-items/'+i.item+'/ledger?warehouse_id='+i.warehouse+'&lot_id='+i.lot,headers:i.headers});assert.equal(ledger.statusCode,200);assert.equal(ledger.json().items.length,2);const unknown=await app.inject({url:'/api/v1/staff/relief-lots/'+i.unknownLot,headers:i.headers});assert.equal(unknown.statusCode,200,unknown.body);assert.deepEqual(unknown.json(),i.unknownReference);const unknownBalance=await app.inject({url:'/api/v1/staff/relief-lots/'+i.unknownLot+'/balance',headers:i.headers});assert.equal(unknownBalance.statusCode,200);assert.equal(unknownBalance.json().inventory.opening.state,'unknown');for(const key of ['on_hand','reserved','quarantined','available'])assert.equal(unknownBalance.json().inventory.balance[key],null);process.stdout.write('NORMAL_STOCK_RESTART_PASS');}finally{await app.close();}`;
    const result = execFileSync(
      process.execPath,
      ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, '--input-type=module', '-e', source],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          ENV_FILE: '/nonexistent',
          STOCK_RESTART_INPUT: JSON.stringify({
            data,
            uploads: join(dir, 'uploads'),
            path,
            lot: lot.json().id,
            item: f.i.id,
            warehouse: f.w.id,
            body,
            headers: f.sa,
            original,
            unknownLot: f.lot.id,
            unknownReference: f.lot,
          }),
        },
        encoding: 'utf8',
        windowsHide: true,
        timeout: CHILD_TIMEOUT_MS,
      },
    );
    assert.match(result, /NORMAL_STOCK_RESTART_PASS/);
  } finally {
    await app?.close();
    await cleanup(dir);
  }
});

it('fresh OS process recovers adjustment and zero originals without changing the later balance or signed ledger', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-stock-restart-')),
    data = join(dir, 'data');
  let app;
  try {
    app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: data, UPLOADS_DIR: join(dir, 'uploads') });
    const f = await reliefFixture(app),
      lot = f.lot,
      path = '/staff/relief-lots/' + lot.id;
    const target = await f.call('GET', '/staff/relief-access-targets/sa', f.sa);
    assert.equal(target.statusCode, 200);
    assert.equal(
      (
        await f.call('PUT', '/staff/relief-access/' + target.json().target.profile_id, f.sa, {
          expected_version: target.json().access.version,
          office_ids: [f.office.id],
          warehouse_ids: [f.w.id],
        })
      ).statusCode,
      200,
    );
    const fields = {
      occurred_at: app.deps.clock.now().toISOString(),
      source: 'Generated physical count',
      reason: 'Generated correction restart',
    };
    assert.equal(
      (
        await f.call('POST', path + '/opening', f.sa, {
          client_uuid: randomUUID(),
          expected_version: 1,
          expected_item_version: 1,
          fields: { ...fields, quantity: '5' },
        })
      ).statusCode,
      200,
    );
    const body = { client_uuid: randomUUID(), expected_version: 2, expected_item_version: 1, fields: { ...fields, counted_on_hand: '5' } },
      zero = await f.call('POST', path + '/adjust', f.sa, body);
    assert.equal(zero.statusCode, 200, zero.body);
    const correction = await f.call('POST', path + '/adjust', f.sa, {
      ...body,
      client_uuid: randomUUID(),
      fields: { ...fields, counted_on_hand: '3.125' },
    });
    assert.equal(correction.statusCode, 200, correction.body);
    const originals = [zero.json().original, correction.json().original];
    await app.close();
    const source = `import assert from 'node:assert/strict';import {buildTestApp} from './test/helpers.ts';const i=JSON.parse(process.env.STOCK_RESTART_INPUT);const app=await buildTestApp({DATA_ADAPTER:'file',DATA_DIR:i.data,UPLOADS_DIR:i.uploads});try{for(const original of i.originals){const r=await app.inject({url:'/api/v1/staff/relief-stock-commands/'+original.command_uuid,headers:i.headers});assert.equal(r.statusCode,200,r.body);assert.deepEqual(r.json().original,original);assert.equal(r.json().current.balance.on_hand,'3.125');}const retry=await app.inject({method:'POST',url:'/api/v1'+i.path+'/adjust',headers:i.headers,payload:i.body});assert.equal(retry.statusCode,200,retry.body);assert.equal(retry.json().current.balance.on_hand,'3.125');const ledger=await app.inject({url:'/api/v1/staff/relief-items/'+i.item+'/ledger?warehouse_id='+i.warehouse+'&lot_id='+i.lot,headers:i.headers});assert.equal(ledger.json().items.length,2);assert(ledger.json().items.some(v=>v.kind==='stock_adjustment'&&v.quantity==='-1.875'));process.stdout.write('NORMAL_ADJUSTMENT_RESTART_PASS');}finally{await app.close();}`;
    const result = execFileSync(
      process.execPath,
      ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, '--input-type=module', '-e', source],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          ENV_FILE: '/nonexistent',
          STOCK_RESTART_INPUT: JSON.stringify({
            data,
            uploads: join(dir, 'uploads'),
            path,
            lot: lot.id,
            item: f.i.id,
            warehouse: f.w.id,
            body,
            headers: f.sa,
            originals,
          }),
        },
        encoding: 'utf8',
        windowsHide: true,
        timeout: CHILD_TIMEOUT_MS,
      },
    );
    assert.match(result, /NORMAL_ADJUSTMENT_RESTART_PASS/);
  } finally {
    await app?.close();
    await cleanup(dir);
  }
});
