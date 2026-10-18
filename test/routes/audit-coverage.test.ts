import {normalTransferFixture} from '../normal-transfer-fixtures.ts';
import {checkoutFixture} from '../checkout-fixtures.ts';
import {readinessFixture} from '../readiness-fixtures.ts';
import {normalArrivalFixture} from '../normal-arrival-fixtures.ts';
import {planningFixture} from '../planning-fixtures.ts';
import {reviewFixture} from '../review-fixtures.ts';
// Every staff write route leaves exactly one audit row. Each staff write in /openapi.json must have a case here;
// the onSend invariant (500 AUDIT_INVARIANT outside production) also guards every other test.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { insertPayment } from '../../src/modules/payments/rows.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { verifiedCitizen } from '../request-helpers.ts';
import { manilaDate } from '../../src/lib/time.ts';
import { damageFixture } from '../damage-fixtures.ts';
import { reportFixture, improvementFixture } from '../report-fixtures.ts';
import { commandData, commandFixture, commandReviewer, resourceData } from '../command-fixtures.ts';
import {alertFixture} from '../alert-fixtures.ts';
import {LocalSandboxAlertTransport} from '../../src/adapters/alerts/local-sandbox.ts';
import { evacuationFixture, SyntheticEvacuationAuthority } from '../evacuation-fixtures.ts';
import { caller } from '../request-helpers.ts';
import {arrivalFixture} from '../arrival-fixtures.ts';
import {UnavailableEvacuationAuthority} from '../../src/ports/evacuation-authority.ts';
import { reliefFixture } from '../relief-fixtures.ts';
import { coordinationFixture } from '../coordination-fixtures.ts';
import {centreFixture} from '../centre-fixtures.ts';
import {configurationFixture,configurationEvidence} from '../configuration-fixtures.ts';
import {originalFixture} from '../original-fixtures.ts';
import {multipart} from '../helpers.ts';
async function originalAuditFixture(app:FastifyInstance){const f=await originalFixture(app);for(const state of ['reserved','receiving'] as const){const pending=await app.deps.store.repo(C.centreOriginalIntents).find({where:{state},limit:100});for(const intent of pending){const r=await f.call('POST',`/staff/centre-configurations/${intent.configuration_id}/evidence/${intent.evidence_id}/originals/intents/${intent.client_uuid}/cancel`,f.sa,{});assert.equal(r.statusCode,200,r.body);}}return f;}
import {importFixture,csv} from '../centre-import-fixtures.ts';
let evacSubjectNumber = 0;
let normalArrivalSubjectNumber=0;
async function normalArrivalAudit(app:FastifyInstance){const n=++normalArrivalSubjectNumber,who=await verifiedCitizen(app,{first:'NormalArrival'+n,last:'Audit',mobile:'0917444'+String(n).padStart(4,'0'),barangay:'Matanglad'});return normalArrivalFixture(app,false,who.email,'password-1');}
async function normalCheckoutAudit(app:FastifyInstance){const f=await normalArrivalAudit(app);await f.arrive();const key=()=>({contract:'S06-CHECKOUT-1',client_uuid:randomUUID(),attempt_id:randomUUID()}),root='/staff/normal-checkout';const s=await f.call('GET',root+'/families/'+f.aggregateId+'/source-options?contract=S06-CHECKOUT-1&member_ids='+f.memberIds[0],f.operator);assert.equal(s.statusCode,200,s.body);const payload={...key(),aggregate_id:f.aggregateId,expected_version:s.json().aggregate_version,draft_id:null,expected_draft_version:0,selection:s.json().selection,departure:{reported_destination:{status:'not_known_or_not_provided',detail:null},follow_up_note:{status:'not_known_or_not_provided',detail:null}}};async function draft(){const r=await f.call('POST',root+'/drafts',f.operator,payload);assert.equal(r.statusCode,200,r.body);return r.json().original;}async function confirmPayload(){const d=await draft();return{...key(),aggregate_id:f.aggregateId,draft_id:d.draft_id,expected_draft_version:d.draft_version,selection_hash:d.selection_hash,physical_confirmed:true,manual_source:'SYNTHETIC normal departure audit attestation'};}return{...f,key,root,payload,draft,confirmPayload};}
async function normalTransferAudit(app:FastifyInstance){const n=++normalArrivalSubjectNumber,who=await verifiedCitizen(app,{first:'NormalTransfer'+n,last:'Audit',mobile:'0917444'+String(n).padStart(4,'0'),barangay:'Matanglad'});return normalTransferFixture(app,who.email,'password-1');}
async function evacSubject(app: FastifyInstance) {
  const n = ++evacSubjectNumber;
  const subject = await verifiedCitizen(app, { first: `Evacuation${n}`, last: 'Audit', mobile: `0917666${String(n).padStart(4,'0')}`, barangay: 'Matanglad' });
  const household = await caller(app)('GET','/citizen/household',subject.h); assert.equal(household.statusCode,200,household.body);
  const office = (await app.deps.store.repo(C.offices).find({limit:1}))[0]!;
  return { subject, familyId: household.json().family.familyId as string, office };
}
async function evacAudit(app: FastifyInstance) { const { subject } = await evacSubject(app); app.deps.evacuationAuthority = new SyntheticEvacuationAuthority(app.deps.clock); return evacuationFixture(app,subject.email); }

type Ctx = { app: FastifyInstance; sa: Record<string, string> };
type Case = (c: Ctx) => Promise<{ method: string; url: string; payload?: unknown; headers?: Record<string, string>; expectedStatus?: number; expectedNoAudit?:boolean }>;
let reliefSubjectNumber=0;
async function reliefAudit(app:FastifyInstance){const n=++reliefSubjectNumber;const who=await verifiedCitizen(app,{first:`Relief${n}`,last:'Audit',mobile:`0917555${String(n).padStart(4,'0')}`,barangay:'Matanglad'});return reliefFixture(app,who.email);}

/** Walk-ins the Super Admin files for a resident verified here (Perlita is revoked by an earlier case), for the request write cases. */
const WALK_IN = { service_key: 'dokyu_indigency', form_fields: { purpose: 'Medical Assistance' } };
const CERT = { service_key: 'dokyu_barangay_certification', form_fields: { purpose: 'Audit coverage' } };
const CEDULA = { service_key: 'dokyu_cedula' };
const INDIGENCY_REQS = ['One (1) valid government-issued ID', 'Barangay Certification of Indigency', 'Brief interview / case assessment with the Municipal Social Welfare and Development Office'];
let walkInResident: Promise<string> | null = null;
const residentFor = (app: FastifyInstance) =>
  (walkInResident ??= verifiedCitizen(app, { first: 'Audit', last: 'Walkin', mobile: '09171239999', barangay: 'Bacolod' }).then((c) => c.residentNo));
async function walkIn({ app, sa }: Ctx, payload: Record<string, unknown> = WALK_IN): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/staff/requests/walk-in', headers: sa, payload: { ...payload, resident_id: await residentFor(app) } });
  if (res.statusCode !== 201) throw new Error(res.body);
  return res.json().id as string;
}

/** A freshly verified resident (each call its own), for the Resident ID cases. */
let holderN = 0;
async function idHolder({ app }: Ctx): Promise<string> {
  holderN += 1;
  return (await verifiedCitizen(app, { first: `Holder${'ABCDEFGH'[holderN]}`, last: 'Audit', mobile: `091788800${String(holderN).padStart(2, '0')}`, barangay: 'Bacolod' })).residentNo;
}

/** A flagged pair between two demo accounts (inserted directly; each case gets its own pair). */
let pairN = 0;
async function pair({ app }: Ctx, settled: boolean): Promise<string> {
  const a = await app.deps.store.repo(C.residentAccounts).findOne({ resident_no: 'MM-RES-2024-9001' });
  const b = await app.deps.store.repo(C.residentAccounts).findOne({ resident_no: await residentFor(app) });
  const [x, y] = pairN++ % 2 === 0 ? [a!, b!] : [b!, a!];
  const row = await app.deps.store.run((tx) => tx.repo(C.duplicateCandidates).insert({
    ref: `DUP-AUDIT-${pairN}`, a_account_id: x.id, b_account_id: y.id, barangay: y.barangay, barangay_id: y.barangay_id, match: { rule: 'name_birthdate', fields: ['name', 'birthdate'], score: 80 },
    detected_by: 'scan', status: settled ? 'settled' : 'open', resolution: settled ? 'different' : null, citizen_response: null, citizen_responded_at: null, merged_request_ids: [],
    decided_by_user_id: null, decided_by: null, decided_at: null, history: [],
  }));
  return row.id;
}

/** Sakuna fixtures (S21): an incident from the unverified demo citizen, and rows inserted directly. */
async function incident({ app }: Ctx): Promise<string> {
  const h = bearer(await signIn(app, 'nicanor.sarmiento@example.com'));
  const r = await app.inject({ method: 'POST', url: '/api/v1/citizen/incidents', headers: h, payload: { client_uuid: randomUUID(), type: 'flood', description: 'Audit coverage flood report' } });
  if (r.statusCode !== 201) throw new Error(r.body);
  return r.json().id as string;
}
const hotline = ({ app }: Ctx) => app.deps.store.run(async (tx) => (await tx.repo(C.hotlines).insert({ name: `Audit line ${randomUUID()}`, office: 'MDRRMO', number: '0917 000 0009', kind: 'municipal', source: 'Audit coverage memo', shown: false, sort: 50 })).id);
const centre = ({ app }: Ctx) => app.deps.store.run(async (tx) => (await tx.repo(C.evacuationCentres).insert({ name: `Audit centre ${randomUUID()}`, barangay: 'Tawad', total_capacity: 10, current_occupancy: 0, services: [], amenities: [], contact_number: null, status: 'Standby', lat: null, lng: null, is_sample: false })).id);
const advisory = ({ app }: Ctx, status: 'Draft' | 'Published' = 'Draft') => app.deps.store.run(async (tx) => (await tx.repo(C.advisories).insert({ title: 'Audit advisory', body: 'Audit coverage advisory body', level: 'info', audience_barangays: ['Tawad'], status, created_by: 'Audit', published_at: null, published_by: null, expires_at: null, notified: 0 })).id);

/** Balita fixtures (S22), inserted directly. */
const post = ({ app }: Ctx, status: 'Draft' | 'Published' = 'Draft') => app.deps.store.run(async (tx) => (await tx.repo(C.posts).insert({ kind: 'Abiso', title: 'Audit post', body: 'Audit body', official: 'LGU', author: 'LGU', barangay: null, category_key: null, media: [], status, published_at: status === 'Published' ? '2026-10-01T00:00:00.000Z' : null, published_by: null, created_by: 'Audit', is_sample: false })).id);
const calEvent = ({ app }: Ctx, status: 'Draft' | 'Published' = 'Draft') => app.deps.store.run(async (tx) => (await tx.repo(C.calendarEvents).insert({ title: 'Audit event', starts_on: '2030-01-01', ends_on: null, date_label: 'Jan 1, 2030', time_label: 'Morning', venue: 'Hall', where_note: null, category_key: null, summary: null, agenda: [], image_file_id: null, barangay: null, is_free: true, ended_detail: null, status, published_at: null, published_by: null, created_by: 'Audit', is_sample: false })).id);
const comment = ({ app }: Ctx) => app.deps.store.run(async (tx) => {
  const p = await tx.repo(C.posts).insert({ kind: 'Abiso', title: 'Audit post', body: 'Audit body', official: 'LGU', author: 'LGU', barangay: null, category_key: null, media: [], status: 'Published', published_at: '2026-10-01T00:00:00.000Z', published_by: null, created_by: 'Audit', is_sample: false });
  return (await tx.repo(C.postComments).insert({ post_id: p.id, user_id: 'u', author_name: 'Someone', body: 'Spam', status: 'Visible', moderated_by: null, moderated_at: null, moderation_reason: null })).id;
});

