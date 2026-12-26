import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { PDFDocument } from 'pdf-lib';
import { C } from '../../src/data/collections.ts';
import { settleFee } from '../../src/modules/catalog/seed.ts';
import type { ServiceDefinition } from '../../src/modules/catalog/portal/service-def.ts';
import { stays } from '../../src/modules/overview/service-analytics.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { readZip } from '../../src/lib/zip.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { pdfTextOf, workbookText, machineWords } from '../file-text.ts';
import { validateAnswers } from '../../src/modules/requests/form.ts';
import { liveServiceFor } from '../../src/modules/requests/service.ts';
import { caller, staff, tickAll, uploadAs, verifiedCitizen, withRequiredFiles, type H } from '../request-helpers.ts';

/** The Dokyu and Tulong problems of the full test of 25 Dec 2026. */
const BIRTH = 'dokyu_mcro_live_birth';
const DEATH = 'dokyu_mcro_death_certificate';
const EDU = 'tulong_educational';
const DETAILS = /details of the record/i;
const REASON = 'The name and the date of birth are missing.';
const EDU_FORM = {
  placeOfBirth: 'Milagros',
  dateOfBirth: '2001-02-04',
  civilStatus: 'Single',
  schoolName: 'Sample School',
  yearOrGradeLevel: 'Grade 12',
};

describe('Time in each step', () => {
  it('a note, such as a fee being set, ends no step', () => {
    const at = (h: string) => `2026-10-01T0${h}:00:00.000Z`;
    const step = (status: string, h: string, kind: 'step' | 'note') => ({
      status,
      at: at(h),
      remarks: null,
      actor: 'x',
      by_user_id: null,
      kind,
    });
    const history = [
      step('Submitted', '1', 'step'),
      step('Under Verification', '2', 'step'),
      step('Under Verification', '5', 'note'),
      step('Approved', '8', 'step'),
    ];
    assert.deepEqual(stays({ status_history: history }), [
      { status: 'Submitted', start: at('1'), end: at('2') },
      { status: 'Under Verification', start: at('2'), end: at('8') },
    ]);
  });
});

