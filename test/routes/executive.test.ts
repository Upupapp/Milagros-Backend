import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn, PERLITA } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';
import { improvementFixture, reportFixture } from '../report-fixtures.ts';
import { compare, exportBytes } from '../../src/modules/executive/service.ts';
import { emptyContent } from '../../src/modules/damage/schemas.ts';
import { LegacyManifest } from '../../src/modules/executive/schemas.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
import { unzip } from '../../src/lib/zip.ts';

describe('BE-S09 frozen reports, privacy and accountable plans', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let clock: ManualClock;
  let sa: Record<string, string>;
  let viewer: Record<string, string>;
  let citizen: Record<string, string>;
  beforeEach(async () => {
    clock = new ManualClock('2026-10-15T00:00:00.000Z');
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    viewer = bearer(await signIn(app, staff('viewer')));
    citizen = bearer(await signIn(app, PERLITA));
  });
  afterEach(() => app.close());
  async function grants(actions: string[], damage = true, scope: 'lgu' | string[] = 'lgu') {
    const r = await call('PUT', '/staff/users/viewer/grants', sa, {
      scope,
      tabs: {
        sakuna: {
          subs: ['reports-and-executive', ...(damage ? ['damage-and-needs'] : [])],
          items: { 'Reports & executive': actions, ...(damage ? { 'Damage & needs': ['View'] } : {}) },
        },
      },
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  async function office(id: string, source = true) {
    const old = await app.deps.store.repo(C.reportAccess).findOne({ person_id: 'viewer' });
    let r = await call('PUT', '/staff/report-office-access/viewer', sa, { expected_version: old?.version ?? 0, office_ids: [id] });
    assert.equal(r.statusCode, 200, r.body);
    if (source) {
      const prior = await app.deps.store.repo(C.damageAccess).findOne({ person_id: 'viewer' });
      r = await call('PUT', '/staff/damage-office-access/viewer', sa, { expected_version: prior?.version ?? 0, office_ids: [id] });
      assert.equal(r.statusCode, 200, r.body);
    }
  }
  it('separates View/Generate/Export and current report/source office and barangay scope', async () => {
    const f = await reportFixture(app, sa);
    const path = `/staff/disaster-reports/${f.report.id}`;
    assert.equal((await call('GET', '/staff/disaster-report-context', sa)).statusCode, 200);
    assert.equal((await call('GET', `${path}/provenance/${f.report.manifest.provenance[0].ref}`, sa)).statusCode, 200);
    assert.equal((await call('GET', path)).statusCode, 401);
    assert.equal((await call('GET', path, citizen)).statusCode, 403);
    assert.equal((await call('GET', path, viewer)).statusCode, 403);
    await grants(['View']);
    assert.equal((await call('GET', path, viewer)).statusCode, 403);
    await office(f.source.office.id);
    assert.equal((await call('GET', path, viewer)).statusCode, 200);
    assert.equal((await call('GET', `${path}/export?format=json`, viewer)).statusCode, 403);
    assert.equal((await call('POST', '/staff/disaster-reports', viewer, { ...f.body, client_uuid: randomUUID() })).statusCode, 403);
    await grants(['View', 'Export reports']);
    assert.equal((await call('GET', `${path}/export?format=json`, viewer)).statusCode, 200);
    await grants(['View', 'Export reports'], false);
    assert.equal((await call('GET', `${path}/export?format=json`, viewer)).statusCode, 403);
    await grants(['View', 'Export reports'], true, ['Bacolod']);
    assert.equal((await call('GET', path, viewer)).statusCode, 403);
  });
  it('allows only explicitly unavailable source projection when Generate is granted without source access', async () => {
    const f = await reportFixture(app, sa);
    await grants(['View', 'Generate reports', 'Export reports'], false);
    await office(f.source.office.id, false);
    const r = await call('POST', '/staff/disaster-reports', viewer, { ...f.body, client_uuid: randomUUID() });
    assert.equal(r.statusCode, 201, r.body);
    assert.equal(r.json().manifest.provenance.length, 0);
    assert.ok(
      r
        .json()
        .manifest.metrics.every(
          (m: { value: null; qualification: string }) => m.value === null && m.qualification.includes('access unavailable'),
        ),
    );
    assert.equal((await call('GET', `/staff/disaster-reports/${r.json().id}/export?format=json`, viewer)).statusCode, 200);
  });
  it('freezes exact JSON/CSV, preserves unknown values and never incorporates later source mutations', async () => {
    const f = await reportFixture(app, sa);
    const path = `/staff/disaster-reports/${f.report.id}`;
    const json = await call('GET', `${path}/export?format=json`, sa);
    assert.equal(json.statusCode, 200, json.body);
    assert.deepEqual(json.json(), f.report);
    assert.equal(createHash('sha256').update(JSON.stringify(f.report.manifest)).digest('hex'), f.report.manifest_sha256);
    const csv = await call('GET', `${path}/export?format=csv`, sa);
    assert.equal(csv.statusCode, 200, csv.body);
    assert.ok(csv.body.includes(f.report.manifest_sha256));
    // Owner, 16 Dec 2026: the spreadsheet is for people. Names, Philippine time and plain notes; no ids or system wording.
    const params = f.report.manifest.params;
    for (const id of [...params.office_ids, ...params.barangay_ids]) assert.ok(!csv.body.includes(id), 'an id in the spreadsheet');
    const [office] = await app.deps.store.repo(C.offices).find({ in: { id: params.office_ids } });
    const [barangay] = await app.deps.store.repo(C.barangays).find({ in: { id: params.barangay_ids } });
    assert.ok(csv.body.includes(office!.name));
    assert.ok(csv.body.includes(barangay!.name));
    assert.ok(csv.body.includes('Times,Philippine time'));
    assert.ok(csv.body.includes('No data'));
    assert.doesNotMatch(csv.body, /\d{4}-\d{2}-\d{2}T|S0\d|atomic|implementation/);
    assert.ok(f.report.manifest.metrics.every((m: { value: string | null }) => m.value === null));
    // Section 32 (Kim, 18 Dec 2026): the Excel button downloads a real workbook in the portal's greens.
    const xlsx = await call('GET', `${path}/export?format=xlsx`, sa);
    assert.equal(xlsx.statusCode, 200, xlsx.body);
    assert.equal(xlsx.headers['content-type'], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.match(String(xlsx.headers['content-disposition']), /disaster-report.*\.xlsx"/);
    const book = unzip(xlsx.rawPayload);
    const workbook = book.get('xl/workbook.xml')!.toString('utf8');
    assert.match(workbook, /name="Figures"/);
    assert.match(workbook, /name="About this report"/);
    const figures = book.get('xl/worksheets/sheet1.xml')!.toString('utf8');
    for (const id of [...params.office_ids, ...params.barangay_ids]) assert.ok(!figures.includes(id), 'an id on the Figures sheet');
    // The office is any of the 24, and one has an "&" in its name, which the sheet's XML writes as &amp;.
    assert.ok(figures.includes(office!.name.replace(/&/g, '&amp;')));
    assert.match(figures, /<c r="C\d+" s="(10|17)" t="inlineStr"><is><t xml:space="preserve">No data</, 'No data is grey');
    assert.doesNotMatch(figures, /<f>/, 'no formulas');
    const about = book.get(`xl/worksheets/sheet${(workbook.match(/<sheet /g) ?? []).length}.xml`)!.toString('utf8');
    assert.ok(about.includes(f.report.manifest_sha256));
    assert.match(book.get('xl/styles.xml')!.toString('utf8'), /FF347800/);
    const changed = await call('POST', `${f.source.path}/correction`, sa, {
      client_uuid: randomUUID(),
      expected_version: f.source.b.assessment.version,
      source: 'Synthetic late correction',
      reason: 'Recheck observations',
    });
    assert.equal(changed.statusCode, 200, changed.body);
    assert.equal((await call('GET', `${path}/export?format=json`, sa)).body, json.body);
    assert.equal((await call('GET', `${path}/export?format=csv`, sa)).body, csv.body);
    const library = await call(
      'GET',
      `/staff/disaster-reports?event_id=${f.body.event_id}&office_ids=${f.body.office_ids}&barangay_ids=${f.body.barangay_ids}&limit=1`,
      sa,
    );
    assert.equal(library.statusCode, 200, library.body);
    assert.deepEqual(library.json().items, [f.report]);
  });
  it('handles stable generate retries, conflict payloads, PHT limits and unsupported dependencies honestly', async () => {
    const f = await reportFixture(app, sa);
    const retry = await call('POST', '/staff/disaster-reports', sa, f.body);
    assert.equal(retry.statusCode, 201, retry.body);
    assert.equal(retry.json().id, f.report.id);
    assert.equal((await call('POST', '/staff/disaster-reports', sa, { ...f.body, kind: 'executive' })).statusCode, 409);
    for (const patch of [
      { through: '2026-10-15T00:01:00Z' },
      { cutoff: '2026-10-15T00:01:00Z' },
      { from: '2026-10-16T00:00:00Z' },
      { barangay_ids: [randomUUID()] },
      { office_ids: [] },
      { private_note: 'No extra fields accepted' },
    ]) {
      const r = await call('POST', '/staff/disaster-reports', sa, { ...f.body, client_uuid: randomUUID(), ...patch });
      assert.ok([400, 404].includes(r.statusCode), r.body);
    }
    // 25 Dec 2026: each mistake in the period has its own answer, and names the date to correct.
    for (const [patch, code, field] of [
      [{ from: '2026-10-15T00:00:00Z', through: '2026-10-14T00:00:00Z' }, 'REPORT_PERIOD_REVERSED', 'through'],
      [{ from: '2030-01-01T00:00:00Z', through: '2030-01-02T00:00:00Z' }, 'REPORT_PERIOD_IN_FUTURE', 'from'],
      [{ through: '2030-01-01T00:00:00Z' }, 'REPORT_PERIOD_IN_FUTURE', 'through'],
      [{ cutoff: '2030-01-01T00:00:00Z' }, 'INVALID_REPORT_PERIOD', 'cutoff'],
      [{ from: '2025-01-01T00:00:00Z' }, 'INVALID_REPORT_PERIOD', 'from'],
    ] as const) {
      const refused = await call('POST', '/staff/disaster-reports', sa, { ...f.body, client_uuid: randomUUID(), ...patch });
      assert.equal(refused.statusCode, 400, refused.body);
      assert.equal(refused.json().error.code, code, JSON.stringify(patch));
      assert.equal(refused.json().error.details.field, field);
    }
    const r = await call('POST', '/staff/disaster-reports', sa, { ...f.body, client_uuid: randomUUID(), kind: 'executive' });
    assert.equal(r.statusCode, 201, r.body);
    const m = r.json().manifest;
    for (const domain of ['situation', 'vulnerability', 'evacuation', 'relief'])
      assert.ok(m.dependencies.some((d: { domain: string }) => d.domain === domain));
    assert.ok(
      m.metrics
        .filter((m: { domain: string }) => m.domain !== 'damage')
        .every((m: { value: null; validation: string }) => m.value === null && m.validation === 'Unknown'),
    );
  });
  it('selects cutoff-known immutable revisions; later correction never silently backdates current values', async () => {
    const f = await reportFixture(app, sa);
    clock.set('2026-10-15T00:10:00.000Z');
    const changed = await call('POST', `${f.source.path}/correction`, sa, {
      client_uuid: randomUUID(),
      expected_version: f.source.b.assessment.version,
      source: 'Late observation correction',
      reason: 'Synthetic recheck',
    });
    assert.equal(changed.statusCode, 200, changed.body);
    const r = await call('POST', '/staff/disaster-reports', sa, {
      ...f.body,
      client_uuid: randomUUID(),
      from: '2026-10-15T00:01:00+00:00',
      through: '2026-10-15T00:05:00+00:00',
      cutoff: '2026-10-15T00:06:00+00:00',
    });
    assert.equal(r.statusCode, 201, r.body);
    const m = r.json().manifest;
    assert.equal(m.cutoff_mode, 'historical_known_at');
    assert.equal(m.provenance[0].revision, f.source.b.assessment.version);
    assert.equal(m.provenance[0].recorded_status, 'validated');
    assert.ok(m.metrics.every((x: { validation: string }) => x.validation !== 'Validated'));
    assert.ok(m.dependencies.some((d: { reason: string }) => d.reason.includes('Historical currentness')));
  });
  it('withholds ambiguous historical heads instead of choosing a plausible value', async () => {
    const f = await reportFixture(app, sa);
    const snapshot = { ...f.source.b.assessment, data: { ...f.source.b.assessment.data, families: 9 } };
    await app.deps.store.repo(C.damageHistory).insert({
      assessment_id: snapshot.id,
      action: 'synthetic ambiguous fixture',
      actor_user_id: 'synthetic',
      acting_person_id: 'sa',
      occurred_at: clock.now().toISOString(),
      recorded_at: clock.now().toISOString(),
      source: 'Synthetic',
      snapshot,
    });
    const r = await call('POST', '/staff/disaster-reports', sa, {
      ...f.body,
      client_uuid: randomUUID(),
      cutoff: clock.now().toISOString(),
    });
    assert.equal(r.statusCode, 201, r.body);
    assert.equal(r.json().manifest.provenance.length, 0);
    assert.ok(r.json().manifest.dependencies.some((d: { reason: string }) => d.reason.includes('Ambiguous')));
  });
  it('requires evidenced accountable plans, separate completion, retained conflicts and edit/revert reopening', async () => {
    const f = await improvementFixture(app, sa);
    const path = `/staff/report-improvements/${f.improvement.id}`;
    assert.equal((await call('GET', path, sa)).statusCode, 200);
    const otherRole = (await app.deps.store.repo(C.roles).find({ limit: 500 })).find((role) => role.office !== f.source.office.name)!;
    const wrongOwner = await call('PATCH', path, sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      plan: { ...f.plan, owner_role_id: otherRole.id },
    });
    assert.equal(wrongOwner.statusCode, 400, wrongOwner.body);
    let r = await call('POST', `${path}/close`, sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      evidence: 'Measured synthetic success',
      attested: false,
    });
    assert.equal(r.statusCode, 400, r.body);
    const close = { client_uuid: randomUUID(), expected_version: 1, evidence: 'Measured synthetic success', attested: true };
    r = await call('POST', `${path}/close`, sa, close);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().stage, 'completed');
    assert.deepEqual((await call('POST', `${path}/close`, sa, close)).json(), r.json());
    const save = {
      client_uuid: randomUUID(),
      expected_version: r.json().version,
      plan: { ...f.plan, success_measure: 'Revised measurable outcome' },
    };
    r = await call('PATCH', path, sa, save);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().stage, 'in_progress');
    assert.equal(r.json().completed_at, null);
    assert.equal(r.json().completion, '');
    assert.equal((await call('PATCH', path, sa, { ...save, client_uuid: randomUUID() })).statusCode, 409);
    r = await call('PATCH', path, sa, { client_uuid: randomUUID(), expected_version: r.json().version, plan: f.plan });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().stage, 'in_progress');
    const history = async () => (await call('GET', `${path}/history`, sa)).json().items as { id: string; by_name: string }[];
    assert.deepEqual(
      (await history()).map((h) => h.by_name),
      ['Super Admin', 'Super Admin', 'Super Admin', 'Super Admin'],
      'live test F4.20: each entry names who made it',
    );
    // A change made while viewing as someone names the signed-in person first, as the audit log does; a removed account has no name.
    const rows = app.deps.store.repo(C.improvementHistory);
    const viewer = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
    const [first, second] = await history();
    await rows.update(first!.id, { acting_person_id: 'viewer' }, 1);
    await rows.update(second!.id, { actor_user_id: randomUUID(), acting_person_id: 'nobody' }, 1);
    assert.deepEqual(
      (await history()).slice(0, 2).map((h) => h.by_name),
      [`Super Admin (viewing as ${viewer.display_name})`, 'Unknown staff'],
    );
    const generated = await call('POST', '/staff/disaster-reports', sa, { ...f.body, client_uuid: randomUUID(), kind: 'afteraction' });
    assert.equal(generated.statusCode, 201, generated.body);
    const exported = await call('GET', `/staff/disaster-reports/${generated.json().id}/export?format=json`, sa);
    assert.ok(exported.json().manifest.improvements.length === 1);
    assert.ok(!exported.body.includes(f.plan.finding));
    assert.ok(!exported.body.includes(f.plan.evidence));
    assert.ok(!exported.body.includes(f.plan.success_measure));
    assert.ok(!exported.body.includes(f.plan.owner_role_id));
  });
  it('a deleted role isn’t offered or taken as in charge; a plan that has it already can be changed and closed (26 Dec 2026)', async () => {
    const f = await improvementFixture(app, sa);
    const path = `/staff/report-improvements/${f.improvement.id}`;
    const repo = app.deps.store.repo(C.roles);
    const offered = async () =>
      (await call('GET', '/staff/disaster-report-context', sa)).json().roles.some((r: { id: string }) => r.id === f.plan.owner_role_id);
    assert.equal(await offered(), true);
    await repo.update(f.plan.owner_role_id, { deleted_at: app.deps.clock.now().toISOString() });
    assert.equal(await offered(), false);
    const anew = await call('POST', '/staff/report-improvements', sa, { ...f.createBody, client_uuid: randomUUID() });
    assert.equal(anew.statusCode, 400, anew.body);
    assert.equal(anew.json().error.code, 'INVALID_ACCOUNTABLE_ROLE');
    const saved = await call('PATCH', path, sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      plan: { ...f.plan, success_measure: 'Two exercises recorded' },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    // The row itself is gone (a role made here), or it belongs to another office now: the plan can still be closed.
    await repo.delete(f.plan.owner_role_id);
    const closed = await call('POST', `${path}/close`, sa, {
      client_uuid: randomUUID(),
      expected_version: saved.json().version,
      evidence: 'Measured synthetic success',
      attested: true,
    });
    assert.equal(closed.statusCode, 200, closed.body);
    assert.equal(closed.json().stage, 'completed');
  });
  it('enforces projection allowlists and whitespace-prefixed CSV formula safety', async () => {
    const f = await reportFixture(app, sa);
    const row = await app.deps.store.repo(C.disasterReports).require(f.report.id);
    const original = LegacyManifest.parse(row.manifest);
    const unsafe = {
      ...row,
      manifest: {
        ...original,
        event_name: '  =HYPERLINK("synthetic")',
        private_contact: 'never export this',
        metrics: original.metrics.map((m) => ({ ...m, medical_note: 'never export medical notes' })),
      },
    };
    const json = exportBytes(unsafe, 'json').toString();
    assert.ok(!json.includes('never export'));
    const csv = exportBytes(unsafe, 'csv').toString();
    assert.ok(csv.includes("'  =HYPERLINK"));
    assert.ok(!csv.includes('never export'));
  });
  it('compares compatible exact units/status/coverage only and withholds unknown or negative-money ambiguity', async () => {
    const f = await reportFixture(app, sa);
    const r = await call('POST', '/staff/disaster-reports', sa, { ...f.body, client_uuid: randomUUID() });
    assert.equal(r.statusCode, 201, r.body);
    let compared = await call('GET', `/staff/disaster-reports/${f.report.id}/compare/${r.json().id}`, sa);
    assert.equal(compared.statusCode, 200, compared.body);
    assert.equal(compared.json().compatible, true);
    assert.ok(compared.json().rows.every((v: { delta: null }) => v.delta === null));
    const other = await call('POST', '/staff/disaster-reports', sa, { ...f.body, client_uuid: randomUUID(), kind: 'executive' });
    compared = await call('GET', `/staff/disaster-reports/${f.report.id}/compare/${other.json().id}`, sa);
    assert.equal(compared.json().compatible, false);
  });
  it('preserves known zero, precise PHP and negative comparison deltas without incompatible unit sums', async () => {
    const f = await reportFixture(app, sa, {
      families: 0,
      people: 2,
      categories: emptyContent().categories.map((c) =>
        c.kind === 'housing'
          ? { ...c, estimate_php: '999999999999.99', description: 'Synthetic housing loss', source: 'Synthetic recorded estimate' }
          : c,
      ),
    });
    const m = f.report.manifest.metrics;
    assert.equal(m.find((v: { metric: string }) => v.metric === 'families').value, '0');
    assert.equal(m.find((v: { metric: string }) => v.metric === 'people').value, '2');
    assert.equal(m.find((v: { metric: string }) => v.metric === 'housing').value, '999999999999.99');
    const row = await app.deps.store.repo(C.disasterReports).require(f.report.id);
    const previous = structuredClone(row),
      current = structuredClone(row);
    previous.manifest.metrics.find((v) => v.metric === 'housing')!.value = '20.02';
    current.manifest.metrics.find((v) => v.metric === 'housing')!.value = '10.01';
    const result = compare(current, previous);
    assert.equal(result.rows.find((v) => v.metric === 'housing')!.delta, '-10.01');
    current.manifest.metrics.find((v) => v.metric === 'housing')!.unit = 'units';
    assert.equal(compare(current, previous).rows.find((v) => v.metric === 'housing')!.delta, null);
  });
  it('live test S7-DATA-2 (25 Dec 2026): the Damage & needs report carries the needs, added up only for the same need and unit', async () => {
    const need = (description: string, quantity: string | null, unit: string) => ({
      description,
      quantity,
      unit,
      owner_person_id: 'sa',
      proposed_resource_ref: null,
    });
    // Water for households (live test S1/S7 data note: the unit list had no "households").
    const f = await reportFixture(app, sa, {
      needs: [
        need('Drinking water', '26', 'households'),
        need('  drinking   WATER ', '4', 'households'),
        need('Drinking water', '50.5', 'litres'),
        need('Rice | corn', '5', 'kg'),
        need('Tarpaulins', null, 'units'),
      ],
    } as never);
    const m = LegacyManifest.parse(f.report.manifest).metrics.filter((v) => v.metric.startsWith('need:'));
    assert.deepEqual(
      m.map((v) => [v.label, v.unit, v.value, v.known, v.unknown]),
      [
        ['Need: Drinking water', 'households', '30', 2, 0],
        ['Need: Drinking water', 'litres', '50.50', 1, 0],
        ['Need: Rice | corn', 'kg', '5', 1, 0],
        ['Need: Tarpaulins', 'units', null, 0, 1],
      ],
    );
    assert.equal(m[2]!.metric, 'need:rice | corn', 'the whole need, even with a | in its words');
    assert.ok(m.every((v) => v.domain === 'damage' && v.coverage.length === 1));
    const csv = await call('GET', `/staff/disaster-reports/${f.report.id}/export?format=csv`, sa);
    assert.equal(csv.statusCode, 200, csv.body);
    assert.ok(csv.body.includes('Need: Drinking water'), 'the spreadsheet lists the need');
    assert.ok(csv.body.includes('The needs written on the damage reports.'), 'with a plain note');
  });
  it('bounds excessive known history honestly and freezes minimal improvement revisions known by cutoff', async () => {
    const f = await improvementFixture(app, sa);
    const at = clock.now().toISOString();
    await app.deps.store.run(async (tx) => {
      for (let n = 0; n < 100; n++)
        await tx.repo(C.damageHistory).insert({
          assessment_id: f.source.b.assessment.id,
          action: 'Synthetic volume fixture',
          actor_user_id: 'synthetic',
          acting_person_id: 'sa',
          occurred_at: at,
          recorded_at: at,
          source: 'Synthetic',
          snapshot: f.source.b.assessment,
        });
    });
    clock.set('2026-10-15T00:10:00.000Z');
    const changed = await call('POST', `/staff/report-improvements/${f.improvement.id}/close`, sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      evidence: 'Late completion',
      attested: true,
    });
    assert.equal(changed.statusCode, 200, changed.body);
    const r = await call('POST', '/staff/disaster-reports', sa, {
      ...f.body,
      client_uuid: randomUUID(),
      kind: 'afteraction',
      through: '2026-10-15T00:05:00Z',
      cutoff: '2026-10-15T00:06:00Z',
    });
    assert.equal(r.statusCode, 201, r.body);
    assert.ok(r.json().manifest.dependencies.some((d: { reason: string }) => d.reason.includes('exceeds100 known')));
    assert.equal(r.json().manifest.provenance.length, 0);
    assert.equal(r.json().manifest.improvements[0].stage, 'open');
    assert.equal(r.json().manifest.improvements[0].version, 1);
  });
  it('keeps generation, export and paginated library bounded at representative snapshot volume', async () => {
    const f = await reportFixture(app, sa);
    const row = await app.deps.store.repo(C.disasterReports).require(f.report.id);
    await app.deps.store.run(async (tx) => {
      for (let n = 0; n < 1000; n++) {
        const { id: _id, version: _v, created_at: _c, updated_at: _u, ...data } = row;
        await tx.repo(C.disasterReports).insert({ ...data, client_uuid: randomUUID() });
      }
    });
    const start = performance.now();
    const r = await call(
      'GET',
      `/staff/disaster-reports?event_id=${f.body.event_id}&office_ids=${f.body.office_ids}&barangay_ids=${f.body.barangay_ids}&limit=10`,
      sa,
    );
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().items.length, 10);
    assert.ok(r.json().next_cursor);
    const duration = performance.now() - start;
    assert.ok(duration < 10000, `Local indexed library took ${duration}ms`);
    assert.ok(exportBytes(row, 'json').length < 1024 * 1024);
  });
  it('persists exact report/export and working history through a fresh process with local adapters', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'milagros-s09-'));
    await app.close();
    try {
      app = await buildDemoApp(
        { DATA_ADAPTER: 'file', DATA_DIR: join(dir, 'data'), STORAGE: 'local', UPLOADS_DIR: join(dir, 'uploads') },
        { clock },
      );
      sa = bearer(await signIn(app, staff('sa')));
      const f = await improvementFixture(app, sa);
      const row = await app.deps.store.repo(C.disasterReports).require(f.report.id);
      const sha = createHash('sha256').update(exportBytes(row, 'json')).digest('hex');
      await app.close();
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `
        import {buildDemoApp,bearer,signIn} from './test/helpers.ts';import {ManualClock} from './src/ports/clock.ts';import {createHash} from 'node:crypto';
        const app=await buildDemoApp({DATA_ADAPTER:'file',DATA_DIR:process.env.S09_DATA,STORAGE:'local',UPLOADS_DIR:process.env.S09_UPLOADS},{clock:new ManualClock('2026-10-15T00:00:00Z')});
        try {const h=bearer(await signIn(app,'sa@milagros-admin.test'));const get=async p=>{const r=await app.inject({method:'GET',url:'/api/v1'+p,headers:h});if(r.statusCode!==200)throw new Error(r.body);return r;};
        const report=(await get('/staff/disaster-reports/'+process.env.S09_REPORT)).json();const bytes=(await get('/staff/disaster-reports/'+process.env.S09_REPORT+'/export?format=json')).rawPayload;const history=(await get('/staff/report-improvements/'+process.env.S09_PLAN+'/history')).json();
        console.log(JSON.stringify({report,sha:createHash('sha256').update(bytes).digest('hex'),history:history.items.length}));}finally{await app.close();}
      `,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            S09_DATA: join(dir, 'data'),
            S09_UPLOADS: join(dir, 'uploads'),
            S09_REPORT: f.report.id,
            S09_PLAN: f.improvement.id,
          },
          timeout: CHILD_TIMEOUT_MS,
        },
      );
      assert.equal(result.status, 0, result.stderr);
      const actual = JSON.parse(result.stdout);
      assert.deepEqual(actual.report, f.report);
      assert.equal(actual.sha, sha);
      assert.equal(actual.history, 1);
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
