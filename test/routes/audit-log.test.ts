// GET /staff/audit-log (26 Dec 2026): a page reads only its own rows, however long the log is, and keeps its place while
// new rows arrive. It can be asked for days, for changes or looks, for residents or the system, and for several kinds.
// Each row says which record it is about, and one record has one history, under whatever kind and id its rows are filed.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C, type AuditLogRow } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import type { CollectionSpec, Row, RowData } from '../../src/ports/repository.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { staff, uploadAs, verifiedCitizen, type H } from '../request-helpers.ts';

type Rec = { entity: string; id: string; label: string | null; exists: boolean; tab?: string };
type Who = { id: string; number: string };
type Entry = {
  id: string;
  at: string;
  action: string;
  entity: string;
  entity_id: string | null;
  actor_name: string;
  actor_role: string | null;
  changed: string[] | null;
  record: Rec | null;
  resident: Who | null;
  entity_deleted?: boolean;
  request_id: string | null;
  ip: string | null;
};
type Log = { items: Entry[]; next_cursor: string | null; filters: string[]; about: Rec | null };

const row = (o: Partial<RowData<AuditLogRow>> = {}): RowData<AuditLogRow> => ({
  actor_user_id: 'u-staff',
  actor_person_id: 'sa',
  actor_name: 'Super Admin',
  viewing_as_person_id: null,
  viewing_as_name: null,
  action: 'office.update',
  entity: 'office',
  entity_id: 'o1',
  before: null,
  after: null,
  request_id: null,
  ip: null,
  ...o,
});
const many = (n: number, o: (i: number) => Partial<RowData<AuditLogRow>>) => Array.from({ length: n }, (_, i) => row(o(i)));

