import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp } from '../helpers.ts';
import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
async function cleanup(dir: string) {
  const target = resolve(dir);
  assert.equal(dirname(target), resolve(tmpdir()));
  assert.ok(basename(target).startsWith('mil-normal-arrival-'));
  await rm(target, { recursive: true, force: true });
}
it('normal arrival actual HTTP original subset/placement/source survives fresh process while current and citizen remain truthful; no duplicate writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-normal-arrival-'));
  let app: FastifyInstance | undefined;
  try {
    const data = join(dir, 'collections'),
      uploads = join(dir, 'uploads');
    app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: data, UPLOADS_DIR: uploads });
    const f = await normalArrivalFixture(app),
      c = await f.confirm(await f.draft()),
      body = await f.arrivalBody(c);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    assert.ok(address && typeof address !== 'string');
    const r = await fetch('http://127.0.0.1:' + address.port + '/api/v1' + f.root + '/arrivals', {
      method: 'POST',
      headers: { ...f.operator, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(r.status, 200);
    const outcome = (await r.json()) as { original: unknown };
    const before = {
      commands: await app.deps.store.repo(C.normalArrivalCommands).count(),
      audit: await app.deps.store.repo(C.auditLog).count(),
      history: await app.deps.store.repo(C.evacuationHistory).count(),
      counter: await app.deps.store.repo(C.readinessCounters).findOne({ centre_id: f.id }),
    };
    await app.close();
    app = undefined;
    const source = `import assert from 'node:assert/strict';import {buildTestApp} from './test/helpers.ts';import {C} from './src/data/collections.ts';const i=JSON.parse(process.env.NORMAL_ARRIVAL_RESTART);const app=await buildTestApp({DATA_ADAPTER:'file',DATA_DIR:i.data,UPLOADS_DIR:i.uploads});const call=(method,path,h,body)=>app.inject({method,url:'/api/v1'+path,headers:h,...(body?{payload:body}:{})});async function login(identifier){const r=await call('POST','/auth/sign-in',{}, {method:'password',identifier,password:'demo'});assert.equal(r.statusCode,200,r.body);return {authorization:'Bearer '+r.json().token};}try{const staff=await login('viewer@milagros-admin.test'),citizen=await login('perlita.quiambao@example.com');const recovered=await call('GET','/staff/normal-arrival/commands/'+i.body.client_uuid,staff);assert.equal(recovered.statusCode,200,recovered.body);assert.deepEqual(recovered.json().original,i.original);assert.equal(recovered.json().current.aggregate.version,2);assert.equal(recovered.json().current.authority.available,true);const replay=await call('POST','/staff/normal-arrival/arrivals',staff,i.body);assert.equal(replay.statusCode,200,replay.body);assert.deepEqual(replay.json().original,i.original);const own=await call('GET','/citizen/own-evacuation/arrival-status?contract=S06-OWN-ARRIVAL-1',citizen);assert.equal(own.statusCode,200,own.body);assert.equal(own.json().members.filter(m=>m.recorded_state==='present').length,1);assert.equal(own.json().canonical_member_count,3);assert.equal((await call('GET','/citizen/own-evacuation',citizen)).statusCode,426);assert.equal(await app.deps.store.repo(C.normalArrivalCommands).count(),i.before.commands);assert.equal(await app.deps.store.repo(C.auditLog).count(),i.before.audit);assert.equal(await app.deps.store.repo(C.evacuationHistory).count(),i.before.history);assert.deepEqual(await app.deps.store.repo(C.readinessCounters).findOne({centre_id:i.id}),i.before.counter);for(const h of [staff,citizen]){assert.equal((await call('POST','/auth/sign-out',h,{})).statusCode,200);assert.equal((await call('GET','/staff/me',h)).statusCode,401);}console.log('NORMAL_ARRIVAL_FRESH_PROCESS_PASS');}finally{await app.close();}`;
    assert.match(
      execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          ENV_FILE: '/nonexistent',
          NORMAL_ARRIVAL_RESTART: JSON.stringify({ data, uploads, id: f.id, body, original: outcome.original, before }),
        },
        windowsHide: true,
        timeout: CHILD_TIMEOUT_MS,
        encoding: 'utf8',
      }),
      /NORMAL_ARRIVAL_FRESH_PROCESS_PASS/,
    );
  } finally {
    await app?.close();
    await cleanup(dir);
  }
});
