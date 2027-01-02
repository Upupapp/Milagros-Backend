import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';

import { checkoutFixture } from '../checkout-fixtures.ts';
import { planningFixture } from '../planning-fixtures.ts';
import { reviewFixture } from '../review-fixtures.ts';
import { arrivalFixture } from '../arrival-fixtures.ts';
import { UnavailableEvacuationAuthority } from '../../src/ports/evacuation-authority.ts';
import { coordinationFixture } from '../coordination-fixtures.ts';
import { originalFixture } from '../original-fixtures.ts';
async function originalAuditFixture(app: FastifyInstance) {
  const f = await originalFixture(app);
  for (const state of ['reserved', 'receiving'] as const) {
    const pending = await app.deps.store.repo(C.centreOriginalIntents).find({ where: { state }, limit: 100 });
    for (const intent of pending) {
      const r = await f.call(
        'POST',
        `/staff/centre-configurations/${intent.configuration_id}/evidence/${intent.evidence_id}/originals/intents/${intent.client_uuid}/cancel`,
        f.sa,
        {},
      );
      assert.equal(r.statusCode, 200, r.body);
    }
  }
  return f;
}
import { importFixture, csv } from '../centre-import-fixtures.ts';
async function reviewAudit(app: FastifyInstance) {
  app.config.CENTRE_REVIEW_SYNTHETIC = true;
  await originalAuditFixture(app);
  return reviewFixture(app);
}
// Every staff write route leaves exactly one audit row. Each staff write in /openapi.json must have a case here;
// the onSend invariant (500 AUDIT_INVARIANT outside production) also guards every other test.
// Item 16 (RA 10173): every staff read of residents' personal data and every resident write is classified at the end
// of this file (audited by src/modules/audit/policy.ts, or not audited with a reason); behaviour: personal-data-audit.test.ts.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { LogMail } from '../../src/adapters/mail/index.ts';
import { C } from '../../src/data/collections.ts';
import { AUDITED_READS, AUDITED_WRITES } from '../../src/modules/audit/policy.ts';
import { notifyStaff } from '../../src/modules/staff-notices/service.ts';
import { insertPayment } from '../../src/modules/payments/rows.ts';
import { bearer, buildDemoApp, signIn, reopenDokyu } from '../helpers.ts';
import { verifiedCitizen, withRequiredFiles } from '../request-helpers.ts';
import { manilaDate } from '../../src/lib/time.ts';
import { damageFixture } from '../damage-fixtures.ts';
import { seedDemoCentres } from '../../src/modules/centres/demo.ts';
import { reportFixture, improvementFixture } from '../report-fixtures.ts';
import { commandData, commandFixture, commandReviewer, resourceData } from '../command-fixtures.ts';
import { alertFixture } from '../alert-fixtures.ts';
import { LocalSandboxAlertTransport } from '../../src/adapters/alerts/local-sandbox.ts';
import { evacuationFixture, SyntheticEvacuationAuthority } from '../evacuation-fixtures.ts';
import { caller } from '../request-helpers.ts';
import { reliefFixture } from '../relief-fixtures.ts';
import { ruleFixture, key as ruleKey } from '../relief-rules-fixtures.ts';
import { coverageAuditCases } from '../coverage-audit-cases.ts';
import { reliefListAuditCases } from '../relief-list-audit-cases.ts';
import { normalSourceAuditCases } from '../normal-source-audit-cases.ts';
import {
  physicalAuditCases,
  qrResolveAuditCase,
  waitingListAuditCase,
  backToReviewAuditCase,
  makeUpAuditCase,
} from '../physical-audit-cases.ts';
async function rulesAudit(app: FastifyInstance) {
  const n = ++reliefSubjectNumber,
    who = await verifiedCitizen(app, {
      first: `Rules${n}`,
      last: 'Audit',
      mobile: `0917444${String(n).padStart(4, '0')}`,
      barangay: 'Matanglad',
    });
  return ruleFixture(app, who.email);
}
let evacSubjectNumber = 0;
async function evacSubject(app: FastifyInstance) {
  const n = ++evacSubjectNumber;
  const subject = await verifiedCitizen(app, {
    first: `Evacuation${n}`,
    last: 'Audit',
    mobile: `0917666${String(n).padStart(4, '0')}`,
    barangay: 'Matanglad',
  });
  const household = await caller(app)('GET', '/citizen/household', subject.h);
  assert.equal(household.statusCode, 200, household.body);
  const office = (await app.deps.store.repo(C.offices).find({ limit: 1 }))[0]!;
  return { subject, familyId: household.json().family.familyId as string, office };
}
async function evacAudit(app: FastifyInstance) {
  const { subject } = await evacSubject(app);
  app.deps.evacuationAuthority = new SyntheticEvacuationAuthority(app.deps.clock);
  return evacuationFixture(app, subject.email);
}

