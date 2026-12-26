// Full test, 25 Dec 2026: problem reports, privacy requests, the FAQ, My work queue, the search and the directory.
// Synthetic residents and sample staff only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { residentStatusLabel } from '../../src/lib/status-labels.ts';
import { ROLE_RULINGS, applyRoleRulings, rulingSetting } from '../../src/modules/access/role-rulings.ts';
import { roleByKey } from '../../src/modules/access/portal/roles.ts';
import { nextSteps } from '../../src/modules/requests/portal/workflow.ts';
import { FAQ_CORRECTIONS } from '../../src/modules/support/faq-seed.ts';
import { seedFaq } from '../../src/modules/support/service.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { alertFixture } from '../alert-fixtures.ts';
import { commandFixture, commandReviewer } from '../command-fixtures.ts';
import { NICANOR, PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, uploadAs, verifiedCitizen, type H } from '../request-helpers.ts';

interface Item {
  kind: string;
  id: string;
  ref: string;
  title: string;
  who: string | null;
  barangay: string | null;
  since: string;
  action: string;
  link: string;
  waiting_for: string;
}

describe('Support, work queue, search and directory (full test, 25 Dec 2026)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  // The advisory fixture writes for 15 October 2026.
  const clock = new ManualClock('2026-10-15T00:00:00.000Z');
  let sa: H, mio: H, mioStaff: H, viewer: H, nicanor: H, perlita: H;
  const tick = () => clock.advance(60_000);
  const queue = async (h: H, q = 'limit=500') => {
    const r = await call('GET', `/staff/work-queue?${q}`, h);
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as { total: number; items: Item[] };
  };
  const report = async (h: H, text = 'The request form will not send.') => {
    tick();
    const r = await call('POST', '/citizen/problem-reports', h, { client_uuid: randomUUID(), category: 'Dokyu', screen: null, text });
    assert.equal(r.statusCode, 201, r.body);
    return r.json() as { id: string; ref: string; can_write_back: boolean; messages: unknown[] };
  };
  const reply = (h: H, id: string, text: string, expected_version?: number) => {
    tick();
    return call('POST', `/staff/problem-reports/${id}/reply`, h, { text, ...(expected_version === undefined ? {} : { expected_version }) });
  };
  const writeBack = (h: H, id: string, message: string) => {
    tick();
    return call('POST', `/citizen/problem-reports/${id}/messages`, h, { message });
  };

  before(async () => {
    app = await buildDemoApp({ SEED_DEMO_REQUESTS: 'true' }, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    mio = bearer(await signIn(app, staff('mio1')));
    mioStaff = bearer(await signIn(app, staff('miostaff1')));
    viewer = bearer(await signIn(app, staff('viewer')));
    nicanor = bearer(await signIn(app, NICANOR));
    perlita = bearer(await signIn(app, PERLITA));
  });
  after(() => app.close());

  it('dash-03, SUP-02: those who answer reports and privacy requests have My work queue, existing holders too, once', async () => {
    for (const key of ['information', 'information-staff', 'dpo'])
      assert.deepEqual(
        roleByKey(key)!.grant['dashboard'],
        { subs: ['overview', 'my-work-queue'], items: { Overview: ['View'], 'My work queue': ['View'] } },
        key,
      );
    const r = await report(nicanor);
    for (const h of [mio, mioStaff]) {
      const item = (await queue(h)).items.find((i) => i.id === r.id)!;
      assert.deepEqual([item.kind, item.action, item.link], ['problem_report', 'Reply', `/support/problem-reports?open=${r.ref}`]);
    }
    const { store } = app.deps;
    const ruling = ROLE_RULINGS.find((x) => x.id === 'support_work_queue')!;
    const profile = (await store.repo(C.staffProfiles).findOne({ person_id: 'mio1' }))!;
    const grant = () => store.repo(C.staffGrants).findOne({ staff_id: profile.id, tab: 'dashboard' });
    const support = (await store.repo(C.staffGrants).findOne({ staff_id: profile.id, tab: 'support' }))!;
    await store.repo(C.staffGrants).delete((await grant())!.id);
    await store.repo(C.systemSettings).delete((await store.repo(C.systemSettings).findOne({ key: rulingSetting(ruling) }))!.id);
    const out = (await applyRoleRulings(store, clock)).filter((x) => x !== null);
    assert.deepEqual(
      out.map((x) => [x.id, x.holders]),
      // The sample Editor 1 holds the Content editor role without this page in its sample access.
      [['support_work_queue', ['mio1', 'editor1']]],
    );
    assert.deepEqual((await grant())!.items, { 'My work queue': ['View'] });
    assert.deepEqual((await store.repo(C.staffGrants).get(support.id))!.items, support.items, 'nothing else changes');
    assert.ok((await applyRoleRulings(store, clock)).every((x) => x === null));
  });

  it('dash-01: newest first on request, with the full count whatever the limit', async () => {
    const newest = await report(nicanor, 'The newest sample report of all.');
    const all = await queue(sa);
    assert.ok(all.total > 2);
    const page = await queue(sa, 'limit=2&sort=newest');
    assert.equal(page.items.length, 2);
    assert.equal(page.total, all.total);
    assert.equal(page.items[0]!.id, newest.id);
    assert.notEqual((await queue(sa, 'limit=2')).items[0]!.id, newest.id, 'oldest first when nothing is asked');
    assert.equal((await call('GET', '/staff/work-queue?sort=random', sa)).statusCode, 400);
  });

  it('dash-16: a flagged request is marked as waiting for the resident and is not in "Waiting on staff"', async () => {
    const { store } = app.deps;
    const open = (await queue(sa)).items.filter((i) => i.kind === 'dokyu');
    assert.ok(open.length && open.every((i) => i.waiting_for === 'staff'), 'no flagged request yet');
    const waiting = async () =>
      (await call('GET', '/staff/dashboard', sa))
        .json()
        .cards.find((c: { tab: string; key: string }) => c.tab === 'dokyu' && c.key === 'needs_attention').value as number;
    const n = await waiting();
    const row = (await store.repo(C.requests).get(open[0]!.id))!;
    await store.repo(C.requests).update(row.id, { status: 'Under Review' });
    assert.equal((await queue(sa)).items.find((i) => i.id === row.id)!.waiting_for, 'resident');
    assert.equal(await waiting(), n - 1);
    await store.repo(C.requests).update(row.id, { status: row.status });
  });

  it('dash-04: a barangay update is work for its approver only, and the sender is told the decision', async () => {
    const tawad = bearer(await signIn(app, staff('tawad1')));
    const mcr = bearer(await signIn(app, staff('mcr1')));
    const barangay = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!;
    const who = await verifiedCitizen(app, { first: 'Parent', last: 'Sample', mobile: '09175551234', barangay: 'Tawad' });
    const family = await call('POST', '/staff/households', sa, { head: who.accountId, family_name: 'Sample' });
    assert.equal(family.statusCode, 201, family.body);
    const sent = await call('POST', '/staff/barangay-updates', tawad, {
      client_uuid: randomUUID(),
      barangay_id: barangay.id,
      event_on: '2026-10-14',
      kind: 'born',
      family_id: family.json().families[0].id,
      child: { full_name: 'Newborn Sample', sex: 'Female' },
    });
    assert.equal(sent.statusCode, 201, sent.body);
    const find = async (h: H) => (await queue(h)).items.find((i) => i.kind === 'barangay_update');
    const item = (await find(mcr))!;
    assert.deepEqual(
      [item.title, item.who, item.action, item.link],
      ['Birth to approve', 'Newborn Sample', 'Approve', `/residents/barangay-updates/${sent.json().id}`],
    );
    assert.equal(await find(tawad), undefined, 'not the sender’s work');
    const decided = await call('POST', `/staff/barangay-updates/${sent.json().id}/decision`, mcr, {
      expected_version: sent.json().version,
      decision: 'reject',
      reason: 'Sample reason',
    });
    assert.equal(decided.statusCode, 200, decided.body);
    assert.equal(await find(mcr), undefined);
    const notice = (await call('GET', '/staff/notices', tawad)).json().items[0];
    assert.equal(notice.title, 'Barangay update rejected');
    assert.equal(notice.link, `/residents/barangay-updates/${sent.json().id}`);
    assert.ok(!JSON.stringify(notice).includes('Newborn'), 'no resident details in a notice');
  });

  it('dash-05: a reviewed advisory is work for an approver who did not write it', async () => {
    const head = bearer(await signIn(app, staff('mdrrmo-head')));
    const writer = bearer(await signIn(app, staff('mdrrmo1')));
    const f = await alertFixture(app, sa);
    const find = async (h: H) => (await queue(h)).items.find((i) => i.kind === 'advisory_approval');
    assert.equal(await find(head), undefined, 'not reviewed yet');
    const reviewed = await call('POST', `${f.path}/review`, sa, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.advisory.version,
      checks: { audience: true, action: true, equivalence: true },
      source: 'Sample check',
    });
    assert.equal(reviewed.statusCode, 200, reviewed.body);
    const item = (await find(head))!;
    assert.equal(item.link, `/sakuna/advisories-and-alerts/review/${f.bundle.advisory.id}`);
    assert.equal(item.barangay, null, 'chosen communities, not everyone');
    assert.match(item.title, /^Advisory to approve: /);
    assert.equal(await find(writer), undefined, 'staff who wrote it and cannot approve');
    const approved = await call('POST', `${f.path}/approve`, head, {
      client_uuid: randomUUID(),
      expected_version: reviewed.json().advisory.version,
      checks: { audience: true, action: true, equivalence: true },
      source: 'Sample check',
    });
    assert.equal(approved.statusCode, 200, approved.body);
    assert.equal(await find(head), undefined);
  });

  it('dash-07: a payment is found by its number and its Official Receipt number, for people who open Transactions', async () => {
    const { store } = app.deps;
    const p = (await store.repo(C.payments).all())[0]!;
    await store.repo(C.payments).update(p.id, { or_number: 'OR-7788123' });
    for (const q of [p.ref, 'OR-7788123']) {
      const hit = (await call('GET', `/staff/search?q=${q}`, sa)).json().items.find((i: { open: string }) => i.open === p.ref);
      assert.equal(hit?.link, '/payments/transactions', q);
      const mine = (await call('GET', `/staff/search?q=${q}`, mio)).json().items as { link: string }[];
      assert.ok(!mine.some((i) => i.link.startsWith('/payments')), 'not for someone without Payments');
    }
  });

  it('an advisory for everyone waiting for approval says Whole LGU as its place', async () => {
    const head = bearer(await signIn(app, staff('mdrrmo-head')));
    const f = await alertFixture(app, sa, 'Draft', true);
    const reviewed = await call('POST', `${f.path}/review`, sa, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.advisory.version,
      checks: { audience: true, action: true, equivalence: true },
      source: 'Sample check',
    });
    assert.equal(reviewed.statusCode, 200, reviewed.body);
    assert.equal((await queue(head)).items.find((i) => i.id === f.bundle.advisory.id)!.barangay, 'Whole LGU');
  });

  it('dash-15: someone who cannot see app incident reports gets no "0 active incidents"', async () => {
    const cards = async (h: H) =>
      ((await call('GET', '/staff/dashboard', h)).json().cards as { tab: string; key: string }[])
        .filter((c) => c.tab === 'sakuna')
        .map((c) => c.key);
    assert.deepEqual(await cards(viewer), []);
    assert.ok((await cards(sa)).includes('command_active'));
  });

  it('SUP-05, SUP-12: a second answer from an old page is refused; so is one on a closed report', async () => {
    const r = await report(nicanor);
    const seen = (await call('GET', `/staff/problem-reports/${r.id}`, mio)).json().version as number;
    const first = await reply(mio, r.id, 'Sample answer one from the desk.', seen);
    assert.equal(first.statusCode, 200, first.body);
    const second = await reply(mioStaff, r.id, 'Sample answer two from the desk.', seen);
    assert.deepEqual([second.statusCode, second.json().error.code], [409, 'VERSION_CONFLICT']);
    // After reading the first answer, another is fine, and it moves the version again.
    const next = await reply(mioStaff, r.id, 'Sample answer two from the desk.', first.json().version);
    assert.equal(next.statusCode, 200, next.body);
    assert.ok(next.json().version > first.json().version);
    assert.equal((await reply(mio, r.id, 'A page without versions still works.')).statusCode, 200);
    assert.equal((await call('POST', `/staff/problem-reports/${r.id}/close`, mio, { note: 'Sample closing note.' })).statusCode, 200);
    const late = (await reply(mioStaff, r.id, 'Sample late reply to this.', next.json().version)).json().error;
    assert.deepEqual([late.code, late.message], ['REPORT_CLOSED', 'This report is already closed. Your reply was not sent.']);
  });

  it('SUP-09: the resident writes back on a replied or closed report; it returns to the queue with the whole thread', async () => {
    const r = await report(perlita);
    assert.deepEqual([r.can_write_back, r.messages], [false, []]);
    assert.equal((await writeBack(perlita, r.id, 'Any news about this one?')).json().error.code, 'REPORT_WAITING');
    await reply(mio, r.id, 'Please update the app and try again.');
    assert.equal((await writeBack(nicanor, r.id, 'This is not my report at all.')).statusCode, 404);
    assert.equal((await writeBack(perlita, r.id, 'short')).statusCode, 400);
    const back = await writeBack(perlita, r.id, 'I updated it and it is still broken.');
    assert.equal(back.statusCode, 200, back.body);
    assert.deepEqual([back.json().status, back.json().can_write_back], ['New', false]);
    const again = await writeBack(perlita, r.id, 'I updated it and it is still broken.');
    assert.deepEqual([again.statusCode, again.json().messages.length], [200, 2], 'the same message twice is kept once');
    const item = (await queue(mio)).items.find((i) => i.id === r.id)!;
    assert.equal(item.since, (await app.deps.store.repo(C.problemReports).get(r.id))!.reopened_at);

    tick();
    assert.equal((await call('POST', `/staff/problem-reports/${r.id}/close`, mio, {})).statusCode, 400, 'their message needs an answer');
    assert.equal((await call('POST', `/staff/problem-reports/${r.id}/close`, mio, { note: 'Fixed in the new version.' })).statusCode, 200);
    const reopened = (await writeBack(perlita, r.id, 'Thank you, but one page is still wrong.')).json();
    assert.deepEqual(
      reopened.messages.map((m: { from: string; text: string }) => [m.from, m.text]),
      [
        ['office', 'Please update the app and try again.'],
        ['you', 'I updated it and it is still broken.'],
        ['office', 'Fixed in the new version.'],
        ['you', 'Thank you, but one page is still wrong.'],
      ],
    );
    assert.deepEqual([reopened.closed_at, reopened.closing_note], [null, null]);
    assert.ok(
      !reopened.replies.some((x: { text: string }) => /still/.test(x.text)),
      'an older app never shows the resident’s words as a staff reply',
    );
    tick();
    assert.equal((await call('POST', `/staff/problem-reports/${r.id}/close`, mio, { note: 'Fixed that page too.' })).statusCode, 200);
    await app.deps.background.drain();
    const told = (await app.deps.store.repo(C.notifications).all()).filter(
      (n) => n.kind === 'support.closed' && (n.data as { report_id?: string }).report_id === r.id,
    );
    assert.equal(told.length, 2, 'told at each closing');
  });

  it('SUP-07, desk-X03, IMP-02: declining before identity is confirmed, the staff-only note, and a count per tab', async () => {
    const ask = async () => {
      const r = await call('POST', '/citizen/privacy-requests', perlita, { type: 'access' });
      assert.equal(r.statusCode, 201, r.body);
      return r.json() as { id: string };
    };
    const one = await ask();
    const declined = await call('POST', `/staff/privacy-requests/${one.id}/decline`, sa, {
      note: 'Sample: identity could not be confirmed.',
    });
    assert.equal(declined.statusCode, 200, declined.body);
    assert.equal(declined.json().status, 'Rejected');
    const two = await ask();
    const note = 'TEST remark for staff only';
    const checked = await call('POST', `/staff/privacy-requests/${two.id}/verify`, sa, { note });
    assert.equal(checked.json().history.at(-1).note, note, 'staff read it in the history');
    const mine = await call('GET', '/citizen/privacy-requests', perlita);
    assert.ok(!mine.body.includes(note));
    assert.ok(mine.body.includes('identity could not be confirmed'), 'the reason for declining is theirs');
    const list = (await call('GET', '/staff/privacy-requests', sa)).json();
    for (const s of ['Pending Review', 'Under Verification', 'Released', 'Rejected'])
      assert.equal(list.counts[s], list.items.filter((x: { status: string }) => x.status === s).length, s);
    assert.equal((await call('POST', `/staff/privacy-requests/${two.id}/complete`, sa, { note: 'Sample copy prepared.' })).statusCode, 200);
    await app.deps.background.drain();
    assert.equal(
      (await call('POST', `/staff/privacy-requests/${two.id}/decline`, sa, { note: 'Too late to decline it.' })).json().error.code,
      'INVALID_TRANSITION',
    );
  });

  it('desk-X05: closing an account closes its waiting verification; a blocked account is never waiting', async () => {
    const register = async (first: string, mobile: string) => {
      const email = `${first}.closing@example.com`.toLowerCase();
      const reg = await call(
        'POST',
        '/citizen/register',
        {},
        {
          first_name: first,
          last_name: 'Closing',
          birthdate: '1990-01-01',
          sex: 'Female',
          mobile,
          email,
          barangay: 'Tawad',
          password: 'Sample-Pass1',
          terms_accepted: true,
        },
      );
      assert.equal(reg.statusCode, 201, reg.body);
      const h = bearer(await signIn(app, email, 'Sample-Pass1'));
      const sub = await call('POST', '/citizen/verification', h, {
        id_type: 'PhilSys',
        id_scan_file_id: await uploadAs(app, h, 'id_scan'),
        selfie_file_id: await uploadAs(app, h, 'selfie'),
        terms_accepted: true,
      });
      assert.equal(sub.statusCode, 201, sub.body);
      return { h, id: sub.json().current.id as string };
    };
    const { store } = app.deps;
    const inQueue = async (id: string) => (await queue(sa)).items.some((i) => i.id === id);
    const pending = async () =>
      (await call('GET', '/staff/dashboard', sa)).json().cards.find((c: { key: string }) => c.key === 'pending_verification')
        .value as number;
    const overview = async () => (await call('GET', '/staff/resident-analytics', sa)).json().verification.data.waiting as number;
    const n = await pending();
    const a = await register('Ana', '09175559001');
    const b = await register('Bea', '09175559002');
    assert.equal(await pending(), n + 2);
    // Blocked only (as an account closed before this fix): it leaves the queue and the count.
    const sub = (await store.repo(C.verificationSubmissions).get(a.id))!;
    await store.repo(C.residentAccounts).update(sub.account_id, { blocked: true });
    assert.equal(await inQueue(a.id), false);
    assert.equal(await pending(), n + 1);
    assert.equal(await overview(), n + 1, 'the Residents overview says the same');
    const del = await call('DELETE', '/citizen/account', b.h);
    for (const [step, note] of [
      ['verify', 'Sample ID checked at the counter'],
      ['complete', 'Sample account closed as asked'],
    ])
      assert.equal((await call('POST', `/staff/privacy-requests/${del.json().id}/${step}`, sa, { note })).statusCode, 200);
    await app.deps.background.drain();
    const closed = (await store.repo(C.verificationSubmissions).get(b.id))!;
    assert.deepEqual([closed.status, closed.rejection?.reason], ['Rejected', 'The account was closed at the resident’s request.']);
    assert.equal(await inQueue(b.id), false);
    assert.equal(await pending(), n);
    // desk-X04: the resident's record says the account was closed at their request; one only blocked does not.
    const record = async (id: string) => (await call('GET', `/staff/residents/${id}`, sa)).json();
    const request = (await store.repo(C.privacyRequests).get(del.json().id))!;
    assert.equal((await record(closed.account_id)).closed_at_request, request.completed_at);
    assert.ok(request.completed_at);
    const blocked = await record(sub.account_id);
    assert.deepEqual([blocked.blocked, blocked.closed_at_request], [true, null]);
    // desk-X04: the request itself says what was removed and what was kept, and why.
    const { erasure } = (await call('GET', `/staff/privacy-requests/${del.json().id}`, sa)).json();
    assert.ok(erasure.kept.length > 0);
    assert.ok(erasure.kept.every((k: { label: string; reason: string }) => k.reason && !k.label.includes('_')));
  });

  it('SUP-10, IMP-02, IMP-03: file answers are corrected unless staff changed them; a repeated question is refused', async () => {
    const { store } = app.deps;
    const rows = await store.repo(C.faq).all();
    assert.ok(!rows.some((f) => /docx/i.test(f.question + f.answer)));
    // Every correction: the text as it was first seeded is replaced, one that staff changed is left alone.
    for (const [question, answer, fixed] of FAQ_CORRECTIONS) {
      const { id } = rows.find((f) => f.question === fixed.question)!;
      const after = async (stored: { question: string; answer: string }) => {
        await store.repo(C.faq).update(id, stored);
        await seedFaq(store);
        const now = (await store.repo(C.faq).get(id))!;
        return { question: now.question, answer: now.answer };
      };
      const changed = { question, answer: 'Changed by staff.' };
      assert.deepEqual(await after(changed), changed);
      assert.deepEqual(await after({ question, answer }), fixed);
    }
    // 26 Dec 2026: the answers about a request's status name every word a resident can read on one, and no other.
    const statuses = new Set(['Submitted', 'Cancelled']); // filed, and withdrawn by the resident; staff take it to the others
    for (const status of statuses) for (const step of nextSteps('dokyu', status)) statuses.add(step.to);
    const about = (q: string) => rows.find((f) => f.question === q)!.answer;
    const named = /where it is: (.+?)\./.exec(about('How do I know the status of my request?'))![1]!.split(/, | or /);
    assert.deepEqual([...named].sort(), [...statuses].map(residentStatusLabel).sort());
    const explained = [...about('What do Under Review, Approved and Rejected mean?').matchAll(/(?:^|\. )([A-Z][A-Za-z ]+):/g)];
    assert.deepEqual(
      explained.map((m) => m[1]),
      ['Under Review', 'Approved', 'Rejected'],
    );

    const add = (section: string, question: string) =>
      call('POST', '/staff/faq', mio, { section, question, answer: 'A sample answer about Dokyu.' });
    const twice = (await add('Dokyu', ' what is dokyu? ')).json().error;
    assert.deepEqual([twice.code, twice.message], ['DUPLICATE_QUESTION', 'This question is already under Dokyu. Edit that one instead.']);
    const ok = await add('dokyu', 'A new sample question?');
    assert.equal(ok.statusCode, 201, ok.body);
    assert.equal(ok.json().section, 'Dokyu', 'joins the section already there');
    assert.equal((await call('PATCH', `/staff/faq/${ok.json().id}`, mio, { question: 'What is Dokyu?' })).statusCode, 409);
    const counts = (await call('GET', '/staff/faq', mio)).json().counts;
    assert.deepEqual([counts.Draft, counts.Published], [counts.drafts, counts.published]);
  });

  it('DIR-01: an office is added without a key; the key comes from its name and is unique', async () => {
    const add = (name: string) => call('POST', '/staff/directory/offices', mio, { name });
    const one = await add('TEST Office of Señor’s Samples');
    assert.equal(one.statusCode, 201, one.body);
    assert.equal(one.json().key, 'test-office-of-senors-samples');
    assert.equal((await add('TEST Office of Señor’s Samples')).json().key, 'test-office-of-senors-samples-2');
    // An office the app knows by its key gets it back after a delete.
    const offices = (await call('GET', '/staff/directory/offices', mio)).json().items as { id: string; key: string; name: string }[];
    const treasurer = offices.find((o) => o.key === 'treasurer')!;
    assert.equal((await call('DELETE', `/staff/directory/offices/${treasurer.id}`, mio)).statusCode, 200);
    assert.equal((await add(treasurer.name)).json().key, 'treasurer');
  });

  it('DIR-02: the hours name only the days that are open', async () => {
    const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    const label = async (open: string[]) => {
      const days = DAYS.map((day) => ({ day, open: open.includes(day) ? '07:00' : null, close: open.includes(day) ? '18:00' : null }));
      const r = await call('PUT', '/staff/directory/hours/standard', mio, { days });
      assert.equal(r.statusCode, 200, r.body);
      return ((await call('GET', '/directory')).json().hours.standard_label as string).split(' · ')[0];
    };
    assert.equal(await label(['Monday', 'Tuesday', 'Thursday']), 'Mon, Tue, Thu');
    assert.equal(await label(['Monday', 'Wednesday', 'Thursday', 'Friday']), 'Mon, Wed–Fri');
    assert.equal(await label(['Monday', 'Tuesday', 'Wednesday', 'Thursday']), 'Mon–Thu');
    assert.equal(await label([]), 'No office hours');
  });

  it('dash-07: an incident is found by its number, title and type, only by people who can open it', async () => {
    const f = await commandFixture(app, sa, 'received', { type: 'landslide', title: 'Sample slope below the chapel' });
    const { id, ref, office_id } = f.bundle.incident as { id: string; ref: string; office_id: string };
    const link = `/sakuna/command-and-response/incident/${id}`;
    const found = async (h: H, q: string, to: string) => {
      const r = await call('GET', `/staff/search?limit=100&q=${encodeURIComponent(q)}`, h);
      assert.equal(r.statusCode, 200, r.body);
      return (r.json().items as { link: string; subtitle: string; open: string | null }[]).find((i) => i.link === to);
    };
    for (const q of [ref, 'slope chapel', 'landslide']) assert.ok(await found(sa, q, link), q);
    const hit = (await found(sa, ref, link))!;
    assert.ok(hit.subtitle.endsWith(ref));
    assert.equal(hit.open, null);
    assert.equal(await found(mio, ref, link), undefined, 'not without Command & response');

    // An older-app report opens its own page under Incident reports.
    const sent = await call('POST', '/citizen/incidents', nicanor, {
      client_uuid: randomUUID(),
      type: 'flood',
      title: 'Sample water on the road',
      description: 'Sample report from an older app.',
    });
    assert.equal(sent.statusCode, 201, sent.body);
    const old = sent.json() as { id: string; ref: string };
    assert.ok(await found(sa, old.ref, `/sakuna/incident-reports/${old.id}`));
    assert.equal(await found(mio, old.ref, `/sakuna/incident-reports/${old.id}`), undefined);

    // Only the offices a person is assigned to, and at once when that changes.
    const person = await commandReviewer(app, sa, office_id);
    assert.ok(await found(person, ref, link));
    const acl = (await app.deps.store.repo(C.commandAccess).findOne({ person_id: 'viewer' }))!;
    await app.deps.store.repo(C.commandAccess).update(acl.id, { office_ids: [] });
    assert.equal(await found(person, ref, link), undefined, 'not another office’s incident');
    await app.deps.store.repo(C.commandAccess).update(acl.id, { office_ids: [office_id] });
    const barangay = (await app.deps.store.repo(C.commandCases).get(id))!.barangay;
    const other = (await app.deps.store.repo(C.barangays).all()).map((b) => b.name).find((n) => n !== barangay)!;
    const viewerRow = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
    await app.deps.store.repo(C.staffProfiles).update(viewerRow.id, { scope: [other] });
    assert.equal(await found(person, ref, link), undefined, 'not another barangay’s incident');
  });
});
