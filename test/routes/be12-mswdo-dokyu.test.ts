// BE-12 (owner, 17 Nov 2026) had MSWDO staff process the two Civil Registrar documents. Kim reversed it on 25 Dec 2026:
// "Civil Registrar Documents: These should be approved by the Municipal Civil Registrar (MCR) or authorized Civil Registry
// personnel, not the MSWDO, MIO, or MDRRMO." Dokyu still offers only the two documents (owner, 17 Nov 2026).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { PEOPLE } from '../../src/modules/access/portal/people.ts';
import { roleByKey } from '../../src/modules/access/portal/roles.ts';
import { CIVIL_DOCS_FOR_MSWDO, ROLE_RULINGS, applyRoleRulings, rulingSetting } from '../../src/modules/access/role-rulings.ts';
import { DOKYU_INITIAL_OFFER } from '../../src/modules/catalog/seed.ts';
import { DEMO_REQUESTS } from '../../src/seed/demo-requests.ts';
import { DEMO_STAFF } from '../../src/seed/demo-staff.ts';
import { withCurrentSubs } from '../../src/modules/access/retired-subs.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, withRequiredFiles, type H } from '../request-helpers.ts';

const LIVE_BIRTH = 'dokyu_mcro_live_birth';
const DEATH = 'dokyu_mcro_death_certificate';
const CIVIL_OFFICE = "Municipal Civil Registrar's Office";
const OLD = ROLE_RULINGS.find((r) => r.id === 'mswdo_dokyu_civil_docs')!;
const RULING = ROLE_RULINGS.find((r) => r.id === 'mswdo_no_civil_docs')!;
const MSWDO_SUBS = ['request-queue', 'release-and-pickup'];
const ALL = ['View', 'Process', 'Approve', 'Release'];

interface Detail {
  id: string;
  status: string;
  steps: Array<{ to: string; allowed: boolean; action: string }>;
  requirements: Array<{ label: string; mandatory: boolean; received: boolean }>;
  request: { office: string };
}

