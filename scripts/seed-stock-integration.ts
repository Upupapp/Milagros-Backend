/** Creates NEW generated data through normal APIs and closes. Never starts a listener or overwrites a fixture. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, relative, isAbsolute, join, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.ts';
import { parseConfig } from '../src/config/env.ts';
import { C } from '../src/data/collections.ts';
const base = resolve('data'),
  root = resolve(process.argv[2] ?? '');
assert(process.argv[2], 'Provide a NEW fixture root below this checkout/data');
const rel = relative(base, root);
assert(rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel), 'Fixture must stay below checkout/data');
assert(!existsSync(root), 'New fixture root required; no reset/reseed');
mkdirSync(root, { recursive: true });
const config = parseConfig({
  NODE_ENV: 'development',
  DATA_ADAPTER: 'file',
  DATA_DIR: join(root, 'collections'),
  STORAGE: 'local',
  UPLOADS_DIR: join(root, 'uploads'),
  AUTH_PROVIDER: 'mock',
  SEED_DEMO_ON_BOOT: 'true',
  SEED_DEMO_REQUESTS: 'false',
  LOG_LEVEL: 'silent',
});
const app = await buildApp({ config, logger: false });
try {
  await app.ready();
  assert(!app.server.listening);
  assert(!app.deps.background.running);
  const signin = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/sign-in',
    payload: { method: 'password', identifier: 'sa@milagros-admin.test', password: 'demo' },
  });
  assert.equal(signin.statusCode, 200);
  const admin = { authorization: 'Bearer ' + signin.json().token };
  const call = async (method: string, path: string, payload: object, headers = admin) => {
    const r = await app.inject({ method: method as 'POST', url: '/api/v1' + path, headers, payload });
    assert.equal(r.statusCode, 200, `${path} returned ${r.statusCode}`);
    return r.json();
  };
  const office = (await app.deps.store.repo(C.offices).find({ limit: 1 }))[0]!,
    barangay = (await app.deps.store.repo(C.barangays).find({ limit: 1 }))[0]!,
    occurred_at = app.deps.clock.now().toISOString(),
    provenance = {
      source: 'GENERATED integration reference, not LGU stock or unit policy',
      checked_at: occurred_at,
      expires_at: new Date(Date.parse(occurred_at) + 86400000).toISOString(),
    };
  const warehouse = await call('POST', '/staff/relief-warehouses', {
    client_uuid: randomUUID(),
    data: { office_id: office.id, barangay_id: barangay.id, name: 'Generated stock receiving warehouse', active: true, provenance },
  });
  const item = await call('POST', '/staff/relief-items', {
    client_uuid: randomUUID(),
    data: {
      office_id: office.id,
      name: 'Generated measured stock item',
      unit_code: 'generated_kg',
      precision: 3,
      low_buffer: '0.125',
      active: true,
      provenance,
    },
  });
  const lot = async (label: string) =>
    call('POST', '/staff/relief-lots', {
      client_uuid: randomUUID(),
      data: { warehouse_id: warehouse.id, item_id: item.id, lot_code: label, expiry_kind: 'not_applicable', expires_on: null },
    });
  const unknown = await lot('Generated unknown opening'),
    known = await lot('Generated explicitly declared zero');
  await call('PUT', '/staff/users/viewer/grants', {
    scope: 'lgu',
    tabs: {
      sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View', 'Receive stock', 'Declare opening stock'] } },
    },
  });
  const profile = await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' });
  assert(profile);
  await call('PUT', '/staff/relief-access/' + profile.id, { expected_version: 0, office_ids: [office.id], warehouse_ids: [warehouse.id] });
  const session = await call('POST', '/auth/sign-in', { method: 'password', identifier: 'viewer@milagros-admin.test', password: 'demo' }),
    staff = { authorization: 'Bearer ' + session.token };
  const opening = await call(
    'POST',
    '/staff/relief-lots/' + known.id + '/opening',
    {
      client_uuid: randomUUID(),
      expected_version: 1,
      expected_item_version: item.version,
      fields: {
        quantity: '0',
        source: 'Generated empty-warehouse count',
        reason: 'Explicit synthetic zero declaration for integration',
        occurred_at,
      },
    },
    staff,
  );
  const context = await app.inject({ url: '/api/v1/staff/relief-context', headers: staff });
  assert.equal(context.statusCode, 200);
  assert.equal(context.json().inventory.capabilities.declare_opening, true);
  assert.equal(context.json().inventory.capabilities.receive_stock, true);
  writeFileSync(
    join(root, 'fixture.json'),
    JSON.stringify(
      {
        generated: true,
        contract: 'S07-STOCK-1',
        warehouse_id: warehouse.id,
        item_id: item.id,
        unit_code: item.unit_code,
        precision: item.precision,
        item_version: item.version,
        unknown_lot_id: unknown.id,
        declared_zero_lot_id: known.id,
        declared_zero_original: opening.original,
        staff_person_id: 'viewer',
        staff_user_id: session.user.id,
        staff_identifier: 'viewer@milagros-admin.test',
        data_dir: config.DATA_DIR,
        uploads_dir: config.UPLOADS_DIR,
        listener_started: false,
      },
      null,
      2,
    ) + '\n',
    { flag: 'wx' },
  );
  console.log('Generated normal-API fixture prepared; see ' + join(root, 'fixture.json') + '. No listener started.');
} finally {
  await app.close();
}