describe('audit log, page by page', () => {
  const clock = new ManualClock('2026-12-20T02:00:00.000Z');
  let app: FastifyInstance;
  let sa: H;
  const stored = () => app.deps.store.repo(C.auditLog);
  const ask = (q: string) => app.inject({ method: 'GET', url: `/api/v1/staff/audit-log?${q}`, headers: sa });
  const log = async (q: string): Promise<Log> => {
    const res = await ask(q);
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as Log;
  };
  /** Every page of one question, as the portal reads on; `between` runs after each page. */
  const pages = async (q: string, between: () => Promise<unknown> = async () => undefined): Promise<Entry[][]> => {
    const all: Entry[][] = [];
    let mark: string | null = null;
    do {
      const page: Log = await log(mark ? `${q}&cursor=${mark}` : q);
      all.push(page.items);
      mark = page.next_cursor;
      await between();
    } while (mark);
    return all;
  };
  /** What `fn` answers, and how many rows of the log the store handed out for it. */
  const counted = async <T>(fn: () => Promise<T>): Promise<{ out: T; rows: number }> => {
    const store = app.deps.store as { repo: FastifyInstance['deps']['store']['repo'] };
    const real = store.repo.bind(store);
    let n = 0;
    store.repo = ((spec: Parameters<typeof real>[0]) => {
      const repo = real(spec);
      if (spec.name !== C.auditLog.name) return repo;
      return new Proxy(repo, {
        get: (t, k) => {
          const v = (t as never)[k] as unknown;
          if (typeof v !== 'function') return v;
          return async (...a: unknown[]) => {
            const out = (await (v as (...x: unknown[]) => Promise<unknown>).apply(t, a)) as unknown;
            n += Array.isArray(out) ? out.length : out ? 1 : 0;
            return out;
          };
        },
      });
    }) as typeof real;
    try {
      const out = await fn();
      return { out, rows: n };
    } finally {
      store.repo = real;
    }
  };

  before(async () => {
    app = await buildDemoApp({}, { clock });
    sa = bearer(await signIn(app, staff('sa')));
  });
  after(() => app.close());

  it('one page reads its own rows and one more, not the whole log', async () => {
    await stored().insertMany(many(3000, (i) => ({ entity: 'long', entity_id: `n${i}` })));
    clock.advance(1000);
    const first = await counted(() => log('limit=50'));
    assert.equal(first.rows, 51);
    assert.equal(first.out.items.length, 50);
    // The row the page mark names, the page, and one more to know whether there is another page.
    const second = await counted(() => log(`limit=50&cursor=${first.out.next_cursor}`));
    assert.equal(second.rows, 52);
    assert.equal(second.out.items.length, 50);
  });

  it('40 rows of the very same moment come once each, while new rows arrive between the pages', async () => {
    const same = await stored().insertMany(many(40, () => ({ entity: 'same_moment' })));
    clock.advance(1000);
    const got = await pages('entity=same_moment&limit=7', () => stored().insert(row({ entity: 'same_moment' })));
    assert.deepEqual(
      got.map((p) => p.length),
      [7, 7, 7, 7, 7, 5],
    );
    assert.deepEqual(
      got
        .flat()
        .map((e) => e.id)
        .sort(),
      same.map((r) => r.id).sort(),
    );
  });

  it('gives a question of before the same rows in the same order, and an old page mark goes on where it was', async () => {
    const all = (await stored().all()).reverse().map((r) => r.id);
    assert.deepEqual(
      (await pages('limit=500')).flat().map((e) => e.id),
      all,
    );
    const mark = (id: string) => Buffer.from(`a:${id}`).toString('base64url');
    assert.equal((await log(`limit=1&cursor=${mark(all[9]!)}`)).items[0]!.id, all[10]);
    for (const wrong of ['bogus', mark('no-such-row')]) {
      const res = await ask(`cursor=${wrong}`);
      assert.equal(res.statusCode, 400);
      assert.equal(res.json().error.code, 'INVALID_CURSOR');
    }
  });

  it('asks for whole days in Manila, the first and the last included', async () => {
    // 18 Dec 23:59:59.999, 19 Dec 00:00, 19 Dec 23:59:59.999 and 20 Dec 00:00 in Manila.
    const at = ['2026-12-18T15:59:59.999Z', '2026-12-18T16:00:00.000Z', '2026-12-19T15:59:59.999Z', '2026-12-19T16:00:00.000Z'] as const;
    for (const created_at of at) await stored().insert(row({ entity: 'dated' }), { created_at });
    const times = async (q: string) => (await log(`entity=dated&${q}`)).items.map((e) => e.at);
    assert.deepEqual(await times('from=2026-12-19&to=2026-12-19'), [at[2], at[1]]);
    assert.deepEqual(await times('from=2026-12-19'), [at[3], at[2], at[1]]);
    assert.deepEqual(await times('to=2026-12-19'), [at[2], at[1], at[0]]);
    assert.deepEqual(
      (await pages('entity=dated&from=2026-12-19&limit=1')).map((p) => p.map((e) => e.at)),
      [[at[3]], [at[2]], [at[1]]],
      'the first day is the end, though the log goes on',
    );
    const wrong = await ask('from=2026-12-20&to=2026-12-19');
    assert.equal(wrong.statusCode, 400);
    assert.equal(wrong.json().error.code, 'VALIDATION_FAILED');
    assert.equal(wrong.json().error.details.field, 'to');
    assert.equal((await ask('from=2026-02-31')).statusCode, 400);
  });

  it('finds three changes below 5,000 looks, and says there is more until it has looked', async () => {
    const changes = await stored().insertMany(
      ['office.update', 'relief_decision.waiting_list', 'office.delete'].map((action) => row({ entity: 'looked_at', action })),
    );
    clock.advance(1000);
    const looks = ['office.read', 'resident.search', 'file.url_issue', 'office.history_read', 'office.type_holders_read'];
    await stored().insertMany(many(5000, (i) => ({ entity: 'looked_at', action: looks[i % looks.length]! })));
    clock.advance(1000);
    const got = await pages('entity=looked_at&kind=changes');
    assert.deepEqual(got[0], [], 'the first 5,000 rows are all looks');
    assert.deepEqual(
      got
        .flat()
        .map((e) => e.id)
        .sort(),
      changes.map((r) => r.id).sort(),
    );
    assert.equal((await pages('entity=looked_at&kind=looks&limit=500')).flat().length, 5000);
  });

  it('tells apart what staff did, what a resident did and what the system did', async () => {
    const [byStaff, byResident, bySystem] = await stored().insertMany([
      row({ entity: 'who' }),
      row({ entity: 'who', actor_user_id: 'u-resident', actor_person_id: null, actor_name: 'Resident' }),
      row({ entity: 'who', actor_user_id: null, actor_person_id: null, actor_name: 'system' }),
    ]);
    const ids = async (q: string) => (await log(`entity=who&${q}`)).items.map((e) => e.id);
    assert.deepEqual(await ids('actor=resident'), [byResident!.id]);
    assert.deepEqual(await ids('actor=system'), [bySystem!.id]);
    assert.deepEqual(await ids('actor_person_id=sa'), [byStaff!.id]);
    assert.deepEqual(await ids('actor_person_id=sa&actor=system'), [], 'everything asked applies');
  });

  it('takes several kinds of record at once, and always says which questions it understands', async () => {
    const both = await log('entity=who,%20dated&limit=500');
    assert.deepEqual([...new Set(both.items.map((e) => e.entity))].sort(), ['dated', 'who']);
    assert.equal(both.items.length, 7);
    assert.equal((await ask(`entity=${Array.from({ length: 41 }, (_, i) => `k${i}`).join(',')}`)).statusCode, 400);
    const none = await log('entity=no_such_kind');
    assert.deepEqual([none.items, none.next_cursor], [[], null]);
    for (const known of ['from', 'to', 'kind', 'actor', 'entities', 'related', 'number']) assert.ok(none.filters.includes(known), known);
  });

  describe('the record of a row', () => {
    /** One made-up record, with no more than the log reads of it. */
    const put = async <T extends Row>(spec: CollectionSpec<T>, fields: Partial<T>): Promise<string> =>
      (await app.deps.store.repo(spec).insert(fields as never)).id;
    const rec = (entity: string, id: string, label: string | null = null, tab?: string): Rec => ({
      entity,
      id,
      label,
      exists: true,
      ...(tab ? { tab } : {}),
    });
    /** A row filed under `kind` and `id`: the record and the resident it has to name, and the histories it belongs to. */
    type Case = { kind: string; id: string | null; record: Rec | null; resident?: Who; in?: string[]; row?: string };
    let cases: Case[];
    /** The histories by name, and the kind and id they are asked for with. */
    let histories: Record<string, [kind: string, id: string]>;
    let her: Who;
    let herUser: string;
    let home: string;
    let member: string;

    before(async () => {
      const at = app.deps.store;
      const account = (await at.repo(C.residentAccounts).findOne({ resident_no: 'MM-RES-2024-9101' }))!;
      her = { id: account.id, number: account.resident_no };
      herUser = account.user_id!;
      const by = { account_id: her.id };
      home = (await at.repo(C.households).findOne({ owner_account_id: her.id }))!.id;
      member = (await at.repo(C.familyMembers).findOne({ household_id: home }))!.id;
      const family = (await at.repo(C.families).findOne({ household_id: home }))!.id;
      const person = (await at.repo(C.individuals).findOne(by))!.id;
      const needs = await put(C.vulnerability, { household_id: home, family_id: family, owner_account_id: her.id });
      const reported = await put(C.barangayUpdates, {
        barangay_id: account.barangay_id,
        person: { kind: 'individual', id: her.id, name: 'Rosario Villanueva' },
      });
      const card = (await at.repo(C.residentIds).findOne(by))?.id ?? (await put(C.residentIds, { ...by, number: her.number }));
      const scan = await put(C.idScans, { resident_id: card });
      const strayScan = await put(C.idScans, { resident_id: null });
      const verification = (await at.repo(C.verificationSubmissions).findOne(by))!.id;
      const file = (fields: object) => put(C.files, { key: `test/${randomUUID()}`, owner_user_id: herUser, ...fields });
      const idPhoto = await file({ attached_to: { entity: 'verification_submission', entity_id: verification } });
      await at.repo(C.verificationSubmissions).update(verification, { id_scan_file_id: idPhoto });
      const loose = await file({ attached_to: null });
      const request = randomUUID();
      const paper = await file({ attached_to: { entity: 'request', entity_id: request } });
      const tlg = 'TLG-2026-TEST-1';
      await put(C.requests, {
        id: request,
        kind: 'tulong',
        reference_no: tlg,
        applicant_account_id: her.id,
        attachments: [{ file_id: paper }] as never,
      });
      const incident = await put(C.incidents, { ...by, ref: 'IR-2026-TEST-1' });
      const handled = await put(C.incidents, { ...by, ref: 'IR-2026-TEST-2', command_managed: true });
      const intake = await put(C.reliefIntakes, { owner_account_id: her.id });
      const handout = await put(C.reliefOperations, { intake_id: intake });
      const centre = await put(C.evacuationCentres, { name: 'Test Covered Court' });
      const settings = await put(C.centreConfigurations, { centre_id: centre });
      const inside = await put(C.evacuationFamilies, { family_id: family, owner_account_id: her.id });
      const storm = await put(C.damageEvents, { name: 'Test Storm' });
      const burial = (await at.repo(C.services).findOne({ key: 'tulong_burial' }))!;
      const version = (await at.repo(C.serviceVersions).findOne({ service_key: burial.key, number: burial.published_version! }))!;
      const program = version.definition['name'] as string;
      const clerk = (await at.repo(C.staffProfiles).findOne({ person_id: 'mswdo2' }))!.display_name;
      const access = (await at.repo(C.reliefAccess).findOne({ person_id: 'mswdo2' }))?.id;
      const auditor = (await at.repo(C.roles).findOne({ key: 'auditor' }))!.title;
      const shared = (visibility: string) => ({ managed_directory: true, coordination: { data: { visibility } } as never });

      const [resident, household, filed, center] = [
        rec('resident', her.id, her.number),
        rec('household', home),
        rec('request', request, tlg, 'tulong'),
        rec('evacuation_centre', centre, 'Test Covered Court'),
      ];
      const idCard = rec('resident_id', card, her.number);
      const report = rec('command_incident', handled, 'IR-2026-TEST-2');
      const relief = rec('relief_intake', intake);
      const burialRecord = rec('service', burial.key, program);
      const both = ['resident', 'household'];
      histories = {
        resident: ['resident', her.number],
        household: ['household', home],
        card: ['resident_id', her.number],
        verification: ['verification_submission', verification],
        request: ['request_chat', request],
        report: ['incident', handled],
        relief: ['relief_operation', handout],
        centre: ['evacuation_centre', centre],
        inside: ['evacuation_family', inside],
        disaster: ['damage_event', storm],
        program: ['service', burial.id],
        clerk: ['staff_user', 'mswdo2'],
      };
      cases = [
        { kind: 'resident', id: her.id, record: resident, resident: her, in: both },
        { kind: 'resident', id: her.number, record: resident, resident: her, in: both },
        { kind: 'resident_account', id: her.id, record: resident, resident: her, in: both },
        { kind: 'resident_user', id: herUser, record: resident, resident: her, in: both },
        { kind: 'individual_photo', id: person, record: resident, resident: her, in: both },
        { kind: 'household', id: home, record: household, resident: her, in: both },
        { kind: 'family', id: family, record: household, resident: her, in: both },
        { kind: 'family_vulnerability', id: family, record: household, resident: her, in: both },
        { kind: 'family_vulnerability', id: needs, record: household, resident: her, in: both },
        { kind: 'barangay_update', id: reported, record: rec('barangay_update', reported), in: both },
        {
          kind: 'verification_submission',
          id: verification,
          record: rec('verification_submission', verification),
          resident: her,
          in: ['resident', 'verification'],
        },
        {
          kind: 'file',
          id: idPhoto,
          record: rec('verification_submission', verification),
          resident: her,
          in: ['resident', 'verification'],
        },
        { kind: 'file', id: loose, record: rec('file', loose), resident: her, in: ['resident'] },
        { kind: 'resident_id', id: card, record: idCard, resident: her, in: ['resident', 'card'] },
        { kind: 'resident_id', id: her.number, record: idCard, resident: her, in: ['resident', 'card'] },
        { kind: 'id_scan', id: scan, record: idCard, resident: her, in: ['resident', 'card'] },
        { kind: 'id_scan', id: strayScan, record: rec('id_scan', strayScan) },
        ...(await Promise.all(
          (
            [
              ['wallet_id', put(C.walletIds, { ...by, type_key: 'test' })],
              ['signature', put(C.signatures, by)],
              ['master_file', put(C.masterFile, { ...by, document_type: 'test' })],
            ] as const
          ).map(async ([kind, id]) => ({ kind, id: await id, record: rec(kind, await id), resident: her, in: ['resident'] })),
        )),
        ...(await Promise.all(
          (
            [
              ['privacy_request', put(C.privacyRequests, { ...by, ref: 'PRV-TEST-1', user_id: herUser }), 'PRV-TEST-1', her, ['resident']],
              ['problem_report', put(C.problemReports, { ...by, ref: 'PRB-TEST-1' }), 'PRB-TEST-1', her, []],
              ['payment', put(C.payments, { ...by, ref: 'PAY-TEST-1', request_id: request }), 'PAY-TEST-1', her, ['request']],
              // Two accounts: the row names neither, but it is in the history of both.
              [
                'duplicate_candidate',
                put(C.duplicateCandidates, { ref: 'DUP-TEST-1', a_account_id: 'another', b_account_id: her.id }),
                'DUP-TEST-1',
                undefined,
                ['resident'],
              ],
              ['import', put(C.imports, { ref: 'IMP-TEST-1' }), 'IMP-TEST-1', undefined, []],
              ['relief_cycle', put(C.reliefCycles, { name: 'Test round' }), 'Test round', undefined, []],
              ['relief_lot', put(C.reliefLots, { lot_code: 'Lot-Test-1' }), 'Lot-Test-1', undefined, []],
              ['relief_warehouse', put(C.reliefWarehouses, { name: 'Test warehouse' }), 'Test warehouse', undefined, []],
              ['relief_item', put(C.reliefItems, { name: 'Test rice' }), 'Test rice', undefined, []],
              ['post', put(C.posts, { title: 'Test post' }), 'Test post', undefined, []],
              ['event', put(C.calendarEvents, { title: 'Test event' }), 'Test event', undefined, []],
              ['post_category', put(C.postCategories, { key: 'test-category', name: 'Test category' }), 'Test category', undefined, []],
              ['broadcast', put(C.broadcasts, { title: 'Test broadcast' }), 'Test broadcast', undefined, []],
              ['advisory', put(C.advisories, { title: 'Test advisory' }), 'Test advisory', undefined, []],
              ['alert_advisory', put(C.alertAdvisories, { content: { title: 'Test alert' } as never }), 'Test alert', undefined, []],
              [
                'app_content',
                put(C.appContent, { kind: 'poster', key: 'test', live: { title: 'Test poster' }, draft: null }),
                'Test poster',
                undefined,
                [],
              ],
              ['faq', put(C.faq, { question: 'Test question?' }), 'Test question?', undefined, []],
              ['hotline', put(C.hotlines, { name: 'Test hotline' }), 'Test hotline', undefined, []],
              ['coordination_contact', put(C.hotlines, { name: 'Test desk', ...shared('public') }), 'Test desk', undefined, []],
              // Only the people it is shared with see an internal contact: the log does not say its name.
              ['coordination_contact', put(C.hotlines, { name: 'Inside line', ...shared('internal') }), null, undefined, []],
              ['directory_office', put(C.directoryOffices, { key: 'test-office', name: 'Test office' }), 'Test office', undefined, []],
              ['official', put(C.officials, { name: 'Sample Official' }), 'Sample Official', undefined, []],
              [
                'notification_template',
                put(C.notificationTemplates, { key: 'test_template', name: 'Test template' }),
                'Test template',
                undefined,
                [],
              ],
              ['relief_request', put(C.reliefRequests, { owner_user_id: herUser }), null, her, []],
            ] as const
          ).map(async ([kind, id, label, resident, where]) => ({
            kind,
            id: await id,
            record: rec(kind, await id, label),
            ...(resident ? { resident } : {}),
            in: [...where],
          })),
        )),
        { kind: 'request', id: request, record: filed, resident: her, in: ['request'] },
        { kind: 'request_chat', id: request, record: filed, resident: her, in: ['request'] },
        { kind: 'file', id: paper, record: filed, resident: her, in: ['request'] },
        { kind: 'incident', id: incident, record: rec('incident', incident, 'IR-2026-TEST-1'), resident: her },
        { kind: 'incident', id: handled, record: report, resident: her, in: ['report'] },
        { kind: 'command_incident', id: handled, record: report, resident: her, in: ['report'] },
        { kind: 'incident_chat', id: handled, record: report, resident: her, in: ['report'] },
        { kind: 'relief_intake', id: intake, record: relief, resident: her, in: ['relief'] },
        { kind: 'relief_operation', id: intake, record: relief, resident: her, in: ['relief'] },
        { kind: 'relief_operation', id: handout, record: relief, resident: her, in: ['relief'] },
        {
          kind: 'relief_distribution_reference',
          id: await put(C.reliefDistributionReferences, { intake_id: intake }),
          record: relief,
          resident: her,
          in: ['relief'],
        },
        { kind: 'evacuation_centre', id: centre, record: center, in: ['centre'] },
        { kind: 'centre_profile', id: centre, record: center, in: ['centre'] },
        { kind: 'centre_configuration', id: settings, record: center, in: ['centre'] },
        { kind: 'centre_review', id: await put(C.reviewCases, { configuration_id: settings }), record: center, in: ['centre'] },
        { kind: 'centre_team', id: await put(C.centreTeams, { centre_id: centre }), record: center, in: ['centre'] },
        { kind: 'evacuation_family', id: inside, record: rec('evacuation_family', inside), resident: her, in: ['inside'] },
        {
          kind: 'evacuation_assistance',
          id: await put(C.evacuationAssistance, { aggregate_id: inside }),
          record: rec('evacuation_family', inside),
          resident: her,
          in: ['inside'],
        },
        { kind: 'disaster', id: storm, record: rec('disaster', storm, 'Test Storm'), in: ['disaster'] },
        { kind: 'damage_event', id: storm, record: rec('disaster', storm, 'Test Storm'), in: ['disaster'] },
        { kind: 'service', id: burial.key, record: burialRecord, in: ['program'] },
        // Its dates were filed under its id until 26 Dec 2026.
        { kind: 'service', id: burial.id, record: burialRecord, in: ['program'] },
        { kind: 'tulong_programme', id: burial.key, record: burialRecord, in: ['program'] },
        { kind: 'relief_rule', id: burial.key, record: rec('relief_rule', burial.key, program) },
        { kind: 'role', id: 'auditor', record: rec('role', 'auditor', auditor) },
        { kind: 'staff_user', id: 'mswdo2', record: rec('staff_user', 'mswdo2', clerk), in: ['clerk'] },
        {
          kind: 'relief_access',
          id: access ?? (await put(C.reliefAccess, { person_id: 'mswdo2' })),
          record: rec('staff_user', 'mswdo2', clerk),
          in: ['clerk'],
        },
        { kind: 'office', id: 'test-kind', record: rec('office', 'test-kind') },
        { kind: 'post', id: 'no-such-post', record: { entity: 'post', id: 'no-such-post', label: null, exists: false } },
        { kind: 'resident', id: null, record: null },
      ];
      const saved = await stored().insertMany(cases.map((c) => row({ action: 'record.check', entity: c.kind, entity_id: c.id })));
      saved.forEach((r, i) => (cases[i]!.row = r.id));
    });

    const shown = (e: { entity: string; entity_id: string | null }) => `${e.entity} ${e.entity_id}`;
    const history = (name: string) =>
      cases
        .filter((c) => c.in?.includes(name))
        .map((c) => `${c.kind} ${c.id}`)
        .sort();

    it("is named by its number or public name, with its resident's number, and never with a resident's name", async () => {
      const res = await ask('action=record.check&limit=500');
      assert.equal(res.statusCode, 200, res.body);
      const items = (res.json() as Log).items;
      assert.equal(items.length, cases.length);
      for (const c of cases) {
        const got = items.find((e) => e.id === c.row)!;
        assert.deepEqual([got.record, got.resident], [c.record, c.resident ?? null], `${c.kind} ${c.id}`);
      }
      for (const name of ['Rosario', 'Villanueva', 'Danilo', 'Inside line']) assert.ok(!res.body.includes(name), name);
    });

    it('has one history, each row in it once, whatever its rows are filed under', async () => {
      for (const [name, [kind, id]] of Object.entries(histories)) {
        const got = await log(`entity=${kind}&entity_id=${id}&related=1&action=record.check&limit=500`);
        assert.deepEqual(got.items.map(shown).sort(), history(name), name);
        assert.deepEqual(got.about, cases.find((c) => c.kind === kind && c.id === id)!.record, name);
      }
    });

    it('is found by its number, typed in any way', async () => {
      const typed: [number: string, name: string][] = [
        [' mm-res-2024-9101 ', 'resident'],
        ['tlg-2026-test-1', 'request'],
        ['IR-2026-test-2', 'report'],
      ];
      for (const [number, name] of typed) {
        const got = await log(`number=${encodeURIComponent(number)}&action=record.check&limit=500`);
        assert.deepEqual(got.items.map(shown).sort(), history(name), number);
        assert.equal(got.about!.label, number.trim().toUpperCase());
      }
      const kinds = { 'pay-test-1': 'payment', 'dup-test-1': 'duplicate_candidate', 'prv-test-1': 'privacy_request' };
      const more = { 'prb-test-1': 'problem_report', 'imp-test-1': 'import', 'LOT-TEST-1': 'relief_lot' };
      for (const [number, kind] of Object.entries({ ...kinds, ...more })) {
        const got = await log(`number=${number}`);
        assert.deepEqual([got.about?.entity, got.items.map((e) => e.entity)], [kind, [kind]], number);
      }
      const none = await log('number=MM-RES-0000-0000');
      assert.deepEqual([none.items, none.next_cursor, none.about], [[], null, null]);
    });

    it('is never the whole log by mistake: without one kind and its id, or a number, its history is refused', async () => {
      for (const q of ['related=1', 'related=1&entity=resident', 'related=1&entity=resident,household&entity_id=x']) {
        const res = await ask(q);
        assert.equal(res.statusCode, 400, q);
        assert.deepEqual([res.json().error.code, res.json().error.details.field], ['VALIDATION_FAILED', 'entity_id']);
      }
    });

    it('is named also when nothing was done with it; without a question for one record there is none', async () => {
      const post = await put(C.posts, { title: 'Quiet post' });
      for (const q of [`entity=post&entity_id=${post}`, `entity=post&entity_id=${post}&related=1`]) {
        const got = await log(q);
        assert.deepEqual([got.items, got.about], [[], rec('post', post, 'Quiet post')]);
      }
      assert.equal((await log('entity=post')).about, null);
      assert.equal((await log(`entity_id=${post}`)).about, null);
    });

    it('its history goes on page by page while new rows arrive', async () => {
      const q = `entity=resident&entity_id=${her.id}&related=1&action=record.check&limit=4`;
      clock.advance(1000);
      const got = (await pages(q, () => stored().insert(row({ action: 'record.check', entity: 'resident', entity_id: her.id })))).flat();
      assert.deepEqual(got.map(shown).sort(), history('resident'));
      assert.equal(new Set(got.map((e) => e.id)).size, got.length);
    });

    it('a deleted role and a removed staff account keep the name that their own rows say', async () => {
      await stored().insertMany([
        row({ entity: 'role', entity_id: 'gone-role', action: 'role.delete', before: { title: 'Gone role' } }),
        row({ entity: 'staff_user', entity_id: 'invited-00000000', action: 'staff_user.remove', before: { name: 'Gone Staff 9' } }),
      ]);
      for (const [entity, id, label] of [
        ['role', 'gone-role', 'Gone role'],
        ['staff_user', 'invited-00000000', 'Gone Staff 9'],
      ]) {
        const got = await log(`entity=${entity}&entity_id=${id}&related=1`);
        const gone = { entity, id, label, exists: false };
        assert.deepEqual([got.items.map((e) => [e.record, e.entity_deleted]), got.about], [[[gone, true]], gone]);
      }
    });

    it('what residents changed before 26 Dec 2026 is found too, though those rows name no record, or a family member', async () => {
      const by = { actor_user_id: herUser, actor_person_id: null, actor_name: 'Rosario Villanueva' };
      const someone = (await app.deps.store.repo(C.residentAccounts).findOne({ resident_no: 'MM-RES-2024-9001' }))!;
      const [photo, child] = await stored().insertMany([
        row({ ...by, action: 'resident.photo_set', entity: 'resident', entity_id: null, after: { fields: ['file_id'] } }),
        row({ ...by, action: 'household.member_update', entity: 'household', entity_id: member, after: { fields: ['occupation'] } }),
        row({ ...by, action: 'resident.photo_set', entity: 'resident', entity_id: null, actor_user_id: someone.user_id }),
      ]);
      const found = async (q: string) =>
        (await log(`${q}&related=1&actor=resident&limit=500`)).items.filter((e) => [photo!.id, child!.id].includes(e.id));
      for (const q of [`entity=resident&entity_id=${her.id}`, `entity=household&entity_id=${home}`]) {
        const items = await found(q);
        assert.deepEqual(items.map((e) => e.id).sort(), [photo!.id, child!.id].sort(), q);
        const get = (id: string) => items.find((e) => e.id === id)!;
        assert.deepEqual([get(photo!.id).record, get(photo!.id).resident, get(photo!.id).actor_name], [null, her, 'Resident']);
        assert.deepEqual([get(child!.id).record, get(child!.id).resident], [rec('household', home), her]);
      }
      const all = (await log(`entity=resident&entity_id=${her.id}&related=1&limit=500`)).items;
      assert.ok(!all.some((e) => e.resident?.id === someone.id), 'nothing of anybody else');
    });

    it('a resident opened by number and by id, a new address, their new photo, their ID photo opened: one history', async () => {
      const ana = await verifiedCitizen(app, { first: 'Anatalia', last: 'Halimbawa', mobile: '09175550123', barangay: 'Matanglad' });
      const done: string[] = [];
      const call = async (method: string, url: string, headers: H, payload?: object) => {
        const id = `history-${randomUUID()}`;
        const res = await app.inject({
          method: method as 'GET',
          url: `/api/v1${url}`,
          headers: { ...headers, 'x-request-id': id },
          ...(payload ? { payload } : {}),
        });
        assert.ok(res.statusCode < 300, `${method} ${url}: ${res.statusCode} ${res.body}`);
        done.push(id);
        return res.json();
      };
      await call('GET', `/staff/residents/${ana.residentNo}`, sa);
      const open = await call('GET', `/staff/residents/${ana.accountId}`, sa);
      await call('PATCH', `/staff/residents/${ana.accountId}`, sa, { address: 'Sitio Halimbawa', expected_version: open.version });
      const file_id = await uploadAs(app, ana.h, 'profile_photo', [64, 64]);
      await call('PUT', '/citizen/profile/photo', ana.h, { file_id });
      const sent = (await app.deps.store.repo(C.verificationSubmissions).findOne({ account_id: ana.accountId }))!;
      await call('GET', `/files/${sent.id_scan_file_id}/url`, sa);
      for (const q of [`entity=resident&entity_id=${ana.accountId}&related=1`, `number=${ana.residentNo.toLowerCase()}`]) {
        const got = await log(`${q}&limit=500`);
        const ours = got.items.filter((e) => done.includes(e.request_id ?? ''));
        assert.deepEqual(ours.map((e) => e.request_id).sort(), [...done].sort(), q);
        assert.deepEqual(got.about, rec('resident', ana.accountId, ana.residentNo));
        for (const e of got.items) assert.deepEqual(e.resident, { id: ana.accountId, number: ana.residentNo }, e.action);
        assert.ok(!/Anatalia|Halimbawa/.test(JSON.stringify(got)));
      }
    });

    it('says which fields a change touched and the role the person had, and not from which address', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/v1/staff/households/${home}`,
        headers: sa,
        payload: { household: { number_of_rooms: 4 }, family_name: 'Villanueva' },
      });
      assert.equal(res.statusCode, 200, res.body);
      const [e] = (await log(`entity=household&entity_id=${home}&action=household.update&limit=1`)).items;
      assert.deepEqual(e!.changed, ['number_of_rooms'], 'a family name that was sent again is no change');
      const saved = (await stored().get(e!.id))!;
      assert.ok(saved.actor_role && saved.ip);
      assert.deepEqual([e!.actor_role, e!.ip], [saved.actor_role, null]);
    });
  });
});
