// Historical imports (Kim, 20 Nov 2026): importing the citizen registry from a file. The Super Admin imports a synthetic
// barangay census (an .xlsx with its own column names, under a title row): households become unclaimed registry records
// with their members; mistakes are fixed and re-sent without duplicating anything; a later sign-up pairs with the record.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { readTable } from '../../src/lib/xlsx-read.ts';
import { xlsxBook, type Cell } from '../../src/lib/xlsx.ts';
import { readZip } from '../../src/lib/zip.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import type { CollectionSpec, Row } from '../../src/ports/repository.ts';
import { dataOf } from '../evacuation-fixtures.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';
import { caller, staff, type H } from '../request-helpers.ts';

/** A census sheet the way a barangay keeps one: a title, Tagalog and English headers, a household number per row. */
const HEADERS = [
  'HH No.',
  'Apelyido',
  'Pangalan',
  'Gitnang Pangalan',
  'Relasyon',
  'Kasarian',
  'Kaarawan',
  'Brgy.',
  'Sitio/Purok',
  'Cellphone No.',
  'Senior',
  'Mangingisda',
  'FishR No.',
];
const CENSUS: Cell[][] = [
  [
    'IMP-HH-1',
    'Sampleton',
    'Corazon',
    'Reyes',
    'Head',
    'Female',
    { date: '1958-02-11' },
    'Tawad',
    'Purok 1',
    '0917 555 0101',
    'Yes',
    'No',
    '',
  ],
  ['IMP-HH-1', 'Sampleton', 'Andres', 'Reyes', 'Anak', 'Male', '06/21/1985', 'Brgy. Tawad', 'Purok 1', '', 'No', 'Oo', 'SAMPLE-FR-0101'],
  ['IMP-HH-1', 'Sampleton', 'Liza', '', 'Daughter', 'Female', '31/31/1990', 'Tawad', 'Purok 1', '', '', '', ''],
  ['IMP-HH-2', 'Testero', 'Mario', '', 'Head', 'M', '1970-07-04', 'Atlantis', '', '', '', '', ''],
  ['IMP-HH-2', 'Testero', 'Lina', '', 'Asawa', 'F', '1972-01-30', 'Atlantis', '', '', '', '', ''],
  ['', 'Unoson', 'Pedro', '', '', 'Male', '1980-05-05', 'Matanglad', '', '12345', '', '', ''],
  ['', 'Quiambao', 'Perlita', '', '', 'Female', '2001-02-04', 'Matanglad', '', '', '', '', ''],
  ['', 'Sampleton', 'Corazon', 'Reyes', '', 'Female', '1958-02-11', 'Tawad', '', '', '', '', ''],
];
const xlsxFile = (rows: Cell[][]) =>
  xlsxBook([
    {
      sheet: 'Census',
      title: 'Barangay census (sample)',
      meta: ['Synthetic data for testing'],
      columns: HEADERS.map((h) => ({ header: h, width: 12 })),
      rows,
    },
  ]);
const b64 = (b: Buffer) => b.toString('base64');