/** App content fixtures (S23): a fresh row per case. */
let acN = 0;
const acRow = ({ app }: Ctx, kind: 'banner' | 'poster' | 'text', status: 'Draft' | 'Live', draft: boolean) => app.deps.store.run(async (tx) => {
  acN += 1;
  const live = status === 'Live' ? { alt: 'Audit', text: 'Audit', where: `audit_${acN}`, lang: 'English', tab: `audit-${acN}`, title: 'Audit' } : null;
  return (await tx.repo(C.appContent).insert({ kind, key: kind === 'text' ? `audit_${acN}:English` : `audit-${acN}`, live, draft: draft ? { ...(live ?? {}), alt: 'Audit draft', where: `audit_${acN}`, lang: 'English', text: 'Draft', tab: `audit-${acN}`, title: 'Draft' } : null, status, sort: 99, edited_by: null, edited_at: null, published_by: null, published_at: null })).id;
});

/** Directory fixtures (S24). */
let dirN = 0;
const dirOffice = ({ app }: Ctx) => app.deps.store.run(async (tx) => { dirN += 1; return (await tx.repo(C.directoryOffices).insert({ key: `audit-${dirN}`, name: 'Audit office', subtitle: '', head_name: null, head_title: null, head_photo_file_id: null, handles_heading: 'X', handles: [], five_days: false, location: 'Hall', phone: null, email: null, shown: true, sort: 99 })).id; });
const dirOfficial = ({ app }: Ctx) => app.deps.store.run(async (tx) => (await tx.repo(C.officials).insert({ name: 'Audit official', position: 'SB', kind: 'sb_member', photo_file_id: null, term: null, source: 'Audit source', shown: true, sort: 99 })).id);
const WEEK = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((day, i) => ({ day, open: i < 4 ? '07:30' : null, close: i < 4 ? '18:00' : null }));

const scheduledBroadcast = async ({ app, sa }: Ctx) => {
  const r = await app.inject({ method: 'POST', url: '/api/v1/staff/broadcasts', headers: sa, payload: { title: 'Audit broadcast', body: 'Audit broadcast body', audience_barangays: ['Tawad'], scheduled_at: new Date(app.deps.clock.now().getTime() + 86_400_000).toISOString() } });
  return r.json().id as string;
};

const anyAccount = async (app: FastifyInstance) => (await app.deps.store.repo(C.residentAccounts).all())[0]!;
const problem = async ({ app }: Ctx, status: 'New' | 'Replied') => {
  const a = await anyAccount(app);
  return (await app.deps.store.repo(C.problemReports).insert({ ref: `PR-AUDIT-${randomUUID()}`, client_uuid: randomUUID(), user_id: a.user_id, account_id: a.id, name: 'Audit', barangay: a.barangay, category: 'Other', screen: null, text: 'Audit report text', app_version: null, status, closed_at: null })).id;
};
const faqEntry = async ({ app }: Ctx) => (await app.deps.store.repo(C.faq).insert({ section: 'Audit', question: 'Audit question?', answer: 'Audit answer', status: 'Draft', sort: 9999, edited_by: null })).id;
const privacy = async ({ app }: Ctx, status: 'Pending Review' | 'Under Verification') => {
  const a = await anyAccount(app);
  return (await app.deps.store.repo(C.privacyRequests).insert({ ref: `DP-AUDIT-${randomUUID()}`, user_id: a.user_id, account_id: a.id, name: 'Audit', barangay: a.barangay, type: 'correct', details: 'Audit correction details', status, handled_by: null, handled_by_user_id: null, due_at: '2030-01-01T00:00:00.000Z', history: [], export_file_id: null, erasure: null, completed_at: null })).id;
};

/** v1.1.1 staff household fixtures: the seeded Villanueva household (Tawad) and a fresh member per case. */
const villanueva = async ({ app }: Ctx) => {
  const a = (await app.deps.store.repo(C.residentAccounts).findOne({ resident_no: 'MM-RES-2024-9101' }))!;
  return (await app.deps.store.repo(C.households).findOne({ owner_account_id: a.id }))!;
};
const freshMember = async (c: Ctx) => {
  const h = await villanueva(c);
  const f = (await c.app.deps.store.repo(C.families).findOne({ household_id: h.id }))!;
  const m = await c.app.deps.store.run((tx) => tx.repo(C.familyMembers).insert({
    owner_account_id: h.owner_account_id, family_id: f.id, household_id: h.id, position: 90, full_name: `Audit Member ${randomUUID()}`, relationship_to_head: 'Other Relative',
    sex: null, birthdate: null, civil_status: null, occupation: null, educational_attainment: null, is_senior_citizen: false, is_pwd: false, is_solo_parent: false,
    is_voter: false, is_four_ps_beneficiary: false, linked_account_id: null, source: 'Admin Portal',
  }));
  return { h, m };
};

