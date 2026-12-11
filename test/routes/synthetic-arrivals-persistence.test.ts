import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, basename, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildDemoApp, bearer, signIn } from '../helpers.ts';
import { arrivalFixture } from '../arrival-fixtures.ts';
import { FileStore } from '../../src/adapters/data/file/file-store.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { randomIdGen } from '../../src/ports/idgen.ts';
import { defineCollection, type Row } from '../../src/ports/repository.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
async function cleanup(dir: string) {
  const base = resolve(tmpdir()),
    target = resolve(dir);
  assert.equal(dirname(target), base);
  assert.ok(basename(target).startsWith('mil-s06-a-'));
  await rm(target, { recursive: true, force: true });
}
it('S06-A actual HTTP all-step outcomes survive graceful close/fresh OS process; original confirmation stays original and consumed current never revives', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-s06-a-'));
  let app;
  try {
    app = await buildDemoApp({ SYNTHETIC_ARRIVAL: 'true', DATA_ADAPTER: 'file', DATA_DIR: dir });
    const f = await arrivalFixture(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    assert.ok(address && typeof address !== 'string');
    const url = 'http://127.0.0.1:' + address.port + '/api/v1' + f.root,
      receipts: unknown[] = [];
    async function post(payload: Record<string, unknown>) {
      const body = { cohort_id: f.cohortId, client_uuid: randomUUID(), aggregate_id: f.aggregateId, ...payload },
        r = await fetch(url + '/commands', {
          method: 'POST',
          headers: { ...f.actor.headers, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      assert.equal(r.status, 200, await (r.status === 200 ? Promise.resolve('') : r.text()));
      const value = (await r.json()) as {
        original: { client_uuid: string; result: { draft?: { id: string; version: number; aggregate_version: number } } };
      };
      receipts.push(value.original);
      return value.original;
    }
    const fields = await f.fields(),
      created = await post({ kind: 'draft_create', fields }),
      edited = await post({
        kind: 'draft_edit',
        draft_id: created.result.draft!.id,
        expected_draft_version: created.result.draft!.version,
        fields,
      }),
      confirmed = await post({
        kind: 'confirm',
        draft_id: edited.result.draft!.id,
        expected_draft_version: edited.result.draft!.version,
        physical_confirmed: true,
        manual_source: 'SYNTHETIC local observation, consumer delivery later discarded',
      });
    await post({
      kind: 'arrive',
      draft_id: confirmed.result.draft!.id,
      expected_draft_version: confirmed.result.draft!.version,
      expected_aggregate_version: confirmed.result.draft!.aggregate_version,
    });
    await post({ kind: 'fence', target_uuid: randomUUID(), target_kind: 'draft_create' });
    await app.close();
    app = undefined;
    const script = `import assert from 'node:assert/strict';import {buildDemoApp,bearer,signIn} from './test/helpers.ts';const p=JSON.parse(process.argv[1]);const app=await buildDemoApp({SYNTHETIC_ARRIVAL:'true',DATA_ADAPTER:'file',DATA_DIR:p.dir});const h=bearer(await signIn(app,'viewer@milagros-admin.test'));for(const original of p.receipts){const q=await app.inject({url:'/api/v1/staff/synthetic-arrivals/commands/'+original.client_uuid+'?cohort_id='+p.cohort,headers:h});assert.equal(q.statusCode,200,q.body);assert.deepEqual(q.json().original,original);if(original.kind==='confirm'){assert.equal(q.json().current.confirmation_current,false);assert.ok(q.json().current.draft.consumed_at);assert.ok(original.result.draft.confirmation);}}assert.equal(app.deps.evacuationAuthority.kind,'unavailable');await app.close();console.log('FRESH_OS_ALL_FIVE_TYPED_ORIGINALS_OK');`;
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script, JSON.stringify({ dir, cohort: f.cohortId, receipts })],
      { cwd: root, encoding: 'utf8', windowsHide: true, timeout: CHILD_TIMEOUT_MS },
    );
    assert.equal(child.status, 0, child.stderr + child.stdout);
    assert.match(child.stdout, /FRESH_OS_ALL_FIVE_TYPED_ORIGINALS_OK/);
  } finally {
    if (app) await app.close();
    await cleanup(dir);
  }
});

it('strict synthetic FileStore rejects unsealed promotion, missing/tampered collections and interrupted-persist marker instead of manufacturing absence', async () => {
  for (const fault of ['unsealed', 'missing', 'tampered', 'marker', 'downgrade'] as const) {
    const dir = await mkdtemp(join(tmpdir(), 'mil-s06-a-'));
    try {
      const clock = new ManualClock('2026-10-17T00:00:00Z'),
        spec = defineCollection<Row & { value: string }>('synthetic_integrity_test'),
        store = FileStore.open(dir, clock, randomIdGen, true);
      await store.run((tx) => tx.repo(spec).insert({ value: 'SYNTHETIC' }));
      await store.close();
      if (fault === 'unsealed') await rm(join(dir, '.arrival-integrity'));
      if (fault === 'missing') await rm(join(dir, 'synthetic_integrity_test.json'));
      if (fault === 'tampered') await writeFile(join(dir, 'synthetic_integrity_test.json'), '{}');
      if (fault === 'marker') await writeFile(join(dir, '.arrival-persist-incomplete'), 'TEST INTERRUPTED');
      assert.throws(
        () => FileStore.open(dir, clock, randomIdGen, fault !== 'downgrade'),
        (e) => (e as { code: string }).code === 'ARRIVAL_STORE_UNSAFE',
      );
    } finally {
      await cleanup(dir);
    }
  }
});

it('running strict store detects external tamper and becomes unavailable on reads; no terminal outcome inference', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-s06-a-'));
  const store = FileStore.open(dir, new ManualClock('2026-10-17T00:00:00Z'), randomIdGen, true),
    spec = defineCollection<Row & { value: string }>('synthetic_integrity_test');
  try {
    await store.run((tx) => tx.repo(spec).insert({ value: 'SYNTHETIC' }));
    const file = join(dir, 'synthetic_integrity_test.json'),
      data = JSON.parse(await readFile(file, 'utf8'));
    data.rows = [];
    await writeFile(file, JSON.stringify(data));
    await assert.rejects(
      () => store.run((tx) => tx.repo(spec).find({})),
      (e) => (e as { code: string }).code === 'ARRIVAL_STORE_UNSAFE',
    );
  } finally {
    await store.close();
    await cleanup(dir);
  }
});

