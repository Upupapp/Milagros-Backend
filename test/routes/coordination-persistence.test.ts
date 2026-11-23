import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp } from '../helpers.ts';
import { coordinationFixture } from '../coordination-fixtures.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
async function cleanup(dir: string) {
  const target = resolve(dir);
  if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('mil-directory-restart-'))
    throw new Error('Unexpected isolated cleanup path');
  await rm(target, { recursive: true, force: true });
}
it('S10 fresh OS process retains publication/revocation, immutable command receipt and private-safe history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-directory-restart-'));
  let app: FastifyInstance | undefined;
  try {
    const data = join(dir, 'collections');
    const uploads = join(dir, 'uploads');
    app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: data, UPLOADS_DIR: uploads });
    const f = await coordinationFixture(app);
    const pub = await f.publish();
    const revoked = await f.call('POST', f.path + '/revoke', f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.raw()).version,
      reason: 'Synthetic durable revocation',
    });
    assert.equal(revoked.statusCode, 200, revoked.body);
    await app.close();
    const source = `import assert from 'node:assert/strict';import{buildTestApp,bearer,signIn}from'./test/helpers.ts';const i=JSON.parse(process.env.DIRECTORY_RESTART_INPUT);const app=await buildTestApp({DATA_ADAPTER:'file',DATA_DIR:i.data,UPLOADS_DIR:i.uploads});try{const h=bearer(await signIn(app,'sa@milagros-admin.test'));const call=(method,path,payload)=>app.inject({method,url:'/api/v1'+path,headers:h,...(payload?{payload}:{})});const before=await call('GET','/coordination-contacts/'+i.id);assert.equal(before.statusCode,404);const replay=await call('POST',i.path+'/publish',i.body);assert.equal(replay.statusCode,200,replay.body);assert.deepEqual(replay.json(),i.receipt);assert.equal((await call('GET','/coordination-contacts/'+i.id)).statusCode,404);const history=await call('GET',i.path+'/history');assert.equal(history.statusCode,200,history.body);assert.equal(history.json().items.length,4);assert.equal(history.json().items.every(h=>h.snapshot.publication_current===false),true);process.stdout.write('S10_RESTART_PASS');}finally{await app.close();}`;
    const result = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        ENV_FILE: '/nonexistent',
        DIRECTORY_RESTART_INPUT: JSON.stringify({ data, uploads, id: f.id, path: f.path, ...pub }),
      },
      windowsHide: true,
      timeout: CHILD_TIMEOUT_MS,
      encoding: 'utf8',
    });
    assert.match(result, /S10_RESTART_PASS/);
  } finally {
    await app?.close();
    await cleanup(dir);
  }
});
