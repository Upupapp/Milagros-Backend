import assert from 'node:assert/strict';
import { it } from 'node:test';
import { cp, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, basename, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { buildDemoApp } from '../helpers.ts';
import { checkoutFixture } from '../checkout-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import type { RepositoryFactory } from '../../src/ports/repository.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
async function cleanup(dir: string) {
  assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
  assert(basename(dir).startsWith('mil-s06-c-'));
  await rm(dir, { recursive: true, force: true });
}
it('actual HTTP all five checkout originals survive graceful close and fresh OS process; signed arrival/current citizen state reconciles', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-s06-c-'));
  let app;
  try {
    app = await buildDemoApp({ SYNTHETIC_ARRIVAL: 'true', SYNTHETIC_CHECKOUT: 'true', DATA_ADAPTER: 'file', DATA_DIR: dir });
    const f = await checkoutFixture(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    assert(address && typeof address !== 'string');
    const url = 'http://127.0.0.1:' + address.port + '/api/v1' + f.root,
      receipts: unknown[] = [];
    async function post(payload: Record<string, unknown>) {
      const response = await fetch(url + '/commands', {
        method: 'POST',
        headers: { ...f.actor.headers, 'content-type': 'application/json' },
        body: JSON.stringify(f.body(String(payload.kind), payload)),
      });
      assert.equal(response.status, 200, await (response.status === 200 ? Promise.resolve('') : response.text()));
      const value = (await response.json()) as {
        original: { result: { draft?: { id: string; version: number; aggregate_version: number } } };
      };
      receipts.push(value.original);
      return value.original;
    }
    const fields = await f.fields(),
      d = await post({ kind: 'checkout_draft_create', fields }),
      e = await post({
        kind: 'checkout_draft_edit',
        draft_id: d.result.draft!.id,
        expected_draft_version: d.result.draft!.version,
        fields,
      }),
      o = await post({
        kind: 'checkout_observe',
        draft_id: e.result.draft!.id,
        expected_draft_version: e.result.draft!.version,
        departure_observed: true,
        manual_source: 'SYNTHETIC actual departure observation',
      });
    await post({
      kind: 'checkout',
      draft_id: o.result.draft!.id,
      expected_draft_version: o.result.draft!.version,
      expected_aggregate_version: o.result.draft!.aggregate_version,
    });
    await post({ kind: 'checkout_fence', target_uuid: randomUUID(), target_kind: 'checkout_draft_create' });
    await app.close();
    app = undefined;
    const script = `import assert from 'node:assert/strict';import {buildDemoApp,bearer,signIn,PERLITA}from'./test/helpers.ts';const p=JSON.parse(process.argv[1]),app=await buildDemoApp({SYNTHETIC_ARRIVAL:'true',SYNTHETIC_CHECKOUT:'true',DATA_ADAPTER:'file',DATA_DIR:p.dir}),h=bearer(await signIn(app,'viewer@milagros-admin.test'));for(const original of p.receipts){const q=await app.inject({url:'/api/v1/staff/synthetic-checkouts/commands/'+original.client_uuid+'?cohort_id='+p.cohort,headers:h});assert.equal(q.statusCode,200,q.body);assert.deepEqual(q.json().original,original);if(original.kind==='checkout_observe'){assert.equal(q.json().current.observation_current,false);assert(q.json().current.draft.consumed_at);}}const citizen=await app.inject({url:'/api/v1/citizen/own-evacuation',headers:bearer(await signIn(app,PERLITA))});assert.equal(citizen.statusCode,200);assert.equal(citizen.json().member_states.filter(m=>m.state==='departed').length,1);assert.equal(app.deps.evacuationAuthority.kind,'unavailable');await app.close();console.log('FRESH_PROCESS_FIVE_CHECKOUT_ORIGINALS_OK');`;
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script, JSON.stringify({ dir, cohort: f.cohortId, receipts })],
      { cwd: root, encoding: 'utf8', windowsHide: true, timeout: CHILD_TIMEOUT_MS },
    );
    assert.equal(child.status, 0, child.stderr + child.stdout);
    assert.match(child.stdout, /FRESH_PROCESS_FIVE_CHECKOUT_ORIGINALS_OK/);
  } finally {
    if (app) await app.close();
    await cleanup(dir);
  }
});
it('checkout healthy transaction rollback covers selected indexes, counter, consumed observation, journal, typed namespace, history, event and audit', async () => {
  const app = await buildDemoApp({ SYNTHETIC_ARRIVAL: 'true', SYNTHETIC_CHECKOUT: 'true' });
  try {
    const f = await checkoutFixture(app),
      d = await f.observed(),
      before = await f.snapshot(),
      store = app.deps.store,
      original = store.run.bind(store);
    store.run = (fn) =>
      original((tx) => {
        const proxy = new Proxy(tx, {
          get(target, key) {
            if (key === 'repo')
              return (spec: Parameters<RepositoryFactory['repo']>[0]) => {
                const repo = target.repo(spec);
                if (spec.name === C.checkoutEvents.name)
                  return new Proxy(repo, {
                    get(r, k) {
                      if (k === 'insert')
                        return async () => {
                          throw Error('TEST checkout event persist callback failure');
                        };
                      const v = Reflect.get(r, k);
                      return typeof v === 'function' ? v.bind(r) : v;
                    },
                  });
                return repo;
              };
            const v = Reflect.get(target, key);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
        return fn(proxy);
      });
    const q = await f.send(f.apply(d));
    assert.equal(q.statusCode, 500, q.body);
    store.run = original;
    assert.deepEqual(await f.snapshot(), before);
    assert.equal((await f.view()).sources[0].counter.present, 2);
  } finally {
    await app.close();
  }
});
it('strict FileStore includes checkout sidecar and quarantine detection; missing journal cannot be treated as no checkout', async () => {
  // One healthy store with an applied checkout, copied once per fault (building it is the slow part).
  const healthy = await mkdtemp(join(tmpdir(), 'mil-s06-c-'));
  let app;
  try {
    app = await buildDemoApp({ SYNTHETIC_ARRIVAL: 'true', SYNTHETIC_CHECKOUT: 'true', DATA_ADAPTER: 'file', DATA_DIR: healthy });
    const f = await checkoutFixture(app),
      d = await f.observed(),
      q = await f.send(f.apply(d));
    assert.equal(q.statusCode, 200, q.body);
    await app.close();
    app = undefined;
    for (const fault of ['none', 'missing-journal', 'tampered-policy', 'incomplete'] as const) {
      const dir = await mkdtemp(join(tmpdir(), 'mil-s06-c-'));
      try {
        await cp(healthy, dir, { recursive: true });
        if (fault === 'missing-journal') await rm(join(dir, 'synthetic_checkout_journal.json'));
        if (fault === 'tampered-policy') {
          const p = join(dir, 'synthetic_checkout_policies.json'),
            data = JSON.parse(await readFile(p, 'utf8'));
          data.rows[0].trust_revision = 1;
          data.rows[0].revoked = true;
          await writeFile(p, JSON.stringify(data));
        }
        if (fault === 'incomplete') await writeFile(join(dir, '.arrival-persist-incomplete'), 'TEST interrupted checkout');
        if (fault === 'none') {
          // The control: an untouched copy opens, so each rejection below is its fault's.
          await (
            await buildDemoApp({ SYNTHETIC_ARRIVAL: 'true', SYNTHETIC_CHECKOUT: 'true', DATA_ADAPTER: 'file', DATA_DIR: dir })
          ).close();
          continue;
        }
        await assert.rejects(
          () => buildDemoApp({ SYNTHETIC_ARRIVAL: 'true', SYNTHETIC_CHECKOUT: 'true', DATA_ADAPTER: 'file', DATA_DIR: dir }),
          (e) => (e as { code: string }).code === 'ARRIVAL_STORE_UNSAFE',
          fault,
        );
      } finally {
        await cleanup(dir);
      }
    }
  } finally {
    if (app) await app.close();
    await cleanup(healthy);
  }
});
it('checkout requires explicit capability and normal unavailable authority; nonproduction file/clock/adapter restrictions remain mandatory', async () => {
  const app = await buildDemoApp();
  try {
    assert.equal((await app.inject({ url: '/api/v1/staff/synthetic-checkouts/context' })).statusCode, 401);
  } finally {
    await app.close();
  }
  await assert.rejects(() => buildDemoApp({ SYNTHETIC_CHECKOUT: 'true' }), /requires isolated synthetic arrival/);
  await assert.rejects(
    () => buildDemoApp({ SYNTHETIC_ARRIVAL: 'true', SYNTHETIC_CHECKOUT: 'true', NODE_ENV: 'production', AUTH_PROVIDER: 'none' }),
    /nonproduction mock/,
  );
  await assert.rejects(
    () => buildDemoApp({ SYNTHETIC_ARRIVAL: 'true', SYNTHETIC_CHECKOUT: 'true', NODE_ENV: 'development', DATA_ADAPTER: 'memory' }),
    /owned integrity/,
  );
});
