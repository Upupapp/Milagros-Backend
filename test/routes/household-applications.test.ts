// The household page's Applications charts (owner, 7 Dec 2026): GET /staff/households/{id}/applications lists the
// Dokyu requests and Tulong applications of the household's people with an account, by the per-resident rules
// (GET /staff/residents/{id}/requests). Synthetic data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C, type RequestRow } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, PERLITA, signIn } from '../helpers.ts';
import { caller, staff, verifiedCitizen, type H } from '../request-helpers.ts';

type Item = {
  kind: string;
  service: string;
  status: string;
  submitted_at: string;
  amount_centavos: number | null;
  member: Record<string, unknown>;
};

describe('household applications (household page charts)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H, tawad1: H, mswdo2: H, reader: H, editor1: H;
  let hid = '';
  let headNo = '';
  let headId = '',
    memId = '',
    farId = '';
  let memberId = '';

  /** A request by `account` (null: an imported record linked to nobody), submitted on `day`. */
  async function request(
    account: string | null,
    kind: 'dokyu' | 'tulong',
    status: string,
    day: string,
    extra: Partial<RequestRow> = {},
  ): Promise<void> {
    const at = `${day}T01:00:00.000Z`;
    const done = ['Released', 'Completed', 'Rejected'].includes(status);
    await app.deps.store.repo(C.requests).insert({
      client_uuid: randomUUID(),
      reference_no: `HHA-${randomUUID().slice(0, 8)}`,
      kind,
      service_key: kind === 'dokyu' ? 'sample_document' : 'sample_assistance',
      service_version: 1,
      item: kind === 'dokyu' ? 'Sample document' : 'Sample assistance',
      type_name: kind === 'dokyu' ? 'Sample Certificate' : 'Sample Assistance',
      office: 'Sample office',
      handled_by: 'lgu',
      barangay: 'Tawad',
      barangay_id: (await app.deps.store.repo(C.barangays).findOne({ name: 'Tawad' }))!.id,
      applicant_user_id: null,
      applicant_account_id: account,
      applicant_name: 'Sample applicant',
      purpose: '',
      form_fields: {},
      status,
      status_history: [{ status, at, remarks: null, actor: 'Synthetic', by_user_id: null, kind: 'step' }],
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
      submitted_at: at,
      closed_at: done ? at : null,
      rejected_at: status === 'Rejected' ? at : null,
      claimed_by_user_id: null,
      claimed_by_name: null,
      source: 'Mobile App',
      encoded_by_user_id: null,
      fee_assessed: false,
      ...extra,
    });
  }

  before(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-12-07T02:00:00.000Z') });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
    // Someone who reads households and has neither Dokyu nor Tulong: no built-in role does since the planning ones went.
    const mio = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'miostaff1' }))!;
    await app.deps.store
      .repo(C.staffGrants)
      .insert({ staff_id: mio.id, tab: 'residents', subs: ['households'], items: { Households: ['View'] } });
    reader = bearer(await signIn(app, staff('miostaff1')));
    editor1 = bearer(await signIn(app, staff('editor1')));
    const head = await verifiedCitizen(app, { first: 'Hhhead', last: 'Sample', mobile: '09171239001', barangay: 'Tawad' });
    const mem = await verifiedCitizen(app, { first: 'Hhmember', last: 'Sample', mobile: '09171239002', barangay: 'Tawad' });
    const far = await verifiedCitizen(app, { first: 'Hhfar', last: 'Sample', mobile: '09171239003', barangay: 'Matanglad' });
    [headId, memId, farId, headNo] = [head.accountId, mem.accountId, far.accountId, head.residentNo];
    const created = await call('POST', '/staff/households', sa, { head: head.residentNo, family_name: 'Samplehh' });
    assert.equal(created.statusCode, 201, created.body);
    hid = created.json().id;
    let v = created.json().version;
    for (const body of [
      { relationship_to_head: 'Daughter', linked_account_id: mem.residentNo },
      { relationship_to_head: 'Sibling', linked_account_id: far.residentNo },
      { relationship_to_head: 'Grandchild', full_name: 'Sample Child Hh', registration_channel: 'walk_in' },
    ]) {
      const r = await call('POST', `/staff/households/${hid}/members`, sa, { ...body, expected_version: v });
      assert.equal(r.statusCode, 201, r.body);
      v = r.json().version;
      if (body.relationship_to_head === 'Daughter')
        memberId = r.json().families[0].members.find((m: { linked_account_id: string | null }) => m.linked_account_id === memId).id;
    }
    await request(headId, 'dokyu', 'Processing', '2026-11-10');
    await request(headId, 'dokyu', 'Released', '2025-10-01'); // before the 12-month window
    await request(memId, 'dokyu', 'Rejected', '2026-07-01');
    await request(memId, 'tulong', 'Pending Review', '2026-09-01');
    // A past release imported from a file and linked to the member: attributed to her, with its amount.
    await request(memId, 'tulong', 'Released', '2026-03-05', {
      source: 'Imported',
      imported: {
        import_ref: 'HHA-IMP',
        filename: 'sample.csv',
        file_row: 2,
        name_in_file: 'Hhmember Sample',
        name_key: 'hhmember|sample',
        birthdate: null,
        barangay: 'Tawad',
        reference: null,
        remarks: null,
        amount_centavos: 800000,
      },
    });
    // An imported record linked to nobody is only a possible match on the resident page: not counted here.
    await request(null, 'tulong', 'Released', '2026-04-01', { source: 'Imported' });
    await request(farId, 'tulong', 'Approved', '2026-08-01'); // a member from Matanglad
    await request(farId, 'dokyu', 'Submitted', '2026-12-06');
  });
  after(() => app.close());

  it('lists the members’ applications of the last 12 months, newest first, with counts and the cash released', async () => {
    const res = await call('GET', `/staff/households/${hid}/applications`, sa);
    assert.equal(res.statusCode, 200, res.body);
    const b = res.json();
    assert.equal(b.household_id, hid);
    assert.equal(b.months, 12);
    assert.equal(b.from, '2026-01-01');
    assert.equal(b.as_of, '2026-12-07T02:00:00.000Z');
    assert.equal(b.accounts, 3);
    assert.deepEqual(b.withheld, []);
    assert.deepEqual(
      b.items.map((i: Item) => [i.kind, i.status, i.submitted_at.slice(0, 10)]),
      [
        ['dokyu', 'Submitted', '2026-12-06'],
        ['dokyu', 'Processing', '2026-11-10'],
        ['tulong', 'Pending Review', '2026-09-01'],
        ['tulong', 'Approved', '2026-08-01'],
        ['dokyu', 'Rejected', '2026-07-01'],
        ['tulong', 'Released', '2026-03-05'],
      ],
    );
    assert.deepEqual(b.counts, {
      dokyu: { Submitted: 1, Processing: 1, Rejected: 1 },
      tulong: { 'Pending Review': 1, Approved: 1, Released: 1 },
    });
    assert.equal(b.released_centavos, 800000);
    const byStatus = new Map<string, Item>(b.items.map((i: Item) => [i.status, i]));
    assert.deepEqual(byStatus.get('Processing')!.member, {
      member_id: null,
      account_id: headId,
      name: 'Hhhead Sample',
      relationship: 'Head',
    });
    assert.deepEqual(byStatus.get('Released')!.member, {
      member_id: memberId,
      account_id: memId,
      name: 'Hhmember Sample',
      relationship: 'Daughter',
    });
    assert.equal(byStatus.get('Released')!.amount_centavos, 800000);
    assert.equal(byStatus.get('Processing')!.service, 'Sample Certificate');
    // A longer window takes in the older request; the head's resident number opens the same household.
    const long = (await call('GET', `/staff/households/${headNo}/applications?months=24`, sa)).json();
    assert.equal(long.household_id, hid);
    assert.equal(long.from, '2025-01-01');
    assert.equal(long.items.length, 7);
    assert.equal(long.counts.dokyu.Released, 1);
  });

  it('leaves out a kind the viewer cannot open, and members outside their barangays', async () => {
    // Barangay Tawad staff: Dokyu but no Tulong tab, and Matanglad is outside their scope.
    const t = await call('GET', `/staff/households/${hid}/applications`, tawad1);
    assert.equal(t.statusCode, 200, t.body);
    const b = t.json();
    assert.deepEqual(b.withheld, ['tulong']);
    assert.equal(b.counts.tulong, null);
    assert.equal(b.released_centavos, null);
    assert.equal(b.accounts, 2);
    assert.ok(b.items.every((i: Item) => i.kind === 'dokyu'));
    assert.deepEqual(b.counts.dokyu, { Processing: 1, Rejected: 1 });
    // MSWDO staff 2 (Tawad and Bacolod): Tulong, the Matanglad member left out; no Dokyu since 25 Dec 2026 (the Civil
    // Registrar documents are the Civil Registrar's).
    const m = (await call('GET', `/staff/households/${hid}/applications`, mswdo2)).json();
    assert.deepEqual(m.withheld, ['dokyu']);
    assert.equal(m.accounts, 2);
    assert.ok(m.items.every((i: Item) => (i.member as { account_id: string }).account_id !== farId));
    assert.deepEqual(m.counts.tulong, { 'Pending Review': 1, Released: 1 });
    // Households without the Dokyu and Tulong tabs: nothing of either kind.
    const p = (await call('GET', `/staff/households/${hid}/applications`, reader)).json();
    assert.deepEqual(p.withheld, ['dokyu', 'tulong']);
    assert.deepEqual(p.items, []);
    assert.deepEqual(p.counts, { dokyu: null, tulong: null });
    assert.equal(p.released_centavos, null);
  });

  it('is scoped and guarded like the household page, and audited as a read', async () => {
    const perlitaHid = (await call('GET', '/citizen/household', bearer(await signIn(app, PERLITA)))).json().household.householdId;
    assert.equal((await call('GET', `/staff/households/${perlitaHid}/applications`, tawad1)).json().error.code, 'OUT_OF_SCOPE');
    assert.equal((await call('GET', `/staff/households/${perlitaHid}/applications`, sa)).statusCode, 200);
    assert.equal((await call('GET', `/staff/households/${hid}/applications`, editor1)).statusCode, 403);
    assert.equal((await call('GET', '/staff/households/nope/applications', sa)).statusCode, 404);
    assert.equal((await call('GET', `/staff/households/${hid}/applications`)).statusCode, 401);
    const bad = await call('GET', `/staff/households/${hid}/applications?months=0`, sa);
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().error.code, 'VALIDATION_FAILED');
    const audit = await app.deps.store.repo(C.auditLog).all({ action: 'household.applications_read' });
    assert.ok(audit.some((a) => a.entity_id === hid));
  });
});