// Historical imports: a one-row registry import (a CSV), started by the Super Admin; `send` saves its row.
const IMPORT_CSV = 'Last name,First name,Birthdate,Barangay\r\nAuditson,Imp,1970-01-01,Tawad\r\n';
let importSubjectNumber = 0;
async function historicalImport(app: FastifyInstance, sa: Record<string, string>, send = false) {
  const n = ++importSubjectNumber,
    call = caller(app);
  const csv = IMPORT_CSV.replace('Imp,', `Imp${'abcdefghij'[n % 10]}${n},`);
  const parsed = (
    await call('POST', '/staff/imports/residents/parse', sa, { filename: 'audit.csv', content_base64: Buffer.from(csv).toString('base64') })
  ).json();
  const imp = await call('POST', '/staff/imports', sa, {
    client_uuid: randomUUID(),
    kind: 'residents',
    filename: 'audit.csv',
    columns: parsed.columns,
    mapping: parsed.suggested_mapping,
  });
  assert.equal(imp.statusCode, 201, imp.body);
  const rows = parsed.rows.map((values: string[], i: number) => ({ row_no: parsed.row_numbers[i], values }));
  if (send) assert.equal((await call('POST', `/staff/imports/${imp.json().id}/rows`, sa, { rows })).statusCode, 200);
  return { id: imp.json().id as string, version: imp.json().version as number, csv, mapping: parsed.suggested_mapping, rows };
}
/** An imported past Tulong record with no resident linked, and a resident to link it to. */
async function importedTulong(app: FastifyInstance) {
  const n = ++importSubjectNumber;
  const who = await verifiedCitizen(app, {
    first: `Linkaudit${'abcdefghij'[n % 10]}`,
    last: 'Audit',
    mobile: `0917333${String(n).padStart(4, '0')}`,
    barangay: 'Tawad',
  });
  const r = await app.deps.store.repo(C.requests).insert({
    client_uuid: null,
    reference_no: `IMP-AUDIT-${n}`,
    kind: 'tulong',
    service_key: 'tulong_medical',
    service_version: 1,
    item: 'Medical AICS',
    type_name: 'Medical Assistance',
    office: 'MSWDO',
    handled_by: 'lgu',
    barangay: 'Tawad',
    barangay_id: (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!.id,
    applicant_user_id: null,
    applicant_account_id: null,
    applicant_name: 'Someone Audit',
    purpose: '',
    form_fields: {},
    status: 'Released',
    status_history: [
      { status: 'Submitted', at: '2024-01-01T00:00:00.000Z', remarks: null, actor: 'Imported', by_user_id: null, kind: 'step' },
      { status: 'Released', at: '2024-01-02T00:00:00.000Z', remarks: null, actor: 'Imported', by_user_id: null, kind: 'step' },
    ],
    attachments: [],
    flagged_requirements: [],
    received_requirements: [],
    citizen_remarks: null,
    admin_remarks: null,
    rejection_guidance: null,
    expected_days: '',
    requires_payment: false,
    fee: 'Free',
    payment_method: null,
    receipt: null,
    appeal: null,
    release: null,
    submitted_at: '2024-01-01T00:00:00.000Z',
    closed_at: '2024-01-02T00:00:00.000Z',
    rejected_at: null,
    claimed_by_user_id: null,
    claimed_by_name: null,
    source: 'Imported',
    encoded_by_user_id: null,
    fee_assessed: false,
    import_id: 'audit',
    source_ref: null,
    imported: {
      import_ref: 'IMP-AUDIT',
      filename: 'audit.csv',
      file_row: 2,
      name_in_file: 'Someone Audit',
      name_key: 'someone|audit',
      birthdate: null,
      barangay: 'Tawad',
      reference: null,
      remarks: null,
      amount_centavos: null,
    },
    link_key: 'someone|audit',
  });
  return { id: r.id, version: r.version, accountId: who.accountId };
}

type Ctx = { app: FastifyInstance; sa: Record<string, string> };
// BE-10 request chat: a Tulong application with a resident message, and an MSWDO quick reply.
const CHAT_OFFICE = 'Municipal Social Welfare and Development Office';
let chatSubjectNumber = 0;
async function chatRequest(app: FastifyInstance) {
  const n = ++chatSubjectNumber,
    call = caller(app);
  const who = await verifiedCitizen(app, {
    first: `Chat${n}`,
    last: 'Audit',
    mobile: `0917777${String(n).padStart(4, '0')}`,
    barangay: 'Matanglad',
  });
  const r = await call(
    'POST',
    '/citizen/requests',
    who.h,
    await withRequiredFiles(app, who.h, { client_uuid: randomUUID(), service_key: 'tulong_medical' }),
  );
  assert.equal(r.statusCode, 201, r.body);
  const m = await call('POST', `/citizen/requests/${r.json().id}/chat/messages`, who.h, {
    client_uuid: randomUUID(),
    body: 'Audit chat message',
  });
  assert.equal(m.statusCode, 201, m.body);
  return { id: r.json().id as string, message: m.json().id as string };
}
// Incident report chat (owner, 23 Nov 2026): a resident's report with a resident message.
async function incidentChat(app: FastifyInstance, sa: Record<string, string>) {
  const f = await commandFixture(app, sa);
  const m = await caller(app)('POST', `/citizen/command-reports/${f.own.id}/chat/messages`, f.citizen, {
    client_uuid: randomUUID(),
    body: 'Audit incident chat message',
  });
  assert.equal(m.statusCode, 201, m.body);
  return { path: f.path, message: m.json().id as string };
}
const chatQuickReply = async (app: FastifyInstance) =>
  (
    await app.deps.store
      .repo(C.chatQuickReplies)
      .insert({ office: CHAT_OFFICE, title: 'Audit', body: 'Audit quick reply', created_by_user_id: 'audit', updated_by_user_id: 'audit' })
  ).id;
const CHAT_AUTO_REPLY = {
  enabled: true,
  message: 'Audit automatic reply, {next_open}.',
  hours: { tz: 'Asia/Manila', days: [{ day: 1, open: '08:00', close: '17:00' }] },
};

type Case = (c: Ctx) => Promise<{
  method: string;
  url: string;
  payload?: unknown;
  headers?: Record<string, string>;
  expectedStatus?: number;
  expectedNoAudit?: boolean;
}>;
let reliefSubjectNumber = 0;
async function reliefAudit(app: FastifyInstance) {
  const n = ++reliefSubjectNumber;
  const who = await verifiedCitizen(app, {
    first: `Relief${n}`,
    last: 'Audit',
    mobile: `0917555${String(n).padStart(4, '0')}`,
    barangay: 'Matanglad',
  });
  return reliefFixture(app, who.email);
}
async function intakeAudit(app: FastifyInstance, sa: Record<string, string>) {
  const call = caller(app),
    n = ++reliefSubjectNumber,
    who = await verifiedCitizen(app, {
      first: `Intake${n}`,
      last: 'Audit',
      mobile: `0917555${String(n).padStart(4, '0')}`,
      barangay: 'Matanglad',
    });
  assert.equal((await call('GET', '/citizen/household', who.h)).statusCode, 200);
  assert.equal(
    (
      await call('PUT', '/staff/users/viewer/grants', sa, {
        scope: 'lgu',
        tabs: { sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View', 'Approve relief'] } } },
      })
    ).statusCode,
    200,
  );
  const binding = await app.deps.store.repo(C.reliefIntakeAssignments).findOne({ person_id: 'viewer', scope_key: 'overall' });
  if (!binding?.active) {
    const r = await call('PUT', '/staff/relief-intake-assignments/viewer', sa, {
      contract: 'S07-INTAKE-ASSIGNMENTS-1',
      client_uuid: randomUUID(),
      attempt_id: randomUUID(),
      expected_version: binding?.version ?? 0,
      scope: { kind: 'tulong_overall' },
      active: true,
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  const r = await call('POST', '/citizen/relief-intakes', who.h, {
    contract: 'S07-INTAKE-1',
    client_uuid: randomUUID(),
    attempt_id: randomUUID(),
    need: 'Generated audit need',
    program_key: null,
    catalogue_choice: null,
  });
  assert.equal(r.statusCode, 200, r.body);
  const submit = await call('POST', '/citizen/relief-intakes/' + r.json().current.id + '/submit', who.h, {
    contract: 'S07-INTAKE-1',
    client_uuid: randomUUID(),
    attempt_id: randomUUID(),
    expected_version: 1,
  });
  assert.equal(submit.statusCode, 200, submit.body);
  return { id: r.json().current.id as string, headers: bearer(await signIn(app, 'viewer@milagros-admin.test')) };
}
async function stockAudit(app: FastifyInstance, receive = false) {
  const f = await reliefAudit(app);
  const lot = await f.call('POST', '/staff/relief-lots', f.sa, {
    client_uuid: randomUUID(),
    data: { ...f.lotData, lot_code: randomUUID(), expiry_kind: 'not_applicable' },
  });
  assert.equal(lot.statusCode, 200, lot.body);
  const path = '/staff/relief-lots/' + lot.json().id;
  const body = {
    client_uuid: randomUUID(),
    expected_version: 1,
    expected_item_version: f.i.version,
    fields: {
      quantity: '0',
      source: 'Generated count',
      reason: 'Generated explicit zero',
      occurred_at: app.deps.clock.now().toISOString(),
    },
  };
  if (receive) {
    assert.equal((await f.call('POST', path + '/opening', f.sa, body)).statusCode, 200);
    return {
      path,
      payload: {
        ...body,
        client_uuid: randomUUID(),
        expected_version: 2,
        fields: { ...f.physical, occurred_at: app.deps.clock.now().toISOString() },
      },
    };
  }
  return { path, payload: body };
}
/** A counted batch with no expiry date and 2 on hand, the Super Admin assigned to its office and warehouse: set aside and transfer. */
async function inventoryAudit(app: FastifyInstance, expiry_kind: 'not_applicable' | 'unknown' = 'not_applicable') {
  const f = await reliefAudit(app);
  const lot = await f.call('POST', '/staff/relief-lots', f.sa, {
    client_uuid: randomUUID(),
    data: { ...f.lotData, lot_code: randomUUID(), expiry_kind },
  });
  assert.equal(lot.statusCode, 200, lot.body);
  const path = '/staff/relief-lots/' + lot.json().id;
  const opening = await f.call('POST', path + '/opening', f.sa, {
    client_uuid: randomUUID(),
    expected_version: 1,
    expected_item_version: f.i.version,
    fields: { quantity: '2', source: 'Generated count', reason: 'Generated opening', occurred_at: app.deps.clock.now().toISOString() },
  });
  assert.equal(opening.statusCode, 200, opening.body);
  const target = await f.call('GET', '/staff/relief-access-targets/sa', f.sa);
  const assigned = await f.call('PUT', '/staff/relief-access/' + target.json().target.profile_id, f.sa, {
    expected_version: target.json().access.version,
    office_ids: [f.office.id],
    warehouse_ids: [f.w.id],
  });
  assert.equal(assigned.statusCode, 200, assigned.body);
  return { ...f, path };
}

/** Walk-ins the Super Admin files for a resident verified here (Perlita is revoked by an earlier case), for the request write cases. */
const WALK_IN = { service_key: 'dokyu_indigency', form_fields: { purpose: 'Medical Assistance' } };
const CERT = { service_key: 'dokyu_barangay_certification', form_fields: { purpose: 'Audit coverage' } };
const CEDULA = { service_key: 'dokyu_cedula' };
const INDIGENCY_REQS = [
  'One (1) valid government-issued ID',
  'Barangay Certification of Indigency',
  'Brief interview / case assessment with the Municipal Social Welfare and Development Office',
];
let walkInResident: Promise<string> | null = null;
const residentFor = (app: FastifyInstance) =>
  (walkInResident ??= verifiedCitizen(app, { first: 'Audit', last: 'Walkin', mobile: '09171239999', barangay: 'Bacolod' }).then(
    (c) => c.residentNo,
  ));
async function walkIn({ app, sa }: Ctx, payload: Record<string, unknown> = WALK_IN): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/staff/requests/walk-in',
    headers: sa,
    payload: { ...payload, resident_id: await residentFor(app) },
  });
  if (res.statusCode !== 201) throw new Error(res.body);
  return res.json().id as string;
}

/** A freshly verified resident (each call its own), for the Resident ID cases. */
let holderN = 0;
async function idHolder({ app }: Ctx): Promise<string> {
  holderN += 1;
  return (
    await verifiedCitizen(app, {
      first: `Holder${'ABCDEFGH'[holderN]}`,
      last: 'Audit',
      mobile: `091788800${String(holderN).padStart(2, '0')}`,
      barangay: 'Bacolod',
    })
  ).residentNo;
}

/** A flagged pair between two demo accounts (inserted directly; each case gets its own pair). */
let pairN = 0;
async function pair({ app }: Ctx, settled: boolean): Promise<string> {
  const a = await app.deps.store.repo(C.residentAccounts).findOne({ resident_no: 'MM-RES-2024-9001' });
  const b = await app.deps.store.repo(C.residentAccounts).findOne({ resident_no: await residentFor(app) });
  const [x, y] = pairN++ % 2 === 0 ? [a!, b!] : [b!, a!];
  const row = await app.deps.store.run((tx) =>
    tx.repo(C.duplicateCandidates).insert({
      ref: `DUP-2026-${String(9000 + pairN)}`,
      a_account_id: x.id,
      b_account_id: y.id,
      barangay: y.barangay,
      barangay_id: y.barangay_id,
      match: { rule: 'name_birthdate', fields: ['name', 'birthdate'], score: 80 },
      detected_by: 'scan',
      status: settled ? 'settled' : 'open',
      resolution: settled ? 'different' : null,
      citizen_response: null,
      citizen_responded_at: null,
      merged_request_ids: [],
      decided_by_user_id: null,
      decided_by: null,
      decided_at: null,
      history: [],
    }),
  );
  return row.id;
}

/** Sakuna fixtures (S21): an incident from the unverified demo citizen, and rows inserted directly. */
async function incident({ app }: Ctx): Promise<string> {
  const h = bearer(await signIn(app, 'nicanor.sarmiento@example.com'));
  const r = await app.inject({
    method: 'POST',
    url: '/api/v1/citizen/incidents',
    headers: h,
    payload: { client_uuid: randomUUID(), type: 'flood', description: 'Audit coverage flood report' },
  });
  if (r.statusCode !== 201) throw new Error(r.body);
  return r.json().id as string;
}
const hotline = ({ app }: Ctx) =>
  app.deps.store.run(
    async (tx) =>
      (
        await tx.repo(C.hotlines).insert({
          name: `Audit line ${randomUUID()}`,
          office: 'MDRRMO',
          number: '0917 000 0009',
          kind: 'municipal',
          source: 'Audit coverage memo',
          shown: false,
          sort: 50,
        })
      ).id,
  );
const centre = ({ app }: Ctx) =>
  app.deps.store.run(
    async (tx) =>
      (
        await tx.repo(C.evacuationCentres).insert({
          name: `Audit centre ${randomUUID()}`,
          barangay: 'Tawad',
          total_capacity: 10,
          current_occupancy: 0,
          services: [],
          amenities: [],
          contact_number: null,
          status: 'Standby',
          lat: null,
          lng: null,
          is_sample: false,
        })
      ).id,
  );
const advisory = ({ app }: Ctx, status: 'Draft' | 'Published' = 'Draft') =>
  app.deps.store.run(
    async (tx) =>
      (
        await tx.repo(C.advisories).insert({
          title: 'Audit advisory',
          body: 'Audit coverage advisory body',
          level: 'info',
          audience_barangays: ['Tawad'],
          status,
          created_by: 'Audit',
          published_at: null,
          published_by: null,
          expires_at: null,
          notified: 0,
        })
      ).id,
  );

/** Balita fixtures (S22), inserted directly. */
const post = ({ app }: Ctx, status: 'Draft' | 'Published' = 'Draft') =>
  app.deps.store.run(
    async (tx) =>
      (
        await tx.repo(C.posts).insert({
          kind: 'Abiso',
          title: 'Audit post',
          body: 'Audit body',
          official: 'LGU',
          author: 'LGU',
          barangay: null,
          category_key: null,
          media: [],
          status,
          published_at: status === 'Published' ? '2026-10-01T00:00:00.000Z' : null,
          published_by: null,
          created_by: 'Audit',
          is_sample: false,
        })
      ).id,
  );
const calEvent = ({ app }: Ctx, status: 'Draft' | 'Published' = 'Draft') =>
  app.deps.store.run(
    async (tx) =>
      (
        await tx.repo(C.calendarEvents).insert({
          title: 'Audit event',
          starts_on: '2030-01-01',
          ends_on: null,
          date_label: 'Jan 1, 2030',
          time_label: 'Morning',
          venue: 'Hall',
          where_note: null,
          category_key: null,
          summary: null,
          agenda: [],
          image_file_id: null,
          barangay: null,
          is_free: true,
          ended_detail: null,
          status,
          published_at: null,
          published_by: null,
          created_by: 'Audit',
          is_sample: false,
        })
      ).id,
  );
const comment = ({ app }: Ctx) =>
  app.deps.store.run(async (tx) => {
    const p = await tx.repo(C.posts).insert({
      kind: 'Abiso',
      title: 'Audit post',
      body: 'Audit body',
      official: 'LGU',
      author: 'LGU',
      barangay: null,
      category_key: null,
      media: [],
      status: 'Published',
      published_at: '2026-10-01T00:00:00.000Z',
      published_by: null,
      created_by: 'Audit',
      is_sample: false,
    });
    return (
      await tx.repo(C.postComments).insert({
        post_id: p.id,
        user_id: 'u',
        author_name: 'Someone',
        body: 'Spam',
        status: 'Visible',
        moderated_by: null,
        moderated_at: null,
        moderation_reason: null,
      })
    ).id;
  });
/** A comment with one reply, `r`; its version is 2. */
const replied = async (c: Ctx) => {
  const id = await comment(c);
  const reply = {
    id: 'r',
    body: 'Audit reply',
    by_user_id: 'u',
    by_name: 'Audit',
    at: '2026-10-01T00:00:00.000Z',
    edited_by_user_id: null,
    edited_by: null,
    edited_at: null,
  };
  await c.app.deps.store.repo(C.postComments).update(id, { reply, replies: [reply] });
  return id;
};
/** The LGU's own comment; its version is 2. */
const lguComment = async (c: Ctx) => {
  const id = await comment(c);
  await c.app.deps.store.repo(C.postComments).update(id, { by_lgu: true });
  return id;
};

/** App content fixtures (S23): a fresh row per case. */
let acN = 0;
const acRow = ({ app }: Ctx, kind: 'banner' | 'poster' | 'text', status: 'Draft' | 'Live', draft: boolean) =>
  app.deps.store.run(async (tx) => {
    acN += 1;
    const live =
      status === 'Live'
        ? { alt: 'Audit', text: 'Audit', where: `audit_${acN}`, lang: 'English', tab: `audit-${acN}`, title: 'Audit' }
        : null;
    return (
      await tx.repo(C.appContent).insert({
        kind,
        key: kind === 'text' ? `audit_${acN}:English` : `audit-${acN}`,
        live,
        draft: draft
          ? {
              ...(live ?? {}),
              alt: 'Audit draft',
              where: `audit_${acN}`,
              lang: 'English',
              text: 'Draft',
              tab: `audit-${acN}`,
              title: 'Draft',
            }
          : null,
        status,
        sort: 99,
        edited_by: null,
        edited_at: null,
        published_by: null,
        published_at: null,
      })
    ).id;
  });

/** Directory fixtures (S24). */
let dirN = 0;
const dirOffice = ({ app }: Ctx) =>
  app.deps.store.run(async (tx) => {
    dirN += 1;
    return (
      await tx.repo(C.directoryOffices).insert({
        key: `audit-${dirN}`,
        name: 'Audit office',
        subtitle: '',
        head_name: null,
        head_title: null,
        head_photo_file_id: null,
        handles_heading: 'X',
        handles: [],
        five_days: false,
        location: 'Hall',
        phone: null,
        email: null,
        shown: true,
        sort: 99,
      })
    ).id;
  });
const dirOfficial = ({ app }: Ctx) =>
  app.deps.store.run(
    async (tx) =>
      (
        await tx.repo(C.officials).insert({
          name: 'Audit official',
          position: 'SB',
          kind: 'sb_member',
          photo_file_id: null,
          term: null,
          source: 'Audit source',
          shown: true,
          sort: 99,
        })
      ).id,
  );
const WEEK = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((day, i) => ({
  day,
  open: i < 4 ? '07:30' : null,
  close: i < 4 ? '18:00' : null,
}));

const scheduledBroadcast = async ({ app, sa }: Ctx) => {
  const r = await app.inject({
    method: 'POST',
    url: '/api/v1/staff/broadcasts',
    headers: sa,
    payload: {
      title: 'Audit broadcast',
      body: 'Audit broadcast body',
      audience_barangays: ['Tawad'],
      scheduled_at: new Date(app.deps.clock.now().getTime() + 86_400_000).toISOString(),
    },
  });
  return r.json().id as string;
};

const anyAccount = async (app: FastifyInstance) => (await app.deps.store.repo(C.residentAccounts).all())[0]!;
const problem = async ({ app }: Ctx, status: 'New' | 'Replied') => {
  const a = await anyAccount(app);
  return (
    await app.deps.store.repo(C.problemReports).insert({
      ref: `PR-AUDIT-${randomUUID()}`,
      client_uuid: randomUUID(),
      user_id: a.user_id!,
      account_id: a.id,
      name: 'Audit',
      barangay: a.barangay,
      category: 'Other',
      screen: null,
      text: 'Audit report text',
      app_version: null,
      status,
      closed_at: null,
    })
  ).id;
};
const faqEntry = async ({ app }: Ctx) =>
  (
    await app.deps.store
      .repo(C.faq)
      .insert({ section: 'Audit', question: 'Audit question?', answer: 'Audit answer', status: 'Draft', sort: 9999, edited_by: null })
  ).id;
const privacy = async ({ app }: Ctx, status: 'Pending Review' | 'Under Verification') => {
  const a = await anyAccount(app);
  return (
    await app.deps.store.repo(C.privacyRequests).insert({
      ref: `DP-AUDIT-${randomUUID()}`,
      user_id: a.user_id!,
      account_id: a.id,
      name: 'Audit',
      barangay: a.barangay,
      type: 'correct',
      details: 'Audit correction details',
      status,
      handled_by: null,
      handled_by_user_id: null,
      due_at: '2030-01-01T00:00:00.000Z',
      history: [],
      export_file_id: null,
      erasure: null,
      completed_at: null,
    })
  ).id;
};

/** v1.1.1 staff household fixtures: the seeded Villanueva household (Tawad) and a fresh member per case. */
const villanueva = async ({ app }: Ctx) => {
  const a = (await app.deps.store.repo(C.residentAccounts).findOne({ resident_no: 'MM-RES-2024-9101' }))!;
  return (await app.deps.store.repo(C.households).findOne({ owner_account_id: a.id }))!;
};
const freshMember = async (c: Ctx) => {
  const h = await villanueva(c);
  const f = (await c.app.deps.store.repo(C.families).findOne({ household_id: h.id }))!;
  const m = await c.app.deps.store.run((tx) =>
    tx.repo(C.familyMembers).insert({
      owner_account_id: h.owner_account_id,
      family_id: f.id,
      household_id: h.id,
      position: 90,
      full_name: `Audit Member ${randomUUID()}`,
      relationship_to_head: 'Other Relative',
      sex: null,
      birthdate: null,
      civil_status: null,
      occupation: null,
      educational_attainment: null,
      is_senior_citizen: false,
      is_pwd: false,
      is_solo_parent: false,
      is_voter: false,
      is_four_ps_beneficiary: false,
      linked_account_id: null,
      source: 'Admin Portal',
    }),
  );
  return { h, m };
};

/** A disaster with one injured person on its list, recorded by the viewer, so the Super Admin may check the entry. */
let casualtyNumber = 0;
async function casualtyAudit(app: FastifyInstance, sa: Record<string, string>) {
  const call = caller(app),
    n = ++casualtyNumber,
    made = await call('POST', '/staff/disasters', sa, {
      client_uuid: randomUUID(),
      name: `Casualty audit ${n}`,
      hazard: 'typhoon',
      level: 'signal_2',
      state: 'active',
      started_on: manilaDate(app.deps.clock.now()),
    });
  assert.equal(made.statusCode, 201, made.body);
  const given = await call('PUT', '/staff/users/viewer/grants', sa, {
    scope: 'lgu',
    tabs: { sakuna: { subs: ['reports-and-executive'], items: { 'Reports & executive': ['View', 'Record casualties'] } } },
  });
  assert.equal(given.statusCode, 200, given.body);
  const person = {
      kind: 'injured',
      last_name: 'Sample',
      first_name: `Injured ${n}`,
      middle_name: null,
      age: 40,
      sex: 'Male',
      barangay_id: (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!.id,
      happened_on: manilaDate(app.deps.clock.now()),
      place: 'Purok 1',
      what_happened: 'A tree fell on the house',
      care: 'Rural Health Unit',
      source: 'responders',
      papers: [],
    },
    path = `/staff/disasters/${made.json().id}`,
    viewer = bearer(await signIn(app, 'viewer@milagros-admin.test')),
    first = await call('POST', path + '/casualties', viewer, { client_uuid: randomUUID(), ...person });
  assert.equal(first.statusCode, 201, first.body);
  const row = first.json().items[0] as { id: string; version: number };
  return { call, path, person, row, entry: `/staff/casualties/${row.id}` };
}

const CASES: Record<string, Case> = {
  ...physicalAuditCases,
  ...reliefListAuditCases,
  'POST /staff/users/{id}/password-link': async ({ app }) => {
    app.deps.mail = new LogMail();
    app.config.PORTAL_URL = 'https://portal.example.ph';
    return { method: 'POST', url: '/staff/users/mswdo-head/password-link' };
  },
  'POST /staff/users/{id}/one-time-password': async () => ({ method: 'POST', url: '/staff/users/mswdo-head/one-time-password' }),
  'POST /staff/disasters/{id}/casualties': async ({ app, sa }) => {
    const f = await casualtyAudit(app, sa);
    return {
      method: 'POST',
      url: f.path + '/casualties',
      payload: { client_uuid: randomUUID(), ...f.person, first_name: 'Another' },
    };
  },
  'PATCH /staff/casualties/{id}': async ({ app, sa }) => {
    const f = await casualtyAudit(app, sa);
    return { method: 'PATCH', url: f.entry, payload: { expected_version: f.row.version, ...f.person, place: 'Purok 2' } };
  },
  'POST /staff/casualties/{id}/check': async ({ app, sa }) => {
    const f = await casualtyAudit(app, sa);
    return { method: 'POST', url: f.entry + '/check', payload: { expected_version: f.row.version, decision: 'confirm' } };
  },
  'POST /staff/casualties/{id}/take-off': async ({ app, sa }) => {
    const f = await casualtyAudit(app, sa);
    return {
      method: 'POST',
      url: f.entry + '/take-off',
      payload: { expected_version: f.row.version, why: 'mistake', note: 'Recorded twice' },
    };
  },
  'POST /staff/disasters/{id}/casualty-lists': async ({ app, sa }) => {
    const f = await casualtyAudit(app, sa),
      ok = await f.call('POST', f.entry + '/check', sa, { expected_version: f.row.version, decision: 'confirm' });
    assert.equal(ok.statusCode, 200, ok.body);
    return {
      method: 'POST',
      url: f.path + '/casualty-lists',
      payload: { client_uuid: randomUUID(), dead: 0, injured: 1, missing: 0 },
    };
  },
  'POST /staff/relief-distribution-references/resolve': qrResolveAuditCase,
  'POST /staff/relief-operations/{intake_id}/waiting-list': waitingListAuditCase,
  'POST /staff/relief-operations/{intake_id}/waiting-list/back-to-review': backToReviewAuditCase,
  'POST /staff/relief-operations/{intake_id}/make-up-approval': makeUpAuditCase,
  ...coverageAuditCases,
  ...normalSourceAuditCases,
  'POST /staff/command-incidents/{id}/admission': async ({ app, sa }) => {
    const who = await verifiedCitizen(app, { first: 'TransportAudit', last: 'Synthetic', mobile: '09178881234', barangay: 'Matanglad' }),
      f = await normalArrivalFixture(app, false, who.email, 'Sample-Pass1'),
      c = await commandFixture(app, sa, 'responding');
    const okay = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => {
      const r = await caller(app)(method, url, sa, payload);
      assert.equal(r.statusCode, 200, r.body);
      return r.json();
    };
    await okay('PUT', '/staff/users/viewer/grants', {
      scope: 'lgu',
      tabs: {
        sakuna: {
          subs: ['command-and-response', 'evacuee-monitoring'],
          items: { 'Command & response': ['View', 'Respond'], 'Evacuee monitoring': ['View', 'Manage evacuation', 'View evacuee needs'] },
        },
      },
    });
    const acl = await app.deps.store.repo(C.commandAccess).findOne({ person_id: 'viewer' });
    await okay('PUT', '/staff/command-office-access/viewer', { expected_version: acl?.version ?? 0, office_ids: [c.office.id] });
    await okay('POST', c.path + '/response', {
      client_uuid: randomUUID(),
      expected_version: c.bundle.incident.version,
      action: 'evacuees_transported',
      occurred_at: app.deps.clock.now().toISOString(),
      notes: 'SYNTHETIC admission audit transport',
      people: 1,
      evidence_ids: [],
    });
    const options = await caller(app)(
      'GET',
      f.root + '/aggregates/' + f.aggregateId + '/options?member_ids=' + f.memberIds[0] + '&limit=20',
      f.operator,
    );
    assert.equal(options.statusCode, 200, options.body);
    const centre = options.json().items.find((c: { rooms: { available: boolean }[] }) => c.rooms.some((r) => r.available)),
      room = centre?.rooms.find((r: { available: boolean }) => r.available);
    assert(centre && room, 'A reviewed available normal room is required');
    const arrived = await f.arrive([f.memberIds[0]!], centre.centre_id, room.room_id),
      current = await caller(app)('GET', c.path + '/admission', f.operator);
    assert.equal(current.statusCode, 200, current.body);
    const x = current.json();
    return {
      method: 'POST',
      url: c.path + '/admission',
      headers: f.operator,
      payload: {
        client_uuid: randomUUID(),
        expected_version: x.case_version,
        expected_link_revision: 0,
        transport_history_id: x.anchors[0].history_id,
        family_id: f.familyId,
        aggregate_id: f.aggregateId,
        member_ids: [f.memberIds[0]!],
        source_contract: 'S06-ARRIVAL-1',
        original_command_uuid: arrived.outcome.original.client_uuid,
        event_association_source: 'SYNTHETIC explicit audit association',
        correction_reason: '',
        selection_attested: true,
      },
    };
  },
  'POST /staff/evacuation-planning/compare': async ({ app }) => {
    app.config.EVAC_PLANNING_SYNTHETIC = true;
    const f = await planningFixture(app);
    return {
      method: 'POST',
      url: f.root + '/compare',
      headers: f.A.headers,
      payload: { source_id: f.source.id, family_id: f.identity.family_id, intent: 'arrival', mappings: [f.mapping()] },
      expectedNoAudit: true,
    };
  },
  'POST /staff/centre-configurations/{id}/administrative-review/provenance': async ({ app }) => {
    const f = await reviewAudit(app);
    return {
      method: 'POST',
      url: f.root + '/provenance',
      headers: f.E.headers,
      payload: {
        client_uuid: randomUUID(),
        expected_version: 0,
        source: 'SYNTHETIC audit',
        source_revision: 'SYNTHETIC1',
        notes: 'SYNTHETIC audit provenance',
      },
    };
  },
  'POST /staff/centre-configurations/{id}/administrative-review/cases': async ({ app }) => {
    const f = await reviewAudit(app);
    return {
      method: 'POST',
      url: f.root + '/cases',
      headers: f.A.headers,
      payload: {
        client_uuid: randomUUID(),
        manifest: await f.manifest(),
        predecessor_id: null,
        expected_lineage_version: 0,
        reason: 'SYNTHETIC audit preparation',
      },
    };
  },
  'POST /staff/centre-configurations/{id}/administrative-review/cases/{case_id}/recapture': async ({ app }) => {
    const f = await reviewAudit(app),
      c = await f.prepare();
    return {
      method: 'POST',
      url: f.root + '/cases/' + c.id + '/recapture',
      headers: f.A.headers,
      payload: { client_uuid: randomUUID(), expected_version: 1, manifest: await f.manifest() },
    };
  },
  'POST /staff/centre-configurations/{id}/administrative-review/cases/{case_id}/submit': async ({ app }) => {
    const f = await reviewAudit(app),
      c = await f.prepare();
    return {
      method: 'POST',
      url: f.root + '/cases/' + c.id + '/submit',
      headers: f.A.headers,
      payload: { client_uuid: randomUUID(), expected_version: 1 },
    };
  },
  'POST /staff/centre-configurations/{id}/administrative-review/cases/{case_id}/decide': async ({ app }) => {
    const f = await reviewAudit(app),
      c = await f.prepare();
    await f.submit(c.id);
    return {
      method: 'POST',
      url: f.root + '/cases/' + c.id + '/decide',
      headers: f.B.headers,
      payload: { client_uuid: randomUUID(), expected_version: 2, outcome: 'administratively_approved', reason: 'SYNTHETIC audit decision' },
    };
  },
  'POST /staff/centre-configurations/{id}/administrative-review/cases/{case_id}/revoke': async ({ app }) => {
    const f = await reviewAudit(app),
      c = await f.prepare();
    await f.submit(c.id);
    await f.decide(c.id);
    const view = (await f.call('GET', '/cases/' + c.id)).json();
    return {
      method: 'POST',
      url: f.root + '/cases/' + c.id + '/revoke',
      headers: f.D.headers,
      payload: { client_uuid: randomUUID(), expected_version: 3, decision_id: view.decision.id, reason: 'SYNTHETIC audit revoke' },
    };
  },
  'POST /staff/centre-configurations/{id}/administrative-review/commands/{uuid}/fence': async ({ app }) => {
    const f = await reviewAudit(app);
    return { method: 'POST', url: f.root + '/commands/' + randomUUID() + '/fence', headers: f.A.headers, payload: { kind: 'prepare' } };
  },
  'POST /staff/centre-import-preview': async ({ app }) => {
    const f = await importFixture(app);
    return {
      method: 'POST',
      url: '/staff/centre-import-preview',
      payload: { job_id: randomUUID(), csv: csv([f.fields]) },
      expectedNoAudit: true,
    };
  },
  // Imports QA (24 Nov 2026): a batch of one row leaves that row's one audit row (each row of a batch leaves its own).
  'POST /staff/centre-imports/{id}/rows': async ({ app }) => {
    const f = await importFixture(app),
      p = await f.preview();
    return {
      method: 'POST',
      url: '/staff/centre-imports/' + p.job_id + '/rows',
      payload: {
        rows: [{ key: '1', client_uuid: randomUUID(), row_token: p.rows[0].row_token, decision: 'Create', confirmed_update: false }],
      },
    };
  },
  'POST /staff/centre-imports/{id}/rows/{key}': async ({ app }) => {
    const f = await importFixture(app),
      p = await f.preview();
    return {
      method: 'POST',
      url: '/staff/centre-imports/' + p.job_id + '/rows/1',
      payload: { client_uuid: randomUUID(), row_token: p.rows[0].row_token, decision: 'Create', confirmed_update: false },
    };
  },
  'POST /staff/coordination-contacts': async ({ app }) => {
    const f = await coordinationFixture(app);
    return {
      method: 'POST',
      url: '/staff/coordination-contacts',
      payload: { client_uuid: randomUUID(), data: { ...f.data, phone: f.data.phone + '1' } },
    };
  },
  'POST /staff/coordination-contacts/{id}/adopt': async ({ app, sa }) => {
    const f = await coordinationFixture(app);
    const old = await caller(app)('POST', '/staff/hotlines', sa, {
      name: 'Synthetic audit legacy',
      office: 'Synthetic',
      number: f.data.phone + '2',
      source: 'Synthetic only',
      shown: false,
    });
    assert.equal(old.statusCode, 201, old.body);
    return {
      method: 'POST',
      url: '/staff/coordination-contacts/' + old.json().id + '/adopt',
      payload: { client_uuid: randomUUID(), expected_version: old.json().version, data: { ...f.data, phone: f.data.phone + '2' } },
    };
  },
  'PATCH /staff/coordination-contacts/{id}': async ({ app }) => {
    const f = await coordinationFixture(app);
    return {
      method: 'PATCH',
      url: f.path,
      payload: { client_uuid: randomUUID(), expected_version: 1, data: { ...f.data, name: 'Synthetic audit edit' } },
    };
  },
  'POST /staff/coordination-contacts/{id}/verify': async ({ app }) => {
    const f = await coordinationFixture(app);
    return { method: 'POST', url: f.path + '/verify', payload: await f.verifyBody() };
  },
  'POST /staff/coordination-contacts/{id}/publish': async ({ app }) => {
    const f = await coordinationFixture(app);
    await f.verify();
    return { method: 'POST', url: f.path + '/publish', payload: { client_uuid: randomUUID(), expected_version: (await f.raw()).version } };
  },
  'POST /staff/coordination-contacts/{id}/withdraw': async ({ app }) => {
    const f = await coordinationFixture(app);
    await f.publish();
    return {
      method: 'POST',
      url: f.path + '/withdraw',
      payload: { client_uuid: randomUUID(), expected_version: (await f.raw()).version, reason: 'Synthetic withdrawal' },
    };
  },
  'POST /staff/coordination-contacts/{id}/revoke': async ({ app }) => {
    const f = await coordinationFixture(app);
    await f.verify();
    return {
      method: 'POST',
      url: f.path + '/revoke',
      payload: { client_uuid: randomUUID(), expected_version: (await f.raw()).version, reason: 'Synthetic revocation' },
    };
  },
  'POST /staff/coordination-contacts/{id}/availability': async ({ app }) => {
    const f = await coordinationFixture(app);
    return {
      method: 'POST',
      url: f.path + '/availability',
      payload: {
        client_uuid: randomUUID(),
        expected_version: 1,
        availability: { value: 'reported_unavailable', source_evidence: 'Synthetic shift report', checked_at: f.at, expires_at: f.until },
      },
    };
  },
  'POST /staff/coordination-contacts/{id}/order': async ({ app }) => {
    const f = await coordinationFixture(app);
    return {
      method: 'POST',
      url: f.path + '/order',
      payload: { client_uuid: randomUUID(), expected_version: (await f.raw()).version, order: 1 },
    };
  },
  'PUT /staff/coordination-access/{id}': async ({ app }) => {
    const f = await coordinationFixture(app);
    const old = await app.deps.store.repo(C.directoryAccess).findOne({ person_id: 'viewer' });
    return {
      method: 'PUT',
      url: '/staff/coordination-access/viewer',
      payload: {
        expected_version: old?.version ?? 0,
        lgu: false,
        office_ids: [f.office.id],
        barangay_ids: [f.bars[0]!.id],
        centre_ids: [],
        event_ids: [],
      },
    };
  },
  'POST /staff/synthetic-checkouts/commands': async ({ app }) => {
    app.config.SYNTHETIC_ARRIVAL = true;
    app.config.SYNTHETIC_CHECKOUT = true;
    app.deps.evacuationAuthority = new UnavailableEvacuationAuthority();
    const { subject } = await evacSubject(app),
      f = await checkoutFixture(app, subject.email, 'Sample-Pass1');
    return {
      method: 'POST',
      url: f.root + '/commands',
      headers: f.actor.headers,
      payload: f.body('checkout_draft_create', { fields: await f.fields() }),
    };
  },
  'POST /staff/synthetic-arrivals/commands': async ({ app }) => {
    app.config.SYNTHETIC_ARRIVAL = true;
    app.deps.evacuationAuthority = new UnavailableEvacuationAuthority();
    const { subject } = await evacSubject(app),
      f = await arrivalFixture(app, subject.email, 'Sample-Pass1');
    return {
      method: 'POST',
      url: f.root + '/commands',
      headers: f.actor.headers,
      payload: {
        cohort_id: f.cohortId,
        client_uuid: randomUUID(),
        aggregate_id: f.aggregateId,
        kind: 'draft_create',
        fields: await f.fields(),
      },
    };
  },
  'PUT /staff/relief-programs/{program_key}/rules/draft': async ({ app }) => {
    const f = await rulesAudit(app);
    return { method: 'PUT', url: f.path + '/draft', headers: f.reviewer, payload: f.saveBody(await f.context()) };
  },
  'POST /staff/relief-programs/{program_key}/rules/publish': async ({ app }) => {
    const f = await rulesAudit(app);
    await f.save();
    return { method: 'POST', url: f.path + '/publish', headers: f.reviewer, payload: f.publishBody(await f.context()) };
  },
  'POST /staff/relief-programs/{program_key}/rules/revoke': async ({ app }) => {
    const f = await rulesAudit(app);
    await f.save();
    const p = await f.publish();
    return {
      method: 'POST',
      url: f.path + '/revoke',
      headers: f.reviewer,
      payload: {
        ...ruleKey(),
        expected_record_version: p.current.head.version,
        expected_active_revision: p.current.head.active.revision,
        reason: 'Generated audit revoke',
      },
    };
  },
  // Sakuna live test S7.11 (25 Dec 2026): save and publish in one step leave one audit row.
  'POST /staff/relief-programs/{program_key}/rules/move': async ({ app }) => {
    const f = await rulesAudit(app);
    await f.save();
    const p = await f.publish();
    const now = app.deps.clock.now();
    const next = await f.okay('POST', '/staff/relief-cycles', f.sa, {
      client_uuid: randomUUID(),
      data: {
        office_id: f.office.id,
        code: randomUUID(),
        name: 'Generated next round',
        opens_at: now.toISOString(),
        closes_at: new Date(now.getTime() + 86400000).toISOString(),
        event_id: null,
        active: true,
        provenance: {
          source: 'Generated reference',
          checked_at: now.toISOString(),
          expires_at: new Date(now.getTime() + 86400000).toISOString(),
        },
      },
    });
    return {
      method: 'POST',
      url: f.path + '/move',
      headers: f.reviewer,
      payload: {
        ...ruleKey(),
        expected_record_version: p.current.head.version,
        expected_draft_version: p.current.head.draft.version,
        expected_active_revision: p.current.head.active.revision,
        cycle_id: next.id,
      },
    };
  },
  'POST /staff/relief-operations/{intake_id}/mapping': async ({ app }) => {
    const f = await rulesAudit(app);
    await f.save();
    await f.publish();
    const id = await f.intake();
    return {
      method: 'POST',
      url: '/staff/relief-operations/' + id + '/mapping',
      headers: f.reviewer,
      payload: f.mapBody(await f.operation(id)),
    };
  },
  'PUT /staff/relief-intake-assignments/{person_id}': async ({ app }) => {
    const b = await app.deps.store.repo(C.reliefIntakeAssignments).findOne({ person_id: 'viewer', scope_key: 'overall' });
    return {
      method: 'PUT',
      url: '/staff/relief-intake-assignments/viewer',
      payload: {
        contract: 'S07-INTAKE-ASSIGNMENTS-1',
        client_uuid: randomUUID(),
        attempt_id: randomUUID(),
        expected_version: b?.version ?? 0,
        scope: { kind: 'tulong_overall' },
        active: !b?.active,
      },
    };
  },
  'POST /staff/relief-intakes/{id}/start-assessment': async ({ app, sa }) => {
    const f = await intakeAudit(app, sa);
    return {
      method: 'POST',
      url: '/staff/relief-intakes/' + f.id + '/start-assessment',
      headers: f.headers,
      payload: { contract: 'S07-ASSESSMENT-1', client_uuid: randomUUID(), attempt_id: randomUUID(), expected_version: 2 },
    };
  },
  'PUT /staff/relief-access/{id}': async ({ app }) => {
    const f = await reliefAudit(app);
    const p = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!,
      old = await app.deps.store.repo(C.reliefAccess).findOne({ person_id: 'viewer' });
    return {
      method: 'PUT',
      url: '/staff/relief-access/' + p.id,
      payload: { expected_version: old?.version ?? 0, office_ids: [f.office.id], warehouse_ids: [f.w.id] },
    };
  },
  'POST /staff/relief-warehouses': async ({ app }) => {
    const f = await reliefAudit(app);
    return { method: 'POST', url: '/staff/relief-warehouses', payload: { client_uuid: randomUUID(), data: f.warehouseData } };
  },
  'POST /staff/relief-items': async ({ app }) => {
    const f = await reliefAudit(app);
    return { method: 'POST', url: '/staff/relief-items', payload: { client_uuid: randomUUID(), data: f.itemData } };
  },
  'POST /staff/relief-cycles': async ({ app }) => {
    const f = await reliefAudit(app);
    return {
      method: 'POST',
      url: '/staff/relief-cycles',
      payload: { client_uuid: randomUUID(), data: { ...f.cycleData, code: randomUUID() } },
    };
  },
  'POST /staff/relief-cycles/{id}/close': async ({ app }) => {
    const f = await reliefAudit(app);
    return {
      method: 'POST',
      url: '/staff/relief-cycles/' + f.c.id + '/close',
      payload: { client_uuid: randomUUID(), expected_version: f.c.version, reason: 'Generated audit close' },
    };
  },
  'POST /staff/relief-cycles/{id}/archive': async ({ app }) => {
    const f = await reliefAudit(app);
    const closed = await f.call('POST', '/staff/relief-cycles/' + f.c.id + '/close', f.sa, {
      client_uuid: randomUUID(),
      expected_version: f.c.version,
      reason: 'Generated audit close',
    });
    assert.equal(closed.statusCode, 200, closed.body);
    return {
      method: 'POST',
      url: '/staff/relief-cycles/' + f.c.id + '/archive',
      payload: { client_uuid: randomUUID(), expected_version: closed.json().version },
    };
  },
  'POST /staff/relief-cycles/{id}/unarchive': async ({ app }) => {
    const f = await reliefAudit(app);
    const closed = await f.call('POST', '/staff/relief-cycles/' + f.c.id + '/close', f.sa, {
      client_uuid: randomUUID(),
      expected_version: f.c.version,
      reason: 'Generated audit close',
    });
    const archived = await f.call('POST', '/staff/relief-cycles/' + f.c.id + '/archive', f.sa, {
      client_uuid: randomUUID(),
      expected_version: closed.json().version,
    });
    assert.equal(archived.statusCode, 200, archived.body);
    return {
      method: 'POST',
      url: '/staff/relief-cycles/' + f.c.id + '/unarchive',
      payload: { client_uuid: randomUUID(), expected_version: archived.json().version },
    };
  },
  'PATCH /staff/relief-warehouses/{id}': async ({ app }) => {
    const f = await reliefAudit(app);
    return {
      method: 'PATCH',
      url: '/staff/relief-warehouses/' + f.w.id,
      payload: { client_uuid: randomUUID(), expected_version: f.w.version, data: { ...f.warehouseData, name: 'Generated audit rename' } },
    };
  },
  'PATCH /staff/relief-items/{id}': async ({ app }) => {
    const f = await reliefAudit(app);
    return {
      method: 'PATCH',
      url: '/staff/relief-items/' + f.i.id,
      payload: { client_uuid: randomUUID(), expected_version: f.i.version, data: { ...f.itemData, name: 'Generated audit rename' } },
    };
  },
  'PATCH /staff/relief-cycles/{id}': async ({ app }) => {
    const f = await reliefAudit(app);
    return {
      method: 'PATCH',
      url: '/staff/relief-cycles/' + f.c.id,
      payload: { client_uuid: randomUUID(), expected_version: f.c.version, data: { ...f.cycleData, name: 'Generated audit rename' } },
    };
  },
  'POST /staff/relief-lots': async ({ app }) => {
    const f = await reliefAudit(app);
    return {
      method: 'POST',
      url: '/staff/relief-lots',
      payload: { client_uuid: randomUUID(), data: { ...f.lotData, lot_code: randomUUID() } },
    };
  },
  'POST /staff/relief-requests': async ({ app }) => {
    const f = await reliefAudit(app);
    return { method: 'POST', url: '/staff/relief-requests', payload: { client_uuid: randomUUID(), fields: f.fields, private_note: '' } };
  },
  'PATCH /staff/relief-requests/{id}': async ({ app }) => {
    const f = await reliefAudit(app);
    const d = await f.draft();
    return {
      method: 'PATCH',
      url: d.path,
      payload: { client_uuid: randomUUID(), expected_version: 1, fields: { ...f.fields, quantity: '2' }, private_note: '' },
    };
  },
  'POST /staff/relief-requests/{id}/submit': async ({ app }) => {
    const f = await reliefAudit(app);
    const d = await f.draft();
    return { method: 'POST', url: d.path + '/submit', payload: { client_uuid: randomUUID(), expected_version: 1 }, expectedStatus: 503 };
  },
  'POST /staff/relief-requests/{id}/reviews': async ({ app }) => {
    const f = await reliefAudit(app);
    const d = await f.draft();
    return {
      method: 'POST',
      url: d.path + '/reviews',
      payload: {
        client_uuid: randomUUID(),
        expected_request_version: 1,
        expected_review_version: 0,
        disposition: 'recommendation',
        reason: 'Generated administrative recommendation',
        source: 'Generated documented review',
      },
    };
  },
  'POST /staff/relief-lots/{id}/opening': async ({ app }) => {
    const f = await stockAudit(app);
    return { method: 'POST', url: f.path + '/opening', payload: f.payload };
  },
  'POST /staff/relief-lots/{id}/receive': async ({ app }) => {
    const f = await stockAudit(app, true);
    return { method: 'POST', url: f.path + '/receive', payload: f.payload };
  },
  'POST /staff/relief-lots/{id}/adjust': async ({ app }) => {
    const f = await reliefAudit(app);
    assert.equal(
      (
        await f.call('POST', '/staff/relief-lots/' + f.lot.id + '/opening', f.sa, {
          client_uuid: randomUUID(),
          expected_version: 1,
          expected_item_version: f.i.version,
          fields: {
            quantity: '0',
            source: 'Generated audit opening',
            reason: 'Generated opening',
            occurred_at: app.deps.clock.now().toISOString(),
          },
        })
      ).statusCode,
      200,
    );
    const target = await f.call('GET', '/staff/relief-access-targets/sa', f.sa);
    assert.equal(target.statusCode, 200);
    assert.equal(
      (
        await f.call('PUT', '/staff/relief-access/' + target.json().target.profile_id, f.sa, {
          expected_version: target.json().access.version,
          office_ids: [f.office.id],
          warehouse_ids: [f.w.id],
        })
      ).statusCode,
      200,
    );
    return {
      method: 'POST',
      url: '/staff/relief-lots/' + f.lot.id + '/adjust',
      payload: {
        client_uuid: randomUUID(),
        expected_version: 2,
        expected_item_version: f.i.version,
        fields: {
          counted_on_hand: '1.250',
          source: 'Generated audit count',
          reason: 'Generated reconciliation',
          occurred_at: app.deps.clock.now().toISOString(),
        },
      },
    };
  },
  'POST /staff/relief-lots/{id}/quarantine': async ({ app }) => {
    const f = await inventoryAudit(app);
    return {
      method: 'POST',
      url: f.path + '/quarantine',
      payload: { client_uuid: randomUUID(), expected_version: 2, quantity: '1', reason: 'Generated damaged sacks', direction: 'set_aside' },
    };
  },
  'POST /staff/relief-lots/{id}/expiry': async ({ app }) => {
    const f = await inventoryAudit(app, 'unknown');
    return {
      method: 'POST',
      url: f.path + '/expiry',
      payload: {
        client_uuid: randomUUID(),
        expected_version: 2,
        expiry_kind: 'known',
        expires_on: '2027-06-30',
        reason: 'Generated pack check',
      },
    };
  },
  'POST /staff/relief-lots/{id}/transfer': async ({ app }) => {
    const f = await inventoryAudit(app);
    const other = await f.call('POST', '/staff/relief-warehouses', f.sa, {
      client_uuid: randomUUID(),
      data: { ...f.warehouseData, name: 'Generated second warehouse' },
    });
    assert.equal(other.statusCode, 200, other.body);
    return {
      method: 'POST',
      url: f.path + '/transfer',
      payload: { client_uuid: randomUUID(), expected_version: 2, to_warehouse_id: other.json().id, quantity: '1', reference: 'DR-0001' },
    };
  },
  'PUT /staff/evacuation-office-access/{id}': async ({ app }) => {
    const f = await evacAudit(app);
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
    const existing = await app.deps.store.repo(C.evacuationAccess).findOne({ person_id: 'viewer' });
    return {
      method: 'PUT',
      url: '/staff/evacuation-office-access/' + profile.id,
      payload: { expected_version: existing?.version ?? 0, office_ids: [f.office.id], receiving_centre_ids: [f.b.id] },
    };
  },
  'POST /staff/evacuation-qr-lookup': async ({ app }) => {
    const f = await evacAudit(app);
    const account = (await app.deps.store.repo(C.residentAccounts).get(f.identity.owner_account_id))!;
    const card = (await app.deps.store.repo(C.residentIds).findOne({ account_id: account.id }))!;
    app.config.ID_QR_APPROVED = true;
    return {
      method: 'POST',
      url: '/staff/evacuation-qr-lookup',
      payload: {
        office_id: f.office.id,
        token: app.deps.idSigner.sign({
          v: 1,
          n: card.number,
          g: card.generation,
          exp: card.valid_until,
          iat: Math.floor(app.deps.clock.now().getTime() / 1000),
        }),
      },
    };
  },
  'POST /staff/evacuation-families': async ({ app }) => {
    const s = await evacSubject(app);
    return {
      method: 'POST',
      url: '/staff/evacuation-families',
      payload: { client_uuid: randomUUID(), family_id: s.familyId, office_id: s.office.id },
    };
  },
  'POST /staff/evacuation-families/{id}/drafts': async ({ app }) => {
    const f = await evacAudit(app);
    return {
      method: 'POST',
      url: f.path + '/drafts',
      payload: {
        client_uuid: randomUUID(),
        expected_version: 1,
        fields: {
          purpose: 'arrival',
          member_ids: f.identity.member_ids,
          placement: f.place(f.a),
          transfer_id: null,
          destination: 'Synthetic destination',
          follow_up: 'Synthetic follow-up',
        },
      },
    };
  },
  'PUT /staff/evacuation-drafts/{id}': async ({ app }) => {
    const f = await evacAudit(app);
    const d = await f.draft('arrival');
    return {
      method: 'PUT',
      url: '/staff/evacuation-drafts/' + d.id,
      payload: {
        client_uuid: randomUUID(),
        expected_version: d.version,
        fields: {
          purpose: 'arrival',
          member_ids: d.member_ids,
          placement: d.placement,
          transfer_id: null,
          destination: 'Synthetic revised destination',
          follow_up: 'Synthetic follow-up',
        },
      },
    };
  },
  'POST /staff/evacuation-drafts/{id}/confirm': async ({ app }) => {
    const f = await evacAudit(app);
    const d = await f.draft('arrival');
    return {
      method: 'POST',
      url: '/staff/evacuation-drafts/' + d.id + '/confirm',
      payload: {
        client_uuid: randomUUID(),
        expected_version: d.version,
        physical_confirmed: true,
        identity: { kind: 'manual', source: 'Synthetic actual attestation' },
      },
    };
  },
  'POST /staff/evacuation-families/{id}/arrive': async ({ app }) => {
    const f = await evacAudit(app);
    const d = await f.draft('arrival');
    return {
      method: 'POST',
      url: f.path + '/arrive',
      payload: { client_uuid: randomUUID(), expected_version: 1, draft_id: d.id, centre_versions: await f.versions() },
    };
  },
  'POST /staff/evacuation-families/{id}/transfers': async ({ app }) => {
    const f = await evacAudit(app);
    await f.arriveAll();
    return {
      method: 'POST',
      url: f.path + '/transfers',
      payload: {
        client_uuid: randomUUID(),
        expected_version: (await f.current()).version,
        transfer_id: randomUUID(),
        member_ids: f.identity.member_ids,
        destination: f.place(f.b),
        centre_versions: await f.versions(),
      },
    };
  },
  'POST /staff/evacuation-families/{id}/depart': async ({ app }) => {
    const f = await evacAudit(app);
    await f.arriveAll();
    const transfer_id = randomUUID();
    const reserve = await f.call('POST', f.path + '/transfers', f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.current()).version,
      transfer_id,
      member_ids: f.identity.member_ids,
      destination: f.place(f.b),
      centre_versions: await f.versions(),
    });
    assert.equal(reserve.statusCode, 200, reserve.body);
    const d = await f.draft('departure', f.identity.member_ids, null, transfer_id);
    return {
      method: 'POST',
      url: f.path + '/depart',
      payload: {
        client_uuid: randomUUID(),
        expected_version: (await f.current()).version,
        draft_id: d.id,
        centre_versions: await f.versions(),
      },
    };
  },
  'POST /staff/evacuation-families/{id}/receive': async ({ app }) => {
    const f = await evacAudit(app);
    await f.arriveAll();
    const transfer_id = randomUUID();
    const r = await f.call('POST', f.path + '/transfers', f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.current()).version,
      transfer_id,
      member_ids: f.identity.member_ids,
      destination: f.place(f.b),
      centre_versions: await f.versions(),
    });
    assert.equal(r.statusCode, 200, r.body);
    const d = await f.draft('departure', f.identity.member_ids, null, transfer_id);
    const dep = await f.call('POST', f.path + '/depart', f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.current()).version,
      draft_id: d.id,
      centre_versions: await f.versions(),
    });
    assert.equal(dep.statusCode, 200, dep.body);
    const receipt = await f.draft('receipt', f.identity.member_ids, f.place(f.b), transfer_id);
    return {
      method: 'POST',
      url: f.path + '/receive',
      payload: {
        client_uuid: randomUUID(),
        expected_version: (await f.current()).version,
        draft_id: receipt.id,
        centre_versions: await f.versions(),
      },
    };
  },
  'POST /staff/evacuation-families/{id}/cancel-transfer': async ({ app }) => {
    const f = await evacAudit(app);
    await f.arriveAll();
    const transfer_id = randomUUID();
    const r = await f.call('POST', f.path + '/transfers', f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await f.current()).version,
      transfer_id,
      member_ids: f.identity.member_ids,
      destination: f.place(f.b),
      centre_versions: await f.versions(),
    });
    assert.equal(r.statusCode, 200, r.body);
    return {
      method: 'POST',
      url: f.path + '/cancel-transfer',
      payload: {
        client_uuid: randomUUID(),
        expected_version: (await f.current()).version,
        transfer_id,
        centre_versions: await f.versions(),
      },
    };
  },
  'POST /staff/evacuation-families/{id}/checkout': async ({ app }) => {
    const f = await evacAudit(app);
    await f.arriveAll();
    const d = await f.draft('departure', f.identity.member_ids, null);
    return {
      method: 'POST',
      url: f.path + '/checkout',
      payload: {
        client_uuid: randomUUID(),
        expected_version: (await f.current()).version,
        draft_id: d.id,
        centre_versions: await f.versions(),
      },
    };
  },
  'POST /staff/evacuation-families/{id}/assistance': async ({ app }) => {
    const f = await evacAudit(app);
    return {
      method: 'POST',
      url: f.path + '/assistance',
      payload: {
        client_uuid: randomUUID(),
        expected_version: 1,
        fields: {
          kind: 'Synthetic',
          provider: 'Synthetic provider',
          occurred_at: app.deps.clock.now().toISOString(),
          follow_up: 'Synthetic follow-up',
          citizen_summary: 'Synthetic safe summary',
          private_note: 'Synthetic private note',
        },
      },
    };
  },
  'POST /staff/evacuation-assistance/{id}/complete': async ({ app }) => {
    const f = await evacAudit(app);
    const r = await f.call('POST', f.path + '/assistance', f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      fields: {
        kind: 'Synthetic',
        provider: 'Synthetic provider',
        occurred_at: app.deps.clock.now().toISOString(),
        follow_up: 'Synthetic follow-up',
        citizen_summary: 'Synthetic safe summary',
        private_note: 'Synthetic private note',
      },
    });
    assert.equal(r.statusCode, 200, r.body);
    return {
      method: 'POST',
      url: '/staff/evacuation-assistance/' + r.json().id + '/complete',
      payload: { client_uuid: randomUUID(), expected_version: r.json().version, source: 'Synthetic completed follow-up evidence' },
    };
  },
  'PUT /staff/alert-office-access/{personId}': async ({ app }) => ({
    method: 'PUT',
    url: '/staff/alert-office-access/viewer',
    payload: {
      expected_version: (await app.deps.store.repo(C.alertAccess).findOne({ person_id: 'viewer' }))?.version ?? 0,
      office_ids: [(await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!.id],
    },
  }),
  'POST /staff/alert-communities': async ({ app, sa }) => {
    const f = await alertFixture(app, sa);
    return {
      method: 'POST',
      url: '/staff/alert-communities',
      payload: {
        client_uuid: randomUUID(),
        data: {
          office_id: f.community.office_id,
          barangay_id: f.community.barangay_id,
          name: 'Audit canonical community ' + randomUUID(),
          provenance: f.community.provenance,
          active: true,
        },
      },
    };
  },
  'PATCH /staff/alert-communities/{id}': async ({ app, sa }) => {
    const f = await alertFixture(app, sa);
    return {
      method: 'PATCH',
      url: '/staff/alert-communities/' + f.community.id,
      payload: {
        client_uuid: randomUUID(),
        expected_version: f.community.version,
        data: {
          office_id: f.community.office_id,
          barangay_id: f.community.barangay_id,
          name: 'Corrected synthetic source ' + randomUUID(),
          provenance: { ...f.community.provenance, checked_at: app.deps.clock.now().toISOString() },
          active: true,
        },
      },
    };
  },
  'PUT /staff/alert-memberships/{userId}': async ({ app, sa }) => {
    const f = await alertFixture(app, sa);
    const m = (await app.deps.store.repo(C.alertMemberships).findOne({ community_id: f.community.id, user_id: f.account.user_id! }))!;
    return {
      method: 'PUT',
      url: '/staff/alert-memberships/' + f.account.user_id,
      payload: {
        client_uuid: randomUUID(),
        expected_version: m.version,
        community_id: f.community.id,
        provenance: { ...m.provenance, source: 'Renewed synthetic membership check', checked_at: app.deps.clock.now().toISOString() },
        active: true,
      },
    };
  },
  'PUT /staff/alert-communities/{id}/members/{userId}': async ({ app, sa }) => {
    const f = await alertFixture(app, sa);
    const m = (await app.deps.store.repo(C.alertMemberships).findOne({ community_id: f.community.id, user_id: f.account.user_id! }))!;
    return {
      method: 'PUT',
      url: `/staff/alert-communities/${f.community.id}/members/${f.account.user_id}`,
      payload: {
        client_uuid: randomUUID(),
        expected_version: m.version,
        provenance: { ...m.provenance, source: 'Renewed synthetic membership check', checked_at: app.deps.clock.now().toISOString() },
        active: true,
      },
    };
  },
  'POST /staff/alert-advisories': async ({ app, sa }) => {
    const f = await alertFixture(app, sa);
    return {
      method: 'POST',
      url: '/staff/alert-advisories',
      payload: { client_uuid: randomUUID(), content: { ...f.content, title: 'Fresh audit advisory ' + randomUUID() } },
    };
  },
  'PATCH /staff/alert-advisories/{id}': async ({ app, sa }) => {
    const f = await alertFixture(app, sa);
    return {
      method: 'PATCH',
      url: f.path,
      payload: {
        client_uuid: randomUUID(),
        expected_version: f.bundle.advisory.version,
        content: { ...f.content, title: 'Changed audit title ' + randomUUID() },
        reason: 'Explicit source correction',
      },
    };
  },
  'POST /staff/alert-advisories/{id}/review': async ({ app, sa }) => {
    const f = await alertFixture(app, sa);
    return {
      method: 'POST',
      url: f.path + '/review',
      payload: {
        client_uuid: randomUUID(),
        expected_version: f.bundle.advisory.version,
        checks: { audience: true, action: true, equivalence: true },
        source: 'Actual scoped audit review',
      },
    };
  },
  'POST /staff/alert-advisories/{id}/approve': async ({ app, sa }) => {
    const f = await alertFixture(app, sa);
    const b = await f.request('POST', f.path + '/review', {
      client_uuid: randomUUID(),
      expected_version: f.bundle.advisory.version,
      checks: { audience: true, action: true, equivalence: true },
      source: 'Audit checks',
    });
    return {
      method: 'POST',
      url: f.path + '/approve',
      payload: {
        client_uuid: randomUUID(),
        expected_version: b.advisory.version,
        checks: { audience: true, action: true, equivalence: true },
        source: 'Actual audit approval',
      },
    };
  },
  'POST /staff/alert-advisories/{id}/publish': async ({ app, sa }) => {
    const f = await alertFixture(app, sa, 'Approved', true);
    return {
      method: 'POST',
      url: f.path + '/publish',
      payload: { client_uuid: randomUUID(), expected_version: f.bundle.advisory.version, reason: 'Explicit public exercise publication' },
    };
  },
  'POST /staff/alert-advisories/{id}/withdraw': async ({ app, sa }) => {
    const f = await alertFixture(app, sa, 'Published');
    return {
      method: 'POST',
      url: f.path + '/withdraw',
      payload: { client_uuid: randomUUID(), expected_version: f.bundle.advisory.version, reason: 'Explicit exercise withdrawal' },
    };
  },
  'POST /staff/alert-advisories/{id}/supersede': async ({ app, sa }) => {
    const old = await alertFixture(app, sa, 'Published');
    const replacement = await alertFixture(app, sa, 'Published');
    return {
      method: 'POST',
      url: old.path + '/supersede',
      payload: {
        client_uuid: randomUUID(),
        expected_version: old.bundle.advisory.version,
        replacement_id: replacement.bundle.advisory.id,
        reason: 'Explicit current replacement',
      },
    };
  },
  'POST /staff/alert-advisories/{id}/outreach': async ({ app, sa }) => {
    const f = await alertFixture(app, sa, 'Approved');
    return {
      method: 'POST',
      url: f.path + '/outreach',
      payload: {
        client_uuid: randomUUID(),
        expected_version: f.bundle.advisory.version,
        community_id: f.community.id,
        source: 'Sourced audit focal confirmation',
        occurred_at: app.deps.clock.now().toISOString(),
      },
    };
  },
  'POST /staff/alert-advisories/{id}/followup': async ({ app, sa }) => {
    const f = await alertFixture(app, sa);
    return {
      method: 'POST',
      url: f.path + '/followup',
      payload: {
        client_uuid: randomUUID(),
        expected_version: f.bundle.advisory.version,
        community_id: f.community.id,
        owner_person_id: 'sa',
        finding: 'Missing contact or unknown membership',
        action: 'Accountable synthetic follow-up',
        due_on: manilaDate(app.deps.clock.now()),
      },
    };
  },
  'POST /staff/alert-followups/{id}/complete': async ({ app, sa }) => {
    const f = await alertFixture(app, sa, 'Published');
    const task = (await app.deps.store.repo(C.alertFollowups).findOne({ advisory_id: f.bundle.advisory.id }))!;
    return {
      method: 'POST',
      url: '/staff/alert-followups/' + task.id + '/complete',
      payload: {
        client_uuid: randomUUID(),
        expected_version: task.version,
        advisory_expected_version: f.bundle.advisory.version,
        source: 'Explicit task evidence, not delivery',
      },
    };
  },
  'POST /staff/alert-advisories/{id}/send': async ({ app, sa }) => {
    app.deps.alertTransport = new LocalSandboxAlertTransport(Buffer.alloc(32, 74));
    const f = await alertFixture(app, sa, 'Published');
    return {
      method: 'POST',
      url: f.path + '/send',
      payload: { client_uuid: randomUUID(), expected_version: f.bundle.advisory.version, channels: ['sms'] },
    };
  },
  'POST /staff/alert-advisories/{id}/retry': async ({ app, sa }) => {
    app.deps.alertTransport = new LocalSandboxAlertTransport(Buffer.alloc(32, 75));
    const f = await alertFixture(app, sa, 'Published');
    const sent = await f.request('POST', f.path + '/send', {
      client_uuid: randomUUID(),
      expected_version: f.bundle.advisory.version,
      channels: ['sms'],
    });
    const d = sent.deliveries[0];
    await app.deps.store
      .repo(C.alertDeliveries)
      .update(d.id, { state: 'failed', retry_eligible: true, error: 'Synthetic known non-delivery fixture' });
    return {
      method: 'POST',
      url: f.path + '/retry',
      payload: { client_uuid: randomUUID(), expected_version: sent.advisory_version, channels: ['sms'], delivery_ids: [d.id] },
    };
  },
  'POST /staff/alert-legacy-advisories/{id}/adopt': async ({ app, sa }) => {
    const f = await alertFixture(app, sa, 'Draft', true);
    const legacy = await app.deps.store.repo(C.advisories).insert({
      title: f.content.title,
      body: f.content.body,
      level: f.content.level,
      audience_barangays: [],
      status: 'Archived',
      created_by: 'Historical source',
      published_at: null,
      published_by: null,
      expires_at: null,
      notified: 0,
    });
    return {
      method: 'POST',
      url: '/staff/alert-legacy-advisories/' + legacy.id + '/adopt',
      payload: {
        client_uuid: randomUUID(),
        expected_version: legacy.version,
        content: f.content,
        reason: 'Explicit retained legacy adoption',
      },
    };
  },
  'PUT /staff/command-office-access/{personId}': async ({ app }) => {
    const old = await app.deps.store.repo(C.commandAccess).findOne({ person_id: 'viewer' }),
      office = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!.id;
    return {
      method: 'PUT',
      url: '/staff/command-office-access/viewer',
      payload: { expected_version: old?.version ?? 0, office_ids: old?.office_ids.includes(office) ? [] : [office] },
    };
  },
  'POST /staff/command-incidents': async ({ app, sa }) => {
    const f = await commandFixture(app, sa);
    return {
      method: 'POST',
      url: '/staff/command-incidents',
      payload: {
        client_uuid: randomUUID(),
        event_id: null,
        office_id: f.office.id,
        barangay_id: f.bundle.incident.barangay_id,
        source: 'hotline',
        reporter: 'Synthetic caller',
        data: commandData(),
      },
    };
  },
  'PATCH /staff/command-incidents/{id}': async ({ app, sa }) => {
    const f = await commandFixture(app, sa);
    return {
      method: 'PATCH',
      url: f.path,
      payload: {
        client_uuid: randomUUID(),
        expected_version: f.bundle.incident.version,
        data: { ...f.bundle.incident.assessment, description: 'Material synthetic correction ' + randomUUID() },
        reason: 'Correct intake evidence',
      },
    };
  },
  // Sakuna step 6: link a report to a disaster without resetting its phase.
  'POST /staff/command-incidents/{id}/disaster': async ({ app, sa }) => {
    const f = await commandFixture(app, sa, 'validated');
    const d = await app.inject({
      method: 'POST',
      url: '/api/v1/staff/disasters',
      headers: sa,
      payload: {
        client_uuid: randomUUID(),
        name: 'Sample typhoon',
        hazard: 'typhoon',
        level: 'signal_3',
        state: 'active',
        started_on: '2026-11-19',
        source: 'Sample bulletin',
      },
    });
    return {
      method: 'POST',
      url: `${f.path}/disaster`,
      payload: { client_uuid: randomUUID(), expected_version: f.bundle.incident.version, event_id: d.json().id },
    };
  },
  'POST /staff/command-incidents/{id}/verify': async ({ app, sa }) => {
    const f = await commandFixture(app, sa);
    return {
      method: 'POST',
      url: `${f.path}/verify`,
      payload: { client_uuid: randomUUID(), expected_version: f.bundle.incident.version, triage: f.triage },
    };
  },
  'POST /staff/command-incidents/{id}/dispatch': async ({ app, sa }) => {
    const f = await commandFixture(app, sa, 'dispatched');
    const allocated = await app.deps.store.repo(C.commandResources).require(f.resource.id);
    await f.request('POST', `${f.path}/cancel`, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      reason: 'Prepare independent dispatch audit fixture',
      resource_versions: { [allocated.id]: allocated.version },
    });
    const resource = await f.request('POST', `/staff/command-resources/${allocated.id}/readiness`, {
      client_uuid: randomUUID(),
      expected_version: (await app.deps.store.repo(C.commandResources).require(allocated.id)).version,
      readiness: {
        state: 'available',
        source: 'Fresh synthetic inspection',
        checked_at: app.deps.clock.now().toISOString(),
        expires_at: new Date(app.deps.clock.now().getTime() + 3600000).toISOString(),
        roster_checked: true,
        equipment_checked: true,
        comms_checked: true,
      },
    });
    return {
      method: 'POST',
      url: `${f.path}/dispatch`,
      payload: {
        client_uuid: randomUUID(),
        expected_version: (await app.deps.store.repo(C.commandCases).require(f.own.id)).version,
        resources: [{ resource_id: resource.id, expected_version: resource.version, quantity: 1 }],
        lead_person_id: resource.lead_person_id,
        instructions: 'Synthetic audit dispatch',
        suitability_attested: true,
        proposed_destination: '',
      },
    };
  },
  'POST /staff/command-incidents/{id}/cancel': async ({ app, sa }) => {
    const f = await commandFixture(app, sa, 'dispatched');
    const r = await app.deps.store.repo(C.commandResources).require(f.resource.id);
    return {
      method: 'POST',
      url: `${f.path}/cancel`,
      payload: {
        client_uuid: randomUUID(),
        expected_version: f.bundle.incident.version,
        reason: 'Synthetic cancelled dispatch',
        resource_versions: { [r.id]: r.version },
      },
    };
  },
  'POST /staff/command-incidents/{id}/response': async ({ app, sa }) => {
    const f = await commandFixture(app, sa, 'dispatched');
    return {
      method: 'POST',
      url: `${f.path}/response`,
      payload: {
        client_uuid: randomUUID(),
        expected_version: f.bundle.incident.version,
        action: 'arrived',
        occurred_at: app.deps.clock.now().toISOString(),
        notes: 'Synthetic actual response',
        people: 0,
        evidence_ids: [],
      },
    };
  },
  'POST /staff/command-incidents/{id}/closure': async ({ app, sa }) => {
    const f = await commandFixture(app, sa, 'closure_review');
    const body = f.bundle.incident.closure;
    const returned = await f.request('POST', `${f.path}/review`, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      decision: 'return',
      reason: 'Synthetic correction',
      evidence_attested: false,
    });
    const { response_revision: _r, proposed_by_user_id: _u, proposed_at: _a, ...closure } = body;
    return {
      method: 'POST',
      url: `${f.path}/closure`,
      payload: { client_uuid: randomUUID(), expected_version: returned.incident.version, closure },
    };
  },
  'POST /staff/command-incidents/{id}/review': async ({ app, sa }) => {
    const f = await commandFixture(app, sa, 'closure_review');
    const reviewer = await commandReviewer(app, sa, f.office.id);
    return {
      method: 'POST',
      url: `${f.path}/review`,
      headers: reviewer,
      payload: {
        client_uuid: randomUUID(),
        expected_version: f.bundle.incident.version,
        decision: 'approve',
        reason: 'Independent closure audit',
        evidence_attested: true,
        evidence_digest: f.bundle.evidence_digest,
      },
    };
  },
  'POST /staff/command-resources': async ({ app, sa }) => {
    const f = await commandFixture(app, sa);
    return {
      method: 'POST',
      url: '/staff/command-resources',
      payload: { client_uuid: randomUUID(), ...resourceData(f.office.id, f.bundle.incident.barangay_id) },
    };
  },
  'PATCH /staff/command-resources/{id}': async ({ app, sa }) => {
    const f = await commandFixture(app, sa);
    const data = resourceData(f.office.id, f.bundle.incident.barangay_id);
    const r = await f.request('POST', '/staff/command-resources', { client_uuid: randomUUID(), ...data });
    return {
      method: 'PATCH',
      url: `/staff/command-resources/${r.id}`,
      payload: {
        client_uuid: randomUUID(),
        expected_version: r.version,
        data: { ...data, notes: 'Material synthetic resource correction' },
      },
    };
  },
  'POST /staff/command-resources/{id}/readiness': async ({ app, sa }) => {
    const f = await commandFixture(app, sa);
    const r = await f.request('POST', '/staff/command-resources', {
      client_uuid: randomUUID(),
      ...resourceData(f.office.id, f.bundle.incident.barangay_id),
    });
    return {
      method: 'POST',
      url: `/staff/command-resources/${r.id}/readiness`,
      payload: {
        client_uuid: randomUUID(),
        expected_version: r.version,
        readiness: {
          state: 'available',
          source: 'Synthetic readiness audit',
          checked_at: app.deps.clock.now().toISOString(),
          expires_at: new Date(app.deps.clock.now().getTime() + 3600000).toISOString(),
          roster_checked: true,
          equipment_checked: true,
          comms_checked: true,
        },
      },
    };
  },
  'POST /staff/command-incidents/{id}/handoff': async ({ app, sa }) => {
    const f = await commandFixture(app, sa, 'responding');
    await commandReviewer(app, sa, f.office.id);
    return {
      method: 'POST',
      url: `${f.path}/handoff`,
      payload: {
        client_uuid: randomUUID(),
        expected_version: f.bundle.incident.version,
        destination_office_id: f.office.id,
        receiver_person_id: 'viewer',
        summary: 'Synthetic receiving coordination',
        reference: 'SYNTHETIC-RECEIVE',
      },
    };
  },
  'POST /staff/command-receiving/{id}/acknowledge': async ({ app, sa }) => {
    const f = await commandFixture(app, sa, 'responding');
    const reviewer = await commandReviewer(app, sa, f.office.id);
    const sent = await f.request('POST', `${f.path}/handoff`, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      destination_office_id: f.office.id,
      receiver_person_id: 'viewer',
      summary: 'Synthetic receiving coordination',
      reference: 'SYNTHETIC-RECEIVE',
    });
    const h = await app.deps.store.repo(C.commandHandoffs).require(sent.incident.current_handoff_id);
    return {
      method: 'POST',
      url: `/staff/command-receiving/${h.id}/acknowledge`,
      headers: reviewer,
      payload: {
        client_uuid: randomUUID(),
        expected_version: sent.incident.version,
        handoff_expected_version: h.version,
        acknowledgement: 'Synthetic real receiver confirms',
      },
    };
  },
  'POST /staff/command-legacy-incidents/{id}/adopt': async (c) => {
    const id = await incident(c);
    const old = await c.app.deps.store.repo(C.incidents).require(id);
    const office = (await c.app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    return {
      method: 'POST',
      url: `/staff/command-legacy-incidents/${id}/adopt`,
      payload: {
        client_uuid: randomUUID(),
        expected_version: old.version,
        office_id: office.id,
        event_id: null,
        reason: 'Explicit synthetic legacy adoption',
      },
    };
  },
  'POST /staff/disaster-reports': async ({ app, sa }) => {
    const f = await reportFixture(app, sa);
    return { method: 'POST', url: '/staff/disaster-reports', payload: { ...f.body, client_uuid: randomUUID() } };
  },
  'PUT /staff/report-office-access/{personId}': async ({ app }) => ({
    method: 'PUT',
    url: '/staff/report-office-access/viewer',
    payload: {
      expected_version: (await app.deps.store.repo(C.reportAccess).findOne({ person_id: 'viewer' }))?.version ?? 0,
      office_ids: [(await app.deps.store.repo(C.offices).find({ limit: 1 }))[0]!.id],
    },
  }),
  'POST /staff/report-improvements': async ({ app, sa }) => {
    const f = await improvementFixture(app, sa);
    return { method: 'POST', url: '/staff/report-improvements', payload: { ...f.createBody, client_uuid: randomUUID() } };
  },
  'PATCH /staff/report-improvements/{id}': async ({ app, sa }) => {
    const f = await improvementFixture(app, sa);
    return {
      method: 'PATCH',
      url: `/staff/report-improvements/${f.improvement.id}`,
      payload: {
        client_uuid: randomUUID(),
        expected_version: f.improvement.version,
        plan: { ...f.plan, success_measure: 'One revised measurable outcome' },
      },
    };
  },
  'POST /staff/report-improvements/{id}/close': async ({ app, sa }) => {
    const f = await improvementFixture(app, sa);
    return {
      method: 'POST',
      url: `/staff/report-improvements/${f.improvement.id}/close`,
      payload: {
        client_uuid: randomUUID(),
        expected_version: f.improvement.version,
        evidence: 'Measured synthetic completion',
        attested: true,
      },
    };
  },
  'PUT /staff/sitrep-schedule': async ({ app }) => ({
    method: 'PUT',
    url: '/staff/sitrep-schedule',
    payload: {
      expected_version: (await app.deps.store.repo(C.systemSettings).findOne({ key: 'sitrep_schedule' }))?.version ?? 0,
      highest_hours: 2,
      middle_hours: 6,
      monitoring_hours: 12,
    },
  }),
  'PUT /staff/disasters/{id}/teams/{centreId}': async ({ app, sa }) => {
    const f = await damageFixture(app, sa);
    if (!(await app.deps.store.repo(C.evacuationCentres).find({ limit: 1 })).length) await seedDemoCentres(app);
    const centre = (await app.deps.store.repo(C.evacuationCentres).find({ limit: 1 }))[0]!;
    return {
      method: 'PUT',
      url: `/staff/disasters/${f.event.id}/teams/${centre.id}`,
      payload: { expected_version: 0, members: [{ person_id: 'mdrrmo1', role: 'leader' }] },
    };
  },
  // Sakuna step 7: barangay updates (an arrival, so no registry fixture is needed; the decided one is stored as sent by another staff member).
  'POST /staff/barangay-updates': async ({ app }) => {
    const tawad = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!;
    return {
      method: 'POST',
      url: '/staff/barangay-updates',
      payload: {
        client_uuid: randomUUID(),
        kind: 'moved_in',
        barangay_id: tawad.id,
        event_on: manilaDate(app.deps.clock.now()),
        arrival: { head_name: 'Audit Sample', people: 2, came_from: 'Mandaon' },
      },
    };
  },
  'POST /staff/barangay-updates/{id}/decision': async ({ app }) => {
    const tawad = (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!;
    const u = await app.deps.store.repo(C.barangayUpdates).insert({
      kind: 'moved_in',
      status: 'Pending Review',
      barangay_id: tawad.id,
      barangay: tawad.name,
      event_on: manilaDate(app.deps.clock.now()),
      person: null,
      family_id: null,
      child: null,
      moved_to: null,
      arrival: { head_name: 'Audit Sample', people: 2, came_from: 'Mandaon', purok: '' },
      proof_kind: null,
      supporting_kind: null,
      proof_file_ids: [],
      note: '',
      client_uuid: randomUUID(),
      actor_user_id: 'synthetic-sender',
      acting_person_id: 'tawad1',
      submitted_by_name: 'Brgy. Tawad Staff 1',
      reviewed_by_user_id: null,
      reviewed_by_name: null,
      reviewed_at: null,
      decision_reason: null,
      effect: null,
    });
    return {
      method: 'POST',
      url: '/staff/barangay-updates/' + u.id + '/decision',
      payload: { expected_version: u.version, decision: 'approve' },
    };
  },
  'POST /staff/disasters/{id}/sitreps': async ({ app, sa }) => {
    const f = await damageFixture(app, sa);
    return { method: 'POST', url: `/staff/disasters/${f.event.id}/sitreps`, payload: { client_uuid: randomUUID() } };
  },
  'POST /staff/disasters': async ({ app }) => ({
    method: 'POST',
    url: '/staff/disasters',
    payload: {
      client_uuid: randomUUID(),
      name: `Synthetic disaster ${randomUUID()}`,
      hazard: 'typhoon',
      level: 'signal_2',
      state: 'active',
      started_on: manilaDate(app.deps.clock.now()),
      source: 'Synthetic fixture',
    },
  }),
  // Historical imports: reading and checking a file write nothing; each other write leaves one row.
  'POST /staff/imports/{kind}/parse': async () => ({
    method: 'POST',
    url: '/staff/imports/residents/parse',
    payload: { filename: 'audit.csv', content_base64: Buffer.from(IMPORT_CSV).toString('base64') },
    expectedNoAudit: true,
  }),
  'POST /staff/imports/{kind}/check': async ({ app, sa }) => {
    const f = await historicalImport(app, sa);
    return { method: 'POST', url: '/staff/imports/residents/check', payload: { mapping: f.mapping, rows: f.rows }, expectedNoAudit: true };
  },
  'POST /staff/residents': async () => ({
    method: 'POST',
    url: '/staff/residents',
    payload: { firstName: 'Audit', lastName: 'Encoder', birthdate: '1990-01-02', sex: 'Female', barangay: 'Tawad', classes: [] },
  }),
  'POST /staff/imports': async ({ app, sa }) => {
    const f = await historicalImport(app, sa);
    return {
      method: 'POST',
      url: '/staff/imports',
      payload: { client_uuid: randomUUID(), kind: 'residents', filename: 'audit.csv', mapping: f.mapping },
    };
  },
  'POST /staff/imports/{id}/rows': async ({ app, sa }) => {
    const f = await historicalImport(app, sa);
    return { method: 'POST', url: `/staff/imports/${f.id}/rows`, payload: { rows: f.rows } };
  },
  'POST /staff/imports/{id}/finish': async ({ app, sa }) => {
    const f = await historicalImport(app, sa, true);
    return { method: 'POST', url: `/staff/imports/${f.id}/finish`, payload: {} };
  },
  'POST /staff/imports/{id}/undo': async ({ app, sa }) => {
    const f = await historicalImport(app, sa, true);
    return { method: 'POST', url: `/staff/imports/${f.id}/undo`, payload: { reason: 'Audit coverage undo' } };
  },
  'POST /staff/requests/{id}/link-resident': async ({ app }) => {
    const r = await importedTulong(app);
    return {
      method: 'POST',
      url: `/staff/requests/${r.id}/link-resident`,
      payload: { expected_version: r.version, account_id: r.accountId },
    };
  },
  'PATCH /staff/disasters/{id}': async ({ app, sa }) => {
    const f = await damageFixture(app, sa);
    return { method: 'PATCH', url: `/staff/disasters/${f.event.id}`, payload: { expected_version: f.event.version, level: 'signal_3' } };
  },
  'POST /staff/damage-events': async ({ app }) => ({
    method: 'POST',
    url: '/staff/damage-events',
    payload: {
      client_uuid: randomUUID(),
      name: `Synthetic audit ${randomUUID()}`,
      started_on: manilaDate(app.deps.clock.now()),
      source: 'Synthetic fixture',
    },
  }),
  'PUT /staff/damage-office-access/{personId}': async ({ app }) => ({
    method: 'PUT',
    url: '/staff/damage-office-access/viewer',
    payload: {
      expected_version: (await app.deps.store.repo(C.damageAccess).findOne({ person_id: 'viewer' }))?.version ?? 0,
      office_ids: [(await app.deps.store.repo(C.offices).find({ limit: 1 }))[0]!.id],
    },
  }),
  'POST /staff/damage-assessments': async ({ app, sa }) => {
    const f = await damageFixture(app, sa);
    const barangay = (await app.deps.store.repo(C.barangays).findOne({ name: 'Bacolod' }))!;
    return {
      method: 'POST',
      url: '/staff/damage-assessments',
      payload: { client_uuid: randomUUID(), event_id: f.event.id, barangay_id: barangay.id, office_id: f.office.id },
    };
  },
  'PATCH /staff/damage-assessments/{id}': async ({ app, sa }) => {
    const f = await damageFixture(app, sa);
    return {
      method: 'PATCH',
      url: f.path,
      payload: {
        client_uuid: randomUUID(),
        expected_version: f.b.assessment.version,
        data: { ...f.b.assessment.data, method: 'Synthetic revised method' },
      },
    };
  },
  'POST /staff/damage-assessments/{id}/submit': async ({ app, sa }) => {
    const f = await damageFixture(app, sa);
    return {
      method: 'POST',
      url: `${f.path}/submit`,
      payload: { client_uuid: randomUUID(), expected_version: f.b.assessment.version, source: 'Synthetic submit' },
    };
  },
  'POST /staff/damage-assessments/{id}/validate': async ({ app, sa }) => {
    const f = await damageFixture(app, sa, 'submitted');
    return {
      method: 'POST',
      url: `${f.path}/validate`,
      payload: {
        client_uuid: randomUUID(),
        expected_version: f.b.assessment.version,
        source: 'Synthetic review',
        evidence_attested: true,
        evidence_digest: f.b.evidence_digest,
      },
    };
  },
  'POST /staff/damage-assessments/{id}/correction': async ({ app, sa }) => {
    const f = await damageFixture(app, sa, 'validated');
    return {
      method: 'POST',
      url: `${f.path}/correction`,
      payload: {
        client_uuid: randomUUID(),
        expected_version: f.b.assessment.version,
        source: 'Synthetic review',
        reason: 'Recheck affected households',
      },
    };
  },
  'PATCH /staff/barangays/{id}/preparedness': async ({ app, sa }) => {
    const barangay = (await app.deps.store.repo(C.barangays).find({ limit: 1 }))[0]!;
    const url = `/staff/barangays/${barangay.id}/preparedness`;
    const current = (await app.inject({ method: 'GET', url: `/api/v1${url}`, headers: sa })).json();
    return {
      method: 'PATCH',
      url,
      payload: { expected_version: current.assessment.version, fields: { gaps: `Synthetic planning ${randomUUID()}` } },
    };
  },
  'PATCH /staff/barangays/{id}/preparedness/publication': async ({ app, sa }) => {
    const barangay = (await app.deps.store.repo(C.barangays).find({ limit: 1 }))[0]!;
    const url = `/staff/barangays/${barangay.id}/preparedness`;
    const call = (method: string, payload?: object) =>
      app.inject({ method: method as 'GET', url: `/api/v1${url}`, headers: sa, ...(payload ? { payload } : {}) });
    let current = (await call('GET')).json();
    current = (
      await call('PATCH', {
        expected_version: current.assessment.version,
        fields: {
          hazard: 'Synthetic planning hazard',
          risk: 'low',
          source: 'Synthetic source',
          assessed_on: manilaDate(app.deps.clock.now()),
          method: 'Synthetic recorded-category review',
          expires_on: '2099-12-31',
        },
      })
    ).json();
    // E2E 10 Dec 2026: someone other than the recorder (the Super Admin) validates.
    const granted = await app.inject({
      method: 'PUT',
      url: '/api/v1/staff/users/editor1/grants',
      headers: sa,
      payload: {
        scope: 'lgu',
        tabs: { sakuna: { subs: ['barangay-preparedness'], items: { 'Barangay preparedness': ['View', 'Edit', 'Publish'] } } },
      },
    });
    if (granted.statusCode !== 200) throw new Error(granted.body);
    const reviewer = bearer(await signIn(app, 'editor1@milagros-admin.test'));
    current = (
      await app.inject({
        method: 'PATCH',
        url: `/api/v1${url}`,
        headers: reviewer,
        payload: { expected_version: current.assessment.version, validation: { state: 'validated', source: 'Synthetic reviewer' } },
      })
    ).json();
    return { method: 'PATCH', url: `${url}/publication`, payload: { expected_version: current.assessment.version, published: true } };
  },
  'PATCH /staff/families/{id}/vulnerability': async (c) => {
    const h = await villanueva(c);
    const f = (await c.app.deps.store.repo(C.families).findOne({ household_id: h.id }))!;
    const url = `/staff/families/${f.id}/vulnerability`;
    const current = await c.app.inject({ method: 'GET', url: `/api/v1${url}`, headers: c.sa });
    return {
      method: 'PATCH',
      url,
      payload: { expected_version: current.json().state.version, preferences: { pickup: `Synthetic audit ${randomUUID()}` } },
    };
  },
  'POST /staff/households': async () => ({
    method: 'POST',
    url: '/staff/households',
    payload: { head: 'MM-RES-2024-9113', family_name: 'Cruz' },
  }),
  'PATCH /staff/households/{id}': async (c) => ({
    method: 'PATCH',
    url: `/staff/households/${(await villanueva(c)).id}`,
    payload: { household: { monthly_income: `Audit ${randomUUID().slice(0, 8)}` } },
  }),
  'POST /staff/households/{id}/members': async (c) => ({
    method: 'POST',
    url: `/staff/households/${(await villanueva(c)).id}/members`,
    payload: { full_name: `Audit Added ${randomUUID()}`, relationship_to_head: 'Non-Relative' },
  }),
  'PATCH /staff/households/{id}/members/{memberId}': async (c) => {
    const { h, m } = await freshMember(c);
    return { method: 'PATCH', url: `/staff/households/${h.id}/members/${m.id}`, payload: { occupation: 'Audit occupation' } };
  },
  'DELETE /staff/households/{id}/members/{memberId}': async (c) => {
    const { h, m } = await freshMember(c);
    return { method: 'DELETE', url: `/staff/households/${h.id}/members/${m.id}` };
  },
  // Two fresh households: one of them is closed by it.
  'POST /staff/households/{id}/combine': async ({ app, sa }) => {
    const call = caller(app);
    const homes: string[] = [];
    for (const birthdate of ['1979-02-03', '1981-04-05']) {
      const person = { firstName: 'Audit', lastName: `Combine ${randomUUID()}`, birthdate, sex: 'Female', barangay: 'Tawad', classes: [] };
      const made = await call('POST', '/staff/residents', sa, person);
      assert.equal(made.statusCode, 201, made.body);
      homes.push((await app.deps.store.repo(C.households).findOne({ owner_account_id: made.json().id }))!.id);
    }
    const url = `/staff/households/${homes[0]}/combine`;
    const seen = await call('GET', `${url}?with=${homes[1]}`, sa);
    assert.equal(seen.statusCode, 200, seen.body);
    return {
      method: 'POST',
      url,
      payload: {
        other_id: homes[1],
        head_account_id: seen.json().head,
        seen: seen.json().seen,
        people: [{ person: 'head', relationship_to_head: 'Other Relative' }],
        remove_named: [],
      },
    };
  },
  // As the sample viewer: the Super Admin's own password is used by the other cases.
  'POST /staff/me/password': async ({ app }) => ({
    method: 'POST',
    url: '/staff/me/password',
    payload: { current_password: 'demo', new_password: 'Sample-Pass1' },
    headers: bearer(await signIn(app, 'viewer@milagros-admin.test')),
  }),
  'POST /staff/users': async () => ({
    method: 'POST',
    url: '/staff/users',
    payload: { name: 'Audit admin', email: 'audit@milagros-admin.test' },
  }),
  'PATCH /staff/users/{id}': async () => ({ method: 'PATCH', url: '/staff/users/tawad1', payload: { role_title: 'Secretary' } }),
  'DELETE /staff/users/{id}': async () => ({ method: 'DELETE', url: '/staff/users/editor1' }),
  'POST /staff/users/{id}/apply-role': async () => ({
    method: 'POST',
    url: '/staff/users/mswdo2/apply-role',
    payload: { role_key: 'auditor' },
  }),
  'PUT /staff/users/{id}/grants': async () => ({ method: 'PUT', url: '/staff/users/viewer/grants', payload: { tabs: {} } }),
  'POST /staff/roles': async () => ({
    method: 'POST',
    url: '/staff/roles',
    payload: { title: 'Audit role create', scope: 'lgu', grant: {} },
  }),
  'PATCH /staff/roles/{key}': async () => ({ method: 'PATCH', url: '/staff/roles/auditor', payload: { note: 'Audit coverage' } }),
  'POST /staff/roles/{key}/restore': async ({ app }) => {
    await app.deps.store.run((tx) =>
      tx.repo(C.roles).insert({
        key: 'audit-role-restore',
        title: 'Audit role restore',
        office: '',
        group: 'Custom',
        level: 'Staff',
        basis: 'test',
        listed: true,
        scope: 'lgu',
        note: null,
        grant: {},
        customized_at: '2026-12-19T00:00:00.000Z',
        deleted_at: '2026-12-19T00:00:00.000Z',
      }),
    );
    return { method: 'POST', url: '/staff/roles/audit-role-restore/restore' };
  },
  'POST /staff/roles/{key}/reset': async ({ app }) => {
    const roles = app.deps.store.repo(C.roles);
    const role = (await roles.findOne({ key: 'auditor' }))!;
    await roles.update(role.id, { note: 'Changed here', customized_at: '2026-12-26T00:00:00.000Z' });
    return { method: 'POST', url: '/staff/roles/auditor/reset', payload: {} };
  },
  'DELETE /staff/roles/{key}': async ({ app }) => {
    await app.deps.store.run((tx) =>
      tx.repo(C.roles).insert({
        key: 'audit-role-delete',
        title: 'Audit role delete',
        office: '',
        group: 'Custom',
        level: 'Staff',
        basis: 'test',
        listed: true,
        scope: 'lgu',
        note: null,
        grant: {},
        built_in: false,
        customized_at: null,
      }),
    );
    return { method: 'DELETE', url: '/staff/roles/audit-role-delete' };
  },
  'POST /staff/access/reset': async () => ({ method: 'POST', url: '/staff/access/reset' }),
  'POST /staff/view-as/{id}': async () => ({ method: 'POST', url: '/staff/view-as/tawad1' }),
  'PATCH /staff/residents/{id}': async () => ({
    method: 'PATCH',
    url: '/staff/residents/MM-RES-2024-9001',
    payload: { occupation: 'Farmer' },
  }),
  'POST /staff/residents/{id}/transfer': async () => ({
    method: 'POST',
    url: '/staff/residents/MM-RES-2024-9001/transfer',
    payload: { barangay: 'Tawad', reason: 'Moved house' },
  }),
  // BE-24: removing a resident's mobile number (with a reason) is audited (resident.mobile_remove).
  'POST /staff/residents/{id}/mobile/remove': async () => ({
    method: 'POST',
    url: '/staff/residents/MM-RES-2024-9001/mobile/remove',
    payload: { reason: 'SIM lost (sample)' },
  }),
  'POST /staff/verification/{id}/decision': async ({ app }) => {
    const acct = await app.deps.store.repo(C.residentAccounts).findOne({ resident_no: 'MM-RES-2024-9002-DUP' });
    const sub = await app.deps.store.repo(C.verificationSubmissions).findOne({ account_id: acct!.id });
    return {
      method: 'POST',
      url: `/staff/verification/${sub!.id}/decision`,
      payload: { decision: 'reject', reason: 'Duplicate of a verified account.', fixes: 'Sign in with your original account.' },
    };
  },
  'PUT /staff/services/{key}/processing-days': async () => ({
    method: 'PUT',
    url: '/staff/services/dokyu_cedula/processing-days',
    payload: { processing_days_max: 3 },
  }),
  'PUT /staff/tulong-programmes/{key}/budget': async () => ({
    method: 'PUT',
    url: '/staff/tulong-programmes/tulong_tupad/budget',
    payload: { period_from: '2026-01-01', period_to: '2026-12-31', amount_centavos: 1_000_000 },
  }),
  'DELETE /staff/tulong-programmes/{key}/budget': async ({ app, sa }) => {
    const r = await caller(app)('PUT', '/staff/tulong-programmes/tulong_medical/budget', sa, {
      period_from: '2026-01-01',
      period_to: '2026-12-31',
      amount_centavos: 500_000,
    });
    assert.equal(r.statusCode, 200, r.body);
    return { method: 'DELETE', url: '/staff/tulong-programmes/tulong_medical/budget?period_from=2026-01-01' };
  },
  'POST /staff/services': async () => ({
    method: 'POST',
    url: '/staff/services',
    payload: { kind: 'tulong', definition: { name: 'Audit Program', group: 'AICS', days: '3 days', requirements: ['Valid ID'] } },
  }),
  'PUT /staff/services/{key}/draft': async () => ({
    method: 'PUT',
    url: '/staff/services/dokyu_cedula/draft',
    payload: { definition: { days: '1 working day' } },
  }),
  'POST /staff/services/{key}/publish': async ({ app, sa }) => {
    await app.inject({
      method: 'PUT',
      url: '/api/v1/staff/services/dokyu_rpt/draft',
      headers: sa,
      payload: { definition: { days: '2 working days' } },
    });
    return { method: 'POST', url: '/staff/services/dokyu_rpt/publish' };
  },
  'POST /staff/services/{key}/pause': async () => ({ method: 'POST', url: '/staff/services/dokyu_residency/pause' }),
  'POST /staff/services/{key}/resume': async ({ app, sa }) => {
    await app.inject({ method: 'POST', url: '/api/v1/staff/services/dokyu_business_new/pause', headers: sa });
    return { method: 'POST', url: '/staff/services/dokyu_business_new/resume' };
  },
  'POST /staff/services/{key}/archive': async () => ({ method: 'POST', url: '/staff/services/dokyu_locational_clearance/archive' }),
  'POST /staff/services/{key}/restore': async ({ app, sa }) => {
    await app.inject({ method: 'POST', url: '/api/v1/staff/services/dokyu_pet_registration/archive', headers: sa });
    return { method: 'POST', url: '/staff/services/dokyu_pet_registration/restore' };
  },
  'POST /staff/services/{key}/copy': async () => ({ method: 'POST', url: '/staff/services/tulong_tupad/copy' }),
  'DELETE /staff/services/{key}': async ({ app, sa }) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/staff/services',
      headers: sa,
      payload: { kind: 'dokyu', definition: { name: 'Delete me', group: 'Barangay' } },
    });
    return { method: 'DELETE', url: `/staff/services/${res.json().key as string}` };
  },
  'POST /staff/residents/{id}/verification/revoke': async () => ({
    method: 'POST',
    url: '/staff/residents/MM-RES-2024-9002/verification/revoke',
    payload: { reason: 'Verified by mistake during the demo' },
  }),
  'POST /staff/requests/walk-in': async ({ app }) => ({
    method: 'POST',
    url: '/staff/requests/walk-in',
    payload: { ...WALK_IN, resident_id: await residentFor(app) },
  }),
  'POST /staff/requests/{id}/transition': async (c) => ({
    method: 'POST',
    url: `/staff/requests/${await walkIn(c)}/transition`,
    payload: { to: 'Under Verification' },
  }),
  'POST /staff/requests/{id}/requirements': async (c) => ({
    method: 'POST',
    url: `/staff/requests/${await walkIn(c)}/requirements`,
    payload: { requirement: 'One (1) valid government-issued ID', received: true },
  }),
  'POST /staff/requests/{id}/fee': async (c) => ({
    method: 'POST',
    url: `/staff/requests/${await walkIn(c, CEDULA)}/fee`,
    payload: { amount: 120 },
  }),
  'POST /staff/requests/{id}/payment': async (c) => ({
    method: 'POST',
    url: `/staff/requests/${await walkIn(c, CERT)}/payment`,
    payload: { method: 'Onsite' },
  }),
  'POST /staff/payments/{id}/mark-paid': async (c) => {
    const r = await c.app.deps.store.repo(C.requests).require(await walkIn(c, CERT));
    const p = await c.app.deps.store.run((tx) =>
      insertPayment(tx, r, { ref: 'PAY-AUDIT-1', method: 'Onsite', provider: 'counter', status: 'pending' }, new Date().toISOString()),
    );
    return { method: 'POST', url: `/staff/payments/${p.id}/mark-paid` };
  },
  'POST /staff/payments/{id}/refund': async (c) => {
    const id = await walkIn(c, { ...CERT, pay_now: 'Onsite' });
    const p = await c.app.deps.store.repo(C.payments).findOne({ request_id: id });
    return { method: 'POST', url: `/staff/payments/${p!.id}/refund`, payload: { reason: 'Audit coverage refund' } };
  },
  'PUT /staff/programs/{key}/window': async () => ({
    method: 'PUT',
    url: '/staff/programs/tulong_tupad/window',
    payload: { open: false, reason: 'Audit coverage close' },
  }),
  'POST /staff/payouts': async (c) => {
    const resident = await residentFor(c.app);
    const filed = await c.app.inject({
      method: 'POST',
      url: '/api/v1/staff/requests/walk-in',
      headers: c.sa,
      payload: { service_key: 'tulong_medical', resident_id: resident },
    });
    if (filed.statusCode !== 201) throw new Error(filed.body);
    const id = filed.json().id as string;
    const go = (url: string, payload: unknown) =>
      c.app.inject({ method: 'POST', url: `/api/v1/staff/requests/${id}/${url}`, headers: c.sa, payload: payload as object });
    await go('transition', { to: 'Under Verification' });
    const detail = await c.app.inject({ method: 'GET', url: `/api/v1/staff/requests/${id}`, headers: c.sa });
    for (const q of detail.json().requirements) await go('requirements', { requirement: q.label, received: true });
    for (const to of ['Approved', 'Mark to Release']) {
      const r = await go('transition', { to });
      if (r.statusCode !== 200) throw new Error(r.body);
    }
    return {
      method: 'POST',
      url: '/staff/payouts',
      payload: {
        request_id: id,
        released_to: 'Audit Walkin',
        amount_centavos: 100000,
        id_checked: true,
        remarks: 'Valid ID checked at the counter',
      },
    };
  },
  'POST /staff/resident-ids/{id}/reissue': async (c) => ({
    method: 'POST',
    url: `/staff/resident-ids/${await residentFor(c.app)}/reissue`,
    payload: { years: 5, reason: 'The resident changed phones' },
  }),
  'POST /staff/resident-ids/{id}/suspend': async (c) => ({
    method: 'POST',
    url: `/staff/resident-ids/${await idHolder(c)}/suspend`,
    payload: { reason: 'Audit coverage suspension' },
  }),
  'POST /staff/resident-ids/{id}/reinstate': async (c) => {
    const no = await idHolder(c);
    const r = await c.app.inject({
      method: 'POST',
      url: `/api/v1/staff/resident-ids/${no}/suspend`,
      headers: c.sa,
      payload: { reason: 'Audit coverage suspension' },
    });
    if (r.statusCode !== 200) throw new Error(r.body);
    return { method: 'POST', url: `/staff/resident-ids/${no}/reinstate` };
  },
  'POST /staff/id-scans/verify': async () => ({
    method: 'POST',
    url: '/staff/id-scans/verify',
    payload: { qr: 'not-a-qr', location: 'Audit desk' },
  }),
  'PUT /staff/id-templates': async () => ({ method: 'PUT', url: '/staff/id-templates', payload: { fields: { birthday: true } } }),
  'POST /staff/resident-ids/issue': async (c) => {
    const no = await idHolder(c);
    await c.app.deps.store.run(async (tx) => {
      const row = await tx.repo(C.residentIds).findOne({ number: no });
      await tx.repo(C.residentIds).delete(row!.id);
    });
    return { method: 'POST', url: '/staff/resident-ids/issue', payload: { resident_id: no } };
  },
  'POST /staff/reconciliation': async () => ({ method: 'POST', url: '/staff/reconciliation', payload: { date: '2020-01-01' } }),
  'POST /staff/reconciliation/notes': async ({ app }) => {
    await app.deps.store.run((tx) =>
      tx.repo(C.reconciliations).insert({
        date: '2019-12-31',
        by_user_id: 'u',
        by: 'Audit',
        totals: [],
        matched: 0,
        discrepancies: [{ provider_ref: 'prov-audit-1', payment_ref: null, kind: 'missing_here', ours: null, theirs: 5000 }],
      }),
    );
    return {
      method: 'POST',
      url: '/staff/reconciliation/notes',
      payload: { date: '2019-12-31', provider_ref: 'prov-audit-1', note: 'A walk-in paid twice; refunded at the counter' },
    };
  },
  'POST /staff/requests/{id}/claim': async (c) => ({ method: 'POST', url: `/staff/requests/${await walkIn(c)}/claim`, payload: {} }),
  'POST /staff/duplicates/{id}/resolve': async (c) => ({
    method: 'POST',
    url: `/staff/duplicates/${await pair(c, false)}/resolve`,
    payload: { decision: 'different' },
  }),
  'POST /staff/duplicates/{id}/reopen': async (c) => ({
    method: 'POST',
    url: `/staff/duplicates/${await pair(c, true)}/reopen`,
    payload: { reason: 'Audit coverage reopen of a pair.' },
  }),
  'POST /staff/requests/{id}/claim-code': async (c) => {
    const id = await walkIn(c);
    const go = (url: string, payload: unknown) =>
      c.app.inject({ method: 'POST', url: `/api/v1/staff/requests/${id}/${url}`, headers: c.sa, payload: payload as object });
    for (const requirement of INDIGENCY_REQS) await go('requirements', { requirement, received: true });
    for (const to of ['Under Verification', 'Approved', 'Mark to Release']) {
      const r = await go('transition', { to });
      if (r.statusCode !== 200) throw new Error(r.body);
    }
    return { method: 'POST', url: `/staff/requests/${id}/claim-code`, payload: {} };
  },
  'POST /staff/requests/{id}/unclaim': async (c) => {
    const id = await walkIn(c);
    await c.app.inject({ method: 'POST', url: `/api/v1/staff/requests/${id}/claim`, headers: c.sa, payload: {} });
    return { method: 'POST', url: `/staff/requests/${id}/unclaim`, payload: {} };
  },
  'POST /staff/incidents/{id}/transition': async (c) => ({
    method: 'POST',
    url: `/staff/incidents/${await incident(c)}/transition`,
    payload: { to: 'Acknowledged' },
  }),
  'POST /staff/hotlines': async () => ({
    method: 'POST',
    url: '/staff/hotlines',
    payload: { name: 'Audit hotline', office: 'MDRRMO', source: 'Audit coverage memo' },
  }),
  'PATCH /staff/hotlines/{id}': async (c) => ({ method: 'PATCH', url: `/staff/hotlines/${await hotline(c)}`, payload: { shown: true } }),
  'DELETE /staff/hotlines/{id}': async (c) => ({ method: 'DELETE', url: `/staff/hotlines/${await hotline(c)}` }),
  'POST /staff/evacuation-centres': async () => ({
    method: 'POST',
    url: '/staff/evacuation-centres',
    payload: { name: 'Audit gym', barangay: 'Tawad', total_capacity: 50 },
  }),
  'PATCH /staff/evacuation-centres/{id}': async (c) => ({
    method: 'PATCH',
    url: `/staff/evacuation-centres/${await centre(c)}`,
    payload: { current_occupancy: 3 },
  }),
  'DELETE /staff/evacuation-centres/{id}': async (c) => ({ method: 'DELETE', url: `/staff/evacuation-centres/${await centre(c)}` }),
  'POST /staff/advisories': async () => ({
    method: 'POST',
    url: '/staff/advisories',
    payload: { title: 'Audit advisory', body: 'Audit coverage advisory body', audience_barangays: ['Tawad'] },
  }),
  'PATCH /staff/advisories/{id}': async (c) => ({
    method: 'PATCH',
    url: `/staff/advisories/${await advisory(c)}`,
    payload: { title: 'Audit advisory 2' },
  }),
  'POST /staff/advisories/{id}/publish': async (c) => ({ method: 'POST', url: `/staff/advisories/${await advisory(c)}/publish` }),
  'POST /staff/advisories/{id}/archive': async (c) => ({
    method: 'POST',
    url: `/staff/advisories/${await advisory(c, 'Published')}/archive`,
  }),
  'POST /staff/posts': async () => ({ method: 'POST', url: '/staff/posts', payload: { title: 'Audit post', body: 'Audit body' } }),
  'PATCH /staff/posts/{id}': async (c) => ({ method: 'PATCH', url: `/staff/posts/${await post(c)}`, payload: { title: 'Audit post 2' } }),
  'POST /staff/posts/{id}/publish': async (c) => ({ method: 'POST', url: `/staff/posts/${await post(c)}/publish` }),
  'POST /staff/posts/{id}/archive': async (c) => ({ method: 'POST', url: `/staff/posts/${await post(c, 'Published')}/archive` }),
  'DELETE /staff/posts/{id}': async (c) => ({ method: 'DELETE', url: `/staff/posts/${await post(c)}` }),
  // Balita redesign (BL-25, BL-30).
  'POST /staff/posts/{id}/schedule': async (c) => ({
    method: 'POST',
    url: `/staff/posts/${await post(c)}/schedule`,
    payload: { at: new Date(c.app.deps.clock.now().getTime() + 86_400_000).toISOString() },
  }),
  'DELETE /staff/posts/{id}/schedule': async (c) => {
    const id = await post(c);
    await c.app.deps.store.run(async (tx) => {
      const p = (await tx.repo(C.posts).get(id))!;
      await tx
        .repo(C.posts)
        .update(
          id,
          { scheduled_at: new Date(c.app.deps.clock.now().getTime() + 86_400_000).toISOString(), scheduled_by: 'Audit' },
          p.version,
        );
    });
    return { method: 'DELETE', url: `/staff/posts/${id}/schedule` };
  },
  'POST /staff/balita/export': async () => ({ method: 'POST', url: '/staff/balita/export', payload: { format: 'xlsx', period: 7 } }),
  'POST /staff/comments/{id}/moderate': async (c) => ({
    method: 'POST',
    url: `/staff/comments/${await comment(c)}/moderate`,
    payload: { action: 'hide', reason: 'Audit spam' },
  }),
  'PUT /staff/comments/{id}/reply': async (c) => ({
    method: 'PUT',
    url: `/staff/comments/${await comment(c)}/reply`,
    payload: { body: 'Audit reply', expected_version: 1 },
  }),
  'DELETE /staff/comments/{id}/reply': async (c) => {
    const id = await comment(c);
    const reply = { id: 'r', body: 'Audit reply', by_user_id: 'u', by_name: 'Audit', at: '2026-10-01T00:00:00.000Z' };
    await c.app.deps.store
      .repo(C.postComments)
      .update(id, { reply: { ...reply, edited_by_user_id: null, edited_by: null, edited_at: null } });
    return { method: 'DELETE', url: `/staff/comments/${id}/reply?expected_version=2` };
  },
  'POST /staff/comments/{id}/replies': async (c) => ({
    method: 'POST',
    url: `/staff/comments/${await comment(c)}/replies`,
    payload: { body: 'Audit reply', expected_version: 1 },
  }),
  'PUT /staff/comments/{id}/replies/{replyId}': async (c) => ({
    method: 'PUT',
    url: `/staff/comments/${await replied(c)}/replies/r`,
    payload: { body: 'Audit edited', expected_version: 2 },
  }),
  'DELETE /staff/comments/{id}/replies/{replyId}': async (c) => ({
    method: 'DELETE',
    url: `/staff/comments/${await replied(c)}/replies/r?expected_version=2`,
  }),
  'POST /staff/posts/{id}/comments': async (c) => ({
    method: 'POST',
    url: `/staff/posts/${(await c.app.deps.store.repo(C.postComments).get(await comment(c)))!.post_id}/comments`,
    payload: { body: 'Audit LGU comment' },
  }),
  'PUT /staff/comments/{id}': async (c) => ({
    method: 'PUT',
    url: `/staff/comments/${await lguComment(c)}`,
    payload: { body: 'Audit edited', expected_version: 2 },
  }),
  'DELETE /staff/comments/{id}': async (c) => ({
    method: 'DELETE',
    url: `/staff/comments/${await lguComment(c)}?expected_version=2`,
  }),
  'POST /staff/events': async () => ({
    method: 'POST',
    url: '/staff/events',
    payload: { title: 'Audit event', starts_on: '2030-01-01', venue: 'Hall' },
  }),
  'PATCH /staff/events/{id}': async (c) => ({
    method: 'PATCH',
    url: `/staff/events/${await calEvent(c)}`,
    payload: { title: 'Audit event 2' },
  }),
  'POST /staff/events/{id}/publish': async (c) => ({ method: 'POST', url: `/staff/events/${await calEvent(c)}/publish` }),
  'POST /staff/events/{id}/archive': async (c) => ({ method: 'POST', url: `/staff/events/${await calEvent(c, 'Published')}/archive` }),
  'DELETE /staff/events/{id}': async (c) => ({ method: 'DELETE', url: `/staff/events/${await calEvent(c)}` }),
  'POST /staff/categories': async () => ({ method: 'POST', url: '/staff/categories', payload: { name: 'Audit category' } }),
  'PATCH /staff/categories/{id}': async () => ({ method: 'PATCH', url: '/staff/categories/faith', payload: { sort: 9 } }),
  'POST /staff/banners': async () => ({ method: 'POST', url: '/staff/banners', payload: { alt: 'Audit banner' } }),
  'PATCH /staff/banners/{id}': async (c) => ({
    method: 'PATCH',
    url: `/staff/banners/${await acRow(c, 'banner', 'Live', false)}`,
    payload: { alt: 'Audit alt 2' },
  }),
  'DELETE /staff/banners/{id}': async (c) => ({ method: 'DELETE', url: `/staff/banners/${await acRow(c, 'banner', 'Live', false)}` }),
  'POST /staff/banners/{id}/hide': async (c) => ({ method: 'POST', url: `/staff/banners/${await acRow(c, 'banner', 'Live', false)}/hide` }),
  'POST /staff/banners/{id}/publish': async (c) => ({
    method: 'POST',
    url: `/staff/banners/${await acRow(c, 'banner', 'Draft', true)}/publish`,
  }),
  'POST /staff/banners/{id}/discard': async (c) => ({
    method: 'POST',
    url: `/staff/banners/${await acRow(c, 'banner', 'Live', true)}/discard`,
  }),
  // BE-13: only the app's tabs; the seeded Dokyu poster is removed first so its tab is free.
  'POST /staff/posters': async ({ app }) => {
    const seeded = await app.deps.store.repo(C.appContent).findOne({ kind: 'poster', key: 'dokyu' });
    if (seeded) await app.deps.store.repo(C.appContent).delete(seeded.id);
    return { method: 'POST', url: '/staff/posters', payload: { tab: 'dokyu', title: 'Audit poster' } };
  },
  'PATCH /staff/posters/{id}': async (c) => ({
    method: 'PATCH',
    url: `/staff/posters/${await acRow(c, 'poster', 'Live', false)}`,
    payload: { title: 'Audit title 2' },
  }),
  'DELETE /staff/posters/{id}': async (c) => ({ method: 'DELETE', url: `/staff/posters/${await acRow(c, 'poster', 'Live', false)}` }),
  'POST /staff/posters/{id}/hide': async (c) => ({ method: 'POST', url: `/staff/posters/${await acRow(c, 'poster', 'Live', false)}/hide` }),
  'POST /staff/posters/{id}/publish': async (c) => ({
    method: 'POST',
    url: `/staff/posters/${await acRow(c, 'poster', 'Draft', true)}/publish`,
  }),
  'POST /staff/posters/{id}/discard': async (c) => ({
    method: 'POST',
    url: `/staff/posters/${await acRow(c, 'poster', 'Live', true)}/discard`,
  }),
  'POST /staff/app-texts': async () => ({
    method: 'POST',
    url: '/staff/app-texts',
    payload: { where: 'audit_text', lang: 'English', text: 'Audit' },
  }),
  'PATCH /staff/app-texts/{id}': async (c) => ({
    method: 'PATCH',
    url: `/staff/app-texts/${await acRow(c, 'text', 'Live', false)}`,
    payload: { text: 'Audit text 2' },
  }),
  'DELETE /staff/app-texts/{id}': async (c) => ({ method: 'DELETE', url: `/staff/app-texts/${await acRow(c, 'text', 'Live', false)}` }),
  'POST /staff/app-texts/{id}/hide': async (c) => ({
    method: 'POST',
    url: `/staff/app-texts/${await acRow(c, 'text', 'Live', false)}/hide`,
  }),
  'POST /staff/app-texts/{id}/publish': async (c) => ({
    method: 'POST',
    url: `/staff/app-texts/${await acRow(c, 'text', 'Draft', true)}/publish`,
  }),
  'POST /staff/app-texts/{id}/discard': async (c) => ({
    method: 'POST',
    url: `/staff/app-texts/${await acRow(c, 'text', 'Live', true)}/discard`,
  }),
  'PATCH /staff/welcome-screens/{id}': async () => ({
    method: 'PATCH',
    url: '/staff/welcome-screens/3',
    payload: { line_b: 'Together, we rise!' },
  }),
  'POST /staff/welcome-screens/{id}/publish': async (c) => {
    await c.app.inject({ method: 'PATCH', url: '/api/v1/staff/welcome-screens/1', headers: c.sa, payload: { line_b: 'One Milagros!' } });
    return { method: 'POST', url: '/staff/welcome-screens/1/publish' };
  },
  'POST /staff/welcome-screens/{id}/discard': async (c) => {
    await c.app.inject({ method: 'PATCH', url: '/api/v1/staff/welcome-screens/2', headers: c.sa, payload: { line_b: 'Draft' } });
    return { method: 'POST', url: '/staff/welcome-screens/2/discard' };
  },
  'POST /staff/directory/offices': async () => ({
    method: 'POST',
    url: '/staff/directory/offices',
    payload: { key: 'audit-office', name: 'Audit office' },
  }),
  'PATCH /staff/directory/offices/{id}': async (c) => ({
    method: 'PATCH',
    url: `/staff/directory/offices/${await dirOffice(c)}`,
    payload: { phone: '0917 000 0000' },
  }),
  'DELETE /staff/directory/offices/{id}': async (c) => ({ method: 'DELETE', url: `/staff/directory/offices/${await dirOffice(c)}` }),
  'POST /staff/directory/officials': async () => ({
    method: 'POST',
    url: '/staff/directory/officials',
    payload: { name: 'Audit official', position: 'SB Member', kind: 'sb_member', source: 'Audit source' },
  }),
  'PATCH /staff/directory/officials/{id}': async (c) => ({
    method: 'PATCH',
    url: `/staff/directory/officials/${await dirOfficial(c)}`,
    payload: { term: '2025-2028' },
  }),
  'DELETE /staff/directory/officials/{id}': async (c) => ({ method: 'DELETE', url: `/staff/directory/officials/${await dirOfficial(c)}` }),
  'PUT /staff/directory/hours/{schedule}': async () => ({ method: 'PUT', url: '/staff/directory/hours/standard', payload: { days: WEEK } }),
  'PATCH /staff/directory/halls/{id}': async () => ({
    method: 'PATCH',
    url: '/staff/directory/halls/Bacolod',
    payload: { captain: 'Audit captain' },
  }),
  'PUT /staff/settings/branding': async () => ({
    method: 'PUT',
    url: '/staff/settings/branding',
    payload: { brand_line: 'Audit brand line' },
  }),
  'PUT /staff/settings/retention/{record}': async () => ({
    method: 'PUT',
    url: '/staff/settings/retention/incident_reports',
    payload: { keep_days: 1825, action: 'archive', basis: 'Audit coverage basis' },
  }),
  'POST /staff/settings/retention/{record}/stop': async (c) => {
    const url = '/staff/settings/retention/payments';
    const payload = { keep_days: 3660, action: 'delete', basis: 'Audit coverage basis' };
    await c.app.inject({ method: 'PUT', url: `/api/v1${url}`, headers: c.sa, payload });
    return { method: 'POST', url: `${url}/stop`, payload: {} };
  },
  'PATCH /staff/notification-templates/{key}': async () => ({
    method: 'PATCH',
    url: '/staff/notification-templates/request.released',
    payload: { body: '{body} Thank you.' },
  }),
  'POST /staff/broadcasts': async () => ({
    method: 'POST',
    url: '/staff/broadcasts',
    payload: { title: 'Audit broadcast', body: 'Audit broadcast body', audience_barangays: ['Bacolod'] },
  }),
  'POST /staff/broadcasts/{id}/cancel': async (c) => ({ method: 'POST', url: `/staff/broadcasts/${await scheduledBroadcast(c)}/cancel` }),
  'POST /staff/requests/{id}/chat/messages': async ({ app }) => ({
    method: 'POST',
    url: `/staff/requests/${(await chatRequest(app)).id}/chat/messages`,
    payload: { client_uuid: randomUUID(), body: 'Audit coverage chat reply' },
  }),
  'POST /staff/command-incidents/{id}/chat/messages': async ({ app, sa }) => ({
    method: 'POST',
    url: `${(await incidentChat(app, sa)).path}/chat/messages`,
    payload: { client_uuid: randomUUID(), body: 'Audit coverage incident chat reply' },
  }),
  'POST /staff/command-incidents/{id}/chat/read': async ({ app, sa }) => {
    const t = await incidentChat(app, sa);
    return { method: 'POST', url: `${t.path}/chat/read`, payload: { up_to: t.message }, expectedNoAudit: true };
  },
  'POST /staff/requests/{id}/chat/read': async ({ app }) => {
    const t = await chatRequest(app);
    return { method: 'POST', url: `/staff/requests/${t.id}/chat/read`, payload: { up_to: t.message }, expectedNoAudit: true };
  },
  'POST /staff/chat-quick-replies': async () => ({
    method: 'POST',
    url: '/staff/chat-quick-replies',
    payload: { office: CHAT_OFFICE, title: 'Audit', body: 'Audit quick reply' },
  }),
  'PATCH /staff/chat-quick-replies/{id}': async ({ app }) => ({
    method: 'PATCH',
    url: `/staff/chat-quick-replies/${await chatQuickReply(app)}`,
    payload: { title: 'Audit title changed', expected_version: 1 },
  }),
  'DELETE /staff/chat-quick-replies/{id}': async ({ app }) => ({
    method: 'DELETE',
    url: `/staff/chat-quick-replies/${await chatQuickReply(app)}?expected_version=1`,
  }),
  'PUT /staff/chat-settings': async () => ({
    method: 'PUT',
    url: '/staff/chat-settings',
    payload: { office: CHAT_OFFICE, auto_reply: CHAT_AUTO_REPLY, expected_version: 0 },
  }),
  'POST /staff/problem-reports/{id}/reply': async (c) => ({
    method: 'POST',
    url: `/staff/problem-reports/${await problem(c, 'New')}/reply`,
    payload: { text: 'Audit coverage reply text' },
  }),
  'POST /staff/problem-reports/{id}/close': async (c) => ({
    method: 'POST',
    url: `/staff/problem-reports/${await problem(c, 'Replied')}/close`,
    payload: { note: 'Audit coverage closing note' },
  }),
  'POST /staff/faq': async () => ({
    method: 'POST',
    url: '/staff/faq',
    payload: { section: 'Audit', question: 'Audit question?', answer: 'Audit answer' },
  }),
  'PATCH /staff/faq/{id}': async (c) => ({ method: 'PATCH', url: `/staff/faq/${await faqEntry(c)}`, payload: { status: 'Published' } }),
  'DELETE /staff/faq/{id}': async (c) => ({ method: 'DELETE', url: `/staff/faq/${await faqEntry(c)}` }),
  'PUT /staff/privacy-settings': async () => ({
    method: 'PUT',
    url: '/staff/privacy-settings',
    payload: { officer_name: 'Audit Officer', office_email: null, office_phone: null, in_app_requests: false, expected_version: 0 },
  }),
  'POST /staff/privacy-requests': async ({ app }) => ({
    method: 'POST',
    url: '/staff/privacy-requests',
    payload: { resident_id: (await anyAccount(app)).id, type: 'access', received_via: 'counter' },
  }),
  'POST /staff/privacy-requests/{id}/verify': async (c) => ({
    method: 'POST',
    url: `/staff/privacy-requests/${await privacy(c, 'Pending Review')}/verify`,
    payload: { note: 'Audit identity check' },
  }),
  'POST /staff/privacy-requests/{id}/complete': async (c) => ({
    method: 'POST',
    url: `/staff/privacy-requests/${await privacy(c, 'Under Verification')}/complete`,
    payload: { note: 'Audit completion note' },
  }),
  'POST /staff/privacy-requests/{id}/decline': async (c) => ({
    method: 'POST',
    url: `/staff/privacy-requests/${await privacy(c, 'Under Verification')}/decline`,
    payload: { note: 'Audit decline reason' },
  }),
  'POST /staff/exports': async () => ({ method: 'POST', url: '/staff/exports', payload: { dataset: 'incidents' } }),
  // Staff notices (owner, 27 Nov 2026): the read markers leave no audit row; an announcement leaves one.
  'POST /staff/notices/{id}/read': async ({ app }) => {
    const sa = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'sa' }))!;
    const key = `audit:${randomUUID()}`;
    await app.deps.store.run((tx) => notifyStaff(tx, [sa.user_id], { category: 'system', level: 'info', title: 'Audit notice', key }));
    const n = (await app.deps.store.repo(C.staffNotices).findOne({ user_id: sa.user_id, dedupe_key: key }))!;
    return { method: 'POST', url: `/staff/notices/${n.id}/read`, expectedNoAudit: true };
  },
  'POST /staff/notices/read-all': async () => ({ method: 'POST', url: '/staff/notices/read-all', payload: {}, expectedNoAudit: true }),
  'POST /staff/notices/announce': async () => ({
    method: 'POST',
    url: '/staff/notices/announce',
    payload: { title: 'Audit announcement', client_uuid: randomUUID() },
  }),
};
export { CASES as AUDIT_CASES };

