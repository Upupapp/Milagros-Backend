// Historical imports (Kim, 20 Nov 2026): importing the MSWDO's past Tulong records (after the Esperanza project's request
// import). A synthetic logbook CSV with its own column names: rows link to residents when one matches, wait for one
// otherwise, count as past help and in payouts and reports, but take no slot and no further step. Synthetic data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { readTable } from '../../src/lib/xlsx-read.ts';
import { slotsTaken } from '../../src/modules/tulong/windows.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, verifiedCitizen, withRequiredFiles, type H } from '../request-helpers.ts';

const HEAD = 'Beneficiary,Birthday,Brgy,Type of Assistance,Date Released,Date Filed,Remarks Status,Halaga,Voucher No.,Notes';
const LOGBOOK = [
  HEAD,
  '"Linkson, Tulo",03/15/1988,Tawad,Medical,2024-03-15,2024-03-08,Released,"2,500.00",SAMPLE-DV-0001,Hospital bill',
  'Dos Namesake,,Tawad,AICS Burial,2024-04-02,,Paid,"5,000",SAMPLE-DV-0002,',
  'Wala Pa Sample,1979-09-09,Matanglad,Educational Assistance,2023-06-10,,Completed,1000,,',
  'Rina Rejectson,,Tawad,Food AICS,2024-05-05,,Denied,,SAMPLE-CN-0004,Incomplete papers',
  'Ana Amount,,Tawad,Food AICS,2024-05-06,,Cancelled,300,,',
  'Zed Spacer,,Tawad,Spaceship,2024-05-07,,Released,,,',
  '"Linkson, Tulo",03/15/1988,Tawad,Medical,2024-03-15,,Released,,SAMPLE-DV-0001,Same voucher again',
].join('\r\n');
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