async function reviewAudit(app:FastifyInstance){app.config.CENTRE_REVIEW_SYNTHETIC=true;await originalAuditFixture(app);return reviewFixture(app);}
const CASES: Record<string, Case> = {
 'POST /staff/normal-arrival/registry':async({app})=>{const f=await normalArrivalAudit(app),n=++normalArrivalSubjectNumber,who=await verifiedCitizen(app,{first:'NormalRegistry'+n,last:'Audit',mobile:'0917333'+String(n).padStart(4,'0'),barangay:'Matanglad'}),household=await f.call('GET','/citizen/household',who.h);assert.equal(household.statusCode,200,household.body);return{method:'POST',url:f.root+'/registry',headers:f.operator,payload:{...f.key(),family_id:household.json().family.familyId,office_id:f.office.id}};},
 'POST /staff/normal-arrival/drafts':async({app})=>{const f=await normalArrivalAudit(app),selection=await f.selected();return{method:'POST',url:f.root+'/drafts',headers:f.operator,payload:{...f.key(),aggregate_id:f.aggregateId,expected_version:selection.aggregate_version,draft_id:null,expected_draft_version:0,selection}};},
 'POST /staff/normal-arrival/confirmations':async({app})=>{const f=await normalArrivalAudit(app),d=await f.draft();return{method:'POST',url:f.root+'/confirmations',headers:f.operator,payload:{...f.key(),aggregate_id:f.aggregateId,draft_id:d.outcome.original.draft_id,expected_draft_version:d.outcome.original.draft_version,selection_hash:d.outcome.original.selection_hash,physical_confirmed:true,manual_source:'SYNTHETIC actual staff audit attestation'}};},
 'POST /staff/normal-arrival/arrivals':async({app})=>{const f=await normalArrivalAudit(app),d=await f.draft(),c=await f.confirm(d);return{method:'POST',url:f.root+'/arrivals',headers:f.operator,payload:await f.arrivalBody(c)};},
 'POST /staff/normal-transfer/reservations':async({app})=>{const f=await normalTransferAudit(app);return{method:'POST',url:f.root+'/reservations',headers:f.operator,payload:await f.reserveBody()};},
 'POST /staff/normal-transfer/drafts':async({app})=>{const f=await normalTransferAudit(app),r=await f.reserve();return{method:'POST',url:f.root+'/drafts',headers:f.operator,payload:await f.draftBody('depart',r.body.transfer_id)};},
 'POST /staff/normal-transfer/confirmations':async({app})=>{const f=await normalTransferAudit(app),r=await f.reserve();return{method:'POST',url:f.root+'/confirmations',headers:f.operator,payload:await f.confirmBody('depart',r.body.transfer_id)};},
 'POST /staff/normal-transfer/departures':async({app})=>{const f=await normalTransferAudit(app),r=await f.reserve();return{method:'POST',url:f.root+'/departures',headers:f.operator,payload:await f.physicalBody('depart',r.body.transfer_id)};},
 'POST /staff/normal-transfer/receipts':async({app})=>{const f=await normalTransferAudit(app),r=await f.reserve();await f.physical('depart',r.body.transfer_id);return{method:'POST',url:f.root+'/receipts',headers:f.operator,payload:await f.physicalBody('receive',r.body.transfer_id)};},
 'POST /staff/normal-transfer/cancellations':async({app})=>{const f=await normalTransferAudit(app),r=await f.reserve();return{method:'POST',url:f.root+'/cancellations',headers:f.operator,payload:await f.cancelBody(r.body.transfer_id)};},
 'POST /staff/normal-checkout/drafts':async({app})=>{const f=await normalCheckoutAudit(app);return{method:'POST',url:f.root+'/drafts',headers:f.operator,payload:f.payload};},
 'POST /staff/normal-checkout/confirmations':async({app})=>{const f=await normalCheckoutAudit(app);return{method:'POST',url:f.root+'/confirmations',headers:f.operator,payload:await f.confirmPayload()};},
 'POST /staff/normal-checkout/checkouts':async({app})=>{const f=await normalCheckoutAudit(app),r=await f.call('POST',f.root+'/confirmations',f.operator,await f.confirmPayload());assert.equal(r.statusCode,200,r.body);const o=r.json().original;return{method:'POST',url:f.root+'/checkouts',headers:f.operator,payload:{...f.key(),aggregate_id:f.aggregateId,expected_version:o.aggregate_version,draft_id:o.draft_id,expected_draft_version:o.draft_version,confirmation_id:o.confirmation_id,selection_hash:o.selection_hash}};},
 'POST /staff/centre-readiness/{id}/material':async({app})=>{const f=await readinessFixture(app);return{method:'POST',url:f.root+'/material',headers:f.manager,payload:await f.saveBody()};},
 'POST /staff/centre-readiness/{id}/submit':async({app})=>{const f=await readinessFixture(app);await f.save();return{method:'POST',url:f.root+'/submit',headers:f.manager,payload:await f.submitBody()};},
 'POST /staff/centre-readiness/{id}/decisions':async({app})=>{const f=await readinessFixture(app);await f.save();await f.submit();return{method:'POST',url:f.root+'/decisions',headers:f.mdrrmo,payload:await f.decideBody()};},
 'POST /staff/centre-readiness/{id}/assignments/{personId}':async({app})=>{const f=await readinessFixture(app);return{method:'POST',url:f.root+'/assignments/viewer',payload:{client_uuid:randomUUID(),expected_version:1,manager:false,mdrrmo:false,mdrrmo_office_id:null}};},
 'POST /staff/evacuation-planning/compare':async({app})=>{app.config.EVAC_PLANNING_SYNTHETIC=true;const f=await planningFixture(app);return{method:'POST',url:f.root+'/compare',headers:f.A.headers,payload:{source_id:f.source.id,family_id:f.identity.family_id,intent:'arrival',mappings:[f.mapping()]},expectedNoAudit:true};},
 'POST /staff/centre-configurations/{id}/administrative-review/provenance':async({app})=>{const f=await reviewAudit(app);return{method:'POST',url:f.root+'/provenance',headers:f.E.headers,payload:{client_uuid:randomUUID(),expected_version:0,source:'SYNTHETIC audit',source_revision:'SYNTHETIC1',notes:'SYNTHETIC audit provenance'}};},
 'POST /staff/centre-configurations/{id}/administrative-review/cases':async({app})=>{const f=await reviewAudit(app);return{method:'POST',url:f.root+'/cases',headers:f.A.headers,payload:{client_uuid:randomUUID(),manifest:await f.manifest(),predecessor_id:null,expected_lineage_version:0,reason:'SYNTHETIC audit preparation'}};},
 'POST /staff/centre-configurations/{id}/administrative-review/cases/{case_id}/recapture':async({app})=>{const f=await reviewAudit(app),c=await f.prepare();return{method:'POST',url:f.root+'/cases/'+c.id+'/recapture',headers:f.A.headers,payload:{client_uuid:randomUUID(),expected_version:1,manifest:await f.manifest()}};},
 'POST /staff/centre-configurations/{id}/administrative-review/cases/{case_id}/submit':async({app})=>{const f=await reviewAudit(app),c=await f.prepare();return{method:'POST',url:f.root+'/cases/'+c.id+'/submit',headers:f.A.headers,payload:{client_uuid:randomUUID(),expected_version:1}};},
 'POST /staff/centre-configurations/{id}/administrative-review/cases/{case_id}/decide':async({app})=>{const f=await reviewAudit(app),c=await f.prepare();await f.submit(c.id);return{method:'POST',url:f.root+'/cases/'+c.id+'/decide',headers:f.B.headers,payload:{client_uuid:randomUUID(),expected_version:2,outcome:'administratively_approved',reason:'SYNTHETIC audit decision'}};},
 'POST /staff/centre-configurations/{id}/administrative-review/cases/{case_id}/revoke':async({app})=>{const f=await reviewAudit(app),c=await f.prepare();await f.submit(c.id);await f.decide(c.id);const view=(await f.call('GET','/cases/'+c.id)).json();return{method:'POST',url:f.root+'/cases/'+c.id+'/revoke',headers:f.D.headers,payload:{client_uuid:randomUUID(),expected_version:3,decision_id:view.decision.id,reason:'SYNTHETIC audit revoke'}};},
 'POST /staff/centre-configurations/{id}/administrative-review/commands/{uuid}/fence':async({app})=>{const f=await reviewAudit(app);return{method:'POST',url:f.root+'/commands/'+randomUUID()+'/fence',headers:f.A.headers,payload:{kind:'prepare'}};},
  'POST /staff/centre-configurations/{id}/evidence/{evidence_id}/originals/intents':async({app})=>{const f=await originalAuditFixture(app);return{method:'POST',url:f.root+'/intents',headers:f.sa,payload:f.body};},
  'POST /staff/centre-configurations/{id}/evidence/{evidence_id}/originals/intents/{uuid}/cancel':async({app})=>{const f=await originalAuditFixture(app);return{method:'POST',url:f.root+'/intents/'+f.uuid+'/cancel',headers:f.sa,payload:{}};},
  'POST /staff/centre-configurations/{id}/evidence/{evidence_id}/originals/intents/{uuid}/transfer':async({app})=>{const f=await originalAuditFixture(app);assert.equal((await f.reserve()).statusCode,200);const mp=multipart({},{data:f.bytes,filename:'Synthetic original.png',contentType:'image/png'});return{method:'POST',url:f.root+'/intents/'+f.uuid+'/transfer',headers:{...f.sa,...mp.headers},payload:mp.payload};},
  'POST /staff/centre-configurations/{id}/evidence/{evidence_id}/originals/attach':async({app})=>{const f=await originalAuditFixture(app),file=await f.upload();return{method:'POST',url:f.root+'/attach',headers:f.sa,payload:{client_uuid:randomUUID(),file_id:file,expected_version:1,expected_configuration_version:3,profile_revision:1}};},
  'POST /staff/centre-configurations/{id}/evidence/{evidence_id}/originals/unlink':async({app})=>{const f=await originalAuditFixture(app),file=await f.upload();assert.equal((await f.call('POST',f.root+'/attach',f.sa,{client_uuid:randomUUID(),file_id:file,expected_version:1,expected_configuration_version:3,profile_revision:1})).statusCode,200);return{method:'POST',url:f.root+'/unlink',headers:f.sa,payload:{client_uuid:randomUUID(),file_id:file,expected_version:2,expected_configuration_version:4,profile_revision:1,reason:'Synthetic audit unlink'}};},
  'POST /staff/centre-configurations':async({app})=>{const f=await centreFixture(app);return{method:'POST',url:'/staff/centre-configurations',payload:{client_uuid:randomUUID(),centre_id:f.id,profile_revision:1}};},
  'POST /staff/centre-configurations/{id}/inventory':async({app})=>{const f=await configurationFixture(app);return{method:'POST',url:f.configPath+'/inventory',payload:{client_uuid:randomUUID(),expected_version:3,profile_revision:1,inventory:{...f.inventory,rooms:[{...f.inventory.rooms[0]!,people:1}]}}};},
  'POST /staff/centre-configurations/{id}/evidence':async({app})=>{const f=await configurationFixture(app);return{method:'POST',url:f.configPath+'/evidence',payload:{client_uuid:randomUUID(),expected_version:3,profile_revision:1,fields:configurationEvidence()}};},
  'PUT /staff/centre-configurations/{id}/evidence/{evidence_id}':async({app})=>{const f=await configurationFixture(app);return{method:'PUT',url:f.configPath+'/evidence/'+f.evidenceId,payload:{client_uuid:randomUUID(),expected_version:1,expected_configuration_version:3,profile_revision:1,fields:{...f.fields,finding:'Synthetic revised finding'}}};},
  'POST /staff/centre-configurations/{id}/policy':async({app})=>{const f=await configurationFixture(app);return{method:'POST',url:f.configPath+'/policy',payload:{client_uuid:randomUUID(),expected_version:3,profile_revision:1,policy:{source:'Synthetic source',source_revision:'',context:'',requirements:'',proposed_roles:[],proposed_approver_ids:[],separation:'unset',proposed_receiving_office_ids:[],effective:null,expires:null}}};},
  'POST /staff/centre-configurations/{id}/submit':async({app})=>{const f=await configurationFixture(app);return{method:'POST',url:f.configPath+'/submit',payload:{client_uuid:randomUUID(),expected_version:3,profile_revision:1}};},
  'POST /staff/centre-configurations/{id}/withdraw':async({app})=>{const f=await configurationFixture(app);assert.equal((await f.call('POST',f.configPath+'/submit',f.sa,{client_uuid:randomUUID(),expected_version:3,profile_revision:1})).statusCode,200);return{method:'POST',url:f.configPath+'/withdraw',payload:{client_uuid:randomUUID(),expected_version:4,profile_revision:1}};},
  'POST /staff/centre-configurations/{id}/rebind':async({app})=>{const f=await configurationFixture(app);assert.equal((await f.call('PATCH',f.path,f.sa,{client_uuid:randomUUID(),expected_version:1,profile:{...f.profile,address:'Synthetic changed profile source'}})).statusCode,200);return{method:'POST',url:f.configPath+'/rebind',payload:{client_uuid:randomUUID(),expected_version:3,profile_revision:2}};},
  'POST /staff/centre-import-preview':async({app})=>{const f=await importFixture(app);return{method:'POST',url:'/staff/centre-import-preview',payload:{job_id:randomUUID(),csv:csv([f.fields])},expectedNoAudit:true};},
  'POST /staff/centre-imports/{id}/rows/{key}':async({app})=>{const f=await importFixture(app),p=await f.preview();return{method:'POST',url:'/staff/centre-imports/'+p.job_id+'/rows/1',payload:{client_uuid:randomUUID(),row_token:p.rows[0].row_token,decision:'Create',confirmed_update:false}};},
  'POST /staff/centre-profiles':async({app})=>{const f=await centreFixture(app);return{method:'POST',url:f.base,payload:{client_uuid:randomUUID(),profile:{...f.profile,name:'Synthetic audit '+randomUUID()}}};},
  'POST /staff/centre-profiles/{id}/adopt':async({app,sa})=>{const f=await centreFixture(app);const b=f.bars[0]!;const old=await caller(app)('POST','/staff/evacuation-centres',sa,{name:'Synthetic legacy '+randomUUID(),barangay:b.name,total_capacity:5});assert.equal(old.statusCode,201,old.body);return{method:'POST',url:f.base+'/'+old.json().id+'/adopt',payload:{client_uuid:randomUUID(),expected_version:old.json().version,profile:{...f.profile,name:old.json().name}}};},
  'PATCH /staff/centre-profiles/{id}':async({app})=>{const f=await centreFixture(app);return{method:'PATCH',url:f.path,payload:{client_uuid:randomUUID(),expected_version:1,profile:{...f.profile,address:'Synthetic changed audit address'}}};},
  'POST /staff/centre-profiles/{id}/share':async({app})=>{const f=await centreFixture(app);return{method:'POST',url:f.path+'/share',payload:await f.shareBody()};},
  'POST /staff/centre-profiles/{id}/withdraw':async({app})=>{const f=await centreFixture(app);await f.publish();return{method:'POST',url:f.path+'/withdraw',payload:{client_uuid:randomUUID(),expected_version:2}};},
  'POST /staff/coordination-contacts':async({app})=>{const f=await coordinationFixture(app);return{method:'POST',url:'/staff/coordination-contacts',payload:{client_uuid:randomUUID(),data:{...f.data,phone:f.data.phone+'1'}}};},
  'POST /staff/coordination-contacts/{id}/adopt':async({app,sa})=>{const f=await coordinationFixture(app);const old=await caller(app)('POST','/staff/hotlines',sa,{name:'Synthetic audit legacy',office:'Synthetic',number:f.data.phone+'2',source:'Synthetic only',shown:false});assert.equal(old.statusCode,201,old.body);return{method:'POST',url:'/staff/coordination-contacts/'+old.json().id+'/adopt',payload:{client_uuid:randomUUID(),expected_version:old.json().version,data:{...f.data,phone:f.data.phone+'2'}}};},
  'PATCH /staff/coordination-contacts/{id}':async({app})=>{const f=await coordinationFixture(app);return{method:'PATCH',url:f.path,payload:{client_uuid:randomUUID(),expected_version:1,data:{...f.data,name:'Synthetic audit edit'}}};},
  'POST /staff/coordination-contacts/{id}/verify':async({app})=>{const f=await coordinationFixture(app);return{method:'POST',url:f.path+'/verify',payload:await f.verifyBody()};},
  'POST /staff/coordination-contacts/{id}/publish':async({app})=>{const f=await coordinationFixture(app);await f.verify();return{method:'POST',url:f.path+'/publish',payload:{client_uuid:randomUUID(),expected_version:(await f.raw()).version}};},
  'POST /staff/coordination-contacts/{id}/withdraw':async({app})=>{const f=await coordinationFixture(app);await f.publish();return{method:'POST',url:f.path+'/withdraw',payload:{client_uuid:randomUUID(),expected_version:(await f.raw()).version,reason:'Synthetic withdrawal'}};},
  'POST /staff/coordination-contacts/{id}/revoke':async({app})=>{const f=await coordinationFixture(app);await f.verify();return{method:'POST',url:f.path+'/revoke',payload:{client_uuid:randomUUID(),expected_version:(await f.raw()).version,reason:'Synthetic revocation'}};},
  'POST /staff/coordination-contacts/{id}/availability':async({app})=>{const f=await coordinationFixture(app);return{method:'POST',url:f.path+'/availability',payload:{client_uuid:randomUUID(),expected_version:1,availability:{value:'reported_unavailable',source_evidence:'Synthetic shift report',checked_at:f.at,expires_at:f.until}}};},
  'PUT /staff/coordination-access/{id}':async({app})=>{const f=await coordinationFixture(app);const old=await app.deps.store.repo(C.directoryAccess).findOne({person_id:'viewer'});return{method:'PUT',url:'/staff/coordination-access/viewer',payload:{expected_version:old?.version??0,lgu:false,office_ids:[f.office.id],barangay_ids:[f.bars[0]!.id],centre_ids:[],event_ids:[]}};},
  'PUT /staff/relief-access/{id}':async({app})=>{const f=await reliefAudit(app);const p=(await app.deps.store.repo(C.staffProfiles).findOne({person_id:'viewer'}))!;return {method:'PUT',url:'/staff/relief-access/'+p.id,payload:{expected_version:0,office_ids:[f.office.id],warehouse_ids:[f.w.id]}};},
  'POST /staff/relief-warehouses':async({app})=>{const f=await reliefAudit(app);return {method:'POST',url:'/staff/relief-warehouses',payload:{client_uuid:randomUUID(),data:f.warehouseData}};},
  'POST /staff/relief-items':async({app})=>{const f=await reliefAudit(app);return {method:'POST',url:'/staff/relief-items',payload:{client_uuid:randomUUID(),data:f.itemData}};},
  'POST /staff/relief-cycles':async({app})=>{const f=await reliefAudit(app);return {method:'POST',url:'/staff/relief-cycles',payload:{client_uuid:randomUUID(),data:{...f.cycleData,code:randomUUID()}}};},
  'POST /staff/relief-lots':async({app})=>{const f=await reliefAudit(app);return {method:'POST',url:'/staff/relief-lots',payload:{client_uuid:randomUUID(),data:{...f.lotData,lot_code:randomUUID()}}};},
  'POST /staff/relief-requests':async({app})=>{const f=await reliefAudit(app);return {method:'POST',url:'/staff/relief-requests',payload:{client_uuid:randomUUID(),fields:f.fields,private_note:''}};},
  'PATCH /staff/relief-requests/{id}':async({app})=>{const f=await reliefAudit(app);const d=await f.draft();return {method:'PATCH',url:d.path,payload:{client_uuid:randomUUID(),expected_version:1,fields:{...f.fields,quantity:'2'},private_note:''}};},
  'POST /staff/relief-requests/{id}/submit':async({app})=>{const f=await reliefAudit(app);const d=await f.draft();return {method:'POST',url:d.path+'/submit',payload:{client_uuid:randomUUID(),expected_version:1},expectedStatus:503};},
  'POST /staff/relief-lots/{id}/receive':async({app})=>{const f=await reliefAudit(app);return {method:'POST',url:`/staff/relief-lots/${f.lot.id}/receive`,payload:{client_uuid:randomUUID(),expected_version:1,fields:f.physical},expectedStatus:503};},
  'POST /staff/relief-lots/{id}/adjust':async({app})=>{const f=await reliefAudit(app);return {method:'POST',url:`/staff/relief-lots/${f.lot.id}/adjust`,payload:{client_uuid:randomUUID(),expected_version:1,fields:f.physical},expectedStatus:503};},
  'PUT /staff/evacuation-office-access/{id}':async({app})=>{const f=await evacAudit(app);const profile=(await app.deps.store.repo(C.staffProfiles).findOne({person_id:'viewer'}))!;const existing=await app.deps.store.repo(C.evacuationAccess).findOne({person_id:'viewer'});return{method:'PUT',url:'/staff/evacuation-office-access/'+profile.id,payload:{expected_version:existing?.version??0,office_ids:[f.office.id],receiving_centre_ids:[f.b.id]}};},
  'POST /staff/evacuation-qr-lookup':async({app})=>{const f=await evacAudit(app);const account=(await app.deps.store.repo(C.residentAccounts).get(f.identity.owner_account_id))!;const card=(await app.deps.store.repo(C.residentIds).findOne({account_id:account.id}))!;app.config.ID_QR_APPROVED=true;return{method:'POST',url:'/staff/evacuation-qr-lookup',payload:{office_id:f.office.id,token:app.deps.idSigner.sign({v:1,n:card.number,g:card.generation,exp:card.valid_until,iat:Math.floor(app.deps.clock.now().getTime()/1000)})}};},
  'POST /staff/evacuation-families':async({app})=>{const s=await evacSubject(app);return{method:'POST',url:'/staff/evacuation-families',payload:{client_uuid:randomUUID(),family_id:s.familyId,office_id:s.office.id}};},
  'POST /staff/evacuation-families/{id}/drafts':async({app})=>{const f=await evacAudit(app);return{method:'POST',url:f.path+'/drafts',payload:{client_uuid:randomUUID(),expected_version:1,fields:{purpose:'arrival',member_ids:f.identity.member_ids,placement:f.place(f.a),transfer_id:null,destination:'Synthetic destination',follow_up:'Synthetic follow-up'}}};},
  'PUT /staff/evacuation-drafts/{id}':async({app})=>{const f=await evacAudit(app);const d=await f.draft('arrival');return{method:'PUT',url:'/staff/evacuation-drafts/'+d.id,payload:{client_uuid:randomUUID(),expected_version:d.version,fields:{purpose:'arrival',member_ids:d.member_ids,placement:d.placement,transfer_id:null,destination:'Synthetic revised destination',follow_up:'Synthetic follow-up'}}};},
  'POST /staff/evacuation-drafts/{id}/confirm':async({app})=>{const f=await evacAudit(app);const d=await f.draft('arrival');return{method:'POST',url:'/staff/evacuation-drafts/'+d.id+'/confirm',payload:{client_uuid:randomUUID(),expected_version:d.version,physical_confirmed:true,identity:{kind:'manual',source:'Synthetic actual attestation'}}};},
  'POST /staff/evacuation-families/{id}/arrive':async({app})=>{const f=await evacAudit(app);const d=await f.draft('arrival');return{method:'POST',url:f.path+'/arrive',payload:{client_uuid:randomUUID(),expected_version:1,draft_id:d.id,centre_versions:await f.versions()}};},
  'POST /staff/evacuation-families/{id}/transfers':async({app})=>{const f=await evacAudit(app);await f.arriveAll();return{method:'POST',url:f.path+'/transfers',payload:{client_uuid:randomUUID(),expected_version:(await f.current()).version,transfer_id:randomUUID(),member_ids:f.identity.member_ids,destination:f.place(f.b),centre_versions:await f.versions()}};},
  'POST /staff/evacuation-families/{id}/depart':async({app})=>{const f=await evacAudit(app);await f.arriveAll();const transfer_id=randomUUID();const reserve=await f.call('POST',f.path+'/transfers',f.sa,{client_uuid:randomUUID(),expected_version:(await f.current()).version,transfer_id,member_ids:f.identity.member_ids,destination:f.place(f.b),centre_versions:await f.versions()});assert.equal(reserve.statusCode,200,reserve.body);const d=await f.draft('departure',f.identity.member_ids,null,transfer_id);return{method:'POST',url:f.path+'/depart',payload:{client_uuid:randomUUID(),expected_version:(await f.current()).version,draft_id:d.id,centre_versions:await f.versions()}};},
  'POST /staff/evacuation-families/{id}/receive':async({app})=>{const f=await evacAudit(app);await f.arriveAll();const transfer_id=randomUUID();const r=await f.call('POST',f.path+'/transfers',f.sa,{client_uuid:randomUUID(),expected_version:(await f.current()).version,transfer_id,member_ids:f.identity.member_ids,destination:f.place(f.b),centre_versions:await f.versions()});assert.equal(r.statusCode,200,r.body);const d=await f.draft('departure',f.identity.member_ids,null,transfer_id);const dep=await f.call('POST',f.path+'/depart',f.sa,{client_uuid:randomUUID(),expected_version:(await f.current()).version,draft_id:d.id,centre_versions:await f.versions()});assert.equal(dep.statusCode,200,dep.body);const receipt=await f.draft('receipt',f.identity.member_ids,f.place(f.b),transfer_id);return{method:'POST',url:f.path+'/receive',payload:{client_uuid:randomUUID(),expected_version:(await f.current()).version,draft_id:receipt.id,centre_versions:await f.versions()}};},
  'POST /staff/evacuation-families/{id}/cancel-transfer':async({app})=>{const f=await evacAudit(app);await f.arriveAll();const transfer_id=randomUUID();const r=await f.call('POST',f.path+'/transfers',f.sa,{client_uuid:randomUUID(),expected_version:(await f.current()).version,transfer_id,member_ids:f.identity.member_ids,destination:f.place(f.b),centre_versions:await f.versions()});assert.equal(r.statusCode,200,r.body);return{method:'POST',url:f.path+'/cancel-transfer',payload:{client_uuid:randomUUID(),expected_version:(await f.current()).version,transfer_id,centre_versions:await f.versions()}};},
  'POST /staff/evacuation-families/{id}/checkout':async({app})=>{const f=await evacAudit(app);await f.arriveAll();const d=await f.draft('departure',f.identity.member_ids,null);return{method:'POST',url:f.path+'/checkout',payload:{client_uuid:randomUUID(),expected_version:(await f.current()).version,draft_id:d.id,centre_versions:await f.versions()}};},
  'POST /staff/evacuation-families/{id}/assistance':async({app})=>{const f=await evacAudit(app);return{method:'POST',url:f.path+'/assistance',payload:{client_uuid:randomUUID(),expected_version:1,fields:{kind:'Synthetic',provider:'Synthetic provider',occurred_at:app.deps.clock.now().toISOString(),follow_up:'Synthetic follow-up',citizen_summary:'Synthetic safe summary',private_note:'Synthetic private note'}}};},
  'POST /staff/evacuation-assistance/{id}/complete':async({app})=>{const f=await evacAudit(app);const r=await f.call('POST',f.path+'/assistance',f.sa,{client_uuid:randomUUID(),expected_version:1,fields:{kind:'Synthetic',provider:'Synthetic provider',occurred_at:app.deps.clock.now().toISOString(),follow_up:'Synthetic follow-up',citizen_summary:'Synthetic safe summary',private_note:'Synthetic private note'}});assert.equal(r.statusCode,200,r.body);return{method:'POST',url:'/staff/evacuation-assistance/'+r.json().id+'/complete',payload:{client_uuid:randomUUID(),expected_version:r.json().version,source:'Synthetic completed follow-up evidence'}};},
  'PUT /staff/alert-office-access/{personId}':async({app})=>({method:'PUT',url:'/staff/alert-office-access/viewer',payload:{expected_version:(await app.deps.store.repo(C.alertAccess).findOne({person_id:'viewer'}))?.version??0,office_ids:[(await app.deps.store.repo(C.offices).findOne({key:'mdrrmo'}))!.id]}}),
  'POST /staff/alert-communities':async({app,sa})=>{const f=await alertFixture(app,sa);return{method:'POST',url:'/staff/alert-communities',payload:{client_uuid:randomUUID(),data:{office_id:f.community.office_id,barangay_id:f.community.barangay_id,name:'Audit canonical community '+randomUUID(),provenance:f.community.provenance,active:true}}};},
  'PATCH /staff/alert-communities/{id}':async({app,sa})=>{const f=await alertFixture(app,sa);return{method:'PATCH',url:'/staff/alert-communities/'+f.community.id,payload:{client_uuid:randomUUID(),expected_version:f.community.version,data:{office_id:f.community.office_id,barangay_id:f.community.barangay_id,name:'Corrected synthetic source '+randomUUID(),provenance:{...f.community.provenance,checked_at:app.deps.clock.now().toISOString()},active:true}}};},
  'PUT /staff/alert-memberships/{userId}':async({app,sa})=>{const f=await alertFixture(app,sa);const m=(await app.deps.store.repo(C.alertMemberships).findOne({user_id:f.account.user_id}))!;return{method:'PUT',url:'/staff/alert-memberships/'+f.account.user_id,payload:{client_uuid:randomUUID(),expected_version:m.version,community_id:f.community.id,provenance:{...m.provenance,source:'Renewed synthetic membership check',checked_at:app.deps.clock.now().toISOString()},active:true}};},
  'POST /staff/alert-advisories':async({app,sa})=>{const f=await alertFixture(app,sa);return{method:'POST',url:'/staff/alert-advisories',payload:{client_uuid:randomUUID(),content:{...f.content,title:'Fresh audit advisory '+randomUUID()}}};},
  'PATCH /staff/alert-advisories/{id}':async({app,sa})=>{const f=await alertFixture(app,sa);return{method:'PATCH',url:f.path,payload:{client_uuid:randomUUID(),expected_version:f.bundle.advisory.version,content:{...f.content,title:'Changed audit title '+randomUUID()},reason:'Explicit source correction'}};},
  'POST /staff/alert-advisories/{id}/review':async({app,sa})=>{const f=await alertFixture(app,sa);return{method:'POST',url:f.path+'/review',payload:{client_uuid:randomUUID(),expected_version:f.bundle.advisory.version,checks:{audience:true,action:true,equivalence:true},source:'Actual scoped audit review'}};},
  'POST /staff/alert-advisories/{id}/approve':async({app,sa})=>{const f=await alertFixture(app,sa);const b=await f.request('POST',f.path+'/review',{client_uuid:randomUUID(),expected_version:f.bundle.advisory.version,checks:{audience:true,action:true,equivalence:true},source:'Audit checks'});return{method:'POST',url:f.path+'/approve',payload:{client_uuid:randomUUID(),expected_version:b.advisory.version,checks:{audience:true,action:true,equivalence:true},source:'Actual audit approval'}};},
  'POST /staff/alert-advisories/{id}/publish':async({app,sa})=>{const f=await alertFixture(app,sa,'Approved',true);return{method:'POST',url:f.path+'/publish',payload:{client_uuid:randomUUID(),expected_version:f.bundle.advisory.version,reason:'Explicit public exercise publication'}};},
  'POST /staff/alert-advisories/{id}/withdraw':async({app,sa})=>{const f=await alertFixture(app,sa,'Published');return{method:'POST',url:f.path+'/withdraw',payload:{client_uuid:randomUUID(),expected_version:f.bundle.advisory.version,reason:'Explicit exercise withdrawal'}};},
  'POST /staff/alert-advisories/{id}/supersede':async({app,sa})=>{const old=await alertFixture(app,sa,'Published');const replacement=await alertFixture(app,sa,'Published');return{method:'POST',url:old.path+'/supersede',payload:{client_uuid:randomUUID(),expected_version:old.bundle.advisory.version,replacement_id:replacement.bundle.advisory.id,reason:'Explicit current replacement'}};},
  'POST /staff/alert-advisories/{id}/outreach':async({app,sa})=>{const f=await alertFixture(app,sa,'Approved');return{method:'POST',url:f.path+'/outreach',payload:{client_uuid:randomUUID(),expected_version:f.bundle.advisory.version,community_id:f.community.id,source:'Sourced audit focal confirmation',occurred_at:app.deps.clock.now().toISOString()}};},
  'POST /staff/alert-advisories/{id}/followup':async({app,sa})=>{const f=await alertFixture(app,sa);return{method:'POST',url:f.path+'/followup',payload:{client_uuid:randomUUID(),expected_version:f.bundle.advisory.version,community_id:f.community.id,owner_person_id:'sa',finding:'Missing contact or unknown membership',action:'Accountable synthetic follow-up',due_on:manilaDate(app.deps.clock.now())}};},
  'POST /staff/alert-followups/{id}/complete':async({app,sa})=>{const f=await alertFixture(app,sa,'Published');const task=(await app.deps.store.repo(C.alertFollowups).findOne({advisory_id:f.bundle.advisory.id}))!;return{method:'POST',url:'/staff/alert-followups/'+task.id+'/complete',payload:{client_uuid:randomUUID(),expected_version:task.version,advisory_expected_version:f.bundle.advisory.version,source:'Explicit task evidence, not delivery'}};},
  'POST /staff/alert-advisories/{id}/send':async({app,sa})=>{app.deps.alertTransport=new LocalSandboxAlertTransport(Buffer.alloc(32,74));const f=await alertFixture(app,sa,'Published');return{method:'POST',url:f.path+'/send',payload:{client_uuid:randomUUID(),expected_version:f.bundle.advisory.version,channels:['sms']}};},
  'POST /staff/alert-advisories/{id}/retry':async({app,sa})=>{app.deps.alertTransport=new LocalSandboxAlertTransport(Buffer.alloc(32,75));const f=await alertFixture(app,sa,'Published');const sent=await f.request('POST',f.path+'/send',{client_uuid:randomUUID(),expected_version:f.bundle.advisory.version,channels:['sms']});const d=sent.deliveries[0];await app.deps.store.repo(C.alertDeliveries).update(d.id,{state:'failed',retry_eligible:true,error:'Synthetic known non-delivery fixture'});return{method:'POST',url:f.path+'/retry',payload:{client_uuid:randomUUID(),expected_version:sent.advisory_version,channels:['sms'],delivery_ids:[d.id]}};},
  'POST /staff/alert-legacy-advisories/{id}/adopt':async({app,sa})=>{const f=await alertFixture(app,sa,'Draft',true);const legacy=await app.deps.store.repo(C.advisories).insert({title:f.content.title,body:f.content.body,level:f.content.level,audience_barangays:[],status:'Archived',created_by:'Historical source',published_at:null,published_by:null,expires_at:null,notified:0});return{method:'POST',url:'/staff/alert-legacy-advisories/'+legacy.id+'/adopt',payload:{client_uuid:randomUUID(),expected_version:legacy.version,content:f.content,reason:'Explicit retained legacy adoption'}};},
  'PUT /staff/command-office-access/{personId}':async({app})=>({method:'PUT',url:'/staff/command-office-access/viewer',payload:{expected_version:(await app.deps.store.repo(C.commandAccess).findOne({person_id:'viewer'}))?.version??0,office_ids:[(await app.deps.store.repo(C.offices).findOne({key:'mdrrmo'}))!.id]}}),
  'POST /staff/command-incidents':async({app,sa})=>{const f=await commandFixture(app,sa);return {method:'POST',url:'/staff/command-incidents',payload:{client_uuid:randomUUID(),event_id:null,office_id:f.office.id,barangay_id:f.bundle.incident.barangay_id,source:'hotline',reporter:'Synthetic caller',data:commandData()}};},
  'PATCH /staff/command-incidents/{id}':async({app,sa})=>{const f=await commandFixture(app,sa);return {method:'PATCH',url:f.path,payload:{client_uuid:randomUUID(),expected_version:f.bundle.incident.version,data:{...f.bundle.incident.assessment,description:'Material synthetic correction '+randomUUID()},reason:'Correct intake evidence'}};},
  'POST /staff/command-incidents/{id}/verify':async({app,sa})=>{const f=await commandFixture(app,sa);return {method:'POST',url:`${f.path}/verify`,payload:{client_uuid:randomUUID(),expected_version:f.bundle.incident.version,triage:f.triage}};},
  'POST /staff/command-incidents/{id}/dispatch':async({app,sa})=>{
    const f=await commandFixture(app,sa,'dispatched');const allocated=await app.deps.store.repo(C.commandResources).require(f.resource.id);
    await f.request('POST',`${f.path}/cancel`,{client_uuid:randomUUID(),expected_version:f.bundle.incident.version,reason:'Prepare independent dispatch audit fixture',resource_versions:{[allocated.id]:allocated.version}});
    const resource=await f.request('POST',`/staff/command-resources/${allocated.id}/readiness`,{client_uuid:randomUUID(),expected_version:(await app.deps.store.repo(C.commandResources).require(allocated.id)).version,readiness:{state:'available',source:'Fresh synthetic inspection',checked_at:app.deps.clock.now().toISOString(),expires_at:new Date(app.deps.clock.now().getTime()+3600000).toISOString(),roster_checked:true,equipment_checked:true,comms_checked:true}});
    return {method:'POST',url:`${f.path}/dispatch`,payload:{client_uuid:randomUUID(),expected_version:(await app.deps.store.repo(C.commandCases).require(f.own.id)).version,resources:[{resource_id:resource.id,expected_version:resource.version,quantity:1}],lead_person_id:resource.lead_person_id,instructions:'Synthetic audit dispatch',suitability_attested:true,proposed_destination:''}};
  },
  'POST /staff/command-incidents/{id}/cancel':async({app,sa})=>{const f=await commandFixture(app,sa,'dispatched');const r=await app.deps.store.repo(C.commandResources).require(f.resource.id);return {method:'POST',url:`${f.path}/cancel`,payload:{client_uuid:randomUUID(),expected_version:f.bundle.incident.version,reason:'Synthetic cancelled dispatch',resource_versions:{[r.id]:r.version}}};},
  'POST /staff/command-incidents/{id}/response':async({app,sa})=>{const f=await commandFixture(app,sa,'dispatched');return {method:'POST',url:`${f.path}/response`,payload:{client_uuid:randomUUID(),expected_version:f.bundle.incident.version,action:'arrived',occurred_at:app.deps.clock.now().toISOString(),notes:'Synthetic actual response',people:0,evidence_ids:[]}};},
  'POST /staff/command-incidents/{id}/closure':async({app,sa})=>{const f=await commandFixture(app,sa,'closure_review');const body=f.bundle.incident.closure;const returned=await f.request('POST',`${f.path}/review`,{client_uuid:randomUUID(),expected_version:f.bundle.incident.version,decision:'return',reason:'Synthetic correction',evidence_attested:false});const {response_revision:_r,proposed_by_user_id:_u,proposed_at:_a,...closure}=body;return {method:'POST',url:`${f.path}/closure`,payload:{client_uuid:randomUUID(),expected_version:returned.incident.version,closure}};},
  'POST /staff/command-incidents/{id}/review':async({app,sa})=>{const f=await commandFixture(app,sa,'closure_review');const reviewer=await commandReviewer(app,sa,f.office.id);return {method:'POST',url:`${f.path}/review`,headers:reviewer,payload:{client_uuid:randomUUID(),expected_version:f.bundle.incident.version,decision:'approve',reason:'Independent closure audit',evidence_attested:true,evidence_digest:f.bundle.evidence_digest}};},
  'POST /staff/command-resources':async({app,sa})=>{const f=await commandFixture(app,sa);return {method:'POST',url:'/staff/command-resources',payload:{client_uuid:randomUUID(),...resourceData(f.office.id,f.bundle.incident.barangay_id)}};},
  'PATCH /staff/command-resources/{id}':async({app,sa})=>{const f=await commandFixture(app,sa);const data=resourceData(f.office.id,f.bundle.incident.barangay_id);const r=await f.request('POST','/staff/command-resources',{client_uuid:randomUUID(),...data});return {method:'PATCH',url:`/staff/command-resources/${r.id}`,payload:{client_uuid:randomUUID(),expected_version:r.version,data:{...data,notes:'Material synthetic resource correction'}}};},
  'POST /staff/command-resources/{id}/readiness':async({app,sa})=>{const f=await commandFixture(app,sa);const r=await f.request('POST','/staff/command-resources',{client_uuid:randomUUID(),...resourceData(f.office.id,f.bundle.incident.barangay_id)});return {method:'POST',url:`/staff/command-resources/${r.id}/readiness`,payload:{client_uuid:randomUUID(),expected_version:r.version,readiness:{state:'available',source:'Synthetic readiness audit',checked_at:app.deps.clock.now().toISOString(),expires_at:new Date(app.deps.clock.now().getTime()+3600000).toISOString(),roster_checked:true,equipment_checked:true,comms_checked:true}}};},
  'POST /staff/command-incidents/{id}/handoff':async({app,sa})=>{const f=await commandFixture(app,sa,'responding');await commandReviewer(app,sa,f.office.id);return {method:'POST',url:`${f.path}/handoff`,payload:{client_uuid:randomUUID(),expected_version:f.bundle.incident.version,destination_office_id:f.office.id,receiver_person_id:'viewer',summary:'Synthetic receiving coordination',reference:'SYNTHETIC-RECEIVE'}};},
  'POST /staff/command-receiving/{id}/acknowledge':async({app,sa})=>{const f=await commandFixture(app,sa,'responding');const reviewer=await commandReviewer(app,sa,f.office.id);const sent=await f.request('POST',`${f.path}/handoff`,{client_uuid:randomUUID(),expected_version:f.bundle.incident.version,destination_office_id:f.office.id,receiver_person_id:'viewer',summary:'Synthetic receiving coordination',reference:'SYNTHETIC-RECEIVE'});const h=await app.deps.store.repo(C.commandHandoffs).require(sent.incident.current_handoff_id);return {method:'POST',url:`/staff/command-receiving/${h.id}/acknowledge`,headers:reviewer,payload:{client_uuid:randomUUID(),expected_version:sent.incident.version,handoff_expected_version:h.version,acknowledgement:'Synthetic real receiver confirms'}};},
  'POST /staff/command-legacy-incidents/{id}/adopt':async(c)=>{const id=await incident(c);const old=await c.app.deps.store.repo(C.incidents).require(id);const office=(await c.app.deps.store.repo(C.offices).findOne({key:'mdrrmo'}))!;return {method:'POST',url:`/staff/command-legacy-incidents/${id}/adopt`,payload:{client_uuid:randomUUID(),expected_version:old.version,office_id:office.id,event_id:null,reason:'Explicit synthetic legacy adoption'}};},
  'POST /staff/disaster-reports':async({app,sa})=>{const f=await reportFixture(app,sa);return {method:'POST',url:'/staff/disaster-reports',payload:{...f.body,client_uuid:randomUUID()}};},
  'PUT /staff/report-office-access/{personId}':async({app})=>({method:'PUT',url:'/staff/report-office-access/viewer',payload:{expected_version:(await app.deps.store.repo(C.reportAccess).findOne({person_id:'viewer'}))?.version??0,office_ids:[(await app.deps.store.repo(C.offices).find({limit:1}))[0]!.id]}}),
  'POST /staff/report-improvements':async({app,sa})=>{const f=await improvementFixture(app,sa);return {method:'POST',url:'/staff/report-improvements',payload:{...f.createBody,client_uuid:randomUUID()}};},
  'PATCH /staff/report-improvements/{id}':async({app,sa})=>{const f=await improvementFixture(app,sa);return {method:'PATCH',url:`/staff/report-improvements/${f.improvement.id}`,payload:{client_uuid:randomUUID(),expected_version:f.improvement.version,plan:{...f.plan,success_measure:'One revised measurable outcome'}}};},
  'POST /staff/report-improvements/{id}/close':async({app,sa})=>{const f=await improvementFixture(app,sa);return {method:'POST',url:`/staff/report-improvements/${f.improvement.id}/close`,payload:{client_uuid:randomUUID(),expected_version:f.improvement.version,evidence:'Measured synthetic completion',attested:true}};},
  'POST /staff/damage-events': async ({app}) => ({method:'POST',url:'/staff/damage-events',payload:{client_uuid:randomUUID(),name:`Synthetic audit ${randomUUID()}`,started_on:manilaDate(app.deps.clock.now()),source:'Synthetic fixture'}}),
  'PUT /staff/damage-office-access/{personId}': async ({app}) => ({method:'PUT',url:'/staff/damage-office-access/viewer',payload:{expected_version:(await app.deps.store.repo(C.damageAccess).findOne({person_id:'viewer'}))?.version??0,office_ids:[(await app.deps.store.repo(C.offices).find({limit:1}))[0]!.id]}}),
  'POST /staff/damage-assessments': async ({app,sa}) => {
    const f=await damageFixture(app,sa);const barangay=(await app.deps.store.repo(C.barangays).findOne({name:'Bacolod'}))!;
    return {method:'POST',url:'/staff/damage-assessments',payload:{client_uuid:randomUUID(),event_id:f.event.id,barangay_id:barangay.id,office_id:f.office.id}};
  },
  'PATCH /staff/damage-assessments/{id}': async ({app,sa}) => {
    const f=await damageFixture(app,sa);return {method:'PATCH',url:f.path,payload:{client_uuid:randomUUID(),expected_version:f.b.assessment.version,data:{...f.b.assessment.data,method:'Synthetic revised method'}}};
  },
  'POST /staff/damage-assessments/{id}/submit': async ({app,sa}) => {const f=await damageFixture(app,sa);return {method:'POST',url:`${f.path}/submit`,payload:{client_uuid:randomUUID(),expected_version:f.b.assessment.version,source:'Synthetic submit'}};},
  'POST /staff/damage-assessments/{id}/validate': async ({app,sa}) => {const f=await damageFixture(app,sa,'submitted');return {method:'POST',url:`${f.path}/validate`,payload:{client_uuid:randomUUID(),expected_version:f.b.assessment.version,source:'Synthetic review',evidence_attested:true,evidence_digest:f.b.evidence_digest}};},
  'POST /staff/damage-assessments/{id}/correction': async ({app,sa}) => {const f=await damageFixture(app,sa,'validated');return {method:'POST',url:`${f.path}/correction`,payload:{client_uuid:randomUUID(),expected_version:f.b.assessment.version,source:'Synthetic review',reason:'Recheck affected households'}};},
  'PATCH /staff/barangays/{id}/preparedness': async ({ app, sa }) => {
    const barangay = (await app.deps.store.repo(C.barangays).find({ limit: 1 }))[0]!;
    const url = `/staff/barangays/${barangay.id}/preparedness`;
    const current = (await app.inject({ method: 'GET', url: `/api/v1${url}`, headers: sa })).json();
    return { method: 'PATCH', url, payload: { expected_version: current.assessment.version, fields: { gaps: `Synthetic planning ${randomUUID()}` } } };
  },
  'PATCH /staff/barangays/{id}/preparedness/publication': async ({ app, sa }) => {
    const barangay = (await app.deps.store.repo(C.barangays).find({ limit: 1 }))[0]!;
    const url = `/staff/barangays/${barangay.id}/preparedness`;
    const call = (method: string, payload?: object) => app.inject({ method: method as 'GET', url: `/api/v1${url}`, headers: sa, ...(payload ? { payload } : {}) });
    let current = (await call('GET')).json();
    current = (await call('PATCH', { expected_version: current.assessment.version, fields: { hazard: 'Synthetic planning hazard', risk: 'low', source: 'Synthetic source', assessed_on: manilaDate(app.deps.clock.now()), method: 'Synthetic recorded-category review', expires_on: '2099-12-31' } })).json();
    current = (await call('PATCH', { expected_version: current.assessment.version, validation: { state: 'validated', source: 'Synthetic reviewer' } })).json();
    return { method: 'PATCH', url: `${url}/publication`, payload: { expected_version: current.assessment.version, published: true } };
  },
  'PATCH /staff/families/{id}/vulnerability': async (c) => {
    const h = await villanueva(c);
    const f = (await c.app.deps.store.repo(C.families).findOne({ household_id: h.id }))!;
    const url = `/staff/families/${f.id}/vulnerability`;
    const current = await c.app.inject({ method: 'GET', url: `/api/v1${url}`, headers: c.sa });
    return { method: 'PATCH', url, payload: { expected_version: current.json().state.version, preferences: { pickup: `Synthetic audit ${randomUUID()}` } } };
  },
  'POST /staff/households': async () => ({ method: 'POST', url: '/staff/households', payload: { head: 'MM-RES-2024-9113', family_name: 'Cruz' } }),
  'PATCH /staff/households/{id}': async (c) => ({ method: 'PATCH', url: `/staff/households/${(await villanueva(c)).id}`, payload: { household: { monthly_income: `Audit ${randomUUID().slice(0, 8)}` } } }),
  'POST /staff/households/{id}/members': async (c) => ({ method: 'POST', url: `/staff/households/${(await villanueva(c)).id}/members`, payload: { full_name: `Audit Added ${randomUUID()}`, relationship_to_head: 'Non-Relative' } }),
  'PATCH /staff/households/{id}/members/{memberId}': async (c) => { const { h, m } = await freshMember(c); return { method: 'PATCH', url: `/staff/households/${h.id}/members/${m.id}`, payload: { occupation: 'Audit occupation' } }; },
  'DELETE /staff/households/{id}/members/{memberId}': async (c) => { const { h, m } = await freshMember(c); return { method: 'DELETE', url: `/staff/households/${h.id}/members/${m.id}` }; },
  'POST /staff/users': async () => ({ method: 'POST', url: '/staff/users', payload: { name: 'Audit admin', email: 'audit@milagros-admin.test' } }),
  'PATCH /staff/users/{id}': async () => ({ method: 'PATCH', url: '/staff/users/tawad1', payload: { role_title: 'Secretary' } }),
  'DELETE /staff/users/{id}': async () => ({ method: 'DELETE', url: '/staff/users/editor1' }),
  'POST /staff/users/{id}/apply-role': async () => ({ method: 'POST', url: '/staff/users/mswdo2/apply-role', payload: { role_key: 'auditor' } }),
  'PUT /staff/users/{id}/grants': async () => ({ method: 'PUT', url: '/staff/users/viewer/grants', payload: { tabs: {} } }),
  'POST /staff/roles': async () => ({ method: 'POST', url: '/staff/roles', payload: { title: 'Audit role create', scope: 'lgu', grant: {} } }),
  'PATCH /staff/roles/{key}': async () => ({ method: 'PATCH', url: '/staff/roles/auditor', payload: { note: 'Audit coverage' } }),
  'DELETE /staff/roles/{key}': async ({ app }) => {
    await app.deps.store.run((tx) => tx.repo(C.roles).insert({ key: 'audit-role-delete', title: 'Audit role delete', office: '', group: 'Custom', level: 'Staff', basis: 'test', listed: true, scope: 'lgu', note: null, grant: {}, built_in: false, customized_at: null }));
    return { method: 'DELETE', url: '/staff/roles/audit-role-delete' };
  },
  'POST /staff/access/reset': async () => ({ method: 'POST', url: '/staff/access/reset' }),
  'POST /staff/view-as/{id}': async () => ({ method: 'POST', url: '/staff/view-as/tawad1' }),
  'PATCH /staff/residents/{id}': async () => ({ method: 'PATCH', url: '/staff/residents/MM-RES-2024-9001', payload: { occupation: 'Farmer' } }),
  'POST /staff/residents/{id}/transfer': async () => ({ method: 'POST', url: '/staff/residents/MM-RES-2024-9001/transfer', payload: { barangay: 'Tawad', reason: 'Moved house' } }),
  'POST /staff/verification/{id}/decision': async ({ app }) => {
    const acct = await app.deps.store.repo(C.residentAccounts).findOne({ resident_no: 'MM-RES-2024-9002-DUP' });
    const sub = await app.deps.store.repo(C.verificationSubmissions).findOne({ account_id: acct!.id });
    return { method: 'POST', url: `/staff/verification/${sub!.id}/decision`, payload: { decision: 'reject', reason: 'Duplicate of a verified account.', fixes: 'Sign in with your original account.' } };
  },
  'POST /staff/services': async () => ({ method: 'POST', url: '/staff/services', payload: { kind: 'tulong', definition: { name: 'Audit Program', group: 'AICS', days: '3 days', requirements: ['Valid ID'] } } }),
  'PUT /staff/services/{key}/draft': async () => ({ method: 'PUT', url: '/staff/services/dokyu_cedula/draft', payload: { definition: { days: '1 working day' } } }),
  'POST /staff/services/{key}/publish': async ({ app, sa }) => {
    await app.inject({ method: 'PUT', url: '/api/v1/staff/services/dokyu_rpt/draft', headers: sa, payload: { definition: { days: '2 working days' } } });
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
    const res = await app.inject({ method: 'POST', url: '/api/v1/staff/services', headers: sa, payload: { kind: 'dokyu', definition: { name: 'Delete me', group: 'Barangay' } } });
    return { method: 'DELETE', url: `/staff/services/${res.json().key as string}` };
  },
  'POST /staff/residents/{id}/verification/revoke': async () => ({ method: 'POST', url: '/staff/residents/MM-RES-2024-9002/verification/revoke', payload: { reason: 'Verified by mistake during the demo' } }),
  'POST /staff/requests/walk-in': async ({ app }) => ({ method: 'POST', url: '/staff/requests/walk-in', payload: { ...WALK_IN, resident_id: await residentFor(app) } }),
  'POST /staff/requests/{id}/transition': async (c) => ({ method: 'POST', url: `/staff/requests/${await walkIn(c)}/transition`, payload: { to: 'Under Verification' } }),
  'POST /staff/requests/{id}/requirements': async (c) => ({ method: 'POST', url: `/staff/requests/${await walkIn(c)}/requirements`, payload: { requirement: 'One (1) valid government-issued ID', received: true } }),
  'POST /staff/requests/{id}/fee': async (c) => ({ method: 'POST', url: `/staff/requests/${await walkIn(c, CEDULA)}/fee`, payload: { amount: 120 } }),
  'POST /staff/requests/{id}/payment': async (c) => ({ method: 'POST', url: `/staff/requests/${await walkIn(c, CERT)}/payment`, payload: { method: 'Onsite' } }),
  'POST /staff/payments/{id}/mark-paid': async (c) => {
    const r = await c.app.deps.store.repo(C.requests).require(await walkIn(c, CERT));
    const p = await c.app.deps.store.run((tx) => insertPayment(tx, r, { ref: 'PAY-AUDIT-1', method: 'Onsite', provider: 'counter', status: 'pending' }, new Date().toISOString()));
    return { method: 'POST', url: `/staff/payments/${p.id}/mark-paid` };
  },
  'POST /staff/payments/{id}/refund': async (c) => {
    const id = await walkIn(c, { ...CERT, pay_now: 'Onsite' });
    const p = await c.app.deps.store.repo(C.payments).findOne({ request_id: id });
    return { method: 'POST', url: `/staff/payments/${p!.id}/refund`, payload: { reason: 'Audit coverage refund' } };
  },
  'PUT /staff/programs/{key}/window': async () => ({ method: 'PUT', url: '/staff/programs/tulong_tupad/window', payload: { open: false, reason: 'Audit coverage close' } }),
  'POST /staff/payouts': async (c) => {
    const resident = await residentFor(c.app);
    const filed = await c.app.inject({ method: 'POST', url: '/api/v1/staff/requests/walk-in', headers: c.sa, payload: { service_key: 'tulong_medical', resident_id: resident } });
    if (filed.statusCode !== 201) throw new Error(filed.body);
    const id = filed.json().id as string;
    const go = (url: string, payload: unknown) => c.app.inject({ method: 'POST', url: `/api/v1/staff/requests/${id}/${url}`, headers: c.sa, payload: payload as object });
    await go('transition', { to: 'Under Verification' });
    const detail = await c.app.inject({ method: 'GET', url: `/api/v1/staff/requests/${id}`, headers: c.sa });
    for (const q of detail.json().requirements) await go('requirements', { requirement: q.label, received: true });
    for (const to of ['Approved', 'Mark to Release']) {
      const r = await go('transition', { to });
      if (r.statusCode !== 200) throw new Error(r.body);
    }
    return { method: 'POST', url: '/staff/payouts', payload: { request_id: id, released_to: 'Audit Walkin', amount_centavos: 100000, id_checked: true, remarks: 'Valid ID checked at the counter' } };
  },
  'POST /staff/resident-ids/{id}/reissue': async (c) => ({ method: 'POST', url: `/staff/resident-ids/${await residentFor(c.app)}/reissue`, payload: { years: 5, reason: 'The resident changed phones' } }),
  'POST /staff/resident-ids/{id}/suspend': async (c) => ({ method: 'POST', url: `/staff/resident-ids/${await idHolder(c)}/suspend`, payload: { reason: 'Audit coverage suspension' } }),
  'POST /staff/resident-ids/{id}/reinstate': async (c) => {
    const no = await idHolder(c);
    const r = await c.app.inject({ method: 'POST', url: `/api/v1/staff/resident-ids/${no}/suspend`, headers: c.sa, payload: { reason: 'Audit coverage suspension' } });
    if (r.statusCode !== 200) throw new Error(r.body);
    return { method: 'POST', url: `/staff/resident-ids/${no}/reinstate` };
  },
  'POST /staff/id-scans/verify': async () => ({ method: 'POST', url: '/staff/id-scans/verify', payload: { qr: 'not-a-qr', location: 'Audit desk' } }),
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
    await app.deps.store.run((tx) => tx.repo(C.reconciliations).insert({ date: '2019-12-31', by_user_id: 'u', by: 'Audit', totals: [], matched: 0, discrepancies: [{ provider_ref: 'prov-audit-1', payment_ref: null, kind: 'missing_here', ours: null, theirs: 5000 }] }));
    return { method: 'POST', url: '/staff/reconciliation/notes', payload: { date: '2019-12-31', provider_ref: 'prov-audit-1', note: 'A walk-in paid twice; refunded at the counter' } };
  },
  'POST /staff/requests/{id}/claim': async (c) => ({ method: 'POST', url: `/staff/requests/${await walkIn(c)}/claim`, payload: {} }),
  'POST /staff/duplicates/{id}/resolve': async (c) => ({ method: 'POST', url: `/staff/duplicates/${await pair(c, false)}/resolve`, payload: { decision: 'different' } }),
  'POST /staff/duplicates/{id}/reopen': async (c) => ({ method: 'POST', url: `/staff/duplicates/${await pair(c, true)}/reopen`, payload: { reason: 'Audit coverage reopen of a pair.' } }),
  'POST /staff/requests/{id}/claim-code': async (c) => {
    const id = await walkIn(c);
    const go = (url: string, payload: unknown) => c.app.inject({ method: 'POST', url: `/api/v1/staff/requests/${id}/${url}`, headers: c.sa, payload: payload as object });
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
  'POST /staff/incidents/{id}/transition': async (c) => ({ method: 'POST', url: `/staff/incidents/${await incident(c)}/transition`, payload: { to: 'Acknowledged' } }),
  'POST /staff/hotlines': async () => ({ method: 'POST', url: '/staff/hotlines', payload: { name: 'Audit hotline', office: 'MDRRMO', source: 'Audit coverage memo' } }),
  'PATCH /staff/hotlines/{id}': async (c) => ({ method: 'PATCH', url: `/staff/hotlines/${await hotline(c)}`, payload: { shown: true } }),
  'DELETE /staff/hotlines/{id}': async (c) => ({ method: 'DELETE', url: `/staff/hotlines/${await hotline(c)}` }),
  'POST /staff/evacuation-centres': async () => ({ method: 'POST', url: '/staff/evacuation-centres', payload: { name: 'Audit gym', barangay: 'Tawad', total_capacity: 50 } }),
  'PATCH /staff/evacuation-centres/{id}': async (c) => ({ method: 'PATCH', url: `/staff/evacuation-centres/${await centre(c)}`, payload: { current_occupancy: 3 } }),
  'DELETE /staff/evacuation-centres/{id}': async (c) => ({ method: 'DELETE', url: `/staff/evacuation-centres/${await centre(c)}` }),
  'POST /staff/advisories': async () => ({ method: 'POST', url: '/staff/advisories', payload: { title: 'Audit advisory', body: 'Audit coverage advisory body', audience_barangays: ['Tawad'] } }),
  'PATCH /staff/advisories/{id}': async (c) => ({ method: 'PATCH', url: `/staff/advisories/${await advisory(c)}`, payload: { title: 'Audit advisory 2' } }),
  'POST /staff/advisories/{id}/publish': async (c) => ({ method: 'POST', url: `/staff/advisories/${await advisory(c)}/publish` }),
  'POST /staff/advisories/{id}/archive': async (c) => ({ method: 'POST', url: `/staff/advisories/${await advisory(c, 'Published')}/archive` }),
  'POST /staff/posts': async () => ({ method: 'POST', url: '/staff/posts', payload: { title: 'Audit post', body: 'Audit body' } }),
  'PATCH /staff/posts/{id}': async (c) => ({ method: 'PATCH', url: `/staff/posts/${await post(c)}`, payload: { title: 'Audit post 2' } }),
  'POST /staff/posts/{id}/publish': async (c) => ({ method: 'POST', url: `/staff/posts/${await post(c)}/publish` }),
  'POST /staff/posts/{id}/archive': async (c) => ({ method: 'POST', url: `/staff/posts/${await post(c, 'Published')}/archive` }),
  'DELETE /staff/posts/{id}': async (c) => ({ method: 'DELETE', url: `/staff/posts/${await post(c)}` }),
  'POST /staff/comments/{id}/moderate': async (c) => ({ method: 'POST', url: `/staff/comments/${await comment(c)}/moderate`, payload: { action: 'hide', reason: 'Audit spam' } }),
  'POST /staff/events': async () => ({ method: 'POST', url: '/staff/events', payload: { title: 'Audit event', starts_on: '2030-01-01', venue: 'Hall' } }),
  'PATCH /staff/events/{id}': async (c) => ({ method: 'PATCH', url: `/staff/events/${await calEvent(c)}`, payload: { title: 'Audit event 2' } }),
  'POST /staff/events/{id}/publish': async (c) => ({ method: 'POST', url: `/staff/events/${await calEvent(c)}/publish` }),
  'POST /staff/events/{id}/archive': async (c) => ({ method: 'POST', url: `/staff/events/${await calEvent(c, 'Published')}/archive` }),
  'DELETE /staff/events/{id}': async (c) => ({ method: 'DELETE', url: `/staff/events/${await calEvent(c)}` }),
  'POST /staff/categories': async () => ({ method: 'POST', url: '/staff/categories', payload: { name: 'Audit category' } }),
  'PATCH /staff/categories/{id}': async () => ({ method: 'PATCH', url: '/staff/categories/faith', payload: { sort: 9 } }),
  'POST /staff/banners': async () => ({ method: 'POST', url: '/staff/banners', payload: { alt: 'Audit banner' } }),
  'PATCH /staff/banners/{id}': async (c) => ({ method: 'PATCH', url: `/staff/banners/${await acRow(c, 'banner', 'Live', false)}`, payload: { alt: 'Audit alt 2' } }),
  'DELETE /staff/banners/{id}': async (c) => ({ method: 'DELETE', url: `/staff/banners/${await acRow(c, 'banner', 'Live', false)}` }),
  'POST /staff/banners/{id}/hide': async (c) => ({ method: 'POST', url: `/staff/banners/${await acRow(c, 'banner', 'Live', false)}/hide` }),
  'POST /staff/banners/{id}/publish': async (c) => ({ method: 'POST', url: `/staff/banners/${await acRow(c, 'banner', 'Draft', true)}/publish` }),
  'POST /staff/banners/{id}/discard': async (c) => ({ method: 'POST', url: `/staff/banners/${await acRow(c, 'banner', 'Live', true)}/discard` }),
  'POST /staff/posters': async () => ({ method: 'POST', url: '/staff/posters', payload: { tab: 'services', title: 'Audit poster' } }),
  'PATCH /staff/posters/{id}': async (c) => ({ method: 'PATCH', url: `/staff/posters/${await acRow(c, 'poster', 'Live', false)}`, payload: { title: 'Audit title 2' } }),
  'DELETE /staff/posters/{id}': async (c) => ({ method: 'DELETE', url: `/staff/posters/${await acRow(c, 'poster', 'Live', false)}` }),
  'POST /staff/posters/{id}/hide': async (c) => ({ method: 'POST', url: `/staff/posters/${await acRow(c, 'poster', 'Live', false)}/hide` }),
  'POST /staff/posters/{id}/publish': async (c) => ({ method: 'POST', url: `/staff/posters/${await acRow(c, 'poster', 'Draft', true)}/publish` }),
  'POST /staff/posters/{id}/discard': async (c) => ({ method: 'POST', url: `/staff/posters/${await acRow(c, 'poster', 'Live', true)}/discard` }),
  'POST /staff/app-texts': async () => ({ method: 'POST', url: '/staff/app-texts', payload: { where: 'audit_text', lang: 'English', text: 'Audit' } }),
  'PATCH /staff/app-texts/{id}': async (c) => ({ method: 'PATCH', url: `/staff/app-texts/${await acRow(c, 'text', 'Live', false)}`, payload: { text: 'Audit text 2' } }),
  'DELETE /staff/app-texts/{id}': async (c) => ({ method: 'DELETE', url: `/staff/app-texts/${await acRow(c, 'text', 'Live', false)}` }),
  'POST /staff/app-texts/{id}/hide': async (c) => ({ method: 'POST', url: `/staff/app-texts/${await acRow(c, 'text', 'Live', false)}/hide` }),
  'POST /staff/app-texts/{id}/publish': async (c) => ({ method: 'POST', url: `/staff/app-texts/${await acRow(c, 'text', 'Draft', true)}/publish` }),
  'POST /staff/app-texts/{id}/discard': async (c) => ({ method: 'POST', url: `/staff/app-texts/${await acRow(c, 'text', 'Live', true)}/discard` }),
  'PATCH /staff/welcome-screens/{id}': async () => ({ method: 'PATCH', url: '/staff/welcome-screens/3', payload: { line_b: 'Together, we rise!' } }),
  'POST /staff/welcome-screens/{id}/publish': async (c) => { await c.app.inject({ method: 'PATCH', url: '/api/v1/staff/welcome-screens/1', headers: c.sa, payload: { line_b: 'One Milagros!' } }); return { method: 'POST', url: '/staff/welcome-screens/1/publish' }; },
  'POST /staff/welcome-screens/{id}/discard': async (c) => { await c.app.inject({ method: 'PATCH', url: '/api/v1/staff/welcome-screens/2', headers: c.sa, payload: { line_b: 'Draft' } }); return { method: 'POST', url: '/staff/welcome-screens/2/discard' }; },
  'POST /staff/directory/offices': async () => ({ method: 'POST', url: '/staff/directory/offices', payload: { key: 'audit-office', name: 'Audit office' } }),
  'PATCH /staff/directory/offices/{id}': async (c) => ({ method: 'PATCH', url: `/staff/directory/offices/${await dirOffice(c)}`, payload: { phone: '0917 000 0000' } }),
  'DELETE /staff/directory/offices/{id}': async (c) => ({ method: 'DELETE', url: `/staff/directory/offices/${await dirOffice(c)}` }),
  'POST /staff/directory/officials': async () => ({ method: 'POST', url: '/staff/directory/officials', payload: { name: 'Audit official', position: 'SB Member', kind: 'sb_member', source: 'Audit source' } }),
  'PATCH /staff/directory/officials/{id}': async (c) => ({ method: 'PATCH', url: `/staff/directory/officials/${await dirOfficial(c)}`, payload: { term: '2025-2028' } }),
  'DELETE /staff/directory/officials/{id}': async (c) => ({ method: 'DELETE', url: `/staff/directory/officials/${await dirOfficial(c)}` }),
  'PUT /staff/directory/hours/{schedule}': async () => ({ method: 'PUT', url: '/staff/directory/hours/standard', payload: { days: WEEK } }),
  'PATCH /staff/directory/halls/{id}': async () => ({ method: 'PATCH', url: '/staff/directory/halls/Bacolod', payload: { captain: 'Audit captain' } }),
  'PUT /staff/settings/branding': async () => ({ method: 'PUT', url: '/staff/settings/branding', payload: { brand_line: 'Audit brand line' } }),
  'PUT /staff/settings/retention/{record}': async () => ({ method: 'PUT', url: '/staff/settings/retention/incident_reports', payload: { keep_days: 1825, action: 'archive', basis: 'Audit coverage basis' } }),
  'PATCH /staff/notification-templates/{key}': async () => ({ method: 'PATCH', url: '/staff/notification-templates/request.released', payload: { body: '{body} Thank you.' } }),
  'POST /staff/broadcasts': async () => ({ method: 'POST', url: '/staff/broadcasts', payload: { title: 'Audit broadcast', body: 'Audit broadcast body', audience_barangays: ['Bacolod'] } }),
  'POST /staff/broadcasts/{id}/cancel': async (c) => ({ method: 'POST', url: `/staff/broadcasts/${await scheduledBroadcast(c)}/cancel` }),
  'POST /staff/problem-reports/{id}/reply': async (c) => ({ method: 'POST', url: `/staff/problem-reports/${await problem(c, 'New')}/reply`, payload: { text: 'Audit coverage reply text' } }),
  'POST /staff/problem-reports/{id}/close': async (c) => ({ method: 'POST', url: `/staff/problem-reports/${await problem(c, 'Replied')}/close` }),
  'POST /staff/faq': async () => ({ method: 'POST', url: '/staff/faq', payload: { section: 'Audit', question: 'Audit question?', answer: 'Audit answer' } }),
  'PATCH /staff/faq/{id}': async (c) => ({ method: 'PATCH', url: `/staff/faq/${await faqEntry(c)}`, payload: { status: 'Published' } }),
  'DELETE /staff/faq/{id}': async (c) => ({ method: 'DELETE', url: `/staff/faq/${await faqEntry(c)}` }),
  'POST /staff/privacy-requests/{id}/verify': async (c) => ({ method: 'POST', url: `/staff/privacy-requests/${await privacy(c, 'Pending Review')}/verify`, payload: { note: 'Audit identity check' } }),
  'POST /staff/privacy-requests/{id}/complete': async (c) => ({ method: 'POST', url: `/staff/privacy-requests/${await privacy(c, 'Under Verification')}/complete`, payload: { note: 'Audit completion note' } }),
  'POST /staff/privacy-requests/{id}/decline': async (c) => ({ method: 'POST', url: `/staff/privacy-requests/${await privacy(c, 'Under Verification')}/decline`, payload: { note: 'Audit decline reason' } }),
  'POST /staff/exports': async () => ({ method: 'POST', url: '/staff/exports', payload: { dataset: 'incidents' } }),
  'POST /staff/synthetic-checkouts/commands':async({app})=>{app.config.SYNTHETIC_ARRIVAL=true;app.config.SYNTHETIC_CHECKOUT=true;app.deps.evacuationAuthority=new UnavailableEvacuationAuthority();const {subject}=await evacSubject(app),f=await checkoutFixture(app,subject.email,'password-1');return {method:'POST',url:f.root+'/commands',headers:f.actor.headers,payload:f.body('checkout_draft_create',{fields:await f.fields()})};},
  'POST /staff/synthetic-arrivals/commands':async({app})=>{app.config.SYNTHETIC_ARRIVAL=true;app.deps.evacuationAuthority=new UnavailableEvacuationAuthority();const {subject}=await evacSubject(app),f=await arrivalFixture(app,subject.email,'password-1');return {method:'POST',url:f.root+'/commands',headers:f.actor.headers,payload:{cohort_id:f.cohortId,client_uuid:randomUUID(),aggregate_id:f.aggregateId,kind:'draft_create',fields:await f.fields()}};},
};
export { CASES as AUDIT_CASES };

