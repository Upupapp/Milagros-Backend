import assert from 'node:assert/strict';
import { it } from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { buildDemoApp } from '../helpers.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { CONTRACT } from '../../src/modules/relief-qr/schemas.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';

it('protected reference and generation original survive a fresh process without setup replay or raw-code evidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-qr-restart-'));
  let app,
    passed = false;
  try {
    const data = join(dir, 'collections'),
      uploads = join(dir, 'uploads');
    app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: data, UPLOADS_DIR: uploads });
    const f = await physicalFixture(app),
      { id } = await f.approved(),
      path = '/citizen/own-relief-intakes/' + id + '/distribution-reference';
    const current = await f.okay('GET', path + '?contract=' + CONTRACT, f.citizen),
      body = { contract: CONTRACT, client_uuid: randomUUID(), expected_intake_version: current.intake.version, replace_reference: null };
    const issued = await f.okay('POST', path, f.citizen, body),
      digest = createHash('sha256').update(issued.current.reference.code).digest('hex');
    await app.close();
    app = undefined;
    // Child receives only existing test-auth headers, safe metadata and code digest.
    // It retrieves/resolves the raw code in memory and never prints it or an own body.
    const source = `import assert from 'node:assert/strict';import {createHash} from 'node:crypto';import {buildTestApp} from './test/helpers.ts';const i=JSON.parse(process.env.QR_RESTART_INPUT),a=await buildTestApp({DATA_ADAPTER:'file',DATA_DIR:i.data,UPLOADS_DIR:i.uploads});try{const g=await a.inject({method:'GET',url:'/api/v1/citizen/relief-distribution-reference-commands/'+i.uuid+'?contract=S07-RELIEF-QR-1',headers:i.citizen});assert.equal(g.statusCode,200);const x=g.json();assert.deepEqual(x.original,i.original);assert.equal(createHash('sha256').update(x.current.reference.code).digest('hex'),i.digest);const r=await a.inject({method:'POST',url:'/api/v1/staff/relief-distribution-references/resolve',headers:i.reviewer,payload:{contract:'S07-RELIEF-QR-1',reference:x.current.reference.code,expected_program_key:i.program,expected_cycle_id:i.cycle}});assert.equal(r.statusCode,200);assert.equal(r.json().result,'matched');process.stdout.write('QR_FRESH_PROCESS_PASS');}finally{await a.close();}`;
    const output = execFileSync(
      process.execPath,
      ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, '--input-type=module', '-e', source],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          ENV_FILE: '/nonexistent',
          QR_RESTART_INPUT: JSON.stringify({
            data,
            uploads,
            uuid: body.client_uuid,
            original: issued.original,
            digest,
            citizen: f.citizen,
            reviewer: f.reviewer,
            program: f.svc.key,
            cycle: f.cycle.id,
          }),
        },
        encoding: 'utf8',
        windowsHide: true,
        timeout: CHILD_TIMEOUT_MS,
      },
    );
    assert.match(output, /QR_FRESH_PROCESS_PASS/);
    passed = true;
  } finally {
    await app?.close();
    if (passed) {
      const target = resolve(dir);
      assert.equal(dirname(target), resolve(tmpdir()));
      assert(basename(target).startsWith('mil-qr-restart-'));
      await rm(target, { recursive: true, force: true });
    } else process.stderr.write('Failed protected synthetic QR restart fixture retained at ' + dir + '\n');
  }
});
