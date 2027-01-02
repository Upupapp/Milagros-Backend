// The registry as Esperanza runs it (Kim, 24 Nov 2026): everyone in one list (resident records and household members),
// its list exports, the Population Summary and Profiling Coverage reports, adding one resident by hand, and the
// resident import's "fill in what existing records are missing". Synthetic data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { readTable } from '../../src/lib/xlsx-read.ts';
import { xlsxBook, type Cell } from '../../src/lib/xlsx.ts';
import { scanAll } from '../../src/modules/duplicates/matcher.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { pdfTextOf } from '../file-text.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, verifiedCitizen, type H } from '../request-helpers.ts';

const HEADERS = [
  'Household no.',
  'Last name',
  'First name',
  'Middle name',
  'Relationship to head',
  'Sex',
  'Birthdate',
  'Civil status',
  'Barangay',
  'Purok / sitio',
  'Occupation',
  'Senior citizen',
  'Farmer',
];
const FILE: Cell[][] = [
  ['REG-1', 'Registrado', 'Elena', 'Cruz', 'Head', 'Female', { date: '1950-03-01' }, 'Widowed', 'Tawad', 'Purok 2', 'Vendor', 'No', 'No'],
  ['REG-1', 'Registrado', 'Paolo', 'Cruz', 'Son', 'Male', { date: '2020-06-15' }, 'Single', 'Tawad', 'Purok 2', '', 'No', 'No'],
  ['REG-2', 'Listahan', 'Mario', '', 'Head', 'Male', { date: '1985-09-09' }, 'Married', 'Tawad', 'Purok 4', 'Farmer', 'No', 'Yes'],
];
const xlsxOf = (rows: Cell[][]) =>
  xlsxBook([{ sheet: 'Registry', title: '', meta: [], columns: HEADERS.map((h) => ({ header: h, width: 14 })), rows, plain: true }]);