/** Every demo app here serves the same OpenAPI document: generated once (it takes seconds) and shared by the checks. */
let openApiDoc: Promise<OpenApi> | undefined;
const openApi = (app: FastifyInstance) =>
  (openApiDoc ??= app.inject({ method: 'GET', url: '/openapi.json' }).then((r) => r.json() as OpenApi));

describe('audit coverage', () => {
  let app: FastifyInstance;
  let sa: Record<string, string>;
  before(async () => {
    app = await buildDemoApp();
    await reopenDokyu(app);
    sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
  });
  after(() => app.close());

  it('every staff write route in the OpenAPI document has an audit case', async () => {
    const doc = await openApi(app);
    const writes: string[] = [];
    for (const [path, ops] of Object.entries(doc.paths as Record<string, Record<string, unknown>>)) {
      if (!path.startsWith('/api/v1/staff/')) continue;
      for (const m of Object.keys(ops))
        if (['post', 'put', 'patch', 'delete'].includes(m)) writes.push(`${m.toUpperCase()} ${path.slice('/api/v1'.length)}`);
    }
    assert.deepEqual(writes.sort(), Object.keys(CASES).sort());
  });

  for (const [key, make] of Object.entries(CASES)) {
    it(`${key} leaves exactly one audit row on success; unavailable commands leave none`, async () => {
      const req = await make({ app, sa });
      const rid = `cov-${Math.random().toString(36).slice(2)}`;
      const res = await app.inject({
        method: req.method as 'POST',
        url: `/api/v1${req.url}`,
        headers: { ...sa, ...req.headers, 'x-request-id': rid },
        ...(req.payload ? { payload: req.payload as object } : {}),
      });
      if (req.expectedStatus) {
        assert.equal(res.statusCode, req.expectedStatus, res.body);
        assert.equal(res.json().error.code, 'RELIEF_POLICY_UNAVAILABLE');
      } else assert.ok(res.statusCode < 300, `${key} → ${res.statusCode} ${res.body}`);
      assert.equal(
        (await app.deps.store.repo(C.auditLog).all({ request_id: rid })).length,
        req.expectedStatus || req.expectedNoAudit ? 0 : 1,
      );
      if (key in physicalAuditCases) {
        const replayId = rid + '-replay',
          replay = await app.inject({
            method: 'POST',
            url: '/api/v1' + req.url,
            headers: { ...sa, ...req.headers, 'x-request-id': replayId },
            payload: req.payload as object,
          });
        assert.equal(replay.statusCode, 200, replay.body);
        assert.deepEqual(replay.json().original, res.json().original);
        assert.equal(
          (await app.deps.store.repo(C.auditLog).all({ request_id: replayId })).length,
          0,
          'exact physical replay leaves no audit row',
        );
      }
    });
  }
});