it('injected partial multi-collection persistence leaves quarantine marker and blocks all later reads and reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-s06-a-')),
    clock = new ManualClock('2026-10-17T00:00:00Z'),
    store = FileStore.open(dir, clock, randomIdGen, true),
    a = defineCollection<Row & { value: string }>('synthetic_partial_a'),
    b = defineCollection<Row & { value: string }>('synthetic_partial_b');
  try {
    await store.run(async (tx) => {
      await tx.repo(a).insert({ value: 'SYNTHETIC baseline' });
      await tx.repo(b).insert({ value: 'SYNTHETIC baseline' });
    });
    (store as unknown as { persistCollections: (changed: Map<string, Row[]>) => Promise<void> }).persistCollections = async (changed) => {
      const [name, rows] = [...changed][0]!;
      await writeFile(join(dir, name + '.json'), JSON.stringify({ format: 1, collection: name, rows }));
      throw new Error('TEST partial persist after first collection replacement');
    };
    await assert.rejects(
      () =>
        store.run(async (tx) => {
          const x = (await tx.repo(a).find({}))[0]!,
            y = (await tx.repo(b).find({}))[0]!;
          await tx.repo(a).update(x.id, { value: 'SYNTHETIC changed' }, x.version);
          await tx.repo(b).update(y.id, { value: 'SYNTHETIC changed' }, y.version);
        }),
      /TEST partial persist/,
    );
    assert.match(await readFile(join(dir, '.arrival-persist-incomplete'), 'utf8'), /Incomplete/);
    await assert.rejects(
      () => store.run((tx) => tx.repo(a).find({})),
      (e) => (e as { code: string }).code === 'ARRIVAL_STORE_UNSAFE',
    );
    await store.close();
    assert.throws(
      () => FileStore.open(dir, clock, randomIdGen, true),
      (e) => (e as { code: string }).code === 'ARRIVAL_STORE_UNSAFE',
    );
  } finally {
    await store.close();
    await cleanup(dir);
  }
});

it('default and nonmock/production startup remain closed; old non-test authority override guard is preserved', async () => {
  const app = await buildDemoApp();
  try {
    const r = await app.inject({
      url: '/api/v1/staff/synthetic-arrivals/context',
      headers: bearer(await signIn(app, 'viewer@milagros-admin.test')),
    });
    assert.ok([403, 503].includes(r.statusCode));
  } finally {
    await app.close();
  }
  await assert.rejects(() => buildDemoApp({ SYNTHETIC_ARRIVAL: 'true', AUTH_PROVIDER: 'none' }), /nonproduction mock/);
  await assert.rejects(
    () => buildDemoApp({ SYNTHETIC_ARRIVAL: 'true', NODE_ENV: 'production', AUTH_PROVIDER: 'none' }),
    /nonproduction mock/,
  );
});