describe('registry like Esperanza', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let mswdo2: H;

  async function importFile(rows: Cell[][], context?: Record<string, unknown>) {
    const p = await call('POST', '/staff/imports/residents/parse', sa, {
      filename: 'registry.xlsx',
      content_base64: xlsxOf(rows).toString('base64'),
    });
    assert.equal(p.statusCode, 200, p.body);
    const parsed = p.json();
    const start = await call('POST', '/staff/imports', sa, {
      client_uuid: randomUUID(),
      kind: 'residents',
      filename: 'registry.xlsx',
      columns: parsed.columns,
      mapping: parsed.suggested_mapping,
      ...(context ? { context } : {}),
    });
    assert.equal(start.statusCode, 201, start.body);
    const rows_ = parsed.rows.map((values: string[], i: number) => ({ row_no: parsed.row_numbers[i], values }));
    const saved = await call('POST', `/staff/imports/${start.json().id}/rows`, sa, { rows: rows_ });
    assert.equal(saved.statusCode, 200, saved.body);
    const fin = await call('POST', `/staff/imports/${start.json().id}/finish`, sa, {});
    assert.equal(fin.statusCode, 200, fin.body);
    return { imp: fin.json(), items: saved.json().items as Array<{ outcome: string; message: string }> };
  }

  before(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-11-24T02:00:00.000Z') });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
    await importFile(FILE);
  });
  after(() => app.close());

  it('lists everyone: resident records and household members, with sectors and Esperanza’s filters', async () => {
    const all = await call('GET', '/staff/registry/people?barangay=Tawad&limit=100', sa);
    assert.equal(all.statusCode, 200, all.body);
    const people = all.json().items as Array<{
      name: string;
      kind: string;
      resident_no: string | null;
      sectors: string[];
      relationship: string | null;
    }>;
    const paolo = people.find((p) => p.name.startsWith('Paolo'))!;
    assert.equal(paolo.kind, 'member');
    assert.equal(paolo.resident_no, null);
    assert.equal(paolo.relationship, 'Son');
    const elena = people.find((p) => p.name.startsWith('Elena'))!;
    assert.equal(elena.kind, 'resident');
    assert.match(elena.resident_no!, /^MM-RES-2026-\d{4}$/);
    assert.ok(elena.sectors.includes('senior'), 'everyone 60 or older is a senior citizen');
    assert.ok(people.find((p) => p.name.startsWith('Mario'))!.sectors.includes('farmer'));
    const kids = await call('GET', '/staff/registry/people?barangay=Tawad&age=6-12', sa);
    assert.ok(kids.json().items.some((p: { name: string }) => p.name.startsWith('Paolo')));
    const members = await call('GET', '/staff/registry/people?barangay=Tawad&kind=member', sa);
    assert.ok(members.json().items.every((p: { kind: string }) => p.kind === 'member'));
    assert.equal(members.json().counts.residents, 0);
  });

  it('exports the registry and the households as CSV and PDF for Export holders only, and audits it', async () => {
    const csv = await app.inject({
      method: 'GET',
      url: '/api/v1/staff/registry/exports/people?format=csv&barangay=Tawad&sector=farmer',
      headers: sa,
    });
    assert.equal(csv.statusCode, 200, csv.body);
    assert.match(String(csv.headers['content-disposition']), /filename="milagros-resident-registry-tawad-2026-11-24\.csv"/);
    const text = csv.body.replace(/^\uFEFF/, '');
    assert.match(text, /^Resident no\.,Name,Record,Status,Sex,Age/);
    assert.match(text, /Listahan, Mario/);
    assert.doesNotMatch(text, /Registrado/, 'the sector filter applies');
    assert.match(text, /\r\n/);
    const hhAll = await app.inject({ method: 'GET', url: '/api/v1/staff/registry/exports/households?format=csv', headers: sa });
    const hhFarm = await app.inject({
      method: 'GET',
      url: '/api/v1/staff/registry/exports/households?format=csv&sector=farmer',
      headers: sa,
    });
    assert.equal(hhFarm.statusCode, 200, hhFarm.body);
    const lines = (r: { body: string }) => r.body.trim().split('\r\n').length;
    assert.match(hhFarm.body, /Listahan/, 'a farmer’s household stays in');
    assert.ok(lines(hhFarm) < lines(hhAll), 'the sector filter narrows the households export');
    const pdf = await app.inject({ method: 'GET', url: '/api/v1/staff/registry/exports/households?format=pdf', headers: sa });
    assert.equal(pdf.statusCode, 200);
    assert.equal(pdf.rawPayload.subarray(0, 4).toString(), '%PDF');
    const refused = await call('GET', '/staff/registry/exports/people?format=csv', mswdo2);
    assert.equal(refused.statusCode, 403);
    const audit = await app.deps.store.repo(C.auditLog).find({ where: { action: 'registry.export' } });
    assert.ok(audit.length >= 2);
    assert.doesNotMatch(JSON.stringify(audit), /Listahan|Registrado/, 'no personal values in the audit row');
  });

  it('makes the Population Summary with exact counts, signatures, PDF and Excel', async () => {
    const r = await call('GET', '/staff/registry/reports/population-summary?barangay=Tawad&approved_by=Sample%20Punong', sa);
    assert.equal(r.statusCode, 200, r.body);
    const rep = r.json();
    assert.equal(rep.title, 'POPULATION SUMMARY');
    assert.equal(rep.office, 'Barangay Tawad');
    assert.equal(rep.period, 'As of 24 November 2026');
    const ages = rep.sections.find((s: { title: string }) => s.title === 'Residents by age and sex');
    const total = ages.total as number[];
    const people = (await call('GET', '/staff/registry/people?barangay=Tawad&limit=1', sa)).json().total;
    assert.equal(total[4], people, 'the age table counts everyone living in the registry');
    // The Super Admin is not the Barangay Secretary: no position is printed for them.
    assert.deepEqual(
      rep.signatures.map((s: { position: string }) => s.position),
      ['', 'Punong Barangay'],
    );
    const own = await call(
      'GET',
      '/staff/registry/reports/population-summary?barangay=Tawad',
      bearer(await signIn(app, 'tawad1@milagros-admin.test')),
    );
    const mine = (await call('GET', '/staff/users/tawad1', sa)).json();
    assert.equal(own.json().signatures[0].position, mine.role);
    const other = await call(
      'GET',
      '/staff/registry/reports/population-summary?barangay=Tawad&prepared_by=Someone%20Else',
      bearer(await signIn(app, 'tawad1@milagros-admin.test')),
    );
    assert.equal(other.json().signatures[0].position, '');
    assert.equal(rep.signatures[1].name, 'Sample Punong');
    const pdf = await app.inject({
      method: 'GET',
      url: '/api/v1/staff/registry/reports/population-summary?format=pdf&barangay=Tawad',
      headers: sa,
    });
    assert.equal(pdf.rawPayload.subarray(0, 4).toString(), '%PDF');
    const xlsx = await app.inject({ method: 'GET', url: '/api/v1/staff/registry/reports/population-summary?format=xlsx', headers: sa });
    assert.equal(xlsx.statusCode, 200);
    const cells = readTable(xlsx.rawPayload).flat();
    for (const want of [
      'Republic of the Philippines',
      'Municipality of Milagros',
      'POPULATION SUMMARY',
      'Residents by barangay',
      'Municipal Mayor',
    ])
      assert.ok(cells.includes(want), want);
    assert.equal((await call('GET', '/staff/registry/reports/population-summary?format=pdf', mswdo2)).statusCode, 403);
  });

  it('makes Profiling Coverage per barangay with totals (CSV, PDF)', async () => {
    const r = await call('GET', '/staff/registry/reports/profiling-coverage', sa);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().rows.length, 27, 'all 27 barangays');
    const tawad = r.json().rows.find((x: string[]) => x[0] === 'Tawad');
    assert.ok(Number(tawad[1]) >= 3);
    const csv = await app.inject({ method: 'GET', url: '/api/v1/staff/registry/reports/profiling-coverage?format=csv', headers: sa });
    assert.match(csv.body, /Total: residents,\d+/);
    assert.equal((await call('GET', '/staff/registry/reports/profiling-coverage?format=xlsx', sa)).statusCode, 400);
  });

  it('adds one resident by hand (Edit only), with a household; the same person again is refused', async () => {
    const body = {
      firstName: 'Walkin',
      lastName: 'Sample',
      birthdate: '1992-04-04',
      sex: 'Male',
      barangay: 'Tawad',
      classes: ['Registered Voter'],
    };
    const r = await call('POST', '/staff/residents', sa, body);
    assert.equal(r.statusCode, 201, r.body);
    const acc = await app.deps.store.repo(C.residentAccounts).get(r.json().id);
    assert.equal(acc!.user_id, null);
    assert.ok(await app.deps.store.repo(C.households).findOne({ owner_account_id: acc!.id }));
    const voter = (await call('GET', '/staff/registry/people?barangay=Tawad&sector=voter', sa)).json().items;
    assert.ok(voter.some((p: { name: string }) => p.name === 'Walkin Sample'));
    const again = await call('POST', '/staff/residents', sa, body);
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().error.code, 'ALREADY_IN_REGISTRY');
    assert.equal((await call('POST', '/staff/residents', mswdo2, { ...body, firstName: 'Other' })).statusCode, 403);
  });

  it('somebody whose account was deleted at their request can be added again: their old record is closed for good', async () => {
    const who = await verifiedCitizen(app, { first: 'Adelaida', last: 'Bumalik', mobile: '09175550466', barangay: 'Tawad' });
    const body = { firstName: 'Adelaida', lastName: 'Bumalik', birthdate: '1988-03-15', sex: 'Female', barangay: 'Tawad', classes: [] };
    const add = () => call('POST', '/staff/residents', sa, body);
    assert.equal((await add()).json().error?.code, 'ALREADY_IN_REGISTRY');
    const del = await call('DELETE', '/citizen/account', who.h, { reason: 'Synthetic test' });
    assert.equal(del.statusCode, 202, del.body);
    for (const step of ['verify', 'complete']) {
      const done = await call('POST', `/staff/privacy-requests/${del.json().id}/${step}`, sa, { note: 'Resident ID checked at the hall' });
      assert.equal(done.statusCode, 200, done.body);
    }
    await app.deps.background.drain();
    // The barangay's list brings them back as well: a new record, not a household saved under the closed one.
    const list = [['REG-8', 'Bumalik', 'Adelaida', '', 'Head', 'Female', { date: '1988-03-15' }, 'Single', 'Tawad', '', '', 'No', 'No']];
    const p = (
      await call('POST', '/staff/imports/residents/parse', sa, {
        filename: 'registry.xlsx',
        content_base64: xlsxOf(list).toString('base64'),
      })
    ).json();
    const rows = p.rows.map((values: string[], i: number) => ({ row_no: p.row_numbers[i], values }));
    const checked = await call('POST', '/staff/imports/residents/check', sa, { mapping: p.suggested_mapping, rows });
    assert.match(checked.json().items?.[0]?.messages[0], /^New registry record/, checked.body);
    const again = await add();
    assert.equal(again.statusCode, 201, again.body);
    assert.notEqual(again.json().resident_no, who.residentNo);
    assert.equal((await add()).json().error?.code, 'ALREADY_IN_REGISTRY', 'the new record counts from then on');
    // Nor is the closed account paired with the new record at night: "Same person" would have blocked the new one.
    await scanAll(app.deps.store, app.deps.clock);
    const paired = (await app.deps.store.repo(C.duplicateCandidates).all()).flatMap((d) => [d.a_account_id, d.b_account_id]);
    assert.equal(paired.includes(again.json().id), false);
  });

  it('a record settled as a copy: the next list joins the account they use now, and adding by hand names that account', async () => {
    const line = (first: string, relation: string, date: string): Cell[] => {
      return ['REG-9', 'Kopyador', first, '', relation, 'Female', { date }, 'Single', 'Tawad', 'Purok 1', '', 'No', 'No'];
    };
    const list = [line('Rosenda', 'Head', '1988-03-15'), line('Panganay', 'Daughter', '2015-01-02')];
    await importFile(list);
    const { store, background, clock } = app.deps;
    const copy = (await store.repo(C.residentAccounts).findOne({ first_name: 'Rosenda', last_name: 'Kopyador' }))!;
    (clock as ManualClock).advance(60_000); // the list always came first, so the copy is the older record
    const rosenda = await verifiedCitizen(app, { first: 'Rosenda', last: 'Kopyador', mobile: '09175550467', barangay: 'Tawad' });
    await background.drain();
    const pair = (await store.repo(C.duplicateCandidates).findOne({ a_account_id: rosenda.accountId, b_account_id: copy.id }))!;
    const settled = await call('POST', `/staff/duplicates/${pair.id}/resolve`, sa, { decision: 'same', merge_requests: false });
    assert.equal(settled.statusCode, 200, settled.body);

    // The barangay sends its list again, with a new baby.
    const { items } = await importFile([...list, line('Bunso', 'Daughter', '2026-11-20')]);
    assert.match(items[0]!.message, new RegExp(`^Already in the registry as ${rosenda.residentNo};`));
    const listed = async (account: string) =>
      (await store.repo(C.familyMembers).find({ where: { owner_account_id: account } })).map((m) => m.full_name).sort();
    assert.deepEqual(await listed(rosenda.accountId), ['Bunso Kopyador', 'Panganay Kopyador']);
    assert.deepEqual(await listed(copy.id), []);
    const body = { firstName: 'Rosenda', lastName: 'Kopyador', birthdate: '1988-03-15', sex: 'Female', barangay: 'Tawad', classes: [] };
    const byHand = await call('POST', '/staff/residents', sa, body);
    assert.match(byHand.json().error?.message, new RegExp(`^Already in the registry as ${rosenda.residentNo}\\.`), byHand.body);
  });

  it('import: fills in only what an existing record is missing, and undo empties it again', async () => {
    const before = (await app.deps.store.repo(C.individuals).all()).find((i) => i.first_name === 'Mario' && i.last_name === 'Listahan')!;
    assert.equal(before.educational_attainment ?? null, null);
    const again: Cell[][] = [
      ['REG-2', 'Listahan', 'Mario', '', 'Head', 'Female', { date: '1985-09-09' }, 'Single', 'Tawad', 'Purok 9', 'Fisher', 'No', 'Yes'],
    ];
    // The file's sex, civil status, purok and occupation differ, but the record has them: nothing changes.
    const kept = await importFile(again, { on_match: 'fill' });
    assert.equal(kept.items[0]!.outcome, 'duplicate');
    assert.match(kept.items[0]!.message, /nothing was changed/);
    // A blank on the record is filled from the file.
    const ind = await app.deps.store.repo(C.individuals).get(before.id);
    await app.deps.store.repo(C.individuals).update(ind!.id, { occupation: null });
    const fill = await importFile(again, { on_match: 'fill' });
    assert.match(fill.items[0]!.message, /filled in what it was missing: occupation/);
    assert.equal((await app.deps.store.repo(C.individuals).get(before.id))!.occupation, 'Fisher');
    assert.equal((await app.deps.store.repo(C.individuals).get(before.id))!.sex, 'Male', 'what was filled in stays');
    const imp = await call('GET', `/staff/imports/${fill.imp.id}`, sa);
    const undo = await call('POST', `/staff/imports/${fill.imp.id}/undo`, sa, {
      reason: 'Test of undo',
      expected_version: imp.json().version,
    });
    assert.equal(undo.statusCode, 200, undo.body);
    assert.equal((await app.deps.store.repo(C.individuals).get(before.id))!.occupation, null, 'undo empties the filled-in detail');
    const skip = await importFile(again);
    assert.match(skip.items[0]!.message, /nothing was changed/, 'skip is the default');
  });

  it('2 Jan 2027: "Prefer not to say" is its own choice; the counts put it under Not stated beside the sex not recorded, and say how many', async () => {
    const profiled = async () =>
      Number((await call('GET', '/staff/registry/reports/profiling-coverage?barangay=Tawad', sa)).json().rows[0][2]);
    const add = async (firstName: string, sex: string | null) => {
      const r = await call('POST', '/staff/residents', sa, {
        firstName,
        lastName: 'Hindisabi',
        birthdate: '1991-05-05',
        sex,
        civilStatus: 'Single',
        barangay: 'Tawad',
        classes: ['4Ps Beneficiary'],
        four_ps_since: '2019-03',
      });
      assert.equal(r.statusCode, 201, r.body);
      return r.json().id as string;
    };
    const start = await profiled();
    const kit = await add('Kit', 'Prefer not');
    assert.equal(await profiled(), start + 1, 'an answer: the record counts as profiled');
    await add('Ariel', null);
    assert.equal(await profiled(), start + 1, 'no answer yet: not profiled');
    const stored = (await app.deps.store.repo(C.individuals).findOne({ account_id: kit }))!;
    assert.deepEqual([stored.sex, stored.four_ps_since], ['Prefer not', '2019-03']);

    const found = async (sex: string) =>
      (await call('GET', `/staff/registry/people?barangay=Tawad&q=Hindisabi&sex=${sex}`, sa))
        .json()
        .items.map((p: { first_name: string; sex: string | null }) => [p.first_name, p.sex]);
    assert.deepEqual(await found('Prefer%20not'), [['Kit', 'Prefer not']]);
    assert.deepEqual(await found('not_recorded'), [['Ariel', null]]);
    assert.deepEqual([await found('Male'), await found('Female')], [[], []]);

    const count = async (sex: string) =>
      (await call('GET', `/staff/registry/people?barangay=Tawad&limit=1&sex=${sex}`, sa)).json().total as number;
    const male = await count('Male'),
      female = await count('Female'),
      unknown = await count('not_recorded'),
      prefer = await count('Prefer%20not');
    assert.equal(prefer, 1);
    const rep = (await call('GET', '/staff/registry/reports/population-summary?barangay=Tawad', sa)).json();
    const ages = rep.sections.find((s: { title: string }) => s.title === 'Residents by age and sex');
    assert.deepEqual(ages.columns, ['Age group', 'Male', 'Female', 'Not stated', 'Total']);
    assert.deepEqual(ages.total, ['Total', male, female, unknown + prefer, male + female + unknown + prefer]);
    assert.ok(ages.note.startsWith(`Not stated: ${unknown} not recorded yet, 1 prefer not to say. `), ages.note);
    assert.match(rep.summary[0], /, and \d+ with sex not recorded and 1 who prefer not to say, in \d+ households? and /);
    const all = (await call('GET', '/staff/registry/reports/population-summary', sa)).json();
    const places = all.sections.find((s: { title: string }) => s.title === 'Residents by barangay');
    assert.equal(places.columns[3], 'Not stated');
    assert.match(places.note, /^Not stated: [\d,]+ not recorded yet, 1 prefer not to say\.$/);

    const csv = await app.inject({
      method: 'GET',
      url: '/api/v1/staff/registry/exports/people?format=csv&barangay=Tawad&q=Hindisabi',
      headers: sa,
    });
    const [header, ...people] = readTable(csv.rawPayload);
    assert.equal(header!.at(-1), '4Ps member since');
    const [sex, since] = [header!.indexOf('Sex'), header!.indexOf('4Ps member since')];
    assert.deepEqual(
      people.map((r) => [r[1], r[sex], r[since]]),
      [
        ['Hindisabi, Ariel', '', 'March 2019'],
        ['Hindisabi, Kit', 'Prefer not to say', 'March 2019'],
      ],
    );
  });

  it('2 Jan 2027: adding somebody by hand keeps a 4Ps date only with the 4Ps mark, and refuses a month that has not come', async () => {
    const body = { firstName: 'Petsa', lastName: 'Walangmarka', birthdate: '1990-02-02', sex: 'Male', barangay: 'Tawad' };
    const ahead = await call('POST', '/staff/residents', sa, { ...body, classes: ['4Ps Beneficiary'], four_ps_since: '2026-12' });
    assert.deepEqual([ahead.statusCode, ahead.json().error.message], [400, 'This month has not come yet.']);
    const r = await call('POST', '/staff/residents', sa, { ...body, classes: [], four_ps_since: '2019' });
    assert.equal(r.statusCode, 201, r.body);
    assert.equal((await app.deps.store.repo(C.individuals).findOne({ account_id: r.json().id }))!.four_ps_since, null);
  });

  it('2 Jan 2027: the Households files name everyone who lives there, as many as Members', async () => {
    const file = (format: string) =>
      app.inject({ method: 'GET', url: `/api/v1/staff/registry/exports/households?format=${format}&barangay=Tawad`, headers: sa });
    const [header, ...rows] = readTable((await file('csv')).rawPayload);
    assert.equal(header!.at(-1), 'Names of members');
    const [members, names] = [header!.indexOf('Members'), header!.indexOf('Names of members')];
    assert.ok(rows.length >= 3);
    for (const r of rows) assert.equal((r[names] ?? '').split('; ').filter(Boolean).length, Number(r[members]), r.join(' | '));
    const elena = rows.find((r) => r[names]?.startsWith('Elena'));
    assert.equal(elena?.[names], 'Elena Cruz Registrado (Head); Paolo Cruz Registrado (Son)');
    const paper = pdfTextOf((await file('pdf')).rawPayload).replace(/\s+/g, ' ');
    for (const want of ['Who lives there', 'Elena', 'Paolo']) assert.ok(paper.includes(want), want);
    assert.ok(!paper.includes('Monthly income'), 'the thin columns are in the CSV only');
  });

  // Last in this describe: it adds records in another barangay.
  it('E2E 10 Dec 2026: reads only the records in view (no whole-table reads) and answers exactly as before', async () => {
    const read = async () => {
      const people = await call('GET', '/staff/registry/people?barangay=Tawad&limit=100', sa);
      assert.equal(people.statusCode, 200, people.body);
      const hh = await app.inject({
        method: 'GET',
        url: '/api/v1/staff/registry/exports/households?format=csv&barangay=Tawad',
        headers: sa,
      });
      assert.equal(hh.statusCode, 200, hh.body);
      return { people: people.json(), households: hh.body };
    };
    // Spy on whole-table reads of the collections the registry joins.
    const watched = new Set([C.individuals, C.households, C.families, C.familyMembers, C.duplicateCandidates].map((c) => c.name));
    const whole: string[] = [];
    const store = app.deps.store;
    const repo = store.repo.bind(store);
    store.repo = ((spec: { name: string }) => {
      const r = repo(spec as never) as unknown as Record<string, unknown>;
      if (!watched.has(spec.name)) return r;
      return new Proxy(r, {
        get(t, k) {
          const v = Reflect.get(t, k);
          if (k === 'all') whole.push(spec.name);
          return typeof v === 'function' ? v.bind(t) : v;
        },
      });
    }) as unknown as typeof store.repo;
    let before;
    try {
      before = await read();
    } finally {
      store.repo = repo as typeof store.repo;
    }
    assert.deepEqual(whole, [], 'the registry reads the accounts in view only');
    assert.ok(before.people.items.length >= 3);
    assert.ok(before.people.items.some((p: { kind: string; household: string | null }) => p.kind === 'member' && p.household));
    // Records in another barangay change nothing in Tawad's answer.
    await importFile([
      ['REG-9', 'Ibangbarangay', 'Rosa', '', 'Head', 'Female', { date: '1990-01-01' }, 'Single', 'Bangad', 'Purok 1', '', 'No', 'No'],
    ]);
    assert.deepEqual(await read(), before);
  });
});

