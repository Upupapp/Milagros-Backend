import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { buildDemoApp } from '../helpers.ts';
import { ruleFixture } from '../relief-rules-fixtures.ts';
import { RULES, ASSESS, RuleOutcome, MappingOutcome } from '../../src/modules/relief-rules/schemas.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
it('normal HTTP rules/mapping originals and exact raw active draft survive a fresh process with stock conservation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-rules-restart-'));
  let app;
  let passed = false;
  try {
    const data = join(dir, 'collections'),
      uploads = join(dir, 'uploads');
    app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: data, UPLOADS_DIR: uploads });
    const f = await ruleFixture(app),
      origin = await app.listen({ host: '127.0.0.1', port: 0 });
    async function request(method: string, path: string, body?: unknown) {
      const r = await fetch(origin + '/api/v1' + path, {
        method,
        headers: { ...f.reviewer, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(r.status, 200, await r.clone().text());
      return r.json();
    }
    const saved = RuleOutcome.parse(await request('PUT', f.path + '/draft', f.saveBody(await f.context()))),
      published = RuleOutcome.parse(await request('POST', f.path + '/publish', f.publishBody(saved.current))),
      id = await f.intake(),
      mappingBody = f.mapBody(await f.operation(id)),
      mapped = MappingOutcome.parse(await request('POST', '/staff/relief-operations/' + id + '/mapping', mappingBody)),
      raw = { ...f.form, quantity_raw: '  unfinished ñ\n ', citizen_quantities_raw: '1, ' };
    const draft = RuleOutcome.parse(await request('PUT', f.path + '/draft', f.saveBody(await f.context(), raw)));
    assert(draft.current.head && published.current.head);
    assert.deepEqual(draft.current.head.active, published.current.head.active);
    await app.close();
    app = undefined;
    const source = `import assert from 'node:assert/strict';import {buildTestApp} from './test/helpers.ts';import {C} from './src/data/collections.ts';const i=JSON.parse(process.env.RULES_RESTART_INPUT),a=await buildTestApp({DATA_ADAPTER:'file',DATA_DIR:i.data,UPLOADS_DIR:i.uploads});try{const origin=await a.listen({host:'127.0.0.1',port:0});const get=async p=>{const r=await fetch(origin+'/api/v1'+p,{headers:i.reviewer});assert.equal(r.status,200,await r.clone().text());return r.json();};const rules=await get('/staff/relief-rule-commands/'+i.published.original.client_uuid+'?contract=${RULES}');assert.deepEqual(rules.original,i.published.original);assert.deepEqual(rules.current.head.draft.form,i.raw);assert.deepEqual(rules.current.head.active,i.published.current.head.active);const mapping=await get('/staff/relief-mapping-commands/'+i.mapped.original.client_uuid+'?contract=${ASSESS}');assert.deepEqual(mapping.original,i.mapped.original);assert.equal(mapping.current.evaluation.status,'needs_verification');assert.equal(mapping.current.intake.stage,'under_review');assert.equal(await a.deps.store.repo(C.reliefStockMovements).count(),0);assert.equal(await a.deps.store.repo(C.reliefLots).count(),0);assert.equal(await a.deps.store.repo(C.reliefRuleCommands).count(),4);process.stdout.write('RULES_NORMAL_HTTP_FRESH_PROCESS_PASS');}finally{await a.close();}`;
    const result = execFileSync(
      process.execPath,
      ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, '--input-type=module', '-e', source],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          ENV_FILE: '/nonexistent',
          RULES_RESTART_INPUT: JSON.stringify({ data, uploads, reviewer: f.reviewer, published, mapped, raw }),
        },
        encoding: 'utf8',
        windowsHide: true,
        timeout: CHILD_TIMEOUT_MS,
      },
    );
    assert.match(result, /RULES_NORMAL_HTTP_FRESH_PROCESS_PASS/);
    passed = true;
  } finally {
    await app?.close();
    if (passed) {
      const target = resolve(dir);
      assert.equal(dirname(target), resolve(tmpdir()));
      assert(basename(target).startsWith('mil-rules-restart-'));
      await rm(target, { recursive: true, force: true });
    } else process.stderr.write('Failed synthetic rules fixture retained at ' + dir + '\n');
  }
});