describe('historical imports: Tulong past records', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let head: H;
  let mswdo2: H;
  let tulo: Awaited<ReturnType<typeof verifiedCitizen>>;
  let dos: string[];
  let parsed: { columns: string[]; rows: string[][]; row_numbers: number[]; suggested_mapping: { fields: Record<string, number | null> } };
  const mapping = () => ({ fields: parsed.suggested_mapping.fields });
  const rowsOf = () => parsed.rows.map((values, i) => ({ row_no: parsed.row_numbers[i]!, values }));
  const register = async (
    first: string,
    last: string,
    birthdate: string,
    email: string,
    barangay = 'Tawad',
    mobile = `0917${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`,
  ) => {
    const r = await call(
      'POST',
      '/citizen/register',
      {},
      {
        first_name: first,
        last_name: last,
        birthdate,
        sex: 'Female',
        mobile,
        email,
        barangay,
        password: 'Sample-Pass1',
        terms_accepted: true,
      },
    );
    assert.equal(r.statusCode, 201, r.body);
    await app.deps.background.drain();
    return (await app.deps.store.repo(C.residentAccounts).findOne({ email }))!.id;
  };

  before(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-11-20T02:00:00.000Z') });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    head = bearer(await signIn(app, staff('mswdo-head')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
    tulo = await verifiedCitizen(app, { first: 'Tulo', last: 'Linkson', mobile: '09175550201', barangay: 'Tawad' });
    dos = [
      await register('Dos', 'Namesake', '1990-01-01', 'dos.one@example.com'),
      await register('Dos', 'Namesake', '1991-02-02', 'dos.two@example.com'),
    ];
  });
  after(() => app.close());

  it('needs Import past records: the Super Admin and the MSWDO head have it; MSWDO staff do not', async () => {
    const staffer = bearer(await signIn(app, staff('mswdo2')));
    assert.equal((await call('GET', '/staff/imports/tulong_history/template', staffer)).json().error.code, 'MISSING_ACTION');
    const t = await app.inject({ method: 'GET', url: '/api/v1/staff/imports/tulong_history/template', headers: sa });
    assert.equal(t.statusCode, 200, t.body);
    assert.deepEqual(readTable(t.rawPayload)[0]!.slice(4, 9), [
      'Suffix',
      'Date of birth',
      'Barangay',
      'Assistance type',
      'Date released or decided',
    ]);
    // Historical imports ruling (20 Nov 2026): the MSWDO head holds it by default.
    assert.equal((await call('GET', '/staff/imports/tulong_history/template', head)).statusCode, 200);
  });

  it('reads a CSV logbook and matches its own column names', async () => {
    const r = await call('POST', '/staff/imports/tulong_history/parse', head, {
      filename: 'mswdo-logbook-sample.csv',
      content_base64: b64(LOGBOOK),
    });
    assert.equal(r.statusCode, 200, r.body);
    parsed = r.json();
    const f = parsed.suggested_mapping.fields;
    assert.deepEqual(
      [
        f['name'],
        f['birthdate'],
        f['barangay'],
        f['service'],
        f['date'],
        f['date_applied'],
        f['status'],
        f['amount'],
        f['reference_no'],
        f['remarks'],
      ],
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    );
    assert.deepEqual(parsed.row_numbers, [2, 3, 4, 5, 6, 7, 8]);
    const service = r.json().fields.find((x: { key: string }) => x.key === 'service');
    assert.ok(service.options.includes('Medical AICS'), 'the catalogue’s Tulong programmes are the choices');
  });

  it('checks: linked, possible (with candidates), saved with the name only, errors, duplicates', async () => {
    const r = await call('POST', '/staff/imports/tulong_history/check', head, { mapping: mapping(), rows: rowsOf() });
    assert.equal(r.statusCode, 200, r.body);
    const by = Object.fromEntries(r.json().items.map((i: { row_no: number }) => [i.row_no, i]));
    assert.equal(by[2].outcome, 'linked');
    assert.match(by[2].messages[0], /Released 15 Mar 2024, ₱2,500\.00\. For Tulo Linkson \(MM-RES-/);
    assert.equal(by[3].outcome, 'possible');
    assert.deepEqual(by[3].candidates.map((c: { id: string }) => c.id).sort(), [...dos].sort());
    assert.equal(by[4].outcome, 'ok');
    assert.match(by[4].messages[0], /No resident matches yet/);
    assert.equal(by[5].outcome, 'ok', 'Denied counts as Rejected');
    assert.equal(by[5].normalized.status, 'Rejected');
    // Like Esperanza, an amount on a cancelled or denied row is a note, not money paid (Kim, 20 Nov 2026 end-to-end run).
    assert.equal(by[6].outcome, 'ok');
    assert.equal(by[7].outcome, 'error');
    assert.match(by[7].messages[0], /Assistance type “Spaceship”/);
    assert.equal(by[8].outcome, 'duplicate');
    assert.match(by[8].messages[0], /same reference no\. SAMPLE-DV-0001/);
    assert.equal(by[3].normalized.service, 'Burial AICS');
    assert.equal(by[3].normalized.status, 'Released', 'Paid counts as Released');
  });

  let imp: { id: string; ref: string };
  let ids: Record<number, string>;
  it('saves closed applications with the file’s own dates and status; a release gets its payout', async () => {
    const slotsBefore = await slotsTaken(app.deps.store, 'tulong_medical');
    const s = await call('POST', '/staff/imports', head, {
      client_uuid: randomUUID(),
      kind: 'tulong_history',
      filename: 'mswdo-logbook-sample.csv',
      columns: parsed.columns,
      mapping: mapping(),
    });
    assert.equal(s.statusCode, 201, s.body);
    imp = s.json();
    const rows = rowsOf().map((r) => (r.row_no === 3 ? { ...r, choice: { link_to: dos[0] } } : r));
    const r = await call('POST', `/staff/imports/${imp.id}/rows`, head, { rows });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(
      r.json().items.map((i: { outcome: string }) => i.outcome),
      ['linked', 'linked', 'created', 'created', 'created', 'failed', 'duplicate'],
    );
    assert.deepEqual(r.json().import.counts, { created: 3, linked: 2, duplicate: 1, failed: 1, skipped: 0 });
    ids = Object.fromEntries(r.json().items.map((i: { row_no: number; record_id: string }) => [i.row_no, i.record_id]));
    const medical = (await app.deps.store.repo(C.requests).get(ids[2]!))!;
    assert.deepEqual(
      [
        medical.status,
        medical.source,
        medical.submitted_at,
        medical.closed_at,
        medical.applicant_account_id,
        medical.reference_no,
        medical.source_ref,
      ],
      ['Released', 'Imported', '2024-03-08T00:00:00.000Z', '2024-03-15T00:00:00.000Z', tulo.accountId, `${imp.ref}-2`, 'SAMPLE-DV-0001'],
    );
    assert.deepEqual(
      medical.status_history.map((h) => [h.status, h.at.slice(0, 10)]),
      [
        ['Submitted', '2024-03-08'],
        ['Released', '2024-03-15'],
      ],
    );
    const rejected = (await app.deps.store.repo(C.requests).get(ids[5]!))!;
    assert.deepEqual(
      [rejected.status, rejected.rejected_at, rejected.admin_remarks, rejected.applicant_account_id, rejected.applicant_name],
      ['Rejected', '2024-05-05T00:00:00.000Z', 'Incomplete papers', null, 'Rina Rejectson'],
    );
    const payout = (await app.deps.store.repo(C.tulongPayouts).findOne({ request_id: ids[2]! }))!;
    assert.deepEqual(
      [payout.amount_centavos, payout.form, payout.paid_at, payout.account_id],
      [250000, 'Cash', '2024-03-15T00:00:00.000Z', tulo.accountId],
    );
    assert.equal(await app.deps.store.repo(C.tulongPayouts).findOne({ request_id: ids[5]! }), null, 'no payout for a rejection');
    const cancelled = (await app.deps.store.repo(C.requests).find({ limit: 500 })).find((q) => q.imported?.file_row === 6)!;
    assert.equal(cancelled.status, 'Cancelled');
    assert.ok((cancelled.imported!.remarks ?? '').includes('Amount in the file: ₱300.00 (not paid: cancelled).'));
    assert.equal(await app.deps.store.repo(C.tulongPayouts).findOne({ request_id: cancelled.id }), null, 'the written amount is not paid');
    assert.equal(await slotsTaken(app.deps.store, 'tulong_medical'), slotsBefore, 'past records take no slot in the current window');
    // Send row 6 (already saved: replayed) and the fixed row 7 again: only row 7 is new.
    const fixed = rowsOf()
      .filter((x) => x.row_no === 6 || x.row_no === 7)
      .map((x) => ({
        ...x,
        values: x.values.map((v, i) => (x.row_no === 6 && i === 7 ? '' : x.row_no === 7 && i === 3 ? 'Food AICS' : v)),
      }));
    const again = await call('POST', `/staff/imports/${imp.id}/rows`, head, { rows: [...fixed, rowsOf()[0]!] });
    assert.deepEqual(
      again.json().items.map((i: { outcome: string; replayed: boolean }) => [i.outcome, i.replayed]),
      [
        ['created', true],
        ['created', false],
        ['linked', true],
      ],
      again.body,
    );
    const fin = await call('POST', `/staff/imports/${imp.id}/finish`, head, {});
    assert.deepEqual(fin.json().counts, { created: 4, linked: 2, duplicate: 1, failed: 0, skipped: 0 });
    // The corrected logbook imported again as a new import: nothing is duplicated.
    const second = await call('POST', '/staff/imports', head, {
      client_uuid: randomUUID(),
      kind: 'tulong_history',
      filename: 'mswdo-logbook-sample.csv',
      columns: parsed.columns,
      mapping: mapping(),
    });
    const all = await call('POST', `/staff/imports/${second.json().id}/rows`, head, {
      rows: rowsOf().map((x) => (x.row_no === 6 || x.row_no === 7 ? fixed.find((y) => y.row_no === x.row_no)! : x)),
    });
    assert.deepEqual(
      all.json().items.map((i: { outcome: string }) => i.outcome),
      Array(7).fill('duplicate'),
      all.body,
    );
  });

  it('they are in Applications (filter source=Imported), payouts and exports; kept as they were (no next step)', async () => {
    const list = await call('GET', '/staff/requests?kind=tulong&source=Imported&status=all&limit=200', head);
    assert.equal(list.statusCode, 200, list.body);
    const mine = list.json().items.filter((i: { imported: { import_id: string } | null }) => i.imported?.import_id === imp.id);
    assert.equal(mine.length, 6);
    const wala = mine.find((i: { applicant_name: string }) => i.applicant_name === 'Wala Pa Sample');
    assert.deepEqual([wala.applicant_account_id, wala.imported.linked, wala.imported.file_row, wala.source], [null, false, 4, 'Imported']);
    const detail = await call('GET', `/staff/requests/${ids[2]}`, head);
    assert.equal(detail.statusCode, 200, detail.body);
    assert.deepEqual(detail.json().steps, []);
    assert.equal(
      (await call('POST', `/staff/requests/${ids[2]}/transition`, head, { to: 'Mark to Release' })).json().error.code,
      'ILLEGAL_TRANSITION',
    );
    const payouts = await call('GET', '/staff/payouts?q=Linkson', head);
    assert.equal(payouts.json().items.find((p: { request_id: string }) => p.request_id === ids[2]).payout.amount_centavos, 250000);
    // 2 Jan 2027: the family name first finds the same person.
    const turned = await call('GET', `/staff/payouts?q=${encodeURIComponent('Linkson, Tulo')}`, head);
    assert.ok(
      turned.json().items.some((p: { request_id: string }) => p.request_id === ids[2]),
      turned.body,
    );
    const exp = await call('POST', '/staff/exports', sa, { dataset: 'requests' });
    assert.equal(exp.statusCode, 202, exp.body);
    await app.deps.background.drain();
    const file = (await call('GET', `/staff/exports/${exp.json().id}`, sa)).json().file_id;
    const csv = (await app.inject({ method: 'GET', url: (await call('GET', `/files/${file}/url`, sa)).json().path })).body;
    assert.match(csv, new RegExp(`${imp.ref}-2,tulong,[^\\n]*Tulo Linkson,Tawad,Released,Imported`));
  });

  it('counts as past help: the resident cannot apply for the same assistance again', async () => {
    const r = await call(
      'POST',
      '/citizen/requests',
      tulo.h,
      await withRequiredFiles(app, tulo.h, { client_uuid: randomUUID(), service_key: 'tulong_medical' }),
    );
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.code, 'TULONG_RECEIVED');
  });

  it('staff link a record by hand; a later sign-up links the records waiting for that person', async () => {
    const rina = (await app.deps.store.repo(C.requests).get(ids[5]!))!;
    const l = await call('POST', `/staff/requests/${rina.id}/link-resident`, head, { expected_version: rina.version, account_id: dos[1] });
    assert.equal(l.statusCode, 200, l.body);
    assert.equal(l.json().applicant_account_id, dos[1]);
    assert.equal(
      (await call('POST', `/staff/requests/${rina.id}/link-resident`, head, { expected_version: rina.version, account_id: dos[1] })).json()
        .error.code,
      'VERSION_CONFLICT',
    );
    assert.equal(
      (
        await call('POST', `/staff/requests/${rina.id}/link-resident`, mswdo2, { expected_version: rina.version + 1, account_id: dos[1] })
      ).json().error.code,
      'MISSING_ACTION',
    );
    // Wala Pa Sample signs up in the app with the birthdate in the file: the record is linked to the new account.
    const account = await register('Wala Pa', 'Sample', '1979-09-09', 'wala.sample@example.com', 'Matanglad');
    const wala = (await app.deps.store.repo(C.requests).get(ids[4]!))!;
    assert.deepEqual([wala.applicant_account_id, wala.link_key], [account, null]);
    assert.match(wala.status_history.at(-1)!.remarks!, /Linked to resident MM-RES-.* \(same name and date of birth\)/);
    assert.equal((await app.deps.store.repo(C.tulongPayouts).findOne({ request_id: wala.id }))!.account_id, account);
  });

  it('undo removes the records still as imported, keeps the ones linked since', async () => {
    const csv = [
      HEAD,
      'Una Undo,,Tawad,Medical,2022-01-10,,Released,800,SAMPLE-UNDO-1,',
      'Dua Undo,,Tawad,Medical,2022-01-11,,Released,,SAMPLE-UNDO-2,',
    ].join('\n');
    parsed = (await call('POST', '/staff/imports/tulong_history/parse', head, { filename: 'undo.csv', content_base64: b64(csv) })).json();
    const s = (
      await call('POST', '/staff/imports', head, {
        client_uuid: randomUUID(),
        kind: 'tulong_history',
        filename: 'undo.csv',
        columns: parsed.columns,
        mapping: mapping(),
      })
    ).json();
    const r = (await call('POST', `/staff/imports/${s.id}/rows`, head, { rows: rowsOf() })).json();
    const [una, dua] = r.items.map((i: { record_id: string }) => i.record_id);
    const duaRow = (await app.deps.store.repo(C.requests).get(dua))!;
    assert.equal(
      (await call('POST', `/staff/requests/${dua}/link-resident`, head, { expected_version: duaRow.version, account_id: dos[0] }))
        .statusCode,
      200,
    );
    const u = await call('POST', `/staff/imports/${s.id}/undo`, head, { reason: 'Wrong year in the file' });
    assert.equal(u.statusCode, 200, u.body);
    assert.deepEqual(u.json().undo_kept, [
      { row_no: 3, reason: 'The record was changed after the import (for example linked to a resident).' },
    ]);
    assert.equal(await app.deps.store.repo(C.requests).get(una), null);
    assert.equal(await app.deps.store.repo(C.tulongPayouts).findOne({ request_id: una }), null);
    assert.ok(await app.deps.store.repo(C.requests).get(dua));
  });
});
