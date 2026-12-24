import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { PERLITA, bearer, buildDemoApp, signIn, reopenDokyu } from '../helpers.ts';
import { caller, notesFor, staff, tickAll, uploadAs, verifiedCitizen, type H, withRequiredFiles } from '../request-helpers.ts';

const ID = 'One (1) valid government-issued ID';
const CERT = 'dokyu_barangay_certification';

describe('staff workflow and walk-ins (Sprint 14)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let ben: Awaited<ReturnType<typeof verifiedCitizen>>;
  let perlita: H;
  let sa: H;
  let tawad1: H;
  let mswdo2: H;
  let viewer: H;
  const tick = () => clock.advance(60_000);
  const fileAsBen = async (body: Record<string, unknown>) => {
    tick();
    const res = await call('POST', '/citizen/requests', ben.h, await withRequiredFiles(app, ben.h, { client_uuid: randomUUID(), ...body }));
    assert.equal(res.statusCode, 201, res.body);
    return res.json();
  };
  const move = (h: H, id: string, body: Record<string, unknown>) => {
    tick();
    return call('POST', `/staff/requests/${id}/transition`, h, body);
  };
  const auditCount = async (id: string) => (await app.deps.store.repo(C.auditLog).all({ entity_id: id })).length;

  before(async () => {
    app = await buildDemoApp({}, { clock });
    await reopenDokyu(app);
    call = caller(app);
    ben = await verifiedCitizen(app, { first: 'Bena', last: 'Tawadeno', mobile: '09171230001', barangay: 'Tawad' });
    perlita = bearer(await signIn(app, PERLITA));
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
    viewer = bearer(await signIn(app, staff('viewer')));
  });
  after(() => app.close());

  it('the queue is scoped by sub, barangay and item; filters accept barangay or barangay_id', async () => {
    const mine = await fileAsBen({
      service_key: CERT,
      form_fields: { purpose: 'For a scholarship application' },
      payment_method: 'GCash',
      attachments: [{ requirement: ID, file_id: await uploadAs(app, ben.h) }],
    });
    tick();
    const other = (
      await call(
        'POST',
        '/citizen/requests',
        perlita,
        await withRequiredFiles(app, perlita, {
          client_uuid: randomUUID(),
          service_key: 'dokyu_indigency',
          form_fields: { purpose: 'Medical Assistance' },
        }),
      )
    ).json();
    const t = (await call('GET', '/staff/requests?kind=dokyu', tawad1)).json();
    assert.deepEqual(
      t.items.map((r: { id: string }) => r.id),
      [mine.id],
      'Tawad staff do not see Matanglad',
    );
    assert.equal(t.items[0].stage, 0);
    assert.equal(t.items[0].paid, true);
    const all = (await call('GET', '/staff/requests?kind=dokyu', sa)).json();
    assert.deepEqual(
      all.items.map((r: { id: string }) => r.id),
      [mine.id, other.id],
      'oldest first',
    );
    const brgyId = (await app.deps.store.repo(C.barangays).findOne({ name: 'Matanglad' }))!.id;
    assert.deepEqual(
      (await call('GET', `/staff/requests?kind=dokyu&barangay_id=${brgyId}`, sa)).json().items.map((r: { id: string }) => r.id),
      [other.id],
    );
    assert.deepEqual(
      (await call('GET', '/staff/requests?kind=dokyu&barangay=Matanglad', sa)).json().items.map((r: { id: string }) => r.id),
      [other.id],
    );
    assert.equal((await call('GET', '/staff/requests?kind=dokyu&q=bena', sa)).json().total, 1);
    // mswdo2 holds no Dokyu at all since 25 Dec 2026, so the list is refused.
    assert.equal((await call('GET', '/staff/requests?kind=dokyu', mswdo2)).statusCode, 403);
    assert.equal((await call('GET', '/staff/requests?kind=tulong', tawad1)).json().error.code, 'NO_ACCESS');
    assert.equal((await call('GET', `/staff/requests/${other.id}`, tawad1)).json().error.code, 'OUT_OF_SCOPE');
    assert.equal((await call('GET', '/staff/requests?kind=dokyu', ben.h)).statusCode, 403);
  });

  it('walks a request through the workflow: illegal moves 409, missing actions 403, flags and resubmission', async () => {
    const req = (await call('GET', '/staff/requests?kind=dokyu', tawad1)).json().items[0];
    const id = req.id as string;
    let d = (await call('GET', `/staff/requests/${id}`, tawad1)).json();
    assert.deepEqual(
      d.steps.map((s: { to: string }) => s.to),
      ['Under Verification', 'Rejected'],
    );
    assert.deepEqual(d.missing_actions, ['Approve'], 'tawad1 holds View/Process/Release, not Approve');
    assert.deepEqual(
      d.requirements.map((r: { received: boolean }) => r.received),
      [false],
      'an attached file starts unticked: staff tick it after opening it (E2E 24 Dec 2026)',
    );

    const illegal = await move(tawad1, id, { to: 'Approved' });
    assert.equal(illegal.statusCode, 409);
    assert.equal(illegal.json().error.code, 'ILLEGAL_TRANSITION');
    assert.equal(
      (await move(viewer, id, { to: 'Under Verification' })).json().error.message,
      'Needs the Process action on Brgy Certification',
    );
    const before = await auditCount(id);
    const uv = await move(tawad1, id, { to: 'Under Verification' });
    assert.equal(uv.statusCode, 200, uv.body);
    assert.equal(uv.json().status, 'Under Verification');
    assert.equal(uv.json().history.at(-1).actor, 'Brgy. Tawad Staff 1');
    assert.equal(await auditCount(id), before + 1);
    const noApprove = await move(tawad1, id, { to: 'Approved' });
    assert.equal(noApprove.statusCode, 403);
    assert.equal(noApprove.json().error.message, 'Needs the Approve action on Brgy Certification');

    // Flag the ID: the resident is told, replaces it, and resubmits.
    assert.equal(
      (await move(tawad1, id, { to: 'Under Review', requirement: 'Birth certificate', reason: 'Blurry photo' })).json().error.code,
      'UNKNOWN_REQUIREMENT',
    );
    assert.equal((await move(tawad1, id, { to: 'Under Review', requirement: ID, reason: 'no' })).json().error.code, 'REASON_REQUIRED');
    const flagged = await move(tawad1, id, { to: 'Under Review', requirement: ID, reason: 'The photo is blurry.' });
    assert.equal(flagged.statusCode, 200, flagged.body);
    assert.equal(flagged.json().request.flaggedRequirements.length, 1);
    assert.equal(flagged.json().requirements[0].received, false);
    assert.equal(
      (await move(tawad1, id, { to: 'Under Review', requirement: ID, reason: 'Again blurry' })).json().error.code,
      'STEP_BLOCKED',
      'every requirement is already flagged',
    );
    assert.ok((await notesFor(app, ben.userId)).includes('request.flagged'));
    // INV-01: a reason that ends in a full stop reads as one sentence in the inbox (was "blurry.. Replace it").
    const flagNote = (await app.deps.store.repo(C.notifications).all({ user_id: ben.userId })).find((n) => n.kind === 'request.flagged')!;
    assert.match(flagNote.body, /The photo is blurry\. Replace it, then resubmit\.$/);
    const flagId = flagged.json().request.flaggedRequirements[0].id as string;
    assert.equal((await call('POST', `/citizen/requests/${id}/resubmit`, ben.h)).json().error.code, 'FLAGS_OPEN');
    const oldFile = flagged.json().request.attachments[0].id as string;
    tick();
    const rep = await call('POST', `/citizen/requests/${id}/requirements/${flagId}/replace`, ben.h, {
      file_id: await uploadAs(app, ben.h),
    });
    assert.equal(rep.statusCode, 200, rep.body);
    assert.equal(rep.json().status, 'Under Review', 'replacing is not resubmitting');
    assert.notEqual(rep.json().attachments[0].id, oldFile);
    assert.ok(rep.json().flaggedRequirements[0].resolvedAt);
    const stored = await app.deps.store.repo(C.requests).get(id);
    assert.equal(stored!.attachments[0]!.replaces_file_id, oldFile);
    tick();
    const resub = await call('POST', `/citizen/requests/${id}/resubmit`, ben.h);
    assert.equal(resub.json().status, 'Resubmitted');
    assert.equal(resub.json().statusHistory.at(-1).actor, 'Citizen');

    // Back to verification, approved by someone holding Approve, then released by Tawad.
    assert.equal((await move(tawad1, id, { to: 'Under Verification' })).statusCode, 200);
    await tickAll(app, tawad1, id);
    const ap = await move(sa, id, { to: 'Approved', remarks: 'All in order' });
    assert.equal(ap.statusCode, 200, ap.body);
    const mr = await move(tawad1, id, { to: 'Mark to Release' });
    assert.equal(mr.statusCode, 200, mr.body);
    assert.equal(mr.json().stage, 3);
    const code = (await call('GET', `/citizen/requests/${id}`, ben.h)).json().claim_code as string;
    const rel = await move(tawad1, id, { to: 'Released', released_to: 'Bena Tawadeno', claim_code: code });
    assert.equal(rel.statusCode, 200, rel.body);
    d = rel.json();
    assert.equal(d.status, 'Released');
    assert.deepEqual(d.steps, []);
    assert.deepEqual(
      d.history.map((h: { status: string }) => h.status),
      ['Submitted', 'Under Verification', 'Under Review', 'Resubmitted', 'Under Verification', 'Approved', 'Mark to Release', 'Released'],
    );
    const kinds = await notesFor(app, ben.userId);
    for (const k of ['request.under_verification', 'request.approved', 'request.ready', 'request.released'])
      assert.ok(kinds.includes(k), k);
    assert.equal((await move(sa, id, { to: 'Rejected', reason: 'Too late to reject this' })).json().error.code, 'ILLEGAL_TRANSITION');
  });

  it('rejecting needs a reason and sets guidance; stale versions are refused', async () => {
    const r = await fileAsBen({ service_key: 'dokyu_indigency', form_fields: { purpose: 'Financial Assistance' } });
    assert.equal((await move(sa, r.id, { to: 'Rejected', reason: 'short' })).json().error.code, 'REASON_REQUIRED');
    assert.equal((await move(sa, r.id, { to: 'Under Verification', version: r.version + 5 })).json().error.code, 'VERSION_CONFLICT'); // v1.1.5: was STALE (details.legacy_code)
    const rej = await move(sa, r.id, { to: 'Rejected', reason: 'You are not a resident of this barangay.' });
    assert.equal(rej.statusCode, 200, rej.body);
    // BE-11: a Dokyu request is a "request" (Tulong keeps "application", below).
    assert.equal(
      rej.json().request.rejectionGuidance,
      `Submit a new ${rej.json().type_name as string} request.`,
      'default guidance (portal)',
    );
    assert.equal(rej.json().request.adminRemarks, 'You are not a resident of this barangay.');
    const row = await app.deps.store.repo(C.requests).get(r.id);
    assert.ok(row!.rejected_at && row!.closed_at);
    assert.ok((await notesFor(app, ben.userId)).includes('request.rejected'));
  });

  it('approval waits for every requirement to be ticked; Tulong is worked by the municipal office', async () => {
    const t = await fileAsBen({ service_key: 'tulong_medical' });
    const list = (await call('GET', '/staff/requests?kind=tulong', mswdo2)).json();
    assert.deepEqual(
      list.items.map((r: { id: string }) => r.id),
      [t.id],
    );
    assert.equal(list.items[0].can_work, true);
    assert.equal((await move(mswdo2, t.id, { to: 'Under Verification' })).statusCode, 200);
    // BE-11: the app attaches every mandatory file, and attached ones start ticked; staff untick one they did not accept.
    const first = (await call('GET', `/staff/requests/${t.id}`, mswdo2)).json().requirements[0].label as string;
    assert.equal(
      (await call('POST', `/staff/requests/${t.id}/requirements`, mswdo2, { requirement: first, received: false })).statusCode,
      200,
    );
    const blocked = await move(mswdo2, t.id, { to: 'Approved' });
    assert.equal(blocked.statusCode, 409);
    assert.equal(blocked.json().error.message, 'Tick every mandatory requirement as received first.');
    const def = (await call('GET', `/staff/requests/${t.id}`, mswdo2)).json();
    for (const r of def.requirements) {
      tick();
      const res = await call('POST', `/staff/requests/${t.id}/requirements`, mswdo2, { requirement: r.label, received: true });
      assert.equal(res.statusCode, 200, res.body);
    }
    assert.equal(
      (await call('POST', `/staff/requests/${t.id}/requirements`, mswdo2, { requirement: 'Nope', received: true })).json().error.code,
      'UNKNOWN_REQUIREMENT',
    );
    const ok = await move(mswdo2, t.id, { to: 'Approved' });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().request.receipt, null, 'Tulong has no receipt');
  });

  it('claim and unclaim: one owner at a time; the Super Admin can take it over', async () => {
    const r = await fileAsBen({ service_key: CERT, form_fields: { purpose: 'Bank account opening' }, payment_method: 'Maya' });
    const c = await call('POST', `/staff/requests/${r.id}/claim`, tawad1, {});
    assert.equal(c.statusCode, 200, c.body);
    assert.equal(c.json().claimed_by_name, 'Brgy. Tawad Staff 1');
    // Also the request tawad1 started verifying above (Start verification claims it, E2E 24 Dec 2026).
    assert.ok((await call('GET', '/staff/requests?kind=dokyu&mine=true', tawad1)).json().items.some((x: { id: string }) => x.id === r.id));
    assert.equal((await call('POST', `/staff/requests/${r.id}/claim`, sa, {})).json().error.code, 'ALREADY_CLAIMED');
    assert.equal((await call('POST', `/staff/requests/${r.id}/claim`, viewer, {})).json().error.code, 'MISSING_ACTION');
    // E2E 24 Dec 2026, bug 6: without Process the portal must not offer Claim it, so can_work says no.
    assert.equal((await call('GET', `/staff/requests/${r.id}`, viewer)).json().can_work, false);
    assert.equal((await call('GET', `/staff/requests/${r.id}`, tawad1)).json().can_work, true);
    const forced = await call('POST', `/staff/requests/${r.id}/claim`, sa, { force: true });
    assert.equal(forced.json().claimed_by_name, 'Super Admin');
    assert.equal((await call('POST', `/staff/requests/${r.id}/unclaim`, tawad1, {})).json().error.code, 'ALREADY_CLAIMED');
    assert.equal((await call('POST', `/staff/requests/${r.id}/unclaim`, sa, {})).json().claimed_by_name, null);
  });

  it('walk-ins: verified residents in my barangays, Process on the item, payment at the counter', async () => {
    const body = { resident_id: ben.residentNo, service_key: CERT, form_fields: { purpose: 'Employment requirement' }, received: [ID] };
    tick();
    const w = await call('POST', '/staff/requests/walk-in', tawad1, body);
    assert.equal(w.statusCode, 201, w.body);
    const d = w.json();
    assert.equal(d.source, 'Barangay Encoder');
    assert.equal(d.request.statusHistory[0].actor, 'Brgy. Tawad Staff 1');
    assert.equal(d.request.statusHistory[0].remarks, 'Filed at the counter for a walk-in resident.');
    assert.equal(d.paid, false);
    const row = await app.deps.store.repo(C.requests).get(d.id);
    assert.equal(row!.client_uuid, null);
    assert.equal(row!.applicant_user_id, ben.userId);
    assert.ok(row!.encoded_by_user_id);
    assert.ok(
      (await call('GET', '/citizen/requests', ben.h)).json().items.some((x: { id: string }) => x.id === d.id),
      'the resident sees it in the app',
    );

    // Walk it to Approved, then Mark to Release waits for the payment.
    assert.equal((await move(tawad1, d.id, { to: 'Under Verification' })).statusCode, 200);
    assert.equal((await move(sa, d.id, { to: 'Approved' })).statusCode, 200);
    assert.equal((await move(tawad1, d.id, { to: 'Mark to Release' })).json().error.message, 'Record the payment first.');
    assert.equal((await call('POST', `/staff/requests/${d.id}/fee`, tawad1, { amount: 75 })).json().error.code, 'FEE_FIXED');
    tick();
    // v1.1.6: the Barangay Secretary files and works it; the Barangay Treasurer takes the money.
    assert.equal(
      (await call('POST', `/staff/requests/${d.id}/payment`, tawad1, { method: 'Onsite' })).json().error.code,
      'CASHIER_ROLE_REQUIRED',
    );
    const tawadTreasurer = bearer(await signIn(app, staff('tawadtreas')));
    const paid = await call('POST', `/staff/requests/${d.id}/payment`, tawadTreasurer, { method: 'Onsite' });
    assert.equal(paid.statusCode, 200, paid.body);
    assert.match(paid.json().payment.reference, /^PAY-2026-\d{4}$/);
    assert.equal(paid.json().request.receipt.type, 'onsite');
    assert.equal(
      (await call('POST', `/staff/requests/${d.id}/payment`, tawadTreasurer, { method: 'Onsite' })).json().error.code,
      'ALREADY_PAID',
    );
    assert.equal((await move(tawad1, d.id, { to: 'Mark to Release' })).statusCode, 200);

    // Paid on the spot; files the encoder uploaded join the resident's record.
    tick();
    const file = await uploadAs(app, sa);
    // v1.1.6: taking the money at filing is the cashier's; the Super Admin files this one.
    assert.equal(
      (await call('POST', '/staff/requests/walk-in', tawad1, { ...body, pay_now: 'GCash' })).json().error.code,
      'CASHIER_ROLE_REQUIRED',
    );
    const now = await call('POST', '/staff/requests/walk-in', sa, {
      ...body,
      pay_now: 'GCash',
      attachments: [{ requirement: ID, file_id: file }],
    });
    assert.equal(now.statusCode, 201, now.body);
    assert.equal(now.json().paid, true);
    const f = await app.deps.store.repo(C.files).get(file);
    assert.equal(f!.subject_user_id, ben.userId);
    assert.equal(f!.barangay, 'Tawad');

    assert.equal(
      (await call('POST', '/staff/requests/walk-in', tawad1, { ...body, resident_id: 'MM-RES-2024-9002' })).json().error.code,
      'OUT_OF_SCOPE',
    );
    assert.equal(
      (await call('POST', '/staff/requests/walk-in', sa, { ...body, resident_id: 'MM-RES-2024-9001' })).json().error.code,
      'RESIDENT_NOT_VERIFIED',
    );
    assert.equal(
      (await call('POST', '/staff/requests/walk-in', tawad1, { ...body, service_key: 'tulong_medical' })).json().error.code,
      'NO_ACCESS',
    );
    assert.equal((await call('POST', '/staff/requests/walk-in', viewer, body)).json().error.code, 'MISSING_ACTION');
    assert.equal((await call('POST', '/staff/requests/walk-in', tawad1, { ...body, form_fields: {} })).json().error.code, 'FORM_INVALID');
  });

  it('a variable fee is assessed per request before it can be paid', async () => {
    const cedula = await fileAsBen({ service_key: 'dokyu_cedula', payment_method: 'Onsite' });
    assert.equal(cedula.receipt, null, 'no receipt until the office sets the amount');
    let d = (await call('GET', `/staff/requests/${cedula.id}`, sa)).json();
    assert.equal(d.payment.needs_fee, true);
    assert.equal((await call('POST', `/staff/requests/${cedula.id}/payment`, sa, { method: 'Onsite' })).json().error.code, 'FEE_NOT_SET');
    d = (await call('POST', `/staff/requests/${cedula.id}/fee`, sa, { amount: 1250 })).json();
    assert.equal(d.payment.fee, '₱1,250.00');
    assert.equal(d.payment.needs_fee, false);
    d = (await call('POST', `/staff/requests/${cedula.id}/payment`, sa, { method: 'GCash' })).json();
    assert.equal(d.request.receipt.amount, '₱1,250.00');
    assert.equal((await call('POST', `/staff/requests/${cedula.id}/fee`, sa, { amount: 10 })).json().error.code, 'ALREADY_PAID');
  });
});
