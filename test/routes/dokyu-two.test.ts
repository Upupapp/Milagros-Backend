// DOKYU-TWO-SERVICES.md (Kim, 11 Nov 2026): Dokyu offers two documents; the other Dokyu services are switched off.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import {
  DOKYU_TWO_SETTING,
  SAMPLE_MARKS_SETTING,
  applyDokyuTwoServices,
  markTemplateSamples,
} from '../../src/modules/catalog/dokyu-offer.ts';
import { parseFee } from '../../src/modules/catalog/seed.ts';
import { DOKYU_INITIAL_OFFER, PORTAL_ITEM, seedDefinitions } from '../../src/modules/catalog/seed.ts';
import { schemaIssues } from '../../src/modules/catalog/schema.ts';
import { requireStaff } from '../../src/modules/access/service.ts';
import { exportParts } from '../../src/modules/overview/exports.ts';
import type { OverviewPage } from '../../src/modules/overview/policy.ts';
import { PERLITA, bearer, buildDemoApp, reopenDokyu, signIn } from '../helpers.ts';
import { caller, staff, type H, withRequiredFiles } from '../request-helpers.ts';

const LIVE_BIRTH = 'dokyu_mcro_live_birth';
const DEATH = 'dokyu_mcro_death_certificate';
const PERMIT = 'dokyu_business_new';
const SWITCHED_OFF = seedDefinitions()
  .filter((s) => s.def.kind === 'dokyu' && !DOKYU_INITIAL_OFFER.includes(s.def.key))
  .map((s) => s.def.key)
  .sort();