// Kim, 24 Nov 2026: "does that work flawlessly with other features connected to it?" and, on the admin side, a
// resident's previous Dokyu and Tulong applications on their record. One person through the registry, a past Tulong
// record, a later sign-up and Duplicate accounts.
describe('registry with the features connected to it', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  const HH: Cell[][] = [
    [
      'LNK-1',
      'Ugnayan',
      'Rogelio',
      'Mendoza',
      'Head',
      'Male',
      { date: '1978-04-12' },
      'Married',
      'Tawad',
      'Purok 2',
      'Fisherman',
      'No',
      'No',
    ],
    [
      'LNK-1',
      'Ugnayan',
      'Marites',
      'Lopez',
      'Spouse',
      'Female',
      { date: '1982-09-03' },
      'Married',
      'Tawad',
      'Purok 2',
      'Vendor',
      'No',
      'No',
    ],
  ];
  async function run(kind: string, filename: string, b64: string) {
    const p = (await call('POST', `/staff/imports/${kind}/parse`, sa, { filename, content_base64: b64 })).json();
    const start = await call('POST', '/staff/imports', sa, {
      client_uuid: randomUUID(),
      kind,
      filename,
      columns: p.columns,
      mapping: p.suggested_mapping,
    });
    assert.equal(start.statusCode, 201, start.body);
    const saved = await call('POST', `/staff/imports/${start.json().id}/rows`, sa, {
      rows: p.rows.map((values: string[], i: number) => ({ row_no: p.row_numbers[i], values })),
    });
    await call('POST', `/staff/imports/${start.json().id}/finish`, sa, {});
    return { p, items: saved.json().items as Array<{ outcome: string; message: string }> };
  }

  before(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-11-24T02:00:00.000Z') });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    const p = (
      await call('POST', '/staff/imports/residents/parse', sa, { filename: 'hh.xlsx', content_base64: xlsxOf(HH).toString('base64') })
    ).json();
    const start = (
      await call('POST', '/staff/imports', sa, {
        client_uuid: randomUUID(),
        kind: 'residents',
        filename: 'hh.xlsx',
        columns: p.columns,
        mapping: p.suggested_mapping,
      })
    ).json();
    await call('POST', `/staff/imports/${start.id}/rows`, sa, {
      rows: p.rows.map((values: string[], i: number) => ({ row_no: p.row_numbers[i], values })),
    });
    await call('POST', `/staff/imports/${start.id}/finish`, sa, {});
  });
  after(() => app.close());

  it('links a past Tulong record written with the full middle name in one column, and shows it on the resident', async () => {
    const probe = (
      await call('POST', '/staff/imports/tulong_history/parse', sa, {
        filename: 'p.csv',
        content_base64: Buffer.from('Name,Barangay,Assistance type,Date released\nX,Tawad,x,2025-03-10\n').toString('base64'),
      })
    ).json();
    const svc = probe.fields.find((f: { key: string }) => f.key === 'service').options[0];
    const csv = `Name,Barangay,Birthdate,Assistance type,Date released,Status,Amount,Reference no.\nRogelio Mendoza Ugnayan,Tawad,1978-04-12,${svc},2025-03-10,Released,3000,LNK-AICS-1\n`;
    const r = await run('tulong_history', 'logbook.csv', Buffer.from(csv).toString('base64'));
    assert.equal(r.items[0]!.outcome, 'linked', r.items[0]!.message);
    const rog = (await call('GET', '/staff/registry/people?q=Rogelio%20Mendoza&limit=5', sa)).json().items[0];
    const req = await call('GET', `/staff/residents/${rog.account_id}/requests`, sa);
    assert.equal(req.statusCode, 200, req.body);
    assert.equal(req.json().items.length, 1);
    assert.equal(req.json().items[0].source, 'Imported');
    assert.equal(req.json().released_centavos, 300000);
  });

  it('when the person signs up and staff settle the pair as the same person: one record, their family and their past records in the app', async () => {
    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/citizen/register',
      payload: {
        first_name: 'Rogelio',
        middle_name: 'Mendoza',
        last_name: 'Ugnayan',
        birthdate: '1978-04-12',
        sex: 'Male',
        mobile: '09170001234',
        barangay: 'Tawad',
        password: 'Sample-Pass1',
        terms_accepted: true,
      },
    });
    assert.equal(reg.statusCode, 201, reg.body);
    const cit = bearer(reg.json().token);
    await app.deps.background.drain(); // the duplicate check runs after the sign-up
    assert.equal((await call('GET', '/citizen/requests', cit)).json().items.length, 0, 'not theirs in the app until settled');
    const pair = (await call('GET', '/staff/duplicates?status=open', sa))
      .json()
      .items.find((d: { a: { name?: string }; b: { name?: string } }) => JSON.stringify(d).includes('Ugnayan'));
    assert.ok(pair, 'the sign-up is flagged against the imported record');
    const full = (await call('GET', `/staff/duplicates/${pair.id}`, sa)).json();
    const settled = await call('POST', `/staff/duplicates/${pair.id}/resolve`, sa, {
      decision: 'same',
      merge_requests: false, // as the portal sends it: the past records of an imported record come along without asking
      expected_version: full.version,
    });
    assert.equal(settled.statusCode, 200, settled.body);
    const mine = (await call('GET', '/citizen/requests', cit)).json().items;
    assert.equal(mine.length, 1, 'the past Tulong record is in the resident’s app');
    assert.equal(mine[0].status, 'Released');
    const hh = (await call('GET', '/citizen/household', cit)).json();
    assert.ok(
      hh.members.some((m: { firstName: string }) => m.firstName.startsWith('Marites')),
      'the family moved with the record',
    );
    const rows = (await call('GET', '/staff/registry/people?q=Ugnayan&limit=10', sa)).json().items;
    assert.equal(rows.filter((x: { name: string }) => x.name.startsWith('Rogelio')).length, 1, 'counted once');
  });

  it('matches names as Esperanza does', async () => {
    const { namesAgree } = await import('../../src/modules/imports/link.ts');
    assert.ok(namesAgree({ first: 'Rogelio Mendoza', last: 'Bautista' }, { first: 'Rogelio', middle: 'Mendoza', last: 'Bautista' }));
    assert.ok(namesAgree({ first: 'Mark Anthony', last: 'Ocampo' }, { first: 'Mark Anthony', middle: 'Ramos', last: 'Ocampo' }));
    assert.ok(!namesAgree({ first: 'Juan Carlos', last: 'Cruz' }, { first: 'Juan', last: 'Cruz' }));
    assert.ok(!namesAgree({ first: 'Juan', last: 'Cruz' }, { first: 'Juan', last: 'Santos' }));
    assert.ok(namesAgree({ first: 'Ma. Luisa', last: 'dela Cruz' }, { first: 'Ma Luisa', last: 'Dela Cruz' }));
  });
});
