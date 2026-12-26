import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { unzip } from '../../src/lib/zip.ts';
import { collectResidentData } from '../../src/modules/support/service.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { commandData } from '../command-fixtures.ts';
import { NICANOR, PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, verifiedCitizen, withRequiredFiles, type H } from '../request-helpers.ts';
import { incidentRow, put, setRules, shift } from '../retention-fixtures.ts';

describe('support and privacy (Sprint 26)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let perlita: H;
  let nicanor: H;
  let sa: H;
  let viewer: H;
  let tawad1: H;
  const drain = () => app.deps.background.drain();

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    perlita = bearer(await signIn(app, PERLITA));
    nicanor = bearer(await signIn(app, NICANOR));
    sa = bearer(await signIn(app, staff('sa')));
    viewer = bearer(await signIn(app, staff('viewer')));
    const cur = (await call('GET', '/staff/users/tawad1', sa)).json().person;
    const g = await call('PUT', '/staff/users/tawad1/grants', sa, {
      tabs: {
        ...cur.tabs,
        support: {
          subs: ['problem-reports', 'privacy-requests'],
          items: { 'Problem reports': ['View', 'Reply'], 'Privacy requests': ['View', 'Reply'] },
        },
      },
    });
    assert.equal(g.statusCode, 200, g.body);
    tawad1 = bearer(await signIn(app, staff('tawad1')));
  });
  after(async () => app.close());

  it('takes problem reports from any resident, replies into the inbox, then closes', async () => {
    const body = {
      client_uuid: randomUUID(),
      category: 'App issue',
      screen: 'Digital ID',
      text: 'Hindi bumubukas ang Digital ID pagkatapos kong palitan ang profile photo.',
    };
    const r = await call('POST', '/citizen/problem-reports', nicanor, body);
    assert.equal(r.statusCode, 201, r.body);
    assert.match(r.json().ref, /^PR-\d{4}-\d{4}$/);
    assert.equal(r.json().status_label, 'Sent');
    assert.equal((await call('POST', '/citizen/problem-reports', nicanor, body)).statusCode, 200);
    assert.equal(
      (await call('POST', '/citizen/problem-reports', nicanor, { ...body, client_uuid: randomUUID(), category: 'Bugs' })).statusCode,
      400,
    );
    const id = r.json().id;
    // Nicanor lives in Jamorawon: Tawad staff cannot see it.
    assert.equal((await call('GET', `/staff/problem-reports/${id}`, tawad1)).statusCode, 403);
    assert.ok(!(await call('GET', '/staff/problem-reports', tawad1)).json().items.some((x: { id: string }) => x.id === id));
    const list = (await call('GET', '/staff/problem-reports?status=New', viewer)).json();
    const row = list.items.find((x: { id: string }) => x.id === id);
    assert.equal(row.about, 'App issue · Digital ID');
    assert.equal(row.barangay, 'Jamorawon');
    assert.equal((await call('POST', `/staff/problem-reports/${id}/reply`, viewer, { text: 'We are checking it now.' })).statusCode, 403);
    // BE-22: a report nobody replied to closes only with a note (it is the resident's answer).
    const bare = (await call('POST', `/staff/problem-reports/${id}/close`, sa)).json().error;
    assert.deepEqual([bare.code, bare.details[0].path], ['VALIDATION_FAILED', '/note']);
    const rep = await call('POST', `/staff/problem-reports/${id}/reply`, sa, { text: 'Salamat! Please update the app and sign in again.' });
    assert.equal(rep.statusCode, 200, rep.body);
    assert.equal(rep.json().status, 'Replied');
    await drain();
    const inbox = (await call('GET', '/citizen/notifications?channel=account', nicanor)).json().items;
    assert.ok(inbox.some((n: { kind: string }) => n.kind === 'support.replied'));
    const mine = (await call('GET', '/citizen/problem-reports', nicanor)).json().items[0];
    assert.equal(mine.replies.length, 1);
    assert.equal(mine.replies[0].by, 'Super Admin');
    // v1 keeps the note optional (the portal always sends one): a bare close still works.
    const closed = (await call('POST', `/staff/problem-reports/${id}/close`, sa)).json();
    assert.deepEqual([closed.status, closed.closing_note, closed.closed_by], ['Closed', null, 'Super Admin']);
    assert.equal(
      (await call('POST', `/staff/problem-reports/${id}/reply`, sa, { text: 'One more thing to add here.' })).json().error.code,
      'REPORT_CLOSED',
    );
  });

  it('BE-18 (owner, 18 Nov 2026): the MIO, head and staff, closes a report it replied to, with a note the resident sees', async () => {
    const mio = bearer(await signIn(app, staff('mio1')));
    const mioStaff = bearer(await signIn(app, staff('miostaff1')));
    for (const [who, h] of [
      ['mio1', mio],
      ['miostaff1', mioStaff],
    ] as const) {
      const r = await call('POST', '/citizen/problem-reports', nicanor, {
        client_uuid: randomUUID(),
        category: 'Dokyu',
        screen: null,
        text: `The request form will not send from ${who}'s sample report.`,
      });
      assert.equal(r.statusCode, 201, r.body);
      const id = r.json().id;
      assert.equal(
        (await call('POST', `/staff/problem-reports/${id}/close`, h, {})).json().error.code,
        'VALIDATION_FAILED',
        'no reply yet: a note is required (BE-22)',
      );
      assert.equal(
        (await call('POST', `/staff/problem-reports/${id}/reply`, h, { text: 'Please try again after updating the app.' })).statusCode,
        200,
      );
      // Without Close (the view-only auditor, who sees every report): refused.
      assert.equal((await call('POST', `/staff/problem-reports/${id}/close`, viewer, { note: 'Not mine to close.' })).statusCode, 403);
      assert.equal((await call('POST', `/staff/problem-reports/${id}/close`, h, { note: 'x' })).json().error.code, 'VALIDATION_FAILED');
      const c = await call('POST', `/staff/problem-reports/${id}/close`, h, { note: 'Fixed in the latest app update. Thank you!' });
      assert.equal(c.statusCode, 200, c.body);
      assert.equal(c.json().status, 'Closed');
      assert.equal(c.json().closing_note, 'Fixed in the latest app update. Thank you!');
      assert.equal(c.json().closed_by, who === 'mio1' ? 'Municipal Information Officer 1' : 'Content Editor 2');
      assert.equal(
        (await call('POST', `/staff/problem-reports/${id}/close`, h, { note: 'Closing it again.' })).json().error.code,
        'INVALID_TRANSITION',
      );
      await drain();
      const mine = (await call('GET', '/citizen/problem-reports', nicanor)).json().items.find((x: { id: string }) => x.id === id);
      assert.deepEqual(
        [mine.status, mine.status_label, mine.closing_note],
        ['Closed', 'Completed', 'Fixed in the latest app update. Thank you!'],
      );
      assert.equal(mine.closed_by, undefined, 'the resident sees the note, not who wrote it');
      const notice = (await call('GET', '/citizen/notifications?channel=account', nicanor))
        .json()
        .items.find((n: { kind: string; data: { report_id?: string } }) => n.kind === 'support.closed' && n.data.report_id === id);
      assert.ok(notice, 'the resident is told, as for a reply');
      assert.equal(notice.deep_link, `milagros://support/reports/${id}`);
      assert.match(notice.body, /Fixed in the latest app update/);
    }
  });

  it('serves the FAQ seeded from the app and lets support staff edit it', async () => {
    const f = (await call('GET', '/faq')).json();
    assert.ok(f.sections.length >= 5);
    assert.equal(f.sections[0].section, 'Account & Profile');
    assert.equal(f.sections[0].items[0].question, 'How do I create an account?');
    assert.ok((await call('GET', '/faq?q=red%20dot')).json().sections[0].items[0].question.includes('red dot'));
    assert.equal(
      (
        await call('POST', '/staff/faq', viewer, {
          section: 'Digital ID',
          question: 'How do I add a government ID?',
          answer: 'Open Profile, then IDs.',
        })
      ).statusCode,
      403,
    );
    const c = await call('POST', '/staff/faq', sa, {
      section: 'Digital ID',
      question: 'How do I add a government ID?',
      answer: 'Open Profile > IDs and tap Add.',
    });
    assert.equal(c.statusCode, 201, c.body);
    assert.equal(c.json().status, 'Draft');
    assert.ok(!(await call('GET', '/faq')).json().sections.some((s: { section: string }) => s.section === 'Digital ID'));
    assert.equal((await call('PATCH', `/staff/faq/${c.json().id}`, sa, { status: 'Published' })).json().status, 'Published');
    assert.ok((await call('GET', '/faq')).json().sections.some((s: { section: string }) => s.section === 'Digital ID'));
    assert.equal((await call('GET', '/staff/faq', viewer)).json().counts.drafts, 0);
    assert.equal((await call('DELETE', `/staff/faq/${c.json().id}`, sa)).statusCode, 200);
  });

  it('handles a copy-of-my-data request end to end with a zip only the resident can open', async () => {
    const p = await call('POST', '/citizen/privacy-requests', perlita, { type: 'access' });
    assert.equal(p.statusCode, 201, p.body);
    assert.match(p.json().ref, /^DP-\d{4}-\d{4}$/);
    assert.equal(p.json().status, 'Pending Review');
    assert.equal((await call('POST', '/citizen/privacy-requests', perlita, { type: 'access' })).json().error.code, 'PRIVACY_REQUEST_OPEN');
    assert.equal((await call('POST', '/citizen/privacy-requests', perlita, { type: 'correct', details: 'short' })).statusCode, 400);
    const id = p.json().id;
    // Perlita lives in Matanglad.
    assert.equal((await call('POST', `/staff/privacy-requests/${id}/verify`, tawad1, { note: 'Resident ID checked' })).statusCode, 403);
    assert.equal(
      (await call('POST', `/staff/privacy-requests/${id}/complete`, sa, { note: 'Too early to complete' })).json().error.code,
      'INVALID_TRANSITION',
    );
    // QA1-16: the record of first opening the Digital ID is part of the copy.
    assert.equal((await call('GET', '/citizen/resident-id', perlita)).statusCode, 200);
    const v = await call('POST', `/staff/privacy-requests/${id}/verify`, sa, { note: 'Resident ID checked at the municipal hall' });
    assert.equal(v.statusCode, 200, v.body);
    assert.equal(v.json().handled_by, 'Super Admin');
    assert.equal(v.json().overdue, false);
    const done = await call('POST', `/staff/privacy-requests/${id}/complete`, sa, {
      note: 'Data copy prepared and the resident was told in the app.',
    });
    assert.equal(done.json().status, 'Released');
    await drain();
    const mine = (await call('GET', '/citizen/privacy-requests', perlita)).json().items.find((x: { id: string }) => x.id === id);
    assert.ok(mine.export_file_id, 'export built by the job');
    assert.equal(mine.status_label, 'Completed');
    assert.equal((await call('GET', `/files/${mine.export_file_id}`, sa)).statusCode, 403, "staff cannot open the resident's copy");
    const url = await call('GET', `/files/${mine.export_file_id}/url`, perlita);
    assert.equal(url.statusCode, 200, url.body);
    const raw = await app.inject({ method: 'GET', url: url.json().path });
    assert.equal(raw.statusCode, 200);
    const files = unzip(raw.rawPayload);
    const parts = ['account', 'profile', 'requests', 'chats', 'payouts', 'notifications', 'support'].map((n) => `${n}.json`);
    for (const n of ['README.txt', ...parts]) assert.ok(files.has(n), n);
    const account = JSON.parse(files.get('account.json')!.toString('utf8'));
    assert.equal(account.resident_account.first_name, 'Perlita');
    assert.equal('auth_uid' in account.user, false);
    assert.ok(!files.get('ids.json')!.toString('utf8').includes('id_number_enc'));
    assert.equal(JSON.parse(files.get('ids.json')!.toString('utf8')).resident_id_opened.length, 1);
    const inbox = (await call('GET', '/citizen/notifications?channel=account', perlita)).json().items.map((n: { kind: string }) => n.kind);
    assert.ok(inbox.includes('privacy.export_ready'));
  });

  it('the copy has the family, the help it needs, the chats and the payouts, but no other account and no name of the staff', async () => {
    const { store } = app.deps;
    const ok = async (method: 'GET' | 'POST' | 'PATCH', path: string, h: H, body?: object) => {
      const r = await call(method, path, h, body);
      assert.ok(r.statusCode < 300, `${path}: ${r.body}`);
      return r.json();
    };
    const say = (path: string, h: H, body: string) => ok('POST', `${path}/chat/messages`, h, { client_uuid: randomUUID(), body });
    const staffId = (await ok('GET', '/auth/me', sa)).user.id as string;
    /** A resident with a daughter who needs help, a chat about an application and one about an incident report. */
    const resident = async (name: string, mobile: string, daughterAccount: string | null) => {
      const who = await verifiedCitizen(app, { first: name, last: 'Halimbawa', mobile, barangay: 'Tawad' });
      const daughter = await ok('POST', '/citizen/family-members', who.h, { full_name: `${name} Anak`, relationship_to_head: 'Daughter' });
      await store.repo(C.familyMembers).update(daughter.individualId, { linked_account_id: daughterAccount });
      const { state } = await ok('GET', '/citizen/household/vulnerability', who.h);
      const none = { status: 'none', help: '' };
      const needs = { mobility: none, assisted: none, senior: 'no', pwd: 'no', infant: 'no' };
      const told = await ok('PATCH', '/citizen/household/vulnerability', who.h, {
        expected_version: state.version,
        members: [{ individual_id: daughter.individualId, medical: { status: 'required', help: `${name} insulin` }, ...needs }],
        preferences: { pickup: `${name} chapel` },
      });
      await ok('PATCH', `/staff/families/${state.family_id}/vulnerability`, sa, {
        expected_version: told.state.version,
        plan: { transport: `${name} truck`, team: 'TEST rescuer' },
        validation: { state: 'needs_correction', source: 'TEST midwife' },
      });
      const application = { client_uuid: randomUUID(), service_key: 'tulong_medical' };
      const { id } = await ok('POST', '/citizen/requests', who.h, await withRequiredFiles(app, who.h, application));
      await say(`/citizen/requests/${id}`, who.h, `${name} asks`);
      await say(`/staff/requests/${id}`, sa, `${name} gets an answer`);
      const report = await ok('POST', '/citizen/command-reports', who.h, {
        client_uuid: randomUUID(),
        event_id: null,
        data: commandData(),
      });
      await say(`/citizen/command-reports/${report.id}`, who.h, `${name} sees the water rise`);
      await say(`/staff/command-incidents/${report.id}`, sa, `${name} gets help`);
      const { reference_no } = await store.repo(C.requests).require(id);
      return { ...who, request: { id: id as string, reference_no }, report: report.ref as string };
    };
    const other = await resident('Iba', '09175552607', null);
    const me = await resident('Ako', '09175552606', other.accountId);
    const record = (await store.repo(C.vulnerability).findOne({ owner_account_id: me.accountId }))!;
    assert.deepEqual(
      [record.plan.team, record.validation.source, record.validation.actor_user_id],
      ['TEST rescuer', 'TEST midwife', staffId],
      'who of the staff it was is on record',
    );
    const given = (request_id: string, account_id: string, description: string, day: number) =>
      store.repo(C.tulongPayouts).insert({
        request_id,
        request_ref: `TEST-${description}`,
        service_key: 'tulong_medical',
        item: 'Medical assistance',
        barangay: 'Tawad',
        barangay_id: 'synthetic',
        account_id,
        user_id: null,
        form: 'Goods',
        amount_centavos: null,
        description,
        released_to: 'Synthetic claimant',
        method: 'id_checked',
        by: 'TEST releasing officer',
        by_user_id: staffId,
        paid_at: shift(clock.now().toISOString(), day),
      });
    await given(randomUUID(), me.accountId, 'Ako medicine', -1);
    await given(me.request.id, randomUUID(), 'Ako rice', -2); // the request was moved here from a second sign-up
    await given(other.request.id, other.accountId, 'Iba rice', -3);

    const copy = await store.run((tx) => collectResidentData(tx, me.userId, me.accountId, clock.now()));
    const { family_members, care_needs } = copy['profile.json'];
    assert.deepEqual(
      family_members.map((m) => [m['full_name'], m['relationship_to_head']]),
      [['Ako Anak', 'Daughter']],
    );
    assert.deepEqual(
      care_needs!.members.map((m) => [m.name, m.medical.help]),
      [
        ['Ako Halimbawa', ''],
        ['Ako Anak', 'Ako insulin'],
      ],
    );
    assert.deepEqual(
      [care_needs!.preferences.pickup, care_needs!.plan.transport, care_needs!.checked.state],
      ['Ako chapel', 'Ako truck', 'needs_correction'],
    );
    const chats = copy['chats.json'];
    const words = (messages: { from: string; body: string | null }[]) => messages.map((m) => `${m.from}: ${m.body}`);
    assert.deepEqual(
      chats.requests.map((c) => [c.reference_no, words(c.messages)]),
      [[me.request.reference_no, ['resident: Ako asks', 'staff: Ako gets an answer']]],
    );
    assert.deepEqual(
      chats.incident_reports.map((c) => [c.ref, words(c.messages)]),
      [[me.report, ['resident: Ako sees the water rise', 'staff: Ako gets help']]],
    );
    assert.ok(
      [...chats.requests, ...chats.incident_reports].every((c) => c.office),
      'and which office it was with',
    );
    const payouts = copy['payouts.json'];
    assert.deepEqual(
      payouts.map((p) => [p.description, p.released_to]),
      [
        ['Ako rice', 'Synthetic claimant'],
        ['Ako medicine', 'Synthetic claimant'],
      ],
    );
    const added = JSON.stringify([family_members, care_needs, chats, payouts]);
    const label = (await store.repo(C.requestChatMessages).findOne({ author_user_id: staffId }))!.author_label;
    for (const never of ['Iba', other.accountId, other.userId, staffId, label, 'TEST rescuer', 'TEST midwife', 'TEST releasing officer'])
      assert.ok(!added.includes(never), never);
  });

  it('declines with a reason the resident reads', async () => {
    const p = await call('POST', '/citizen/privacy-requests', perlita, {
      type: 'correct',
      details: 'My birthday should be 1990-02-14, not 1990-02-15.',
    });
    assert.equal(p.statusCode, 201);
    await call('POST', `/staff/privacy-requests/${p.json().id}/verify`, sa, { note: 'Called the resident' });
    const d = await call('POST', `/staff/privacy-requests/${p.json().id}/decline`, sa, {
      note: 'Please bring your birth certificate to the MCR.',
    });
    assert.equal(d.json().status, 'Rejected');
    assert.equal(
      (await call('GET', '/citizen/privacy-requests', perlita)).json().items.find((x: { id: string }) => x.id === p.json().id).status_label,
      'Cancelled',
    );
    const list = (await call('GET', '/staff/privacy-requests', viewer)).json();
    assert.match(list.note, /RA 10173/);
    assert.ok(list.counts.completed >= 1);
  });

  // What goes with the account and what stays is decided in src/modules/retention/rules.ts (test/unit/retention-rules.test.ts).
  it('closes the account on deletion, erasing consent data and keeping what retention rules hold', async () => {
    const x = await verifiedCitizen(app, { first: 'Erlinda', last: 'Borrador', mobile: '09175552601', barangay: 'Tawad' });
    await call('POST', '/devices', x.h, { push_token: 'tok-erlinda-0001', platform: 'android' });
    const inc = await call('POST', '/citizen/incidents', x.h, {
      client_uuid: randomUUID(),
      type: 'Flooding',
      description: 'Water rising near the creek bank',
    });
    assert.equal(inc.statusCode, 201, inc.body);
    const del = await call('DELETE', '/citizen/account', x.h, { reason: 'I moved away' });
    assert.equal(del.statusCode, 202, del.body);
    assert.equal(del.json().type, 'delete');
    clock.advance(2 * 86_400_000);
    await drain(); // the clean-up of this day is done: what goes from here on goes with the request
    // Incident reports: deleted a year after they were closed, as this old one was. Verification documents: not set (kept).
    await setRules(app, { incident_reports: 365 });
    const now = clock.now().toISOString();
    const mine = { user_id: x.userId, account_id: x.accountId };
    const old = await put(app, C.incidents, incidentRow('Closed', shift(now, -500), shift(now, -400), mine));
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    assert.equal(
      (await call('POST', `/staff/privacy-requests/${del.json().id}/verify`, tawad1, { note: 'Resident ID checked at the hall' }))
        .statusCode,
      200,
      'in scope',
    );
    assert.equal(
      (await call('POST', `/staff/privacy-requests/${del.json().id}/complete`, tawad1, { note: 'Account closed as requested.' }))
        .statusCode,
      403,
      'Close action needed',
    );
    assert.equal(
      (await call('POST', `/staff/privacy-requests/${del.json().id}/complete`, sa, { note: 'Account closed; resident told in person.' }))
        .statusCode,
      200,
    );
    await drain();
    const r = (await app.deps.store.repo(C.privacyRequests).get(del.json().id))!;
    assert.ok(r.erasure, 'erasure ran');
    assert.equal(r.erasure!.erased['devices'], 1);
    assert.equal(r.erasure!.erased['incident_reports'], 1);
    assert.ok(r.erasure!.kept.some((k) => k.record === 'verification_documents' && /not set/.test(k.reason)));
    assert.ok(r.erasure!.kept.some((k) => k.record === 'incident_reports' && k.count === 1 && /^Still open/.test(k.reason)));
    assert.ok(r.erasure!.kept.some((k) => k.record === 'resident_profiles'));
    assert.ok(r.erasure!.kept.some((k) => k.record === 'audit_log'));
    assert.equal(r.erasure!.profile_anonymised, false);
    // The audit log keeps what went as counts, without a name.
    const lines = await app.deps.store.repo(C.auditLog).all({ entity_id: r.id, action: 'privacy_request.erase' });
    assert.deepEqual(
      lines.map((l) => [l.actor_name, (l.after as { erased: unknown }).erased]),
      [['system', r.erasure!.erased]],
    );
    const reports = (await app.deps.store.repo(C.incidents).all({ user_id: x.userId })).map((i) => i.id);
    assert.ok(!reports.includes(old.id));
    assert.deepEqual(reports, [inc.json().id], 'the open report stays');
    assert.equal((await app.deps.store.repo(C.residentAccounts).get(x.accountId))!.blocked, true);
    const signin = await app.inject({
      method: 'POST',
      url: '/api/v1/dev/auth/sign-in',
      payload: { identifier: x.email, password: 'Sample-Pass1' },
    });
    assert.notEqual(signin.statusCode, 200, 'sign-in is closed');
    assert.equal((await call('GET', '/auth/me', x.h)).statusCode, 401, 'old tokens are revoked');
  });

  it('anonymises the profile when every rule allows it', async () => {
    const y = await verifiedCitizen(app, { first: 'Fely', last: 'Limpyo', mobile: '09175552602', barangay: 'Bacolod' });
    await setRules(app, { verification_documents: 30, resident_profiles: 1 });
    const del = await call('DELETE', '/citizen/account', y.h);
    assert.equal(del.statusCode, 202, del.body);
    clock.advance(31 * 86_400_000);
    sa = bearer(await signIn(app, staff('sa')));
    await call('POST', `/staff/privacy-requests/${del.json().id}/verify`, sa, { note: 'Resident ID checked' });
    await call('POST', `/staff/privacy-requests/${del.json().id}/complete`, sa, { note: 'Account closed; resident told by phone.' });
    await drain();
    const r = (await app.deps.store.repo(C.privacyRequests).get(del.json().id))!;
    assert.equal(r.erasure!.profile_anonymised, true);
    // The daily clean-up may already have removed it under the 30-day rule; either way none may remain.
    assert.ok([0, 1].includes(r.erasure!.erased['verification_documents'] ?? 0));
    assert.equal((await app.deps.store.repo(C.verificationSubmissions).all({ account_id: y.accountId })).length, 0);
    const acc = (await app.deps.store.repo(C.residentAccounts).get(y.accountId))!;
    assert.equal(acc.first_name, 'Deleted');
    assert.equal(acc.email, null);
    assert.equal((await app.deps.store.repo(C.users).get(y.userId))!.email, null);
  });

  // The rules of the test before this one count here too: they let everything go that they cover.
  it('names what no rule covers, with the count and the reason; none of it is deleted, and none of it holds the profile back', async () => {
    const { store } = app.deps;
    const z = await verifiedCitizen(app, { first: 'Nena', last: 'Natira', mobile: '09175552605', barangay: 'Bacolod' });
    const child = { full_name: 'Nena Anak', relationship_to_head: 'Daughter' };
    assert.equal((await call('POST', '/citizen/family-members', z.h, child)).statusCode, 201);
    assert.equal((await call('GET', '/citizen/household/vulnerability', z.h)).statusCode, 200);
    for (const text of ['The request form will not send.', 'The map of the centers stays empty.']) {
      const r = await call('POST', '/citizen/problem-reports', z.h, { client_uuid: randomUUID(), category: 'Dokyu', screen: null, text });
      assert.equal(r.statusCode, 201, r.body);
    }
    const mine = { owner_account_id: z.accountId };
    const left = async () => [
      await store.repo(C.families).count(mine),
      await store.repo(C.familyMembers).count(mine),
      await store.repo(C.households).count(mine),
      await store.repo(C.vulnerability).count(mine),
      await store.repo(C.problemReports).count({ user_id: z.userId }),
      await store.repo(C.profileChanges).count({ account_id: z.accountId }),
      await store.repo(C.residentIds).count({ account_id: z.accountId }),
    ];
    const before = await left();
    assert.deepEqual(before, [1, 1, 1, 1, 2, 1, 1]);
    const del = await call('DELETE', '/citizen/account', z.h);
    assert.equal(del.statusCode, 202, del.body);
    clock.advance(31 * 86_400_000);
    sa = bearer(await signIn(app, staff('sa')));
    const step = (name: string, note: string) => call('POST', `/staff/privacy-requests/${del.json().id}/${name}`, sa, { note });
    assert.equal((await step('verify', 'Resident ID checked')).statusCode, 200);
    assert.equal((await step('complete', 'Account closed; resident told by phone.')).statusCode, 200);
    const notice = (await store.repo(C.notifications).all({ user_id: z.userId })).find((n) => /is being closed/.test(n.body))!;
    assert.match(notice.body, /Some records stay with the Municipality\. Its office can tell you which ones and why\.$/);
    await drain();
    const { erasure } = (await call('GET', `/staff/privacy-requests/${del.json().id}`, sa)).json();
    const why = 'Kept: the LGU has no deletion rule for it yet';
    assert.deepEqual(
      erasure.kept.map((k: { record: string; label: string; count: number; reason: string }) => [k.record, k.label, k.count, k.reason]),
      [
        [
          'family_records',
          'Family members, household and care needs',
          4,
          `Shows who belongs to the family and what help they need. ${why}`,
        ],
        [
          'problem_reports',
          'Problem reports with the replies',
          2,
          `Shows what the resident wrote to the support desk and what was answered. ${why}`,
        ],
        ['profile_changes', 'Changes to the profile', 1, `Shows what the profile said before and after each change. ${why}`],
        ['resident_id', 'Resident ID record', 1, `Shows the number of the ID and until when it was valid. ${why}`],
        ['audit_log', 'Audit log', 0, 'Accountability record: never erased by a privacy request'],
      ],
    );
    assert.equal(erasure.profile_anonymised, true);
    assert.equal((await store.repo(C.residentAccounts).require(z.accountId)).first_name, 'Deleted');
    assert.deepEqual(await left(), before, 'all of it is still there');
  });
});
