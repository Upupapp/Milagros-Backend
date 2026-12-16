import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp } from '../helpers.ts';
import { readinessFixture } from '../readiness-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
async function cleanup(dir: string) {
  const target = resolve(dir);
  assert.equal(dirname(target), resolve(tmpdir()));
  assert.ok(basename(target).startsWith('mil-readiness-restart-'));
  await rm(target, { recursive: true, force: true });
}
it('S05 normal actual HTTP approval and own receipt survive close/fresh OS process, with no duplicate domain writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-readiness-restart-'));
  let app: FastifyInstance | undefined;
  try {
    const data = join(dir, 'collections'),
      uploads = join(dir, 'uploads');
    app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: data, UPLOADS_DIR: uploads });
    const f = await readinessFixture(app);
    await f.save();
    await f.submit();
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    assert.ok(address && typeof address !== 'string');
    const body = await f.decideBody();
    const res = await fetch('http://127.0.0.1:' + address.port + '/api/v1' + f.root + '/decisions', {
      method: 'POST',
      headers: { ...f.mdrrmo, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
    const outcome = (await res.json()) as { original: unknown; current: unknown };
    const before = {
      history: await app.deps.store.repo(C.readinessHistory).count(),
      commands: await app.deps.store.repo(C.readinessCommands).count(),
      audit: await app.deps.store.repo(C.auditLog).count(),
      counter: await app.deps.store.repo(C.readinessCounters).findOne({ centre_id: f.id }),
    };
    await app.close();
    app = undefined;
    const source = `import assert from 'node:assert/strict';import {buildTestApp,bearer,signIn} from './test/helpers.ts';import {C} from './src/data/collections.ts';const i=JSON.parse(process.env.READINESS_RESTART_INPUT);const app=await buildTestApp({DATA_ADAPTER:'file',DATA_DIR:i.data,UPLOADS_DIR:i.uploads});try{const h=bearer(await signIn(app,'mswdo2@milagros-admin.test'));const call=(method,path,payload)=>app.inject({method,url:'/api/v1'+path,headers:h,...(payload?{payload}:{})});const recovered=await call('GET','/staff/centre-readiness-commands/'+i.body.client_uuid);assert.equal(recovered.statusCode,200,recovered.body);assert.deepEqual(recovered.json().original,i.original);assert.equal(recovered.json().current.applicability.available,true);const replay=await call('POST',i.root+'/decisions',i.body);assert.equal(replay.statusCode,200,replay.body);assert.deepEqual(replay.json().original,i.original);assert.equal(await app.deps.store.repo(C.readinessHistory).count(),i.before.history);assert.equal(await app.deps.store.repo(C.readinessCommands).count(),i.before.commands);assert.equal(await app.deps.store.repo(C.auditLog).count(),i.before.audit+1,'only the receipt read is added');assert.deepEqual(await app.deps.store.repo(C.readinessCounters).findOne({centre_id:i.id}),i.before.counter);assert.equal(app.deps.evacuationAuthority.kind,'unavailable');process.stdout.write('S05_READINESS_RESTART_PASS');}finally{await app.close();}`;
    assert.match(
      execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          ENV_FILE: '/nonexistent',
          READINESS_RESTART_INPUT: JSON.stringify({ data, uploads, id: f.id, root: f.root, body, original: outcome.original, before }),
        },
        windowsHide: true,
        timeout: CHILD_TIMEOUT_MS,
        encoding: 'utf8',
      }),
      /S05_READINESS_RESTART_PASS/,
    );
  } finally {
    await app?.close();
    await cleanup(dir);
  }
});
