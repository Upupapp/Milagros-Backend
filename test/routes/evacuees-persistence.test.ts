import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { buildDemoApp } from '../helpers.ts';
import { evacuationFixture, SyntheticEvacuationAuthority } from '../evacuation-fixtures.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
async function cleanup(dir: string) {
  const target = resolve(dir);
  if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('mil-evac-restart-'))
    throw new Error('Unexpected isolated cleanup path');
  await rm(target, { recursive: true, force: true });
}

it('S06 file-store fresh process preserves own state, immutable UUID result and consumed confirmation; default authority remains unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-evac-restart-'));
  const data = join(dir, 'collections');
  const clock = new ManualClock('2026-10-16T00:00:00.000Z');
  let app: FastifyInstance | undefined;
  try {
    app = await buildDemoApp(
      { DATA_ADAPTER: 'file', DATA_DIR: data, UPLOADS_DIR: join(dir, 'uploads') },
      { clock, evacuationAuthority: new SyntheticEvacuationAuthority(clock) },
    );
    const f = await evacuationFixture(app);
    const d = await f.draft('arrival');
    const body = { client_uuid: randomUUID(), expected_version: 1, draft_id: d.id, centre_versions: await f.versions() };
    const first = await f.call('POST', f.path + '/arrive', f.sa, body);
    assert.equal(first.statusCode, 200, first.body);
    assert.ok((await app.deps.store.repo(C.evacuationDrafts).require(d.id)).consumed_at);
    await app.close();
    const source = `import assert from 'node:assert/strict';import {buildTestApp,bearer,signIn,PERLITA} from './test/helpers.ts';import {C} from './src/data/collections.ts';import {ManualClock} from './src/ports/clock.ts';
      const input=JSON.parse(process.env.EVAC_RESTART_INPUT);const app=await buildTestApp({DATA_ADAPTER:'file',DATA_DIR:input.data,UPLOADS_DIR:input.uploads},{clock:new ManualClock('2026-10-16T00:00:01.000Z')});
      try{const staff=bearer(await signIn(app,'sa@milagros-admin.test'));const citizen=bearer(await signIn(app,PERLITA));const read=await app.inject({url:'/api/v1/citizen/own-evacuation',headers:citizen});assert.equal(read.statusCode,200,read.body);assert.equal(read.json().member_states.length,3);assert.equal(read.json().admission_dependency,'unavailable');
      const withheld=await app.inject({method:'POST',url:'/api/v1'+input.path+'/arrive',headers:staff,payload:input.body});assert.equal(withheld.statusCode,503,withheld.body);
      const {SyntheticEvacuationAuthority}=await import('./test/evacuation-fixtures.ts');app.deps.evacuationAuthority=new SyntheticEvacuationAuthority(app.deps.clock);
      const replay=await app.inject({method:'POST',url:'/api/v1'+input.path+'/arrive',headers:staff,payload:input.body});assert.equal(replay.statusCode,200,replay.body);assert.deepEqual(replay.json().snapshot,input.snapshot);assert.equal(replay.json().current.dependencies.admission,'test_only');
        const draft=await app.deps.store.repo(C.evacuationDrafts).require(input.draft);assert.ok(draft.consumed_at);assert.equal(await app.deps.store.repo(C.evacuationMembers).count(),3);process.stdout.write('S06_RESTART_PASS');
      }finally{await app.close();}`;
    const result = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        ENV_FILE: '/nonexistent',
        EVAC_RESTART_INPUT: JSON.stringify({
          data,
          uploads: join(dir, 'uploads'),
          path: f.path,
          body,
          snapshot: first.json().snapshot,
          draft: d.id,
        }),
      },
      windowsHide: true,
      timeout: CHILD_TIMEOUT_MS,
      encoding: 'utf8',
    });
    assert.match(result, /S06_RESTART_PASS/);
  } finally {
    await app?.close();
    await cleanup(dir);
  }
});
