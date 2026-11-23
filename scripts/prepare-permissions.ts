/** New generated integration root only; normal APIs, no listener, no stock commands. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, relative, isAbsolute, sep, join } from 'node:path';
import { buildApp } from '../src/app.ts';
import { parseConfig } from '../src/config/env.ts';
const checkout = resolve(import.meta.dirname, '..');
assert.equal(resolve('.'), checkout);
const base = join(checkout, 'data'),
  root = resolve(process.argv[2] ?? '');
assert(process.argv[2]);
const rel = relative(base, root);
assert(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
assert(!existsSync(root), 'Refusing existing root');
mkdirSync(root, { recursive: true, mode: 0o700 });
if (process.platform === 'win32') {
  const sid = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],
    { encoding: 'utf8', windowsHide: true },
  ).trim();
  assert(/^S-1-\d+(?:-\d+)+$/.test(sid));
  execFileSync('icacls.exe', [root, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], {
    stdio: 'pipe',
    windowsHide: true,
  });
}
const app = await buildApp({
  config: parseConfig({
    NODE_ENV: 'development',
    AUTH_PROVIDER: 'mock',
    DATA_ADAPTER: 'file',
    DATA_DIR: join(root, 'collections'),
    STORAGE: 'local',
    UPLOADS_DIR: join(root, 'uploads'),
    SEED_DEMO_ON_BOOT: 'true',
    SEED_DEMO_REQUESTS: 'false',
    SEED_DEMO_CENTRES: 'false',
    LOG_LEVEL: 'silent',
  }),
  logger: false,
});
try {
  await app.ready();
  assert(!app.server.listening);
  assert(!app.deps.background.running);
  const login = async (identifier: string) => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/sign-in',
      payload: { method: 'password', identifier, password: 'demo' },
    });
    assert.equal(r.statusCode, 200);
    return r.json();
  };
  const sa = await login('sa@milagros-admin.test'),
    h = { authorization: 'Bearer ' + sa.token };
  const get = async (id: string) => {
    const r = await app.inject({ url: '/api/v1/staff/users/' + id, headers: h });
    assert.equal(r.statusCode, 200);
    return r.json();
  };
  const actor = await get('editor1');
  let target = await get('viewer');
  const put = await app.inject({
    method: 'PUT',
    url: '/api/v1/staff/users/editor1/grants',
    headers: h,
    payload: {
      scope: 'lgu',
      expected_version: actor.version,
      tabs: {
        access: { subs: ['admin-users', 'permissions'], items: { 'Admin users': ['View'], Permissions: ['View', 'Grant', 'Revoke'] } },
      },
    },
  });
  assert.equal(put.statusCode, 200, put.body);
  const baseline = await app.inject({
    method: 'PUT',
    url: '/api/v1/staff/users/viewer/grants',
    headers: h,
    payload: {
      scope: 'lgu',
      expected_version: target.version,
      tabs: { sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View'] } } },
    },
  });
  assert.equal(baseline.statusCode, 200);
  target = baseline.json();
  const ordinary = await login('editor1@milagros-admin.test');
  const catalog = await app.inject({ url: '/api/v1/staff/access/catalog', headers: { authorization: 'Bearer ' + ordinary.token } });
  assert.equal(catalog.statusCode, 200);
  assert.deepEqual(catalog.json().capabilities, { grant: true, revoke: true });
  for (const session of [sa, ordinary]) {
    const headers = { authorization: 'Bearer ' + session.token };
    const out = await app.inject({ method: 'POST', url: '/api/v1/auth/sign-out', headers, payload: {} });
    assert.equal(out.statusCode, 200);
    assert.equal((await app.inject({ url: '/api/v1/me', headers })).statusCode, 401);
  }
  writeFileSync(
    join(root, 'fixture.json'),
    JSON.stringify(
      {
        generated: true,
        contract: 'BE-S10-PERMISSIONS-01',
        actor_user_id: actor.id,
        actor_person_id: actor.person_id,
        target_user_id: target.id,
        target_person_id: target.person_id,
        target_profile_version: target.version,
        preparation_sessions_revoked: 2,
        listener_started: false,
      },
      null,
      2,
    ) + '\n',
    { flag: 'wx' },
  );
  writeFileSync(
    join(root, 'credentials.private.json'),
    JSON.stringify(
      {
        synthetic: true,
        actor: { identifier: 'editor1@milagros-admin.test', password: 'demo' },
        target: { identifier: 'viewer@milagros-admin.test', password: 'demo' },
        recovery_admin: { identifier: 'sa@milagros-admin.test', password: 'demo' },
      },
      null,
      2,
    ) + '\n',
    { flag: 'wx', mode: 0o600 },
  );
} finally {
  await app.close();
}
console.log('Fresh permissions fixture prepared and closed; no listener started.');
