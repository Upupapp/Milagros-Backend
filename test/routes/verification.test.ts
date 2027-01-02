import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { NICANOR, bearer, buildDemoApp, multipart, signIn } from '../helpers.ts';

const staff = (id: string) => `${id}@milagros-admin.test`;
type H = Record<string, string>;
const ALL = { details: true, id_photo: true, id_matches: true, face: true, residency: true, no_duplicate: true };

describe('registration verification (Sprint 9)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let ana: H;
  let anaUserId: string;
  let sa: H;
  let tawad1: H;
  let firstId: string;
  const call = (method: string, url: string, headers: H, payload?: unknown) =>
    app.inject({
      method: method as 'GET',
      url: `/api/v1${url}`,
      headers,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  async function upload(h: H, purpose: string) {
    const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#c93' } })
      .png()
      .toBuffer();
    const mp = multipart({ purpose }, { data: png, contentType: 'image/png' });
    const res = await app.inject({ method: 'POST', url: '/api/v1/files', headers: { ...h, ...mp.headers }, payload: mp.payload });
    assert.equal(res.statusCode, 201, res.body);
    return res.json().id as string;
  }
  async function notes(userId: string) {
    await app.deps.background.drain();
    return (await app.deps.store.repo(C.notifications).all({ user_id: userId })).map((n) => n.kind);
  }
  const submit = async (h: H) =>
    call('POST', '/citizen/verification', h, {
      id_type: 'PhilSys',
      id_scan_file_id: await upload(h, 'id_scan'),
      selfie_file_id: await upload(h, 'selfie'),
      terms_accepted: true,
    });

  before(async () => {
    app = await buildDemoApp({}, { clock });
    const reg = await call(
      'POST',
      '/citizen/register',
      {},
      {
        first_name: 'Ana',
        last_name: 'Prueba',
        birthdate: '1990-01-01',
        sex: 'Female',
        mobile: '09171234560',
        email: 'ana.prueba@example.com',
        barangay: 'Tawad',
        password: 'Sample-Pass1',
        terms_accepted: true,
      },
    );
    assert.equal(reg.statusCode, 201, reg.body);
    ana = bearer(await signIn(app, 'ana.prueba@example.com', 'Sample-Pass1'));
    anaUserId = (await call('GET', '/auth/me', ana)).json().user.id;
    clock.advance(60_000); // Ana submits after the seeded submissions
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
  });
  after(() => app.close());

  it('a new account starts Unverified and may submit; Dokyu/Tulong stay closed', async () => {
    const v = (await call('GET', '/citizen/verification', ana)).json();
    assert.equal(v.status, 'Unverified');
    assert.equal(v.can_submit, true);
    assert.equal(v.next_status, 'Pending Review');
    assert.equal(v.capabilities.dokyu, false);
    assert.equal(v.capabilities.sakuna_incident, true);
    assert.deepEqual(v.id_types, ['PhilSys', "Driver's license", 'UMID']);
  });

  it('submits ID + selfie → Pending Review; a second submission while open → 409; wrong purpose → 400', async () => {
    const selfie = await upload(ana, 'selfie');
    const wrong = await call('POST', '/citizen/verification', ana, {
      id_type: 'UMID',
      id_scan_file_id: selfie,
      selfie_file_id: selfie,
      terms_accepted: true,
    });
    assert.equal(wrong.statusCode, 400);
    assert.equal(wrong.json().error.code, 'FILE_INVALID');
    assert.equal(
      (
        await call('POST', '/citizen/verification', ana, {
          id_type: 'Passport',
          id_scan_file_id: selfie,
          selfie_file_id: selfie,
          terms_accepted: true,
        })
      ).statusCode,
      400,
    );

    const res = await submit(ana);
    assert.equal(res.statusCode, 201, res.body);
    const v = res.json();
    assert.equal(v.status, 'Pending Review');
    assert.equal(v.current.attempt, 1);
    assert.equal(v.can_submit, false);
    assert.equal(v.waiting_days, 0);
    firstId = v.current.id;
    const again = await submit(ana);
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().error.code, 'VERIFICATION_OPEN');
    assert.ok((await notes(anaUserId)).includes('verification.submitted'));
    // The ID photo is readable by the barangay's verifier.
    assert.equal((await call('GET', `/files/${v.current.id_scan_file_id}`, tawad1)).statusCode, 200);
  });

  it("the queue is scoped to the staff member's barangays and oldest first", async () => {
    const mine = (await call('GET', '/staff/verification-queue', tawad1)).json();
    // v1.1.1 seeds two pending Tawad residents (portal E2E); Ana submitted last.
    assert.deepEqual(mine.items.map((r: { name: string }) => r.name).sort(), ['Ana Prueba', 'Danilo Villanueva', 'Jocelyn Ramos']);
    assert.ok(mine.items.every((r: { barangay: string }) => r.barangay === 'Tawad'));
    assert.equal(mine.items.at(-1).name, 'Ana Prueba');
    assert.equal(mine.items.at(-1).can_review, true);
    const all = (await call('GET', '/staff/verification-queue', sa)).json();
    assert.equal(all.total, 7);
    assert.equal(all.items.at(-1).name, 'Ana Prueba', 'newest last');
    assert.ok(
      all.items.some(
        (r: { resident_no: string; id_type: string }) => r.resident_no === 'MM-RES-2024-9001' && r.id_type === "Driver's license",
      ),
    );
    const filtered = (await call('GET', '/staff/verification-queue?barangay=Jamorawon', sa)).json();
    assert.deepEqual(
      filtered.items.map((r: { resident_no: string }) => r.resident_no),
      ['MM-RES-2024-9001'],
    );
    // 2 Jan 2027: a name is found by any of its words, in any order; the resident number still works as typed.
    for (const [q, names] of [
      ['Prueba Ana', ['Ana Prueba']],
      ['Prueba, Ana', ['Ana Prueba']],
      [mine.items.at(-1).resident_no.toLowerCase(), ['Ana Prueba']],
      ['Prueba Danilo', []],
    ] as [string, string[]][]) {
      const found = (await call('GET', '/staff/verification-queue?q=' + encodeURIComponent(q), tawad1)).json();
      assert.deepEqual(
        found.items.map((r: { name: string }) => r.name),
        names,
        q,
      );
    }
    const approved = (await call('GET', '/staff/verification-queue?status=Approved', sa)).json();
    assert.deepEqual(approved.items.map((r: { resident_no: string }) => r.resident_no).sort(), [
      'MM-RES-2024-9002',
      'MM-RES-2024-9101',
      'MM-RES-2024-9103',
      'MM-RES-2024-9111',
      'MM-RES-2024-9113',
    ]);
    // No Verification queue sub → 403; citizens → 403 STAFF_ONLY.
    assert.equal(
      (await call('GET', '/staff/verification-queue', bearer(await signIn(app, staff('mswdo2'))))).json().error.code,
      'NO_ACCESS',
    );
    assert.equal((await call('GET', '/staff/verification-queue', ana)).json().error.code, 'STAFF_ONLY');
  });

  it('the review page carries the six checks, the standard reasons and the history', async () => {
    const d = (await call('GET', `/staff/verification/${firstId}`, tawad1)).json();
    assert.equal(d.checks.length, 6);
    assert.equal(d.rejections[0].reason, 'Valid ID photo is unclear or cropped.');
    assert.equal(d.resident.name, 'Ana Prueba');
    assert.equal(d.history.length, 1);
    const nic = (await call('GET', '/staff/verification-queue?barangay=Jamorawon', sa)).json().items[0];
    assert.equal((await call('GET', `/staff/verification/${nic.id}`, tawad1)).json().error.code, 'OUT_OF_SCOPE');
    assert.equal(
      (await call('POST', `/staff/verification/${nic.id}/decision`, tawad1, { decision: 'approve', checks: ALL })).json().error.code,
      'OUT_OF_SCOPE',
    );
  });

  it('approve needs all six checks; reject needs a reason and fixes; the viewer lacks Verify', async () => {
    const five = await call('POST', `/staff/verification/${firstId}/decision`, tawad1, {
      decision: 'approve',
      checks: { ...ALL, no_duplicate: false },
    });
    assert.equal(five.statusCode, 422);
    assert.equal(five.json().error.code, 'CHECKS_INCOMPLETE');
    assert.deepEqual(five.json().error.details.missing, ['no_duplicate']);
    assert.equal(
      (await call('POST', `/staff/verification/${firstId}/decision`, tawad1, { decision: 'reject', reason: '', fixes: 'x' })).statusCode,
      400,
    );
    const viewer = await call('POST', `/staff/verification/${firstId}/decision`, bearer(await signIn(app, staff('viewer'))), {
      decision: 'approve',
      checks: ALL,
    });
    assert.equal(viewer.statusCode, 403);
    assert.equal(viewer.json().error.message, 'Needs the Verify action on Verification queue');
  });

  it('reject → Rejected with the reason shown in the app; resubmit → Resubmitted; approve → Verified and capabilities flip', async () => {
    const rej = await call('POST', `/staff/verification/${firstId}/decision`, tawad1, {
      decision: 'reject',
      reason: 'Valid ID photo is unclear or cropped.',
      fixes: 'Retake a sharp front photo.',
      checks: { details: true },
    });
    assert.equal(rej.statusCode, 200, rej.body);
    assert.equal(rej.json().resident.status, 'Rejected');
    assert.equal(rej.json().submission.checks.details, true);
    assert.equal(rej.json().submission.checks.face, false);
    assert.equal(
      (await call('POST', `/staff/verification/${firstId}/decision`, tawad1, { decision: 'approve', checks: ALL })).json().error.code,
      'NOT_OPEN',
    );
    // E2E 10 Dec 2026: the same rejection sent again by the same person answers with the recorded one and adds nothing;
    // a different reason, or someone else, still gets NOT_OPEN.
    const audits = async () => (await app.deps.store.repo(C.auditLog).all({ entity_id: firstId })).length;
    const auditsBefore = await audits();
    const again = await call('POST', `/staff/verification/${firstId}/decision`, tawad1, {
      decision: 'reject',
      reason: 'Valid ID photo is unclear or cropped.',
      fixes: 'Retake a sharp front photo.',
      checks: { details: true },
    });
    assert.equal(again.statusCode, 200, again.body);
    assert.equal(again.json().submission.decided_at, rej.json().submission.decided_at);
    assert.equal(await audits(), auditsBefore);
    const other = { decision: 'reject', reason: 'Selfie does not match the ID.', fixes: 'Retake the selfie.' };
    assert.equal((await call('POST', `/staff/verification/${firstId}/decision`, tawad1, other)).json().error.code, 'NOT_OPEN');
    const sameBySa = { decision: 'reject', reason: 'Valid ID photo is unclear or cropped.', fixes: 'Retake a sharp front photo.' };
    assert.equal((await call('POST', `/staff/verification/${firstId}/decision`, sa, sameBySa)).json().error.code, 'NOT_OPEN');
    const v = (await call('GET', '/citizen/verification', ana)).json();
    assert.equal(v.status, 'Rejected');
    assert.equal(v.rejection.reason, 'Valid ID photo is unclear or cropped.');
    assert.equal(v.rejection.fixes, 'Retake a sharp front photo.');
    assert.equal(v.can_submit, true);
    assert.equal(v.next_status, 'Resubmitted');
    assert.ok((await notes(anaUserId)).includes('verification.rejected'));

    const re = await submit(ana);
    assert.equal(re.statusCode, 201, re.body);
    assert.equal(re.json().status, 'Resubmitted');
    assert.equal(re.json().current.attempt, 2);
    assert.equal(re.json().rejection, null);
    const queued = (await call('GET', '/staff/verification-queue', tawad1))
      .json()
      .items.filter((r: { name: string }) => r.name === 'Ana Prueba');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].status, 'Resubmitted');

    const ok = await call('POST', `/staff/verification/${queued[0].id}/decision`, tawad1, { decision: 'approve', checks: ALL });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().resident.status, 'Verified');
    assert.equal(ok.json().submission.decided_by, 'Brgy. Tawad Staff 1');
    // E2E 10 Dec 2026: a second identical Approve (double click, lost reply) is the recorded approval, not 409.
    const twice = await call('POST', `/staff/verification/${queued[0].id}/decision`, tawad1, { decision: 'approve', checks: ALL });
    assert.equal(twice.statusCode, 200, twice.body);
    assert.equal(twice.json().resident.status, 'Verified');
    assert.equal(twice.json().submission.decided_at, ok.json().submission.decided_at);
    // E2E 10 Dec 2026: the rejected first attempt is history once a later one exists; each row says which is current.
    const rows = (await call('GET', '/staff/verification-queue?status=all', tawad1))
      .json()
      .items.filter((r: { name: string }) => r.name === 'Ana Prueba');
    const byAttempt = new Map(rows.map((r: { attempt: number }) => [r.attempt, r]));
    assert.deepEqual(
      [1, 2].map((n) => {
        const r = byAttempt.get(n) as { latest_attempt: boolean; latest_verification_status: string };
        return [r.latest_attempt, r.latest_verification_status];
      }),
      [
        [false, 'Approved'],
        [true, 'Approved'],
      ],
    );
    const me = (await call('GET', '/auth/me', ana)).json();
    assert.equal(me.status, 'Approved');
    assert.equal(me.access_level, 'Verified');
    assert.equal(me.capabilities.dokyu, true);
    assert.equal(me.capabilities.tulong, true);
    assert.ok((await notes(anaUserId)).includes('verification.approved'));
    assert.equal((await submit(ana)).json().error.code, 'ALREADY_VERIFIED');
    // The resident's own sending is written down in the background: wait for it, or this depends on how busy the PC is.
    await app.deps.background.drain();
    const audit = await app.deps.store.repo(C.auditLog).all({ entity_id: queued[0].id });
    // The resident's own second attempt, then the decision on it (never the first attempt's line).
    assert.deepEqual(audit.map((a) => a.action).sort(), ['verification.approve', 'verification_submission.submit']);
  });

  it('revoking a verification makes the resident unverified with the reason, and they may submit again', async () => {
    const acct = await app.deps.store.repo(C.residentAccounts).findOne({ user_id: anaUserId });
    assert.equal((await call('POST', `/staff/residents/${acct!.id}/verification/revoke`, tawad1, { reason: 'short' })).statusCode, 400);
    const approvedRow = (await app.deps.store.repo(C.verificationSubmissions).all({ account_id: acct!.id })).find(
      (s) => s.status === 'Approved',
    )!;
    clock.advance(3_600_000);
    const res = await call('POST', `/staff/residents/${acct!.resident_no}/verification/revoke`, sa, {
      reason: 'Verified by mistake: wrong barangay.',
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().submission.status, 'Revoked');
    // E2E 11 Dec 2026: the revocation is recorded beside the approval, not over it.
    const revokedAt = clock.now().toISOString();
    const both = (s: Record<string, unknown>) => [
      s.id,
      s.decided_at,
      s.decided_by,
      s.revoked_at,
      s.rejection && (s.rejection as { when: string }).when,
    ];
    const expected = [approvedRow.id, approvedRow.decided_at, approvedRow.decided_by_name, revokedAt, revokedAt];
    assert.deepEqual(both(res.json().submission), expected);
    assert.ok(approvedRow.decided_at! < revokedAt && approvedRow.decided_by_name);
    const revoker = res.json().submission.revoked_by;
    assert.ok(revoker && revoker !== approvedRow.decided_by_name, 'the revoker, not the approver');
    const stored = await app.deps.store.repo(C.verificationSubmissions).require(approvedRow.id);
    assert.equal(stored.decided_by_user_id, approvedRow.decided_by_user_id);
    assert.ok(stored.revoked_by_user_id && stored.revoked_by_user_id !== stored.decided_by_user_id);
    // E2E 10 Dec 2026: the account keeps the canonical Rejected (the app's label; "Revoked" is not one), and the staff
    // resident views say the verification was revoked, as the queue's Revoked filter does.
    assert.equal(res.json().resident.status, 'Rejected');
    const detail = (await call('GET', `/staff/residents/${acct!.id}`, sa)).json();
    assert.equal(detail.status, 'Rejected');
    assert.equal(detail.latest_verification_status, 'Revoked');
    assert.equal(detail.info_requested, false);
    const latest = (await call('GET', `/staff/verification/${detail.latest_verification_id}`, sa)).json();
    assert.equal(latest.submission.status, 'Revoked');
    assert.deepEqual(both(latest.submission), expected);
    assert.deepEqual(both(latest.history.find((h: { id: string }) => h.id === approvedRow.id)), expected, 'the history keeps both');
    const rows = (await call('GET', `/staff/residents?q=${encodeURIComponent(acct!.resident_no)}`, sa)).json().items;
    assert.equal(rows.find((r: { id: string }) => r.id === acct!.id)?.latest_verification_status, 'Revoked');
    const people = await call('GET', `/staff/registry/people?q=${encodeURIComponent(acct!.last_name)}`, sa);
    assert.equal(people.statusCode, 200, people.body);
    assert.equal(
      people.json().items.find((r: { account_id: string | null }) => r.account_id === acct!.id)?.latest_verification_status,
      'Revoked',
    );
    const revoked = (await call('GET', '/staff/verification-queue?status=Revoked', sa)).json().items;
    assert.ok(revoked.some((r: { resident_id: string }) => r.resident_id === acct!.id));
    const v = (await call('GET', '/citizen/verification', ana)).json();
    assert.equal(v.access_level, 'Unverified');
    assert.equal(v.rejection.reason, 'Verification revoked: Verified by mistake: wrong barangay.');
    assert.equal(v.rejection.when, revokedAt);
    assert.deepEqual(both(v.current), expected, "the resident's own view keeps the approval too");
    assert.equal(v.current.revoked_by, revoker);
    assert.equal(v.can_submit, true);
    assert.equal(
      (await call('POST', `/staff/residents/${acct!.id}/verification/revoke`, tawad1, { reason: 'Verified by mistake again.' })).json()
        .error.code,
      'NOT_VERIFIED',
    );
    assert.ok((await notes(anaUserId)).includes('verification.revoked'));
    // Revoked before 11 Dec 2026: decided_* hold the revocation, so they read as revoked_*, with no approval on record.
    await app.deps.store.repo(C.verificationSubmissions).update(approvedRow.id, {
      decided_at: revokedAt,
      decided_by_name: revoker,
      revoked_at: null,
      revoked_by_user_id: null,
      revoked_by_name: null,
    });
    const older = (await call('GET', `/staff/verification/${approvedRow.id}`, sa)).json().submission;
    assert.deepEqual(
      [older.decided_at, older.decided_by, older.revoked_at, older.revoked_by, older.rejection.when],
      [null, null, revokedAt, revoker, revokedAt],
    );
  });

  it('a confirmed duplicate (blocked) cannot be verified or submit', async () => {
    const dup = await app.deps.store.repo(C.residentAccounts).findOne({ resident_no: 'MM-RES-2024-9002-DUP' });
    await app.deps.store.repo(C.residentAccounts).update(dup!.id, { blocked: true });
    const sub = await app.deps.store.repo(C.verificationSubmissions).findOne({ account_id: dup!.id });
    assert.equal(
      (await call('POST', `/staff/verification/${sub!.id}/decision`, sa, { decision: 'approve', checks: ALL })).json().error.code,
      'VERIFICATION_BLOCKED',
    );
    // desk-X05 (25 Dec 2026): it is still on record, but no longer listed as waiting.
    const row = (await call('GET', '/staff/verification-queue?barangay=Matanglad&status=all', sa))
      .json()
      .items.find((x: { id: string }) => x.id === sub!.id);
    assert.equal(row.can_review, false);
    const open = (await call('GET', '/staff/verification-queue?barangay=Matanglad', sa)).json();
    assert.ok(!open.items.some((x: { id: string }) => x.id === sub!.id));
  });

  it("a transfer moves an open verification to the new barangay's queue", async () => {
    const res = await call('POST', '/staff/residents/MM-RES-2024-9001/transfer', sa, { barangay: 'Tawad', reason: 'Moved to Tawad' });
    assert.equal(res.statusCode, 200, res.body);
    const mine = (await call('GET', '/staff/verification-queue', tawad1)).json();
    assert.ok(mine.items.some((r: { resident_no: string }) => r.resident_no === 'MM-RES-2024-9001'));
    const nic = bearer(await signIn(app, NICANOR));
    const v = (await call('GET', '/citizen/verification', nic)).json();
    assert.equal(v.status, 'Pending Review');
    assert.equal(v.current.source, 'seed');
    assert.equal((await submit(nic)).json().error.code, 'VERIFICATION_OPEN');
  });
});