describe('Dokyu and Tulong: full test of 25 Dec 2026', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let perlita: H;
  let ben: H;
  let sa: H;
  const post = async (body: Record<string, unknown>, who = perlita) => {
    clock.advance(60_000);
    return call('POST', '/citizen/requests', who, await withRequiredFiles(app, who, { client_uuid: randomUUID(), ...body }));
  };
  const file = async (body: Record<string, unknown>, who = perlita) => {
    const r = await post(body, who);
    assert.equal(r.statusCode, 201, r.body);
    return r.json() as { id: string; referenceNumber: string };
  };
  const move = async (id: string, body: Record<string, unknown>, who = sa) => {
    clock.advance(60_000);
    const r = await call('POST', `/staff/requests/${id}/transition`, who, body);
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const mine = async (id: string, who = perlita) => (await call('GET', `/citizen/requests/${id}`, who)).json();
  const catalogItem = async (key: string) => (await call('GET', `/catalog/${key}`)).json();
  const queueItem = async (ref: string, who = sa) =>
    ((await call('GET', '/staff/work-queue?limit=100', who)).json().items as { ref: string; since: string; action: string }[]).find(
      (i) => i.ref === ref,
    );

  before(async () => {
    app = await buildDemoApp({ PAYMENT_CONFIRM_ON_SUBMIT: 'false' }, { clock });
    call = caller(app);
    perlita = bearer(await signIn(app, PERLITA));
    ben = (await verifiedCitizen(app, { first: 'Ben', last: 'Sampleton', mobile: '09171230055', barangay: 'Matanglad' })).h;
    sa = bearer(await signIn(app, staff('sa')));
  });
  after(() => app.close());

  it('T02, T03: the contact details reach the office; a wrong mobile, grade or income is refused by name', async () => {
    const send = (extra: Record<string, unknown>) =>
      post({ service_key: EDU, purpose: 'School fees', form_fields: { ...EDU_FORM, ...extra } }, ben);
    const short = await send({ applicantContact: '0917' });
    assert.deepEqual([short.statusCode, short.json().error.code], [400, 'FORM_INVALID']);
    assert.match(short.json().error.message, /11-digit mobile number that starts with 09/);
    assert.ok(short.json().error.details.fields.applicantContact);
    const wrong = await send({ lastSchoolAverageGrade: 'abc 999', parentsMonthlyIncome: '-5' });
    assert.deepEqual(wrong.json().error.details.fields, {
      last_school_average_grade: 'Must be a grade from 0 to 100, such as 88.5',
      parents_monthly_income: 'Must be 0 or more',
    });
    const ok = await send({
      applicantFullName: 'Ben Sampleton',
      applicantBarangay: 'Tawad',
      applicantPurok: 'Purok 2',
      applicantContact: '+63 917 123 0066',
      applicantEmail: '',
      lastSchoolAverageGrade: '92.5',
      parentsMonthlyIncome: '8,000',
    });
    assert.equal(ok.statusCode, 201, ok.body);
    const d = (await call('GET', `/staff/requests/${ok.json().id}`, sa)).json();
    assert.deepEqual(d.contact, { name: 'Ben Sampleton', barangay: 'Tawad', purok: 'Purok 2', mobile: '09171230066', email: null });
    assert.ok(!('applicantContact' in ok.json().formFields));
  });

  it('T37: a phone number question takes a complete PH mobile or landline; a count is 0 or more', async () => {
    const errorsOf = async (key: string, answer: Record<string, unknown>) =>
      validateAnswers((await liveServiceFor(app.deps.store, key)).def, answer, clock.now()).errors;
    const phone = async (v: string) => (await errorsOf('tulong_solo_parent', { emergencyContactNumber: v }))['emergency_contact_number'];
    for (const bad of ['12', '0917', 'none', '0917 000 00', '091700000001', '-5000000'])
      assert.match((await phone(bad)) ?? '', /complete phone number/, bad);
    for (const good of [
      '09170000001',
      '+63 917 000 0001',
      '(056) 500-0000',
      '056 500 0000',
      '+63 56 500 0000',
      '(02) 8000-0000',
      '500-0000',
      '(056) 500-0000 local 12',
      '0917 000 0001 / 0918 000 0002',
    ])
      assert.equal(await phone(good), undefined, good);
    // The contact's name is not a number.
    assert.equal((await errorsOf('tulong_solo_parent', { emergencyContactName: 'Ana Sample' }))['emergency_contact_name'], undefined);
    const count = async (v: unknown) => (await errorsOf('tulong_tupad', { numberOfDependents: v }))['number_of_dependents'];
    assert.equal(await count('-22'), 'Must be 0 or more');
    assert.equal(await count(0), undefined);
  });

  it("T36: a replaced file is the resident's copy from then on, and the refused one is not offered again", async () => {
    const r = await file({ service_key: 'tulong_burial', purpose: 'Burial cost' }, ben);
    await app.deps.background.drain();
    const documents = async () =>
      (await call('GET', '/citizen/master-file', ben)).json().items as { documentType: string; attachment: { id: string } }[];
    const d = (await call('GET', `/staff/requests/${r.id}`, sa)).json();
    const q = d.requirements.find((x: { file_ids: string[] }) => x.file_ids.length) as { label: string; file_ids: string[] };
    const refused = q.file_ids[0]!;
    const before = await documents();
    const type = before.find((x) => x.attachment.id === refused)!.documentType;
    await move(r.id, { to: 'Under Verification' });
    const flagged = await move(r.id, { to: 'Under Review', requirement: q.label, reason: 'Hard to read' });
    const flag = flagged.requirements.find((x: { label: string }) => x.label === q.label).flag.id as string;
    const file_id = await uploadAs(app, ben);
    const sent = await call('POST', `/citizen/requests/${r.id}/requirements/${flag}/replace`, ben, { file_id });
    assert.equal(sent.statusCode, 200, sent.body);
    const now = await documents();
    assert.equal(now.length, before.length, 'replaced, not added');
    assert.equal(now.find((x) => x.documentType === type)!.attachment.id, file_id);
    assert.ok(!now.some((x) => x.attachment.id === refused));
  });

  it('T09, T10: the approved amount is in the overview, and the amount released is on the request once released', async () => {
    const r = await file({ service_key: 'tulong_medical', purpose: 'Hospital bill' });
    await move(r.id, { to: 'Under Verification' });
    await tickAll(app, sa, r.id);
    await move(r.id, { to: 'Approved', amount_approved_centavos: 500050 });
    const today = '2026-10-04';
    const awaiting = (await call('GET', `/staff/service-analytics?kind=tulong&from=${today}&to=${today}`, sa)).json().queue.data
      .awaiting_release.items;
    assert.deepEqual(
      awaiting.map((x: { reference_no: string; amount_approved_centavos: number }) => [x.reference_no, x.amount_approved_centavos]),
      [[r.referenceNumber, 500050]],
    );
    await move(r.id, { to: 'Mark to Release' });
    const before = await mine(r.id);
    assert.deepEqual([before.amount_released_centavos, before.amount_released, before.released_as], [null, null, null]);
    const done = await move(r.id, {
      to: 'Released',
      released_to: 'Perlita Quiambao',
      claim_code: before.claim_code,
      payout: { form: 'Cash', amount_centavos: 450000 },
    });
    const list = (await call('GET', '/citizen/requests', perlita)).json().items as Array<{ id: string }>;
    for (const x of [done.request, await mine(r.id), list.find((i) => i.id === r.id)!])
      assert.deepEqual(
        [x.amount_approved, x.amount_released_centavos, x.amount_released, x.released_as],
        ['₱5,000.50', 450000, '₱4,500.00', 'Cash'],
      );
  });

  it('X05, D16: flagged record details are corrected in words; a fee being set does not restart the wait', async () => {
    const r = await file({ service_key: DEATH, purpose: 'For SSS', payment_method: 'Onsite' });
    await move(r.id, { to: 'Under Verification' });
    const started = clock.now().toISOString();
    clock.advance(20 * 60_000);
    assert.equal((await call('POST', `/staff/requests/${r.id}/fee`, sa, { amount: 120.5 })).statusCode, 200);
    assert.equal((await queueItem(r.referenceNumber))!.since, started);

    const d = (await call('GET', `/staff/requests/${r.id}`, sa)).json();
    assert.deepEqual(d.requirements.map((q: { answer: string }) => q.answer).sort(), ['file', 'text']);
    const label = d.requirements.find((q: { answer: string }) => q.answer === 'text').label as string;
    const idLabel = d.requirements.find((q: { answer: string }) => q.answer === 'file').label as string;
    const correct = (requirement: string, purpose: string, who = perlita) =>
      call('PUT', `/citizen/requests/${r.id}/details`, who, { requirement, purpose });
    assert.equal((await correct(label, 'x')).json().error.code, 'NOT_UNDER_REVIEW');
    await move(r.id, { to: 'Under Review', requirement: label, reason: REASON });
    assert.equal((await mine(r.id)).flaggedRequirements[0].answer, 'text');
    assert.equal((await correct(idLabel, 'x')).json().error.code, 'NOT_TEXT');
    assert.equal((await correct(label, '   ')).statusCode, 400);
    assert.equal((await correct(label, 'x', ben)).statusCode, 404);
    const text = 'For SSS. Record of: Sample Person, 3 Mar 2021, Milagros';
    const fixed = await correct(label, text);
    assert.equal(fixed.statusCode, 200, fixed.body);
    assert.deepEqual([fixed.json().status, fixed.json().purpose], ['Under Review', text]);
    assert.ok(fixed.json().flaggedRequirements[0].resolvedAt);
    const audit = (await app.deps.store.repo(C.auditLog).all()).filter((x) => x.action === 'request.details_correct');
    assert.ok(audit.length >= 1);
    assert.ok(!JSON.stringify(audit).includes('Sample Person'));
    assert.equal((await correct(label, text)).json().error.code, 'NOT_FLAGGED');
    assert.equal((await call('POST', `/citizen/requests/${r.id}/resubmit`, perlita)).json().status, 'Resubmitted');
  });

  it('X06: an open appeal is named in the work queue, for someone who may decide it', async () => {
    const r = await file({ service_key: BIRTH, purpose: 'Record of: Sample Person', payment_method: 'Onsite' }, ben);
    const head = bearer(await signIn(app, staff('mcr-head')));
    await move(r.id, { to: 'Rejected', reason: REASON }, head);
    const waiting = async () =>
      ((await call('GET', '/staff/dashboard', sa)).json().cards as { tab: string; key: string; value: number }[]).find(
        (c) => c.tab === 'dokyu' && c.key === 'needs_attention',
      )!.value;
    const before = await waiting();
    const a = await call('POST', `/citizen/requests/${r.id}/appeal`, ben, { grounds: 'The details are now complete.' });
    assert.equal(a.statusCode, 200, a.body);
    assert.equal((await queueItem(r.referenceNumber))!.action, 'Decide the appeal');
    assert.equal(await queueItem(r.referenceNumber, head), undefined, 'the person who rejected it cannot decide');
    assert.equal(await waiting(), before + 1);
    const waitingFor = async (who: Record<string, string>) =>
      ((await call('GET', '/staff/dashboard', who)).json().cards as { tab: string; key: string; value: number }[]).find(
        (c) => c.tab === 'dokyu' && c.key === 'needs_attention',
      )!.value;
    const heads = await waitingFor(head);
    const own = await file({ service_key: BIRTH, purpose: 'Record of: Sample Person', payment_method: 'Onsite' }, ben);
    await move(own.id, { to: 'Rejected', reason: REASON });
    assert.equal((await call('POST', `/citizen/requests/${own.id}/appeal`, ben, { grounds: 'The details are complete.' })).statusCode, 200);
    assert.equal(await waitingFor(head), heads + 1, "the head may decide the Super Admin's rejection, but the card leaves out their own");
    // Kim, 27 Dec 2026: a Super Admin may decide the appeal of a request they rejected themselves.
    assert.equal(await waiting(), before + 2);
    assert.equal((await queueItem(own.referenceNumber))!.action, 'Decide the appeal');
    const steps = (await call('GET', `/staff/requests/${own.id}`, sa)).json().steps as {
      label: string;
      allowed: boolean;
      blocked: string;
    }[];
    assert.deepEqual(
      steps.map((s) => [s.label, s.allowed, s.blocked]),
      [
        ['Grant the appeal', true, ''],
        ['Deny the appeal', true, ''],
      ],
    );
    const granted = await move(own.id, { to: 'Under Verification', reason: 'The documents support the request.' });
    assert.equal(granted.appeal.state, 'granted');
  });

  it('D06, X04: a walk-in needs the record details, and cash is refused while the fee is not set', async () => {
    const account = await app.deps.store.repo(C.residentAccounts).findOne({ email: PERLITA });
    const walkIn = (service_key: string, extra: Record<string, unknown>) =>
      call('POST', '/staff/requests/walk-in', sa, { resident_id: account!.id, service_key, ...extra });
    const none = await walkIn(BIRTH, { purpose: '  ' });
    assert.deepEqual([none.statusCode, none.json().error.code], [400, 'RECORD_DETAILS_REQUIRED']);
    assert.match(none.json().error.details.requirement, DETAILS);
    const cash = await walkIn(DEATH, { purpose: 'Record of: Sample Person', pay_now: 'Onsite' });
    assert.deepEqual([cash.statusCode, cash.json().error.code], [409, 'FEE_NOT_SET']);
    const ok = await walkIn(DEATH, { purpose: 'Record of: Sample Person' });
    assert.equal(ok.statusCode, 201, ok.body);
    assert.equal(ok.json().source, 'Barangay Encoder', 'the stored word stays; the portal words it');
  });

  it('D01: the fee text and the amount to pay agree; a fee nobody can read is refused', async () => {
    const save = (fee: string, extra = {}) => call('PUT', `/staff/services/${BIRTH}/draft`, sa, { definition: { fee, ...extra } });
    // The portal before 25 Dec 2026 sends the old amount beside the new text.
    const old = { payment: { required: true, amount: 155, methods: ['GCash', 'Maya', 'Onsite'] } };
    assert.equal((await save('200', old)).statusCode, 200);
    assert.equal((await call('POST', `/staff/services/${BIRTH}/publish`, sa)).statusCode, 200);
    let item = await catalogItem(BIRTH);
    assert.deepEqual([item.fee, item.payment.required, item.payment.amount], ['₱200.00', true, 200]);
    for (const bad of ['about 200', '₱200.555', '-5', '₱100 to ₱200']) {
      const r = await save(bad);
      assert.deepEqual([r.statusCode, r.json().error.code], [400, 'FEE_INVALID'], bad);
    }
    // A version published before this change still shows the amount that is charged.
    const svc = (await app.deps.store.repo(C.services).findOne({ key: BIRTH }))!;
    const v = (await app.deps.store.repo(C.serviceVersions).findOne({ service_key: BIRTH, number: svc.published_version! }))!;
    await app.deps.store.repo(C.serviceVersions).update(v.id, { definition: { ...v.definition, ...old } });
    item = await catalogItem(BIRTH);
    assert.equal(item.payment.amount, 200);
    // The same for one published as Free over a paid service: the app shows it free and nobody waits for a fee.
    await app.deps.store.repo(C.serviceVersions).update(v.id, { definition: { ...v.definition, ...old, fee: 'Free' } });
    item = await catalogItem(BIRTH);
    assert.deepEqual([item.fee, item.payment.required, item.payment.amount], ['Free', false, null]);
    const free = await file({ service_key: BIRTH, purpose: 'Record of: Sample Person' });
    assert.equal((await mine(free.id)).fee_status, 'free');
    await app.deps.store.repo(C.serviceVersions).update(v.id, { definition: v.definition });

    const settle = (fee: string, kept?: string) => {
      const d = settleFee(
        { fee, payment: { required: true, amount: 155, methods: [] } } as Pick<ServiceDefinition, 'fee' | 'payment'>,
        kept,
      );
      return d && [d.fee, d.payment.required, d.payment.amount];
    };
    assert.deepEqual(settle('0'), ['Free', false, null]);
    assert.deepEqual(settle('free'), ['Free', false, null]);
    assert.deepEqual(settle('Assessed by the office'), ['Assessed by the office', true, null]);
    assert.deepEqual(settle('1,250.5'), ['₱1,250.50', true, 1250.5]);
    assert.deepEqual(settle('₱155.00 · Sample: confirm with the office'), ['₱155.00 · Sample: confirm with the office', true, 155]);
    assert.equal(settle('₱500.00 and up'), null);
    assert.deepEqual(settle('₱500.00 and up', '₱500.00 and up'), ['₱500.00 and up', true, null], 'an older fee left as it was');
  });

  it('T06, T07, T31: residents and staff each read their own words; 0 slots is refused', async () => {
    const KEY = 'tulong_burial';
    const win = (window: Record<string, unknown>) => call('PUT', `/staff/programs/${KEY}/window`, sa, { window });
    const staffSay = async () => (await call('GET', `/staff/programs/${KEY}/window`, sa)).json().closed_reason;
    const zero = await win({ mode: 'always', from: '', to: '', slots: 0 });
    assert.deepEqual([zero.statusCode, zero.json().error.code], [400, 'WINDOW_INVALID']);
    assert.equal((await win({ mode: 'dates', from: '2026-12-30', to: '2027-01-10', slots: null })).statusCode, 200);
    assert.equal((await catalogItem(KEY)).closed_reason, 'Applications open on 30 Dec 2026.');
    assert.equal(await staffSay(), 'The window opens on 30 Dec 2026.');
    assert.equal((await call('POST', `/staff/services/${KEY}/pause`, sa)).statusCode, 200);
    assert.equal((await catalogItem(KEY)).closed_reason, 'This is paused for now. Please check again later.');
    assert.equal(
      (await post({ service_key: KEY, purpose: 'x' }, ben)).json().error.message,
      'This is paused for now. Please check again later.',
    );
    assert.equal(await staffSay(), 'This is paused. Resume it to accept requests.');
  });

  it('PAY-14, D09, T28: the files read as reports, in pesos and Manila time, with the receipt number', async () => {
    const r = await file({ service_key: BIRTH, purpose: 'Record of: Sample Person', payment_method: 'Onsite' }, perlita);
    const pay = (await app.deps.store.repo(C.payments).all({ request_id: r.id }))[0]!;
    assert.equal((await call('POST', `/staff/payments/${pay.id}/mark-paid`, sa, { or_number: 'OR-1001' })).statusCode, 200);
    await move(r.id, { to: 'Under Verification' });
    await tickAll(app, sa, r.id);
    await move(r.id, { to: 'Approved' });
    await move(r.id, { to: 'Mark to Release' });
    const range = 'from=2026-09-01&to=2026-10-31';
    const bytes = async (page: string, format: string) => {
      const x = await call('GET', `/staff/overview-exports/${page}?format=${format}&${range}`, sa);
      assert.equal(x.statusCode, 200, x.body);
      return x.rawPayload;
    };
    for (const page of ['payments', 'dokyu', 'tulong']) {
      const pdf = await bytes(page, 'pdf');
      const texts = { pdf: pdfTextOf(pdf), xlsx: workbookText(await bytes(page, 'xlsx')) };
      assert.ok((await PDFDocument.load(pdf)).getPageCount() <= 4, `${page}: a short report`);
      for (const [format, text] of Object.entries(texts)) {
        const at = `${page} ${format}`;
        assert.ok(!/centavos/i.test(text), at);
        assert.ok(!/\d{4}-\d{2}-\d{2}T/.test(text), `${at}: no computer time`);
        assert.ok(!text.includes('Mark to Release'), at);
        assert.ok(!/Service key/.test(text), at);
        assert.deepEqual(machineWords(text), [], at);
      }
      const word = readZip(await bytes(page, 'docx'))
        .get('word/document.xml')!
        .toString('utf8');
      assert.ok(!/centavos|Mark to Release/i.test(word), page);
      if (page === 'payments')
        for (const text of Object.values(texts)) {
          assert.ok(text.includes('OR-1001') && text.includes(pay.ref) && text.includes('Official Receipt no.'));
          assert.match(text, /4 Oct 2026, \d+:\d\d [AP]M/);
        }
      if (page === 'payments') {
        assert.ok(texts.pdf.includes('200.00'));
        const sheets = [...readZip(await bytes(page, 'xlsx'))].map(([, v]) => v.toString('utf8')).join('');
        assert.match(sheets, /s="1[89]"><v>200\.00<\/v>/, 'a number, shown with two decimals');
      }
      if (page === 'dokyu') for (const text of Object.values(texts)) assert.ok(text.includes('Ready for pickup'));
      if (page === 'tulong') assert.ok(texts.pdf.includes('4,500.00'), 'the cash released');
    }
  });
});
