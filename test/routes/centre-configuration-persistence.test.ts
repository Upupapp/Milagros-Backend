import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { it } from 'node:test';
import { buildDemoApp } from '../helpers.ts';
import { configurationFixture } from '../configuration-fixtures.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
async function cleanup(dir: string) {
  const target = resolve(dir);
  if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('mil-s05-config-'))
    throw Error('Unexpected temporary cleanup target');
  await rm(target, { recursive: true, force: true });
}
it('S05-O actual HTTP, same UUID replay and fresh process preserve minimal original receipts, redaction and unapproved state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-s05-config-')),
    config = { DATA_ADAPTER: 'file', DATA_DIR: join(dir, 'collections'), UPLOADS_DIR: join(dir, 'uploads') },
    app = await buildDemoApp(config);
  try {
    const f = await configurationFixture(app);
    const granted = await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['centre-configuration'], items: { 'Centre configuration': ['View', 'View configuration history'] } } },
    });
    assert.equal(granted.statusCode, 200, granted.body);
    const origin = await app.listen({ host: '127.0.0.1', port: 0 }),
      body = {
        client_uuid: randomUUID(),
        expected_version: 3,
        profile_revision: 1,
        inventory: { ...f.inventory, rooms: [{ ...f.inventory.rooms[0]!, people: 2 }] },
      };
    const send = () =>
      fetch(origin + '/api/v1' + f.configPath + '/inventory', {
        method: 'POST',
        headers: { ...f.sa, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const first = await send();
    assert.equal(first.status, 200);
    const receipt = await first.json();
    const replay = await send();
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), receipt);
    const read = await fetch(origin + '/api/v1/staff/centre-configuration-commands/' + f.createBody.client_uuid, { headers: f.sa });
    assert.equal(read.status, 200);
    assert.equal(read.headers.get('cache-control'), 'private, no-store');
    assert.equal(((await read.json()) as { configuration_version: number }).configuration_version, 1);
    await app.close();
    const source = `import assert from 'node:assert/strict';import {buildTestApp,bearer,signIn} from './test/helpers.ts';import {C} from './src/data/collections.ts';const input=JSON.parse(process.env.CONFIG_REOPEN);const app=await buildTestApp(input.config);try{const staff=bearer(await signIn(app,'sa@milagros-admin.test')),viewer=bearer(await signIn(app,'viewer@milagros-admin.test'));const get=async(path,headers)=>{const r=await app.inject({url:'/api/v1'+path,headers});assert.equal(r.statusCode,200,r.body);return r.json();};
   const receipt=await get('/staff/centre-configuration-commands/'+input.uuid,staff);assert.equal(receipt.configuration_id,input.id);assert.equal(receipt.configuration_version,1);assert.equal('digest'in receipt,false);const current=await get(input.path,staff);assert.equal(current.version,4);assert.equal(current.inventory.rooms[0].people,2);assert.equal(current.approval.available,false);assert.equal(current.operational_authority,'unavailable');assert.ok(current.evidence[0].applicability.reasons.includes('inventory_revision_mismatch'));const safe=await get(input.path,viewer);assert.equal(safe.evidence[0].private,null);assert.equal(safe.policy,null);const history=await get(input.path+'/history?limit=2',viewer);assert.equal(history.items.length,2);assert.ok(history.next_cursor);assert.equal(app.deps.evacuationAuthority.kind,'unavailable');assert.equal(await app.deps.store.repo(C.centreConfigCommands).count(),4);assert.equal(await app.deps.store.repo(C.centreConfigHistory).count(),4);assert.equal(await app.deps.store.repo(C.evacuationMembers).count(),0);process.stdout.write('CONFIG_REOPEN_PASS');}finally{await app.close();}`;
    const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
      cwd: process.cwd(),
      windowsHide: true,
      timeout: CHILD_TIMEOUT_MS,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_ENV: 'test',
        ENV_FILE: '/nonexistent',
        CONFIG_REOPEN: JSON.stringify({ config, uuid: f.createBody.client_uuid, id: f.configurationId, path: f.configPath }),
      },
    });
    assert.match(output, /CONFIG_REOPEN_PASS/);
  } finally {
    await app.close();
    await cleanup(dir);
  }
});
