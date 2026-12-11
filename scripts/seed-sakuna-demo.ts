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
import { CONTRACT as ARRIVAL_CONTRACT } from '../src/modules/normal-arrival/schemas.ts';
import { alertFixture } from '../test/alert-fixtures.ts';
import { commandFixture } from '../test/command-fixtures.ts';
import { bearer, PERLITA, signIn } from '../test/helpers.ts';

const base = resolve('data'),
  root = resolve(process.argv[2] ?? 'data/sakuna-demo'),
  rel = relative(base, root);
assert(rel && !rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel), 'The dataset folder must be below data/');
assert(!existsSync(root), `${root} already exists. Delete it to start again (this script never resets or reseeds).`);
mkdirSync(root, { recursive: true });
const config = parseConfig({
  NODE_ENV: 'development',
  DATA_ADAPTER: 'file',
  DATA_DIR: join(root, 'collections'),
  STORAGE: 'local',
  UPLOADS_DIR: join(root, 'uploads'),
  AUTH_PROVIDER: 'mock',
  SEED_DEMO_ON_BOOT: 'true',
  LOG_LEVEL: 'silent',
});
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
  const event = await call('POST', '/staff/damage-events', {
    client_uuid: randomUUID(),
    name: 'Sample typhoon week',
    started_on: manilaDate(new Date(now().getTime() - 3 * 86400000)),
    source: 'Sample event for QA, not a real typhoon',
  });

  // 2. Incident reports from the app, each a different type and phase.
  const incidents = [];
  for (const [phase, type, title, urgency] of [
    ['received', 'flood', 'Sample: flooded road near the school', 'high'],
    ['validated', 'landslide', 'Sample: soil slipping above houses', 'high'],
    ['dispatched', 'rescue', 'Sample: family asking to be moved', 'critical'],
    ['closed', 'medical', 'Sample: resident needing first aid', 'moderate'],
  ] as const) {
    const f = await commandFixture(app, sa, phase, {
      type,
      title,
      reported_urgency: urgency,
      description: 'Sample report for QA; no real emergency or resident data',
    });
    incidents.push({ id: f.own.id, ref: f.bundle.incident?.ref ?? f.own.ref, phase, type });
  }

  // 3. Two advisories: one in effect, one ended (withdrawn after its all clear).
  const live = await alertFixture(app, sa, 'Published', true, {
    title: 'Sample: stay away from the river banks',
    level: 'warning',
    body: 'Sample advisory for QA. Water is rising along the river; keep away from the banks until the all clear.',
  });
  const ended = await alertFixture(app, sa, 'Published', true, {
    title: 'Sample: strong winds tonight',
    level: 'info',
    body: 'Sample advisory for QA. Strong winds are expected tonight; secure loose roofing.',
  });
  await call('POST', ended.path + '/withdraw', {
    client_uuid: randomUUID(),
    expected_version: ended.bundle.advisory.version,
    reason: 'Sample all clear: the winds have passed',
  });

  // 4. Damage assessments for three barangays in the event: validated, waiting for review, draft.
  const office = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
  const user = (await app.deps.store
    .repo(C.users)
    .findOne({ id: (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'sa' }))!.user_id }))!;
  const pdf = await PDFDocument.create();
  pdf.addPage([100, 100]);
  const damage = [];
  for (const [brgy, stage, families, total, partial] of [
    ['Tawad', 'validated', 42, 3, 11],
    ['Bangad', 'submitted', 18, 0, 6],
    ['Matanglad', 'draft', 7, 0, 2],
  ] as const) {
    const evidence = await storeUpload(
      app.deps,
      { user, account: null },
      'damage_evidence',
      Buffer.from(await pdf.save()),
      'sample-blank-page.pdf',
    );
    const b = await barangay(brgy);
    const data = {
      ...emptyContent(),
      observed_at: now().toISOString(),
      source: 'Sample barangay report for QA',
      method: 'Sample field walk-through',
      families,
      houses_total: total,
      houses_partial: partial,
      evidence_ids: [evidence.id],
    };
    let x = await call('POST', '/staff/damage-assessments', {
      client_uuid: randomUUID(),
      event_id: event.id,
      barangay_id: b.id,
      office_id: office.id,
      data,
    });
    const path = `/staff/damage-assessments/${x.assessment.id}`;
    if (stage !== 'draft')
      x = await call('POST', `${path}/submit`, {
        client_uuid: randomUUID(),
        expected_version: x.assessment.version,
        source: 'Sample submission',
      });
    if (stage === 'validated')
      x = await call('POST', `${path}/validate`, {
        client_uuid: randomUUID(),
        expected_version: x.assessment.version,
        source: 'Sample municipal review',
        evidence_attested: true,
        evidence_digest: x.evidence_digest,
      });
    damage.push({ id: x.assessment.id, barangay: brgy, status: x.assessment.status });
  }

  // 5. Relief: rice above its low-stock line, infant milk below it, and two family requests waiting.
  const citizen = bearer(await signIn(app, PERLITA));
  const family = await canonicalFamily(app.deps.store, (await call('GET', '/citizen/household', undefined, citizen)).family.familyId);
  const provenance = {
    source: 'Sample stock for QA, not LGU inventory',
    checked_at: now().toISOString(),
    expires_at: new Date(now().getTime() + 30 * 86400000).toISOString(),
  };
  const create = (path: string, data: object) => call('POST', path, { client_uuid: randomUUID(), data });
  const warehouse = await create('/staff/relief-warehouses', {
    office_id: office.id,
    barangay_id: family.barangay_id,
    name: 'Sample warehouse',
    active: true,
    provenance,
  });
  const cycle = await create('/staff/relief-cycles', {
    office_id: office.id,
    code: 'SAMPLE-CYCLE-1',
    name: 'Sample relief cycle',
    opens_at: now().toISOString(),
    closes_at: provenance.expires_at,
    event_id: null,
    active: true,
    provenance,
  });
  const rice = await create('/staff/relief-items', {
    office_id: office.id,
    name: 'Sample rice',
    unit_code: 'sample_kg',
    precision: 3,
    low_buffer: '100',
    active: true,
    provenance,
  });
  const milk = await create('/staff/relief-items', {
    office_id: office.id,
    name: 'Sample infant milk',
    unit_code: 'sample_can',
    precision: 0,
    low_buffer: '20',
    active: true,
    provenance,
  });
  const lot = (item: { id: string }, code: string) =>
    create('/staff/relief-lots', {
      warehouse_id: warehouse.id,
      item_id: item.id,
      lot_code: code,
      expiry_kind: 'not_applicable',
      expires_on: null,
    });
  const riceLot = await lot(rice, 'SAMPLE-RICE-1'),
    milkLot = await lot(milk, 'SAMPLE-MILK-1');
  // The opening count is declared by an actual authorized staff member (the demo "viewer"), not the Super Admin.
  await call('PUT', '/staff/users/viewer/grants', {
    scope: 'lgu',
    tabs: {
      sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View', 'Receive stock', 'Declare opening stock'] } },
    },
  });
  const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
  const access = await app.deps.store.repo(C.reliefAccess).findOne({ person_id: 'viewer' });
  await call('PUT', '/staff/relief-access/' + profile.id, {
    expected_version: access?.version ?? 0,
    office_ids: [office.id],
    warehouse_ids: [warehouse.id],
  });
  const staff = bearer(await signIn(app, 'viewer@milagros-admin.test'));
  const opening = (l: { id: string; version: number }, item: { version: number }, quantity: string) =>
    call(
      'POST',
      `/staff/relief-lots/${l.id}/opening`,
      {
        client_uuid: randomUUID(),
        expected_version: l.version,
        expected_item_version: item.version,
        fields: { quantity, source: 'Sample warehouse count', reason: 'Sample opening stock for QA', occurred_at: now().toISOString() },
      },
      staff,
    );
  await opening(riceLot, rice, '500');
  await opening(milkLot, milk, '6');
  const requests = [];
  for (const [item, quantity, need] of [
    [rice, '25', 'Sample: rice for a family of five'],
    [milk, '4', 'Sample: infant milk for one baby'],
  ] as const) {
    const fields = {
      warehouse_id: warehouse.id,
      item_id: item.id,
      cycle_id: cycle.id,
      target: { kind: 'family' as const, family_id: family.family_id },
      quantity,
      need,
      source: 'Sample request for QA',
      citizen_note: 'Sample note',
    };
    requests.push(
      (await call('POST', '/staff/relief-requests', { client_uuid: randomUUID(), fields, private_note: '' })).entity_id as string,
    );
  }

  // 6. Three evacuation centres as managed centre profiles (what the Evacuation centres board reads), each with an
  // approved readiness record whose limit is its capacity, so "Capacity left" shows. Occupancy on those views is counted
  // from people checked in, never typed in, so these centres start empty; the default seed's three older-list centres
  // keep their hand-reported figures.
  const readiness = [
    'View',
    'View readiness private',
    'Prepare centre readiness',
    'Submit centre readiness',
    'Approve centre readiness',
    'View readiness history',
  ];
  const sakuna = {
    subs: ['relief-and-logistics', 'centre-readiness', 'evacuee-monitoring'],
    items: {
      'Relief & logistics': ['View', 'Receive stock', 'Declare opening stock'],
      'Centre readiness': readiness,
      'Evacuee monitoring': ['View', 'Register evacuees', 'Manage evacuation', 'View evacuee needs'],
    },
  };
  await call('PUT', '/staff/users/viewer/grants', { scope: 'lgu', tabs: { sakuna } });
  // The approver may also assign readiness roles: the Super Admin cannot assign themselves, and needs an assignment to see "Capacity left".
  await call('PUT', '/staff/users/mswdo2/grants', {
    scope: 'lgu',
    tabs: { sakuna, access: { subs: ['permissions'], items: { Permissions: ['View', 'Grant'] } } },
  });
  const manager = bearer(await signIn(app, 'viewer@milagros-admin.test')),
    approver = bearer(await signIn(app, 'mswdo2@milagros-admin.test'));
  const managed = [];
  for (const [name, brgy, cap, status] of [
    ['Sample Centre: Tawad covered court', 'Tawad', 300, 'Open'],
    ['Sample Centre: Poblacion West gym', 'Poblacion West', 500, 'Open'],
    ['Sample Centre: Bangad chapel hall', 'Bangad', 120, 'Standby'],
  ] as const) {
    const b = await barangay(brgy);
    const profile = {
      name,
      barangay_id: b.id,
      address: `Sample address, ${brgy}`,
      manager: 'Sample centre manager',
      contact: 'Sample contact',
      reported_capacity: cap,
      reported_status: status,
      latitude: null,
      longitude: null,
      location_source: '',
      source_evidence: 'Sample profile for QA, not an LGU facility record',
    };
    const id = (await call('POST', '/staff/centre-profiles', { client_uuid: randomUUID(), profile })).entity_id as string;
    const row = () => app.deps.store.repo(C.evacuationCentres).require(id);
    await call('POST', `/staff/centre-profiles/${id}/share`, {
      client_uuid: randomUUID(),
      expected_version: (await row()).version,
      attested: true,
      checked_at: now().toISOString(),
      expires_at: provenance.expires_at,
      evidence: 'Sample sharing for QA, not a facility endorsement',
    });
    const configuration = (
      await call('POST', '/staff/centre-configurations', { client_uuid: randomUUID(), centre_id: id, profile_revision: 1 })
    ).configuration_id as string;
    const zone = randomUUID(),
      room = randomUUID();
    await call('POST', `/staff/centre-configurations/${configuration}/inventory`, {
      client_uuid: randomUUID(),
      expected_version: 1,
      profile_revision: 1,
      inventory: {
        zones: [{ id: zone, name: 'Main zone', archived: false }],
        rooms: [{ id: room, zone_id: zone, name: 'Main hall', people: cap, accessible: 'Yes', restrictions: '', archived: false }],
      },
    });
    const evidence = (
      await call('POST', `/staff/centre-configurations/${configuration}/evidence`, {
        client_uuid: randomUUID(),
        expected_version: 2,
        profile_revision: 1,
        fields: {
          kind: 'capacity',
          subject: 'Sample capacity check',
          claimed_assessor: 'Sample assessor',
          qualification_source: 'Sample source for QA',
          status: 'Not assessed',
          room_id: null,
          limit: cap,
          unit: 'people',
          source: 'Sample private source',
          source_revision: 'SAMPLE-1',
          effective: null,
          expires: null,
          finding: 'Sample finding',
          action: 'Sample action',
        },
      })
    ).resource_id as string;
    const root = `/staff/centre-readiness/${id}`;
    await call('POST', `${root}/assignments/viewer`, {
      client_uuid: randomUUID(),
      expected_version: 0,
      manager: true,
      mdrrmo: false,
      mdrrmo_office_id: null,
    });
    await call('POST', `${root}/assignments/mswdo2`, {
      client_uuid: randomUUID(),
      expected_version: 0,
      manager: false,
      mdrrmo: true,
      mdrrmo_office_id: office.id,
    });
    await call(
      'POST',
      `${root}/assignments/sa`,
      { client_uuid: randomUUID(), expected_version: 0, manager: true, mdrrmo: true, mdrrmo_office_id: office.id },
      approver,
    );
    const view = async () =>
      (await call('GET', root, undefined, manager)) as {
        basis: { basis_hash: string };
        declaration: { version: number; material_version: number; submission?: { id: string } } | null;
      };
    const guard = async () => {
      const v = await view();
      return {
        client_uuid: randomUUID(),
        expected_version: v.declaration?.version ?? 0,
        expected_material_version: v.declaration?.material_version ?? 0,
        expected_basis_hash: v.basis.basis_hash,
      };
    };
    const material = {
      source: 'Sample readiness declaration for QA',
      source_revision: 'SAMPLE-1',
      evidence: [{ id: evidence, version: 1 }],
      effective: new Date(now().getTime() - 60000).toISOString(),
      expires: null,
      centre_limit: cap,
      ready: 'yes',
      rooms: [{ room_id: room, limit: cap, ready: 'yes', accessible: 'yes', medical: 'yes', assisted: 'yes' }],
      opening: {
        intent: 'establish',
        source: 'Sample empty opening',
        remaining_present: 0,
        remaining_reserved: 0,
        basis_reviewed: true,
        non_overlap: true,
      },
    };
    await call('POST', `${root}/material`, { ...(await guard()), material }, manager);
    await call('POST', `${root}/submit`, await guard(), manager);
    const submission = (await view()).declaration!.submission!.id;
    await call(
      'POST',
      `${root}/decisions`,
      { ...(await guard()), submission_id: submission, decision: 'approved', reason: 'Sample approval for QA' },
      approver,
    );
    managed.push({ id, name, room, capacity: cap, readiness: 'approved', present: 0 });
  }

  // 7. Two sample families of four checked in at the Tawad centre through the normal arrival flow, so the centre cards and
  // "People in centres" are not all zero. Each demo household gets one sample child first (they have three people each).
  const operatorProfile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
  const evacuationAccess = await app.deps.store.repo(C.evacuationAccess).findOne({ person_id: 'viewer' });
  await call('PUT', `/staff/evacuation-office-access/${operatorProfile.id}`, {
    expected_version: evacuationAccess?.version ?? 0,
    office_ids: [office.id],
    receiving_centre_ids: [],
  });
  const operator = bearer(await signIn(app, 'viewer@milagros-admin.test'));
  const tawad = managed[0]!,
    arrival = '/staff/normal-arrival';
  const key = () => ({ contract: ARRIVAL_CONTRACT, client_uuid: randomUUID(), attempt_id: randomUUID() });
  const arrivals = [];
  for (const [email, child] of [
    ['perlita.quiambao@example.com', 'Sample Child Quiambao'],
    ['rosario.villanueva@example.com', 'Sample Child Villanueva'],
  ] as const) {
    const resident = bearer(await signIn(app, email));
    await call(
      'POST',
      '/citizen/family-members',
      { full_name: child, relationship_to_head: 'Son', sex: 'Male', birthdate: '2016-05-01' },
      resident,
    );
    const familyId = (await call('GET', '/citizen/household', undefined, resident)).family.familyId as string;
    const needs = (await call('GET', `/staff/families/${familyId}/vulnerability`)).state;
    const none = { status: 'none', help: '' };
    await call('PATCH', `/staff/families/${familyId}/vulnerability`, {
      expected_version: needs.version,
      members: needs.members.map((m: object) => ({ ...m, medical: none, mobility: none, assisted: none })),
      source: 'Sample needs check for QA',
    });
    const registered = await call('POST', `${arrival}/registry`, { ...key(), family_id: familyId, office_id: office.id }, operator);
    const aggregate = registered.original.aggregate_id as string,
      members = (registered.current.display.members as { member_id: string }[]).map((m) => m.member_id);
    const options = await call(
      'GET',
      `${arrival}/aggregates/${aggregate}/options?member_ids=${members.join(',')}&limit=20`,
      undefined,
      operator,
    );
    const selection = options.items
      .find((c: { centre_id: string }) => c.centre_id === tawad.id)
      .rooms.find((r: { room_id: string }) => r.room_id === tawad.room).selection;
    const draft = (
      await call(
        'POST',
        `${arrival}/drafts`,
        {
          ...key(),
          aggregate_id: aggregate,
          expected_version: selection.aggregate_version,
          draft_id: null,
          expected_draft_version: 0,
          selection,
        },
        operator,
      )
    ).original;
    const confirmed = (
      await call(
        'POST',
        `${arrival}/confirmations`,
        {
          ...key(),
          aggregate_id: aggregate,
          draft_id: draft.draft_id,
          expected_draft_version: draft.draft_version,
          selection_hash: draft.selection_hash,
          physical_confirmed: true,
          manual_source: 'Sample in-person check for QA',
        },
        operator,
      )
    ).original;
    await call(
      'POST',
      `${arrival}/arrivals`,
      {
        ...key(),
        aggregate_id: aggregate,
        expected_version: confirmed.aggregate_version,
        draft_id: confirmed.draft_id,
        expected_draft_version: confirmed.draft_version,
        confirmation_id: confirmed.confirmation_id,
        selection_hash: confirmed.selection_hash,
      },
      operator,
    );
    arrivals.push({ family_id: familyId, people: members.length, centre: tawad.name });
    tawad.present += members.length;
  }

  const summary = {
    sample: true,
    data_dir: config.DATA_DIR,
    uploads_dir: config.UPLOADS_DIR,
    created_at: now().toISOString(),
    event: { id: event.id, name: event.name },
    incidents,
    centres: managed,
    arrivals,
    advisories: { live: live.bundle.advisory.id, ended: ended.bundle.advisory.id },
    damage,
    relief: { warehouse: warehouse.id, above_line: `${rice.name} (500, line 100)`, below_line: `${milk.name} (6, line 20)`, requests },
    sign_in: 'sa@milagros-admin.test / demo',
  };
  writeFileSync(join(root, 'sakuna-demo.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await app.close();
}