describe('historical imports: citizen registry', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let mswdo2: H;
  let parsed: {
    columns: string[];
    rows: string[][];
    row_numbers: number[];
    suggested_mapping: { fields: Record<string, number | null>; values: Record<string, Record<string, string>> };
  };
  let mapping: { fields: Record<string, number | null>; values: Record<string, Record<string, string>> };
  const rowsOf = () => parsed.rows.map((values, i) => ({ row_no: parsed.row_numbers[i]!, values }));
  const start = async (h: H = sa) => {
    const r = await call('POST', '/staff/imports', h, {
      client_uuid: randomUUID(),
      kind: 'residents',
      filename: 'census-sample.xlsx',
      columns: parsed.columns,
      mapping,
    });
    assert.equal(r.statusCode, 201, r.body);
    return r.json() as { id: string; ref: string; version: number };
  };
  const send = (id: string, rows: unknown[]) => call('POST', `/staff/imports/${id}/rows`, sa, { rows });

  before(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-11-20T02:00:00.000Z') });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
    // A resident already registered (the demo's verified resident in Matanglad: same name, birthdate and barangay).
    const perlita = await app.deps.store.repo(C.residentAccounts).findOne({ email: 'perlita.quiambao@example.com' });
    assert.ok(perlita && perlita.barangay === 'Matanglad' && perlita.birthdate === '2001-02-04', 'demo resident as expected');
  });
  after(() => app.close());

  it('offers the standard template: the columns, two example rows and instructions', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/v1/staff/imports/residents/template', headers: sa });
    assert.equal(r.statusCode, 200, r.body);
    assert.match(String(r.headers['content-type']), /spreadsheetml/);
    const rows = readTable(r.rawPayload);
    assert.deepEqual(rows[0]!.slice(0, 4), ['Household no.', 'Last name', 'First name', 'Middle name']);
    assert.equal(rows.length, 3, 'header and two examples');
    const book = [...readZip(r.rawPayload).values()].map((b) => b.toString('utf8')).join(' ');
    assert.match(book, /Instructions/);
    assert.equal(
      (await call('GET', '/staff/imports/residents/template', mswdo2)).json().error.code,
      'MISSING_ACTION',
      'MSWDO staff do not import the registry',
    );
  });

  it('reads the uploaded file: finds the header under the title and matches the columns by their own names', async () => {
    const r = await call('POST', '/staff/imports/residents/parse', sa, {
      filename: 'census-sample.xlsx',
      content_base64: b64(xlsxFile(CENSUS)),
    });
    assert.equal(r.statusCode, 200, r.body);
    parsed = r.json();
    assert.deepEqual(parsed.columns, HEADERS);
    assert.equal(r.json().header_row, 4);
    assert.deepEqual(parsed.row_numbers, [5, 6, 7, 8, 9, 10, 11, 12]);
    assert.equal(parsed.rows[0]![6], '1958-02-11', 'a date cell reads as YYYY-MM-DD');
    const f = parsed.suggested_mapping.fields;
    assert.deepEqual(
      [
        f['household_no'],
        f['last_name'],
        f['first_name'],
        f['middle_name'],
        f['relationship_to_head'],
        f['sex'],
        f['birthdate'],
        f['barangay'],
        f['purok'],
        f['mobile'],
        f['senior'],
        f['fisherfolk'],
        f['fishr_no'],
        f['address'],
      ],
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, null],
    );
    assert.ok(r.json().fields.some((x: { key: string; required: boolean }) => x.key === 'barangay' && x.required));
    // "Atlantis" is no Milagros barangay: staff can say what it means (here, Matanglad), or leave the rows to fail.
    mapping = { fields: f, values: {} };
    const bad = await call('POST', '/staff/imports/residents/parse', sa, {
      filename: 'old.xls',
      content_base64: b64(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])),
    });
    assert.equal(bad.json().error.code, 'FILE_UNREADABLE');
  });

  it('checks before anything is saved: errors, duplicates (in the registry and in the file), and the households', async () => {
    const before = await app.deps.store.repo(C.residentAccounts).count();
    const r = await call('POST', '/staff/imports/residents/check', sa, { mapping, rows: rowsOf() });
    assert.equal(r.statusCode, 200, r.body);
    const by = Object.fromEntries(r.json().items.map((i: { row_no: number; outcome: string; messages: string[] }) => [i.row_no, i]));
    assert.equal(by[5].outcome, 'ok');
    assert.match(by[5].messages[0], /heading household IMP-HH-1 \(3 people\)/);
    assert.equal(by[6].outcome, 'ok', 'Anak + Male → Son');
    assert.equal(by[7].outcome, 'error');
    assert.match(by[7].messages[0], /Date of birth “31\/31\/1990” is not a date/);
    assert.equal(by[8].outcome, 'error');
    assert.match(by[8].messages.join(' '), /Barangay “Atlantis”/);
    assert.equal(by[9].outcome, 'error');
    assert.match(by[9].messages[0], /Barangay “Atlantis”/, 'a member row with its own problem');
    assert.match(by[10].messages.join(' '), /Mobile number “12345”/);
    assert.equal(by[11].outcome, 'duplicate');
    assert.match(by[11].messages[0], /Already in the registry as MM-RES-/);
    assert.equal(by[12].outcome, 'duplicate');
    assert.match(by[12].messages[0], /Same person as row 5/);
    assert.deepEqual(r.json().summary, { ok: 2, error: 4, duplicate: 2, linked: 0, possible: 0, blank: 0 });
    assert.equal(by[6].normalized.relationship_to_head, 'Son');
    // A value remap fixes Atlantis; the mobile number still fails.
    const remapped = await call('POST', '/staff/imports/residents/check', sa, {
      mapping: { ...mapping, values: { barangay: { Atlantis: 'Matanglad' } } },
      rows: rowsOf(),
    });
    assert.deepEqual(remapped.json().summary, { ok: 4, error: 2, duplicate: 2, linked: 0, possible: 0, blank: 0 });
    assert.equal(await app.deps.store.repo(C.residentAccounts).count(), before, 'the dry run writes nothing');
    const missing = await call('POST', '/staff/imports/residents/check', sa, {
      mapping: { fields: { ...mapping.fields, birthdate: null } },
      rows: rowsOf(),
    });
    assert.equal(missing.json().error.code, 'MAPPING_INCOMPLETE');
  });

  let first: { id: string; ref: string };
  it('saves rows in batches; re-sending is safe; failed rows come back as a CSV to fix', async () => {
    first = await start();
    assert.match(first.ref, /^IMP-2026-\d{4}$/);
    // On Firebase staging, sign-ups reserve resident numbers through their own counter, so the next numbers of this
    // sequence can already be taken (found on staging, 20 Nov 2026): take the next two and check the import skips them.
    const seq = await app.deps.store.repo(C.referenceSequences).findOne({ prefix: 'MM-RES', year: 2026 });
    const next = seq?.next_val ?? 1;
    const taken = [next, next + 1].map((n) => `MM-RES-2026-${String(n).padStart(4, '0')}`);
    const others = (await app.deps.store.repo(C.residentAccounts).find({ limit: 50 }))
      .filter((x) => x.email !== 'perlita.quiambao@example.com')
      .slice(0, 2);
    for (const [i, acc] of others.entries())
      await app.deps.store.repo(C.residentAccounts).update(acc.id, { resident_no: taken[i]! }, acc.version);
    const rows = rowsOf();
    // The census's first household in one batch, the rest in another.
    const a = await send(first.id, rows.slice(0, 3));
    assert.equal(a.statusCode, 200, a.body);
    assert.deepEqual(
      a.json().items.map((i: { outcome: string }) => i.outcome),
      ['created', 'created', 'failed'],
    );
    const holder = a.json().items[0];
    assert.match(holder.record_ref, /^MM-RES-2026-\d{4}$/);
    assert.ok(!taken.includes(holder.record_ref), 'a number already held is skipped');
    const b = await send(first.id, rows.slice(3));
    assert.deepEqual(
      b.json().items.map((i: { outcome: string }) => i.outcome),
      ['failed', 'failed', 'failed', 'duplicate', 'duplicate'],
    );
    assert.deepEqual(b.json().import.counts, { created: 2, linked: 0, duplicate: 2, failed: 4, skipped: 0 });
    // The same batch again: the saved rows answer as before and nothing new is made.
    const accounts = await app.deps.store.repo(C.residentAccounts).count();
    const again = await send(first.id, rows.slice(0, 3));
    assert.deepEqual(
      again.json().items.map((i: { outcome: string; replayed: boolean }) => [i.outcome, i.replayed]),
      [
        ['created', true],
        ['created', true],
        ['failed', false],
      ],
    );
    assert.equal(again.json().items[0].record_id, holder.record_id);
    assert.equal(await app.deps.store.repo(C.residentAccounts).count(), accounts);
    // The failed rows, with the reasons and the file's own columns.
    const csv = await app.inject({ method: 'GET', url: `/api/v1/staff/imports/${first.id}/rows.csv`, headers: sa });
    assert.equal(csv.statusCode, 200, csv.body);
    const table = readTable(csv.rawPayload);
    assert.deepEqual(table[0], [...HEADERS, 'Row in file', 'Problem']);
    assert.deepEqual(
      table.slice(1).map((r) => r[13]),
      ['7', '8', '9', '10'],
    );
    assert.match(table[1]![14]!, /not a date/);
    const listed = await call('GET', `/staff/imports/${first.id}/rows?outcome=failed`, sa);
    assert.deepEqual(
      listed.json().items.map((i: { row_no: number }) => i.row_no),
      [7, 8, 9, 10],
    );
  });

  it('a fixed row sent again is saved; the rows saved before are not duplicated', async () => {
    const fixed = rowsOf()
      .slice(2, 3)
      .map((r) => ({ ...r, values: r.values.map((v, i) => (i === 6 ? '1990-12-31' : v)) }));
    const r = await send(first.id, fixed);
    assert.equal(r.json().items[0].outcome, 'created', r.body);
    assert.match(r.json().items[0].message, /Added to the household of Corazon Reyes Sampleton/);
    // Atlantis and the mobile number fixed, then the household sent together.
    const rows = rowsOf();
    const fix = (row: { row_no: number; values: string[] }) => ({
      ...row,
      values: row.values.map((v, i) => (i === 7 && v === 'Atlantis' ? 'Matanglad' : i === 9 && v === '12345' ? '' : v)),
    });
    const r2 = await send(first.id, [fix(rows[3]!), fix(rows[4]!), fix(rows[5]!)]);
    assert.deepEqual(
      r2.json().items.map((i: { outcome: string }) => i.outcome),
      ['created', 'created', 'created'],
      r2.body,
    );
    const fin = await call('POST', `/staff/imports/${first.id}/finish`, sa, {});
    assert.equal(fin.statusCode, 200, fin.body);
    assert.equal(fin.json().status, 'finished');
    assert.deepEqual(fin.json().counts, { created: 6, linked: 0, duplicate: 2, failed: 0, skipped: 0 });
    assert.equal((await send(first.id, rows.slice(0, 1))).json().error.code, 'IMPORT_CLOSED');
    // The whole corrected file as a new import: everyone is already there.
    const second = await start();
    const all = await send(
      second.id,
      rows.map(fix).map((row) => (row.row_no === 7 ? { ...row, values: row.values.map((v, i) => (i === 6 ? '1990-12-31' : v)) } : row)),
    );
    assert.deepEqual(
      all.json().items.map((i: { outcome: string }) => i.outcome),
      Array(8).fill('duplicate'),
      all.body,
    );
  });

  it('imported records are in the registry, its search and the households, as Unverified records with no sign-in', async () => {
    const list = await call('GET', `/staff/residents?imported=true&import_id=${first.id}`, sa);
    assert.equal(list.statusCode, 200, list.body);
    assert.deepEqual(
      list
        .json()
        .items.map((i: { name: string }) => i.name)
        .sort(),
      ['Corazon Reyes Sampleton', 'Mario Testero', 'Pedro Unoson'],
    );
    const corazon = list.json().items.find((i: { name: string }) => i.name === 'Corazon Reyes Sampleton');
    assert.deepEqual(
      [corazon.status, corazon.source, corazon.purok, corazon.mobile, corazon.mobileSource, corazon.classes.includes('Senior Citizen')],
      ['Unverified', 'Imported', 'Purok 1', '09175550101', 'staff', true],
    );
    const account = (await app.deps.store.repo(C.residentAccounts).get(corazon.id))!;
    assert.equal(account.user_id, null);
    assert.ok(
      (await call('GET', '/staff/residents?imported=false&limit=200', sa))
        .json()
        .items.every((i: { source: string }) => i.source !== 'Imported'),
    );
    const search = await call('GET', '/staff/search?q=Sampleton', sa);
    assert.equal(search.statusCode, 200, search.body);
    assert.match(search.body, /Corazon Reyes Sampleton/);
    const hh = await call('GET', '/staff/households?q=Sampleton', sa);
    const row = hh.json().items.find((h: { head_name: string }) => h.head_name === 'Corazon Reyes Sampleton');
    assert.equal(row.members, 3, hh.body);
    const detail = await call('GET', `/staff/households/${row.id}`, sa);
    const members = detail
      .json()
      .families[0].members.map((m: { full_name: string; relationship_to_head: string }) => [m.full_name, m.relationship_to_head]);
    assert.deepEqual(members, [
      ['Andres Reyes Sampleton', 'Son'],
      ['Liza Sampleton', 'Daughter'],
    ]);
    const andres = detail.json().families[0].members[0];
    assert.equal(andres.birthdate, '1985-06-21');
  });

  it('when the person signs up in the app, the duplicate check pairs the sign-up with the imported record (the sign-up is the one kept)', async () => {
    const reg = await call(
      'POST',
      '/citizen/register',
      {},
      {
        first_name: 'Mario',
        last_name: 'Testero',
        birthdate: '1970-07-04',
        sex: 'Male',
        mobile: '09175550188',
        email: 'mario.testero@example.com',
        barangay: 'Matanglad',
        password: 'Sample-Pass1',
        terms_accepted: true,
      },
    );
    assert.equal(reg.statusCode, 201, reg.body);
    await app.deps.background.drain();
    const mine = (await app.deps.store.repo(C.residentAccounts).findOne({ email: 'mario.testero@example.com' }))!;
    const imported = (await app.deps.store.repo(C.residentAccounts).find({ where: { import_id: first.id } })).find(
      (a) => a.first_name === 'Mario',
    )!;
    const pair = await app.deps.store.repo(C.duplicateCandidates).findOne({ a_account_id: mine.id, b_account_id: imported.id });
    assert.ok(pair, 'a duplicate pair: the sign-up kept, the imported record second');
    assert.equal(pair.match.rule, 'name_birthdate_barangay');
    const staffView = await call('GET', `/staff/duplicates/${pair.id}`, sa);
    assert.equal(staffView.statusCode, 200, staffView.body);
    assert.match(staffView.json().sides[1].kind, /^Imported registry record/);
  });

  it('undo removes what the import created, but keeps what changed since', async () => {
    const file = xlsxFile([
      ['UNDO-1', 'Undoson', 'Rita', '', 'Head', 'Female', '1965-01-01', 'Tawad', '', '', '', '', ''],
      ['UNDO-1', 'Undoson', 'Ramon', '', 'Spouse', 'Male', '1964-01-01', 'Tawad', '', '', '', '', ''],
      ['', 'Keepson', 'Kara', '', '', 'Female', '1975-01-01', 'Tawad', '', '', '', '', ''],
    ]);
    parsed = (await call('POST', '/staff/imports/residents/parse', sa, { filename: 'undo.xlsx', content_base64: b64(file) })).json();
    const imp = await start();
    const saved = await send(imp.id, rowsOf());
    assert.deepEqual(
      saved.json().items.map((i: { outcome: string }) => i.outcome),
      ['created', 'created', 'created'],
    );
    // Someone corrects Kara's record after the import.
    const kara = saved.json().items[2].record_id as string;
    const fix = await call('PATCH', `/staff/residents/${kara}`, sa, { occupation: 'Teacher' });
    assert.equal(fix.statusCode, 200, fix.body);
    assert.equal((await call('POST', `/staff/imports/${imp.id}/undo`, sa, { reason: 'x' })).statusCode, 400, 'a reason is needed');
    const undo = await call('POST', `/staff/imports/${imp.id}/undo`, sa, { reason: 'Imported the wrong sheet' });
    assert.equal(undo.statusCode, 200, undo.body);
    assert.equal(undo.json().status, 'undone');
    assert.deepEqual(undo.json().undo_kept, [{ row_no: 7, reason: 'The registry record was changed after the import.' }]);
    assert.equal(await app.deps.store.repo(C.residentAccounts).get(saved.json().items[0].record_id), null);
    assert.ok(await app.deps.store.repo(C.residentAccounts).get(kara));
    assert.equal(
      (await call('POST', `/staff/imports/${imp.id}/undo`, sa, { reason: 'Imported the wrong sheet' })).json().error.code,
      'ALREADY_UNDONE',
    );
    const rows = (await call('GET', `/staff/imports/${imp.id}/rows`, sa))
      .json()
      .items.map((r: { row_no: number; undone: boolean }) => [r.row_no, r.undone]);
    assert.deepEqual(rows, [
      [5, true],
      [6, true],
      [7, false],
    ]);
  });

  it('25 Dec 2026: an undo keeps every family with an evacuation center record, inside or not, and takes back the rest', async () => {
    const line = (household: string, last: string, first: string, relation: string, born: string): Cell[] => [
      household,
      last,
      first,
      '',
      relation,
      'Female',
      born,
      'Tawad',
      '',
      '',
      '',
      '',
      '',
    ];
    const file = xlsxFile([
      line('IN-1', 'Insideson', 'Ramona', 'Head', '1965-01-01'),
      line('IN-1', 'Insideson', 'Rosita', 'Daughter', '1994-01-01'),
      line('IN-2', 'Leftson', 'Wilma', 'Head', '1978-01-01'),
      line('IN-2', 'Leftson', 'Wena', 'Daughter', '1999-01-01'),
      line('IN-3', 'Homeson', 'Hilda', 'Head', '1975-01-01'),
      line('IN-3', 'Homeson', 'Hana', 'Daughter', '1998-01-01'),
      line('IN-4', 'Linkson', 'Lina', 'Head', '1970-01-01'),
    ]);
    parsed = (await call('POST', '/staff/imports/residents/parse', sa, { filename: 'inside.xlsx', content_base64: b64(file) })).json();
    const imp = await start();
    const sent = await send(imp.id, rowsOf());
    assert.deepEqual(
      sent.json().items.map((i: { row_no: number; outcome: string }) => [i.row_no, i.outcome]),
      [5, 6, 7, 8, 9, 10, 11].map((row) => [row, 'created']),
      sent.body,
    );
    const { store } = app.deps,
      rows = await store.repo(C.importRows).find({ where: { import_id: imp.id } }),
      created = (row: number) => rows.find((r) => r.row_no === row)!.created,
      made = (row: number, collection: string) => created(row).find((x) => x.collection === collection)!.id,
      office = (await store.repo(C.offices).find({ limit: 1 }))[0]!;
    /** As a center records them: the family's evacuation record, and one line per person who was ever inside. */
    const stayed = async (row: number, member_id: string, identity_key: string, state: 'present' | 'departed') => {
      const family = await store.repo(C.families).require(made(row, 'families')),
        placement = state === 'present' ? { centre_id: randomUUID(), room_id: randomUUID() } : null;
      const { id } = await store.repo(C.evacuationFamilies).insert({
        family_id: family.id,
        household_id: family.household_id,
        owner_account_id: family.owner_account_id,
        owner_user_id: null,
        barangay_id: family.barangay_id,
        office_id: office.id,
        state: { stays: [{ member_id, family_id: family.id, placement, state }], transfers: [] },
      });
      await store.repo(C.evacuationMembers).insert({
        member_id,
        identity_key,
        family_id: family.id,
        state,
        aggregate_id: id,
        centre_id: placement?.centre_id ?? null,
        room_id: placement?.room_id ?? null,
      });
    };
    const daughter = made(6, 'family_members');
    await stayed(5, daughter, `member:${daughter}`, 'present');
    await stayed(7, made(7, 'individuals'), `account:${made(7, 'resident_accounts')}`, 'departed');
    // Lina lived alone on the list; staff have since made her a member of the family that was checked out.
    const wena = await store.repo(C.familyMembers).require(made(8, 'family_members'));
    await store.repo(C.familyMembers).insert({
      ...dataOf(wena),
      full_name: 'Lina Linkson',
      position: wena.position + 1,
      linked_account_id: made(11, 'resident_accounts'),
    });

    const undone = await call('POST', `/staff/imports/${imp.id}/undo`, sa, { reason: 'Imported the wrong sheet' });
    assert.equal(undone.statusCode, 200, undone.body);
    assert.equal(undone.json().status, 'undone');
    const byRow = (a: { row_no: number }, b: { row_no: number }) => a.row_no - b.row_no;
    assert.deepEqual(
      [...undone.json().undo_kept].sort(byRow),
      [5, 6, 7, 8, 11].map((row_no) => ({ row_no, reason: 'The family has an evacuation center record.' })),
    );
    // Whole or gone: the account, the person, the household and the family of a holder, and every member.
    const spec = (name: string) => Object.values(C).find((c) => c.name === name) as unknown as CollectionSpec<Row>;
    const left = async (row: number) =>
      (await Promise.all(created(row).map((x) => store.repo(spec(x.collection)).get(x.id)))).filter((x) => x !== null).length;
    for (const [row, records] of [
      [5, 4],
      [6, 1],
      [7, 4],
      [8, 1],
      [9, 0],
      [10, 0],
      [11, 4],
    ] as const)
      assert.equal(await left(row), records, `row ${row}`);
    const shown = (await call('GET', `/staff/imports/${imp.id}/rows`, sa)).json().items as Array<{ row_no: number; undone: boolean }>;
    assert.deepEqual(
      shown.filter((r) => r.undone).map((r) => r.row_no),
      [9, 10],
    );
  });

  it('25 Dec 2026: two barangays that number their households alike are not made one family', async () => {
    const line = (household: string, last: string, first: string, relation: string, born: string, barangay: string): Cell[] => [
      household,
      last,
      first,
      '',
      relation,
      relation === 'Head' ? 'Male' : 'Female',
      born,
      barangay,
      '',
      '',
      '',
      '',
      '',
    ];
    const file = xlsxFile([
      line('1', 'Tawadson', 'Ramon', 'Head', '1970-01-01', 'Tawad'),
      line('1', 'Tawadson', 'Rosa', 'Spouse', '1972-02-02', 'Tawad'),
      line('1', 'Matangson', 'Berto', 'Head', '1968-03-03', 'Matanglad'),
      line('1', 'Matangson', 'Belen', 'Spouse', '1969-04-04', 'Matanglad'),
    ]);
    parsed = (await call('POST', '/staff/imports/residents/parse', sa, { filename: 'two.xlsx', content_base64: b64(file) })).json();
    const why =
      'Household 1 is already a family in Tawad, row 5. Give each household its own number, or import one barangay at a time. ' +
      'If they are one family, write the same barangay on all its rows.';
    const checked = await call('POST', '/staff/imports/residents/check', sa, { mapping, rows: rowsOf() });
    assert.equal(checked.statusCode, 200, checked.body);
    assert.deepEqual(
      checked.json().items.map((i: { outcome: string; messages: string[] }) => [i.outcome, ...i.messages]),
      [
        ['ok', 'New registry record, heading household 1 (2 people).'],
        ['ok', 'Member of this household (row 5).'],
        ['error', why],
        ['error', why],
      ],
    );
    // The same on saving, when the second barangay's rows come later: nobody lands in the first barangay's family.
    const imp = await start();
    const rows = rowsOf();
    const saved = [await send(imp.id, rows.slice(0, 2)), await send(imp.id, rows.slice(2))].flatMap((r) => r.json().items);
    assert.deepEqual(
      saved.map((i: { outcome: string }) => i.outcome),
      ['created', 'created', 'failed', 'failed'],
    );
    assert.deepEqual([saved[2].message, saved[3].message], [why, why]);
    const heads = await app.deps.store.repo(C.residentAccounts).find({ where: { import_id: imp.id } });
    assert.deepEqual(
      heads.map((h) => h.first_name),
      ['Ramon'],
    );
    const family = await app.deps.store.repo(C.familyMembers).find({ where: { owner_account_id: heads[0]!.id } });
    assert.deepEqual(
      family.map((m) => m.full_name),
      ['Rosa Tawadson'],
    );
    // With a number of their own they are saved as their own family.
    const fixed = await send(
      imp.id,
      rows.slice(2).map((r) => ({ ...r, values: r.values.map((v, i) => (i === 0 ? 'M-1' : v)) })),
    );
    assert.deepEqual(
      fixed.json().items.map((i: { outcome: string }) => i.outcome),
      ['created', 'created'],
      fixed.body,
    );
    assert.match(fixed.json().items[1].message, /Added to the household of Berto Matangson/);
  });

  it('2 Jan 2027: "Prefer not to say" and 4Ps member since are read, checked, saved on the head and a member, and filled in where missing', async () => {
    const columns = [
      'Household no.',
      'Last name',
      'First name',
      'Relationship to head',
      'Sex',
      'Date of birth',
      'Barangay',
      '4Ps',
      '4Ps member since',
    ];
    const rows: Cell[][] = [
      ['P4-1', 'Pantawidson', 'Nena', 'Head', 'Prefer not to say', '1980-01-01', 'Tawad', 'Yes', { date: '2019-03-01' }],
      ['P4-1', 'Pantawidson', 'Nilo', 'Spouse', 'Male', '1979-01-01', 'Tawad', 'Yes', '2018'],
      ['P4-1', 'Pantawidson', 'Nina', 'Child', 'Prefer not to say', '2010-01-01', 'Tawad', '', ''],
      ['P4-2', 'Earlyson', 'Ernie', 'Head', 'Male', '1970-01-01', 'Tawad', 'Yes', '2005'],
      ['P4-3', 'Laterson', 'Lito', 'Head', 'Male', '1971-01-01', 'Tawad', 'Yes', 'Dec 2026'],
      ['P4-4', 'Nomarkson', 'Norma', 'Head', 'Female', '1972-01-01', 'Tawad', 'No', '2019'],
    ];
    const file = xlsxBook([
      { sheet: 'Census', title: 'x', meta: [], plain: true, columns: columns.map((header) => ({ header, width: 12 })), rows },
    ]);
    const read = await call('POST', '/staff/imports/residents/parse', sa, { filename: '4ps.xlsx', content_base64: b64(file) });
    assert.equal(read.statusCode, 200, read.body);
    const p = read.json() as typeof parsed & { fields: Array<{ key: string; label: string; kind: string }> };
    const keys = p.fields.map((f) => f.key);
    assert.equal(keys[keys.indexOf('four_ps') + 1], 'four_ps_since', 'right after 4Ps');
    const since = p.fields.find((f) => f.key === 'four_ps_since');
    assert.deepEqual([since?.label, since?.kind], ['4Ps member since', 'month']);
    const map = { fields: p.suggested_mapping.fields, values: {} };
    assert.deepEqual([map.fields['four_ps'], map.fields['four_ps_since']], [7, 8]);
    const lines = p.rows.map((values, i) => ({ row_no: p.row_numbers[i]!, values }));
    const checked = await call('POST', '/staff/imports/residents/check', sa, { mapping: map, rows: lines });
    assert.equal(checked.statusCode, 200, checked.body);
    assert.deepEqual(
      checked.json().items.map((i: { outcome: string; messages: string[] }) => [i.outcome, i.messages[0]]),
      [
        ['ok', 'New registry record, heading household P4-1 (3 people).'],
        ['ok', 'Member of this household (row 2).'],
        ['error', 'Relationship to head is Child, and Sex is Prefer not to say: write Son or Daughter instead of Child.'],
        ['error', '4Ps member since “2005”: 4Ps started in 2008. Check the year.'],
        ['error', '4Ps member since “Dec 2026”: this month has not come yet.'],
        ['error', '4Ps member since is filled in, but 4Ps is not Yes: write Yes under 4Ps, or empty 4Ps member since.'],
      ],
    );
    const begin = async (context?: { on_match: 'fill' }) => {
      const r = await call('POST', '/staff/imports', sa, {
        client_uuid: randomUUID(),
        kind: 'residents',
        filename: '4ps.xlsx',
        columns: p.columns,
        mapping: map,
        ...(context ? { context } : {}),
      });
      assert.equal(r.statusCode, 201, r.body);
      return r.json().id as string;
    };
    const saved = (await send(await begin(), lines.slice(0, 2))).json().items as Array<{ outcome: string; record_id: string }>;
    assert.deepEqual(
      saved.map((i) => i.outcome),
      ['created', 'created'],
    );
    const { store } = app.deps,
      head = saved[0]!.record_id,
      person = async () => (await store.repo(C.individuals).findOne({ account_id: head }))!;
    const nena = await person();
    assert.deepEqual([nena.sex, nena.is_four_ps_beneficiary, nena.four_ps_since], ['Prefer not', true, '2019-03']);
    assert.equal((await store.repo(C.residentAccounts).require(head)).sex, 'Prefer not');
    assert.equal((await store.repo(C.familyMembers).require(saved[1]!.record_id)).four_ps_since, '2018');
    // The same file again, filling in what a record is missing: only beside the record's own 4Ps mark.
    await store.repo(C.individuals).update(nena.id, { four_ps_since: null });
    const fill = async () => (await send(await begin({ on_match: 'fill' }), lines.slice(0, 1))).json().items[0];
    const filled = await fill();
    assert.equal(filled.outcome, 'duplicate');
    assert.match(filled.message, /filled in what it was missing: 4Ps member since\.$/);
    assert.equal((await person()).four_ps_since, '2019-03');
    await store.repo(C.individuals).update(nena.id, { four_ps_since: null, is_four_ps_beneficiary: false });
    assert.match((await fill()).message, /nothing was changed/);
    assert.equal((await person()).four_ps_since, null);
  });

  it('2 Jan 2027: a date under 4Ps member since counts as Yes where 4Ps is empty or not in the file; a No and a day of this year are asked about', async () => {
    const read = async (columns: string[], rows: Cell[][]) => {
      const file = xlsxBook([
        { sheet: 'Census', title: 'x', meta: [], plain: true, columns: columns.map((header) => ({ header, width: 12 })), rows },
      ]);
      const r = await call('POST', '/staff/imports/residents/parse', sa, { filename: '4ps-list.xlsx', content_base64: b64(file) });
      assert.equal(r.statusCode, 200, r.body);
      const p = r.json() as typeof parsed;
      const map = { fields: p.suggested_mapping.fields, values: {} };
      const lines = p.rows.map((values, i) => ({ row_no: p.row_numbers[i]!, values }));
      const checked = await call('POST', '/staff/imports/residents/check', sa, { mapping: map, rows: lines });
      assert.equal(checked.statusCode, 200, checked.body);
      const found = checked.json().items.map((i: { outcome: string; messages: string[] }) => [i.outcome, i.messages[0]]);
      return { p, map, lines, found };
    };
    const columns = ['Last name', 'First name', 'Sex', 'Date of birth', 'Barangay'];
    const withMark = await read(
      [...columns, '4Ps', '4Ps member since'],
      [
        ['Blankson', 'Bina', 'Female', '1981-01-01', 'Tawad', '', '2019-03'],
        ['Noson', 'Nestor', 'Male', '1982-01-01', 'Tawad', 'No', '2019-03'],
        ['Dayson', 'Dolly', 'Female', '1983-01-01', 'Tawad', 'Yes', { date: '2026-03-19' }],
      ],
    );
    assert.deepEqual(withMark.found, [
      ['ok', 'New registry record.'],
      ['error', '4Ps member since is filled in, but 4Ps is not Yes: write Yes under 4Ps, or empty 4Ps member since.'],
      ['error', '4Ps member since “2026-03-19”: Excel may have read a year as a day. Write 2019-03, or only the year: 2019.'],
    ]);
    // The list of the 4Ps office: everybody on it is a member, so it has no column that says so.
    const { p, map, lines, found } = await read(
      [...columns, '4Ps member since'],
      [['Listson', 'Lina', 'Female', '1984-01-01', 'Tawad', '2018']],
    );
    assert.deepEqual([map.fields['four_ps'], map.fields['four_ps_since']], [null, 5]);
    assert.deepEqual(found, [['ok', 'New registry record.']]);
    const started = await call('POST', '/staff/imports', sa, {
      client_uuid: randomUUID(),
      kind: 'residents',
      filename: '4ps-list.xlsx',
      columns: p.columns,
      mapping: map,
    });
    assert.equal(started.statusCode, 201, started.body);
    const [saved] = (await send(started.json().id, lines)).json().items as Array<{ outcome: string; record_id: string }>;
    assert.equal(saved!.outcome, 'created');
    const lina = (await app.deps.store.repo(C.individuals).findOne({ account_id: saved!.record_id }))!;
    assert.deepEqual([lina.is_four_ps_beneficiary, lina.four_ps_since], [true, '2018']);
  });

  it('lists the imports; every write is audited once', async () => {
    const list = await call('GET', '/staff/imports?kind=residents', sa);
    assert.equal(list.statusCode, 200, list.body);
    assert.ok(list.json().items.length >= 3);
    assert.ok(
      list
        .json()
        .items.some((i: { id: string; ref: string; kind_label: string }) => i.id === first.id && i.kind_label === 'Resident registry'),
    );
    // Item 16: reading an import's rows is audited too (import.rows_read / rows_download); the writes are counted here.
    const audit = (await app.deps.store.repo(C.auditLog).find({ where: { entity: 'import', entity_id: first.id } })).filter(
      (a) => !/_(read|download)$/.test(a.action),
    );
    assert.deepEqual(audit.map((a) => a.action).sort(), [
      'import.finish',
      'import.rows',
      'import.rows',
      'import.rows',
      'import.rows',
      'import.rows',
      'import.start',
    ]);
    assert.equal((await call('GET', '/staff/imports', mswdo2)).json().error.code, 'NO_ACCESS');
  });
});

