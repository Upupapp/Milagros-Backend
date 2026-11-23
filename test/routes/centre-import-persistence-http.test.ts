import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp } from '../helpers.ts';
import { importFixture, csv } from '../centre-import-fixtures.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
async function cleanup(dir: string) {
  const target = resolve(dir);
  if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('mil-centre-import-'))
    throw new Error('Unexpected isolated cleanup path');
  await rm(target, { recursive: true, force: true });
}
it('S05-A2 fresh process recovers immutable row outcome, canonical ID and no duplicate execution', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-centre-import-'));
  let app: FastifyInstance | undefined;
  try {
    const data = join(dir, 'collections'),
      uploads = join(dir, 'uploads');
    app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: data, UPLOADS_DIR: uploads });
    const f = await importFixture(app),
      p = await f.preview(),
      body = { client_uuid: randomUUID(), row_token: p.rows[0].row_token, decision: 'Create', confirmed_update: false };
    const path = '/staff/centre-imports/' + p.job_id + '/rows/1';
    const saved = await f.call('POST', path, f.sa, body);
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().status, 'Saved');
    await app.close();
    const source = `import assert from 'node:assert/strict';import{buildTestApp,bearer,signIn}from'./test/helpers.ts';const i=JSON.parse(process.env.CENTRE_IMPORT_RESTART);const app=await buildTestApp({DATA_ADAPTER:'file',DATA_DIR:i.data,UPLOADS_DIR:i.uploads});try{const headers=bearer(await signIn(app,'sa@milagros-admin.test'));const call=(method,path,payload)=>app.inject({method,url:'/api/v1'+path,headers,...(payload?{payload}:{})});const r=await call('POST',i.path,i.body);assert.equal(r.statusCode,200,r.body);assert.deepEqual(r.json(),i.result);const read=await call('GET','/staff/centre-profiles/'+i.result.receipt.entity_id);assert.equal(read.statusCode,200,read.body);assert.equal(read.json().version,1);const results=await call('GET','/staff/centre-imports/'+i.job);assert.equal(results.statusCode,200,results.body);assert.equal(results.json().items.length,1);assert.equal((await call('GET','/centre-profiles/'+i.result.receipt.entity_id)).statusCode,404);process.stdout.write('S05_IMPORT_RESTART_PASS');}finally{await app.close();}`;
    assert.match(
      execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          ENV_FILE: '/nonexistent',
          CENTRE_IMPORT_RESTART: JSON.stringify({ data, uploads, job: p.job_id, path, body, result: saved.json() }),
        },
        windowsHide: true,
        timeout: CHILD_TIMEOUT_MS,
        encoding: 'utf8',
      }),
      /S05_IMPORT_RESTART_PASS/,
    );
  } finally {
    await app?.close();
    await cleanup(dir);
  }
});
it('S05-A2 actual ephemeral HTTP preview/commit/replay is durable and never auto-public', async () => {
  const app = await buildDemoApp();
  try {
    const f = await importFixture(app),
      origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const post = async (path: string, body: unknown) => {
      const r = await fetch(origin + '/api/v1' + path, {
        method: 'POST',
        headers: { ...f.sa, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await r.text();
      assert.equal(r.status, 200, text);
      return JSON.parse(text);
    };
    const p = await post('/staff/centre-import-preview', { job_id: randomUUID(), csv: csv([f.fields]) }),
      body = { client_uuid: randomUUID(), row_token: p.rows[0].row_token, decision: 'Create', confirmed_update: false },
      path = '/staff/centre-imports/' + p.job_id + '/rows/1',
      saved = await post(path, body);
    assert.equal(saved.status, 'Saved');
    assert.deepEqual(await post(path, body), saved);
    const pub = await fetch(origin + '/api/v1/centre-profiles/' + saved.receipt.entity_id);
    assert.equal(pub.status, 404);
    const results = await fetch(origin + '/api/v1/staff/centre-imports/' + p.job_id, { headers: f.sa });
    assert.equal(results.status, 200);
    const text = await results.text();
    assert.equal(text.includes(f.fields.manager), false);
    assert.equal(text.includes(f.fields.contact), false);
    assert.match(results.headers.get('cache-control')!, /no-store/);
  } finally {
    await app.close();
  }
});
