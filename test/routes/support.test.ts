import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { unzip } from '../../src/lib/zip.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { retentionDecision } from '../../src/modules/support/service.ts';
import { NICANOR, PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, verifiedCitizen, type H } from '../request-helpers.ts';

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
    for (const n of ['README.txt', 'account.json', 'profile.json', 'requests.json', 'notifications.json', 'support.json'])
      assert.ok(files.has(n), n);
    const account = JSON.parse(files.get('account.json')!.toString('utf8'));
    assert.equal(account.resident_account.first_name, 'Perlita');
    assert.equal('auth_uid' in account.user, false);
    assert.ok(!files.get('ids.json')!.toString('utf8').includes('id_number_enc'));
    assert.equal(JSON.parse(files.get('ids.json')!.toString('utf8')).resident_id_opened.length, 1);
    const inbox = (await call('GET', '/citizen/notifications?channel=account', perlita)).json().items.map((n: { kind: string }) => n.kind);
    assert.ok(inbox.includes('privacy.export_ready'));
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

  it('decides retention per record: unset keeps, keep keeps, inside the period keeps, expired delete erases', () => {
    const now = new Date('2026-10-04T00:00:00Z');
    const base = { record: 'payments', label: 'Payments', basis: 'COA', set_by: 'x', set_at: 'x' };
    assert.equal(retentionDecision(undefined, '2020-01-01T00:00:00Z', now).erase, false);
    assert.equal(retentionDecision({ ...base, keep_days: null, action: 'keep', status: 'Set' }, '2020-01-01T00:00:00Z', now).erase, false);
    assert.equal(
      retentionDecision({ ...base, keep_days: 3650, action: 'delete', status: 'Set' }, '2020-01-01T00:00:00Z', now).erase,
      false,
    );
    assert.equal(
      retentionDecision({ ...base, keep_days: 365, action: 'archive', status: 'Set' }, '2020-01-01T00:00:00Z', now).erase,
      false,
    );
    assert.equal(retentionDecision({ ...base, keep_days: 365, action: 'delete', status: 'Set' }, '2020-01-01T00:00:00Z', now).erase, true);
  });

  it('closes the account on deletion, erasing consent data and keeping what retention rules hold', async () => {
    const x = await verifiedCitizen(app, { first: 'Erlinda', last: 'Borrador', mobile: '09175552601', barangay: 'Tawad' });
    await call('POST', '/devices', x.h, { push_token: 'tok-erlinda-0001', platform: 'android' });
    const inc = await call('POST', '/citizen/incidents', x.h, {
      client_uuid: randomUUID(),
      type: 'Flooding',
      description: 'Water rising near the creek bank',
    });
    assert.equal(inc.statusCode, 201, inc.body);
    // Incident reports: delete after 1 day. Verification documents: not set (kept).
    assert.equal(
      (await call('PUT', '/staff/settings/retention/incident_reports', sa, { keep_days: 1, action: 'delete', basis: 'Test rule' }))
        .statusCode,
      200,
    );
    const del = await call('DELETE', '/citizen/account', x.h, { reason: 'I moved away' });
    assert.equal(del.statusCode, 202, del.body);
    assert.equal(del.json().type, 'delete');
    clock.advance(2 * 86_400_000);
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
    assert.ok(r.erasure!.kept.some((k) => k.record === 'resident_profiles'));
    assert.ok(r.erasure!.kept.some((k) => k.record === 'audit_log'));
    assert.equal(r.erasure!.profile_anonymised, false);
    assert.equal((await app.deps.store.repo(C.incidents).all({ user_id: x.userId })).length, 0);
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
    for (const rec of ['verification_documents', 'resident_profiles'])
      assert.equal(
        (await call('PUT', `/staff/settings/retention/${rec}`, sa, { keep_days: 1, action: 'delete', basis: 'Test rule' })).statusCode,
        200,
      );
    const del = await call('DELETE', '/citizen/account', y.h);
    assert.equal(del.statusCode, 202, del.body);
    clock.advance(2 * 86_400_000);
    sa = bearer(await signIn(app, staff('sa')));
    await call('POST', `/staff/privacy-requests/${del.json().id}/verify`, sa, { note: 'Resident ID checked' });
    await call('POST', `/staff/privacy-requests/${del.json().id}/complete`, sa, { note: 'Account closed; resident told by phone.' });
    await drain();
    const r = (await app.deps.store.repo(C.privacyRequests).get(del.json().id))!;
    assert.equal(r.erasure!.profile_anonymised, true);
    // The daily retention sweep (Sprint 28) may already have removed it under the 1-day rule; either way none may remain.
    assert.ok([0, 1].includes(r.erasure!.erased['verification_documents'] ?? 0));
    assert.equal((await app.deps.store.repo(C.verificationSubmissions).all({ account_id: y.accountId })).length, 0);
    const acc = (await app.deps.store.repo(C.residentAccounts).get(y.accountId))!;
    assert.equal(acc.first_name, 'Deleted');
    assert.equal(acc.email, null);
    assert.equal((await app.deps.store.repo(C.users).get(y.userId))!.email, null);
  });
});