describe('audit invariant hook', () => {
  it('a staff write that forgets its audit row (or writes two) fails with 500 AUDIT_INVARIANT outside production', async () => {
    const { appendAudit } = await import('../../src/modules/audit/audit.ts');
    const app = await buildDemoApp({}, {}, (a) => {
      a.post('/api/v1/staff/test-none', { schema: { hide: true } }, async () => ({ ok: true }));
      a.post('/api/v1/staff/test-two', { schema: { hide: true } }, async (req) =>
        a.deps.store.run(async (tx) => {
          await appendAudit(tx, req, { action: 't', entity: 't', entity_id: null });
          await appendAudit(tx, req, { action: 't', entity: 't', entity_id: null });
          return { ok: true };
        }),
      );
      a.post('/api/v1/staff/test-fail', { schema: { hide: true } }, async (_req, reply) =>
        reply.code(400).send({ error: { code: 'X', message: 'x', details: null } }),
      );
    });
    try {
      for (const url of ['/api/v1/staff/test-none', '/api/v1/staff/test-two']) {
        const res = await app.inject({ method: 'POST', url });
        assert.equal(res.statusCode, 500, url);
        assert.equal(res.json().error.code, 'AUDIT_INVARIANT');
      }
      assert.equal((await app.inject({ method: 'POST', url: '/api/v1/staff/test-fail' })).statusCode, 400, 'failed writes are not audited');
    } finally {
      await app.close();
    }
  });
});

