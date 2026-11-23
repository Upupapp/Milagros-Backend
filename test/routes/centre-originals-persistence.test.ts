import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { it } from 'node:test';
import { buildDemoApp } from '../helpers.ts';
import { originalFixture } from '../original-fixtures.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
async function cleanup(dir: string) {
  const target = resolve(dir);
  if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('mil-s05-original-'))
    throw Error('Unexpected temporary cleanup target');
  await rm(target, { recursive: true, force: true });
}
it('S05-OE actual HTTP upload/attach/unlink and fresh process preserve exact retained bytes, intent fence and original receipt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-s05-original-')),
    config = { DATA_ADAPTER: 'file', DATA_DIR: join(dir, 'collections'), STORAGE: 'local', UPLOADS_DIR: join(dir, 'uploads') },
    app = await buildDemoApp(config);
  try {
    const f = await originalFixture(app);
    assert.equal((await f.reserve()).statusCode, 200);
    const origin = await app.listen({ host: '127.0.0.1', port: 0 }),
      form = new FormData();
    form.set('file', new Blob([new Uint8Array(f.bytes)], { type: 'image/png' }), 'Synthetic original.png');
    const transfer = await fetch(origin + '/api/v1' + f.root + '/intents/' + f.uuid + '/transfer', {
      method: 'POST',
      headers: f.sa,
      body: form,
    });
    assert.equal(transfer.status, 200, await transfer.clone().text());
    const result = (await transfer.json()) as { file_id: string };
    const attachBody = {
        client_uuid: randomUUID(),
        file_id: result.file_id,
        expected_version: 1,
        expected_configuration_version: 3,
        profile_revision: 1,
      },
      attached = await f.call('POST', f.root + '/attach', f.sa, attachBody);
    assert.equal(attached.statusCode, 200, attached.body);
    assert.equal(
      (
        await f.call('POST', f.root + '/unlink', f.sa, {
          client_uuid: randomUUID(),
          file_id: result.file_id,
          expected_version: 2,
          expected_configuration_version: 4,
          profile_revision: 1,
          reason: 'Synthetic retained historical original',
        })
      ).statusCode,
      200,
    );
    const cancelled = randomUUID();
    assert.equal((await f.call('POST', f.root + '/intents/' + cancelled + '/cancel', f.sa, {})).json().definitive_no_publication, true);
    await app.close();
    const source = `import assert from 'node:assert/strict';import {createHash} from 'node:crypto';import {buildTestApp,bearer,signIn} from './test/helpers.ts';import {cleanupOrphans} from './src/modules/files/service.ts';const input=JSON.parse(process.env.ORIGINAL_REOPEN);const app=await buildTestApp(input.config);try{const headers=bearer(await signIn(app,'sa@milagros-admin.test'));const get=async(path)=>{const r=await app.inject({url:'/api/v1'+path,headers});assert.equal(r.statusCode,200,r.body);return r;};const intent=(await get(input.root+'/intents/'+input.uuid)).json();assert.equal(intent.file_id,input.file);assert.equal(intent.state,'committed');const fence=(await get(input.root+'/intents/'+input.cancelled)).json();assert.equal(fence.definitive_no_publication,true);const receipt=(await get('/staff/centre-configuration-commands/'+input.attach)).json();assert.equal(receipt.resource_version,2);assert.equal(receipt.configuration_version,4);const bundle=(await get(input.root)).json();assert.equal(bundle.configuration_version,5);assert.equal(bundle.evidence_version,3);assert.equal(bundle.current,null);assert.equal(bundle.history.length,2);assert.equal(bundle.history[1].reason,'Synthetic retained historical original');await cleanupOrphans(app.deps,-1);const downloaded=await get(input.root+'/files/'+input.file+'/download');assert.equal(createHash('sha256').update(downloaded.rawPayload).digest('hex'),input.sha);assert.equal(downloaded.headers['content-disposition'].startsWith('attachment;'),true);process.stdout.write('ORIGINAL_REOPEN_PASS');}finally{await app.close();}`;
    const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
      cwd: process.cwd(),
      windowsHide: true,
      timeout: CHILD_TIMEOUT_MS,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_ENV: 'test',
        ENV_FILE: '/nonexistent',
        ORIGINAL_REOPEN: JSON.stringify({
          config,
          root: f.root,
          uuid: f.uuid,
          file: result.file_id,
          cancelled,
          attach: attachBody.client_uuid,
          sha: f.body.declaration.sha256,
        }),
      },
    });
    assert.match(output, /ORIGINAL_REOPEN_PASS/);
  } finally {
    await app.close();
    await cleanup(dir);
  }
});
