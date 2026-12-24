// SitRep exports (Kim, 20 Nov 2026): one saved SitRep as CSV, Excel and PDF, with the same frozen figures in each, the
// breakdowns frozen with it, and older SitReps (no breakdowns) saying so. Sample disaster, demo households and sample
// evacuee rows only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { PDFArray, PDFDocument, decodePDFRawStream, type PDFRawStream } from 'pdf-lib';
import { C } from '../../src/data/collections.ts';
import { readTable } from '../../src/lib/xlsx-read.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { seedDemoCentres } from '../../src/modules/centres/demo.ts';
import { storeUpload } from '../../src/modules/files/service.ts';
import { emptyContent } from '../../src/modules/damage/schemas.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';
import { commandFixture } from '../command-fixtures.ts';
import { damageSender } from '../damage-fixtures.ts';

/** The text a pdf-lib PDF shows (its hex Tj strings), one string per page. */
async function pdfPages(bytes: Buffer): Promise<string[]> {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map((p) => {
    const c = p.node.Contents()!;
    const streams = c instanceof PDFArray ? c.asArray().map((x) => doc.context.lookup(x)) : [c];
    const ops = streams.map((s) => Buffer.from(decodePDFRawStream(s as PDFRawStream).decode()).toString('latin1')).join('\n');
    return [...ops.matchAll(/<([0-9A-Fa-f]*)> Tj/g)].map((m) => Buffer.from(m[1]!, 'hex').toString('latin1')).join(' ');
  });
}
const row = (rows: string[][], ...cells: string[]) => rows.find((r) => cells.every((c, i) => r[i] === c));