describe('Dokyu limited to two documents (DOKYU-TWO-SERVICES.md)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  const clock = new ManualClock('2026-11-11T01:00:00.000Z');
  let sa: H, perlita: H, treasurer: H, tawad1: H, mswdo: H;
  /** A Business Permit request filed before the service was switched off (BE-12: the demo seed files only the two documents). */
  let permitRef = '';

  before(async () => {
    // A test-only route returns the figures the overview export would write (as in dashboards-exports.test.ts).
    app = await buildDemoApp({ SEED_DEMO_REQUESTS: 'true' }, { clock }, (a) => {
      a.get('/api/v1/staff/test-export-parts/:page', { schema: { hide: true } }, async (req) => {
        await requireStaff(req);
        return exportParts(req, (req.params as { page: OverviewPage }).page, req.query as Record<string, string>);
      });
    });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    perlita = bearer(await signIn(app, PERLITA));
    treasurer = bearer(await signIn(app, staff('treasurer1')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    mswdo = bearer(await signIn(app, staff('mswdo2')));
    // Filed while the service was on, then switched off again (both written directly, as reopenDokyu does: no audit row).
    await reopenDokyu(app, [PERMIT]);
    const filed = await call(
      'POST',
      '/citizen/requests',
      perlita,
      await withRequiredFiles(app, perlita, {
        client_uuid: randomUUID(),
        service_key: PERMIT,
        form_fields: {},
        purpose: 'New business registration',
        payment_method: 'GCash',
      }),
    );
    assert.equal(filed.statusCode, 201, filed.body);
    permitRef = filed.json().referenceNumber;
    assert.equal((await call('POST', `/staff/requests/${filed.json().id}/transition`, sa, { to: 'Under Verification' })).statusCode, 200);
    const svc = (await app.deps.store.repo(C.services).findOne({ key: PERMIT }))!;
    const v = (await app.deps.store.repo(C.serviceVersions).findOne({ service_key: PERMIT, number: svc.published_version! }))!;
    await app.deps.store.repo(C.serviceVersions).update(v.id, { definition: { ...v.definition, status: 'Archived' } });
    await app.deps.store.repo(C.services).update(svc.id, { status: 'Archived' });
  });
  after(() => app.close());

  it('seeds 21 Dokyu services: the two offered published, the other 19 switched off (Archived, published once)', async () => {
    assert.equal(SWITCHED_OFF.length, 19);
    const dokyu = seedDefinitions().filter((s) => s.def.kind === 'dokyu');
    assert.equal(dokyu.length, 21);
    for (const s of dokyu) assert.deepEqual(schemaIssues(s.def), [], s.def.key);
    assert.deepEqual(
      dokyu.filter((s) => s.def.status === 'Published').map((s) => s.def.key),
      [LIVE_BIRTH, DEATH],
    );
    for (const key of SWITCHED_OFF) {
      const svc = (await app.deps.store.repo(C.services).findOne({ key }))!;
      assert.equal(svc.status, 'Archived', key);
      assert.equal(svc.published_version, 1, `${key} can be restored`);
    }
    assert.equal(PORTAL_ITEM['mcro_death_certificate']!.item, 'Death Certificate copy');
  });

  it('the death certificate reads as a sample: no invented fee, time or requirements', async () => {
    const item = (await call('GET', `/catalog/${DEATH}`)).json();
    assert.equal(item.name, 'Death Certificate (Certified Copy)');
    assert.equal(item.office, "Municipal Civil Registrar's Office");
    assert.equal(item.mobile_key, 'mcro_death_certificate');
    assert.equal((await call('GET', '/catalog/mcro_death_certificate')).statusCode, 200, 'the app-style key is accepted');
    assert.match(item.fee, /^Sample: confirm with the office/);
    assert.deepEqual(item.payment, { required: true, amount: null, methods: ['GCash', 'Maya', 'Onsite'] }, 'the office assesses the fee');
    assert.equal(item.days, 'Sample: confirm with the office');
    assert.ok(
      item.requirements.every((r: string) => r.includes('sample: confirm with the office')),
      item.requirements.join(' | '),
    );
    // T30: the app's own words; the fee, time and requirements are what keep it marked as a sample.
    assert.equal(item.description, 'Certified copy of a registered death record.');
    assert.equal(item.sample, true);
    assert.equal(item.handledBy, 'lgu');
    const target = (await call('GET', `/staff/services/${DEATH}/processing-days`, sa)).json();
    assert.equal(target.processing_days_max, null);
  });

  it('the live-birth template fee and time read as samples; the amount still works for payments', async () => {
    const item = (await call('GET', `/catalog/${LIVE_BIRTH}`)).json();
    assert.equal(item.fee, '₱155.00 · Sample: confirm with the office');
    assert.equal(item.days, '3-5 working days · Sample: confirm with the office');
    assert.deepEqual(item.payment, { required: true, amount: 155, methods: ['GCash', 'Maya', 'Onsite'] });
    assert.equal(item.sample, true);
    assert.equal((await call('GET', `/catalog/${DEATH}`)).json().sample, true);
    assert.deepEqual(parseFee(item.fee), { required: true, amount: 155 }, 'the suffix never turns it into an assessed fee');
    // A filed request keeps the fixed amount: a pending counter payment of ₱155.00.
    const filed = await call(
      'POST',
      '/citizen/requests',
      perlita,
      await withRequiredFiles(app, perlita, {
        client_uuid: randomUUID(),
        service_key: 'mcro_live_birth',
        form_fields: {},
        purpose: 'School enrollment (synthetic)',
        payment_method: 'Onsite',
      }),
    );
    assert.equal(filed.statusCode, 201, filed.body);
    const pay = (await app.deps.store.repo(C.payments).all()).find((p) => p.request_id === filed.json().id);
    assert.equal(pay?.amount_centavos, 15500);
  });

  it('existing data: the template text is marked once, audited, and staff wording is left alone', async () => {
    const store = app.deps.store;
    const v = (await store.repo(C.serviceVersions).findOne({ service_key: LIVE_BIRTH, number: 1 }))!;
    await store.repo(C.serviceVersions).update(v.id, { definition: { ...v.definition, fee: '₱155.00', days: '3-5 working days' } });
    await store.repo(C.systemSettings).delete((await store.repo(C.systemSettings).findOne({ key: SAMPLE_MARKS_SETTING }))!.id);
    assert.deepEqual(await markTemplateSamples(store, clock), [LIVE_BIRTH]);
    const after = (await store.repo(C.serviceVersions).findOne({ service_key: LIVE_BIRTH, number: 1 }))!.definition as {
      fee: string;
      days: string;
    };
    assert.deepEqual(
      [after.fee, after.days],
      ['₱155.00 · Sample: confirm with the office', '3-5 working days · Sample: confirm with the office'],
    );
    const row = (await store.repo(C.auditLog).all()).filter((a) => a.action === 'service.mark_sample');
    assert.equal(row.length, 1);
    assert.equal(row[0]!.actor_name, 'system');
    assert.equal(await markTemplateSamples(store, clock), null, 'once per environment');
  });

  it('residents see only the two documents; Tulong is unchanged', async () => {
    const res = (await call('GET', '/catalog')).json();
    assert.deepEqual(
      res.dokyu.map((i: { key: string }) => i.key),
      [LIVE_BIRTH, DEATH],
    );
    assert.equal(res.tulong.length, 11);
    for (const key of ['dokyu_cedula', 'dokyu_delayed_birth_registration', 'dokyu_barangay_cert_late_birth'])
      assert.equal((await call('GET', `/catalog/${key}`)).statusCode, 404, key);
  });

  it('no new request under a switched-off service: app, re-application and walk-in alike (409 DOKYU_SERVICE_NOT_OFFERED)', async () => {
    const app1 = await call(
      'POST',
      '/citizen/requests',
      perlita,
      await withRequiredFiles(app, perlita, {
        client_uuid: randomUUID(),
        service_key: 'dokyu_indigency',
        form_fields: { purpose: 'Medical Assistance' },
      }),
    );
    assert.equal(app1.statusCode, 409, app1.body);
    assert.equal(app1.json().error.code, 'DOKYU_SERVICE_NOT_OFFERED');
    assert.equal(
      app1.json().error.message,
      'Certificate of Indigency is no longer offered, so it cannot be requested. Requests already filed are still being handled.',
    );
    assert.deepEqual(app1.json().error.details, { service_key: 'dokyu_indigency', status: 'Archived' });
    const residentNo = (await app.deps.store.repo(C.residentAccounts).all()).find((a) => a.email === PERLITA)!.resident_no;
    const walkIn = await call('POST', '/staff/requests/walk-in', sa, {
      resident_id: residentNo,
      service_key: 'dokyu_cedula',
      form_fields: {},
    });
    assert.equal(walkIn.statusCode, 409, walkIn.body);
    assert.equal(walkIn.json().error.code, 'DOKYU_SERVICE_NOT_OFFERED');
    // A Tulong archive still reads as not in the catalogue (unchanged).
    assert.equal((await call('POST', '/staff/services/tulong_food/archive', sa)).statusCode, 200);
    assert.equal(
      (
        await call(
          'POST',
          '/citizen/requests',
          perlita,
          await withRequiredFiles(app, perlita, { client_uuid: randomUUID(), service_key: 'tulong_food', form_fields: {} }),
        )
      ).json().error.code,
      'NOT_FOUND',
    );
    assert.equal((await call('POST', '/staff/services/tulong_food/restore', sa)).statusCode, 200);
    // The two offered documents still take requests.
    const ok = await call(
      'POST',
      '/citizen/requests',
      perlita,
      await withRequiredFiles(app, perlita, {
        client_uuid: randomUUID(),
        service_key: 'mcro_live_birth',
        form_fields: {},
        purpose: 'School enrollment',
        payment_method: 'Onsite',
      }),
    );
    assert.equal(ok.statusCode, 201, ok.body);
  });

  it('requests already filed stay readable and are still worked by staff', async () => {
    const mine = (await call('GET', '/citizen/requests', perlita)).json();
    const items = (mine.items ?? mine) as Array<{ id: string; reference_number?: string; reference?: string }>;
    assert.ok(JSON.stringify(items).includes(permitRef), 'the resident still sees the business permit request');
    const queue = (await call('GET', '/staff/requests?kind=dokyu&status=all', treasurer)).json();
    const row = queue.items.find((r: { reference_no: string }) => r.reference_no === permitRef);
    assert.ok(row, 'the Treasurer still sees it in the queue');
    assert.equal(row.service_switched_off, true);
    const detail = (await call('GET', `/staff/requests/${row.id}`, treasurer)).json();
    assert.equal(detail.service_switched_off, true);
    assert.ok(
      detail.steps.some((s: { to: string; allowed: boolean }) => s.to === 'Approved' && s.allowed),
      JSON.stringify(detail.steps),
    );
    for (const r of detail.requirements.filter((x: { mandatory: boolean; received: boolean }) => x.mandatory && !x.received)) {
      const tick = await call('POST', `/staff/requests/${row.id}/requirements`, treasurer, { requirement: r.label, received: true });
      assert.equal(tick.statusCode, 200, tick.body);
    }
    const moved = await call('POST', `/staff/requests/${row.id}/transition`, treasurer, { to: 'Approved' });
    assert.equal(moved.statusCode, 200, moved.body);
    assert.equal(moved.json().status ?? moved.json().request?.status, 'Approved');
    const live = queue.items.find((r: { service_key: string }) => r.service_key === LIVE_BIRTH);
    if (live) assert.equal(live.service_switched_off, false);
  });

  it('only the Super Admin adds, copies, publishes or switches back on a Dokyu service (403 SUPER_ADMIN_ONLY); Tulong unchanged', async () => {
    // Give tawad1 the Dokyu catalogue page: they hold Approve on the barangay documents.
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'tawad1' }))!;
    const grant = (await app.deps.store.repo(C.staffGrants).findOne({ staff_id: profile.id, tab: 'dokyu' }))!;
    await app.deps.store.repo(C.staffGrants).update(grant.id, {
      subs: [...grant.subs, 'services-catalogue'],
      items: { ...grant.items, 'Barangay Clearance': ['View', 'Process', 'Approve', 'Release'] },
    });
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    const list = (await call('GET', '/staff/services?kind=dokyu', tawad1)).json();
    assert.equal(list.can_add, false);
    const bc = list.items.find((i: { key: string }) => i.key === 'dokyu_barangay_clearance');
    assert.deepEqual([bc.status, bc.switched_off, bc.can_manage, bc.can_restore, bc.can_copy], ['Archived', true, true, false, false]);
    const sup = (res: { statusCode: number; json: () => { error: { code: string; message: string } } }) => [
      res.statusCode,
      res.json().error.code,
    ];
    assert.deepEqual(
      sup(await call('POST', '/staff/services', tawad1, { kind: 'dokyu', definition: { name: 'Burial Permit', group: 'Barangay' } })),
      [403, 'SUPER_ADMIN_ONLY'],
    );
    assert.deepEqual(sup(await call('POST', '/staff/services/dokyu_barangay_clearance/copy', tawad1)), [403, 'SUPER_ADMIN_ONLY']);
    const restore = await call('POST', '/staff/services/dokyu_barangay_clearance/restore', tawad1);
    assert.deepEqual(sup(restore), [403, 'SUPER_ADMIN_ONLY']);
    assert.equal(restore.json().error.message, 'Only the Super Admin can switch back on a Dokyu service');
    // The Super Admin switches it back on: data-driven, no code. It is in the app again and takes requests.
    const sa1 = (await call('GET', '/staff/services/dokyu_barangay_clearance', sa)).json();
    assert.deepEqual([sa1.can_restore, sa1.can_copy, sa1.switched_off], [true, true, true]);
    assert.equal((await call('POST', '/staff/services/dokyu_barangay_clearance/restore', sa)).json().status, 'Published');
    assert.ok((await call('GET', '/catalog')).json().dokyu.some((i: { key: string }) => i.key === 'dokyu_barangay_clearance'));
    // QA6-03: switched back on by the Super Admin, its fee and time read as samples until a manager publishes.
    const restored = (await call('GET', '/catalog/dokyu_barangay_clearance')).json();
    assert.deepEqual(
      [restored.fee, restored.days, restored.sample],
      ['₱50.00 · Sample: confirm with the office', '1-2 working days · Sample: confirm with the office', true],
    );
    assert.equal((await call('GET', '/staff/services/dokyu_barangay_clearance', sa)).json().sample_values, true);
    // QA6-01: managers publish fees, times and requirements only, and only with LGU-wide scope (Q-57's rule).
    const draft = await call('PUT', '/staff/services/dokyu_barangay_clearance/draft', tawad1, {
      definition: { days: '1 working day (sample)' },
    });
    assert.equal(draft.statusCode, 200, draft.body);
    const scoped = await call('POST', '/staff/services/dokyu_barangay_clearance/publish', tawad1);
    assert.deepEqual([scoped.statusCode, scoped.json().error.code], [403, 'LGU_SCOPE_REQUIRED'], 'tawad1 is scoped to Tawad');
    // An LGU-wide manager: treasurer1 (LGU scope) given the catalogue page and Approve on two Civil registry and barangay items.
    const tp = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'treasurer1' }))!;
    const tgrant = (await app.deps.store.repo(C.staffGrants).findOne({ staff_id: tp.id, tab: 'dokyu' }))!;
    await app.deps.store.repo(C.staffGrants).update(tgrant.id, {
      subs: [...new Set([...tgrant.subs, 'services-catalogue'])],
      items: { ...tgrant.items, 'Barangay Clearance': ['View', 'Process', 'Approve'], 'Live Birth copy': ['View', 'Process', 'Approve'] },
    });
    const manager = bearer(await signIn(app, staff('treasurer1')));
    assert.equal(
      (await call('GET', '/staff/services/dokyu_barangay_clearance', manager)).json().can_publish,
      true,
      'only the time changed',
    );
    const published = await call('POST', '/staff/services/dokyu_barangay_clearance/publish', manager);
    assert.equal(published.statusCode, 200, published.body);
    assert.deepEqual([published.json().published_version, published.json().sample_values], [2, false]);
    const after = (await call('GET', '/catalog/dokyu_barangay_clearance')).json();
    assert.deepEqual([after.days, after.fee], ['1 working day (sample)', '₱50.00'], 'the next publish clears the restore marks');
    // QA6-01, QA's rename attack: the live-birth copy renamed into a tax certificate ("Cedula" itself is taken, 409 NAME_TAKEN), another office and a new form.
    const attack = await call('PUT', `/staff/services/${LIVE_BIRTH}/draft`, manager, {
      definition: {
        name: 'Community Tax Certificate (sample)',
        office: 'Office of the Municipal Treasurer',
        formSpec: { steps: [{ label: 'Taxpayer', fields: [{ key: 'tin', label: 'TIN', type: 'text', required: true }] }] },
      },
    });
    assert.equal(attack.statusCode, 200, attack.body);
    assert.equal(attack.json().can_publish, false);
    const refused = await call('POST', `/staff/services/${LIVE_BIRTH}/publish`, manager);
    assert.equal(refused.statusCode, 403, refused.body);
    assert.equal(refused.json().error.code, 'SUPER_ADMIN_ONLY');
    assert.deepEqual(refused.json().error.details.fields, ['form', 'name', 'office']);
    assert.equal(
      refused.json().error.message,
      'Only the Super Admin can publish changes to: form, name, office. An office manager publishes the fee, the processing time and the requirements.',
    );
    assert.equal(
      (await call('GET', `/catalog/${LIVE_BIRTH}`)).json().name,
      'Certificate of Live Birth (Certified Copy)',
      'residents still see the real service',
    );
    // The same draft cut back to a fee, time and requirements change publishes.
    const live = (await call('GET', `/staff/services/${LIVE_BIRTH}`, manager)).json().live;
    const fixed = await call('PUT', `/staff/services/${LIVE_BIRTH}/draft`, manager, {
      definition: {
        ...live,
        fee: '₱160.00 · Sample: confirm with the office',
        payment: { ...live.payment, amount: 160 },
        days: '3 working days · Sample: confirm with the office',
        requirements: [...live.requirements, 'Authorization letter, if applicable'],
      },
    });
    assert.equal(fixed.statusCode, 200, fixed.body);
    assert.equal(fixed.json().can_publish, true);
    assert.equal((await call('POST', `/staff/services/${LIVE_BIRTH}/publish`, manager)).statusCode, 200);
    assert.equal((await call('GET', `/catalog/${LIVE_BIRTH}`)).json().payment.amount, 160);
    // A paused service is still in the app; switched off with a draft pending, publishing is the Super Admin's.
    assert.equal((await call('POST', '/staff/services/dokyu_barangay_clearance/pause', manager)).statusCode, 200);
    assert.equal(
      (
        await call('PUT', '/staff/services/dokyu_barangay_clearance/draft', manager, { definition: { days: '2 working days (sample)' } })
      ).json().can_publish,
      true,
    );
    assert.equal((await call('POST', '/staff/services/dokyu_barangay_clearance/resume', manager)).statusCode, 200);
    assert.equal((await call('POST', '/staff/services/dokyu_barangay_clearance/archive', manager)).statusCode, 200);
    assert.equal((await call('GET', '/staff/services/dokyu_barangay_clearance', manager)).json().can_publish, false);
    assert.deepEqual(sup(await call('POST', '/staff/services/dokyu_barangay_clearance/publish', manager)), [403, 'SUPER_ADMIN_ONLY']);
    assert.equal((await call('GET', '/staff/services/dokyu_barangay_clearance', sa)).json().can_publish, true);
    assert.equal((await call('GET', '/catalog/dokyu_barangay_clearance')).statusCode, 404, 'switched off again');
    // The Super Admin adds and copies.
    const added = await call('POST', '/staff/services', sa, {
      kind: 'dokyu',
      definition: { name: 'Sample Dokyu Service', group: 'Civil registry' },
    });
    assert.equal(added.statusCode, 201, added.body);
    assert.equal((await call('POST', `/staff/services/${DEATH}/copy`, sa)).statusCode, 201);
    assert.equal(added.json().can_publish, true, 'the Super Admin publishes a new service');
    // A brand-new draft (here one tawad1 wrote before the rule) is published by the Super Admin only.
    const old = await call('POST', '/staff/services', sa, {
      kind: 'dokyu',
      definition: { name: 'Sample Barangay Document', group: 'Barangay' },
    });
    const row = (await app.deps.store.repo(C.services).findOne({ key: old.json().key }))!;
    await app.deps.store.repo(C.services).update(row.id, { created_by_person: 'tawad1' });
    assert.equal((await call('GET', `/staff/services/${row.key}`, tawad1)).json().can_publish, false);
    assert.deepEqual(sup(await call('POST', `/staff/services/${row.key}/publish`, tawad1)), [403, 'SUPER_ADMIN_ONLY']);
    // Tulong: whoever holds Approve in Tulong still adds (mswdo2 is given Programs and Approve on Medical AICS).
    const mp = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'mswdo2' }))!;
    const tg = await app.deps.store.repo(C.staffGrants).findOne({ staff_id: mp.id, tab: 'tulong' });
    if (tg)
      await app.deps.store
        .repo(C.staffGrants)
        .update(tg.id, { subs: [...tg.subs, 'programs'], items: { ...tg.items, 'Medical AICS': ['View', 'Process', 'Approve'] } });
    else
      await app.deps.store
        .repo(C.staffGrants)
        .insert({ staff_id: mp.id, tab: 'tulong', subs: ['programs'], items: { 'Medical AICS': ['View', 'Process', 'Approve'] } });
    mswdo = bearer(await signIn(app, staff('mswdo2')));
    assert.equal((await call('GET', '/staff/services?kind=tulong', mswdo)).json().can_add, true);
    assert.equal(
      (
        await call('POST', '/staff/services', mswdo, {
          kind: 'tulong',
          definition: { name: 'Sample Tulong Programme', group: 'Social welfare' },
        })
      ).statusCode,
      201,
    );
    assert.equal((await call('POST', '/staff/services/tulong_medical/copy', mswdo)).statusCode, 201);
  });

  it('the death certificate item can be granted (portal nav.ts re-vendored) and its requests reach that staff member', async () => {
    const users = (await call('GET', '/staff/users', sa)).json();
    const u = (users.items ?? users).find((x: { email?: string }) => (x.email ?? '').startsWith('treasurer1@'));
    const detail = (await call('GET', `/staff/users/${u.id}`, sa)).json();
    const tabs = structuredClone(detail.person?.tabs ?? detail.tabs);
    tabs.dokyu.items['Death Certificate copy'] = ['View', 'Process', 'Approve', 'Release'];
    const put = await call('PUT', `/staff/users/${u.id}/grants`, sa, { tabs, expected_version: detail.version });
    assert.equal(put.statusCode, 200, put.body);
    treasurer = bearer(await signIn(app, staff('treasurer1')));
    const filed = await call(
      'POST',
      '/citizen/requests',
      perlita,
      await withRequiredFiles(app, perlita, {
        client_uuid: randomUUID(),
        service_key: DEATH,
        form_fields: {},
        purpose: 'Insurance claim (synthetic)',
        payment_method: 'Onsite',
      }),
    );
    assert.equal(filed.statusCode, 201, filed.body);
    const q = (await call('GET', '/staff/requests?kind=dokyu', treasurer)).json();
    const row = q.items.find((r: { service_key: string }) => r.service_key === DEATH);
    assert.ok(row, 'the granted staff member sees the death-certificate request');
    assert.equal(row.service_switched_off, false);
  });

  it('dashboards and exports still work; a switched-off service shows only with requests, marked switched_off', async () => {
    const body = (await call('GET', '/staff/service-analytics?kind=dokyu', sa)).json();
    assert.equal(body.queue.status, 'available');
    const rows = body.queue.data.services as Array<{ service_key: string; switched_off: boolean; status: string; open: number }>;
    const permit = rows.find((r) => r.service_key === 'dokyu_business_new');
    assert.ok(permit, 'a switched-off service with requests is listed');
    assert.deepEqual([permit.switched_off, permit.status], [true, 'Archived']);
    assert.equal(
      rows.find((r) => r.service_key === 'dokyu_pet_registration'),
      undefined,
      'no requests: not a row of zeros',
    );
    assert.equal(rows.find((r) => r.service_key === LIVE_BIRTH)!.switched_off, false);
    assert.equal(rows.find((r) => r.service_key === DEATH)!.switched_off, false);
    const one = (await call('GET', '/staff/service-analytics?kind=dokyu&service_key=dokyu_pet_registration', sa)).json();
    assert.deepEqual(
      one.queue.data.services.map((r: { service_key: string; switched_off: boolean }) => [r.service_key, r.switched_off]),
      [['dokyu_pet_registration', true]],
      'asked for by key, it is shown',
    );
    const tulong = (await call('GET', '/staff/service-analytics?kind=tulong', sa)).json();
    assert.ok(tulong.queue.data.services.every((r: { switched_off: boolean }) => r.switched_off === false));
    // Q-56 (Kim): the Super Admin and the heads export the Dokyu overview; its content builder carries the label.
    assert.equal(
      (await call('GET', '/staff/overview-exports/dokyu?format=xlsx', sa)).statusCode,
      200,
      'Q-56: the Super Admin exports the Dokyu overview',
    );
    const parts = (await call('GET', '/staff/test-export-parts/dokyu', sa)).json().parts as Array<{
      name: string;
      rows: Array<[string, unknown]>;
    }>;
    const requests = parts.find((p) => p.name === 'Requests')!.rows;
    assert.ok(
      requests.some(([f, v]) => f.includes('Switched off') && v === 'Yes'),
      'a switched-off row is labelled in the file',
    );
    assert.equal(
      (await call('GET', '/staff/overview-exports/sakuna?format=xlsx', sa)).statusCode,
      200,
      'the exports that are allowed still work',
    );
    assert.equal((await call('GET', '/staff/dashboard', sa)).statusCode, 200);
  });

  it('the migration runs once, touches only Dokyu, and is audited as a system action', async () => {
    const store = app.deps.store;
    const audits = async () =>
      (await store.repo(C.auditLog).all()).filter(
        (a) => a.actor_name === 'system' && (a.action === 'service.archive' || a.action.startsWith('settings.catalog_dokyu')),
      );
    const marker = (await store.repo(C.systemSettings).findOne({ key: DOKYU_TWO_SETTING }))!;
    assert.deepEqual(
      (marker.value as { switched_off: string[] }).switched_off,
      [],
      'a new environment is seeded switched off: nothing to migrate',
    );
    assert.equal(await applyDokyuTwoServices(store, clock), null, 'already applied: a boot changes nothing');
    // Existing data from before the change: every Dokyu service in the app, no marker.
    const tulongBefore = (await store.repo(C.services).all({ kind: 'tulong' })).map((s) => [s.key, s.status, s.version]);
    for (const key of SWITCHED_OFF) {
      const svc = (await store.repo(C.services).findOne({ key }))!;
      if (svc.status === 'Archived') await store.repo(C.services).update(svc.id, { status: 'Published' });
    }
    await store.repo(C.systemSettings).delete(marker.id);
    const n0 = (await audits()).length;
    const switched = await applyDokyuTwoServices(store, clock);
    assert.deepEqual(switched, SWITCHED_OFF);
    const rows = (await audits()).slice(n0);
    assert.equal(rows.length, 20, '19 archives and the setting');
    for (const r of rows.filter((x) => x.action === 'service.archive')) {
      assert.equal(r.actor_user_id, null);
      assert.deepEqual(r.after, { status: 'Archived', reason: 'dokyu_two_services' });
    }
    for (const key of SWITCHED_OFF) {
      const svc = (await store.repo(C.services).findOne({ key }))!;
      assert.equal(svc.status, 'Archived');
      const v = (await store.repo(C.serviceVersions).findOne({ service_key: key, number: svc.published_version! }))!;
      assert.equal((v.definition as { status: string }).status, 'Archived');
    }
    for (const key of DOKYU_INITIAL_OFFER) assert.notEqual((await store.repo(C.services).findOne({ key }))!.status, 'Archived');
    assert.deepEqual(
      (await store.repo(C.services).all({ kind: 'tulong' })).map((s) => [s.key, s.status, s.version]),
      tulongBefore,
      'Tulong untouched',
    );
    assert.equal(await applyDokyuTwoServices(store, clock), null);
    assert.equal((await audits()).length, n0 + 20, 'idempotent');
  });
});

