// Sakuna v2 §4: .xlsx and .pdf exports with the page's filters, permission and scope; audited; never truncated.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { unzip } from '../../src/lib/zip.ts';
import { xlsx } from '../../src/lib/xlsx.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';
import { commandFixture } from '../command-fixtures.ts';
import { alertFixture } from '../alert-fixtures.ts';
import { machineWords, pdfTextOf, workbookText } from '../file-text.ts';
import { DISASTER_HIDDEN, disasterNames, filterWords, standing } from '../../src/modules/sakuna-insights/words.ts';

describe('Sakuna exports (Sakuna v2 §4)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  beforeEach(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  afterEach(() => app.close());
  const download = async (path: string, h: H) => app.inject({ method: 'GET', url: `/api/v1${path}`, headers: h });
  const sheetOf = (body: Buffer) => unzip(body).get('xl/worksheets/sheet1.xml')!.toString('utf8');

  it('the xlsx writer makes text inline (never a formula), dates real, and a frozen, filtered, landscape header', () => {
    const book = unzip(
      xlsx({
        sheet: 'Test',
        title: 'TEST title',
        meta: ['line'],
        columns: [
          { header: 'A', width: 10 },
          { header: 'B', width: 10 },
        ],
        rows: [['=HYPERLINK("x")', { datetime: '2026-11-09T00:00:00Z' }]],
      }),
    );
    const sheet = book.get('xl/worksheets/sheet1.xml')!.toString('utf8');
    assert.match(sheet, /t="inlineStr"><is><t xml:space="preserve">=HYPERLINK\(&quot;x&quot;\)<\/t>/);
    assert.ok(!sheet.includes('<f>'));
    assert.match(sheet, /s="6"><v>46335\.333/);
    assert.match(sheet, /state="frozen"/);
    assert.match(sheet, /<autoFilter ref="A4:B5"\/>/);
    assert.match(sheet, /orientation="landscape"/);
    assert.match(book.get('xl/workbook.xml')!.toString('utf8'), /_xlnm.Print_Titles/);
  });

  it('exports the incident register with the same filters and scope, audited, without personal fields by default', async () => {
    const f = await commandFixture(app, sa);
    await call('POST', '/citizen/incidents', f.citizen, {
      client_uuid: randomUUID(),
      type: 'fire',
      description: 'Synthetic legacy report for export',
    });
    const x = await download('/staff/sakuna-exports/incident-register?format=xlsx&source=resident&q=Synthetic', sa);
    assert.equal(x.statusCode, 200, x.body);
    assert.equal(x.headers['content-type'], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.match(String(x.headers['content-disposition']), /milagros-sakuna-incident-register-\d{4}-\d{2}-\d{2}\.xlsx/);
    const reg = (await call('GET', '/staff/incident-register?source=resident&q=Synthetic&limit=100', sa)).json();
    assert.equal(x.headers['x-export-rows'], String(reg.items.length));
    const sheet = sheetOf(x.rawPayload);
    assert.ok(sheet.includes(f.bundle.incident.ref));
    assert.ok(!sheet.includes('Reporter name'));
    assert.ok(!sheet.includes('Synthetic incident exercise; no real emergency'), 'no description');
    const audit = await app.deps.store.repo(C.auditLog).find({ where: { action: 'sakuna.export' } });
    assert.equal(audit.length, 1);
    const after = audit[0]!.after as { dataset: string; format: string; rows: number; filters: { q?: string; q_length: number } };
    assert.equal(after.dataset, 'incident-register');
    assert.equal(after.filters.q, undefined, 'search text not audited');
    assert.equal(after.filters.q_length, 9);
    const pdf = await download('/staff/sakuna-exports/incident-register?format=pdf', sa);
    assert.equal(pdf.statusCode, 200);
    assert.equal(pdf.headers['content-type'], 'application/pdf');
    assert.equal(pdf.rawPayload.subarray(0, 5).toString(), '%PDF-');
    app.config.SAKUNA_EXPORT_PERSONAL = 'on';
    assert.ok(sheetOf((await download('/staff/sakuna-exports/incident-register?format=xlsx', sa)).rawPayload).includes('Reporter name'));
  });

  it("needs Export reports on the page's sub for records, View only for analytics, and the actual actor", async () => {
    const auditor = bearer(await signIn(app, staff('viewer')));
    const r = await download('/staff/sakuna-exports/incident-register?format=xlsx', auditor);
    assert.equal(r.statusCode, 403);
    assert.equal(JSON.parse(r.body).error.code, 'EXPORT_NOT_GRANTED');
    const a = await download('/staff/sakuna-exports/incident-analytics?format=xlsx', auditor);
    assert.equal(a.statusCode, 200, a.body);
    assert.ok(
      sheetOf(a.rawPayload).includes('Not available to you: no access to this page'),
      'the denied command block is shown in words, not as zero',
    );
    // Synthetic grant in this throwaway backend only (Q-17 / Q-01).
    assert.equal(
      (
        await call('PUT', '/staff/users/viewer/grants', sa, {
          scope: 'lgu',
          tabs: { sakuna: { subs: ['incident-reports'], items: { 'Incident reports': ['View', 'Export reports'] } } },
        })
      ).statusCode,
      200,
    );
    const granted = bearer(await signIn(app, staff('viewer')));
    const ok = await download('/staff/sakuna-exports/incident-register?format=xlsx', granted);
    assert.equal(ok.statusCode, 200, ok.body);
    assert.ok(
      sheetOf(ok.rawPayload).includes('Not included: App and staff reports (Command &amp; response)'),
      'the store they cannot export is named',
    );
    const viewAs = await download('/staff/sakuna-exports/incident-analytics?format=pdf', { ...sa, 'x-view-as': 'viewer' });
    assert.equal(viewAs.statusCode, 403);
  });

  it("exports centres and advisories, and analytics as figures with each block's status", async () => {
    for (const d of ['evacuation-centres', 'advisories', 'centre-analytics', 'advisory-analytics', 'incident-analytics']) {
      for (const format of ['xlsx', 'pdf']) {
        const r = await download(`/staff/sakuna-exports/${d}?format=${format}`, sa);
        assert.equal(r.statusCode, 200, `${d} ${format}: ${r.body}`);
      }
    }
    // Filters print a barangay by its name (QA m4), without its id (edge check P1, 25 Dec 2026).
    const tawad = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!;
    const byBarangay = sheetOf(
      (await download(`/staff/sakuna-exports/incident-analytics?format=xlsx&barangay_id=${tawad.id}`, sa)).rawPayload,
    );
    assert.ok(byBarangay.includes('Filters: Barangay: Tawad'), 'barangay name in the header');
    assert.ok(!byBarangay.includes(tawad.id));
    // E2E1-14: analytics workbooks use readable names; no ids.
    await commandFixture(app, sa);
    const analytics = sheetOf((await download('/staff/sakuna-exports/incident-analytics?format=xlsx', sa)).rawPayload);
    assert.ok(analytics.includes('App and staff reports (Command &amp; response)'));
    assert.ok(analytics.includes('By phase · Received'), 'edge check P1: every phase reads as words');
    assert.ok(analytics.includes('By phase · Closure review'), 'QA9-03: a phase key reads as words');
    assert.ok(
      analytics.includes('By source · Resident app') && analytics.includes('By reviewed severity · Not triaged yet'),
      'own keys read as words',
    );
    assert.ok(!/resident_app|not_triaged|legacy_adopted/.test(analytics));
    assert.match(analytics, /By barangay: [A-Z][a-z]+/);
    assert.ok(analytics.includes('Time to first validation · Median (minutes)'));
    assert.ok(!/by_phase|barangay_id|median_minutes|server_recorded_at/.test(analytics), 'no machine keys');
    assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.test(analytics.replace(/<dc:[^>]*>/g, '')), 'no ids');
    const centreFigures = sheetOf((await download('/staff/sakuna-exports/centre-analytics?format=xlsx', sa)).rawPayload);
    assert.ok(centreFigures.includes('Typed-in occupancy (not admissions): Poblacion East Covered Court · Capacity'));
    assert.ok(!centreFigures.includes('reported_manual_not_admissions'));
    // Owner, 1 Dec 2026: the Super Admin reads every managed centre's occupancy without an assignment, said in words.
    assert.ok(!centreFigures.includes('no readiness center is assigned to you'));
    assert.ok(centreFigures.includes('Every managed center (whole-LGU access)'));
    assert.ok(!centreFigures.includes('lgu_wide'));
    const advisoryFigures = sheetOf((await download('/staff/sakuna-exports/advisory-analytics?format=xlsx', sa)).rawPayload);
    assert.ok(!/by_level|notices_addressed|by_audience/.test(advisoryFigures), 'notes use readable words');
    const centres = sheetOf((await download('/staff/sakuna-exports/evacuation-centres?format=xlsx', sa)).rawPayload);
    assert.ok(centres.includes('Typed in by staff'));
    assert.equal((await download('/staff/sakuna-exports/nope?format=xlsx', sa)).statusCode, 400);
    assert.equal((await download('/staff/sakuna-exports/advisories?format=csv', sa)).statusCode, 400);
    assert.equal(
      (await download('/staff/sakuna-exports/incident-register?format=xlsx&from=2026-02-31', sa)).statusCode,
      400,
      'not a real date',
    );
    const ad = sheetOf((await download('/staff/sakuna-exports/advisories?format=xlsx', sa)).rawPayload);
    assert.ok(ad.includes('Included: advisories; older advisories'), 'each advisory source is named');
  });

  // Edge checks P1 and P4 (25 Dec 2026): the files are official papers. No id and no code in any of them, in either
  // format, with every filter in words and the disaster by its name and dates.
  const both = async (path: string) => {
    const [x, p] = [await download(`${path}format=xlsx`, sa), await download(`${path}format=pdf`, sa)];
    assert.deepEqual([x.statusCode, p.statusCode], [200, 200], x.body);
    const [sheet, pdf] = [workbookText(x.rawPayload), pdfTextOf(p.rawPayload)];
    assert.deepEqual(machineWords(sheet), [], `${path} workbook`);
    assert.deepEqual(machineWords(pdf), [], `${path} PDF`);
    // A long line wraps in the PDF, so it is compared without its line breaks.
    return { sheet, pdf: pdf.replace(/\n/g, ' ') };
  };
  const disaster = async (body: object = {}) => {
    const r = await call('POST', '/staff/disasters', sa, {
      client_uuid: randomUUID(),
      name: 'Sample typhoon',
      hazard: 'typhoon',
      level: 'signal_3',
      state: 'active',
      started_on: '2026-09-22',
      source: 'Sample bulletin',
      ...body,
    });
    assert.equal(r.statusCode, 201, r.body);
    return r.json() as { id: string; version: number };
  };

  it('the incident register names the disaster with its dates and says every status, kind and filter in words', async () => {
    const event = await disaster();
    const f = await commandFixture(app, sa, 'closure_review', { type: 'medical' });
    const linked = await call('POST', `${f.path}/disaster`, sa, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      event_id: event.id,
    });
    assert.equal(linked.statusCode, 200, linked.body);
    const all = await both('/staff/sakuna-exports/incident-register?');
    for (const word of ['Command & response', 'Medical emergency', 'High', 'Closure review', 'Resident (app)'])
      assert.ok(all.sheet.split('\n').includes(word), word);
    assert.ok(all.sheet.includes('Sample typhoon (since 22 Sep 2026)'), 'the row names its disaster');
    assert.ok(all.sheet.includes('Filters: none. Dates: '));
    const barangay = f.bundle.incident.barangay as string;
    const query = `event_id=${event.id}&phase=closure_review&open_only=true&source=resident&type=medical&q=Synthetic&barangay_id=${f.bundle.incident.barangay_id}`;
    const one = await both(`/staff/sakuna-exports/incident-register?${query}&`);
    const filters =
      `Filters: Barangay: ${barangay}; Source: Residents (app); Type: Medical emergency; Phase: Closure review; ` +
      'Open reports only; Search words were used (not printed here). Dates: all';
    assert.ok(one.sheet.includes('Disaster: Sample typhoon (since 22 Sep 2026)\n'), one.sheet.slice(0, 600));
    assert.ok(one.sheet.includes(filters), one.sheet.slice(0, 600));
    assert.ok(one.pdf.includes('Disaster: Sample typhoon (since 22 Sep 2026)'));
    assert.ok(one.pdf.includes('Open reports only'));
    // The audit row keeps the exact filters, as before.
    const audit = await app.deps.store.repo(C.auditLog).find({ where: { action: 'sakuna.export' } });
    assert.ok(audit.some((a) => (a.after as { filters: { event_id?: string } }).filters.event_id === event.id));
    const ended = await call('PATCH', `/staff/disasters/${event.id}`, sa, {
      expected_version: event.version,
      state: 'completed',
      ended_on: '2026-09-25',
    });
    assert.equal(ended.statusCode, 200, ended.body);
    const after = await both(`/staff/sakuna-exports/incident-register?event_id=${event.id}&`);
    assert.ok(after.sheet.includes('Disaster: Sample typhoon (22–25 Sep 2026)\n'));
    assert.ok(after.sheet.includes('Filters: no others. Dates: all'));
    const none = await both('/staff/sakuna-exports/incident-register?event_id=none&');
    assert.ok(none.sheet.includes('Disaster: reports not linked to a disaster\n'));
  });

  it('the analytics, center and advisory files hold no id and no code either', async () => {
    const event = await disaster();
    const f = await commandFixture(app, sa, 'closed', { type: 'road', reported_urgency: 'unknown' });
    const linked = await commandFixture(app, sa, 'dispatched');
    const r = await call('POST', `${linked.path}/disaster`, sa, {
      client_uuid: randomUUID(),
      expected_version: linked.bundle.incident.version,
      event_id: event.id,
    });
    assert.equal(r.statusCode, 200, r.body);
    await alertFixture(app, sa, 'Draft');
    await alertFixture(app, sa, 'Published', true);
    assert.ok((await both('/staff/sakuna-exports/incident-register?')).sheet.includes(f.bundle.incident.ref));
    const incidents = (await both('/staff/sakuna-exports/incident-analytics?')).sheet;
    for (const word of ['By type · Road accident', 'By reported urgency · Not sure', 'By phase · Closed before this system'])
      assert.ok(incidents.includes(word), word);
    assert.ok(incidents.includes('Active events: Sample typhoon · Started on') && incidents.includes('22 Sep 2026'));
    const office = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    const list = await both(`/staff/sakuna-exports/advisories?level=warning&office_id=${office.id}&`);
    for (const word of ['Advisory', 'Draft', 'Published', 'Warning', 'Communities', 'Whole municipality'])
      assert.ok(list.sheet.split('\n').includes(word), word);
    assert.ok(list.sheet.includes(`Filters: Office: ${office.name}; Level: Warning. Dates: `));
    const figures = (await both('/staff/sakuna-exports/advisory-analytics?')).sheet;
    assert.ok(figures.includes('By state · In review') && figures.includes('By audience · Whole municipality'));
    await both('/staff/sakuna-exports/evacuation-centres?');
    await both('/staff/sakuna-exports/centre-analytics?');
  });

  it('a disaster the person may not open is not named, and a reviewed report reads as its outcome', async () => {
    const event = await disaster();
    const store = app.deps.store;
    const person = { id: 'x', name: 'Sample', role: 'Sample', superAdmin: false, scope: 'lgu' as const, tabs: {} };
    const reader = { ...person, tabs: { sakuna: { subs: ['incident-reports'], items: { 'Incident reports': ['View'] } } } };
    assert.equal((await disasterNames(store, person, [event.id, null])).size, 0);
    assert.equal((await filterWords(store, person, { event_id: event.id })).disaster, DISASTER_HIDDEN);
    assert.equal((await filterWords(store, reader, { event_id: randomUUID() })).disaster, DISASTER_HIDDEN, 'the same words');
    assert.equal((await filterWords(store, reader, { event_id: event.id })).disaster, 'Sample typhoon (since 22 Sep 2026)');
    assert.equal(standing({ phase: 'received', decision: 'not_actionable', legacy_status: null }), 'Not actionable');
    assert.equal(standing({ phase: 'received', decision: 'duplicate', legacy_status: null }), 'Duplicate');
    assert.equal(standing({ phase: 'closed', decision: 'duplicate', legacy_status: null }), 'Closed');
    assert.equal(standing({ phase: null, decision: null, legacy_status: 'New' }), 'New');
  });
});
