import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { buildDemoApp } from '../helpers.ts';
import { IntakeOutcome } from '../../src/modules/relief-intake/schemas.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';

it('normal HTTP intake and explicit assignment survive fresh process recovery without duplicate history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mil-intake-restart-'));
  let app;
  let passed = false;
  try {
    const data = join(dir, 'collections'),
      uploads = join(dir, 'uploads');
    app = await buildDemoApp({
      DATA_ADAPTER: 'file',
      DATA_DIR: data,
      UPLOADS_DIR: uploads,
      CORS_ORIGINS: 'http://127.0.0.1:4497,http://127.0.0.1:4498',
    });
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const sign = async (identifier: string) => {
      const r = await fetch(origin + '/api/v1/auth/sign-in', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'password', identifier, password: 'demo' }),
      });
      assert.equal(r.status, 200);
      return { authorization: 'Bearer ' + ((await r.json()) as { token: string }).token, 'content-type': 'application/json' };
    };
    const sa = await sign('sa@milagros-admin.test'),
      citizen = await sign('perlita.quiambao@example.com');
    async function request(path: string, headers: Record<string, string>, body?: unknown, method = body ? 'POST' : 'GET') {
      const r = await fetch(origin + '/api/v1' + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
      assert.equal(r.status, 200, await r.clone().text());
      return await r.json();
    }
    const cors = await fetch(origin + '/api/v1/citizen/relief-intakes', {
      method: 'OPTIONS',
      headers: {
        origin: 'http://127.0.0.1:4498',
        'access-control-request-method': 'PATCH',
        'access-control-request-headers': 'authorization,content-type',
      },
    });
    assert.equal(cors.status, 204);
    assert.equal(cors.headers.get('access-control-allow-origin'), 'http://127.0.0.1:4498');
    assert.match(cors.headers.get('access-control-allow-methods') ?? '', /PATCH/);
    await request('/citizen/household', citizen);
    await request(
      '/staff/users/viewer/grants',
      sa,
      { scope: 'lgu', tabs: { sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View', 'Approve relief'] } } } },
      'PUT',
    );
    const key = (contract: string) => ({ contract, client_uuid: randomUUID(), attempt_id: randomUUID() });
    const bindingBody = { ...key('S07-INTAKE-ASSIGNMENTS-1'), expected_version: 0, scope: { kind: 'tulong_overall' }, active: true };
    const binding = await request('/staff/relief-intake-assignments/viewer', sa, bindingBody, 'PUT');
    const reviewer = await sign('viewer@milagros-admin.test');
    const body = { ...key('S07-INTAKE-1'), need: 'Generated durable need', program_key: null, catalogue_choice: null };
    const intake = IntakeOutcome.parse(await request('/citizen/relief-intakes', citizen, body));
    const path = '/staff/relief-intakes/' + intake.current.id + '/start-assessment';
    await request('/citizen/relief-intakes/' + intake.current.id + '/submit', citizen, { ...key('S07-INTAKE-1'), expected_version: 1 });
    const startBody = { ...key('S07-ASSESSMENT-1'), expected_version: 2 },
      assessment = await request(path, reviewer, startBody);
    await app.close();
    app = undefined;
    const source = `import assert from 'node:assert/strict';import {buildTestApp} from './test/helpers.ts';const i=JSON.parse(process.env.INTAKE_RESTART_INPUT);const app=await buildTestApp({DATA_ADAPTER:'file',DATA_DIR:i.data,UPLOADS_DIR:i.uploads});try{const get=async(url,headers)=>{const r=await app.inject({url:'/api/v1'+url,headers});assert.equal(r.statusCode,200,r.body);return r.json();};const own=await get('/citizen/relief-intake-commands/'+i.body.client_uuid+'?contract=S07-INTAKE-1',i.citizen);assert.deepEqual(own.original,i.intake.original);assert.equal(own.current.stage,'under_review');assert.equal(own.current.history.length,3);const review=await get('/staff/relief-assessment-commands/'+i.startBody.client_uuid+'?contract=S07-ASSESSMENT-1',i.reviewer);assert.deepEqual(review.original,i.assessment.original);const assignment=await get('/staff/relief-intake-assignment-commands/'+i.bindingBody.client_uuid+'?contract=S07-INTAKE-ASSIGNMENTS-1',i.sa);assert.deepEqual(assignment.original,i.binding.original);const repeat=await app.inject({method:'POST',url:'/api/v1'+i.path,headers:i.reviewer,payload:i.startBody});assert.equal(repeat.statusCode,200,repeat.body);assert.deepEqual(repeat.json().original,i.assessment.original);assert.equal(repeat.json().current.intake.history.length,3);process.stdout.write('INTAKE_NORMAL_HTTP_RESTART_PASS');}finally{await app.close();}`;
    const result = execFileSync(
      process.execPath,
      ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, '--input-type=module', '-e', source],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          ENV_FILE: '/nonexistent',
          INTAKE_RESTART_INPUT: JSON.stringify({
            data,
            uploads,
            citizen,
            reviewer,
            sa,
            body,
            intake,
            path,
            startBody,
            assessment,
            bindingBody,
            binding,
          }),
        },
        encoding: 'utf8',
        windowsHide: true,
        timeout: CHILD_TIMEOUT_MS,
      },
    );
    assert.match(result, /INTAKE_NORMAL_HTTP_RESTART_PASS/);
    passed = true;
  } finally {
    await app?.close();
    if (passed) {
      const target = resolve(dir);
      assert.equal(dirname(target), resolve(tmpdir()));
      assert(basename(target).startsWith('mil-intake-restart-'));
      await rm(target, { recursive: true, force: true });
    } else process.stderr.write('Failed synthetic intake fixture retained at ' + dir + '\n');
  }
});