// ---- v1.1.2: every staff PATCH/PUT treats a body that changes nothing as a 200 no-op: no version bump and no audit
// row (it used to bump versions and audit, or answer 500 AUDIT_INVARIANT). The audit cases above are the fixtures.
const EDITS = Object.entries(CASES).filter(([k]) => /^(PATCH|PUT) /.test(k));

describe('no-change staff edits (v1.1.2)', () => {
  let app: FastifyInstance;
  let sa: Record<string, string>;
  before(async () => {
    app = await buildDemoApp();
    await reopenDokyu(app);
    sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
  });
  after(() => app.close());

  const send = async (method: string, url: string, payload: unknown, headers?: Record<string, string>) => {
    const rid = `nc-${Math.random().toString(36).slice(2)}`;
    const res = await app.inject({
      method: method as 'PUT',
      url: `/api/v1${url}`,
      headers: { ...sa, ...headers, 'x-request-id': rid },
      payload: payload as object,
    });
    return { res, audits: (await app.deps.store.repo(C.auditLog).all({ request_id: rid })).length };
  };
  const versionOf = (body: unknown) =>
    body && typeof body === 'object' && 'version' in body ? (body as { version: unknown }).version : undefined;

  it('covers every staff PATCH/PUT route in the OpenAPI document', async () => {
    const doc = await openApi(app);
    const edits: string[] = [];
    for (const [path, ops] of Object.entries(doc.paths as Record<string, Record<string, unknown>>)) {
      if (!path.startsWith('/api/v1/staff/')) continue;
      for (const m of Object.keys(ops)) if (m === 'patch' || m === 'put') edits.push(`${m.toUpperCase()} ${path.slice('/api/v1'.length)}`);
    }
    assert.deepEqual(edits.sort(), EDITS.map(([k]) => k).sort());
  });

  for (const [key, make] of EDITS) {
    it(`${key}: the same body again and an empty body are no-ops`, async () => {
      const req = await make({ app, sa });
      const first = await send(req.method, req.url, req.payload ?? {}, req.headers);
      assert.ok(first.res.statusCode < 300, `${key} first → ${first.res.statusCode} ${first.res.body}`);
      assert.equal(first.audits, 1);
      const replayPayload = req.url.startsWith('/staff/casualties/')
        ? { ...(req.payload as object), expected_version: first.res.json().items[0].version }
        : req.url.startsWith('/staff/families/')
          ? { ...(req.payload as object), expected_version: first.res.json().state.version }
          : req.url.startsWith('/staff/barangays/')
            ? { ...(req.payload as object), expected_version: first.res.json().assessment.version }
            : req.url.startsWith('/staff/disasters/') ||
                req.url.startsWith('/staff/sitrep-schedule') ||
                req.url.startsWith('/staff/damage-office-access/') ||
                req.url.startsWith('/staff/report-office-access/') ||
                req.url.startsWith('/staff/command-office-access/') ||
                req.url.startsWith('/staff/alert-office-access/') ||
                req.url.startsWith('/staff/evacuation-office-access/') ||
                req.url.startsWith('/staff/relief-access/') ||
                req.url.startsWith('/staff/coordination-access/') ||
                req.url.startsWith('/staff/chat-quick-replies/') ||
                req.url.startsWith('/staff/chat-settings') ||
                req.url.startsWith('/staff/comments/') ||
                req.url.startsWith('/staff/privacy-settings')
              ? { ...(req.payload as object), expected_version: first.res.json().version }
              : (req.payload ?? {});
      const replay = await send(req.method, req.url, replayPayload, req.headers);
      assert.equal(replay.res.statusCode, 200, `${key} replay → ${replay.res.statusCode} ${replay.res.body}`);
      assert.equal(replay.audits, 0, `${key}: a no-change edit leaves no audit row`);
      assert.deepEqual(versionOf(replay.res.json()), versionOf(first.res.json()), `${key}: no version bump`);
      const empty = await send(req.method, req.url, {}, req.headers);
      assert.ok(empty.res.statusCode < 500, `${key} {} → ${empty.res.statusCode} ${empty.res.body}`);
      if (empty.res.statusCode < 300) {
        assert.equal(empty.audits, 0, `${key}: an empty body changes nothing`);
        assert.deepEqual(versionOf(empty.res.json()), versionOf(first.res.json()));
      } else assert.equal(empty.res.statusCode, 400, `${key}: an empty body is either a no-op or a validation error`);
    });
  }
});