it('25 Dec 2026: a list undone after its family was inside a center leaves that center working for everybody else', async () => {
  const clock = new ManualClock('2026-10-18T00:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await normalArrivalFixture(app),
      { store } = app.deps,
      room = f.inventory.rooms[0]!.id;
    const imp = await f.call('POST', '/staff/imports', f.sa, {
      client_uuid: randomUUID(),
      kind: 'residents',
      filename: 'census-sample.xlsx',
      columns: ['Last name', 'First name', 'Sex', 'Date of birth', 'Barangay'],
      mapping: { fields: { last_name: 0, first_name: 1, sex: 2, birthdate: 3, barangay: 4 }, values: {} },
    });
    assert.equal(imp.statusCode, 201, imp.body);
    const sent = await f.call('POST', `/staff/imports/${imp.json().id}/rows`, f.sa, {
      rows: [{ row_no: 2, values: ['Wrongson', 'Wilma', 'Female', '1978-01-01', 'Matanglad'] }],
    });
    assert.equal(sent.json().items?.[0]?.outcome, 'created', sent.body);
    const family = (await store.repo(C.families).findOne({ owner_account_id: sent.json().items[0].record_id }))!;

    // The imported family is inside while the center's readiness is saved, sent and approved again, and then goes home.
    const imported = await normalArrivalFixture(app, false, undefined, undefined, family.id);
    await f.grantOps();
    await imported.arrive([imported.memberIds[0]!], f.id, room);
    // The approver reads who is inside, so they hold the office the families are registered with.
    await store.repo(C.evacuationAccess).insert({ person_id: 'mswdo2', office_ids: [f.office.id], receiving_centre_ids: [] });
    await f.save({ ...f.material, opening: { ...f.material.opening, intent: 'preserve' } });
    await f.submit();
    await f.decide();
    await imported.checkOut([imported.memberIds[0]!]);

    const undone = await f.call('POST', `/staff/imports/${imp.json().id}/undo`, f.sa, { reason: 'Imported the wrong sheet' });
    assert.equal(undone.statusCode, 200, undone.body);
    const rooms = await f.call('GET', f.root + '/aggregates/' + f.aggregateId + '/options?member_ids=' + f.memberIds[0], f.operator);
    assert.equal(rooms.statusCode, 200, 'the rooms list answers: ' + rooms.body);
    const here = rooms.json().items.find((c: { centre_id: string }) => c.centre_id === f.id);
    assert.deepEqual([here.available, here.reasons], [true, []], rooms.body);
    await f.arrive([f.memberIds[0]!], f.id, room);
    assert.equal((await f.read()).counter!.counts.present, 1, 'another family is checked in there');
    assert.deepEqual(undone.json().undo_kept, [{ row_no: 2, reason: 'The family has an evacuation center record.' }]);
  } finally {
    await app.close();
  }
});
