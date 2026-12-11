import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { it } from 'node:test';
import { buildDemoApp } from '../helpers.ts';
import { evacuationFixture } from '../evacuation-fixtures.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';

async function cleanup(dir: string) {
  const target = resolve(dir);
  if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('mil-s06-independent-'))
    throw Error('Unexpected isolated cleanup path');
  await rm(target, { recursive: true, force: true });
}

it('S06-I actual HTTP and fresh process recover own receipt/request without private payload or physical authority', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-s06-independent-'));
  const config = { DATA_ADAPTER: 'file', DATA_DIR: join(dir, 'collections'), UPLOADS_DIR: join(dir, 'uploads') };
  const app = await buildDemoApp(config);
  try {
    const f = await evacuationFixture(app);
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const uuid = randomUUID(),
      requestUuid = randomUUID();
    const saved = await f.call('POST', f.path + '/assistance', f.sa, {
      client_uuid: uuid,
      expected_version: 1,
      fields: {
        kind: 'Synthetic kind',
        provider: 'Synthetic provider',
        occurred_at: app.deps.clock.now().toISOString(),
        follow_up: 'Synthetic follow-up',
        citizen_summary: 'Synthetic summary',
        private_note: 'Synthetic private',
      },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const requested = await f.call('POST', '/citizen/own-evacuation/assistance-requests', f.citizen, {
      client_uuid: requestUuid,
      request: 'Synthetic own request',
    });
    assert.equal(requested.statusCode, 200, requested.body);
    const http = await fetch(origin + '/api/v1/staff/evacuation-assistance-commands/' + uuid, { headers: f.sa });
    assert.equal(http.status, 200);
    assert.equal(http.headers.get('cache-control'), 'private, no-store');
    assert.equal(((await http.json()) as { result_id: string }).result_id, saved.json().id);
    const ownHttp = await fetch(origin + '/api/v1/citizen/own-evacuation/assistance-requests', { headers: f.citizen });
    assert.equal(ownHttp.status, 200);
    assert.equal(((await ownHttp.json()) as { items: { id: string }[] }).items[0]!.id, requested.json().id);
    await app.close();
    const source = `import assert from 'node:assert/strict';import {buildTestApp,bearer,signIn,PERLITA} from './test/helpers.ts';import {C} from './src/data/collections.ts';
      const input=JSON.parse(process.env.S06_INDEPENDENT_RESTART);const app=await buildTestApp(input.config);
      try{const staff=bearer(await signIn(app,'sa@milagros-admin.test'));const citizen=bearer(await signIn(app,PERLITA));
      const counts=async()=>Promise.all([C.evacuationCommands,C.evacuationAssistance,C.evacuationRequests,C.evacuationHistory].map(c=>app.deps.store.repo(c).count()));const before=await counts();
      const get=async(path,headers)=>{const r=await app.inject({url:'/api/v1'+path,headers});assert.equal(r.statusCode,200,r.body);return r.json();};
      const receipt=await get('/staff/evacuation-assistance-commands/'+input.uuid,staff);assert.equal(receipt.result_id,input.assistance);assert.equal(receipt.result_version,1);assert.equal('private_note'in receipt,false);
      const ownReceipt=await get('/citizen/own-evacuation/assistance-commands/'+input.requestUuid,citizen);assert.equal(ownReceipt.result_id,input.request);
      const list=await get('/citizen/own-evacuation/assistance-requests',citizen);assert.equal(list.items[0].id,input.request);assert.equal('owner_user_id'in list.items[0],false);
      const current=await get(input.path,staff);assert.equal(current.display.members.length,3);assert.equal(current.dependencies.admission,'unavailable');assert.deepEqual(await counts(),before);process.stdout.write('S06_INDEPENDENT_RESTART_PASS');
      }finally{await app.close();}`;
    const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
      cwd: process.cwd(),
      windowsHide: true,
      timeout: CHILD_TIMEOUT_MS,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_ENV: 'test',
        ENV_FILE: '/nonexistent',
        S06_INDEPENDENT_RESTART: JSON.stringify({
          config,
          uuid,
          requestUuid,
          assistance: saved.json().id,
          request: requested.json().id,
          path: f.path,
        }),
      },
    });
    assert.match(output, /S06_INDEPENDENT_RESTART_PASS/);
  } finally {
    await app.close();
    await cleanup(dir);
  }
});
