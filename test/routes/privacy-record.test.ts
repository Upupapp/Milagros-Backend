// S1 (26 Dec 2026): the Data Protection Officer setting and requests staff record for a resident. Synthetic people only;
// the officer below is made up for the test.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { NICANOR, PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

const OFFICER = { officer_name: 'TEST Officer', office_email: 'test.officer@example.com', office_phone: '(000) 000-0000' };

describe('S1 privacy settings and recorded requests', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  const clock = new ManualClock('2026-12-26T01:00:00.000Z');
  let sa: H, viewer: H, tawad: H, perlita: H, nicanor: H;
  const store = () => app.deps.store;
  const accountOf = async (h: H) =>
    (await store()
      .repo(C.residentAccounts)
      .findOne({ user_id: (await call('GET', '/auth/me', h)).json().user.id }))!;
  const err = (r: { statusCode: number; json: () => { error: { code: string } } }) => [r.statusCode, r.json().error.code];
  const record = (h: H, b: Record<string, unknown>) => {
    clock.advance(1000);
    return call('POST', '/staff/privacy-requests', h, b);
  };
  const search = async (h: H, q: string) =>
    (await call('GET', `/staff/privacy-requests/residents?q=${encodeURIComponent(q)}`, h)).json().items as Array<{ id: string }>;

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    // The sample barangay secretary, given Privacy requests for their own barangay only.
    const profile = (await store().repo(C.staffProfiles).findOne({ person_id: 'tawad1' }))!;
    const old = await store().repo(C.staffGrants).findOne({ staff_id: profile.id, tab: 'support' });
    if (old) await store().repo(C.staffGrants).delete(old.id);
    await store()
      .repo(C.staffGrants)
      .insert({ staff_id: profile.id, tab: 'support', subs: ['privacy-requests'], items: { 'Privacy requests': ['View', 'Reply'] } });
    sa = bearer(await signIn(app, staff('sa')));
    viewer = bearer(await signIn(app, staff('viewer')));
    tawad = bearer(await signIn(app, staff('tawad1')));
    perlita = bearer(await signIn(app, PERLITA));
    nicanor = bearer(await signIn(app, NICANOR));
  });
  after(() => app.close());

  it('starts empty and off; only the Super Admin changes it; it cannot be on without the officer', async () => {
    const got = (await call('GET', '/staff/privacy-settings', tawad)).json();
    const empty = { officer_name: null, office_email: null, office_phone: null, in_app_requests: false };
    assert.deepEqual(got, { ...empty, version: 0, updated_at: null, updated_by: null, can_edit: false });
    assert.equal((await call('GET', '/staff/privacy-settings', sa)).json().can_edit, true);
    assert.equal((await call('GET', '/staff/privacy-settings', perlita)).statusCode, 403);
    assert.deepEqual((await call('GET', '/privacy-contact')).json(), { in_app_requests: false, officer: null });
    const put = (b: Record<string, unknown>, h = sa) => {
      clock.advance(1000);
      return call('PUT', '/staff/privacy-settings', h, { ...empty, expected_version: 0, ...b });
    };
    assert.deepEqual(err(await put(OFFICER, tawad)), [403, 'SUPER_ADMIN_ONLY']);
    assert.deepEqual(err(await put(OFFICER, { ...sa, 'x-view-as': 'viewer' })), [403, 'VIEW_AS_READ_ONLY']);
    const missing = await put({ officer_name: OFFICER.officer_name, office_email: '  ', in_app_requests: true });
    assert.deepEqual(err(missing), [400, 'OFFICER_DETAILS_REQUIRED']);
    assert.deepEqual(missing.json().error.details.missing, ['office_email', 'office_phone']);
    for (const bad of [{ officer_name: 'A' }, { office_email: 'not an address' }, { office_phone: 'call us' }, { office_phone: '123' }])
      assert.deepEqual(err(await put(bad)), [400, 'VALIDATION_FAILED'], JSON.stringify(bad));

    const saved = (await put(OFFICER)).json();
    assert.deepEqual([saved.officer_name, saved.version, saved.can_edit], ['TEST Officer', 1, true]);
    assert.ok(saved.updated_at && saved.updated_by);
    assert.equal((await call('GET', '/privacy-contact')).json().officer, null, 'not shown while the switch is off');
    assert.match((await call('GET', '/staff/privacy-requests', sa)).json().note, /Data Protection Officer: TEST Officer\.$/);
    assert.deepEqual(err(await put(OFFICER)), [409, 'VERSION_CONFLICT']);
    assert.equal((await put({ ...OFFICER, expected_version: 1 })).json().version, 1, 'nothing changed');
    const on = (await put({ ...OFFICER, in_app_requests: true, expected_version: 1 })).json();
    assert.deepEqual((await call('GET', '/privacy-contact')).json(), {
      in_app_requests: true,
      officer: { name: OFFICER.officer_name, email: OFFICER.office_email, phone: OFFICER.office_phone },
    });
    const cleared = await put({ ...OFFICER, office_phone: null, in_app_requests: true, expected_version: on.version });
    assert.deepEqual(cleared.json().error.details.missing, ['office_phone']);
    await put({ expected_version: on.version });
    assert.match((await call('GET', '/staff/privacy-requests', sa)).json().note, /none is named yet/);
    const audit = (
      await store()
        .repo(C.auditLog)
        .find({ where: { action: 'privacy_settings.update' } })
    ).sort((x, y) => x.created_at.localeCompare(y.created_at));
    assert.equal(audit.length, 3);
    assert.deepEqual([audit[0]!.entity, audit[0]!.before, audit[0]!.after], ['privacy_settings', empty, { ...empty, ...OFFICER }]);
  });

  it('finds residents by name, number or mobile, only in the barangays of the person and only with an open account', async () => {
    const a = await accountOf(perlita);
    const [hit] = await search(sa, 'quiambao perl');
    assert.deepEqual(hit, {
      id: a.id,
      name: 'Perlita Quiambao',
      barangay: a.barangay,
      resident_no: a.resident_no,
      mobile_masked: `09XX XXX ${a.mobile!.slice(-4)}`,
    });
    assert.deepEqual((await search(sa, 'Quiambao, Perlita'))[0], hit, 'as the lists write a name, with a comma');
    assert.ok((await search(sa, a.resident_no.toLowerCase())).some((x) => x.id === a.id));
    for (const q of [a.mobile!, `+63 ${a.mobile!.slice(1)}`])
      assert.ok(
        (await search(sa, q)).some((x) => x.id === a.id),
        q,
      );
    assert.ok((await search(sa, 'MM-RES')).length <= 10);
    assert.deepEqual(await search(tawad, 'quiambao'), [], 'outside the barangay');
    assert.equal((await call('GET', '/staff/privacy-requests/residents?q=ab', sa)).statusCode, 400);
    assert.equal((await call('GET', '/staff/privacy-requests/residents?q=quiambao', viewer)).statusCode, 403);
    const nic = await accountOf(nicanor);
    await store().repo(C.residentAccounts).update(nic.id, { blocked: true });
    assert.deepEqual(await search(sa, 'sarmiento'), []);
    assert.deepEqual(err(await record(sa, { resident_id: nic.id, type: 'access', received_via: 'email' })), [409, 'ACCOUNT_CLOSED']);
    await store().repo(C.residentAccounts).update(nic.id, { blocked: false });
    const row = (
      await store()
        .repo(C.auditLog)
        .find({ where: { action: 'resident.privacy_search' } })
    )[0]!;
    assert.ok(!JSON.stringify(row).toLowerCase().includes('quiambao'), 'the audit row withholds what was typed');
  });

  it('records a request for a resident: same steps as one from the app, told to the resident, audited without the text', async () => {
    const a = await accountOf(perlita);
    const details = 'TEST the purok on my record is wrong';
    const b = { resident_id: a.id, type: 'correct', details, received_via: 'counter' };
    assert.deepEqual(err(await record(sa, { ...b, details: 'short' })), [400, 'VALIDATION_FAILED']);
    assert.deepEqual(err(await record(sa, { ...b, received_via: 'app' })), [400, 'VALIDATION_FAILED']);
    assert.equal((await record(viewer, b)).statusCode, 403);
    assert.equal((await record(perlita, b)).statusCode, 403);
    const nobody = await record(sa, { ...b, resident_id: 'nope' });
    const outside = await record(tawad, b);
    assert.deepEqual(err(nobody), [404, 'NOT_FOUND']);
    assert.deepEqual(outside.json(), nobody.json(), 'outside the barangay reads the same as not there');

    const made = await record(sa, b);
    assert.equal(made.statusCode, 201, made.body);
    const r = made.json();
    const actor = (await call('GET', '/staff/me', sa)).json().actor.name;
    assert.deepEqual([r.status, r.received_via, r.recorded_by, r.name], ['Pending Review', 'counter', actor, 'Perlita Quiambao']);
    assert.match(r.ref, /^DP-/);
    const again = await record(sa, b);
    assert.deepEqual(err(again), [409, 'PRIVACY_REQUEST_OPEN']);
    assert.equal(again.json().error.message, `This resident already has an open request of this kind (${r.ref}).`);
    assert.deepEqual(again.json().error.details, { ref: r.ref, id: r.id });
    const own = await call('POST', '/citizen/privacy-requests', perlita, { type: 'correct', details });
    assert.deepEqual(err(own), [409, 'PRIVACY_REQUEST_OPEN'], 'the one-open-request rule is shared');

    const mine = (await call('GET', '/citizen/privacy-requests', perlita)).json().items.find((x: { id: string }) => x.id === r.id);
    assert.equal(mine.received_via, 'counter');
    assert.ok(!('recorded_by' in mine));
    const notice = (await store().repo(C.notifications).all({ user_id: a.user_id! })).find((n) => n.data['privacy_request_id'] === r.id)!;
    assert.deepEqual(
      [notice.kind, notice.title, notice.body, notice.deep_link],
      [
        'privacy.received',
        'Privacy request received',
        `${r.ref}: Correct my data. Staff recorded the request you made at the counter. If you did not ask for this, tell the Municipality.`,
        `milagros://privacy/${r.id}`,
      ],
    );
    const [row] = await store()
      .repo(C.auditLog)
      .find({ where: { action: 'privacy_request.record' } });
    assert.deepEqual([row!.entity_id, row!.after], [r.id, { ref: r.ref, type: 'correct', received_via: 'counter' }]);
    assert.equal((await call('POST', `/staff/privacy-requests/${r.id}/verify`, sa, { note: 'TEST ID checked' })).statusCode, 200);
  });

  it('requests from the app still work while the switch is off, and older ones read as sent in the app', async () => {
    const r = (await call('POST', '/citizen/privacy-requests', perlita, { type: 'access' })).json();
    assert.equal(r.received_via, 'app');
    const seen = async () => (await call('GET', `/staff/privacy-requests/${r.id}`, sa)).json();
    assert.deepEqual([(await seen()).received_via, (await seen()).recorded_by], ['app', null]);
    const {
      received_via: _v,
      recorded_by: _r,
      recorded_by_user_id: _u,
      id: _i,
      version: _n,
      created_at: _c,
      updated_at: _d,
      ...old
    } = (await store().repo(C.privacyRequests).get(r.id))!;
    const row = await store()
      .repo(C.privacyRequests)
      .insert({ ...old, ref: 'DP-TEST-OLD' });
    assert.equal((await call('GET', `/staff/privacy-requests/${row.id}`, sa)).json().received_via, 'app');
  });
});
