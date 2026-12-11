import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp } from '../helpers.ts';
import { reliefFixture } from '../relief-fixtures.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
async function cleanup(dir: string) {
  const target = resolve(dir);
  if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('mil-relief-restart-'))
    throw new Error('Unexpected isolated cleanup path');
  await rm(target, { recursive: true, force: true });
}

it('S07 fresh OS process retains durable draft, history and original UUID receipt, with unavailable policy unchanged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-relief-restart-'));
  const data = join(dir, 'collections');
  let app: FastifyInstance | undefined;
  try {
    app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: data, UPLOADS_DIR: join(dir, 'uploads') });
    const f = await reliefFixture(app);
    const d = await f.draft();
    const edit = await f.call('PATCH', d.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      fields: { ...f.fields, quantity: '2.125' },
      private_note: '',
    });
    assert.equal(edit.statusCode, 200, edit.body);
    await app.close();
    const source = `import assert from 'node:assert/strict';import {buildTestApp,bearer,signIn,PERLITA} from './test/helpers.ts';const input=JSON.parse(process.env.RELIEF_RESTART_INPUT);const app=await buildTestApp({DATA_ADAPTER:'file',DATA_DIR:input.data,UPLOADS_DIR:input.uploads});
      try{const staff=bearer(await signIn(app,'sa@milagros-admin.test'));const citizen=bearer(await signIn(app,PERLITA));const read=await app.inject({url:'/api/v1'+input.path,headers:staff});assert.equal(read.statusCode,200,read.body);assert.equal(read.json().version,2);assert.equal(read.json().quantity,'2.125');
      const retry=await app.inject({method:'POST',url:'/api/v1/staff/relief-requests',headers:staff,payload:input.body});assert.equal(retry.statusCode,200,retry.body);assert.deepEqual(retry.json(),input.receipt);
      const own=await app.inject({url:'/api/v1/citizen/own-relief-drafts/'+input.receipt.entity_id,headers:citizen});assert.equal(own.statusCode,200,own.body);assert.equal(own.json().submitted,false);assert.equal(own.json().dependency,'unavailable');
      const history=await app.inject({url:'/api/v1'+input.path+'/history',headers:staff});assert.equal(history.statusCode,200,history.body);assert.equal(history.json().items.length,2);process.stdout.write('S07_RESTART_PASS');}finally{await app.close();}`;
    const result = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        ENV_FILE: '/nonexistent',
        RELIEF_RESTART_INPUT: JSON.stringify({ data, uploads: join(dir, 'uploads'), ...d }),
      },
      windowsHide: true,
      timeout: CHILD_TIMEOUT_MS,
      encoding: 'utf8',
    });
    assert.match(result, /S07_RESTART_PASS/);
  } finally {
    await app?.close();
    await cleanup(dir);
  }
});
