import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { buildDemoApp } from '../helpers.ts';
import { reliefFixture } from '../relief-fixtures.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
it('normal HTTP review survives a fresh OS process with immutable original and unchanged draft/lot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-review-restart-'));
  let app;
  try {
    const data = join(dir, 'collections'),
      uploads = join(dir, 'uploads');
    app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: data, UPLOADS_DIR: uploads });
    const f = await reliefFixture(app),
      d = await f.draft();
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const auth = await fetch(origin + '/api/v1/auth/sign-in', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'password', identifier: 'sa@milagros-admin.test', password: 'demo' }),
    });
    assert.equal(auth.status, 200);
    const session = (await auth.json()) as { token: string };
    const headers = { authorization: 'Bearer ' + session.token, 'content-type': 'application/json' };
    const body = {
      client_uuid: randomUUID(),
      expected_request_version: 1,
      expected_review_version: 0,
      disposition: 'needs_information',
      reason: 'Generated real HTTP administrative clarification',
      source: 'Generated HTTP source',
    };
    const response = await fetch(origin + '/api/v1' + d.path + '/reviews', { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.clone().text());
    const outcome = (await response.json()) as { original: unknown };
    await app.close();
    const source = `import assert from 'node:assert/strict';import {buildTestApp} from './test/helpers.ts';const i=JSON.parse(process.env.REVIEW_RESTART_INPUT);const app=await buildTestApp({DATA_ADAPTER:'file',DATA_DIR:i.data,UPLOADS_DIR:i.uploads});try{const read=await app.inject({url:'/api/v1/staff/relief-review-commands/'+i.body.client_uuid,headers:i.headers});assert.equal(read.statusCode,200,read.body);assert.deepEqual(read.json().original,i.original);assert.equal(read.json().current.request.version,1);assert.equal(read.json().current.request.phase,'draft');const replay=await app.inject({method:'POST',url:'/api/v1'+i.path+'/reviews',headers:i.headers,payload:i.body});assert.equal(replay.statusCode,200,replay.body);assert.deepEqual(replay.json().original,i.original);const history=await app.inject({url:'/api/v1'+i.path+'/reviews',headers:i.headers});assert.equal(history.json().items.length,1);const lot=await app.inject({url:'/api/v1/staff/relief-lots/'+i.lot+'/balance',headers:i.headers});assert.equal(lot.json().lot_version,1);process.stdout.write('ADMIN_REVIEW_HTTP_RESTART_PASS');}finally{await app.close();}`;
    const result = execFileSync(
      process.execPath,
      ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, '--input-type=module', '-e', source],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          ENV_FILE: '/nonexistent',
          REVIEW_RESTART_INPUT: JSON.stringify({ data, uploads, path: d.path, body, headers, original: outcome.original, lot: f.lot.id }),
        },
        encoding: 'utf8',
        windowsHide: true,
        timeout: CHILD_TIMEOUT_MS,
      },
    );
    assert.match(result, /ADMIN_REVIEW_HTTP_RESTART_PASS/);
  } finally {
    await app?.close();
    const target = resolve(dir);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert(basename(target).startsWith('mil-review-restart-'));
    await rm(target, { recursive: true, force: true });
  }
});
