import assert from 'node:assert/strict';
import { withRequiredFiles } from '../request-helpers.ts';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { blankService } from '../../src/modules/catalog/portal/service-def.ts';
import { validateAnswers } from '../../src/modules/requests/form.ts';
import { NICANOR, PERLITA, bearer, buildDemoApp, multipart, signIn, reopenDokyu } from '../helpers.ts';

const staff = (id: string) => `${id}@milagros-admin.test`;
type H = Record<string, string>;
const ID = 'One (1) valid government-issued ID';
/** Every key ServiceRequest.fromJson reads (mobile models/service_request.dart), with the JSON type it expects. */
const FROM_JSON: Record<string, string> = {
  id: 'string',
  referenceNumber: 'string',
  applicantId: 'string',
  applicantName: 'string',
  typeName: 'string',
  category: 'string',
  office: 'string',
  purpose: 'string',
  submittedAt: 'string',
  status: 'string',
  statusHistory: 'array',
  attachments: 'array',
  expectedDays: 'string',
  formFields: 'object',
  requiresPayment: 'boolean',
  fee: 'string',
  flaggedRequirements: 'array',
};

describe('request submission (Sprint 13)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let perlita: H;
  let sa: H;
  let perlitaUserId: string;
  const call = (method: string, url: string, headers: H = {}, payload?: unknown) =>
    app.inject({
      method: method as 'GET',
      url: `/api/v1${url}`,
      headers,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  async function upload(h: H) {
    const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#593' } })
      .png()
      .toBuffer();
    const mp = multipart({ purpose: 'requirement' }, { data: png, contentType: 'image/png', filename: 'id-front.png' });
    return (await app.inject({ method: 'POST', url: '/api/v1/files', headers: { ...h, ...mp.headers }, payload: mp.payload })).json()
      .id as string;
  }
  const file = async (h: H, body: Record<string, unknown>) =>
    call('POST', '/citizen/requests', h, await withRequiredFiles(app, h, { client_uuid: randomUUID(), ...body }));

  before(async () => {
    app = await buildDemoApp({}, { clock });
    await reopenDokyu(app);
    perlita = bearer(await signIn(app, PERLITA));
    sa = bearer(await signIn(app, staff('sa')));
    perlitaUserId = (await call('GET', '/auth/me', perlita)).json().user.id;
  });
  after(() => app.close());

  it('form validation follows the wizard: visibleWhen, required, types, derivedAge, unknown keys', () => {
    const def = blankService('dokyu', 'test', 'Barangay');
    def.formSpec = {
      steps: [
        {
          label: 'A',
          fields: [
            { key: 'dob', label: 'Date of birth', type: 'date', required: true },
            { key: 'age', label: 'Age', type: 'derivedAge', required: false, derivedFromKey: 'dob' },
            { key: 'kind', label: 'Kind', type: 'select', required: true, options: ['Single', 'Twin'] },
            { key: 'order', label: 'Order', type: 'number', required: true, visibleWhenKey: 'kind', visibleWhenValueIn: ['Twin'] },
            { key: 'tags', label: 'Tags', type: 'multiselect', required: false, options: ['a', 'b'] },
            { key: 'agree', label: 'I confirm', type: 'checkbox', required: true },
          ],
        },
      ],
    };
    const now = new Date('2026-10-04T01:00:00Z');
    const ok = validateAnswers(def, { dob: '2001-02-04', age: 99, kind: 'Single', order: 3, agree: true }, now);
    assert.deepEqual(ok.errors, {});
    assert.deepEqual(ok.answers, { dob: '2001-02-04', age: 25, kind: 'Single', agree: true }, 'hidden answer dropped, age computed');
    const twin = validateAnswers(def, { dob: '2001-02-04', kind: 'Twin', agree: true }, now);
    assert.deepEqual(twin.errors, { order: 'Required' }, 'a shown question is required');
    const bad = validateAnswers(def, { dob: '04/02/2001', kind: 'Triplet', tags: ['c'], agree: false, extra: 1 }, now);
    assert.deepEqual(Object.keys(bad.errors).sort(), ['agree', 'dob', 'extra', 'kind', 'tags']);
  });

  it('only verified residents may file (Nicanor is Pending Review); staff cannot', async () => {
    const nic = bearer(await signIn(app, NICANOR));
    const res = await file(nic, { service_key: 'dokyu_indigency', form_fields: { purpose: 'Medical Assistance' } });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error.code, 'VERIFICATION_REQUIRED');
    assert.equal((await file(sa, { service_key: 'dokyu_indigency' })).statusCode, 403);
  });

  it('files a free Dokyu request: DOK reference, free receipt (PAY), attachments, mobile JSON; a replay returns it with 200', async () => {
    const fileId = await upload(perlita);
    const client_uuid = randomUUID();
    const body = {
      client_uuid,
      service_key: 'dokyu_indigency',
      service_version: 1,
      purpose: 'For scholarship',
      form_fields: { purpose: 'Educational Assistance (e.g. Scholarship)' },
      attachments: [{ requirement: ID, file_id: fileId }],
    };
    const res = await call('POST', '/citizen/requests', perlita, await withRequiredFiles(app, perlita, body));
    assert.equal(res.statusCode, 201, res.body);
    const r = res.json();
    assert.match(r.referenceNumber, /^DOK-2026-\d{4}$/);
    assert.equal(r.status, 'Submitted');
    assert.equal(r.category, 'dokyu');
    assert.equal(r.typeName, 'Certificate of Indigency');
    assert.equal(r.applicantName, 'Perlita Quiambao');
    assert.equal(r.barangay, 'Matanglad');
    assert.equal(r.item, 'Indigency');
    assert.deepEqual(r.statusHistory, [
      { status: 'Submitted', at: '2026-10-04T01:00:00.000Z', remarks: 'Request submitted via mobile app.', actor: 'Citizen', kind: 'step' },
    ]);
    assert.equal(r.attachments[0].documentTypeLabel, ID);
    assert.equal(r.attachments[0].category, 'image');
    assert.equal(r.receipt.type, 'free');
    assert.equal(r.receipt.amount, 'Free');
    assert.match(r.receipt.referenceNumber, /^PAY-2026-\d{4}$/);
    assert.equal(r.receipt.requestReferenceNumber, r.referenceNumber);
    for (const [k, t] of Object.entries(FROM_JSON)) assert.equal(Array.isArray(r[k]) ? 'array' : typeof r[k], t, k);
    for (const k of ['citizenRemarks', 'adminRemarks', 'rejectionGuidance', 'paymentMethod', 'receipt', 'appeal']) assert.ok(k in r, k);

    const again = await call('POST', '/citizen/requests', perlita, await withRequiredFiles(app, perlita, body));
    assert.equal(again.statusCode, 200);
    assert.equal(again.json().id, r.id);
    assert.equal(again.json().referenceNumber, r.referenceNumber);
    assert.equal((await app.deps.store.repo(C.requests).all({ applicant_user_id: perlitaUserId })).length, 1);
    // The file is now part of the request: it cannot be attached to another one, only reused.
    const reuseNo = await file(perlita, {
      service_key: 'dokyu_barangay_certification',
      form_fields: { purpose: 'Others' },
      payment_method: 'Onsite',
      attachments: [{ requirement: ID, file_id: fileId }],
    });
    assert.equal(reuseNo.json().error.code, 'FILE_IN_USE');
    const reuse = await file(perlita, {
      service_key: 'dokyu_barangay_certification',
      form_fields: { purpose: 'Others' },
      payment_method: 'Onsite',
      attachments: [{ requirement: ID, file_id: fileId, reuse: true }],
    });
    assert.equal(reuse.statusCode, 201, reuse.body);
    await app.deps.background.drain();
    assert.ok((await app.deps.store.repo(C.notifications).all({ user_id: perlitaUserId })).some((n) => n.kind === 'request.submitted'));
  });

  it('a paid Dokyu request needs a payment method and gets a receipt for it; derivedAge is computed', async () => {
    const form = { dateOfBirth: '2001-02-04', purpose: 'Proof of Residency' };
    const none = await file(perlita, { service_key: 'dokyu_barangay_clearance', form_fields: form });
    assert.equal(none.json().error.code, 'PAYMENT_METHOD_REQUIRED');
    const res = await file(perlita, { service_key: 'dokyu_barangay_clearance', form_fields: form, payment_method: 'GCash' });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.json().requiresPayment, true);
    assert.equal(res.json().paymentMethod, 'GCash');
    assert.deepEqual([res.json().receipt.type, res.json().receipt.amount], ['gcash', '₱50.00']);
    assert.equal(res.json().formFields.age, 25);
  });

  it('answers, requirements and versions are checked', async () => {
    const bad = await file(perlita, {
      service_key: 'dokyu_barangay_clearance',
      payment_method: 'Onsite',
      form_fields: { purpose: 'Space travel', nickname: 'Perl' },
    });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().error.code, 'FORM_INVALID');
    assert.deepEqual(Object.keys(bad.json().error.details.fields).sort(), ['date_of_birth', 'nickname', 'purpose']);
    const req = await file(perlita, {
      service_key: 'dokyu_indigency',
      form_fields: { purpose: 'Others' },
      attachments: [{ requirement: 'A photo of my cat', file_id: await upload(perlita) }],
    });
    assert.equal(req.json().error.code, 'UNKNOWN_REQUIREMENT');
    assert.equal(
      (await file(perlita, { service_key: 'dokyu_indigency', service_version: 9, form_fields: { purpose: 'Others' } })).json().error.code,
      'FORM_OUTDATED',
    );
    assert.equal((await file(perlita, { service_key: 'dokyu_nope' })).statusCode, 404);
  });

  it('a request filed before the DOK/TUL numbers keeps its DR-/AR- number and is still found by it (owner, 24 Nov 2026)', async () => {
    const repo = app.deps.store.repo(C.requests);
    const dok = (await repo.all({ applicant_user_id: perlitaUserId })).find((r) => r.kind === 'dokyu')!;
    const tul = await file(perlita, { service_key: 'tulong_medical', purpose: 'TEST synthetic older request' });
    assert.equal(tul.statusCode, 201, tul.body);
    const older = [
      [dok.id, 'DR-2026-0042', 'dokyu'],
      [tul.json().id as string, 'AR-2026-0042', 'tulong'],
    ] as const;
    for (const [id, old, kind] of older) {
      await repo.update(id, { reference_no: old });
      const res = await call('GET', `/citizen/requests/${old}`, perlita);
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual([res.json().id, res.json().referenceNumber, res.json().category], [id, old, kind]);
    }
    const cancel = await call('POST', '/citizen/requests/AR-2026-0042/cancel', perlita, { reason: 'Filed by mistake' });
    assert.equal(cancel.statusCode, 200, cancel.body);
    assert.equal(cancel.json().referenceNumber, 'AR-2026-0042');
    await repo.update(dok.id, { reference_no: dok.reference_no }); // the Dokyu request the later cases use
    const next = await file(perlita, { service_key: 'tulong_medical', purpose: 'TEST synthetic new request' });
    assert.match(next.json().referenceNumber, /^TUL-2026-\d{4}$/, 'the counter goes on under the new prefix');
    const res = await call('POST', `/citizen/requests/${next.json().id}/cancel`, perlita, { reason: 'Filed by mistake' });
    assert.equal(res.statusCode, 200, res.body);
  });

  it('Tulong: TUL reference, no receipt, one active application per program; cancel frees it', async () => {
    const res = await file(perlita, { service_key: 'tulong_medical', purpose: 'Dental treatment' });
    assert.equal(res.statusCode, 201, res.body);
    assert.match(res.json().referenceNumber, /^TUL-2026-\d{4}$/);
    assert.equal(res.json().receipt, null);
    const twice = await file(perlita, { service_key: 'tulong_medical', purpose: 'Again' });
    assert.equal(twice.statusCode, 409);
    assert.equal(twice.json().error.code, 'TULONG_ACTIVE');
    const cancel = await call('POST', `/citizen/requests/${res.json().referenceNumber}/cancel`, perlita, { reason: 'Filed by mistake' });
    assert.equal(cancel.statusCode, 200, cancel.body);
    assert.equal(cancel.json().status, 'Cancelled');
    assert.equal(cancel.json().statusHistory.at(-1).remarks, 'Cancelled by resident: Filed by mistake');
    assert.equal((await call('POST', `/citizen/requests/${res.json().id}/cancel`, perlita, {})).json().error.code, 'CANNOT_CANCEL');
    assert.equal((await file(perlita, { service_key: 'tulong_medical', purpose: 'Dental treatment' })).statusCode, 201);
  });

  it('Tulong refusal codes: approved but not released is an active application; released or completed is received', async () => {
    const first = await file(perlita, { service_key: 'tulong_burial', purpose: 'TEST synthetic burial aid' });
    assert.equal(first.statusCode, 201, first.body);
    const setStatus = (status: string) => app.deps.store.run((tx) => tx.repo(C.requests).update(first.json().id, { status }));
    const expected: Array<[string, string]> = [
      ['Approved', 'TULONG_ACTIVE_APPLICATION'],
      ['Mark to Release', 'TULONG_ACTIVE_APPLICATION'],
      ['Released', 'TULONG_RECEIVED'],
      ['Completed', 'TULONG_RECEIVED'],
    ];
    for (const [status, code] of expected) {
      await setStatus(status);
      const again = await file(perlita, { service_key: 'tulong_burial', purpose: 'Again' });
      assert.equal(again.statusCode, 409, `${status}: ${again.body}`);
      assert.equal(again.json().error.code, code, status);
      assert.equal(again.json().error.details.reference, first.json().referenceNumber);
    }
    await setStatus('Approved');
    assert.equal(
      (await file(perlita, { service_key: 'tulong_burial', purpose: 'Again' })).json().error.message,
      'You already have an active application for this assistance.',
    );
  });

  it('eligibility and windows from the definition: age, once a year, slots', async () => {
    // Senior Citizen ID: 60 and above.
    await call('PUT', '/staff/services/dokyu_senior_citizen_id/draft', sa, {
      definition: { eligibility: { minAge: 60, maxAge: null, barangays: [], oncePer: 'none' } },
    });
    assert.equal((await call('POST', '/staff/services/dokyu_senior_citizen_id/publish', sa)).statusCode, 200);
    const old = await file(perlita, { service_key: 'dokyu_senior_citizen_id', service_version: 2, form_fields: {} });
    assert.equal(old.json().error.code, 'NOT_ELIGIBLE');
    assert.equal(old.json().error.message, 'Applicants must be at least 60 years old.');
    // Residency: once a year.
    await call('PUT', '/staff/services/dokyu_residency/draft', sa, {
      definition: { eligibility: { minAge: null, maxAge: null, barangays: [], oncePer: 'year' } },
    });
    await call('POST', '/staff/services/dokyu_residency/publish', sa);
    const form = { residencyType: 'Permanent Resident', dateOfBirth: '2001-02-04', purpose: 'Proof of Residency' };
    const first = await file(perlita, { service_key: 'dokyu_residency', form_fields: form, payment_method: 'Onsite' });
    assert.equal(first.statusCode, 201, first.body);
    assert.equal(
      (await file(perlita, { service_key: 'dokyu_residency', form_fields: form, payment_method: 'Onsite' })).json().error.message,
      'This resident already applied this year.',
    );
    // First Time Job Seeker: one slot.
    await call('PUT', '/staff/services/dokyu_first_time_jobseeker/draft', sa, {
      definition: { window: { mode: 'always', from: '', to: '', slots: 1 } },
    });
    await call('POST', '/staff/services/dokyu_first_time_jobseeker/publish', sa);
    const jf = { dateOfBirth: '2001-02-04', confirmFirstTime: true };
    assert.equal((await file(perlita, { service_key: 'dokyu_first_time_jobseeker', form_fields: jf })).statusCode, 201);
    const full = await file(perlita, { service_key: 'dokyu_first_time_jobseeker', form_fields: jf });
    assert.equal(full.json().error.code, 'SERVICE_CLOSED');
    assert.equal(full.json().error.message, 'The only slot is taken.');
    assert.equal((await call('GET', '/catalog/dokyu_first_time_jobseeker')).json().closed_reason, 'The only slot is taken.');
  });

  it('lists and opens my requests (with the pinned form); others cannot see them', async () => {
    const list = (await call('GET', '/citizen/requests', perlita)).json().items;
    assert.ok(list.length >= 6);
    assert.ok(
      list.every(
        (r: { submittedAt: string }, i: number, a: { submittedAt: string }[]) => i === 0 || a[i - 1]!.submittedAt >= r.submittedAt,
      ),
    );
    const tulong = (await call('GET', '/citizen/requests?kind=tulong', perlita)).json().items;
    assert.ok(tulong.every((r: { category: string }) => r.category === 'tulong'));
    const indigency = list.find((r: { typeName: string }) => r.typeName === 'Certificate of Indigency');
    const one = (await call('GET', `/citizen/requests/${indigency.referenceNumber}`, perlita)).json();
    assert.equal(one.form.steps.length, 1);
    const nic = bearer(await signIn(app, NICANOR));
    assert.equal((await call('GET', `/citizen/requests/${list[0].id}`, nic)).statusCode, 404);
  });

  it('a service with requests cannot be deleted, only archived', async () => {
    await call('POST', '/staff/services/dokyu_indigency/archive', sa);
    assert.equal((await call('DELETE', '/staff/services/dokyu_indigency', sa)).json().error.code, 'HAS_REQUESTS');
    await call('POST', '/staff/services/dokyu_indigency/restore', sa);
  });
});
