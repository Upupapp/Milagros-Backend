import assert from 'node:assert/strict';
import { it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStore } from '../../src/adapters/data/file/file-store.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { randomIdGen } from '../../src/ports/idgen.ts';
import { C, VERIFY_CHECK_KEYS } from '../../src/data/collections.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, uploadAs } from '../request-helpers.ts';

it('separate normal synthetic verification and Food AICS submit/review/readback with minimum local staff grant', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'milagros-food-')),
    clock = new ManualClock('2026-11-02T00:00:00Z'),
    store = FileStore.open(dir, clock, randomIdGen),
    app = await buildDemoApp({}, { store, clock });
  let closed = false;
  try {
    const call = caller(app),
      sa = bearer(await signIn(app, staff('sa'))),
      reviewer = bearer(await signIn(app, staff('viewer')));
    const assignment = await call('PUT', '/staff/users/viewer/grants', sa, {
      scope: ['Tawad'],
      tabs: {
        residents: { subs: ['verification-queue'], items: { 'Verification queue': ['View', 'Verify'] } },
        tulong: { subs: ['applications'], items: { 'Food AICS': ['View', 'Process'] } },
      },
    });
    assert.equal(assignment.statusCode, 200, assignment.body);
    // Existing normal local administrator grants explicit narrow reviewer rights; no direct status flip.
    const applicant = {
      first_name: 'Synthetic',
      last_name: 'FoodApplicant',
      birthdate: '1990-01-01',
      sex: 'Female',
      mobile: '09900001581',
      email: 'synthetic.food.applicant@example.test',
      barangay: 'Tawad',
      password: 'Synthetic-Pass1',
      terms_accepted: true,
    };
    const registration = await call('POST', '/citizen/register', {}, applicant);
    assert.equal(registration.statusCode, 201, registration.body);
    const h = bearer(await signIn(app, applicant.email, applicant.password)),
      me = (await call('GET', '/auth/me', h)).json(),
      accountId = me.account.id;
    const frozen = {
      client_uuid: randomUUID(),
      service_key: 'tulong_food',
      service_version: 1,
      purpose: 'Synthetic staging intake for review only',
      form_fields: {},
      attachments: [] as { requirement: string; file_id: string }[],
    };
    const denied = await call('POST', '/citizen/requests', h, frozen);
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.json().error.code, 'VERIFICATION_REQUIRED');
    assert.equal(await store.repo(C.requests).count({ applicant_account_id: accountId }), 0);
    const submitted = await call('POST', '/citizen/verification', h, {
      id_type: 'PhilSys',
      id_scan_file_id: await uploadAs(app, h, 'id_scan'),
      selfie_file_id: await uploadAs(app, h, 'selfie'),
      terms_accepted: true,
    });
    assert.equal(submitted.statusCode, 201, submitted.body);
    const verification = (await store.repo(C.verificationSubmissions).findOne({ account_id: accountId }))!;
    assert.equal((await call('GET', `/staff/verification/${verification.id}`, reviewer)).statusCode, 200);
    const checks = Object.fromEntries(VERIFY_CHECK_KEYS.map((key) => [key, true]));
    const approval = await call('POST', `/staff/verification/${verification.id}/decision`, reviewer, { decision: 'approve', checks });
    assert.equal(approval.statusCode, 200, approval.body);
    assert.equal((await store.repo(C.residentAccounts).require(accountId)).status, 'Approved');
    const catalogue = (await call('GET', '/catalog/tulong_food')).json();
    assert.equal(catalogue.payment.required, false);
    assert.equal(catalogue.version, 1);
    assert.equal(catalogue.handledBy, 'lgu');
    assert.equal(catalogue.requirements.length, 2);
    for (const requirement of catalogue.requirements)
      frozen.attachments.push({ requirement, file_id: await uploadAs(app, h, 'requirement') });
    const othersBefore = await store.repo(C.residentAccounts).all({});
    const baseline = await Promise.all([
      store.repo(C.payments).all({}),
      store.repo(C.families).all({}),
      store.repo(C.households).all({}),
      store.repo(C.preparednessChecklists).all({}),
      store.repo(C.vulnerability).all({}),
      store.repo(C.problemReports).all({}),
      store.repo(C.problemReplies).all({}),
    ]);
    const created = await call('POST', '/citizen/requests', h, frozen);
    assert.equal(created.statusCode, 201, created.body);
    const b = created.json();
    assert.equal(b.status, 'Submitted');
    assert.match(b.referenceNumber, /^TUL-2026-/);
    assert.equal(b.requiresPayment, false);
    assert.equal(b.receipt, null);
    assert.equal(b.attachments.length, 2);
    // Simulated caller loses/does not adopt the first201, then explicitly resumes exact frozen attempt.
    const committedSnapshot = await Promise.all([
      store.repo(C.requests).all({}),
      store.repo(C.outboxEvents).all({}),
      store.repo(C.referenceSequences).all({}),
      store.repo(C.files).all({}),
    ]);
    const recovered = await call('POST', '/citizen/requests', h, frozen);
    assert.equal(recovered.statusCode, 200);
    assert.deepEqual(recovered.json(), b);
    assert.deepEqual(
      await Promise.all([
        store.repo(C.requests).all({}),
        store.repo(C.outboxEvents).all({}),
        store.repo(C.referenceSequences).all({}),
        store.repo(C.files).all({}),
      ]),
      committedSnapshot,
    );
    const same = await call('POST', '/citizen/requests', h, { ...frozen, purpose: 'Changed body with same key returns original' });
    assert.equal(same.statusCode, 200);
    assert.equal(same.json().id, b.id);
    assert.equal(same.json().purpose, frozen.purpose);
    assert.equal(await store.repo(C.requests).count({ applicant_account_id: accountId }), 1);
    const detail = await call('GET', `/staff/requests/${b.id}`, reviewer);
    assert.equal(detail.statusCode, 200, detail.body);
    const row = await store.repo(C.requests).require(b.id);
    assert.equal(row.status, 'Submitted');
    const transition = await call('POST', `/staff/requests/${b.id}/transition`, reviewer, {
      to: 'Under Verification',
      version: row.version,
      remarks: 'Synthetic intake opened for review; no aid decision.',
    });
    assert.equal(transition.statusCode, 200, transition.body);
    const current = await call('GET', `/citizen/requests/${b.id}`, h);
    assert.equal(current.statusCode, 200);
    assert.equal(current.json().status, 'Under Verification');
    assert.equal(current.json().statusHistory.length, 2);
    assert.equal(current.json().referenceNumber, b.referenceNumber);
    const saved = await store.repo(C.requests).require(b.id);
    // E2E 24 Dec 2026: Start verification claims the request for whoever started it.
    assert.equal(saved.claimed_by_user_id, (await call('GET', '/auth/me', reviewer)).json().user.id);
    assert.equal(saved.release, null);
    assert.equal(saved.receipt, null);
    assert.equal(saved.status_history[1]!.by_user_id, (await call('GET', '/auth/me', reviewer)).json().user.id);
    const noApprove = await call('POST', `/staff/requests/${b.id}/transition`, reviewer, { to: 'Approved', version: saved.version });
    assert.equal(noApprove.statusCode, 403);
    assert.deepEqual(await store.repo(C.requests).require(b.id), saved);
    assert.deepEqual(await store.repo(C.residentAccounts).all({}), othersBefore);
    assert.deepEqual(
      await Promise.all([
        store.repo(C.payments).all({}),
        store.repo(C.families).all({}),
        store.repo(C.households).all({}),
        store.repo(C.preparednessChecklists).all({}),
        store.repo(C.vulnerability).all({}),
        store.repo(C.problemReports).all({}),
        store.repo(C.problemReplies).all({}),
      ]),
      baseline,
    );
    await app.close();
    await store.close();
    closed = true;
    const fresh = FileStore.open(dir, clock, randomIdGen);
    try {
      assert.deepEqual(await fresh.repo(C.requests).require(b.id), saved);
      assert.equal((await fresh.repo(C.residentAccounts).require(accountId)).status, 'Approved');
    } finally {
      await fresh.close();
    }
    process.stdout.write('Retained isolated Food request FileStore:' + ' ' + dir + '\n');
  } finally {
    if (!closed) {
      await app.close();
      await store.close();
    }
  }
});
