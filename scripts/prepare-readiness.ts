/** Fresh local disposable fixture via normal handlers. No declarations/counters/placements are seeded. */
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync, readdirSync, readFileSync, copyFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, relative, isAbsolute, sep, join } from 'node:path';
import { buildApp } from '../src/app.ts';
import { parseConfig } from '../src/config/env.ts';
import { C } from '../src/data/collections.ts';
import { actions } from '../src/modules/centre-readiness/basis.ts';
const checkout = resolve(import.meta.dirname, '..');
assert.equal(resolve('.'), checkout);
const base = join(checkout, 'data'),
  root = resolve(process.argv[2] ?? ''),
  rel = relative(base, root);
assert(process.argv[2]);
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
const data = join(root, 'collections'),
  uploads = join(root, 'uploads'),
  app = await buildApp({
    config: parseConfig({
      NODE_ENV: 'development',
      AUTH_PROVIDER: 'mock',
      DATA_ADAPTER: 'file',
      DATA_DIR: data,
      STORAGE: 'local',
      UPLOADS_DIR: uploads,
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
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as { token: string };
  };
  const sessions: Awaited<ReturnType<typeof login>>[] = [],
    sa = await login('sa@milagros-admin.test');
  sessions.push(sa);
  const admin = { authorization: 'Bearer ' + sa.token };
  const call = async (method: 'GET' | 'POST' | 'PUT', path: string, body?: object, headers = admin) => {
    const r = await app.inject({ method, url: '/api/v1' + path, headers, ...(body ? { payload: body } : {}) });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const bars = await app.deps.store.repo(C.barangays).find({ limit: 2 }),
    bar = bars[0]!;
  const profile = {
    name: 'SYNTHETIC S05 normal readiness ' + randomUUID(),
    barangay_id: bar.id,
    address: 'SYNTHETIC disposable facility address',
    manager: 'SYNTHETIC descriptive text is not an assignment',
    contact: 'SYNTHETIC private contact',
    reported_capacity: null,
    reported_status: 'Standby',
    latitude: null,
    longitude: null,
    location_source: '',
    source_evidence: 'SYNTHETIC reported profile; no operational authority',
  };
  const centre = await call('POST', '/staff/centre-profiles', { client_uuid: randomUUID(), profile }),
    centre_id = centre.entity_id as string,
    config = await call('POST', '/staff/centre-configurations', { client_uuid: randomUUID(), centre_id, profile_revision: 1 }),
    config_id = config.configuration_id as string;
  const zone = randomUUID(),
    rooms = [randomUUID(), randomUUID()],
    inventory = {
      zones: [{ id: zone, name: 'SYNTHETIC zone', archived: false }],
      rooms: rooms.map((id, i) => ({
        id,
        zone_id: zone,
        name: 'SYNTHETIC room ' + (i + 1),
        people: null,
        accessible: 'Unknown',
        restrictions: '',
        archived: false,
      })),
    };
  await call('POST', '/staff/centre-configurations/' + config_id + '/inventory', {
    client_uuid: randomUUID(),
    expected_version: 1,
    profile_revision: 1,
    inventory,
  });
  const fields = {
    kind: 'capacity',
    subject: 'SYNTHETIC sourced readiness review evidence',
    claimed_assessor: 'SYNTHETIC claim; not a professional credential',
    qualification_source: '',
    status: 'Not assessed',
    room_id: null,
    limit: null,
    unit: 'people',
    source: 'SYNTHETIC disposable evidence source',
    source_revision: 'SYNTHETIC-1',
    effective: null,
    expires: null,
    finding: 'Unknown pending explicit assigned review',
    action: 'Sourced declaration must be prepared/submitted/approved through normal UI',
  };
  const evidence = await call('POST', '/staff/centre-configurations/' + config_id + '/evidence', {
    client_uuid: randomUUID(),
    expected_version: 2,
    profile_revision: 1,
    fields,
  });
  const office = await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' });
  assert.ok(office);
  const roles = [
    { person: 'viewer', role: 'manager', manager: true, mdrrmo: false, actions: actions.filter((a) => a !== 'Approve centre readiness') },
    { person: 'mswdo2', role: 'mdrrmo', manager: false, mdrrmo: true, actions },
    { person: 'editor1', role: 'both', manager: true, mdrrmo: true, actions },
    { person: 'tawad1', role: 'reader', manager: false, mdrrmo: false, actions: ['View', 'View readiness history'] },
  ];
  for (const role of roles) {
    const actor = await call('GET', '/staff/users/' + role.person);
    await call('PUT', '/staff/users/' + role.person + '/grants', {
      expected_version: actor.version,
      scope: 'lgu',
      tabs: {
        sakuna: {
          subs: ['centre-readiness', 'evacuee-monitoring'],
          items: { 'Centre readiness': role.actions, 'Evacuee monitoring': ['View', 'View evacuee needs'] },
        },
      },
    });
    if (role.manager || role.mdrrmo)
      await call('POST', '/staff/centre-readiness/' + centre_id + '/assignments/' + role.person, {
        client_uuid: randomUUID(),
        expected_version: 0,
        manager: role.manager,
        mdrrmo: role.mdrrmo,
        mdrrmo_office_id: role.mdrrmo ? office.id : null,
      });
    const session = await login(role.person + '@milagros-admin.test');
    sessions.push(session);
    const context = await call('GET', '/staff/centre-readiness/' + centre_id, undefined, { authorization: 'Bearer ' + session.token });
    assert.equal(context.declaration, null);
    assert.equal(context.counter, null);
    assert.equal(context.applicability.available, false);
    assert.equal(context.applicability.physical_execution, 'unavailable');
  }
  assert.equal(await app.deps.store.repo(C.evacuationFamilies).count(), 0);
  assert.equal(await app.deps.store.repo(C.evacuationMembers).count(), 0);
  assert.equal(await app.deps.store.repo(C.readinessDeclarations).count(), 0);
  assert.equal(await app.deps.store.repo(C.readinessCounters).count(), 0);
  assert.equal(await app.deps.store.repo(C.readinessHistory).count(), 0);
  assert.equal(await app.deps.store.repo(C.readinessCommands).count(), 3);
  for (const session of sessions) {
    const headers = { authorization: 'Bearer ' + session.token };
    await call('POST', '/auth/sign-out', {}, headers);
    assert.equal((await app.inject({ url: '/api/v1/me', headers })).statusCode, 401);
  }
  assert.equal((await app.deps.store.repo(C.mockRefreshTokens).find({ where: { revoked_at: null } })).length, 0);
  writeFileSync(
    join(root, 'fixture.json'),
    JSON.stringify(
      {
        generated: true,
        contract: 'BE-S05-READINESS-OPENING-01',
        centre_id,
        configuration_id: config_id,
        profile_revision: 1,
        configuration_version: 3,
        evidence_id: evidence.resource_id,
        evidence_version: 1,
        rooms,
        mdrrmo_office_id: office.id,
        roles: roles.map(({ person, role }) => ({ person, role })),
        preparation_sessions_revoked: sessions.length,
        declarations: 0,
        counters: 0,
        placements: 0,
        canonical_families: 0,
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
        staff: [
          ...roles.map((r) => ({ role: r.role, identifier: r.person + '@milagros-admin.test', password: 'demo' })),
          { role: 'recovery_admin', identifier: 'sa@milagros-admin.test', password: 'demo' },
        ],
        citizen: { identifier: 'perlita.quiambao@example.com', password: 'demo' },
      },
      null,
      2,
    ) + '\n',
    { flag: 'wx', mode: 0o600 },
  );
} finally {
  await app.close();
}
assert(!existsSync(join(data, '.lock')));
assert(!existsSync(join(data, '.transaction.pending')));
const baseline = join(root, 'baseline.private');
mkdirSync(baseline, { mode: 0o700 });
const keyNames = new Set(['.auth-secret', '.files-secret', '.payments-secret', '.wallet-key', '.id-signing-key.pem']);
const files = [];
for (const name of readdirSync(data)) {
  const bytes = readFileSync(join(data, name));
  copyFileSync(join(data, name), join(baseline, name));
  if (!keyNames.has(name) && name.endsWith('.json'))
    files.push({ name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
}
writeFileSync(
  join(root, 'baseline-index.json'),
  JSON.stringify({ before_listener_and_stage_auth: true, keys_copied_privately_no_key_digests: true, collections: files }, null, 2) + '\n',
  { flag: 'wx' },
);
console.log(
  'Fresh S05 fixture prepared and closed. No declaration, opening counter, placement or listener created; private baseline retained.',
);