// ---- Item 16 (owner-approved round 2, 23 Nov 2026; RA 10173): personal-data reads and residents' own writes.

/** Staff GETs whose handler writes its own read row (personal.ts then adds none). */
const HANDLER_AUDITED_READS = [
  'GET /staff/families/:id/vulnerability',
  'GET /staff/families/:id/vulnerability/history',
  'GET /staff/barangays/:id/preparedness',
  'GET /staff/barangays/:id/preparedness/history',
  'GET /staff/coordination-context',
  'GET /staff/coordination-contacts',
  'GET /staff/coordination-contacts/:id',
  'GET /staff/coordination-contacts/:id/history',
  'GET /staff/coordination-contacts/:id/audit',
  'GET /staff/command-incidents/:id/reporter',
];

/** Staff GETs that look personal (a field or path below) but are not residents' personal data, and why. */
const READ_NOT_AUDITED: Record<string, string> = {
  'GET /staff/users': 'Staff accounts (role-named), not residents; Access admin',
  'GET /staff/users/:id': 'Staff accounts (role-named), not residents; Access admin',
  'GET /staff/disasters/:id/teams': 'Staff team rosters of a centre',
  'GET /staff/alert-followup-owners/:personId': 'A staff person who owns a follow-up',
  'GET /staff/alert-followup-owners': 'Staff who may own a follow-up (role-named staff, names only)',
  'GET /staff/centre-profiles': "An evacuation centre's address (LGU facility)",
  'GET /staff/centre-profiles/:id': "An evacuation centre's address (LGU facility)",
  'GET /staff/centre-profiles/:id/history': "An evacuation centre's address (LGU facility)",
  'GET /staff/centre-configurations/:id': "An evacuation centre's address (LGU facility)",
  'GET /staff/centre-configurations/:id/history': "An evacuation centre's address (LGU facility)",
  'GET /staff/centre-configurations/:id/administrative-review/manifest': "An evacuation centre's address (LGU facility)",
  'GET /staff/centre-configurations/:id/administrative-review/cases/:case_id': "An evacuation centre's address (LGU facility)",
  'GET /staff/centre-configurations/:id/administrative-review/history': "An evacuation centre's address (LGU facility)",
  'GET /staff/directory/offices': 'Public office directory (LGU website data)',
  'GET /staff/directory/offices/:id': 'Public office directory (LGU website data)',
  'GET /staff/directory/halls': 'Public barangay hall directory',
  'GET /staff/directory/halls/:id': 'Public barangay hall directory',
  'GET /staff/normal-arrival/commands/:id': "The actor's own command receipt; the command was audited when made",
  'GET /staff/normal-checkout/commands/:uuid': "The actor's own command receipt; the command was audited when made",
  'GET /staff/normal-transfer/commands/:uuid': "The actor's own command receipt; the command was audited when made",
  'GET /staff/relief-assessment-commands/:uuid': "The actor's own command receipt; the command was audited when made",
  'GET /staff/relief-warehouses/:id': "A relief warehouse's address (LGU facility)",
  'GET /staff/relief-context': "Relief warehouses' addresses (LGU facilities)",
};

