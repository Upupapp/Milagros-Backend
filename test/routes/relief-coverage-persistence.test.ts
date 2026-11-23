import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { buildDemoApp } from '../helpers.ts';
import { ruleFixture, key } from '../relief-rules-fixtures.ts';
import { COVERAGE, DECISION, Context, Detail } from '../../src/modules/relief-coverage/schemas.ts';
import { C } from '../../src/data/collections.ts';
import { verifiedCitizen } from '../request-helpers.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';

it('normal HTTP B1 review/decision and A mapping originals survive a fresh OS process with own parity and no stock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-coverage-restart-'));
  let app;
  let passed = false;
  try {
    const data = join(dir, 'collections'),
      uploads = join(dir, 'uploads');
    app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: data, UPLOADS_DIR: uploads });
    const f = await ruleFixture(app);
    await f.save();
    await f.publish();
    const id = await f.intake(),
      root = '/staff/relief-operations/' + id,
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
    const mapped = await request('POST', root + '/mapping', f.mapBody(await f.operation(id))),
      c = Context.parse(await request('GET', root + '/coverage-context?contract=' + COVERAGE));
    const reviewed = await request('POST', root + '/coverage-reviews', {
      ...key(COVERAGE),
      expected_intake_version: c.intake_version,
      expected_operation_version: c.operation_version,
      scope_id: c.scope.id,
      expected_scope_version: c.scope.version,
      expected_identity_fingerprint: c.scope.target.identity_fingerprint,
      expected_generation: c.generation,
      expected_source_inventory_hash: c.source_inventory_hash,
      reviewed_sources: c.sources.items.map((s: { source_id: string; source_version: number }) => ({
        source_id: s.source_id,
        source_version: s.source_version,
      })),
      result: 'confirmed_no_records',
      reference: 'Generated restart source review',
    });
    const d = Detail.parse(await request('GET', root + '/decision?contract=' + DECISION));
    assert.equal(d.evaluation?.status, 'eligible');
    assert(d.mapping && d.evaluation);
    const decision = await request('POST', root + '/decision', {
      ...key(DECISION),
      expected_intake_version: d.intake.version,
      expected_operation_version: d.operation.version,
      expected_mapping_version: d.mapping.version,
      expected_publication_id: d.mapping.publication.id,
      expected_rule_revision: d.mapping.publication.revision,
      expected_material_hash: d.mapping.publication.material_hash,
      expected_identity_fingerprint: d.identity.fingerprint,
      expected_coverage_generation: d.coverage.generation,
      expected_scope_version: d.coverage.scope.version,
      evaluation_binding: d.evaluation.binding,
      note: null,
      supporting_reference: 'Generated restart decision',
      decision: 'approve',
      lines: [{ item_id: d.mapping.line.item.id, unit: d.mapping.line.item.unit, quantity: d.mapping.line.quantity }],
      citizen_reason: 'Generated safe approval',
    });
    const memberResponse = await f.call('POST', '/citizen/family-members', f.citizen, {
      full_name: 'Generated Restart Alias',
      relationship_to_head: 'Daughter',
    });
    assert.equal(memberResponse.statusCode, 201, memberResponse.body);
    const member = await app.deps.store.repo(C.familyMembers).require(memberResponse.json().individualId),
      child = await verifiedCitizen(app, {
        first: 'GeneratedRestart',
        last: 'Alias',
        mobile: '09999998872',
        barangay: (await app.deps.store.repo(C.households).require(member.household_id)).barangay,
      }),
      memberPath = '/staff/households/' + member.household_id + '/members/' + member.id;
    const linked = await f.call('PATCH', memberPath, f.sa, { linked_account_id: child.accountId, expected_version: member.version });
    assert.equal(linked.statusCode, 200, linked.body);
    const removed = await f.call('DELETE', memberPath + '?expected_version=' + (member.version + 1), f.sa);
    assert.equal(removed.statusCode, 200, removed.body);
    const alias = { member_id: member.id, account_id: child.accountId };
    await app.close();
    app = undefined;
    const source = `import assert from 'node:assert/strict';import {buildTestApp} from './test/helpers.ts';import {C} from './src/data/collections.ts';const i=JSON.parse(process.env.COVERAGE_RESTART_INPUT),a=await buildTestApp({DATA_ADAPTER:'file',DATA_DIR:i.data,UPLOADS_DIR:i.uploads});try{const origin=await a.listen({host:'127.0.0.1',port:0}),get=async(p,h=i.reviewer)=>{const r=await fetch(origin+'/api/v1'+p,{headers:h});assert.equal(r.status,200,await r.clone().text());return r.json();};const decision=await get('/staff/relief-decision-commands/'+i.decision.original.client_uuid+'?contract=S07-RELIEF-DECISION-1');assert.deepEqual(decision.original,i.decision.original);assert.deepEqual(decision.current.manual_decision,i.decision.current.manual_decision);assert.equal(decision.current.intake.stage,'approved');assert.equal(decision.current.evaluation,null);const review=await get('/staff/relief-coverage-commands/'+i.reviewed.original.client_uuid+'?contract=S07-RELIEF-COVERAGE-1');assert.deepEqual(review.original,i.reviewed.original);assert.equal(review.current.intake_stage,'approved');const mapping=await get('/staff/relief-mapping-command-tracking/'+i.mapped.original.client_uuid+'?contract=S07-RELIEF-MAPPING-RECOVERY-3');assert.deepEqual(mapping.original,i.mapped.original);assert.equal(mapping.current.intake.stage,'approved');for(const [path,contract]of[['/citizen/relief-intakes/','S07-OWN-RELIEF-1'],['/citizen/relief-tracking/','S07-OWN-RELIEF-2']]){const own=await get(path+i.id+'?contract='+contract,i.citizen);assert.equal(own.stage,'approved');assert.equal(own.program,null);assert.equal(own.approved_quantity,'1.250');assert.equal(own.received_quantity,null);assert(!JSON.stringify(own).includes('supporting_reference'));}assert.equal(await a.deps.store.repo(C.reliefCoverageClaims).count(),1);assert.equal(await a.deps.store.repo(C.reliefStockMovements).count(),0);assert.equal(await a.deps.store.repo(C.reliefLots).count(),0);assert(await a.deps.store.repo(C.canonicalMemberAliases).findOne(i.alias));assert.equal(await a.deps.store.repo(C.familyMembers).get(i.alias.member_id),null);process.stdout.write('COVERAGE_NORMAL_HTTP_FRESH_PROCESS_PASS');}finally{await a.close();}`;
    const output = execFileSync(
      process.execPath,
      ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, '--input-type=module', '-e', source],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          ENV_FILE: '/nonexistent',
          COVERAGE_RESTART_INPUT: JSON.stringify({
            data,
            uploads,
            id,
            alias,
            reviewer: f.reviewer,
            citizen: f.citizen,
            mapped,
            reviewed,
            decision,
          }),
        },
        encoding: 'utf8',
        windowsHide: true,
        timeout: CHILD_TIMEOUT_MS,
      },
    );
    assert.match(output, /COVERAGE_NORMAL_HTTP_FRESH_PROCESS_PASS/);
    passed = true;
  } finally {
    await app?.close();
    if (passed) {
      const target = resolve(dir);
      assert.equal(dirname(target), resolve(tmpdir()));
      assert(basename(target).startsWith('mil-coverage-restart-'));
      await rm(target, { recursive: true, force: true });
    } else process.stderr.write('Failed synthetic B1 restart fixture retained at ' + dir + '\n');
  }
});