describe('SitRep exports: CSV, Excel and PDF', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: Record<string, string>;
  let eventId: string;
  const get = (url: string) => app.inject({ method: 'GET', url: `/api/v1${url}`, headers: sa });

  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-11-20T04:00:00.000Z') });
    call = caller(app);
    await seedDemoCentres(app);
    sa = bearer(await signIn(app, staff('sa')));
    const store = app.deps.store;
    const made = await call('POST', '/staff/disasters', sa, {
      client_uuid: randomUUID(),
      name: 'Sample Typhoon Uno',
      hazard: 'typhoon',
      level: 'signal_3',
      state: 'active',
      started_on: '2026-11-19',
      source: 'Sample bulletin',
    });
    assert.equal(made.statusCode, 201, made.body);
    eventId = made.json().id;
    // Validated damage assessments in three barangays, each naming one demo family (sample sector flags on the first).
    const families = (await store.repo(C.families).find({ limit: 50 })).filter((f) => f.family_name).slice(0, 3);
    assert.equal(families.length, 3, 'three demo families');
    const head = (await store.repo(C.individuals).get(families[0]!.head_individual_id))!;
    await store.repo(C.individuals).update(head.id, { is_farmer: true, is_senior_citizen: true }, head.version);
    const office = (await store.repo(C.offices).find({ limit: 1 }))[0]!;
    const user = (await store.repo(C.users).findOne({ id: (await store.repo(C.staffProfiles).findOne({ person_id: 'sa' }))!.user_id }))!;
    const plan: [string, number, number, number, number][] = [
      ['Tawad', 120, 480, 6, 30],
      ['Poblacion West', 64, 251, 2, 11],
      ['Bacolod', 15, 60, 0, 4],
    ];
    for (const [i, [name, fam, ppl, ht, hp]] of plan.entries()) {
      const b = await store.repo(C.barangays).findOne({ name });
      assert.ok(b, `barangay ${name}`);
      // The demo family moves to the assessment's barangay for this test.
      const fam0 = families[i]!;
      await store.repo(C.families).update(fam0.id, { barangay_id: b!.id, barangay: name }, fam0.version);
      const hh = (await store.repo(C.households).get(fam0.household_id))!;
      await store.repo(C.households).update(hh.id, { barangay_id: b!.id }, hh.version);
      const pdf = await PDFDocument.create();
      pdf.addPage([100, 100]);
      const file = await storeUpload(app.deps, { user, account: null }, 'damage_evidence', Buffer.from(await pdf.save()), 'synthetic.pdf');
      const data = {
        ...emptyContent(),
        observed_at: app.deps.clock.now().toISOString(),
        source: 'Synthetic observation',
        method: 'Synthetic field assessment',
        evidence_ids: [file.id],
        families: fam,
        people: ppl,
        houses_total: ht,
        houses_partial: hp,
        family_ids: [families[i]!.id],
      };
      let r = await call('POST', '/staff/damage-assessments', sa, {
        client_uuid: randomUUID(),
        event_id: eventId,
        barangay_id: b!.id,
        office_id: office.id,
        data,
      });
      assert.equal(r.statusCode, 201, r.body);
      const path = `/staff/damage-assessments/${r.json().assessment.id}`;
      // The sender can't validate their own report (live test 24 Dec 2026, C1.7): MDRRMO Staff 1 sends it.
      r = await call('POST', `${path}/submit`, await damageSender(app), {
        client_uuid: randomUUID(),
        expected_version: r.json().assessment.version,
        source: 'Synthetic submit',
      });
      assert.equal(r.statusCode, 200, r.body);
      r = await call('POST', `${path}/validate`, sa, {
        client_uuid: randomUUID(),
        expected_version: r.json().assessment.version,
        source: 'Synthetic review',
        evidence_attested: true,
        evidence_digest: r.json().evidence_digest,
      });
      assert.equal(r.statusCode, 200, r.body);
    }
    // Three incidents linked to the disaster, one of them closed.
    for (const [type, closed] of [
      ['flood', false],
      ['flood', true],
      ['rescue', false],
    ] as const) {
      const f = await commandFixture(app, sa, 'received', { type });
      const c = (await store.repo(C.commandCases).get(f.own.id))!;
      await store.repo(C.commandCases).update(c.id, { event_id: eventId, ...(closed ? { phase: 'closed' as const } : {}) }, c.version);
    }
    // A centre team, and an imported evacuee list (sample rows).
    const centres = (await call('GET', `/staff/disasters/${eventId}/teams`, sa)).json().centres;
    const team = await call('PUT', `/staff/disasters/${eventId}/teams/${centres[0].centre.id}`, sa, {
      expected_version: 0,
      members: [
        { person_id: 'mdrrmo-head', role: 'leader' },
        { person_id: 'mdrrmo1', role: 'member' },
      ],
    });
    assert.equal(team.statusCode, 200, team.body);
    const evacuee = (centre: string, family: string, n: number, extra: Record<string, unknown> = {}) =>
      store.repo(C.evacueeRecords).insert({
        event_id: eventId,
        import_id: 'sample-import',
        file_row: n,
        centre,
        family_key: family,
        is_head: n === 1 || n === 4,
        last_name: 'Pruebason',
        first_name: `Sample ${n}`,
        middle_name: null,
        suffix: null,
        relationship: null,
        birthdate: null,
        sex: null,
        place_of_birth: null,
        civil_status: null,
        education: null,
        occupation: null,
        contact: null,
        address: null,
        pregnant: false,
        lactating: false,
        pwd: false,
        solo_parent: false,
        four_ps: false,
        person_key: `sample-${n}`,
        person_link: null,
        ...extra,
      });
    await evacuee('Sample Covered Court', 'f1', 1, { pwd: true });
    await evacuee('Sample Covered Court', 'f1', 2);
    await evacuee('Sample Covered Court', 'f1', 3);
    await evacuee('Sample School', 'f2', 4);
    await evacuee('Sample School', 'f2', 5);
    (app.deps.clock as ManualClock).advance(6 * 3600_000); // the SitRep is made at 6:00 PM, Manila time
  });
  afterEach(() => app.close());

  it('freezes the breakdowns with a new SitRep, and the three files hold the same figures', async () => {
    const made = await call('POST', `/staff/disasters/${eventId}/sitreps`, sa, { client_uuid: randomUUID() });
    assert.equal(made.statusCode, 201, made.body);
    const s = made.json(),
      c = s.content;
    // The frozen breakdowns.
    assert.deepEqual(
      c.detail.damage.by_barangay.map((b: { barangay: string; houses_total: number }) => [b.barangay, b.houses_total]),
      [
        ['Tawad', 6],
        ['Poblacion West', 2],
        ['Bacolod', 0],
      ],
    );
    assert.equal(c.detail.affected.by_barangay.length, 3);
    assert.equal(c.affected.sectors.farmers, '<5');
    assert.equal(c.incidents.total, 3);
    assert.equal(c.incidents.open, 2);
    assert.deepEqual(c.detail.incidents.by_type, [
      { type: 'flood', label: 'Flooding', total: 2 },
      { type: 'rescue', label: 'Rescue', total: 1 },
    ]);
    assert.equal(
      c.detail.teams.by_centre.filter((t: { team_size: number; has_leader: boolean }) => t.team_size === 2 && t.has_leader).length,
      1,
    );
    assert.equal(c.detail.teams.by_centre.length, c.teams.centres);
    assert.deepEqual(c.detail.evacuees_recorded.by_centre, [
      { centre: 'Sample Covered Court', families: 1, people: 3 },
      { centre: 'Sample School', families: 1, people: 2 },
    ]);
    assert.equal(c.detail.evacuees_recorded.sectors.pwd, '<5', 'evacuee sector counts of 1 to 4 are hidden too');
    assert.deepEqual((await call('GET', `/staff/disaster-sitreps/${s.id}`, sa)).json().content.detail, c.detail, 'read back unchanged');

    const file = `milagros-sitrep-${s.number}-sample-typhoon-uno-2026-11-20`;
    // CSV (the default format keeps the old URL working).
    const csv = await get(`/staff/disaster-sitreps/${s.id}/export`);
    assert.equal(csv.statusCode, 200, csv.body);
    assert.match(String(csv.headers['content-type']), /^text\/csv/);
    assert.equal(csv.headers['content-disposition'], `attachment; filename="${file}.csv"`);
    const crows = readTable(csv.rawPayload);
    assert.deepEqual(crows[0], ['Section', 'Item', 'Figure', 'Value']);
    assert.equal(row(crows, 'Damage', 'All', 'Families affected')![3], String(c.damage.families));
    assert.equal(row(crows, 'Damage', 'All', 'People affected')![3], String(c.damage.people));
    assert.equal(row(crows, 'Incidents', 'All', 'Linked')![3], String(c.incidents.total));
    assert.equal(row(crows, 'Incidents', 'All', 'Open')![3], String(c.incidents.open));
    assert.equal(row(crows, 'Affected people (named)', 'All', 'Farmers')![3], '<5');
    assert.equal(row(crows, 'Damage by barangay', 'Poblacion West', 'Houses partly damaged')![3], '11');
    assert.equal(row(crows, 'Incidents by type', 'Flooding', 'Linked')![3], '2');
    assert.equal(row(crows, 'Evacuees on record by center', 'Sample School', 'People')![3], '2');
    assert.equal(row(crows, 'Evacuees on record by sector', 'PWD', 'People')![3], '<5');
    assert.equal((await get(`/staff/disaster-sitreps/${s.id}/export?format=csv`)).body, csv.body);

    // Excel.
    const xl = await get(`/staff/disaster-sitreps/${s.id}/export?format=xlsx`);
    assert.equal(xl.statusCode, 200, xl.body);
    assert.equal(xl.headers['content-type'], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.equal(xl.headers['content-disposition'], `attachment; filename="${file}.xlsx"`);
    const sheet = (name: string) => readTable(xl.rawPayload, name);
    const sum = sheet('Summary');
    assert.equal(row(sum, 'Damage', 'Families affected')![2], String(c.damage.families));
    assert.equal(row(sum, 'Damage', 'People affected')![2], String(c.damage.people));
    assert.equal(row(sum, 'Incidents', 'Linked')![2], String(c.incidents.total));
    assert.equal(row(sum, 'Incidents', 'Open')![2], String(c.incidents.open));
    assert.equal(row(sum, 'Disaster', 'Started on')![2], '2026-11-19', 'dates are real dates');
    assert.equal(row(sheet('Affected by barangay'), 'All barangays')![1], String(c.affected.families));
    assert.equal(row(sheet('Sectors'), 'All barangays')![SECTOR_COL_FARMERS], '<5');
    assert.equal(
      row(sheet('Incidents by barangay'), c.detail.incidents.by_barangay[0].barangay)![1],
      String(c.detail.incidents.by_barangay[0].total),
    );
    assert.equal(row(sheet('Incidents by type'), 'Flooding')![1], '2');
    assert.deepEqual(row(sheet('Damage by barangay'), 'Tawad'), ['Tawad', '120', '480', '6', '30']);
    assert.equal(sheet('Center teams').filter((r) => r[3] === 'Yes').length, 1);
    assert.deepEqual(row(sheet('Evacuee lists'), 'Sample Covered Court'), ['Sample Covered Court', '1', '3']);
    assert.equal(row(sheet('Evacuee sectors'), 'PWD')![1], '<5');

    // PDF.
    const pdf = await get(`/staff/disaster-sitreps/${s.id}/export?format=pdf`);
    assert.equal(pdf.statusCode, 200, pdf.body);
    assert.equal(pdf.headers['content-type'], 'application/pdf');
    assert.equal(pdf.headers['content-disposition'], `attachment; filename="${file}.pdf"`);
    assert.equal(pdf.rawPayload.subarray(0, 5).toString(), '%PDF-');
    const pages = await pdfPages(pdf.rawPayload);
    assert.ok(pages.length >= 2, 'at least two pages');
    pages.forEach((p, i) => assert.ok(p.includes(`page ${i + 1} of ${pages.length}`), `footer on page ${i + 1}`));
    const text = pages.join(' ');
    assert.ok(text.includes(`Situation Report No. ${s.number}`));
    assert.ok(text.includes('Sample Typhoon Uno, a typhoon at Signal No. 3'), 'the kind reads with its article');
    assert.ok(text.includes('Signal No. 3'));
    assert.ok(
      text.includes(`${c.damage.families} families (${c.damage.people} people) in 3 barangays are recorded as affected`),
      'the executive summary family count',
    );
    assert.ok(text.includes(`${c.incidents.total} incident reports are linked to this disaster; ${c.incidents.open} are still open`));
    assert.ok(
      text.includes('Families named, by barangay') && text.includes('People named, by sector') && text.includes('Incidents by barangay'),
      'the charts',
    );
    assert.ok(text.includes('Sample Covered Court') && text.includes('Damage by barangay'));
    assert.ok(text.includes('6:00 PM'), 'Manila time');
    assert.ok(!text.includes('not saved'), 'a new SitRep has its breakdowns');
  });

  it('a SitRep saved before breakdowns were kept renders all three files with totals and says so', async () => {
    const made = (await call('POST', `/staff/disasters/${eventId}/sitreps`, sa, { client_uuid: randomUUID() })).json();
    const old = (await app.deps.store.repo(C.disasterSitreps).get(made.id))!;
    const { detail: _d, evacuees_recorded: _e, ...content } = old.content as Record<string, unknown>;
    void _d;
    void _e;
    content.disaster = { ...(content.disaster as Record<string, unknown>), hazard: 'other' }; // the catch-all kind
    await app.deps.store.repo(C.disasterSitreps).update(old.id, { content }, old.version);
    const read = (await call('GET', `/staff/disaster-sitreps/${old.id}`, sa)).json();
    assert.equal(read.content.detail, null);
    assert.equal(read.content.evacuees_recorded, null);

    const csv = await get(`/staff/disaster-sitreps/${old.id}/export`);
    assert.equal(csv.statusCode, 200, csv.body);
    assert.ok(csv.body.includes('were not saved for SitReps made before 20 Nov 2026'));
    assert.equal(row(readTable(csv.rawPayload), 'Damage', 'All', 'Families affected')![3], String(read.content.damage.families));
    const xl = await get(`/staff/disaster-sitreps/${old.id}/export?format=xlsx`);
    assert.equal(xl.statusCode, 200, xl.body);
    const sum = readTable(xl.rawPayload, 'Summary');
    assert.ok(sum.some((r) => r[0]?.includes('were not saved for SitReps made before 20 Nov 2026')));
    assert.equal(row(sum, 'Incidents', 'Linked')![2], String(read.content.incidents.total));
    assert.throws(() => readTable(xl.rawPayload, 'Sectors'), 'no breakdown sheets');
    const pdf = await get(`/staff/disaster-sitreps/${old.id}/export?format=pdf`);
    assert.equal(pdf.statusCode, 200, pdf.body);
    const pages = await pdfPages(pdf.rawPayload);
    const text = pages.join(' ');
    assert.ok(text.includes('were not saved for SitReps made before 20 Nov 2026'));
    assert.ok(
      text.includes('Sample Typhoon Uno, a disaster at Signal No. 3') && !text.includes('a other'),
      '"a disaster", never "a other"',
    );
    assert.ok(text.includes(`${read.content.damage.families} families (${read.content.damage.people} people) are recorded as affected`));
    pages.forEach((p, i) => assert.ok(p.includes(`page ${i + 1} of ${pages.length}`)));
    assert.equal((await get(`/staff/disaster-sitreps/${old.id}/export?format=docx`)).statusCode, 400);
  });

  it('live test S2.51 (25 Dec 2026): a SitRep counts the people checked in at the centers, not only the imported lists', async () => {
    const store = app.deps.store;
    const before = (await call('POST', `/staff/disasters/${eventId}/sitreps`, sa, { client_uuid: randomUUID() })).json().content;
    assert.ok(before.evacuees_checked_in, 'the Super Admin sees the check-ins');
    const centres = await store.repo(C.evacuationCentres).find({ limit: 3 });
    assert.equal(centres.length, 3, 'three demo centers');
    const [a, b, test] = centres as [(typeof centres)[0], (typeof centres)[0], (typeof centres)[0]];
    // A test center (synthetic arrival source) is left out, as on the dashboards.
    await store.repo(C.arrivalSources).insert({ centre_id: test.id } as never);
    const checkIn = (aggregate: string, centre: string, ids: string[], created_at?: string) =>
      store.repo(C.evacuationHistory).insert(
        {
          aggregate_id: aggregate,
          action: 'arrive',
          actor_user_id: 'sample-user',
          acting_person_id: 'sa',
          snapshot: {
            state: {
              stays: ids.map((member_id) => ({
                member_id,
                family_id: aggregate,
                placement: { centre_id: centre, room_id: randomUUID() },
                state: 'present',
              })),
              transfers: [],
            },
          },
          detail: { member_ids: ids, destination: '', follow_up: '', transfer_id: null },
        } as never,
        created_at ? { created_at } : undefined,
      );
    const member = (aggregate: string, member_id: string, centre: string | null, state = 'present') =>
      store.repo(C.evacuationMembers).insert({
        member_id,
        identity_key: `sample-${member_id}`,
        aggregate_id: aggregate,
        family_id: aggregate,
        state,
        centre_id: centre,
        room_id: null,
      } as never);
    const [f1, f2, f3, f4, f5, f6] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    // Family 1: three people inside center A tonight; one of them is checked in a second time (counted once).
    await checkIn(f1, a.id, ['m1', 'm2', 'm3']);
    await checkIn(f1, a.id, ['m1']);
    for (const m of ['m1', 'm2', 'm3']) await member(f1, m, a.id);
    // Family 2: two people checked in at center B, gone home since (still served by this disaster).
    await checkIn(f2, b.id, ['m4', 'm5']);
    for (const m of ['m4', 'm5']) await member(f2, m, null, 'departed');
    // Family 3: at the test center. Family 4: checked in before the disaster started.
    await checkIn(f3, test.id, ['m6', 'm7']);
    for (const m of ['m6', 'm7']) await member(f3, m, test.id);
    await checkIn(f4, b.id, ['m8'], '2026-11-17T10:00:00.000Z');
    await member(f4, 'm8', null, 'departed');
    // Manila days: 1 AM on 19 Nov there (17:00 UTC on the 18th) is the disaster's first day; 11:59 PM on the 18th is not.
    await checkIn(f5, b.id, ['m9'], '2026-11-18T17:00:00.000Z');
    await member(f5, 'm9', null, 'departed');
    await checkIn(f6, b.id, ['m10'], '2026-11-18T15:59:59.000Z');
    await member(f6, 'm10', null, 'departed');

    const made = await call('POST', `/staff/disasters/${eventId}/sitreps`, sa, { client_uuid: randomUUID() });
    assert.equal(made.statusCode, 201, made.body);
    const s = made.json(),
      ci = s.content.evacuees_checked_in;
    assert.deepEqual(ci.inside_now, {
      people: before.evacuees_checked_in.inside_now.people + 3,
      families: before.evacuees_checked_in.inside_now.families + 1,
      centres: before.evacuees_checked_in.inside_now.centres + 1,
    });
    assert.deepEqual(ci.since_start, {
      people: before.evacuees_checked_in.since_start.people + 6,
      families: before.evacuees_checked_in.since_start.families + 3,
    });
    assert.deepEqual(s.content.evacuees_recorded, { families: 2, people: 5 }, 'the imported lists stay apart');
    assert.deepEqual((await call('GET', `/staff/disaster-sitreps/${s.id}`, sa)).json().content.evacuees_checked_in, ci);

    const crows = readTable((await get(`/staff/disaster-sitreps/${s.id}/export`)).rawPayload);
    assert.equal(row(crows, 'Checked in at evacuation centers', 'All', 'People inside now')![3], String(ci.inside_now.people));
    assert.equal(
      row(crows, 'Checked in at evacuation centers', 'All', 'People checked in since the disaster started')![3],
      String(ci.since_start.people),
    );
    const sum = readTable((await get(`/staff/disaster-sitreps/${s.id}/export?format=xlsx`)).rawPayload, 'Summary');
    assert.equal(row(sum, 'Checked in at evacuation centers', 'Families inside now')![2], String(ci.inside_now.families));
    const text = (await pdfPages((await get(`/staff/disaster-sitreps/${s.id}/export?format=pdf`)).rawPayload)).join(' ');
    assert.ok(text.includes('Checked in at the evacuation centers:'), 'the PDF says it too');
    assert.ok(text.includes('checked in since the disaster started'));

    // A SitRep saved before 25 Dec 2026 has no check-in counts: null, and the files say not available.
    const old = (await store.repo(C.disasterSitreps).get(s.id))!;
    const { evacuees_checked_in: _c, ...content } = old.content as Record<string, unknown>;
    void _c;
    await store.repo(C.disasterSitreps).update(old.id, { content }, old.version);
    assert.equal((await call('GET', `/staff/disaster-sitreps/${s.id}`, sa)).json().content.evacuees_checked_in, null);
    const oldRows = readTable((await get(`/staff/disaster-sitreps/${s.id}/export`)).rawPayload);
    assert.notEqual(row(oldRows, 'Checked in at evacuation centers', 'All', 'People inside now')![3], String(ci.inside_now.people));
  });
});
const SECTOR_COL_FARMERS = 5;
