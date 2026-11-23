// BE-18 (owner, 18 Nov 2026): the MIO, head and staff, closes problem reports with a note the resident sees (the HTTP
// flow is in support.test.ts); MSWDO staff approve Tulong and Dokyu for now ("head only later"). Both reach people who
// already hold the roles through role-rulings.ts, adding the action only to items they already work.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { roleByKey } from '../../src/modules/access/portal/roles.ts';
import { ROLE_RULINGS, applyRoleRulings, rulingSetting } from '../../src/modules/access/role-rulings.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

const MIO = ROLE_RULINGS.find((r) => r.id === 'mio_close_problem_reports')!;
const MSWDO = ROLE_RULINGS.find((r) => r.id === 'mswdo_staff_approve')!;
type Grants = Record<string, { subs: string[]; items: Record<string, string[]> }>;

describe('BE-18: MIO closes problem reports; MSWDO staff approve (owner, 18 Nov 2026)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  const clock = new ManualClock('2026-11-18T01:00:00.000Z');
  let sa: H;

  before(async () => {
    app = await buildDemoApp({ SEED_DEMO_REQUESTS: 'true' }, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  after(() => app.close());

  it('the built-in roles: Close on Problem reports for the MIO head and staff; Approve for MSWDO staff on their Tulong and Dokyu items', async () => {
    for (const key of ['information', 'information-staff']) {
      const g = ((await call('GET', `/staff/roles/${key}`, sa)).json().grant as Grants)['support']!;
      assert.deepEqual(g.items, { 'Problem reports': ['View', 'Reply', 'Close'], 'Help & FAQ': ['View', 'Reply'] }, key);
    }
    const mswdo = (await call('GET', '/staff/roles/mswdo-staff', sa)).json().grant as Grants;
    for (const tab of ['tulong', 'dokyu'])
      for (const [item, a] of Object.entries(mswdo[tab]!.items))
        assert.deepEqual(a, ['View', 'Process', 'Approve', 'Release'], `${tab} ${item}`);
    // Other offices' staff still leave the decision to their head.
    for (const [key, tab, item] of [
      ['civil-registrar-staff', 'dokyu', 'Live Birth copy'],
      ['pdao-staff', 'tulong', 'PWD Registration'],
    ] as const) {
      assert.ok(!((await call('GET', `/staff/roles/${key}`, sa)).json().grant as Grants)[tab]!.items[item]!.includes('Approve'), key);
    }
    // The rulings are read from the vendored list: only the one action, on the items that hold it.
    assert.deepEqual(MIO.adds, {
      information: { support: { subs: [], items: { 'Problem reports': ['Close'] } } },
      'information-staff': { support: { subs: [], items: { 'Problem reports': ['Close'] } } },
    });
    assert.deepEqual(Object.keys(MSWDO.adds), ['mswdo-staff']);
    assert.deepEqual(Object.keys(MSWDO.adds['mswdo-staff']!.dokyu!.items).sort(), [
      'Death Certificate copy',
      'Live Birth copy',
      'Senior Citizen ID',
    ]);
    assert.deepEqual(Object.keys(MSWDO.adds['mswdo-staff']!.tulong!.items), Object.keys(roleByKey('mswdo-staff')!.grant['tulong']!.items));
    assert.ok(Object.values(MSWDO.adds['mswdo-staff']!.tulong!.items).every((a) => a.join() === 'Approve'));
    assert.deepEqual([MIO.decided, MSWDO.decided, MIO.officeToolsStay, MSWDO.officeToolsStay], ['2026-11-18', '2026-11-18', false, false]);
  });

  it('MSWDO staff given the role approve and reject a Tulong application', async () => {
    const created = await call('POST', '/staff/users', sa, { name: 'MSWDO Staff 8', email: 'mswdo8@milagros-admin.test' });
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(
      (await call('POST', `/staff/users/${created.json().person.id}/apply-role`, sa, { role_key: 'mswdo-staff' })).statusCode,
      200,
    );
    const m8 = bearer(await signIn(app, 'mswdo8@milagros-admin.test'));
    const seeded = (await app.deps.store.repo(C.requests).all({ kind: 'tulong' })).find((r) => r.reference_no === 'SAMPLE-TUL-0004')!;
    assert.equal(seeded.status, 'Under Verification');
    const d = (await call('GET', `/staff/requests/${seeded.id}`, m8)).json() as { steps: Array<{ to: string; allowed: boolean }> };
    const allowed = (to: string) => d.steps.find((s) => s.to === to)?.allowed;
    assert.deepEqual([allowed('Approved'), allowed('Rejected'), allowed('Under Review')], [true, true, true]);
  });

  it('the sample MSWDO Staff 2 (Tawad, Bacolod) finds a Dokyu request in its barangays, and processes and approves it', async () => {
    const m2 = bearer(await signIn(app, staff('mswdo2')));
    const queue = (await call('GET', '/staff/requests?kind=dokyu&status=all', m2)).json() as {
      items: Array<{ id: string; reference_no: string; barangay: string }>;
    };
    // Every other demo Dokyu request is Perlita's (Matanglad), outside MSWDO Staff 2's barangays.
    assert.deepEqual(
      queue.items.map((x) => [x.reference_no, x.barangay]),
      [['SAMPLE-DOK-0017', 'Tawad']],
    );
    const id = queue.items[0]!.id;
    const d = (await call('GET', `/staff/requests/${id}`, m2)).json() as {
      steps: Array<{ to: string; allowed: boolean }>;
      requirements: Array<{ label: string; mandatory: boolean }>;
    };
    assert.deepEqual(
      ['Approved', 'Under Review', 'Rejected'].map((to) => d.steps.find((x) => x.to === to)?.allowed),
      [true, true, true],
    );
    for (const q of d.requirements.filter((x) => x.mandatory))
      assert.equal(
        (await call('POST', `/staff/requests/${id}/requirements`, m2, { requirement: q.label, received: true })).statusCode,
        200,
      );
    const approved = await call('POST', `/staff/requests/${id}/transition`, m2, { to: 'Approved' });
    assert.equal(approved.statusCode, 200, approved.body);
    assert.equal(approved.json().status ?? approved.json().request?.status, 'Approved');
  });

  it('the paid demo request and Payments › Transactions agree: the receipt is a payment record', async () => {
    const r = (await app.deps.store.repo(C.requests).findOne({ reference_no: 'SAMPLE-DOK-0014' }))!;
    const detail = (await call('GET', `/staff/requests/${r.id}`, sa)).json() as { payment: { paid: boolean; reference: string | null } };
    assert.deepEqual([detail.payment.paid, detail.payment.reference], [true, 'SAMPLE-PAY-0014']);
    const list = (await call('GET', '/staff/payments', sa)).json() as {
      items: Array<{ ref: string; status: string; request_ref?: string }>;
    };
    const row = list.items.find((p) => p.ref === 'SAMPLE-PAY-0014');
    assert.ok(row, 'listed under Transactions');
    assert.equal(row.status, 'paid');
    // Seeding again (every demo boot) adds no second payment.
    const { seedDemoRequests } = await import('../../src/seed/demo-requests.ts');
    await seedDemoRequests(app.deps.store, clock);
    assert.equal((await app.deps.store.repo(C.payments).all({ request_id: r.id })).length, 1);
  });

  it('existing holders: once, Close or Approve is added to the items they already work, and nothing else', async () => {
    const store = app.deps.store;
    const profile = async (id: string) => (await store.repo(C.staffProfiles).findOne({ person_id: id }))!;
    const grantRow = async (id: string, tab: string) => store.repo(C.staffGrants).findOne({ staff_id: (await profile(id)).id, tab });
    // As before BE-18: the MIO head with Reply but not Close; MIO staff whose Support was taken away; MSWDO Staff 2 (Tawad
    // and Bacolod, two Tulong items) without Approve on the two Dokyu copies.
    await store.repo(C.staffGrants).update((await grantRow('mio1', 'support'))!.id, {
      items: { 'Problem reports': ['View', 'Reply'], 'Help & FAQ': ['View', 'Reply'] },
    });
    await store.repo(C.staffGrants).delete((await grantRow('miostaff1', 'support'))!.id);
    const dokyu = (await grantRow('mswdo2', 'dokyu'))!;
    await store.repo(C.staffGrants).update(dokyu.id, {
      items: { 'Live Birth copy': ['View', 'Process', 'Release'], 'Death Certificate copy': ['View', 'Process', 'Release'] },
    });
    const tulongBefore = (await grantRow('mswdo2', 'tulong'))!;
    for (const r of [MIO, MSWDO])
      await store.repo(C.systemSettings).delete((await store.repo(C.systemSettings).findOne({ key: rulingSetting(r) }))!.id);

    const out = await applyRoleRulings(store, clock);
    const mio = out.find((o) => o?.id === MIO.id)!,
      msw = out.find((o) => o?.id === MSWDO.id)!;
    assert.deepEqual(mio.holders, ['mio1'], 'not MIO staff without Support');
    assert.ok(msw.holders.includes('mswdo2'));
    assert.deepEqual((await grantRow('mio1', 'support'))!.items, {
      'Problem reports': ['View', 'Reply', 'Close'],
      'Help & FAQ': ['View', 'Reply'],
    });
    assert.equal(await grantRow('miostaff1', 'support'), null, 'a tab they do not work is not given');
    assert.deepEqual((await grantRow('mswdo2', 'dokyu'))!.items, {
      'Live Birth copy': ['View', 'Process', 'Release', 'Approve'],
      'Death Certificate copy': ['View', 'Process', 'Release', 'Approve'],
    });
    const tulong = (await grantRow('mswdo2', 'tulong'))!;
    assert.deepEqual(
      [tulong.subs, tulong.items],
      [tulongBefore.subs, tulongBefore.items],
      'Medical and Burial AICS already had Approve; no other program added',
    );
    assert.deepEqual((await profile('mswdo2')).scope, ['Tawad', 'Bacolod'], 'scope untouched');
    const audits = (await store.repo(C.auditLog).all()).filter(
      (a) => a.action === 'staff_user.grants.ruling' && [MIO.id, MSWDO.id].includes((a.after as { ruling: string }).ruling),
    );
    assert.deepEqual(audits.map((a) => a.entity_id).sort(), [...msw.holders, 'mio1'].sort());

    // Once per environment: taken away afterwards, it stays away.
    await store.repo(C.staffGrants).update((await grantRow('mio1', 'support'))!.id, { items: { 'Problem reports': ['View', 'Reply'] } });
    assert.ok((await applyRoleRulings(store, clock)).every((r) => r === null));
    assert.deepEqual((await grantRow('mio1', 'support'))!.items, { 'Problem reports': ['View', 'Reply'] });
  });
});
