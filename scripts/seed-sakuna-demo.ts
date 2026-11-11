/**
 * Sakuna demo data for QA (BE-02). On demand only: not part of `npm run seed` or the default seed, and never run by tests.
 * Creates a NEW dataset folder below data/ and fills it through the normal API (every rule and audit row applies),
 * so the Sakuna boards have something to show. All records are samples: "Sample ..." titles, the synthetic demo
 * resident and the role-named demo staff, and the real barangay names already in the seed. No real person's data.
 *
 *   npx tsx scripts/seed-sakuna-demo.ts                 → data/sakuna-demo
 *   npx tsx scripts/seed-sakuna-demo.ts data/my-copy    → any NEW folder below data/
 *
 * Then start the server on that dataset: DATA_DIR=data/sakuna-demo/collections UPLOADS_DIR=data/sakuna-demo/uploads npm run dev
 * It refuses an existing folder (no reset, no reseed): delete the folder to start again.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { buildApp } from '../src/app.ts';
import { parseConfig } from '../src/config/env.ts';
import { C } from '../src/data/collections.ts';
import { manilaDate } from '../src/lib/time.ts';
import { emptyContent } from '../src/modules/damage/schemas.ts';
import { canonicalFamily } from '../src/modules/evacuees/identity.ts';
import { storeUpload } from '../src/modules/files/service.ts';
import { alertFixture } from '../test/alert-fixtures.ts';
import { commandFixture } from '../test/command-fixtures.ts';
import { bearer, PERLITA, signIn } from '../test/helpers.ts';

const base = resolve('data'), root = resolve(process.argv[2] ?? 'data/sakuna-demo'), rel = relative(base, root);
assert(rel && !rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel), 'The dataset folder must be below data/');
assert(!existsSync(root), `${root} already exists. Delete it to start again (this script never resets or reseeds).`);
mkdirSync(root, { recursive: true });
const config = parseConfig({ NODE_ENV: 'development', DATA_ADAPTER: 'file', DATA_DIR: join(root, 'collections'), STORAGE: 'local', UPLOADS_DIR: join(root, 'uploads'), AUTH_PROVIDER: 'mock', SEED_DEMO_ON_BOOT: 'true', LOG_LEVEL: 'silent' });
const app = await buildApp({ config, logger: false });
try {
  await app.ready();
  const sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
  const now = () => app.deps.clock.now();
  const call = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT', path: string, payload?: object, headers = sa) => {
    const r = await app.inject({ method, url: '/api/v1' + path, headers, ...(payload ? { payload } : {}) });
    assert.ok(r.statusCode < 300, `${method} ${path} → ${r.statusCode} ${r.body}`);
    return r.json();
  };
  const barangay = async (name: string) => (await app.deps.store.repo(C.barangays).findOne({ name }))!;

  // 1. One disaster event; the damage assessments below belong to it.
  const event = await call('POST', '/staff/damage-events', { client_uuid: randomUUID(), name: 'Sample typhoon week', started_on: manilaDate(new Date(now().getTime() - 3 * 86400000)), source: 'Sample event for QA, not a real typhoon' });

  // 2. Incident reports from the app, each a different type and phase.
  const incidents = [];
  for (const [phase, type, title, urgency] of [
    ['received', 'flood', 'Sample: flooded road near the school', 'high'],
    ['validated', 'landslide', 'Sample: soil slipping above houses', 'high'],
    ['dispatched', 'rescue', 'Sample: family asking to be moved', 'critical'],
    ['closed', 'medical', 'Sample: resident needing first aid', 'moderate'],
  ] as const) {
    const f = await commandFixture(app, sa, phase, { type, title, reported_urgency: urgency, description: 'Sample report for QA; no real emergency or resident data' });
    incidents.push({ id: f.own.id, ref: f.bundle.incident?.ref ?? f.own.ref, phase, type });
  }

  // 3. Three evacuation centres with occupancy: nearly full, about a third, on standby.
  const centres = [];
  for (const [name, brgy, cap, occ, status] of [
    ['Sample Centre: Tawad covered court', 'Tawad', 300, 296, 'Open'],
    ['Sample Centre: Poblacion West gym', 'Poblacion West', 500, 180, 'Open'],
    ['Sample Centre: Bangad chapel hall', 'Bangad', 120, 0, 'Standby'],
  ] as const) {
    const c = await call('POST', '/staff/evacuation-centres', { name, barangay: brgy, total_capacity: cap, current_occupancy: occ, status });
    centres.push({ id: c.id, name, occupancy: `${occ}/${cap}` });
  }

  // 4. Two advisories: one in effect, one ended (withdrawn after its all clear).
  const live = await alertFixture(app, sa, 'Published', true, { title: 'Sample: stay away from the river banks', level: 'warning', body: 'Sample advisory for QA. Water is rising along the river; keep away from the banks until the all clear.' });
  const ended = await alertFixture(app, sa, 'Published', true, { title: 'Sample: strong winds tonight', level: 'info', body: 'Sample advisory for QA. Strong winds are expected tonight; secure loose roofing.' });
  await call('POST', ended.path + '/withdraw', { client_uuid: randomUUID(), expected_version: ended.bundle.advisory.version, reason: 'Sample all clear: the winds have passed' });

  // 5. Damage assessments for three barangays in the event: validated, waiting for review, draft.
  const office = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
  const user = (await app.deps.store.repo(C.users).findOne({ id: (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'sa' }))!.user_id }))!;
  const pdf = await PDFDocument.create(); pdf.addPage([100, 100]);
  const damage = [];
  for (const [brgy, stage, families, total, partial] of [['Tawad', 'validated', 42, 3, 11], ['Bangad', 'submitted', 18, 0, 6], ['Matanglad', 'draft', 7, 0, 2]] as const) {
    const evidence = await storeUpload(app.deps, { user, account: null }, 'damage_evidence', Buffer.from(await pdf.save()), 'sample-blank-page.pdf');
    const b = await barangay(brgy);
    const data = { ...emptyContent(), observed_at: now().toISOString(), source: 'Sample barangay report for QA', method: 'Sample field walk-through', families, houses_total: total, houses_partial: partial, evidence_ids: [evidence.id] };
    let x = await call('POST', '/staff/damage-assessments', { client_uuid: randomUUID(), event_id: event.id, barangay_id: b.id, office_id: office.id, data });
    const path = `/staff/damage-assessments/${x.assessment.id}`;
    if (stage !== 'draft') x = await call('POST', `${path}/submit`, { client_uuid: randomUUID(), expected_version: x.assessment.version, source: 'Sample submission' });
    if (stage === 'validated') x = await call('POST', `${path}/validate`, { client_uuid: randomUUID(), expected_version: x.assessment.version, source: 'Sample municipal review', evidence_attested: true, evidence_digest: x.evidence_digest });
    damage.push({ id: x.assessment.id, barangay: brgy, status: x.assessment.status });
  }

  // 6. Relief: rice above its low-stock line, infant milk below it, and two family requests waiting.
  const citizen = bearer(await signIn(app, PERLITA));
  const family = await canonicalFamily(app.deps.store, (await call('GET', '/citizen/household', undefined, citizen)).family.familyId);
  const provenance = { source: 'Sample stock for QA, not LGU inventory', checked_at: now().toISOString(), expires_at: new Date(now().getTime() + 30 * 86400000).toISOString() };
  const create = (path: string, data: object) => call('POST', path, { client_uuid: randomUUID(), data });
  const warehouse = await create('/staff/relief-warehouses', { office_id: office.id, barangay_id: family.barangay_id, name: 'Sample warehouse', active: true, provenance });
  const cycle = await create('/staff/relief-cycles', { office_id: office.id, code: 'SAMPLE-CYCLE-1', name: 'Sample relief cycle', opens_at: now().toISOString(), closes_at: provenance.expires_at, event_id: null, active: true, provenance });
  const rice = await create('/staff/relief-items', { office_id: office.id, name: 'Sample rice', unit_code: 'sample_kg', precision: 3, low_buffer: '100', active: true, provenance });
  const milk = await create('/staff/relief-items', { office_id: office.id, name: 'Sample infant milk', unit_code: 'sample_can', precision: 0, low_buffer: '20', active: true, provenance });
  const lot = (item: { id: string }, code: string) => create('/staff/relief-lots', { warehouse_id: warehouse.id, item_id: item.id, lot_code: code, expiry_kind: 'not_applicable', expires_on: null });
  const riceLot = await lot(rice, 'SAMPLE-RICE-1'), milkLot = await lot(milk, 'SAMPLE-MILK-1');
  // The opening count is declared by an actual authorized staff member (the demo "viewer"), not the Super Admin.
  await call('PUT', '/staff/users/viewer/grants', { scope: 'lgu', tabs: { sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View', 'Receive stock', 'Declare opening stock'] } } } });
  const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
  const access = await app.deps.store.repo(C.reliefAccess).findOne({ person_id: 'viewer' });
  await call('PUT', '/staff/relief-access/' + profile.id, { expected_version: access?.version ?? 0, office_ids: [office.id], warehouse_ids: [warehouse.id] });
  const staff = bearer(await signIn(app, 'viewer@milagros-admin.test'));
  const opening = (l: { id: string; version: number }, item: { version: number }, quantity: string) =>
    call('POST', `/staff/relief-lots/${l.id}/opening`, { client_uuid: randomUUID(), expected_version: l.version, expected_item_version: item.version, fields: { quantity, source: 'Sample warehouse count', reason: 'Sample opening stock for QA', occurred_at: now().toISOString() } }, staff);
  await opening(riceLot, rice, '500');
  await opening(milkLot, milk, '6');
  const requests = [];
  for (const [item, quantity, need] of [[rice, '25', 'Sample: rice for a family of five'], [milk, '4', 'Sample: infant milk for one baby']] as const) {
    const fields = { warehouse_id: warehouse.id, item_id: item.id, cycle_id: cycle.id, target: { kind: 'family' as const, family_id: family.family_id }, quantity, need, source: 'Sample request for QA', citizen_note: 'Sample note' };
    requests.push((await call('POST', '/staff/relief-requests', { client_uuid: randomUUID(), fields, private_note: '' })).entity_id as string);
  }

  const summary = {
    sample: true, data_dir: config.DATA_DIR, uploads_dir: config.UPLOADS_DIR, created_at: now().toISOString(),
    event: { id: event.id, name: event.name }, incidents, centres,
    advisories: { live: live.bundle.advisory.id, ended: ended.bundle.advisory.id },
    damage, relief: { warehouse: warehouse.id, above_line: `${rice.name} (500, line 100)`, below_line: `${milk.name} (6, line 20)`, requests },
    sign_in: 'sa@milagros-admin.test / demo',
  };
  writeFileSync(join(root, 'sakuna-demo.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await app.close();
}