/** Writes outside /staff that are not audited, and why (the rest are in AUDITED_WRITES). */
const WRITE_NOT_AUDITED: Record<string, string> = {
  'POST /devices': 'Push device registration (no personal record)',
  'DELETE /devices': 'Push device removal (no personal record)',
  'DELETE /devices/:id': 'Push device removal (no personal record)',
  'POST /auth/otp/start': 'Sign-in step (rate-limited, logged without the number)',
  'POST /auth/sign-in': 'Sign-in (session record)',
  'POST /citizen/register/email-code': 'Sign-up code by email: stores nothing (signed challenge), rate-limited',
  'POST /citizen/register/email-code/verify': 'Sign-up code check: stores nothing; the registration it allows is audited',
  'POST /citizen/register/phone-proof': 'Sign-up phone proof: stores nothing; the registration it allows is audited',
  'POST /auth/password-reset/email-code': 'Forgotten password, code by email: stores nothing (signed challenge), rate-limited',
  'POST /auth/password-reset/email-code/verify': 'Forgotten password, code check: stores nothing; the change it allows is audited',
  'POST /auth/password-reset/phone': 'Forgotten password, phone proof: stores nothing; the change it allows is audited',
  'POST /auth/password-reset': 'Its handler writes the row: resident.password_reset or staff_user.password_set',
  'POST /auth/refresh': 'Session rotation',
  'POST /auth/sign-out': 'Session revocation',
  'DELETE /files/:id': 'An unattached upload only, which the orphan sweep would remove; its upload was audited',
  'POST /posts/:id/comments': 'Public Balita comment, moderated by staff (audited there)',
  'DELETE /posts/:id/comments/:commentId': 'Own public Balita comment',
  'POST /posts/:id/share': 'Balita share count',
  'POST /posts/:id/like': 'Balita reaction',
  'DELETE /posts/:id/like': 'Balita reaction',
  'POST /posts/:id/save': 'Balita bookmark',
  'DELETE /posts/:id/save': 'Balita bookmark',
  'POST /posts/:id/view': 'Balita view count',
  'POST /events/:id/interest': 'Event interest',
  'DELETE /events/:id/interest': 'Event interest',
  'PATCH /citizen/preparedness/checklist': 'Household preparedness checklist ticks (no personal data)',
  'POST /citizen/requests/:id/chat/messages': "A message in the request's own thread (sender and time kept there)",
  'POST /citizen/requests/:id/chat/read': 'Read marker',
  'POST /citizen/command-reports/:id/chat/messages': "A message in the report's own thread (sender and time kept there)",
  'POST /citizen/command-reports/:id/chat/read': 'Read marker',
  'POST /citizen/payments/:requestId/intent': 'Payment intent; the payment ledger records it',
  'POST /citizen/notifications/:id/read': 'Read marker',
  'POST /citizen/notifications/read-all': 'Read marker',
  'PUT /citizen/notification-preferences': 'Notification settings (no personal data)',
};

