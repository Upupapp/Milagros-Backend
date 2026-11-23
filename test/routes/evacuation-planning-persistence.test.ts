import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { it } from 'node:test';
import { buildDemoApp } from '../helpers.ts';
import { planningFixture } from '../planning-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
async function cleanup(dir: string) {
  const target = resolve(dir);
  if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('mil-s05-s06-plan-'))
    throw Error('Unexpected temporary cleanup target');
  await rm(target, { recursive: true, force: true });
}
it('S05-S06-P actual HTTP pure comparisons and fresh OS process preserve sources with no physical/OP commands', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-s05-s06-plan-')),
    config = {
      EVAC_PLANNING_SYNTHETIC: 'true',
      DATA_ADAPTER: 'file',
      DATA_DIR: join(dir, 'data'),
      STORAGE: 'local',
      UPLOADS_DIR: join(dir, 'uploads'),
    },
    app = await buildDemoApp(config);
  try {
    const f = await planningFixture(app),
      origin = await app.listen({ host: '127.0.0.1', port: 0 }),
      specs = [
        C.planningSources,
        C.evacuationMembers,
        C.evacuationFamilies,
        C.evacuationCommands,
        C.evacuationDrafts,
        C.reviewCases,
        C.reviewCommands,
        C.reviewEvents,
        C.centreConfigurations,
        C.centreConfigHistory,
        C.auditLog,
      ],
      snapshot = () => Promise.all(specs.map((s) => app.deps.store.repo(s as typeof C.planningSources).find({})));
    const before = await snapshot(),
      body = { source_id: f.source.id, family_id: f.identity.family_id, intent: 'arrival', mappings: [f.mapping()] };
    let sourceHash = '';
    for (let n = 0; n < 2; n++) {
      const q = await fetch(origin + '/api/v1' + f.root + '/compare', {
        method: 'POST',
        headers: { ...f.A.headers, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(q.status, 200, await q.clone().text());
      assert.equal(q.headers.get('cache-control'), 'private, no-store');
      const result = (await q.json()) as { pass: boolean; persisted: boolean; identity: { source_sha256: string } };
      assert.equal(result.pass, true);
      assert.equal(result.persisted, false);
      sourceHash = result.identity.source_sha256;
      assert.deepEqual(await snapshot(), before);
    }
    await app.close();
    const script = `import assert from 'node:assert/strict';import {buildTestApp,bearer,signIn} from './test/helpers.ts';import {C} from './src/data/collections.ts';const input=JSON.parse(process.env.PLANNING_REOPEN);const app=await buildTestApp(input.config);try{const headers=bearer(await signIn(app,'viewer@milagros-admin.test'));const source=await app.inject({url:'/api/v1/staff/evacuation-planning/sources/'+input.id,headers});assert.equal(source.statusCode,200,source.body);assert.equal(source.json().identity.source_sha256,input.sourceHash);const response=await app.inject({method:'POST',url:'/api/v1/staff/evacuation-planning/compare',headers,payload:input.body});assert.equal(response.statusCode,200,response.body);assert.equal(response.json().pass,true);for(const spec of [C.evacuationMembers,C.evacuationFamilies,C.evacuationDrafts,C.evacuationCommands,C.reviewCases,C.reviewCommands,C.reviewEvents])assert.equal(await app.deps.store.repo(spec).count(),0);assert.equal((await app.deps.store.repo(C.planningSources).require(input.id)).version,1);assert.equal(app.deps.evacuationAuthority.kind,'unavailable');process.stdout.write('PLANNING_REOPEN_PASS');}finally{await app.close();}`;
    const result = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: process.cwd(),
      windowsHide: true,
      timeout: CHILD_TIMEOUT_MS,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_ENV: 'test',
        ENV_FILE: '/nonexistent',
        PLANNING_REOPEN: JSON.stringify({ config, id: f.source.id, sourceHash, body }),
      },
    });
    assert.match(result, /PLANNING_REOPEN_PASS/);
  } finally {
    await app.close();
    await cleanup(dir);
  }
});