describe("The Civil Registrar documents are the Civil Registrar's, not the MSWDO's (Kim, 25 Dec 2026)", () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  const clock = new ManualClock('2026-12-25T01:00:00.000Z');
  let sa: H, perlita: H, mswdoStaff: H, mswdoHead: H, mcr: H, mcrHead: H, treasurer: H;
  const tick = () => clock.advance(60_000);
  const file = async (service_key: string, purpose: string) => {
    tick();
    const r = await call(
      'POST',
      '/citizen/requests',
      perlita,
      await withRequiredFiles(app, perlita, { client_uuid: randomUUID(), service_key, form_fields: {}, purpose, payment_method: 'Onsite' }),
    );
    assert.equal(r.statusCode, 201, r.body);
    return r.json() as { id: string; referenceNumber: string };
  };
  const move = (h: H, id: string, body: Record<string, unknown>) => {
    tick();
    return call('POST', `/staff/requests/${id}/transition`, h, body);
  };
  const detail = async (h: H, id: string) => (await call('GET', `/staff/requests/${id}`, h)).json() as Detail;
  const allowed = (d: Detail, to: string) => d.steps.find((s) => s.to === to)?.allowed;

  before(async () => {
    app = await buildDemoApp({ SEED_DEMO_REQUESTS: 'true' }, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    perlita = bearer(await signIn(app, PERLITA));
    mswdoHead = bearer(await signIn(app, staff('mswdo-head')));
    mcr = bearer(await signIn(app, staff('mcr1')));
    mcrHead = bearer(await signIn(app, staff('mcr-head')));
    treasurer = bearer(await signIn(app, staff('treasurer1')));
    // A new MSWDO staff member given the built-in role, as an administrator would.
    const created = await call('POST', '/staff/users', sa, { name: 'MSWDO Staff 7', email: 'mswdo7@milagros-admin.test' });
    assert.equal(created.statusCode, 201, created.body);
    const applied = await call('POST', `/staff/users/${created.json().person.id}/apply-role`, sa, { role_key: 'mswdo-staff' });
    assert.equal(applied.statusCode, 200, applied.body);
    mswdoStaff = bearer(await signIn(app, 'mswdo7@milagros-admin.test'));
  });
  after(() => app.close());

  it('the built-in MSWDO roles keep the Senior Citizen ID only; the Civil Registrar roles are unchanged', async () => {
    const role = async (key: string) =>
      (await call('GET', `/staff/roles/${key}`, sa)).json() as {
        grant: Record<string, { subs: string[]; items: Record<string, string[]> }>;
      };
    for (const key of ['mswdo', 'mswdo-staff']) {
      const stored = await role(key);
      assert.deepEqual(Object.keys(stored.grant['dokyu']!.items), ['Senior Citizen ID'], key);
      assert.deepEqual(stored.grant['dokyu']!.subs, MSWDO_SUBS, key);
      assert.deepEqual(stored.grant, withCurrentSubs(roleByKey(key)!.grant), `${key} as the vendored role list`);
    }
    for (const key of ['civil-registrar', 'civil-registrar-staff'])
      assert.deepEqual((await role(key)).grant, withCurrentSubs(roleByKey(key)!.grant), `${key} unchanged`);
    for (const item of CIVIL_DOCS_FOR_MSWDO) {
      assert.deepEqual(roleByKey('civil-registrar')!.grant['dokyu']!.items[item], ALL, item);
      assert.deepEqual(roleByKey('civil-registrar-staff')!.grant['dokyu']!.items[item], ['View', 'Process', 'Release'], item);
    }
    // The 17 Nov ruling reads the vendored list, so on a new environment it adds no item any more.
    for (const key of ['mswdo', 'mswdo-staff']) assert.deepEqual(OLD.adds[key]!['dokyu']!.items, {}, key);
    assert.equal(RULING.decided, '2026-12-25');
    assert.deepEqual(RULING.adds, {});
    assert.deepEqual(RULING.removes, {
      mswdo: { dokyu: ['Live Birth copy', 'Death Certificate copy'] },
      'mswdo-staff': { dokyu: ['Live Birth copy', 'Death Certificate copy'] },
    });
  });

  it('MSWDO staff and head no longer find or work a live-birth request; the Civil Registrar staff work it and its head approves', async () => {
    const r = await file(LIVE_BIRTH, 'School enrollment (synthetic)');
    for (const h of [mswdoStaff, mswdoHead]) {
      const queue = (await call('GET', '/staff/requests?kind=dokyu', h)).json();
      assert.equal(
        queue.items.find((x: { id: string }) => x.id === r.id),
        undefined,
        'not in the MSWDO queue',
      );
      assert.notEqual((await call('POST', `/staff/requests/${r.id}/claim`, h, {})).statusCode, 200);
      assert.notEqual((await move(h, r.id, { to: 'Under Verification' })).statusCode, 200);
    }

    const row = (await call('GET', '/staff/requests?kind=dokyu', mcr)).json().items.find((x: { id: string }) => x.id === r.id);
    assert.deepEqual([row.item, row.can_work], ['Live Birth copy', true]);
    assert.equal((await move(mcr, r.id, { to: 'Under Verification' })).statusCode, 200);
    let d = await detail(mcr, r.id);
    assert.equal(d.request.office, CIVIL_OFFICE);
    for (const q of d.requirements.filter((x) => x.mandatory))
      assert.equal(
        (await call('POST', `/staff/requests/${r.id}/requirements`, mcr, { requirement: q.label, received: true })).statusCode,
        200,
      );
    d = await detail(mcr, r.id);
    assert.equal(allowed(d, 'Approved'), false, 'Civil Registrar staff: the head approves');
    d = await detail(mcrHead, r.id);
    assert.deepEqual([allowed(d, 'Approved'), allowed(d, 'Rejected')], [true, true]);
    assert.equal((await move(mcrHead, r.id, { to: 'Approved' })).statusCode, 200);
    assert.equal((await call('POST', `/staff/requests/${r.id}/payment`, treasurer, { method: 'Onsite' })).statusCode, 200);
    assert.equal((await move(mcr, r.id, { to: 'Mark to Release' })).statusCode, 200);
    const released = await move(mcr, r.id, {
      to: 'Released',
      released_to: 'Perlita Quiambao',
      id_checked: true,
      id_type: 'philsys',
      last4: '1234',
    });
    assert.equal(released.statusCode, 200, released.body);
    assert.equal((await call('GET', `/citizen/requests/${r.id}`, perlita)).json().status, 'Released');
    const chats = (await call('GET', '/staff/request-chats?kind=dokyu', mswdoStaff)).json().items as Array<{ request_id: string }>;
    assert.ok(!chats.some((c) => c.request_id === r.id), 'not in the MSWDO chat list');
  });

  it('the Civil Registrar staff set the fee of a death certificate the office assesses; the MSWDO cannot', async () => {
    const r = await file(DEATH, 'Insurance claim (synthetic)');
    assert.notEqual((await call('POST', `/staff/requests/${r.id}/fee`, mswdoStaff, { amount: 155 })).statusCode, 200);
    const fee = await call('POST', `/staff/requests/${r.id}/fee`, mcr, { amount: 155 });
    assert.equal(fee.statusCode, 200, fee.body);
    assert.deepEqual([fee.json().payment.fee, fee.json().payment.needs_fee], ['₱155.00', false]);
  });

  it('a switched-off Dokyu service is still refused, also for MSWDO staff on their own Senior Citizen ID', async () => {
    assert.deepEqual([...DOKYU_INITIAL_OFFER], [LIVE_BIRTH, DEATH]);
    const res = await call(
      'POST',
      '/citizen/requests',
      perlita,
      await withRequiredFiles(app, perlita, {
        client_uuid: randomUUID(),
        service_key: 'dokyu_indigency',
        form_fields: { purpose: 'Medical Assistance' },
      }),
    );
    assert.deepEqual([res.statusCode, res.json().error.code], [409, 'DOKYU_SERVICE_NOT_OFFERED']);
    const residentNo = (await app.deps.store.repo(C.residentAccounts).all()).find((a) => a.email === PERLITA)!.resident_no;
    const walkIn = await call('POST', '/staff/requests/walk-in', mswdoStaff, {
      resident_id: residentNo,
      service_key: 'dokyu_senior_citizen_id',
      form_fields: {},
    });
    assert.deepEqual([walkIn.statusCode, walkIn.json().error.code], [409, 'DOKYU_SERVICE_NOT_OFFERED']);
    const catalog = (await call('GET', '/catalog')).json();
    assert.deepEqual(
      catalog.dokyu.map((i: { key: string }) => i.key),
      [LIVE_BIRTH, DEATH],
    );
  });

  it("the demo seed files only the two documents, moved by the Civil Registrar staff, and its chat is the Civil Registrar's", async () => {
    const dokyu = DEMO_REQUESTS.filter((d) => d.service.startsWith('dokyu_'));
    assert.deepEqual([...new Set(dokyu.map((d) => d.service))].sort(), [DEATH, LIVE_BIRTH]);
    assert.deepEqual(
      dokyu.map((d) => [d.reference, d.status]),
      [
        ['DOK-2026-0014', 'Approved'],
        ['DOK-2026-0015', 'Under Verification'],
        ['DOK-2026-0016', 'Rejected'],
        ['DOK-2026-0017', 'Under Verification'],
      ],
    );
    const seeded = (await app.deps.store.repo(C.requests).all({ kind: 'dokyu' })).filter((r) =>
      /^DOK-2026-00(1[4-7])$/.test(r.reference_no),
    );
    assert.equal(seeded.length, 4);
    for (const r of seeded) {
      assert.equal(r.office, CIVIL_OFFICE, r.reference_no);
      assert.equal(r.status_history.at(-1)!.actor, "Municipal Civil Registrar's Office Staff", r.reference_no);
    }
    const chat = (await app.deps.store
      .repo(C.requestChats)
      .findOne({ request_id: seeded.find((r) => r.reference_no === 'DOK-2026-0014')!.id }))!;
    assert.equal(chat.office, CIVIL_OFFICE);
    const msgs = await app.deps.store.repo(C.requestChatMessages).all({ request_id: chat.request_id });
    assert.ok(!msgs.some((m) => m.from === 'staff' && /MSWDO/.test(m.author_label ?? '')), 'no MSWDO reply');
    // The seeded Civil Registrar staff and head find them (LGU-wide); the MSWDO head does not.
    for (const h of [mcr, mcrHead]) {
      const refs = (await call('GET', '/staff/requests?kind=dokyu&status=all', h))
        .json()
        .items.map((x: { reference_no: string }) => x.reference_no);
      for (const ref of ['DOK-2026-0014', 'DOK-2026-0015', 'DOK-2026-0016']) assert.ok(refs.includes(ref), ref);
    }
    const mswdoRefs = (await call('GET', '/staff/requests?kind=dokyu&status=all', mswdoHead)).json().items as unknown[];
    assert.deepEqual(mswdoRefs, []);
  });

  it('the seeded accounts: MSWDO Staff 2 and the MSWDO Head as the portal samples, without the two documents; the Civil Registrar head and staff', async () => {
    const person = async (id: string) =>
      (await call('GET', `/staff/users/${id}`, sa)).json().person as {
        tabs: Record<string, { subs: string[]; items: Record<string, string[]> }>;
      };
    for (const id of ['mswdo2', 'mswdo-head']) {
      const p = await person(id);
      assert.deepEqual(p.tabs, PEOPLE.find((x) => x.id === id)!.tabs, `${id} as the portal's sample`);
      for (const item of CIVIL_DOCS_FOR_MSWDO) assert.equal(p.tabs['dokyu']?.items[item], undefined, `${id} ${item}`);
    }
    assert.deepEqual(DEMO_STAFF.find((p) => p.id === 'mcr1')!.tabs, withCurrentSubs(roleByKey('civil-registrar-staff')!.grant));
    assert.deepEqual(DEMO_STAFF.find((p) => p.id === 'mcr-head')!.tabs, withCurrentSubs(roleByKey('civil-registrar')!.grant));
  });

  it('existing holders: once per environment, the MSWDO roles and the people holding them lose the two documents (audited)', async () => {
    const store = app.deps.store;
    // The environment as the 17 Nov ruling left it: MSWDO Staff 2 and the head with the two documents, the stored role too.
    const profile = (await store.repo(C.staffProfiles).findOne({ person_id: 'mswdo2' }))!;
    // The portal sample has no Dokyu any more (the two documents were its only items), so the row is put back as it was.
    assert.equal(await store.repo(C.staffGrants).findOne({ staff_id: profile.id, tab: 'dokyu' }), null);
    const row = await store.repo(C.staffGrants).insert({
      staff_id: profile.id,
      tab: 'dokyu',
      subs: MSWDO_SUBS,
      items: { 'Senior Citizen ID': ['View'], 'Live Birth copy': ALL, 'Death Certificate copy': ALL },
    });
    const headProfile = (await store.repo(C.staffProfiles).findOne({ person_id: 'mswdo-head' }))!;
    const headRow = (await store.repo(C.staffGrants).findOne({ staff_id: headProfile.id, tab: 'dokyu' }))!;
    const headItems = structuredClone(headRow.items);
    await store.repo(C.staffGrants).update(headRow.id, { items: { ...headItems, 'Live Birth copy': ALL, 'Death Certificate copy': ALL } });
    const role = (await store.repo(C.roles).findOne({ key: 'mswdo' }))!;
    const oldGrant = structuredClone(role.grant);
    oldGrant['dokyu']!.items['Live Birth copy'] = [...ALL];
    oldGrant['dokyu']!.items['Death Certificate copy'] = [...ALL];
    await store.repo(C.roles).update(role.id, { grant: oldGrant });
    const mcrProfile = (await store.repo(C.staffProfiles).findOne({ person_id: 'mcr1' }))!;
    const mcrBefore = await store.repo(C.staffGrants).all({ staff_id: mcrProfile.id });
    const setting = (await store.repo(C.systemSettings).findOne({ key: rulingSetting(RULING) }))!;
    assert.ok(setting, 'the boot ran it already');
    await store.repo(C.systemSettings).delete(setting.id);

    const out = (await applyRoleRulings(store, clock)).filter((x) => x !== null);
    assert.equal(out.length, 1, 'only the new ruling runs');
    assert.deepEqual(out[0]!.roles, ['mswdo']);
    assert.deepEqual(out[0]!.holders.sort(), ['mswdo-head', 'mswdo2']);
    const m2 = (await store.repo(C.staffGrants).require(row.id))!;
    assert.deepEqual([m2.subs, m2.items], [MSWDO_SUBS, { 'Senior Citizen ID': ['View'] }], 'sub functions and other items stay');
    assert.deepEqual((await store.repo(C.staffGrants).require(headRow.id)).items, headItems);
    assert.deepEqual((await store.repo(C.roles).findOne({ key: 'mswdo' }))!.grant, role.grant, 'the stored role as before');
    assert.deepEqual(await store.repo(C.staffGrants).all({ staff_id: mcrProfile.id }), mcrBefore, 'the Civil Registrar untouched');
    const audits = (await store.repo(C.auditLog).all()).filter(
      (a) => a.actor_name === 'system' && a.action.endsWith('.ruling') && (a.after as { ruling?: string }).ruling === RULING.id,
    );
    assert.deepEqual(
      audits
        .filter((a) => a.action === 'staff_user.grants.ruling')
        .map((a) => a.entity_id)
        .sort(),
      ['mswdo-head', 'mswdo2'],
    );
    assert.deepEqual(
      audits.filter((a) => a.action === 'role.ruling').map((a) => a.entity_id),
      ['mswdo'],
    );

    // Once per environment: access given back afterwards stays.
    await store.repo(C.staffGrants).update(row.id, { items: { 'Senior Citizen ID': ['View'], 'Live Birth copy': ['View'] } });
    assert.ok((await applyRoleRulings(store, clock)).every((r) => r === null));
    assert.deepEqual((await store.repo(C.staffGrants).require(row.id)).items, {
      'Senior Citizen ID': ['View'],
      'Live Birth copy': ['View'],
    });
  });
});
