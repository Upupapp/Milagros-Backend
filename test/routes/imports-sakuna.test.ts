// Sakuna history imports (Kim, 20 Nov 2026; restructure step 8): past disasters, incident reports and evacuee lists through
// the shared import engine. Past disasters are saved completed; past incident reports are closed (legacy_closed) on their
// own dates, channel "imported", counted in the disaster's figures and analytics; past evacuee lists are read from the
// LGU's own Pre-DisasterProfile form, tied to one disaster, grouped into families and kept apart from live centre counts.
// Synthetic data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { readTable } from '../../src/lib/xlsx-read.ts';
import { readZip, zip } from '../../src/lib/zip.ts';
import { personNameKey } from '../../src/modules/duplicates/matcher.ts';
import { templateBytes } from '../../src/modules/evacuee-profiling/service.ts';
import { buildWorkbook, type PersonRow } from '../../src/modules/evacuee-profiling/workbook.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { commandFixture } from '../command-fixtures.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, verifiedCitizen, type H } from '../request-helpers.ts';

const b64 = (s: string | Buffer) => (typeof s === 'string' ? Buffer.from(s, 'utf8') : s).toString('base64');
const DISASTERS = [
  'Disaster,Type,Signal,Start,End,Source,Remarks',
  'Sample Typhoon Uno,Bagyo,Signal No. 2,2024-10-20,2024-10-23,Sample bulletin (synthetic),Synthetic row',
  'Sample Flood Dos,baha,,2023-07-02,,,',
  'Sample Volcano,volcano,,2022-01-01,,,',
  'sample  typhoon uno,typhoon,,2024-10-20,,,',
].join('\r\n');
const INCIDENTS = (disaster: string) =>
  [
    'Ref No,Date,Brgy,Type of Incident,Description,Sitio,Severity,Persons Affected,Action Taken,Status,Typhoon',
    `IR-2024-0001,2024-10-21,Tawad,baha,Sample flooded road near the school,Sample sitio,medium,12,Moved to higher ground,Resolved,${disaster}`,
    ',2024-03-02,Tawad,sunog,Sample grass fire,,low,,Put out by volunteers,,',
    ',2026-12-01,Tawad,fire,Sample future report,,,,,,',
    ',2024-05-05,Tawad,flood,Sample still open,,,,,Ongoing,',
  ].join('\r\n');

const person = (o: Partial<PersonRow>): PersonRow => ({
  A: null,
  C: null,
  D: null,
  E: null,
  F: null,
  G: null,
  H: null,
  J: null,
  K: null,
  L: null,
  O: null,
  P: null,
  T: null,
  V: null,
  pwd: false,
  solo_parent: false,
  four_ps: false,
  ...o,
});
const FORM_PEOPLE: PersonRow[] = [
  person({
    A: 'Sample Centre A',
    C: 'Sampleton',
    D: 'Ana',
    G: 'Head',
    H: '1985-02-03',
    K: 'FEMALE',
    pwd: true,
    V: 'Sample address (synthetic)',
  }),
  person({ A: 'Sample Centre A', C: 'Sampleton', D: 'Ben', G: 'Son', H: '2015-06-07', K: 'MALE' }),
  person({ A: 'Sample Centre A', C: 'Sampleton', D: 'Lola', G: 'Mother', H: '1950-01-01', K: 'FEMALE', four_ps: true }),
  person({ A: 'Sample Centre B', C: 'Pruebason', D: 'Carlo', G: 'Head', H: '1988-03-15', K: 'MALE', solo_parent: true }),
  person({ C: 'Pruebason', D: 'Dina', G: 'Daughter', H: '2012-09-10', K: 'FEMALE' }),
];

/**
 * The filled form as a program that keeps formulas but not their results saves it (openpyxl; the QA file
 * evacuees-valid.xlsx): the unused rows' formulas cache an empty value, and `numbered` rows carry a number in Family #.
 */
function savedWithoutResults(book: Buffer, numbered: number[]): Buffer {
  const parts = readZip(book);
  const xml = parts
    .get('xl/worksheets/sheet1.xml')!
    .toString('utf8')
    .replace(/<row r="(\d+)"[\s\S]*?<\/row>/g, (row, n: string) => {
      const r = Number(n);
      if (r < 12 || r > 36) return row;
      const out = row.replace(/ t="str"/g, '').replace(/<v>-<\/v>|<v\/>/g, '<v></v>');
      return numbered.includes(r) ? out.replace(new RegExp(`<c r="B${r}"([^>]*?)/>`), `<c r="B${r}"$1><v>${r - 6}</v></c>`) : out;
    });
  parts.set('xl/worksheets/sheet1.xml', Buffer.from(xml, 'utf8'));
  return zip(
    [...parts].map(([name, data]) => ({ name, data })),
    new Date('2024-10-21T00:00:00Z'),
  );
}

