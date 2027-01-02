// Replays the mobile request_appeal_test.dart scenarios against the API, then release and pickup (Sprint 15).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn, reopenDokyu } from '../helpers.ts';
import { caller, notesFor, staff, tickAll, uploadAs, verifiedCitizen, type H, withRequiredFiles } from '../request-helpers.ts';

const GROUNDS = 'The certificate I sent was for the current term. A clearer copy is attached.';
const DAY = 24 * 3600_000;

describe('appeals, release and pickup (Sprint 15)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let ben: Awaited<ReturnType<typeof verifiedCitizen>>;
  let sa: H;
  let tawad1: H;
  let mswdo2: H;
  const tick = () => clock.advance(60_000);
  const move = (h: H, id: string, body: Record<string, unknown>) => {
    tick();
    return call('POST', `/staff/requests/${id}/transition`, h, body);
  };
  const fileAid = async (service_key = 'tulong_medical') => {
    tick();
    const r = await call(
      'POST',
      '/citizen/requests',
      ben.h,
      await withRequiredFiles(app, ben.h, { client_uuid: randomUUID(), service_key }),
    );
    assert.equal(r.statusCode, 201, r.body);
    return r.json().id as string;
  };
  /** Files a Medical AICS application and has `who` reject it. */
  const rejected = async (who: H) => {
    const id = await fileAid();
    const res = await move(who, id, {
      to: 'Rejected',
      reason: 'The hospital bill is not in your name.',
      guidance: 'Ask the hospital for a bill in your name.',
    });
    assert.equal(res.statusCode, 200, res.body);
    return id;
  };
  /** The app allows one active application per program: close what a test left open. */
  const cancel = async (id: string) => assert.equal((await call('POST', `/citizen/requests/${id}/cancel`, ben.h, {})).statusCode, 200);
  const mine = async (id: string) => (await call('GET', `/citizen/requests/${id}`, ben.h)).json();
  const appeal = (id: string, grounds = GROUNDS) => {
    tick();
    return call('POST', `/citizen/requests/${id}/appeal`, ben.h, { grounds });
  };
  async function signInAll() {
    ben.h = bearer(await signIn(app, ben.email, 'Sample-Pass1'));
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
  }

  before(async () => {
    app = await buildDemoApp({}, { clock });
    await reopenDokyu(app);
    call = caller(app);
    ben = await verifiedCitizen(app, { first: 'Carmela', last: 'Apela', mobile: '09171230002', barangay: 'Tawad' });
    await signInAll();
  });
  after(() => app.close());

  it('a granted appeal keeps the rejection in the history and says it cleared the flags; an office step takes no flag', async () => {
    const id = await fileAid('tulong_financial');
    const head = bearer(await signIn(app, staff('mswdo-head')));
    assert.equal((await move(sa, id, { to: 'Under Verification' })).statusCode, 200);
    const rows = (await call('GET', `/staff/requests/${id}`, sa)).json().requirements as { label: string; answer: string }[];
    const office = rows.find((q) => q.answer === 'office')!.label;
    assert.match(office, /interview|case study|case assessment/i);
    const reason = 'The copy cannot be read.';
    const refused = await move(sa, id, { to: 'Under Review', requirement: office, reason });
    assert.deepEqual(
      [refused.statusCode, refused.json().error.code, refused.json().error.message],
      [400, 'OFFICE_REQUIREMENT', 'The office does this step, so there is nothing for the resident to correct.'],
    );
    assert.ok(!refused.json().error.details.requirements.includes(office));
    const [one, two] = rows.filter((q) => q.answer === 'file').map((q) => q.label);
    for (const requirement of [one, two]) {
      const flagged = await move(sa, id, { to: 'Under Review', requirement, reason });
      assert.equal(flagged.statusCode, 200, flagged.body);
    }
    const first = (await mine(id)).flaggedRequirements[0];
    assert.equal(first.cleared_by, null);
    tick();
    const file_id = await uploadAs(app, ben.h);
    const sent = await call('POST', `/citizen/requests/${id}/requirements/${first.id}/replace`, ben.h, { file_id });
    assert.equal(sent.statusCode, 200, sent.body);
    assert.equal((await move(head, id, { to: 'Rejected', reason: 'The hospital bill is not in your name.' })).statusCode, 200);
    assert.equal((await appeal(id)).statusCode, 200);
    const grant = await move(sa, id, { to: 'Under Verification', reason: 'The bill is in order after all.' });
    assert.equal(grant.statusCode, 200, grant.body);
    const r = await mine(id);
    assert.deepEqual(
      r.flaggedRequirements.map((f: { cleared_by: string }) => f.cleared_by),
      ['replacement', 'appeal'],
    );
    const step = r.statusHistory.find((h: { status: string }) => h.status === 'Rejected');
    assert.deepEqual([step.kind, step.remarks], ['step', 'The hospital bill is not in your name.']);
    assert.ok(step.at);
    await cancel(id);
  });

  it('an office step flagged before that was refused never holds back the resubmit', async () => {
    const id = await fileAid('tulong_financial');
    assert.equal((await move(sa, id, { to: 'Under Verification' })).statusCode, 200);
    const rows = (await call('GET', `/staff/requests/${id}`, sa)).json().requirements as { label: string; answer: string }[];
    const requirement = rows.find((q) => q.answer === 'file')!.label;
    assert.equal((await move(sa, id, { to: 'Under Review', requirement, reason: 'The copy cannot be read.' })).statusCode, 200);
    const repo = app.deps.store.repo(C.requests);
    const [asked] = (await repo.get(id))!.flagged_requirements;
    const office = { ...asked!, id: randomUUID(), requirement_label: rows.find((q) => q.answer === 'office')!.label };
    const resubmit = () => call('POST', `/citizen/requests/${id}/resubmit`, ben.h);
    // Only the office's own step: there is nothing for the resident to send.
    await repo.update(id, { flagged_requirements: [office] });
    assert.equal((await resubmit()).json().error.code, 'NOTHING_FLAGGED');
    await repo.update(id, { flagged_requirements: [office, asked!] });
    assert.equal((await resubmit()).json().error.code, 'FLAGS_OPEN');
    const file_id = await uploadAs(app, ben.h);
    assert.equal((await call('POST', `/citizen/requests/${id}/requirements/${asked!.id}/replace`, ben.h, { file_id })).statusCode, 200);
    const sent = await resubmit();
    assert.equal(sent.statusCode, 200, sent.body);
    assert.equal(sent.json().status, 'Resubmitted');
    assert.ok(sent.json().flaggedRequirements.every((f: { resolvedAt: string | null }) => f.resolvedAt));
    await cancel(id);
  });

  it('an appeal tells whoever rejected it, once and for information; not a Super Admin, nor who records it', async () => {
    const noticesOf = async (person_id: string) => {
      const p = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id }))!;
      return (await app.deps.store.repo(C.staffNotices).find({ where: { user_id: p.user_id, category: 'requests' } })).map((n) => n);
    };
    const count = async () => [(await noticesOf('mswdo2')).length, (await noticesOf('sa')).length];
    const start = await count();
    const id = await rejected(mswdo2);
    assert.deepEqual(await count(), start);
    assert.equal((await appeal(id)).statusCode, 200);
    assert.deepEqual(await count(), [start[0]! + 1, start[1]]);
    const { reference_no } = (await app.deps.store.repo(C.requests).get(id))!;
    const n = (await noticesOf('mswdo2')).find((x) => x.detail.includes(reference_no))!;
    assert.deepEqual(
      [n.title, n.level, n.link, n.link_label],
      ['Appeal on an application you rejected', 'info', `/tulong/applications?open=${reference_no}`, 'Open the application'],
    );
    assert.match(n.detail, /Another officer will decide it\.$/);
    assert.ok(!/Carmela|Apela/.test(n.title + n.detail), 'names no resident');
    assert.equal((await move(sa, id, { to: 'Rejected', reason: 'The bill is still not in your name.' })).statusCode, 200);

    // Rejected by the Super Admin, who may decide the appeal: it is in their work queue instead.
    const second = await rejected(sa);
    assert.equal((await appeal(second)).statusCode, 200);
    assert.equal((await move(sa, second, { to: 'Rejected', reason: 'The bill is still not in your name.' })).statusCode, 200);
    // Rejected and then recorded at the counter by the same person: they know.
    const third = await rejected(mswdo2);
    assert.equal((await move(mswdo2, third, { to: 'Under Review', grounds: GROUNDS })).statusCode, 200);
    assert.deepEqual(await count(), [start[0]! + 1, start[1]]);
    assert.equal((await move(sa, third, { to: 'Rejected', reason: 'The bill is still not in your name.' })).statusCode, 200);
  });

  // Kim, 28 Dec 2026: what was approved is not rejected, its approval is withdrawn. The stored status stays Rejected.
  it('after approval the step is "Withdraw approval", and the resident and the officer read it so', async () => {
    const stepOf = async (id: string) =>
      (await call('GET', `/staff/requests/${id}`, sa)).json().steps.find((s: { to: string }) => s.to === 'Rejected')?.label;
    const told = async (id: string) => {
      await app.deps.background.drain();
      return (await app.deps.store.repo(C.notifications).all({ user_id: ben.userId })).filter(
        (n) => n.kind === 'request.rejected' && n.data['request_id'] === id,
      );
    };
    for (const last of ['Approved', 'Mark to Release']) {
      const id = await fileAid();
      assert.equal(await stepOf(id), 'Reject');
      assert.equal((await move(sa, id, { to: 'Under Verification' })).statusCode, 200);
      assert.equal(await stepOf(id), 'Reject');
      await tickAll(app, sa, id);
      assert.equal((await move(sa, id, { to: 'Approved' })).statusCode, 200);
      if (last === 'Mark to Release') assert.equal((await move(sa, id, { to: 'Mark to Release' })).statusCode, 200);
      assert.equal(await stepOf(id), 'Withdraw approval');
      const bare = await move(mswdo2, id, { to: 'Rejected', reason: 'short' });
      assert.deepEqual(
        [bare.statusCode, bare.json().error.message],
        [400, 'Give the reason for withdrawing the approval (at least 10 characters)'],
      );
      const done = await move(mswdo2, id, { to: 'Rejected', reason: 'The bill was already paid by another program.' });
      assert.equal(done.statusCode, 200, done.body);
      const r = await mine(id);
      assert.equal(r.status, 'Rejected', 'no new status');
      assert.equal(r.adminRemarks, 'The bill was already paid by another program.');
      assert.ok(r.appeal_until, 'it can still be appealed');
      assert.deepEqual(
        (await told(id)).map((n) => n.title),
        ['Approval withdrawn'],
      );

      assert.equal((await appeal(id)).statusCode, 200);
      const p = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'mswdo2' }))!;
      const notices = await app.deps.store.repo(C.staffNotices).find({ where: { user_id: p.user_id, category: 'requests' } });
      const { reference_no } = (await app.deps.store.repo(C.requests).get(id))!;
      assert.equal(notices.find((n) => n.detail.includes(reference_no))?.title, 'Appeal on an approval you withdrew');
      const d = (await call('GET', `/staff/requests/${id}`, mswdo2)).json();
      assert.equal(d.steps[0].blocked, 'The person who withdrew the approval cannot decide its appeal.');
      assert.equal((await move(sa, id, { to: 'Rejected', reason: 'The withdrawal stands after review.' })).statusCode, 200);
    }
    // Before approval nothing changes.
    const plain = await rejected(mswdo2);
    assert.deepEqual(
      (await told(plain)).map((n) => n.title),
      ['Application not approved'],
    );
  });

  it('the rejected request offers one appeal, with the last day to file it', async () => {
    const id = await rejected(mswdo2);
    const r = await mine(id);
    assert.equal(r.status, 'Rejected');
    assert.equal(r.appeal, null);
    assert.equal(r.appeal_until, '2026-11-03', '30 days from the rejection (Manila date)');
    assert.equal(r.rejectionGuidance, 'Ask the hospital for a bill in your name.');
    const d = (await call('GET', `/staff/requests/${id}`, sa)).json();
    assert.deepEqual(
      d.steps.map((s: { label: string }) => s.label),
      ['Record an appeal'],
    );
  });

  it('the appeal needs a reason, then the request waits Under Review; granted, it goes back to verification', async () => {
    const id = await rejected(mswdo2);
    const empty = await appeal(id, '   ');
    assert.equal(empty.statusCode, 400);
    assert.equal(empty.json().error.message, 'Please say why the decision should be looked at again.');
    assert.equal((await appeal(id, 'too short')).json().error.code, 'GROUNDS_REQUIRED');
    assert.equal((await mine(id)).appeal, null);

    const res = await appeal(id);
    assert.equal(res.statusCode, 200, res.body);
    const r = res.json();
    assert.equal(r.appeal.grounds, GROUNDS);
    assert.equal(r.appeal.state, 'open');
    assert.equal(r.status, 'Under Review', 'no status is invented');
    assert.equal(r.statusHistory.at(-1).actor, 'Citizen');
    assert.equal(r.appeal_until, null);
    assert.equal((await appeal(id)).json().error.code, 'NOT_REJECTED', 'cannot be appealed again');
    assert.ok((await notesFor(app, ben.userId)).includes('request.appeal_filed'));

    // The officer who rejected it cannot decide; someone else with Approve can.
    const queue = (await call('GET', '/staff/requests?kind=tulong', mswdo2)).json().items.find((x: { id: string }) => x.id === id);
    assert.equal(queue.appeal_state, 'open');
    const d = (await call('GET', `/staff/requests/${id}`, mswdo2)).json();
    assert.deepEqual(
      d.steps.map((s: { label: string }) => s.label),
      ['Grant the appeal', 'Deny the appeal'],
    );
    assert.equal(d.steps[0].blocked, 'The person who rejected it cannot decide its appeal.');
    assert.equal(d.appeal.rejected_by, 'MSWDO Staff 2');
    const same = await move(mswdo2, id, { to: 'Under Verification', reason: 'The documents support the request.' });
    assert.equal(same.statusCode, 409);
    assert.equal(same.json().error.code, 'STEP_BLOCKED');
    assert.equal((await move(sa, id, { to: 'Under Verification', reason: 'short' })).json().error.code, 'REASON_REQUIRED');
    assert.equal(
      (await move(sa, id, { to: 'Resubmitted' })).json().error.code,
      'ILLEGAL_TRANSITION',
      'an open appeal has only its own two steps',
    );
    const granted = await move(sa, id, { to: 'Under Verification', reason: 'The documents support the request.' });
    assert.equal(granted.statusCode, 200, granted.body);
    const g = await mine(id);
    assert.equal(g.status, 'Under Verification');
    assert.equal(g.appeal.state, 'granted');
    assert.equal(g.adminRemarks, null);
    assert.equal(g.rejectionGuidance, null);
    assert.ok(
      granted.json().steps.some((s: { to: string }) => s.to === 'Approved'),
      'the normal flow continues',
    );
    assert.ok((await notesFor(app, ben.userId)).includes('request.appeal_granted'));

    // Rejected again: one appeal per request, already used.
    assert.equal((await move(sa, id, { to: 'Rejected', reason: 'Rejected again for the test.' })).statusCode, 200);
    assert.equal((await appeal(id)).json().error.code, 'APPEAL_USED');
    assert.deepEqual((await call('GET', `/staff/requests/${id}`, sa)).json().steps, []);
  });

  it('a denied appeal says the decision is final and offers no second appeal', async () => {
    const id = await rejected(sa);
    assert.equal((await appeal(id)).statusCode, 200);
    const denied = await move(mswdo2, id, { to: 'Rejected', reason: 'The original decision stands.' });
    assert.equal(denied.statusCode, 200, denied.body);
    const r = await mine(id);
    assert.equal(r.status, 'Rejected');
    assert.equal(r.appeal.state, 'denied');
    assert.equal(r.appeal.decision, 'The original decision stands.');
    assert.equal(r.adminRemarks, 'Appeal denied: The original decision stands.');
    assert.equal(r.rejectionGuidance, `This decision is final. You may submit a new ${r.typeName as string} application.`);
    const again = await appeal(id);
    assert.equal(again.json().error.code, 'APPEAL_USED');
    assert.equal(again.json().error.message, 'The appeal was denied, so this decision is final.');
    assert.ok((await notesFor(app, ben.userId)).includes('request.appeal_denied'));
    // Apply again: a new application is allowed once the old one is closed.
    await cancel(await fileAid());
  });

  it('staff can record an appeal brought to the counter', async () => {
    const id = await rejected(mswdo2);
    assert.equal((await move(sa, id, { to: 'Under Review', grounds: 'short' })).json().error.code, 'GROUNDS_REQUIRED');
    const rec = await move(sa, id, { to: 'Under Review', grounds: 'Resident brought the hospital bill in her own name.' });
    assert.equal(rec.statusCode, 200, rec.body);
    assert.equal(rec.json().appeal.filed_by, 'Super Admin');
    assert.equal(rec.json().appeal.state, 'open');
    assert.equal(rec.json().history.at(-1).remarks, 'Appeal filed: Resident brought the hospital bill in her own name.');
    await cancel(id);
  });

  it('the thirty days are counted from the rejection, and the last day still counts', async () => {
    const a = await rejected(mswdo2);
    const b = await rejected(mswdo2);
    const rejectedAt = new Date((await app.deps.store.repo(C.requests).get(a))!.rejected_at!);
    // Manila midnight of the rejection day.
    const day = Date.parse(`${new Date(rejectedAt.getTime() + 8 * 3600_000).toISOString().slice(0, 10)}T00:00:00+08:00`);
    clock.advance(day + 30 * DAY + 12 * 3600_000 - clock.now().getTime());
    await signInAll(); // more than 12 h passed: tokens expired
    assert.equal((await appeal(a)).statusCode, 200, 'day 30, noon: still in time');
    clock.advance(day + 31 * DAY + 3600_000 - clock.now().getTime());
    await signInAll();
    const late = await appeal(b);
    assert.equal(late.statusCode, 409);
    assert.equal(late.json().error.code, 'APPEAL_CLOSED');
    const d = (await call('GET', `/staff/requests/${b}`, sa)).json();
    assert.match(d.steps[0].blocked, /^The 30 days to appeal ended on /);
    assert.equal((await move(sa, b, { to: 'Under Review', grounds: 'Too late but trying anyway.' })).json().error.code, 'STEP_BLOCKED');
    await cancel(a);
  });

  it('Mark to Release issues a claim code for the resident only; release needs it (or a checked ID)', async () => {
    tick();
    const r = (
      await call(
        'POST',
        '/citizen/requests',
        ben.h,
        await withRequiredFiles(app, ben.h, {
          client_uuid: randomUUID(),
          service_key: 'dokyu_indigency',
          form_fields: { purpose: 'Medical Assistance' },
        }),
      )
    ).json();
    const id = r.id as string;
    for (const req of [
      'One (1) valid government-issued ID',
      'Barangay Certification of Indigency',
      'Brief interview / case assessment with the Municipal Social Welfare and Development Office',
    ]) {
      await call('POST', `/staff/requests/${id}/requirements`, tawad1, { requirement: req, received: true });
    }
    assert.equal((await move(tawad1, id, { to: 'Under Verification' })).statusCode, 200);
    assert.equal((await move(sa, id, { to: 'Approved' })).statusCode, 200);
    const marked = await move(tawad1, id, { to: 'Mark to Release' });
    assert.equal(marked.statusCode, 200, marked.body);
    const citizen = await mine(id);
    assert.match(citizen.claim_code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    assert.equal(citizen.pickup, 'Barangay Tawad Hall');
    assert.ok(!marked.body.includes(citizen.claim_code), 'staff never see the claim code');
    await app.deps.background.drain();
    const note = (await app.deps.store.repo(C.notifications).all({ user_id: ben.userId })).find(
      (n) => n.kind === 'request.ready' && n.data['request_id'] === id,
    );
    assert.ok(note?.body.includes(citizen.claim_code), 'the resident is sent the code');
    // MO-15 (Kim, 3 Dec 2026): the resident's words are "Ready for pickup", never the staff status "Mark to Release".
    assert.equal(note!.title, 'Ready for pickup');
    assert.match(note!.body, new RegExp(` is ready for pickup\\. Show claim code ${citizen.claim_code} when you claim it\\.$`));
    assert.ok(!/release/i.test(note!.title + note!.body), note!.body);

    const list = (await call('GET', '/staff/pickup?kind=dokyu', tawad1)).json();
    const row = list.items.find((x: { id: string }) => x.id === id);
    assert.equal(row.pickup, 'Barangay Tawad Hall');
    assert.equal(row.can_release, true);
    // 2 Jan 2027: found by the applicant's names in any order, and by the reference as before.
    const found = async (q: string): Promise<boolean> => {
      const r = await call('GET', `/staff/pickup?kind=dokyu&q=${encodeURIComponent(q)}`, tawad1);
      return r.json().items.some((x: { id: string }) => x.id === id);
    };
    for (const q of ['Apela, Carmela', 'carmela apela', row.reference_no]) assert.equal(await found(q), true, q);
    assert.equal(await found('Apela Nobody'), false);
    // MSWDO Staff 2 opens Release & pickup since portal 7799c6d (the two certified copies, BE-12) but not for Indigency.
    assert.ok(!((await call('GET', '/staff/pickup?kind=dokyu', mswdo2)).json().items ?? []).some((x: { id: string }) => x.id === id));
    assert.equal(
      (await call('GET', '/staff/pickup?kind=dokyu', bearer(await signIn(app, staff('editor1'))))).json().error.code,
      'NO_ACCESS',
    );

    assert.equal((await move(tawad1, id, { to: 'Released', claim_code: citizen.claim_code })).json().error.code, 'RELEASED_TO_REQUIRED');
    assert.equal(
      (await move(tawad1, id, { to: 'Released', released_to: 'Carmela Apela', claim_code: 'AAAA-AAAA' })).json().error.code,
      'CLAIM_CODE_MISMATCH',
    );
    assert.equal(
      (await move(tawad1, id, { to: 'Released', released_to: 'Carmela Apela', id_checked: true })).json().error.code,
      'CLAIM_CODE_REQUIRED',
    );
    const rel = await move(tawad1, id, {
      to: 'Released',
      released_to: 'Carmela Apela',
      claim_code: citizen.claim_code.toLowerCase().replace('-', ''),
    });
    assert.equal(rel.statusCode, 200, rel.body);
    assert.equal(rel.json().release.released_to, 'Carmela Apela');
    assert.equal(rel.json().release.released_by, 'Brgy. Tawad Staff 1');
    assert.equal(rel.json().release.method, 'claim_code');
    assert.equal(rel.json().history.at(-1).remarks, 'Released to Carmela Apela.');
    assert.ok(
      !(await call('GET', '/staff/pickup?kind=dokyu', tawad1)).json().items.some((x: { id: string }) => x.id === id),
      'no longer waiting',
    );
    assert.ok(
      (await call('GET', '/staff/pickup?kind=dokyu&status=released', tawad1)).json().items.some((x: { id: string }) => x.id === id),
    );
  });

  it('Tulong payouts list approved aid; release with a checked ID is recorded as such', async () => {
    const id = await fileAid();
    const d = (await call('GET', `/staff/requests/${id}`, mswdo2)).json();
    for (const q of d.requirements)
      await call('POST', `/staff/requests/${id}/requirements`, mswdo2, { requirement: q.label, received: true });
    await move(mswdo2, id, { to: 'Under Verification' });
    assert.equal((await move(mswdo2, id, { to: 'Approved' })).statusCode, 200);
    assert.ok(
      (await call('GET', '/staff/pickup?kind=tulong', sa))
        .json()
        .items.some((x: { id: string; status: string }) => x.id === id && x.status === 'Approved'),
    );
    assert.equal(
      (await call('GET', '/staff/pickup?kind=tulong', mswdo2)).json().error.code,
      'NO_ACCESS',
      'mswdo2 holds Applications, not Payouts',
    );
    const m = await move(mswdo2, id, { to: 'Mark to Release' });
    assert.equal(m.json().release.pickup, m.json().request.office, 'a municipal service is collected at its office');
    const rel = await move(sa, id, {
      to: 'Released',
      released_to: 'Carmela Apela',
      id_checked: true,
      remarks: 'Checked her PhilSys ID at the counter.',
    });
    assert.equal(rel.statusCode, 200, rel.body);
    assert.equal(rel.json().release.method, 'id_checked');
    const audit = await app.deps.store.repo(C.auditLog).all({ entity_id: id });
    assert.ok(audit.some((a) => a.action === 'request.transition' && JSON.stringify(a.after).includes('no claim code')));
    // What was saved doesn't name who collected it. (Who did it does: the resident filed the request herself.)
    assert.deepEqual(
      audit.filter((a) => JSON.stringify([a.before, a.after]).includes('Carmela')).map((a) => [a.action, a.before, a.after]),
      [],
    );
  });
});
