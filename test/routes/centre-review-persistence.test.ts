import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { it } from 'node:test';
import { buildDemoApp } from '../helpers.ts';
import { reviewFixture } from '../review-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
async function cleanup(dir: string) {
  const target = resolve(dir);
  if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('mil-s05-review-'))
    throw Error('Unexpected temporary cleanup target');
  await rm(target, { recursive: true, force: true });
}
it('S05-OP actual HTTP lifecycle and fresh OS process preserve invalidation, immutable decision/receipt and terminal fences', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-s05-review-')),
    config = {
      CENTRE_REVIEW_SYNTHETIC: 'true',
      DATA_ADAPTER: 'file',
      DATA_DIR: join(dir, 'collections'),
      STORAGE: 'local',
      UPLOADS_DIR: join(dir, 'uploads'),
    },
    app = await buildDemoApp(config);
  try {
    const f = await reviewFixture(app),
      origin = await app.listen({ host: '127.0.0.1', port: 0 });
    async function http(path: string, actor = f.A, body?: unknown) {
      const response = await fetch(origin + '/api/v1' + f.root + path, {
        method: body ? 'POST' : 'GET',
        headers: { ...actor.headers, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      return response.json() as Promise<Record<string, unknown>>;
    }
    const created = await http('/cases', f.A, {
        client_uuid: randomUUID(),
        manifest: await f.manifest(),
        predecessor_id: null,
        expected_lineage_version: 0,
        reason: 'SYNTHETIC actual HTTP test',
      }),
      id = created.case_id as string;
    await http('/cases/' + id + '/submit', f.A, { client_uuid: randomUUID(), expected_version: 1 });
    const body = {
        client_uuid: randomUUID(),
        expected_version: 2,
        outcome: 'administratively_approved',
        reason: 'SYNTHETIC actual HTTP decision',
      },
      receipt = await http('/cases/' + id + '/decide', f.B, body);
    const original = await http('/cases/' + id, f.B);
    const file = await app.deps.store.repo(C.files).require(f.file);
    await app.deps.storage.put(file.key, Buffer.from('SYNTHETIC isolated corruption'));
    const invalid = await http('/cases/' + id, f.B);
    assert.ok((invalid.case as { invalidated_at: string }).invalidated_at);
    await app.deps.storage.put(file.key, f.bytes);
    const fenced = randomUUID();
    await http('/commands/' + fenced + '/fence', f.A, { kind: 'prepare' });
    const expectedEvents = await app.deps.store.repo(C.reviewEvents).count();
    await app.close();
    const source = `import assert from 'node:assert/strict';import {buildTestApp,bearer,signIn} from './test/helpers.ts';import {C} from './src/data/collections.ts';const input=JSON.parse(process.env.REVIEW_REOPEN);const app=await buildTestApp(input.config);try{const headers=bearer(await signIn(app,'mswdo2@milagros-admin.test'));const get=async(path,h=headers)=>{const r=await app.inject({url:'/api/v1'+input.root+path,headers:h});assert.equal(r.statusCode,200,r.body);return r.json();};const state=await get('/cases/'+input.id);assert.equal(state.applicability.administratively_current,false);assert.ok(state.case.invalidated_at);assert.deepEqual(state.decision,input.decision);assert.deepEqual(await get('/commands/'+input.uuid),input.receipt);const a=bearer(await signIn(app,'viewer@milagros-admin.test'));assert.equal((await get('/commands/'+input.fenced,a)).definitive_no_execution,true);assert.equal(await app.deps.store.repo(C.reviewEvents).count(),input.expectedEvents);assert.equal(state.operational_authority,'unavailable');process.stdout.write('REVIEW_REOPEN_PASS');}finally{await app.close();}`;
    const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
      cwd: process.cwd(),
      windowsHide: true,
      timeout: CHILD_TIMEOUT_MS,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_ENV: 'test',
        ENV_FILE: '/nonexistent',
        REVIEW_REOPEN: JSON.stringify({
          config,
          root: f.root,
          id,
          uuid: body.client_uuid,
          receipt,
          decision: original.decision,
          fenced,
          expectedEvents,
        }),
      },
    });
    assert.match(output, /REVIEW_REOPEN_PASS/);
  } finally {
    await app.close();
    await cleanup(dir);
  }
});
