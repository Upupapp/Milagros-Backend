// Item 16 (RA 10173, owner-approved round 2, 23 Nov 2026): staff reads of residents' personal data and residents' own
// writes leave one audit row each, with the route, record id, filter keys and field names but never the content; new
// audit rows withhold personal values in before/after. Which routes are covered: audit-coverage.test.ts.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C, type AuditLogRow } from '../../src/data/collections.ts';
import { AUDITED_READS, minimise, WITHHELD } from '../../src/modules/audit/policy.ts';
import { markPersonalRead } from '../../src/modules/audit/personal.ts';
import { bearer, buildDemoApp, NICANOR, reopenDokyu, signIn } from '../helpers.ts';
import { uploadAs, verifiedCitizen, withRequiredFiles } from '../request-helpers.ts';

type H = Record<string, string>;

describe('personal-data audit (item 16)', () => {
  let app: FastifyInstance;
  let sa: H;
  let ana: Awaited<ReturnType<typeof verifiedCitizen>>;

  const call = async (method: string, url: string, headers: H, payload?: unknown) => {
    const rid = `pd-${randomUUID()}`;
    const res = await app.inject({
      method: method as 'GET',
      url: `/api/v1${url}`,
      headers: { ...headers, 'x-request-id': rid },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
    const rows = await app.deps.store.repo(C.auditLog).all({ request_id: rid });
    return { res, rows };
  };
  /** Exactly one row, with this action; its text holds none of `secrets`. */
  const one = (rows: AuditLogRow[], action: string, secrets: string[] = []) => {
    assert.equal(rows.length, 1, JSON.stringify(rows));
    const row = rows[0]!;
    assert.equal(row.action, action);
    const text = JSON.stringify(row);
    for (const s of secrets) assert.ok(!text.includes(s), `audit row carries "${s}": ${text}`);
    return row;
  };

  before(async () => {
    app = await buildDemoApp();
    await reopenDokyu(app);
    sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
    ana = await verifiedCitizen(app, { first: 'Anatalia', last: 'Privado', mobile: '09175550123', barangay: 'Matanglad' });
  });
  after(() => app.close());

  describe('staff reads', () => {
    it('a resident list read leaves one row with the filter, free-text values withheld; the detail read names the record', async () => {
      const l = await call('GET', '/staff/residents?q=Anatalia&barangay=Matanglad', sa);
      assert.equal(l.res.statusCode, 200, l.res.body);
      const row = one(l.rows, 'resident.list', ['Anatalia']);
      assert.equal(row.entity_id, null);
      assert.deepEqual(row.after, { route: 'GET /staff/residents', filter: { q: WITHHELD, barangay: 'Matanglad', limit: 50 } });
      assert.equal(row.actor_name, 'Super Admin');
      const d = await call('GET', `/staff/residents/${ana.accountId}`, sa);
      assert.equal(d.res.statusCode, 200, d.res.body);
      const r = one(d.rows, 'resident.read', ['Anatalia', 'Privado', '09175550123', '1988-03-15']);
      assert.equal(r.entity, 'resident');
      assert.equal(r.entity_id, ana.accountId);
      assert.deepEqual(r.after, { route: 'GET /staff/residents/:id' });
    });

    it('a failed read leaves no row', async () => {
      const { res, rows } = await call('GET', '/staff/residents/no-such-resident', sa);
      assert.equal(res.statusCode, 404);
      assert.equal(rows.length, 0);
      const guest = await call('GET', `/staff/residents/${ana.accountId}`, {});
      assert.equal(guest.res.statusCode, 401);
      assert.equal(guest.rows.length, 0);
    });

    it('household, verification, duplicate and Resident ID reads are audited', async () => {
      const a = (await app.deps.store.repo(C.residentAccounts).findOne({ resident_no: 'MM-RES-2024-9101' }))!;
      const h = (await app.deps.store.repo(C.households).findOne({ owner_account_id: a.id }))!;
      one((await call('GET', `/staff/households/${h.id}`, sa)).rows, 'household.read');
      one((await call('GET', '/staff/households', sa)).rows, 'household.list');
      const s = (await app.deps.store.repo(C.verificationSubmissions).findOne({ account_id: ana.accountId }))!;
      const v = await call('GET', `/staff/verification/${s.id}`, sa);
      assert.equal(v.res.statusCode, 200, v.res.body);
      assert.equal(one(v.rows, 'verification_submission.read', ['Anatalia']).entity_id, s.id);
      one((await call('GET', '/staff/verification-queue', sa)).rows, 'verification_submission.list');
      const other = (await app.deps.store.repo(C.residentAccounts).findOne({ resident_no: 'MM-RES-2024-9001' }))!;
      const dup = await app.deps.store.run((tx) =>
        tx.repo(C.duplicateCandidates).insert({
          ref: 'DUP-2026-0901',
          a_account_id: other.id,
          b_account_id: ana.accountId,
          barangay: 'Matanglad',
          barangay_id: a.barangay_id,
          match: { rule: 'name_birthdate', fields: ['name', 'birthdate'], score: 80 },
          detected_by: 'scan',
          status: 'open',
          resolution: null,
          citizen_response: null,
          citizen_responded_at: null,
          merged_request_ids: [],
          decided_by_user_id: null,
          decided_by: null,
          decided_at: null,
          history: [],
        }),
      );
      const d = await call('GET', `/staff/duplicates/${dup.id}`, sa);
      assert.equal(d.res.statusCode, 200, d.res.body);
      assert.equal(one(d.rows, 'duplicate_candidate.read', ['Anatalia']).entity_id, dup.id);
      one((await call('GET', '/staff/resident-ids', sa)).rows, 'resident_id.list');
      one((await call('GET', '/staff/id-scans', sa)).rows, 'id_scan.list');
    });

    it('a staff signed URL for an ID scan or selfie is audited; the resident opening their own is not; public content is not', async () => {
      const s = (await app.deps.store.repo(C.verificationSubmissions).findOne({ account_id: ana.accountId }))!;
      const staffUrl = await call('GET', `/files/${s.selfie_file_id}/url`, sa);
      assert.equal(staffUrl.res.statusCode, 200, staffUrl.res.body);
      const row = one(staffUrl.rows, 'file.url_issue');
      assert.equal(row.entity_id, s.selfie_file_id);
      assert.equal((row.after as { purpose: string }).purpose, 'selfie');
      assert.ok(!JSON.stringify(row).includes('sig='), 'the signed URL itself is not stored');
      const own = await call('GET', `/files/${s.id_scan_file_id}/url`, ana.h);
      assert.equal(own.res.statusCode, 200, own.res.body);
      assert.equal(own.rows.length, 0);
      const banner = await uploadAs(app, sa, 'banner');
      const pub = await call('GET', `/files/${banner}/url`, sa);
      assert.equal(pub.res.statusCode, 200, pub.res.body);
      assert.equal(pub.rows.length, 0);
    });

    it('request detail and chat reads are audited (Dokyu/Tulong)', async () => {
      const r = await app.inject({
        method: 'POST',
        url: '/api/v1/citizen/requests',
        headers: ana.h,
        payload: await withRequiredFiles(app, ana.h, { client_uuid: randomUUID(), service_key: 'tulong_medical' }),
      });
      assert.ok(r.statusCode < 300, r.body);
      const id = r.json().id as string;
      const d = await call('GET', `/staff/requests/${id}`, sa);
      assert.equal(d.res.statusCode, 200, d.res.body);
      assert.equal(one(d.rows, 'request.read', ['Anatalia']).entity_id, id);
      const chat = await call('GET', `/staff/requests/${id}/chat`, sa);
      assert.equal(chat.res.statusCode, 200, chat.res.body);
      one(chat.rows, 'request.chat_read');
      const l = await call('GET', '/staff/requests?kind=tulong', sa);
      assert.equal(l.res.statusCode, 200, l.res.body);
      assert.equal((one(l.rows, 'request.list').after as { filter: { kind: string } }).filter.kind, 'tulong');
    });

    it('privacy request, problem report and incident report reads are audited', async () => {
      const p = await app.inject({
        method: 'POST',
        url: '/api/v1/citizen/privacy-requests',
        headers: ana.h,
        payload: { type: 'correct', details: 'My birthdate is wrong' },
      });
      assert.equal(p.statusCode, 201, p.body);
      const pr = await call('GET', `/staff/privacy-requests/${p.json().id}`, sa);
      assert.equal(pr.res.statusCode, 200, pr.res.body);
      one(pr.rows, 'privacy_request.read', ['My birthdate is wrong']);
      const b = await app.inject({
        method: 'POST',
        url: '/api/v1/citizen/problem-reports',
        headers: ana.h,
        payload: { client_uuid: randomUUID(), category: 'Account', text: 'Cannot change my photo please help' },
      });
      assert.ok(b.statusCode < 300, b.body);
      one((await call('GET', `/staff/problem-reports/${b.json().id}`, sa)).rows, 'problem_report.read', ['Cannot change']);
      const nh = bearer(await signIn(app, NICANOR));
      const inc = await app.inject({
        method: 'POST',
        url: '/api/v1/citizen/incidents',
        headers: nh,
        payload: { client_uuid: randomUUID(), type: 'flood', description: 'Water at the house of my neighbour' },
      });
      assert.ok(inc.statusCode < 300, inc.body);
      const i = await call('GET', `/staff/incidents/${inc.json().id}`, sa);
      assert.equal(i.res.statusCode, 200, i.res.body);
      one(i.rows, 'incident.read', ['neighbour']);
    });

    it('every audited list route without parameters leaves one row on success and none on refusal', async () => {
      for (const [key, rule] of Object.entries(AUDITED_READS)) {
        if (key.includes(':')) continue;
        const { res, rows } = await call('GET', key.slice(4), sa);
        if (res.statusCode < 300) one(rows, rule.action);
        else assert.equal(rows.length, 0, `${key} → ${res.statusCode} left a row`);
      }
    });

    it('a handler that already audits its read (vulnerability) gets no second row', async () => {
      const a = (await app.deps.store.repo(C.residentAccounts).findOne({ resident_no: 'MM-RES-2024-9101' }))!;
      const f = (await app.deps.store.repo(C.families).findOne({ owner_account_id: a.id }))!;
      const { res, rows } = await call('GET', `/staff/families/${f.id}/vulnerability`, sa);
      assert.equal(res.statusCode, 200, res.body);
      one(rows, 'vulnerability.read');
    });

    it('fails closed: when the read cannot be audited the data is not sent', async () => {
      const app2 = await buildDemoApp({}, {}, (a) => {
        a.get('/api/v1/staff/test-personal', { schema: { hide: true } }, async (req) => {
          markPersonalRead(req, { action: 't.read', entity: 'resident', entity_id: 'x', after: { bad: () => 1 } });
          return { secret: 'Anatalia Privado' };
        });
      });
      try {
        const res = await app2.inject({ method: 'GET', url: '/api/v1/staff/test-personal' });
        assert.equal(res.statusCode, 500, res.body);
        assert.ok(!res.body.includes('Anatalia'), res.body);
      } finally {
        await app2.close();
      }
    });
  });

  describe("residents' own writes", () => {
    it('registration, profile and household edits record the resident by user id and field names only', async () => {
      const reg = await call(
        'POST',
        '/citizen/register',
        {},
        {
          first_name: 'Rosalinda',
          last_name: 'Tagaytay',
          birthdate: '1990-01-02',
          sex: 'Female',
          mobile: '09175550456',
          email: 'rosalinda.tagaytay@example.com',
          barangay: 'Matanglad',
          password: 'Sample-Pass1',
          terms_accepted: true,
        },
      );
      assert.equal(reg.res.statusCode, 201, reg.res.body);
      const userId = reg.res.json().me.user.id as string;
      const r = one(reg.rows, 'resident.register', [
        'Rosalinda',
        'Tagaytay',
        '09175550456',
        'rosalinda.tagaytay',
        '1990-01-02',
        'Sample-Pass1',
      ]);
      assert.equal(r.actor_user_id, userId);
      assert.equal(r.actor_name, 'Resident');
      assert.equal(r.entity_id, reg.res.json().me.account.id);
      assert.ok((r.after as { fields: string[] }).fields.includes('first_name'));
      const h = bearer(await signIn(app, 'rosalinda.tagaytay@example.com', 'Sample-Pass1'));
      const p = await call('PATCH', '/citizen/profile', h, {
        personal: { occupation: 'Seamstress', complete_address: 'Purok 3, near the chapel' },
      });
      assert.equal(p.res.statusCode, 200, p.res.body);
      const pr = one(p.rows, 'resident.profile_update', ['Seamstress', 'chapel', 'Rosalinda']);
      assert.equal(pr.actor_user_id, userId);
      assert.equal(pr.actor_person_id, null);
      assert.deepEqual((pr.after as { fields: string[] }).fields.sort(), ['personal.complete_address', 'personal.occupation']);
      const add = await call('POST', '/citizen/family-members', h, {
        full_name: 'Juanito Tagaytay',
        relationship_to_head: 'Son',
        birthdate: '2015-05-05',
      });
      assert.equal(add.res.statusCode, 201, add.res.body);
      const memberId = add.res.json().individualId as string;
      // Filed under the household, as staff file it (26 Dec 2026); which member is in the row.
      const home = (await app.deps.store.repo(C.households).findOne({ owner_account_id: r.entity_id! }))!;
      const added = one(add.rows, 'household.member_add', ['Juanito', '2015-05-05']);
      assert.deepEqual([added.entity_id, (added.after as { member_id: string }).member_id], [home.id, memberId]);
      const upd = await call('PATCH', `/citizen/family-members/${memberId}`, h, { occupation: 'Student' });
      assert.equal(upd.res.statusCode, 200, upd.res.body);
      const updated = one(upd.rows, 'household.member_update', ['Student']);
      assert.equal(updated.entity_id, home.id);
      assert.deepEqual(updated.after, {
        route: 'PATCH /citizen/family-members/:id',
        fields: ['occupation'],
        member_id: memberId,
      });
      assert.deepEqual(updated.changed, ['occupation']);
      const del = await call('DELETE', `/citizen/family-members/${memberId}`, h);
      assert.equal(del.res.statusCode, 200, del.res.body);
      const removed = one(del.rows, 'household.member_remove');
      assert.deepEqual([removed.entity_id, (removed.after as { member_id: string }).member_id], [home.id, memberId]);
    });

    it('what the answer does not name is filed under the record it changed: photo, signature, household, needs, verification', async () => {
      const account = (await app.deps.store.repo(C.residentAccounts).findOne({ resident_no: 'MM-RES-2024-9101' }))!;
      const h = bearer(await signIn(app, 'rosario.villanueva@example.com'));
      const home = (await app.deps.store.repo(C.households).findOne({ owner_account_id: account.id }))!;
      const filed = async (method: string, url: string, action: string, payload?: unknown) => {
        const { res, rows } = await call(method, url, h, payload);
        assert.ok(res.statusCode < 300, `${method} ${url}: ${res.statusCode} ${res.body}`);
        return one(rows, action).entity_id;
      };
      const photo = await uploadAs(app, h, 'profile_photo', [64, 64]);
      assert.equal(await filed('PUT', '/citizen/profile/photo', 'resident.photo_set', { file_id: photo }), account.id);
      assert.equal(await filed('DELETE', '/citizen/profile/photo', 'resident.photo_remove'), account.id);
      const strokes = [
        [
          [0.1, 0.2],
          [0.3, 0.4],
        ],
      ];
      assert.equal(await filed('PUT', '/citizen/signature', 'signature.set', { strokes }), account.id);
      assert.equal(await filed('DELETE', '/citizen/signature', 'signature.remove'), account.id);
      assert.equal(await filed('PUT', '/citizen/household', 'household.update', { household: { number_of_rooms: 3 } }), home.id);
      const own = (await call('GET', '/citizen/household/vulnerability', h)).res.json() as { state: { version: number } };
      const needs = await filed('PATCH', '/citizen/household/vulnerability', 'family_vulnerability.update', {
        expected_version: own.state.version,
        preferences: { pickup: 'Sample pickup point' },
      });
      assert.equal(needs, (await app.deps.store.repo(C.vulnerability).findOne({ owner_account_id: account.id }))!.id);
      const sent = await app.deps.store.repo(C.auditLog).all({ actor_user_id: ana.userId, action: 'verification_submission.submit' });
      const submission = (await app.deps.store.repo(C.verificationSubmissions).findOne({ account_id: ana.accountId }))!;
      assert.deepEqual(
        sent.map((r) => r.entity_id),
        [submission.id],
      );
    });

    it('when the app sends the whole form, the row names what was different: the household and a member', async () => {
      const { h } = await verifiedCitizen(app, { first: 'Formina', last: 'Buo', mobile: '09175550188', barangay: 'Matanglad' });
      const save = async (rooms: number) => {
        const { res, rows } = await call('PUT', '/citizen/household', h, {
          family_name: 'Buo',
          household: {
            sitio_purok: 'Purok 2',
            complete_address: 'Beside the old well',
            number_of_rooms: rooms,
            has_internet_access: false,
          },
        });
        assert.equal(res.statusCode, 200, res.body);
        return rows;
      };
      const saved = async (rooms: number) => one(await save(rooms), 'household.update', ['Purok 2', 'old well']);
      await saved(2);
      const corrected = await saved(4);
      assert.deepEqual(corrected.changed, ['household.number_of_rooms']);
      assert.equal((corrected.after as { fields: string[] }).fields.length, 5);
      // The same again, as after a lost answer: nothing was different, so there is no line, as for staff.
      assert.deepEqual(await save(4), []);
      const member = { full_name: 'Totoy Buo', relationship_to_head: 'Son', birthdate: '2014-03-02' };
      const added = await call('POST', '/citizen/family-members', h, member);
      assert.equal(added.res.statusCode, 201, added.res.body);
      const url = `/citizen/family-members/${added.res.json().individualId as string}`;
      const updated = await call('PATCH', url, h, { ...member, occupation: 'Student' });
      assert.equal(updated.res.statusCode, 200, updated.res.body);
      assert.deepEqual(one(updated.rows, 'household.member_update', ['Totoy', 'Student']).changed, ['occupation']);
      const same = await call('PATCH', url, h, { ...member, occupation: 'Student' });
      assert.deepEqual([same.res.statusCode, same.rows], [200, []], same.res.body);
    });

    it('a look at a record by its number is filed under its id', async () => {
      const byNumber = await call('GET', `/staff/residents/${ana.residentNo}`, sa);
      assert.equal(byNumber.res.statusCode, 200, byNumber.res.body);
      assert.equal(one(byNumber.rows, 'resident.read').entity_id, ana.accountId);
    });

    it('uploads with a personal purpose, verification, requests and privacy requests are audited; settings are not', async () => {
      const h = bearer(await signIn(app, NICANOR));
      const id = await call('POST', '/files', h);
      assert.equal(id.res.statusCode, 400, 'not multipart');
      assert.equal(id.rows.length, 0);
      const before = await app.deps.store.repo(C.auditLog).count({ actor_user_id: ana.userId });
      const fileId = await uploadAs(app, ana.h, 'id_scan');
      const up = (await app.deps.store.repo(C.auditLog).find({ where: { actor_user_id: ana.userId }, limit: 500 })).filter(
        (a) => a.entity_id === fileId,
      );
      assert.equal(up.length, 1);
      assert.equal(up[0]!.action, 'file.upload');
      assert.deepEqual(up[0]!.after, { route: 'POST /files', fields: [], purpose: 'id_scan' });
      assert.equal(await app.deps.store.repo(C.auditLog).count({ actor_user_id: ana.userId }), before + 1);
      const r = await call(
        'POST',
        '/citizen/requests',
        ana.h,
        await withRequiredFiles(app, ana.h, {
          client_uuid: randomUUID(),
          service_key: 'dokyu_indigency',
          form_fields: { purpose: 'Medical Assistance' },
          citizen_remarks: 'For my mother in Masbate',
        }),
      );
      assert.ok(r.res.statusCode < 300, r.res.body);
      const created = one(r.rows, 'request.create', ['my mother']);
      assert.equal((created.after as { service_key: string }).service_key, 'dokyu_indigency');
      const c = await call('POST', `/citizen/requests/${r.res.json().id}/cancel`, ana.h, { reason: 'No longer needed by my family' });
      assert.equal(c.res.statusCode, 200, c.res.body);
      assert.equal(one(c.rows, 'request.withdraw', ['my family']).entity_id, r.res.json().id);
      const pv = await call('POST', '/citizen/privacy-requests', ana.h, { type: 'access', details: 'Send me everything you hold' });
      assert.equal(pv.res.statusCode, 201, pv.res.body);
      assert.equal((one(pv.rows, 'privacy_request.create', ['everything']).after as { type: string }).type, 'access');
      const pref = await call('PUT', '/citizen/notification-preferences', ana.h, { channels: { advisories: true } });
      assert.ok(pref.res.statusCode < 500, pref.res.body);
      assert.equal(pref.rows.length, 0);
      const staffUpload = await uploadAs(app, sa, 'banner');
      assert.equal(await app.deps.store.repo(C.auditLog).count({ entity_id: staffUpload }), 0, 'public content uploads are not personal');
    });

    it('incident reports and account deletion requests are audited', async () => {
      const nh = bearer(await signIn(app, NICANOR));
      const inc = await call('POST', '/citizen/incidents', nh, {
        client_uuid: randomUUID(),
        type: 'flood',
        description: 'Flood beside the Sarmiento house',
      });
      assert.ok(inc.res.statusCode < 300, inc.res.body);
      assert.equal(one(inc.rows, 'incident.report', ['Sarmiento']).entity_id, inc.res.json().id);
      const who = await verifiedCitizen(app, { first: 'Leaving', last: 'Resident', mobile: '09175550789', barangay: 'Matanglad' });
      const del = await call('DELETE', '/citizen/account', who.h);
      assert.equal(del.res.statusCode, 202, del.res.body);
      const row = one(del.rows, 'privacy_request.account_deletion');
      assert.equal(row.actor_user_id, who.userId);
      assert.equal(row.entity_id, del.res.json().id);
    });
  });

  describe('minimised before/after (new rows)', () => {
    it('a staff edit of a resident keeps the changed field names and the version, not the values', async () => {
      const cur = (await app.inject({ method: 'GET', url: `/api/v1/staff/residents/${ana.accountId}`, headers: sa })).json();
      const { res, rows } = await call('PATCH', `/staff/residents/${ana.accountId}`, sa, {
        occupation: 'Fish vendor',
        address: 'Sitio Lagundi, near the pier',
        expected_version: cur.version,
      });
      assert.equal(res.statusCode, 200, res.body);
      const row = one(rows, 'resident.update', ['Fish vendor', 'Lagundi', 'Anatalia', '09175550123']);
      const a = row.after as Record<string, unknown>,
        b = row.before as Record<string, unknown>;
      assert.equal(a['occupation'], WITHHELD);
      assert.equal(a['name'], WITHHELD);
      assert.equal(a['id'], ana.accountId);
      assert.equal(a['residentNo'], ana.residentNo);
      assert.deepEqual([...(a['changed'] as string[])].sort(), ['complete_address', 'occupation']);
      assert.equal(typeof a['version'], 'number');
      assert.equal(b['occupation'], '', 'an empty value is kept: it reveals nothing');
    });

    it('a staff household member edit keeps the member id and field names only', async () => {
      const a = (await app.deps.store.repo(C.residentAccounts).findOne({ resident_no: 'MM-RES-2024-9101' }))!;
      const h = (await app.deps.store.repo(C.households).findOne({ owner_account_id: a.id }))!;
      const m = (await app.deps.store.repo(C.familyMembers).find({ where: { household_id: h.id }, limit: 50 }))[0]!;
      const { res, rows } = await call('PATCH', `/staff/households/${h.id}/members/${m.id}`, sa, {
        occupation: 'Boat builder',
        expected_version: m.version,
      });
      assert.equal(res.statusCode, 200, res.body);
      const row = one(rows, 'household.member_update', ['Boat builder']);
      assert.deepEqual(row.after, { id: m.id, occupation: WITHHELD });
    });

    it('only personal fields are withheld, and LGU contact data on non-resident records is kept', () => {
      assert.deepEqual(minimise('directory_office', { name: 'MDRRMO', phone: '0917 000 0000', head_name: 'Sample Head', status: 'Live' }), {
        name: 'MDRRMO',
        phone: '0917 000 0000',
        head_name: 'Sample Head',
        status: 'Live',
      });
      assert.deepEqual(minimise('staff_user', { first_name: 'X', birthdate: '2000-01-01', email: 'sa@milagros-admin.test' }), {
        first_name: WITHHELD,
        birthdate: WITHHELD,
        email: 'sa@milagros-admin.test',
      });
      assert.deepEqual(
        minimise('resident', { name: 'X', mobile: null, members: [{ id: 'm1', full_name: 'Y', sex: 'Male' }], changed: ['sex'] }),
        { name: WITHHELD, mobile: null, members: [{ id: 'm1', full_name: WITHHELD, sex: WITHHELD }], changed: ['sex'] },
      );
    });

    it('on a record about a resident a field nobody has named yet is withheld; on LGU records it is kept', () => {
      const saved = { id: 'h1', status: 'Active', favourite_colour: 'Blue', members: [{ id: 'm1', nickname: 'Totoy' }], version: 2 };
      assert.deepEqual(minimise('household', saved), {
        id: 'h1',
        status: 'Active',
        favourite_colour: WITHHELD,
        members: [{ id: 'm1', nickname: WITHHELD }],
        version: 2,
      });
      assert.deepEqual(minimise('relief_lot', saved), saved);
    });

    it('why a request went back to the list by itself is kept: a code, nobody’s words', () => {
      const given_back = { claimed_by: null, because: 'account_off' };
      assert.deepEqual(minimise('request', given_back), given_back);
    });

    it('how many records went with an erased account is kept: the counts name nobody', () => {
      const erased = { emergency_contacts: 1, household_members: 2, profile: 1 };
      assert.deepEqual(minimise('privacy_request', { status: 'Completed', erased }), { status: 'Completed', erased });
      assert.deepEqual(minimise('privacy_request', { erased: { mobile: '09175550123' } }), { erased: { mobile: WITHHELD } });
    });
  });

  describe('rows sent to staff who only have the Audit log (26 Dec 2026)', () => {
    let auditor: H;
    /** Everything the audit log sends this person about one record. */
    const sent = async (h: H, entity_id: string) => {
      const res = await app.inject({ method: 'GET', url: `/api/v1/staff/audit-log?limit=500&entity_id=${entity_id}`, headers: h });
      assert.equal(res.statusCode, 200, res.body);
      return res.json().items as { action: string; after: unknown }[];
    };
    const editorMay = async (tabs: Record<string, unknown>) => {
      const res = await app.inject({ method: 'PUT', url: '/api/v1/staff/users/editor1/grants', headers: sa, payload: { tabs } });
      assert.equal(res.statusCode, 200, res.body);
      return bearer(await signIn(app, 'editor1@milagros-admin.test'));
    };
    const LOG = { access: { subs: ['audit-log'], items: { 'Audit log': ['View'] } } };

    before(async () => {
      auditor = await editorMay(LOG);
    });

    it('a row saved before a private field was named comes without its value; ids, statuses, amounts and versions stay', async () => {
      const id = randomUUID();
      const old = (action: string, entity: string, before: unknown, after: unknown) =>
        app.deps.store.repo(C.auditLog).insert({
          actor_user_id: null,
          actor_person_id: 'sa',
          actor_name: 'Super Admin',
          viewing_as_person_id: null,
          viewing_as_name: null,
          action,
          entity,
          entity_id: id,
          before,
          after,
          request_id: null,
          ip: null,
        });
      await old('household.create', 'household', null, {
        head: ana.accountId,
        family_name: 'Halimbawang',
        household: { housing_type: 'Kubo' },
      });
      await old(
        'household.update',
        'household',
        { info: { monthly_income: 'Below 5,000' } },
        {
          info: { monthly_income: '5,000 to 9,999' },
          other_families: [{ family_id: id, family_name: 'Kathang', members: [{ name: 'Luzviminda Kathang', relationship: 'Asawa' }] }],
        },
      );
      await old('vulnerability.update', 'family_vulnerability', null, {
        family_id: id,
        members: [{ individual_id: ana.accountId, medical: { status: 'required', help: 'Insulin twice a day' }, senior: 'yes' }],
        preferences: { pickup: 'Behind the chapel' },
        validation: { state: 'confirmed', source: 'House visit' },
        version: 4,
      });
      await old('relief_physical.receive', 'relief_operation', null, {
        receipt: { recipient: { kind: 'member', label: 'Zosimo Kathang' }, quantity: '2' },
        state: 'received',
      });
      await old(
        'request.transition',
        'request',
        { status: 'Mark to Release' },
        { status: 'Released', release: { released_to: 'Zosimo Kathang' } },
      );
      await old('command.assess', 'command_incident', null, { phase: 'triage', assessment: { landmark: 'Beside the mill' } });
      await old('barangay_update.submit', 'barangay_update', null, {
        kind: 'death',
        person: { label: 'Zosimo Kathang' },
        status: 'Submitted',
      });
      await old('duplicate.settle', 'duplicate_candidate', null, {
        resolution: 'same',
        sides: [{ account_id: id, fields: [['Date of birth', '1961-07-04']] }],
      });
      await old('import.start', 'import', null, { ref: 'IMP-2026-0001', filename: 'Kathang family.xlsx', rows: 3 });
      await old('registry.export', 'registry_export', null, { filters: ['Brgy. Tawad', 'Search "Zosimo Kathang"'], rows: 1 });

      const rows = await sent(auditor, id);
      assert.equal(rows.length, 10);
      const text = JSON.stringify(rows);
      for (const s of [
        'Halimbawang',
        'Kathang',
        'Luzviminda',
        'Zosimo',
        'Asawa',
        'Kubo',
        '5,000',
        'required',
        'Insulin',
        'chapel',
        'House visit',
        'the mill',
        'death',
        '1961-07-04',
      ])
        assert.ok(!text.includes(s), `the audit log sends "${s}": ${text}`);
      const after = (action: string) => rows.find((r) => r.action === action)!.after;
      assert.deepEqual(after('household.create'), { head: ana.accountId, family_name: WITHHELD, household: { housing_type: WITHHELD } });
      assert.deepEqual(after('relief_physical.receive'), {
        receipt: { recipient: { kind: 'member', label: WITHHELD }, quantity: '2' },
        state: 'received',
      });
      assert.deepEqual(after('request.transition'), { status: 'Released', release: { released_to: WITHHELD } });
      assert.deepEqual(after('import.start'), { ref: 'IMP-2026-0001', filename: WITHHELD, rows: 3 });
      assert.deepEqual(after('registry.export'), { filters: ['Brgy. Tawad', 'Search used'], rows: 1 });
      // What is stored stays as it was: an audit row is never changed.
      assert.ok(JSON.stringify(await app.deps.store.repo(C.auditLog).all({ entity_id: id })).includes('Zosimo'));
    });

    it('a registry download with a search is saved as "Search used", without the words', async () => {
      const { res, rows } = await call('GET', '/staff/registry/exports/people?format=csv&q=Privado', sa);
      assert.equal(res.statusCode, 200, res.body);
      const row = one(rows, 'registry.export', ['Privado']);
      assert.deepEqual((row.after as { filters: string[] }).filters, ['All barangays', 'Search used']);
    });

    it("why staff did something to a resident's record is sent only to people who may read every resident's record", async () => {
      const reason = 'Her sister Corazon has this SIM now';
      const done = await call('POST', `/staff/residents/${ana.accountId}/mobile/remove`, sa, { reason });
      assert.equal(done.res.statusCode, 200, done.res.body);
      one(done.rows, 'resident.mobile_remove');
      const seen = async (h: H) =>
        (await sent(h, ana.accountId)).find((r) => r.action === 'resident.mobile_remove')!.after as { reason: string };
      assert.equal((await seen(sa)).reason, reason);
      assert.equal((await seen(auditor)).reason, WITHHELD);
      const registry = await editorMay({ ...LOG, residents: { subs: ['resident-registry'], items: { 'Resident registry': ['View'] } } });
      assert.equal((await seen(registry)).reason, reason);
    });
  });
});