describe('audit coverage', () => {
  let app: FastifyInstance;
  let sa: Record<string, string>;
  before(async () => {
    app = await buildDemoApp();
    sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
  });
  after(() => app.close());

  it('every staff write route in the OpenAPI document has an audit case', async () => {
    const doc = (await app.inject({ method: 'GET', url: '/openapi.json' })).json();
    const writes: string[] = [];
    for (const [path, ops] of Object.entries(doc.paths as Record<string, Record<string, unknown>>)) {
      if (!path.startsWith('/api/v1/staff/')) continue;
      for (const m of Object.keys(ops)) if (['post', 'put', 'patch', 'delete'].includes(m)) writes.push(`${m.toUpperCase()} ${path.slice('/api/v1'.length)}`);
    }
    assert.deepEqual(writes.sort(), Object.keys(CASES).sort());
  });

  for (const [key, make] of Object.entries(CASES)) {
    it(`${key} leaves exactly one audit row on success; unavailable commands leave none`, async () => {
      const req = await make({ app, sa });
      const rid = `cov-${Math.random().toString(36).slice(2)}`;
      const res = await app.inject({ method: req.method as 'POST', url: `/api/v1${req.url}`, headers: { ...sa, ...req.headers, 'x-request-id': rid }, ...(req.payload ? { payload: req.payload as object } : {}) });
      if(req.expectedStatus){assert.equal(res.statusCode,req.expectedStatus,res.body);assert.equal(res.json().error.code,'RELIEF_POLICY_UNAVAILABLE');}
      else assert.ok(res.statusCode < 300, `${key} → ${res.statusCode} ${res.body}`);
      assert.equal((await app.deps.store.repo(C.auditLog).all({ request_id: rid })).length, req.expectedStatus||req.expectedNoAudit?0:1);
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
        }));
      a.post('/api/v1/staff/test-fail', { schema: { hide: true } }, async (_req, reply) => reply.code(400).send({ error: { code: 'X', message: 'x', details: null } }));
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
    sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
  });
  after(() => app.close());

  const send = async (method: string, url: string, payload: unknown) => {
    const rid = `nc-${Math.random().toString(36).slice(2)}`;
    const res = await app.inject({ method: method as 'PUT', url: `/api/v1${url}`, headers: { ...sa, 'x-request-id': rid }, payload: payload as object });
    return { res, audits: (await app.deps.store.repo(C.auditLog).all({ request_id: rid })).length };
  };
  const versionOf = (body: unknown) => (body && typeof body === 'object' && 'version' in body ? (body as { version: unknown }).version : undefined);

  it('covers every staff PATCH/PUT route in the OpenAPI document', async () => {
    const doc = (await app.inject({ method: 'GET', url: '/openapi.json' })).json();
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
      const first = await send(req.method, req.url, req.payload ?? {});
      assert.ok(first.res.statusCode < 300, `${key} first → ${first.res.statusCode} ${first.res.body}`);
      assert.equal(first.audits, 1);
      const replayPayload = req.url.startsWith('/staff/families/') ? { ...(req.payload as object), expected_version: first.res.json().state.version } : req.url.startsWith('/staff/barangays/') ? { ...(req.payload as object), expected_version: first.res.json().assessment.version } : req.url.startsWith('/staff/damage-office-access/')||req.url.startsWith('/staff/report-office-access/')||req.url.startsWith('/staff/command-office-access/')||req.url.startsWith('/staff/alert-office-access/')||req.url.startsWith('/staff/evacuation-office-access/')||req.url.startsWith('/staff/relief-access/')||req.url.startsWith('/staff/coordination-access/') ? {...(req.payload as object),expected_version:first.res.json().version} : req.payload ?? {};
      const replay = await send(req.method, req.url, replayPayload);
      assert.equal(replay.res.statusCode, 200, `${key} replay → ${replay.res.statusCode} ${replay.res.body}`);
      assert.equal(replay.audits, 0, `${key}: a no-change edit leaves no audit row`);
      assert.deepEqual(versionOf(replay.res.json()), versionOf(first.res.json()), `${key}: no version bump`);
      const empty = await send(req.method, req.url, {});
      assert.ok(empty.res.statusCode < 500, `${key} {} → ${empty.res.statusCode} ${empty.res.body}`);
      if (empty.res.statusCode < 300) {
        assert.equal(empty.audits, 0, `${key}: an empty body changes nothing`);
        assert.deepEqual(versionOf(empty.res.json()), versionOf(first.res.json()));
      } else assert.equal(empty.res.statusCode, 400, `${key}: an empty body is either a no-op or a validation error`);
    });
  }
});