/** A response field or a path that marks a staff GET as a read of residents' personal data. */
const PERSONAL_RESPONSE_FIELDS = new Set([
  'full_name',
  'first_name',
  'middle_name',
  'last_name',
  'birthdate',
  'mobile',
  'email',
  'address',
  'complete_address',
  'applicant_name',
  'applicantName',
  'holder_name',
  'reporter_name',
  'head_name',
  'display_name',
  'name_on_id',
  'resident_no',
  'members',
]);
const PERSONAL_PATHS = [
  '/staff/residents',
  '/staff/households',
  '/staff/families',
  '/staff/verification',
  '/staff/duplicates',
  '/staff/resident-ids',
  '/staff/id-scans',
  '/staff/requests',
  '/staff/privacy-requests',
  '/staff/problem-reports',
  '/staff/barangay-updates',
  '/staff/evacuation-famil',
  '/staff/relief-intakes',
  '/staff/incidents',
  '/staff/payments',
  '/staff/payouts',
  '/staff/pickup',
];

type OpenApi = {
  paths: Record<string, Record<string, { responses?: Record<string, { content?: Record<string, { schema?: unknown }> }> }>>;
  components?: { schemas?: Record<string, unknown> };
};
const routeOf = (method: string, path: string) => `${method.toUpperCase()} ${path.slice('/api/v1'.length).replace(/\{(\w+)\}/g, ':$1')}`;
function fieldsOf(doc: OpenApi, schema: unknown, seen = new Set<unknown>(), acc = new Set<string>()): Set<string> {
  let s = schema as Record<string, unknown> | undefined;
  if (s && typeof s['$ref'] === 'string')
    s = doc.components?.schemas?.[(s['$ref'] as string).split('/').pop()!] as Record<string, unknown> | undefined;
  if (!s || typeof s !== 'object' || seen.has(s)) return acc;
  seen.add(s);
  for (const [k, v] of Object.entries((s['properties'] ?? {}) as Record<string, unknown>)) {
    acc.add(k);
    fieldsOf(doc, v, seen, acc);
  }
  for (const k of ['items', 'additionalProperties']) if (s[k] && typeof s[k] === 'object') fieldsOf(doc, s[k], seen, acc);
  for (const k of ['anyOf', 'oneOf', 'allOf']) for (const x of (s[k] ?? []) as unknown[]) fieldsOf(doc, x, seen, acc);
  return acc;
}

describe('personal-data audit coverage (item 16)', () => {
  let doc: OpenApi;
  before(async () => {
    const app = await buildDemoApp();
    try {
      doc = await openApi(app);
    } finally {
      await app.close();
    }
  });
  const routes = (pick: (method: string, path: string) => boolean) =>
    Object.entries(doc.paths).flatMap(([p, ops]) =>
      Object.keys(ops)
        .filter((m) => pick(m, p))
        .map((m) => routeOf(m, p)),
    );

  it('every audited read is a staff GET in the OpenAPI document and names its record parameter', () => {
    const gets = new Set(routes((m, p) => m === 'get' && p.startsWith('/api/v1/staff/')));
    for (const [key, rule] of Object.entries(AUDITED_READS)) {
      assert.ok(gets.has(key), `${key} is not a staff GET route`);
      if (rule.id) assert.ok(key.includes(`:${rule.id}`), `${key} has no :${rule.id}`);
      else assert.ok(rule.list, `${key} names no record and is not a list`);
    }
    for (const key of [...HANDLER_AUDITED_READS, ...Object.keys(READ_NOT_AUDITED)]) {
      assert.ok(gets.has(key), `${key} is not a staff GET route (stale entry)`);
      assert.ok(!(key in AUDITED_READS), `${key} is both audited by the hook and listed here`);
    }
  });

  it('every staff GET that returns personal fields or reads a resident record is audited, or says why not', () => {
    const missing: string[] = [];
    for (const [p, ops] of Object.entries(doc.paths)) {
      const op = ops['get'];
      if (!op || !p.startsWith('/api/v1/staff/')) continue;
      const key = routeOf('get', p);
      const fields = new Set(
        Object.entries(op.responses ?? {})
          .filter(([c]) => Number(c) < 300)
          .flatMap(([, r]) => [...fieldsOf(doc, r.content?.['application/json']?.schema)]),
      );
      const personal = [...fields].some((f) => PERSONAL_RESPONSE_FIELDS.has(f)) || PERSONAL_PATHS.some((x) => key.slice(4).startsWith(x));
      if (personal && !(key in AUDITED_READS) && !HANDLER_AUDITED_READS.includes(key) && !(key in READ_NOT_AUDITED)) missing.push(key);
    }
    assert.deepEqual(missing, [], 'add these to AUDITED_READS (src/modules/audit/policy.ts) or to READ_NOT_AUDITED with a reason');
  });

  it('every resident or public write is audited, or says why not', () => {
    const writes = routes((m, p) => ['post', 'put', 'patch', 'delete'].includes(m) && !/^\/api\/v1\/(staff|dev|webhooks)\//.test(p));
    const unclassified = writes.filter((k) => !(k in AUDITED_WRITES) && !(k in WRITE_NOT_AUDITED));
    assert.deepEqual(unclassified, [], 'add these to AUDITED_WRITES (src/modules/audit/policy.ts) or to WRITE_NOT_AUDITED with a reason');
    for (const key of [...Object.keys(AUDITED_WRITES), ...Object.keys(WRITE_NOT_AUDITED)])
      assert.ok(writes.includes(key), `${key} is not a resident write route (stale entry)`);
    for (const key of Object.keys(AUDITED_WRITES)) assert.ok(!(key in WRITE_NOT_AUDITED), `${key} is both audited and exempt`);
    for (const [key, rule] of Object.entries(AUDITED_WRITES))
      if (rule.id?.startsWith(':')) assert.ok(key.includes(rule.id), `${key} has no ${rule.id}`);
  });
});