describe('Sakuna history imports: past disasters, incident reports and evacuee lists', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  const imports: Record<string, string> = {};
  let uno: { id: string };
  let dos: { id: string };

  type Parsed = {
    columns: string[];
    rows: string[][];
    row_numbers: number[];
    header_row: number;
    suggested_mapping: { fields: Record<string, number | null> };
  };
  const parse = async (kind: string, filename: string, content: string | Buffer) => {
    const r = await call('POST', `/staff/imports/${kind}/parse`, sa, { filename, content_base64: b64(content) });
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as Parsed;
  };
  const rowsOf = (p: Parsed) => p.rows.map((values, i) => ({ row_no: p.row_numbers[i]!, values }));
  const check = async (kind: string, p: Parsed, context?: object) => {
    const r = await call('POST', `/staff/imports/${kind}/check`, sa, {
      mapping: { fields: p.suggested_mapping.fields },
      rows: rowsOf(p),
      ...(context ? { context } : {}),
    });
    assert.equal(r.statusCode, 200, r.body);
    return Object.fromEntries(r.json().items.map((i: { row_no: number }) => [i.row_no, i])) as Record<
      number,
      { outcome: string; messages: string[] }
    >;
  };
  /** Starts, sends (in the batches given, else all at once) and finishes an import; returns the rows' outcomes. */
  const run = async (kind: string, p: Parsed, context?: object, batches?: number[][]) => {
    const s = await call('POST', '/staff/imports', sa, {
      client_uuid: randomUUID(),
      kind,
      filename: `${kind}-sample.csv`,
      columns: p.columns,
      mapping: { fields: p.suggested_mapping.fields },
      ...(context ? { context } : {}),
    });
    assert.equal(s.statusCode, 201, s.body);
    const id = s.json().id as string;
    const all = rowsOf(p);
    const out: Record<number, { outcome: string; message: string; record_id: string | null }> = {};
    for (const nums of batches ?? [all.map((r) => r.row_no)]) {
      const r = await call('POST', `/staff/imports/${id}/rows`, sa, { rows: all.filter((x) => nums.includes(x.row_no)) });
      assert.equal(r.statusCode, 200, r.body);
      for (const i of r.json().items) out[i.row_no] = i;
    }
    assert.equal((await call('POST', `/staff/imports/${id}/finish`, sa, {})).statusCode, 200);
    return { id, out };
  };

  before(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-11-20T02:00:00.000Z') });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  after(() => app.close());

  it('needs Import records on Reports & executive; the templates download, the evacuee one is the LGU form itself', async () => {
    // Historical imports ruling (20 Nov 2026): the MDRRMO head has it by default (and, since 15 Dec 2026, its staff); the
    // sample viewer, without Reports & executive, does not.
    const crew = bearer(await signIn(app, staff('viewer')));
    assert.equal((await call('GET', '/staff/imports/disasters/template', crew)).statusCode, 403);
    const head = bearer(await signIn(app, staff('mdrrmo-head')));
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/staff/imports/disasters/template', headers: head })).statusCode, 200);
    for (const kind of ['disasters', 'incidents']) {
      const t = await app.inject({ method: 'GET', url: `/api/v1/staff/imports/${kind}/template`, headers: sa });
      assert.equal(t.statusCode, 200, t.body);
      assert.ok(readTable(t.rawPayload)[0]!.length >= 7);
    }
    const e = await app.inject({ method: 'GET', url: '/api/v1/staff/imports/evacuees/template', headers: sa });
    assert.equal(e.statusCode, 200);
    assert.match(String(e.headers['content-disposition']), /filename="milagros-pre-disaster-profile-template\.xlsx"/);
    assert.ok(e.rawPayload.equals(templateBytes()), 'the form itself, empty');
  });

  it('past disasters: saved completed with their dates; same name and start date is a duplicate', async () => {
    const p = await parse('disasters', 'past-disasters-sample.csv', DISASTERS);
    const f = p.suggested_mapping.fields;
    assert.deepEqual([f['name'], f['hazard'], f['level'], f['started_on'], f['ended_on'], f['source'], f['notes']], [0, 1, 2, 3, 4, 5, 6]);
    const by = await check('disasters', p);
    assert.equal(by[2]!.outcome, 'ok');
    assert.equal(by[3]!.outcome, 'ok');
    assert.equal(by[4]!.outcome, 'error');
    assert.match(by[4]!.messages.join(' '), /Kind “volcano”/);
    assert.equal(by[5]!.outcome, 'duplicate', 'the same name (spacing and case aside) and start date as row 2');
    const { id, out } = await run('disasters', p);
    imports['disasters'] = id;
    assert.deepEqual([out[2]!.outcome, out[3]!.outcome, out[4]!.outcome, out[5]!.outcome], ['created', 'created', 'failed', 'duplicate']);
    const list = (await call('GET', '/staff/disasters', sa)).json().items as Array<{
      disaster: { id: string; name: string; state: string; hazard: string; level: string; started_on: string; ended_on: string };
    }>;
    const u = list.find((i) => i.disaster.name === 'Sample Typhoon Uno')!.disaster;
    const d = list.find((i) => i.disaster.name === 'Sample Flood Dos')!.disaster;
    assert.deepEqual(
      [u.state, u.hazard, u.level, u.started_on, u.ended_on],
      ['completed', 'typhoon', 'signal_2', '2024-10-20', '2024-10-23'],
    );
    assert.deepEqual([d.state, d.hazard, d.level, d.ended_on], ['completed', 'flood', 'none', '2023-07-02'], 'no end date: the same day');
    uno = u;
    dos = d;
    // The same file again: nothing new.
    const again = await run('disasters', await parse('disasters', 'past-disasters-sample.csv', DISASTERS));
    assert.deepEqual([again.out[2]!.outcome, again.out[3]!.outcome], ['duplicate', 'duplicate']);
    assert.match(again.out[2]!.message, /Already recorded as Sample Typhoon Uno \(2024-10-20\)/);
    // Old records are exempt from the earliest start date a typed disaster has (25 Dec 2026).
    const old = await parse(
      'disasters',
      'old-disasters-sample.csv',
      [...DISASTERS.split('\r\n').slice(0, 1), 'Sample Typhoon Tres,typhoon,,1991-11-05,,,'].join('\r\n'),
    );
    assert.equal((await check('disasters', old))[2]!.outcome, 'ok');
  });

  it('past incident reports: closed on their own date, channel imported, linked to the disaster and counted in its figures', async () => {
    const p = await parse('incidents', 'mdrrmo-logbook-sample.csv', INCIDENTS('Sample Typhoon Uno'));
    const f = p.suggested_mapping.fields;
    assert.deepEqual(
      [
        f['reference_no'],
        f['date'],
        f['barangay'],
        f['type'],
        f['title'],
        f['location'],
        f['urgency'],
        f['people'],
        f['outcome'],
        f['status'],
        f['disaster'],
      ],
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
    const by = await check('incidents', p);
    assert.equal(by[2]!.outcome, 'ok');
    assert.match(by[2]!.messages[0]!, /linked to Sample Typhoon Uno \(2024-10-20\)/);
    assert.equal(by[3]!.outcome, 'ok');
    assert.equal(by[4]!.outcome, 'error');
    assert.match(by[4]!.messages.join(' '), /in the future/);
    assert.equal(by[5]!.outcome, 'error', 'only closed reports are imported');
    const { id, out } = await run('incidents', p);
    imports['incidents'] = id;
    assert.deepEqual([out[2]!.outcome, out[3]!.outcome, out[4]!.outcome, out[5]!.outcome], ['created', 'created', 'failed', 'failed']);

    const reg = await call('GET', '/staff/incident-register?from=2024-10-01&to=2024-10-31', sa);
    assert.equal(reg.statusCode, 200, reg.body);
    const item = reg.json().items.find((i: { ref: string }) => i.ref === 'IR-2024-0001');
    assert.ok(item, 'listed on its own date');
    assert.equal(item.source.channel, 'imported');
    assert.equal(item.phase, 'legacy_closed');
    assert.equal(item.event_id, uno.id);
    assert.equal(item.received_at.slice(0, 10), '2024-10-21');
    assert.equal(item.adopted_at, null);
    const imported = await call('GET', '/staff/incident-register?from=2024-01-01&to=2024-12-31&source=imported', sa);
    assert.equal(imported.json().items.length, 2);
    assert.ok(
      !(await call('GET', '/staff/incident-register', sa)).json().items.some((i: { ref: string }) => i.ref === 'IR-2024-0001'),
      'not in the last 90 days',
    );

    const kase = (await app.deps.store.repo(C.commandCases).get(out[2]!.record_id!))!;
    assert.equal(kase.intake_source, `import:${(await call('GET', `/staff/imports/${id}`, sa)).json().ref}`);
    assert.equal(kase.assessment.people, 12);
    assert.equal(kase.assessment.reported_urgency, 'moderate');
    const fig = (await call('GET', `/staff/disasters/${uno.id}`, sa)).json().figures;
    assert.equal(fig.incidents.total, 1);
    assert.equal(fig.incidents.open, 0);

    const again = await run('incidents', await parse('incidents', 'mdrrmo-logbook-sample.csv', INCIDENTS('Sample Typhoon Uno')));
    assert.deepEqual([again.out[2]!.outcome, again.out[3]!.outcome], ['duplicate', 'duplicate']);
    assert.match(again.out[2]!.message, /same reference no/);
    assert.match(again.out[3]!.message, /same day, barangay, type and title/);
  });

  it('analytics count imported reports by source, follow the Disaster filter (event_id none too), and leave them out of timings', async () => {
    await commandFixture(app, sa, 'received'); // a live report today, linked to no disaster
    const get = async (q: string) => {
      const r = await call('GET', `/staff/sakuna-analytics/incidents?${q}`, sa);
      assert.equal(r.statusCode, 200, r.body);
      return r.json().command.data;
    };
    const year = await get('from=2024-01-01&to=2024-12-31');
    assert.equal(year.total, 2);
    assert.equal(year.by_source.imported, 2);
    assert.equal(year.resolution.legacy_closed, 2);
    assert.equal(year.timings.to_first_validation.n, 0);
    assert.equal((await get(`from=2024-01-01&to=2024-12-31&event_id=${uno.id}`)).total, 1);
    const none = await get('from=2024-01-01&to=2024-12-31&event_id=none');
    assert.equal(none.total, 1, 'the report linked to no disaster');
    assert.ok(none.active_now >= 1, 'active now, linked to no disaster');
    assert.equal((await get(`event_id=${uno.id}`)).active_now, 0);
  });

  it('past evacuee lists: the filled LGU form, tied to one disaster, grouped into families, linked to the registry', async () => {
    const carlo = await verifiedCitizen(app, { first: 'Carlo', last: 'Pruebason', mobile: '09175550301', barangay: 'Tawad' }); // born 1988-03-15
    const form = buildWorkbook(templateBytes(), FORM_PEOPLE, { today: '2024-10-21', partial: null }, new Date('2024-10-21T00:00:00Z'));
    const p = await parse('evacuees', 'Pre-DisasterProfile-sample.xlsx', form);
    assert.equal(p.header_row, 6);
    assert.deepEqual(p.row_numbers, [7, 8, 9, 10, 11], 'the filled rows only: the form’s empty rows and TOTAL row are left out');
    assert.equal(p.columns[40], 'PERSON WITH DISABILITY · Male');
    const f = p.suggested_mapping.fields;
    assert.deepEqual(
      [
        f['centre'],
        f['family_no'],
        f['last_name'],
        f['first_name'],
        f['middle_name'],
        f['suffix'],
        f['relationship'],
        f['birthdate'],
        f['sex'],
      ],
      [0, 1, 2, 3, 4, 5, 6, 7, 10],
    );
    assert.deepEqual([f['pwd'], f['pwd_female'], f['solo_parent'], f['solo_parent_female'], f['four_ps']], [40, 41, 44, 45, 53]);
    assert.equal(p.rows[0]![7], '1985-02-03');

    const noContext = await call('POST', '/staff/imports/evacuees/check', sa, { mapping: { fields: f }, rows: rowsOf(p) });
    assert.equal(noContext.json().error.code, 'CONTEXT_REQUIRED');
    assert.equal(
      (
        await call('POST', '/staff/imports/disasters/check', sa, {
          mapping: { fields: {} },
          rows: rowsOf(p).slice(0, 1),
          context: { event_id: uno.id },
        })
      ).statusCode,
      400,
      'other kinds take no context',
    );
    const ctx = { event_id: uno.id };
    const by = await check('evacuees', p, ctx);
    assert.match(by[7]!.messages[0]!, /^Family 1 \(3 people, head Ana Sampleton\): head\./);
    assert.match(by[9]!.messages[0]!, /^Family 1 .*: member\./);
    assert.equal(by[10]!.outcome, 'linked');
    assert.match(by[10]!.messages[0]!, /^Family 2 \(2 people, head Carlo Pruebason\): head\. Same person as Carlo Pruebason/);

    // Family 1 split across two batches: its third member still joins it.
    const { id, out } = await run('evacuees', p, ctx, [
      [7, 8],
      [9, 10, 11],
    ]);
    imports['evacuees'] = id;
    assert.deepEqual(
      [7, 8, 9, 10, 11].map((n) => out[n]!.outcome),
      ['created', 'created', 'created', 'linked', 'created'],
    );
    const recs = await app.deps.store.repo(C.evacueeRecords).find({ where: { import_id: id } });
    const of = (first: string) => recs.find((r) => r.first_name === first)!;
    assert.equal(of('Lola').family_key, of('Ana').family_key);
    assert.notEqual(of('Carlo').family_key, of('Ana').family_key);
    assert.equal(of('Dina').family_key, of('Carlo').family_key);
    assert.equal(of('Dina').centre, 'Sample Centre B', 'a blank centre takes the family’s');
    const ind = await app.deps.store.repo(C.individuals).findOne({ account_id: carlo.accountId });
    assert.deepEqual(of('Carlo').person_link, { kind: 'individual', id: ind!.id });

    const list = await call('GET', `/staff/disasters/${uno.id}/evacuee-records`, sa);
    assert.equal(list.statusCode, 200, list.body);
    const t = list.json().totals;
    assert.deepEqual([t.families, t.people], [2, 5]);
    assert.deepEqual(t.by_centre, [
      { centre: 'Sample Centre A', families: 1, people: 3 },
      { centre: 'Sample Centre B', families: 1, people: 2 },
    ]);
    assert.deepEqual(t.sectors, { pwd: 1, solo_parents: 1, four_ps: 1, pregnant: 0, lactating: 0, seniors: 1 });
    assert.deepEqual(
      list.json().items.map((i: { first_name: string; is_head: boolean }) => [i.first_name, i.is_head]),
      [
        ['Ana', true],
        ['Ben', false],
        ['Lola', false],
        ['Carlo', true],
        ['Dina', false],
      ],
    );
    const narrowed = await call('GET', `/staff/disasters/${uno.id}/evacuee-records?centre=Sample%20Centre%20B&q=dina`, sa);
    assert.deepEqual(
      narrowed.json().items.map((i: { name: string }) => i.name),
      ['Dina Pruebason'],
    );
    assert.equal(
      (await call('GET', `/staff/disasters/${uno.id}/evacuee-records`, bearer(await signIn(app, staff('mdrrmo-head'))))).statusCode,
      200,
      'the MDRRMO head can open Reports & executive',
    );

    assert.deepEqual((await call('GET', `/staff/disasters/${uno.id}`, sa)).json().figures.evacuees_recorded, { families: 2, people: 5 });
    assert.equal((await call('GET', `/staff/disasters/${dos.id}`, sa)).json().figures.evacuees_recorded.people, 0);
    const s = await call('POST', `/staff/disasters/${uno.id}/sitreps`, sa, { client_uuid: randomUUID() });
    assert.equal(s.statusCode, 201, s.body);
    assert.deepEqual(s.json().content.evacuees_recorded, { families: 2, people: 5 });
    const csv = await app.inject({ method: 'GET', url: `/api/v1/staff/disaster-sitreps/${s.json().id}/export`, headers: sa });
    assert.match(csv.body, /Evacuees on record \(imported lists\),All,People,5/);

    const again = await run('evacuees', await parse('evacuees', 'Pre-DisasterProfile-sample.xlsx', form), ctx);
    assert.ok(Object.values(again.out).every((o) => o.outcome === 'duplicate'));
    assert.match(again.out[7]!.message, /already listed for Sample Typhoon Uno/);
  });

  it('evacuee lists: the form’s empty numbered lines are blank lines, skipped and counted; a real row without a name still fails', async () => {
    const form = savedWithoutResults(
      buildWorkbook(templateBytes(), FORM_PEOPLE, { today: '2024-10-21', partial: null }, new Date('2024-10-21T00:00:00Z')),
      [12, 13, 20],
    );
    const table = readTable(form);
    assert.equal(table[12]![1], '7', 'the test file has numbering in Family #');
    assert.ok(
      table[12]!.slice(8).every((c) => c === '' || c === 'Please choose'),
      'and its formulas read as empty, not 0',
    );
    const p = await parse('evacuees', 'Pre-DisasterProfile-saved.xlsx', form);
    assert.deepEqual(p.row_numbers, [7, 8, 9, 10, 11], 'the families only');
    assert.equal((p as Parsed & { blank_lines: number }).blank_lines, 25, 'rows 12 to 36 of the form');

    // A client that sends the blank lines anyway (as the QA file read before this fix: formula results as 0).
    const blank = (n: number) => {
      const c = Array<string>(56).fill('');
      c[1] = String(n - 6);
      c[8] = '0';
      for (let i = 22; i <= 35; i++) c[i] = '0';
      c[55] = 'Please choose';
      return { row_no: n, values: c };
    };
    const nameless = Array<string>(56).fill('');
    nameless[6] = 'Son';
    nameless[7] = '2015-06-07';
    nameless[8] = '0';
    nameless[55] = 'Please choose';
    const rows = [blank(13), blank(14), blank(36), { row_no: 15, values: nameless }];
    const ctx = { event_id: uno.id };
    const c = await call('POST', '/staff/imports/evacuees/check', sa, {
      mapping: { fields: p.suggested_mapping.fields },
      rows,
      context: ctx,
    });
    assert.equal(c.statusCode, 200, c.body);
    assert.deepEqual(c.json().summary, { ok: 0, error: 1, duplicate: 0, linked: 0, possible: 0, blank: 3 });
    assert.deepEqual(
      c.json().items.map((i: { row_no: number }) => i.row_no),
      [15],
      'no item for a blank line',
    );
    assert.match(c.json().items[0].messages.join(' '), /Last name is missing\. First name is missing\./);

    const s = await call('POST', '/staff/imports', sa, {
      client_uuid: randomUUID(),
      kind: 'evacuees',
      filename: 'saved.xlsx',
      columns: p.columns,
      mapping: { fields: p.suggested_mapping.fields },
      context: ctx,
    });
    assert.equal(s.statusCode, 201, s.body);
    const r = await call('POST', `/staff/imports/${s.json().id}/rows`, sa, { rows });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(
      r
        .json()
        .items.map((i: { row_no: number; outcome: string; message: string }) => [
          i.row_no,
          i.outcome,
          i.outcome === 'skipped' ? i.message : '',
        ]),
      [
        [13, 'skipped', 'Blank line: skipped.'],
        [14, 'skipped', 'Blank line: skipped.'],
        [36, 'skipped', 'Blank line: skipped.'],
        [15, 'failed', ''],
      ],
    );
    assert.equal(r.json().import.counts.failed, 1);
    assert.equal((await app.deps.store.repo(C.evacueeRecords).find({ where: { import_id: s.json().id } })).length, 0);

    // Other kinds keep a 0 as a value: a residents row of zeros still needs fixing.
    const res = await call('POST', '/staff/imports/residents/check', sa, {
      mapping: { fields: { last_name: 0, first_name: 1, birthdate: 2, barangay: 3 } },
      rows: [{ row_no: 2, values: ['0', '0', '', '0'] }],
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual([res.json().summary.blank, res.json().summary.error], [0, 1]);
  });

  it('undo: imported reports go; a disaster stays while records point at it', async () => {
    const u = await call('POST', `/staff/imports/${imports['incidents']}/undo`, sa, { reason: 'Synthetic test undo' });
    assert.equal(u.statusCode, 200, u.body);
    assert.deepEqual(u.json().undo_kept, []);
    assert.equal(await app.deps.store.repo(C.incidents).findOne({ ref: 'IR-2024-0001' }), null);
    assert.equal((await call('GET', `/staff/disasters/${uno.id}`, sa)).json().figures.incidents.total, 0);
    const d = await call('POST', `/staff/imports/${imports['disasters']}/undo`, sa, { reason: 'Synthetic test undo' });
    assert.equal(d.statusCode, 200, d.body);
    assert.equal(d.json().undo_kept.length, 1);
    assert.match(d.json().undo_kept[0].reason, /Sample Typhoon Uno has SitReps, evacuee lists linked to it now/);
    assert.ok(await app.deps.store.repo(C.damageEvents).get(uno.id));
    assert.equal(await app.deps.store.repo(C.damageEvents).get(dos.id), null);
    const e = await call('POST', `/staff/imports/${imports['evacuees']}/undo`, sa, { reason: 'Synthetic test undo' });
    assert.equal(e.statusCode, 200, e.body);
    assert.equal((await app.deps.store.repo(C.evacueeRecords).find({ where: { event_id: uno.id } })).length, 0);
  });
  it('evacuee lists: a family whose head row needs fixing is held whole; the corrected file adds it once, and joins an earlier part', async () => {
    const ctx = { event_id: uno.id };
    const head = 'Evacuation center,Family #,Surname,First name,Relationship,Date of birth,Sex';
    const BAD = [
      head,
      'Sample Hall Q,,Samplebad,,Head,1980-01-02,MALE',
      ',,Samplebad,Okay,Wife,1982-03-04,FEMALE',
      ',,Samplebad,Junior,Son,2010-05-06,MALE',
      ',,Samplebad,Lita,Daughter,2012-07-08,FEMALE',
      'Sample Hall Q,,Samplegood,Pedro,Head,1975-01-01,MALE',
    ].join('\r\n');
    const FIXED = BAD.replace('Samplebad,,Head', 'Samplebad,Mario,Head');
    const bad = await parse('evacuees', 'evacuees-badrows.csv', BAD);
    const by = await check('evacuees', bad, ctx);
    assert.deepEqual(
      [2, 3, 4, 5, 6].map((n) => by[n]!.outcome),
      ['error', 'error', 'error', 'error', 'ok'],
      'the preview holds the family as the import will',
    );
    assert.match(by[3]!.messages[0]!, /^Family not saved because the head’s row \(row 2\) needs fixing/);
    const first = await run('evacuees', bad, ctx, [
      [2, 3],
      [4, 5, 6],
    ]);
    assert.deepEqual(
      [2, 3, 4, 5, 6].map((n) => first.out[n]!.outcome),
      ['failed', 'failed', 'failed', 'failed', 'created'],
      'held across batches too',
    );
    assert.match(first.out[5]!.message, /Family not saved because the head’s row \(row 2\) needs fixing/);
    const fixed = await run('evacuees', await parse('evacuees', 'evacuees-corrected.csv', FIXED), ctx);
    assert.deepEqual(
      [2, 3, 4, 5, 6].map((n) => fixed.out[n]!.outcome),
      ['created', 'created', 'created', 'created', 'duplicate'],
    );
    const totals = async () => (await call('GET', `/staff/disasters/${uno.id}/evacuee-records`, sa)).json().totals;
    assert.deepEqual([(await totals()).families, (await totals()).people], [2, 5], 'one Samplebad family, not two');

    // A family partly saved by an older import (its members, under no centre): the corrected file's head joins it.
    const fixedUndo = await call('POST', `/staff/imports/${fixed.id}/undo`, sa, { reason: 'Synthetic test undo' });
    assert.equal(fixedUndo.statusCode, 200, fixedUndo.body);
    assert.deepEqual(fixedUndo.json().undo_removed, { created: 4, linked: 0 }, 'undo says what it removed');
    assert.equal(fixedUndo.json().counts.created, 4, 'the counts keep what the import did');
    const repo = app.deps.store.repo(C.evacueeRecords);
    const older = randomUUID();
    for (const [i, [firstName, rel, born]] of [
      ['Okay', 'Wife', '1982-03-04'],
      ['Junior', 'Son', '2010-05-06'],
      ['Lita', 'Daughter', '2012-07-08'],
    ].entries())
      await repo.insert({
        event_id: uno.id,
        import_id: older,
        file_row: i + 3,
        centre: '',
        family_key: `${older}:2`,
        is_head: false,
        last_name: 'Samplebad',
        first_name: firstName!,
        middle_name: null,
        suffix: null,
        relationship: rel!,
        birthdate: born!,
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
        person_key: `${personNameKey(firstName!, 'Samplebad')}|${born}`,
        person_link: null,
      });
    const merged = await run('evacuees', await parse('evacuees', 'evacuees-corrected.csv', FIXED), ctx);
    assert.deepEqual(
      [2, 3, 4, 5, 6].map((n) => merged.out[n]!.outcome),
      ['created', 'duplicate', 'duplicate', 'duplicate', 'duplicate'],
    );
    assert.match(merged.out[2]!.message, /joins the family already listed from an earlier import/);
    const t = await totals();
    assert.deepEqual([t.families, t.people], [2, 5], 'the head joined the older members: still two families');
    const family = (await repo.find({ where: { event_id: uno.id } })).filter((r) => r.last_name === 'Samplebad');
    assert.equal(new Set(family.map((r) => r.family_key)).size, 1);
    assert.ok(
      family.every((r) => r.centre === 'Sample Hall Q'),
      'the members listed under no centre take the head’s',
    );
  });

  it('25 Dec 2026: with no date of birth the name extension tells father and son apart, and a list sent again doubles nobody', async () => {
    const ctx = { event_id: uno.id };
    const list = (...rows: string[]) =>
      ['Evacuation center,Family #,Surname,First name,Name extension,Relationship,Date of birth,Sex', ...rows].join('\r\n');
    const p = await parse(
      'evacuees',
      'evacuees-no-birthdates.csv',
      list(
        'Sample Hall R,,Samplename,Jose,Sr.,Head,,MALE',
        ',,Samplename,Jose,JR,Son,,MALE',
        ',,Samplename,Nena,N/A,Daughter,,FEMALE',
        ',,Samplename,Nena,,Daughter,,FEMALE',
      ),
    );
    const by = await check('evacuees', p, ctx);
    assert.deepEqual(
      [2, 3, 4, 5].map((n) => by[n]!.outcome),
      ['ok', 'ok', 'ok', 'duplicate'],
    );
    assert.equal(
      by[5]!.messages[0],
      'Same name as row 4 and no date of birth on either. If they are two people, add their dates of birth and check again.',
    );
    const first = await run('evacuees', p, ctx);
    assert.deepEqual(
      [2, 3, 4, 5].map((n) => first.out[n]!.outcome),
      ['created', 'created', 'created', 'duplicate'],
    );
    assert.ok(Object.values(await check('evacuees', p, ctx)).every((r) => r.outcome === 'duplicate'));
    assert.ok(Object.values((await run('evacuees', p, ctx)).out).every((r) => r.outcome === 'duplicate'));

    // Another Jose Samplename in a later list, told apart by "III": his family is his own, not the first one's.
    const later = list('Sample Hall S,,Samplename,Jose,III,Head,,MALE', ',,Samplename,Tala,,Daughter,,FEMALE');
    const out = (await run('evacuees', await parse('evacuees', 'evacuees-namesake.csv', later), ctx)).out;
    assert.deepEqual(
      [2, 3].map((n) => out[n]!.outcome),
      ['created', 'created'],
    );
    const saved = (await app.deps.store.repo(C.evacueeRecords).find({ where: { event_id: uno.id } })).filter(
      (r) => r.last_name === 'Samplename',
    );
    const familyOf = (first_name: string, suffix: string | null = null) =>
      saved.find((r) => r.first_name === first_name && r.suffix === suffix)!.family_key;
    assert.equal(saved.length, 5);
    assert.equal(familyOf('Jose', 'JR'), familyOf('Jose', 'Sr.'));
    assert.equal(familyOf('Tala'), familyOf('Jose', 'III'));
    assert.notEqual(familyOf('Tala'), familyOf('Jose', 'Sr.'));
  });

  it('26 Dec 2026: a mobile number that lost its first 0 in Excel gets it back; any other contact stays as typed', async () => {
    const LIST = [
      'Evacuation center,Surname,First name,Relationship,Date of birth,Contact number',
      'Sample Hall Z,Samplephone,Lost,Head,1970-01-02,9170000143',
      'Sample Hall Z,Samplephone,Whole,Son,1999-01-02,0917-000-0144',
      'Sample Hall Z,Samplephone,Land,Daughter,2001-01-02,Neighbor 056-000-0000',
      'Sample Hall Z,Samplephone,None,Daughter,2003-01-02,',
    ].join('\r\n');
    const done = await run('evacuees', await parse('evacuees', 'evacuees-phones.csv', LIST), { event_id: uno.id });
    const saved = await app.deps.store.repo(C.evacueeRecords).find({ where: { import_id: done.id } });
    assert.deepEqual(Object.fromEntries(saved.map((x) => [x.first_name, x.contact])), {
      Lost: '09170000143',
      Whole: '09170000144',
      Land: 'Neighbor 056-000-0000',
      None: null,
    });
    const undone = await call('POST', `/staff/imports/${done.id}/undo`, sa, { reason: 'Synthetic test undo' });
    assert.equal(undone.statusCode, 200, undone.body);
  });

  it('an import keeps the file’s row count, so a summary can say how many rows were never sent', async () => {
    const p = await parse('disasters', 'past-disasters-sample.csv', DISASTERS);
    const s = await call('POST', '/staff/imports', sa, {
      client_uuid: randomUUID(),
      kind: 'disasters',
      filename: 'partial.csv',
      columns: p.columns,
      mapping: { fields: p.suggested_mapping.fields },
      total_rows: p.rows.length,
    });
    assert.equal(s.statusCode, 201, s.body);
    assert.equal(s.json().total_rows, 4);
    assert.equal(s.json().undo_removed, null);
    const r = await call('POST', `/staff/imports/${s.json().id}/rows`, sa, { rows: rowsOf(p).slice(0, 1) });
    assert.equal(r.statusCode, 200, r.body);
    const got = (await call('GET', `/staff/imports/${s.json().id}`, sa)).json();
    const sent = Object.values(got.counts as Record<string, number>).reduce((a, b) => a + b, 0);
    assert.deepEqual([got.status, got.total_rows, sent], ['open', 4, 1], '3 rows never sent');
    assert.equal(
      (
        await call('POST', '/staff/imports', sa, {
          client_uuid: randomUUID(),
          kind: 'disasters',
          filename: 'x.csv',
          mapping: { fields: p.suggested_mapping.fields },
          total_rows: 0,
        })
      ).statusCode,
      400,
    );
  });
});
