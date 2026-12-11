/** NEW private generated review cohort; normal handlers only, no listener or operational authority. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve, relative, isAbsolute, sep, join } from 'node:path';
import { buildApp } from '../src/app.ts';
import { parseConfig } from '../src/config/env.ts';
import { C } from '../src/data/collections.ts';
const checkout = resolve(import.meta.dirname, '..');
assert.equal(resolve('.'), checkout);
const base = join(checkout, 'data'),
  root = resolve(process.argv[2] ?? '');
assert(process.argv[2]);
const rel = relative(base, root);
assert(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
assert(!existsSync(root), 'Never overwrite or reseed');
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
  const sessions: Record<string, string>[] = [];
  const login = async (identifier: string) => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/sign-in',
      payload: { method: 'password', identifier, password: 'demo' },
    });
    assert.equal(r.statusCode, 200);
    const h = { authorization: 'Bearer ' + r.json().token };
    sessions.push(h);
    return { headers: h, user_id: r.json().user.id };
  };
  const admin = await login('sa@milagros-admin.test'),
    citizen = await login('perlita.quiambao@example.com');
  const call = async (method: string, path: string, payload?: object, headers: Record<string, string> = admin.headers) => {
    const r = await app.inject({ method: method as 'POST', url: '/api/v1' + path, headers, ...(payload ? { payload } : {}) });
    assert(r.statusCode < 300, `${path}: ${r.statusCode}`);
    return r.json();
  };
  const household = await call('GET', '/citizen/household', undefined, citizen.headers);
  const familyId = household.family.familyId;
  const account = await app.deps.store.repo(C.residentAccounts).findOne({ user_id: citizen.user_id });
  assert(account);
  const office = (await app.deps.store.repo(C.offices).find({ limit: 1 }))[0]!;
  const now = app.deps.clock.now().toISOString(),
    expires = new Date(Date.parse(now) + 86400000).toISOString(),
    provenance = { source: 'Generated integration reference, not LGU relief policy or eligibility', checked_at: now, expires_at: expires };
  const warehouse = await call('POST', '/staff/relief-warehouses', {
    client_uuid: randomUUID(),
    data: {
      office_id: office.id,
      barangay_id: account.barangay_id,
      name: 'Generated administrative review warehouse',
      active: true,
      provenance,
    },
  });
  const item = await call('POST', '/staff/relief-items', {
    client_uuid: randomUUID(),
    data: {
      office_id: office.id,
      name: 'Generated draft reference item',
      unit_code: 'generated_kg',
      precision: 3,
      low_buffer: '0',
      active: true,
      provenance,
    },
  });
  const cycle = await call('POST', '/staff/relief-cycles', {
    client_uuid: randomUUID(),
    data: {
      office_id: office.id,
      code: randomUUID(),
      name: 'Generated administrative review cycle',
      opens_at: now,
      closes_at: expires,
      event_id: null,
      active: true,
      provenance,
    },
  });
  const lot = await call('POST', '/staff/relief-lots', {
    client_uuid: randomUUID(),
    data: {
      warehouse_id: warehouse.id,
      item_id: item.id,
      lot_code: 'Generated unknown-opening control',
      expiry_kind: 'not_applicable',
      expires_on: null,
    },
  });
  const reader = await call('POST', '/staff/users', {
    name: 'Generated review reader',
    email: 'review.reader@milagros-admin.test',
    scope: [account.barangay],
  });
  const outsider = await call('POST', '/staff/users', {
    name: 'Generated review out-of-scope staff',
    email: 'review.outside@milagros-admin.test',
    scope: [account.barangay],
  });
  const actors = [
    { key: 'reviewer', person_id: 'viewer', identifier: 'viewer@milagros-admin.test', actions: ['View', 'Approve relief'], assigned: true },
    {
      key: 'peer',
      person_id: 'editor1',
      identifier: 'editor1@milagros-admin.test',
      actions: ['View', 'Approve relief', 'Request relief', 'View relief notes'],
      assigned: true,
    },
    { key: 'read_only', person_id: reader.person_id, identifier: 'review.reader@milagros-admin.test', actions: ['View'], assigned: true },
    {
      key: 'out_of_scope',
      person_id: outsider.person_id,
      identifier: 'review.outside@milagros-admin.test',
      actions: ['View', 'Approve relief'],
      assigned: false,
    },
  ];
  const metadata = [];
  const privateCredentials: Record<string, object> = {
    admin: { identifier: 'sa@milagros-admin.test', password: 'demo' },
    citizen: { identifier: 'perlita.quiambao@example.com', password: 'demo' },
  };
  let peerHeaders: Record<string, string> | undefined, reviewerHeaders: Record<string, string> | undefined;
  for (const a of actors) {
    const old = await call('GET', '/staff/users/' + a.person_id);
    await call('PUT', '/staff/users/' + a.person_id + '/grants', {
      scope: [account.barangay],
      expected_version: old.version,
      tabs: { sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': a.actions } } },
    });
    const profile = await app.deps.store.repo(C.staffProfiles).findOne({ person_id: a.person_id });
    assert(profile);
    await call('PUT', '/staff/relief-access/' + profile.id, {
      expected_version: 0,
      office_ids: [office.id],
      warehouse_ids: a.assigned ? [warehouse.id] : [],
    });
    const signed = await login(a.identifier);
    if (a.key === 'peer') peerHeaders = signed.headers;
    if (a.key === 'reviewer') reviewerHeaders = signed.headers;
    metadata.push({ key: a.key, user_id: signed.user_id, person_id: a.person_id, profile_id: profile.id, relief_access_version: 1 });
    privateCredentials[a.key] = { identifier: a.identifier, password: 'demo' };
  }
  assert(peerHeaders && reviewerHeaders);
  const drafts = [];
  for (let n = 1; n <= 3; n++) {
    const fields = {
      warehouse_id: warehouse.id,
      item_id: item.id,
      cycle_id: cycle.id,
      target: { kind: 'family', family_id: familyId },
      quantity: '1.125',
      need: 'Generated administrative review draft ' + n,
      source: 'Generated request source, no entitlement',
      citizen_note: 'Generated citizen-visible note',
    };
    const receipt = await call(
      'POST',
      '/staff/relief-requests',
      { client_uuid: randomUUID(), fields, private_note: 'Generated private staff note ' + n },
      peerHeaders,
    );
    drafts.push({ id: receipt.entity_id, version: receipt.version, review_version: 0 });
    const detail = await call('GET', '/staff/relief-requests/' + receipt.entity_id + '/review', undefined, reviewerHeaders);
    assert.equal(detail.request.private_note, '');
    assert.equal(detail.capabilities.record_review, true);
  }
  assert.equal(await app.deps.store.repo(C.reliefReviews).count(), 0);
  assert.equal(await app.deps.store.repo(C.reliefRequests).count(), 3);
  assert.equal(await app.deps.store.repo(C.reliefStockMovements).count(), 0);
  for (const headers of sessions) {
    await call('POST', '/auth/sign-out', {}, headers);
    const denied = await app.inject({ url: '/api/v1/me', headers });
    assert.equal(denied.statusCode, 401);
  }
  writeFileSync(join(root, 'credentials.private.json'), JSON.stringify(privateCredentials, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  writeFileSync(
    join(root, 'fixture.json'),
    JSON.stringify(
      {
        generated: true,
        contract: 'S07-REVIEW-1',
        actors: metadata,
        admin_user_id: admin.user_id,
        citizen_user_id: citizen.user_id,
        family_id: familyId,
        barangay_id: account.barangay_id,
        office_id: office.id,
        warehouse_id: warehouse.id,
        item_id: item.id,
        cycle_id: cycle.id,
        unknown_control_lot_id: lot.id,
        drafts,
        seeded_requests: 3,
        seeded_reviews: 0,
        seeded_stock_movements: 0,
        preparation_sessions_revoked: sessions.length,
        setup_audit_rows: await app.deps.store.repo(C.auditLog).count(),
        listener_started: false,
        policy: 'Administrative drafts only; control stock opening unknown; no eligibility, reservation, dispatch or provider authority.',
      },
      null,
      2,
    ) + '\n',
    { flag: 'wx' },
  );
} finally {
  await app.close();
}
console.log('Fresh generated administrative review cohort closed; no listener. See local private credentials and safe fixture metadata.');