describe('Dokyu migration on the file adapter: once per environment, a restore survives a restart', () => {
  it('an existing file store is migrated at boot; the next boot leaves a Super Admin restore alone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'milagros-dokyu-two-'));
    try {
      let app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: dir });
      // Make it look like data from before the change: every Dokyu service published, the setting not yet written.
      for (const s of await app.deps.store.repo(C.services).all({ kind: 'dokyu' }))
        if (s.status === 'Archived') await app.deps.store.repo(C.services).update(s.id, { status: 'Published' });
      const marker = (await app.deps.store.repo(C.systemSettings).findOne({ key: DOKYU_TWO_SETTING }))!;
      await app.deps.store.repo(C.systemSettings).delete(marker.id);
      await app.close();

      app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: dir });
      const call = caller(app);
      assert.deepEqual(
        (await call('GET', '/catalog')).json().dokyu.map((i: { key: string }) => i.key),
        [LIVE_BIRTH, DEATH],
      );
      const set = (await app.deps.store.repo(C.systemSettings).findOne({ key: DOKYU_TWO_SETTING }))!;
      assert.deepEqual((set.value as { switched_off: string[] }).switched_off, SWITCHED_OFF);
      const sa = bearer(await signIn(app, staff('sa')));
      assert.equal((await call('POST', '/staff/services/dokyu_cedula/restore', sa)).statusCode, 200);
      const audits = (await app.deps.store.repo(C.auditLog).all()).length;
      await app.close();

      app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: dir });
      assert.equal((await app.deps.store.repo(C.services).findOne({ key: 'dokyu_cedula' }))!.status, 'Published', 'the restore stays');
      assert.equal((await app.deps.store.repo(C.auditLog).all()).length, audits, 'no new system rows');
      await app.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
