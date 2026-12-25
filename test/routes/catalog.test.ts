import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { portalSchemaIssues, schemaIssues } from '../../src/modules/catalog/schema.ts';
import { canonicalServiceKey, mobileServiceKey, normalizeDefinitionKeys } from '../../src/modules/catalog/keys.ts';
import {
  MOBILE_CATALOG,
  PORTAL_ITEM,
  SAMPLE_SUFFIX,
  SAMPLE_VALUES,
  parseFee,
  seedDefinitions,
  uniqueLabels,
} from '../../src/modules/catalog/seed.ts';
import { bearer, buildDemoApp, signIn, reopenDokyu } from '../helpers.ts';

const staff = (id: string) => `${id}@milagros-admin.test`;
type H = Record<string, string>;
const example = JSON.parse(readFileSync(new URL('../fixtures/example-scholarship.json', import.meta.url), 'utf8')) as Record<
  string,
  unknown
>;
const APP_KEYS = ['key', 'name', 'office', 'fee', 'days', 'requirements', 'process', 'amount', 'icon', 'formSpec'] as const;

describe('service catalogue (Sprint 12)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let sa: H;
  let tawad1: H;
  let mswdo2: H;
  const call = (method: string, url: string, headers: H = {}, payload?: unknown) =>
    app.inject({
      method: method as 'GET',
      url: `/api/v1${url}`,
      headers,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });

  before(async () => {
    app = await buildDemoApp({}, { clock });
    await reopenDokyu(app);
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
  });
  after(() => app.close());

  it('seeds the catalogue: every definition is schema-valid; 21 Dokyu (2 published, 19 switched off) + 11 Tulong published', async () => {
    const seeds = seedDefinitions();
    assert.equal(seeds.length, 32); // DOKYU-TWO-SERVICES.md: + the sample death certificate
    for (const s of seeds) assert.deepEqual(schemaIssues(s.def), [], s.def.key);
    assert.equal(Object.keys(PORTAL_ITEM).length, 32); // v1.1.5: + ERPAT; + Death Certificate copy
    assert.deepEqual(
      seeds.filter((s) => s.def.kind === 'dokyu' && s.def.status === 'Published').map((s) => s.def.key),
      ['dokyu_mcro_live_birth', 'dokyu_mcro_death_certificate'],
    );
    assert.equal(seeds.filter((s) => s.def.kind === 'dokyu' && s.def.status === 'Archived').length, 19);
    const res = await call('GET', '/catalog');
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.dokyu.length, 21, 'the 19 are switched back on for these tests (reopenDokyu)');
    assert.equal(body.tulong.length, 11);
    assert.ok(
      body.tulong.some((i: { key: string }) => i.key === 'tulong_erpat_registration'),
      'v1.1.5: ERPAT is published (it was a draft)',
    );
    assert.deepEqual(parseFee('₱50.00'), { required: true, amount: 50 });
    assert.deepEqual(parseFee('Free'), { required: false, amount: null });
    assert.deepEqual(parseFee('₱500.00 and up (based on capital)'), { required: true, amount: null });
  });

  it('the mobile CatalogItem / ServiceFormSpec JSON round-trips', async () => {
    const body = (await call('GET', '/catalog')).json();
    const served = new Map([...body.dokyu, ...body.tulong].map((i: { key: string }) => [i.key, i]));
    for (const m of [...MOBILE_CATALOG.documentTypes, ...MOBILE_CATALOG.assistanceTypes]) {
      if (!PORTAL_ITEM[m.key]) continue;
      // Decision 4: the server serves canonical snake_case keys; the mobile JSON is compared after the same normalization.
      const keyed = m.formSpec ? (normalizeDefinitionKeys(m as never) as typeof m) : { ...m, key: canonicalServiceKey(m.key) };
      // Repeated labels (Marriage License parties) are made unique so the item passes the publish checks.
      // Decision 5: Tulong is served free whatever the app catalogue says (the app shows Social Pension as Free since 690df78).
      if (keyed.key.startsWith('tulong_')) keyed.fee = 'Free';
      // Kim (11 Nov): the live-birth template fee and time read as samples (DOKYU-TWO-SERVICES.md).
      if (SAMPLE_VALUES.has(m.key)) {
        keyed.fee = `${keyed.fee}${SAMPLE_SUFFIX}`;
        keyed.days = `${keyed.days}${SAMPLE_SUFFIX}`;
      }
      const norm = keyed.formSpec
        ? { ...keyed, formSpec: { ...keyed.formSpec, steps: uniqueLabels(structuredClone(keyed.formSpec.steps) as never) } }
        : keyed;
      const item = served.get(norm.key) as Record<string, unknown>;
      assert.ok(item, m.key);
      assert.equal(item['mobile_key'] ?? null, mobileServiceKey(norm.key), m.key);
      const expected = Object.fromEntries(APP_KEYS.map((k) => [k, (norm as unknown as Record<string, unknown>)[k] ?? null]));
      const actual = Object.fromEntries(APP_KEYS.map((k) => [k, item[k] ?? null]));
      assert.deepEqual(actual, expected, m.key);
    }
    const clearance = served.get('dokyu_barangay_clearance') as Record<string, unknown>;
    assert.equal(clearance['item'], 'Barangay Clearance');
    assert.equal(clearance['handledBy'], 'barangay');
    assert.deepEqual(clearance['payment'], { required: true, amount: 50, methods: ['GCash', 'Maya', 'Onsite'] });
    assert.equal((served.get('tulong_medical') as Record<string, unknown>)['amount'], '₱1,000.00 – ₱150,000.00 per case');
    assert.equal((await call('GET', '/catalog/mcro_live_birth')).json().formSpec, null);
    assert.equal((await call('GET', '/catalog/nope')).statusCode, 404);
  });

  it('ETag / If-None-Match → 304; kind filter', async () => {
    const first = await call('GET', '/catalog');
    const etag = first.headers['etag'] as string;
    assert.ok(etag);
    assert.equal((await call('GET', '/catalog', { 'if-none-match': etag })).statusCode, 304);
    const tulong = (await call('GET', '/catalog?kind=tulong')).json();
    assert.equal(tulong.dokyu.length, 0);
    assert.equal(tulong.tulong.length, 11);
  });

  it('a portal-downloaded definition validates and imports unchanged', async () => {
    assert.deepEqual(portalSchemaIssues(example), []);
    const res = await call('POST', '/staff/services', sa, { kind: 'tulong', definition: example });
    assert.equal(res.statusCode, 201, res.body);
    const s = res.json();
    assert.equal(s.key, 'tulong_municipal_scholarship_program');
    assert.equal(s.status, 'Draft');
    for (const k of [
      'name',
      'group',
      'office',
      'description',
      'fee',
      'payment',
      'days',
      'requirements',
      'process',
      'handledBy',
      'formSpec',
      'source',
    ]) {
      assert.deepEqual(s.draft[k], example[k], k);
    }
    assert.equal((await call('GET', '/catalog/tulong_municipal_scholarship_program')).statusCode, 404, 'a draft is not in the app');
    const pub = await call('POST', '/staff/services/tulong_municipal_scholarship_program/publish', sa);
    assert.equal(pub.statusCode, 200, pub.body);
    assert.equal(pub.json().published_version, 1);
    const item = (await call('GET', '/catalog/tulong_municipal_scholarship_program')).json();
    assert.equal(item.formSpec.steps[0].fields[0].key, 'name_of_school');
    assert.equal(item.accepting_requests, true);
    assert.equal((await call('POST', '/staff/services', sa, { kind: 'tulong', definition: example })).json().error.code, 'NAME_TAKEN');
  });

  it('rejects a definition outside the schema (400) and lists publish issues (422)', async () => {
    const bad = await call('POST', '/staff/services', sa, {
      kind: 'dokyu',
      definition: {
        name: 'Bad form',
        group: 'Barangay',
        formSpec: { steps: [{ label: 'X', fields: [{ key: 'a', label: 'A', type: 'slider', required: true }] }] },
      },
    });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().error.code, 'INVALID_DEFINITION');
    const draft = await call('POST', '/staff/services', sa, {
      kind: 'dokyu',
      definition: {
        name: 'Fishing Permit',
        group: 'Business & tax',
        formSpec: {
          steps: [
            { label: 'Boat', fields: [{ key: 'boat_type', label: 'Boat type', type: 'select', required: true, options: ['Banca'] }] },
          ],
        },
      },
    });
    assert.equal(draft.statusCode, 201, draft.body);
    const pub = await call('POST', `/staff/services/${draft.json().key}/publish`, sa);
    assert.equal(pub.statusCode, 422);
    assert.ok(pub.json().error.details.issues.includes('Every "choose" question needs at least two choices.'));
    assert.ok(pub.json().error.details.issues.includes('Say how long processing takes.'));
  });

  it('changing a live service saves the next version; residents see it only after publishing', async () => {
    const saved = await call('PUT', '/staff/services/dokyu_barangay_clearance/draft', sa, { definition: { days: 'Same day' } });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().draft_version, 2);
    assert.equal((await call('GET', '/catalog/dokyu_barangay_clearance')).json().days, '1-2 working days');
    const pub = await call('POST', '/staff/services/dokyu_barangay_clearance/publish', sa);
    assert.equal(pub.json().published_version, 2);
    const item = (await call('GET', '/catalog/dokyu_barangay_clearance')).json();
    assert.equal(item.days, 'Same day');
    assert.equal(item.version, 2);
    const detail = (await call('GET', '/staff/services/dokyu_barangay_clearance', sa)).json();
    assert.deepEqual(
      detail.versions.map((v: { version: number }) => v.version),
      [1, 2],
    );
    assert.equal(
      (await app.deps.store.repo(C.serviceVersions).findOne({ service_key: 'dokyu_barangay_clearance', number: 1 }))!.definition['days'],
      '1-2 working days',
      'version 1 is kept for requests filed with it',
    );
  });

  it('pause / resume / archive / restore follow the portal rules', async () => {
    const paused = await call('POST', '/staff/services/dokyu_indigency/pause', sa);
    assert.equal(paused.json().status, 'Paused');
    const item = (await call('GET', '/catalog/dokyu_indigency')).json();
    assert.equal(item.status, 'Paused');
    assert.equal(item.accepting_requests, false);
    assert.equal(item.closed_reason, 'This is paused for now. Please check again later.');
    assert.equal((await call('POST', '/staff/services/dokyu_indigency/pause', sa)).json().error.code, 'INVALID_SERVICE_STATUS');
    assert.equal((await call('POST', '/staff/services/dokyu_indigency/resume', sa)).json().status, 'Published');
    assert.equal((await call('POST', '/staff/services/dokyu_indigency/archive', sa)).json().status, 'Archived');
    assert.equal((await call('GET', '/catalog/dokyu_indigency')).statusCode, 404);
    assert.equal(
      (await call('PUT', '/staff/services/dokyu_indigency/draft', sa, { definition: { days: 'x' } })).json().error.code,
      'INVALID_SERVICE_STATUS',
    );
    assert.equal((await call('POST', '/staff/services/dokyu_indigency/restore', sa)).json().status, 'Published');
    assert.equal((await call('GET', '/catalog/dokyu_indigency')).statusCode, 200);
  });

  it('a dated window closes the service outside its dates', async () => {
    await call('PUT', '/staff/services/tulong_food/draft', sa, {
      definition: { window: { mode: 'dates', from: '2026-11-01', to: '2026-11-30', slots: null } },
    });
    await call('POST', '/staff/services/tulong_food/publish', sa);
    const item = (await call('GET', '/catalog/tulong_food')).json();
    assert.equal(item.accepting_requests, false);
    assert.equal(item.closed_reason, 'Applications open on 1 Nov 2026.');
  });

  it('staff see and manage only what their access allows', async () => {
    // The catalogue page needs the "Services catalogue" sub function (tawad1 works the request queue only).
    assert.equal((await call('GET', '/staff/services?kind=dokyu', tawad1)).json().error.code, 'NO_ACCESS');
    assert.equal((await call('GET', '/staff/services?kind=tulong', mswdo2)).json().error.code, 'NO_ACCESS');
    const viewer = bearer(await signIn(app, staff('viewer')));
    const list = (await call('GET', '/staff/services?kind=dokyu', viewer)).json();
    assert.equal(list.can_add, false);
    // 21 with the death certificate: its item (Death Certificate copy) is in the vendored nav.ts since portal 7cb5dd9.
    assert.equal(list.items.length, 21, 'drafts are only for their author and the Super Admin');
    assert.ok(list.items.some((i: { key: string }) => i.key === 'dokyu_mcro_death_certificate'));
    assert.ok(list.items.every((i: { can_manage: boolean }) => !i.can_manage));
    const denied = await call('POST', '/staff/services/dokyu_residency/pause', viewer);
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.json().error.message, 'Needs the Approve action on Residency');
    assert.equal(
      (await call('POST', '/staff/services', viewer, { kind: 'dokyu', definition: { name: 'Mine', group: 'Barangay' } })).statusCode,
      403,
    );
  });

  it('publishing sets staff access to exactly the staff step (with Grant)', async () => {
    const created = await call('POST', '/staff/services', sa, {
      kind: 'tulong',
      definition: {
        name: 'Fisherfolk Fuel Subsidy',
        group: 'Livelihood & skills',
        days: '5 working days',
        requirements: ['BFAR registration'],
        staff: [{ personId: 'mswdo2', actions: ['Process', 'Approve'] }],
      },
    });
    const key = created.json().key as string;
    assert.equal(key, 'tulong_fisherfolk_fuel_subsidy');
    assert.equal((await call('POST', `/staff/services/${key}/publish`, sa)).statusCode, 200);
    const profile = await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'mswdo2' });
    let grant = await app.deps.store.repo(C.staffGrants).findOne({ staff_id: profile!.id, tab: 'tulong' });
    assert.deepEqual(grant!.items['Fisherfolk Fuel Subsidy'], ['View', 'Process', 'Approve']);
    assert.ok(grant!.subs.includes('programs') && grant!.subs.includes('applications'));
    // Now mswdo2 opens Programs, may add (Approve on something) and manage Medical AICS and the new program, not Food AICS.
    const t = (await call('GET', '/staff/services?kind=tulong', mswdo2)).json();
    assert.equal(t.can_add, true);
    assert.ok(t.items.some((i: { key: string; can_manage: boolean }) => i.key === key && i.can_manage));
    assert.equal((await call('POST', '/staff/services/tulong_medical/pause', mswdo2)).statusCode, 200);
    assert.equal((await call('POST', '/staff/services/tulong_medical/resume', mswdo2)).statusCode, 200);
    assert.equal((await call('POST', '/staff/services/tulong_food/pause', mswdo2)).statusCode, 404);
    await call('PUT', `/staff/services/${key}/draft`, sa, { definition: { staff: [] } });
    await call('POST', `/staff/services/${key}/publish`, sa);
    grant = await app.deps.store.repo(C.staffGrants).findOne({ staff_id: profile!.id, tab: 'tulong' });
    assert.equal(grant!.items['Fisherfolk Fuel Subsidy'], undefined);
    assert.deepEqual(grant!.items['Medical AICS'], ['View', 'Process', 'Approve'], 'other items untouched');
  });

  it('copy makes a new draft; only drafts and archived services can be deleted', async () => {
    const copy = await call('POST', '/staff/services/dokyu_cedula/copy', sa);
    assert.equal(copy.statusCode, 201, copy.body);
    assert.equal(copy.json().status, 'Draft');
    assert.equal(copy.json().draft.name, 'Cedula (Community Tax Certificate) (copy)');
    assert.equal((await call('DELETE', `/staff/services/${copy.json().key}`, sa)).statusCode, 204);
    assert.equal((await call('DELETE', '/staff/services/dokyu_cedula', sa)).json().error.code, 'INVALID_SERVICE_STATUS');
    const audit = await app.deps.store.repo(C.auditLog).all({ entity_id: 'dokyu_barangay_clearance' });
    assert.deepEqual(audit.map((a) => a.action).sort(), ['service.publish', 'service.save_draft']);
  });
});
