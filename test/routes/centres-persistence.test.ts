import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp } from '../helpers.ts';
import { centreFixture } from '../centre-fixtures.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
async function cleanup(dir: string) {
  const target = resolve(dir);
  if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('mil-centre-restart-'))
    throw new Error('Unexpected isolated cleanup path');
  await rm(target, { recursive: true, force: true });
}
it('S05-A1 fresh process preserves canonical profile/withdrawal and immutable sharing receipt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-centre-restart-'));
  let app: FastifyInstance | undefined;
  try {
    const data = join(dir, 'collections'),
      uploads = join(dir, 'uploads');
    app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: data, UPLOADS_DIR: uploads });
    const f = await centreFixture(app);
    const pub = await f.publish();
    const withdrawn = await f.call('POST', f.path + '/withdraw', f.sa, { client_uuid: randomUUID(), expected_version: 2 });
    assert.equal(withdrawn.statusCode, 200, withdrawn.body);
    await app.close();
    const source = `import assert from 'node:assert/strict';import{buildTestApp,bearer,signIn}from'./test/helpers.ts';const i=JSON.parse(process.env.CENTRE_RESTART_INPUT);const app=await buildTestApp({DATA_ADAPTER:'file',DATA_DIR:i.data,UPLOADS_DIR:i.uploads});try{const h=bearer(await signIn(app,'sa@milagros-admin.test'));const call=(method,path,payload)=>app.inject({method,url:'/api/v1'+path,headers:h,...(payload?{payload}:{})});assert.equal((await call('GET','/centre-profiles/'+i.id)).statusCode,404);const replay=await call('POST',i.path+'/share',i.body);assert.equal(replay.statusCode,200,replay.body);assert.deepEqual(replay.json(),i.receipt);const read=await call('GET',i.path);assert.equal(read.statusCode,200,read.body);assert.equal(read.json().version,3);assert.equal(read.json().state.profile.reported_capacity,null);assert.equal(read.json().state.sharing,null);const history=await call('GET',i.path+'/history');assert.equal(history.statusCode,200,history.body);assert.equal(history.json().items.length,3);assert.equal(history.json().items.every(h=>h.snapshot.sharing_current===false),true);process.stdout.write('S05_RESTART_PASS');}finally{await app.close();}`;
    assert.match(
      execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          ENV_FILE: '/nonexistent',
          CENTRE_RESTART_INPUT: JSON.stringify({ data, uploads, id: f.id, path: f.path, ...pub }),
        },
        windowsHide: true,
        timeout: CHILD_TIMEOUT_MS,
        encoding: 'utf8',
      }),
      /S05_RESTART_PASS/,
    );
  } finally {
    await app?.close();
    await cleanup(dir);
  }
});
it('reported service facts survive a separate file-backed process with sharing check time', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-centre-restart-'));
  let app: FastifyInstance | undefined;
  try {
    const data = join(dir, 'collections'),
      uploads = join(dir, 'uploads');
    app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: data, UPLOADS_DIR: uploads });
    const f = await centreFixture(app);
    const services = {
      water: 'available',
      hygiene: 'unknown',
      medical_support: 'unknown',
      generator: 'unavailable',
      food: 'unknown',
      child_friendly_space: 'unknown',
      accessible_zones: 'unknown',
      security: 'unknown',
      relief: 'unknown',
    };
    const saved = await f.call('PATCH', f.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      profile: { ...f.profile, reported_services: services },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const shared = await f.publish();
    await app.close();
    const source = `import assert from 'node:assert/strict';import{buildTestApp,bearer,signIn}from'./test/helpers.ts';const i=JSON.parse(process.env.CENTRE_RESTART_INPUT);const app=await buildTestApp({DATA_ADAPTER:'file',DATA_DIR:i.data,UPLOADS_DIR:i.uploads});try{const h=bearer(await signIn(app,'sa@milagros-admin.test'));const read=await app.inject({method:'GET',url:'/api/v1'+i.path,headers:h});assert.equal(read.statusCode,200,read.body);assert.deepEqual(read.json().state.profile.reported_services,i.services);const pub=await app.inject({method:'GET',url:'/api/v1/centre-profiles/'+i.id});assert.equal(pub.statusCode,200,pub.body);assert.deepEqual(pub.json().reported_services,i.services);assert.equal(pub.json().services_checked_at,i.checked);assert.equal(pub.json().occupancy,null);process.stdout.write('REPORTED_SERVICES_RESTART_PASS');}finally{await app.close();}`;
    assert.match(
      execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          ENV_FILE: '/nonexistent',
          CENTRE_RESTART_INPUT: JSON.stringify({ data, uploads, id: f.id, path: f.path, services, checked: shared.body.checked_at }),
        },
        windowsHide: true,
        timeout: CHILD_TIMEOUT_MS,
        encoding: 'utf8',
      }),
      /REPORTED_SERVICES_RESTART_PASS/,
    );
  } finally {
    await app?.close();
    await cleanup(dir);
  }
});
