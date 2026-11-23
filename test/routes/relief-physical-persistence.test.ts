import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { buildDemoApp } from '../helpers.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { Outcome } from '../../src/modules/relief-physical/schemas.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';

it('normal HTTP physical originals, stock and own projections survive a fresh OS process', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-physical-restart-'));
  let app;
  let passed = false;
  try {
    const data = join(dir, 'collections'),
      uploads = join(dir, 'uploads');
    app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: data, UPLOADS_DIR: uploads });
    const f = await physicalFixture(app),
      a = await f.approved(),
      origin = await app.listen({ host: '127.0.0.1', port: 0 });
    async function request(path: string, body: unknown) {
      const r = await fetch(origin + '/api/v1' + a.root + path, {
        method: 'POST',
        headers: { ...f.reviewer, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 200, await r.clone().text());
      return Outcome.parse(await r.json());
    }
    const held = await request('/reservations', await f.reserveBody(a.id)),
      released = await request('/releases', await f.releaseBody(a.id)),
      received = await request('/receipts', await f.receiveBody(a.id)),
      c = received.current;
    assert(c.receipt && c.variance);
    const resolved = await request('/variance-resolutions', {
      ...f.expected(c),
      expected_receipt: { id: c.receipt.id, version: c.receipt.version },
      expected_variance: { id: c.variance.id, version: c.variance.version },
      resolution: {
        kind: 'acknowledged_no_stock_change',
        source: 'SYNTHETIC restart evidence',
        citizen_reason: 'SYNTHETIC acknowledged follow-up',
      },
    });
    const before = await f.context(a.id),
      own1 = await f.okay('GET', '/citizen/relief-intakes/' + a.id + '?contract=S07-OWN-RELIEF-1', f.citizen),
      own2 = await f.okay('GET', '/citizen/relief-tracking/' + a.id + '?contract=S07-OWN-RELIEF-2', f.citizen);
    await app.close();
    app = undefined;
    const source = `import assert from 'node:assert/strict';import {buildTestApp} from './test/helpers.ts';import {C} from './src/data/collections.ts';const i=JSON.parse(process.env.PHYSICAL_RESTART_INPUT),a=await buildTestApp({DATA_ADAPTER:'file',DATA_DIR:i.data,UPLOADS_DIR:i.uploads});try{const origin=await a.listen({host:'127.0.0.1',port:0}),get=async(p,h=i.reviewer)=>{const r=await fetch(origin+'/api/v1'+p,{headers:h});assert.equal(r.status,200,await r.clone().text());return r.json();};for(const original of i.originals){const result=await get('/staff/relief-physical-commands/'+original.client_uuid+'?contract=S07-RELIEF-PHYSICAL-1');assert.deepEqual(result.original,original);assert.deepEqual(result.current.physical,i.before.physical);assert.deepEqual(result.current.manual_decision,i.before.manual_decision);assert.deepEqual(result.current.current_claim,i.before.current_claim);assert.equal(result.current.variance.state,'resolved');}for(const [path,contract,expected]of[['/citizen/relief-intakes/','S07-OWN-RELIEF-1',i.own1],['/citizen/relief-tracking/','S07-OWN-RELIEF-2',i.own2]]){const own=await get(path+i.id+'?contract='+contract,i.citizen);delete own.server_time;delete expected.server_time;assert.deepEqual(own,expected);assert.equal(own.received_quantity,'1.125');}const lot=await a.deps.store.repo(C.reliefLots).require(i.lot);assert.equal(lot.on_hand_atoms,'3750');assert.equal(lot.reserved_atoms,'0');assert.equal(await a.deps.store.repo(C.reliefStockMovements).count(),3);assert.equal(await a.deps.store.repo(C.reliefPhysicalCommands).count(),4);assert.equal(await a.deps.store.repo(C.reliefPhysicalStates).count(),1);process.stdout.write('PHYSICAL_NORMAL_HTTP_FRESH_PROCESS_PASS');}finally{await a.close();}`;
    const output = execFileSync(
      process.execPath,
      ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, '--input-type=module', '-e', source],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          ENV_FILE: '/nonexistent',
          PHYSICAL_RESTART_INPUT: JSON.stringify({
            data,
            uploads,
            id: a.id,
            lot: f.lot.id,
            reviewer: f.reviewer,
            citizen: f.citizen,
            before,
            own1,
            own2,
            originals: [held.original, released.original, received.original, resolved.original],
          }),
        },
        encoding: 'utf8',
        windowsHide: true,
        timeout: CHILD_TIMEOUT_MS,
      },
    );
    assert.match(output, /PHYSICAL_NORMAL_HTTP_FRESH_PROCESS_PASS/);
    passed = true;
  } finally {
    await app?.close();
    if (passed) {
      const target = resolve(dir);
      assert.equal(dirname(target), resolve(tmpdir()));
      assert(basename(target).startsWith('mil-physical-restart-'));
      await rm(target, { recursive: true, force: true });
    } else process.stderr.write('Failed synthetic B2 restart fixture retained at ' + dir + '\n');
  }
});
