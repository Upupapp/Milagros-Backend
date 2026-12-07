// BE-12 (owner, 17 Nov 2026): "Dokyu should only be for birth and death cert" and "it is also part of MSWDO". MSWDO
// staff process the two Civil Registrar documents; the issuing office stays the Municipal Civil Registrar's Office.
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
const RULING = ROLE_RULINGS.find((r) => r.id === 'mswdo_dokyu_civil_docs')!;
const MSWDO_SUBS = ['request-queue', 'release-and-pickup'];

interface Detail {
  id: string;
  status: string;
  office?: string;
  steps: Array<{ to: string; allowed: boolean; action: string }>;
  requirements: Array<{ label: string; mandatory: boolean; received: boolean }>;
  payment: { paid: boolean; needs_fee: boolean; fee: string };
  request: { office: string };
}

describe('BE-12: MSWDO works the two Civil Registrar documents', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  const clock = new ManualClock('2026-11-17T01:00:00.000Z');
  let sa: H, perlita: H, mswdoStaff: H, mswdoHead: H, mcr: H, treasurer: H;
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
    treasurer = bearer(await signIn(app, staff('treasurer1')));
    // A new MSWDO staff member given the built-in role, as an administrator would (LGU-wide: the role's scope).
    const created = await call('POST', '/staff/users', sa, { name: 'MSWDO Staff 7', email: 'mswdo7@milagros-admin.test' });
    assert.equal(created.statusCode, 201, created.body);
    const applied = await call('POST', `/staff/users/${created.json().person.id}/apply-role`, sa, { role_key: 'mswdo-staff' });
    assert.equal(applied.statusCode, 200, applied.body);
    mswdoStaff = bearer(await signIn(app, 'mswdo7@milagros-admin.test'));
  });
  after(() => app.close());

  it("the built-in MSWDO roles get the Civil Registrar roles' actions on exactly the two documents; the Civil Registrar is unchanged", async () => {
    const role = async (key: string) =>
      (await call('GET', `/staff/roles/${key}`, sa)).json() as {
        grant: Record<string, { subs: string[]; items: Record<string, string[]> }>;
      };
    const head = await role('mswdo');
    const staffRole = await role('mswdo-staff');
    for (const item of CIVIL_DOCS_FOR_MSWDO) {
      assert.deepEqual(head.grant['dokyu']!.items[item], ['View', 'Process', 'Approve', 'Release'], item);
      // BE-18 (owner, 18 Nov 2026): "anyone [in MSWDO] can approve for now, but it should be head only later".
      assert.deepEqual(
        staffRole.grant['dokyu']!.items[item],
        ['View', 'Process', 'Approve', 'Release'],
        `${item}: staff approve too, for now`,
      );
      assert.deepEqual(head.grant['dokyu']!.items[item], roleByKey('civil-registrar')!.grant['dokyu']!.items[item]);
      assert.deepEqual(
        roleByKey('civil-registrar-staff')!.grant['dokyu']!.items[item],
        ['View', 'Process', 'Release'],
        'the Civil Registrar staff unchanged',
      );
    }
    // Same sub functions as before (queue and pickup), nothing else of the Civil Registrar's (no forms, no catalogue).
    assert.deepEqual(head.grant['dokyu']!.subs, MSWDO_SUBS);
    assert.deepEqual(staffRole.grant['dokyu']!.subs, MSWDO_SUBS);
    assert.deepEqual(Object.keys(head.grant['dokyu']!.items).sort(), ['Death Certificate copy', 'Live Birth copy', 'Senior Citizen ID']);
    // Everything else as the vendored role list has it.
    for (const key of ['mswdo', 'mswdo-staff']) {
      const vendored = roleByKey(key)!.grant;
      const stored = await role(key);
      for (const tab of Object.keys(vendored).filter((t) => t !== 'dokyu'))
        assert.deepEqual(stored.grant[tab], vendored[tab], `${key} ${tab}`);
      assert.deepEqual(stored.grant['dokyu']!.items['Senior Citizen ID'], vendored['dokyu']!.items['Senior Citizen ID']);
    }
    // Owner, 7 Dec 2026: Requirements & forms reads as Services catalogue (retired-subs.ts; a no-op once nav.ts drops it).
    for (const key of ['civil-registrar', 'civil-registrar-staff'])
      assert.deepEqual((await role(key)).grant, withCurrentSubs(roleByKey(key)!.grant), `${key} unchanged`);
    assert.equal(RULING.decided, '2026-11-17');
    // The ruling the existing holders get is read from the vendored list: exactly the two items, at each level.
    assert.deepEqual(RULING.adds, {
      mswdo: {
        dokyu: {
          subs: MSWDO_SUBS,
          items: {
            'Live Birth copy': ['View', 'Process', 'Approve', 'Release'],
            'Death Certificate copy': ['View', 'Process', 'Approve', 'Release'],
          },
        },
      },
      // Read from the vendored list, so since BE-18 it carries the staff's Approve too.
      'mswdo-staff': {
        dokyu: {
          subs: MSWDO_SUBS,
          items: {
            'Live Birth copy': ['View', 'Process', 'Approve', 'Release'],
            'Death Certificate copy': ['View', 'Process', 'Approve', 'Release'],
          },
        },
      },
    });
  });

  it('MSWDO staff see a live-birth request in the queue and the chat list, and work it (Approve too since BE-18; no payment)', async () => {
    const r = await file(LIVE_BIRTH, 'School enrollment (synthetic)');
    const queue = (await call('GET', '/staff/requests?kind=dokyu', mswdoStaff)).json();
    const row = queue.items.find((x: { id: string }) => x.id === r.id);
    assert.ok(row, 'in the MSWDO staff queue');
    assert.deepEqual([row.item, row.can_work, row.service_switched_off], ['Live Birth copy', true, false]);

    assert.equal((await call('POST', `/staff/requests/${r.id}/claim`, mswdoStaff, {})).statusCode, 200);
    let d = await detail(mswdoStaff, r.id);
    assert.equal(d.request.office, CIVIL_OFFICE, 'the issuing office stays the Civil Registrar');
    for (const q of d.requirements.filter((x) => x.mandatory))
      assert.equal(
        (await call('POST', `/staff/requests/${r.id}/requirements`, mswdoStaff, { requirement: q.label, received: true })).statusCode,
        200,
      );
    assert.equal((await move(mswdoStaff, r.id, { to: 'Under Verification' })).statusCode, 200);
    d = await detail(mswdoStaff, r.id);
    // BE-18 (owner, 18 Nov 2026): MSWDO staff approve or reject too, for now (head only later).
    assert.deepEqual(
      [allowed(d, 'Approved'), allowed(d, 'Under Review'), allowed(d, 'Rejected')],
      [true, true, true],
      'staff approve or reject, for now',
    );
    // Flag a requirement and take the corrected one back.
    const flagged = await move(mswdoStaff, r.id, {
      to: 'Under Review',
      requirement: d.requirements[0]!.label,
      reason: 'The ID photo is unreadable.',
    });
    assert.equal(flagged.statusCode, 200, flagged.body);
    assert.equal((await move(mswdoStaff, r.id, { to: 'Resubmitted' })).statusCode, 200);
    assert.equal((await move(mswdoStaff, r.id, { to: 'Under Verification' })).statusCode, 200);

    // Chat: the resident writes, MSWDO staff answer under their role title in the Civil Registrar's chat.
    tick();
    assert.equal(
      (
        await call('POST', `/citizen/requests/${r.id}/chat/messages`, perlita, {
          client_uuid: randomUUID(),
          body: 'Kailan po ito ma-release?',
        })
      ).statusCode,
      201,
    );
    const chats = (await call('GET', '/staff/request-chats?kind=dokyu', mswdoStaff)).json();
    const chat = chats.items.find((c: { request_id: string }) => c.request_id === r.id);
    assert.ok(chat, 'in the MSWDO staff chat list');
    assert.deepEqual([chat.office_name, chat.can_reply], [CIVIL_OFFICE, true]);
    tick();
    const reply = await call('POST', `/staff/requests/${r.id}/chat/messages`, mswdoStaff, {
      client_uuid: randomUUID(),
      body: 'We are verifying your request.',
    });
    assert.equal(reply.statusCode, 201, reply.body);
    assert.equal(reply.json().author_label, 'MSWDO staff');
    const thread = (await call('GET', `/citizen/requests/${r.id}/chat`, perlita)).json();
    assert.equal(thread.request.office_name, CIVIL_OFFICE, 'the resident still talks to the Civil Registrar');
    // The office's chat tools stay its own staff's: MSWDO uses its quick replies, but does not edit them.
    const offices = (await call('GET', '/staff/chat-quick-replies', mswdoStaff)).json().offices as Array<{
      office: string;
      can_edit: boolean;
    }>;
    assert.deepEqual(
      offices.find((o) => o.office === CIVIL_OFFICE),
      { office: CIVIL_OFFICE, can_edit: false },
    );
    assert.equal(
      (await call('POST', '/staff/chat-quick-replies', mswdoStaff, { office: CIVIL_OFFICE, title: 'Hours', body: 'Open weekdays.' })).json()
        .error.code,
      'MISSING_ACTION',
    );
    const settings = (await call('GET', `/staff/chat-settings?office=${encodeURIComponent(CIVIL_OFFICE)}`, mswdoStaff)).json();
    assert.equal(settings.office, CIVIL_OFFICE, 'reads them');
    const { sample: _sample, ...autoReply } = settings.auto_reply;
    assert.equal(
      (
        await call('PUT', '/staff/chat-settings', mswdoStaff, {
          office: CIVIL_OFFICE,
          auto_reply: { ...autoReply, enabled: true },
          expected_version: 0,
        })
      ).json().error.code,
      'MISSING_ACTION',
    );
    const mcrOffices = (await call('GET', '/staff/chat-quick-replies', mcr)).json().offices as Array<{ office: string; can_edit: boolean }>;
    assert.deepEqual(
      mcrOffices.find((o) => o.office === CIVIL_OFFICE),
      { office: CIVIL_OFFICE, can_edit: true },
      'the Civil Registrar keeps them',
    );

    // The head approves; payments stay with the Treasurer; MSWDO staff mark it to release and release it.
    assert.equal((await move(mswdoHead, r.id, { to: 'Approved' })).statusCode, 200);
    const pay = await call('POST', `/staff/requests/${r.id}/payment`, mswdoStaff, { method: 'Onsite' });
    assert.deepEqual([pay.statusCode, pay.json().error.code], [403, 'CASHIER_ROLE_REQUIRED']);
    assert.equal((await call('POST', `/staff/requests/${r.id}/payment`, treasurer, { method: 'Onsite' })).statusCode, 200);
    assert.equal((await move(mswdoStaff, r.id, { to: 'Mark to Release' })).statusCode, 200);
    const pickup = (await call('GET', '/staff/pickup?kind=dokyu', mswdoStaff)).json();
    assert.ok(JSON.stringify(pickup).includes(r.id), 'on the MSWDO staff pickup list');
    const released = await move(mswdoStaff, r.id, {
      to: 'Released',
      released_to: 'Perlita Quiambao',
      id_checked: true,
      id_type: 'philsys',
      last4: '1234',
    });
    assert.equal(released.statusCode, 200, released.body);
    assert.equal((await call('GET', `/citizen/requests/${r.id}`, perlita)).json().status, 'Released');
  });

  it('MSWDO staff set the fee of a death certificate the office assesses, as the Civil Registrar staff can', async () => {
    const r = await file(DEATH, 'Insurance claim (synthetic)');
    assert.equal((await detail(mswdoStaff, r.id)).payment.needs_fee, true);
    const fee = await call('POST', `/staff/requests/${r.id}/fee`, mswdoStaff, { amount: 155 });
    assert.equal(fee.statusCode, 200, fee.body);
    assert.deepEqual([fee.json().payment.fee, fee.json().payment.needs_fee], ['₱155.00', false]);
    const r2 = await file(DEATH, 'Pension claim (synthetic)');
    assert.equal(
      (await call('POST', `/staff/requests/${r2.id}/fee`, mcr, { amount: 155 })).statusCode,
      200,
      'the Civil Registrar staff too',
    );
  });

  it('the MSWDO head approves and rejects; the Civil Registrar staff work as before (no Approve)', async () => {
    const r = await file(DEATH, 'Burial requirement (synthetic)');
    let d = await detail(mcr, r.id);
    assert.deepEqual([allowed(d, 'Under Verification'), allowed(d, 'Rejected')], [true, false]);
    assert.equal((await move(mcr, r.id, { to: 'Under Verification' })).statusCode, 200);
    d = await detail(mcr, r.id);
    assert.equal(allowed(d, 'Approved'), false, 'Civil Registrar staff: the head approves');
    d = await detail(mswdoHead, r.id);
    assert.deepEqual([allowed(d, 'Approved'), allowed(d, 'Rejected')], [true, true]);
    const rejected = await move(mswdoHead, r.id, { to: 'Rejected', reason: 'The record details do not match the registry entry.' });
    assert.equal(rejected.statusCode, 200, rejected.body);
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

  it("the demo seed files only the two documents, keeps its stories, and its chat is the Civil Registrar's", async () => {
    const dokyu = DEMO_REQUESTS.filter((d) => d.service.startsWith('dokyu_'));
    assert.deepEqual([...new Set(dokyu.map((d) => d.service))].sort(), [DEATH, LIVE_BIRTH]);
    // BE-18: DOK-2026-0017 is filed by a Tawad resident, so MSWDO Staff 2 (Tawad, Bacolod) has one to work.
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
      assert.ok([LIVE_BIRTH, DEATH].includes(r.service_key), r.reference_no);
      assert.equal(r.office, CIVIL_OFFICE);
      assert.ok(
        r.status_history.every((h) => !/Barangay|Business Permits/.test(h.actor ?? '')),
        r.reference_no,
      );
      // BE-18 (owner, 18 Nov 2026): the staff step names the office that handles it, the MSWDO; the request's office stays.
      assert.equal(r.status_history.at(-1)!.actor, 'Municipal Social Welfare and Development Office Staff', r.reference_no);
    }
    const byRef = (ref: string) => seeded.find((r) => r.reference_no === ref)!;
    assert.ok(byRef('DOK-2026-0014').receipt, 'one paid');
    assert.equal(byRef('DOK-2026-0015').receipt, null);
    assert.equal(byRef('DOK-2026-0015').service_key, DEATH);
    const chat = (await app.deps.store.repo(C.requestChats).findOne({ request_id: byRef('DOK-2026-0014').id }))!;
    assert.equal(chat.office, CIVIL_OFFICE);
    const msgs = await app.deps.store.repo(C.requestChatMessages).all({ request_id: chat.request_id });
    assert.deepEqual([...new Set(msgs.filter((m) => m.from === 'staff').map((m) => m.author_label))], ['MSWDO staff']);
    // The seeded heads and staff of both offices find them (all LGU-wide).
    for (const h of [mswdoHead, mcr]) {
      const refs = (await call('GET', '/staff/requests?kind=dokyu&status=all', h))
        .json()
        .items.map((x: { reference_no: string }) => x.reference_no);
      for (const ref of ['DOK-2026-0014', 'DOK-2026-0015', 'DOK-2026-0016']) assert.ok(refs.includes(ref), ref);
    }
    const staffChats = (await call('GET', '/staff/request-chats?kind=dokyu', mswdoHead)).json().items as Array<{
      reference: string;
      office_name: string;
      can_reply: boolean;
    }>;
    assert.deepEqual(
      staffChats.filter((c) => c.reference === 'DOK-2026-0014').map((c) => [c.office_name, c.can_reply]),
      [[CIVIL_OFFICE, true]],
    );
  });

  it('the seeded MSWDO accounts hold the new access: MSWDO Staff 2 and the MSWDO Head (portal 7799c6d), and a Civil Registrar staff', async () => {
    const person = async (id: string) =>
      (await call('GET', `/staff/users/${id}`, sa)).json().person as {
        tabs: Record<string, { subs: string[]; items: Record<string, string[]> }>;
      };
    const head = await person('mswdo-head');
    for (const item of CIVIL_DOCS_FOR_MSWDO) assert.deepEqual(head.tabs['dokyu']!.items[item], ['View', 'Process', 'Approve', 'Release']);
    const m2 = await person('mswdo2');
    // BE-18 (owner, 18 Nov 2026): MSWDO staff approve too, for now.
    for (const item of CIVIL_DOCS_FOR_MSWDO) assert.deepEqual(m2.tabs['dokyu']!.items[item], ['View', 'Process', 'Approve', 'Release']);
    for (const id of ['mswdo2', 'mswdo-head'])
      assert.deepEqual((await person(id)).tabs, PEOPLE.find((p) => p.id === id)!.tabs, `${id} as the portal's sample`);
    assert.deepEqual(DEMO_STAFF.find((p) => p.id === 'mcr1')!.tabs, withCurrentSubs(roleByKey('civil-registrar-staff')!.grant));
  });

  it('existing holders: once per environment, people holding an MSWDO role and edited roles get the ruling added (additive, audited)', async () => {
    const store = app.deps.store;
    // The environment as it was before BE-12 (portal 1ac6e0f): holders and an edited role without the two documents, no
    // setting row. MSWDO Staff 2 then had View on Indigency in the request queue only.
    const profile = (await store.repo(C.staffProfiles).findOne({ person_id: 'mswdo2' }))!;
    const row = (await store.repo(C.staffGrants).findOne({ staff_id: profile.id, tab: 'dokyu' }))!;
    await store.repo(C.staffGrants).update(row.id, { subs: ['request-queue'], items: { Indigency: ['View'] } });
    const headProfile = (await store.repo(C.staffProfiles).findOne({ person_id: 'mswdo-head' }))!;
    await store.repo(C.staffGrants).delete((await store.repo(C.staffGrants).findOne({ staff_id: headProfile.id, tab: 'dokyu' }))!.id);
    const role = (await store.repo(C.roles).findOne({ key: 'mswdo' }))!;
    const oldGrant = structuredClone(roleByKey('mswdo')!.grant);
    for (const item of CIVIL_DOCS_FOR_MSWDO) delete oldGrant['dokyu']!.items[item];
    await store.repo(C.roles).update(role.id, { grant: oldGrant, customized_at: clock.now().toISOString() });
    const tawad = (await store.repo(C.staffProfiles).findOne({ person_id: 'tawad1' }))!;
    const tawadBefore = await store.repo(C.staffGrants).all({ staff_id: tawad.id });
    const setting = (await store.repo(C.systemSettings).findOne({ key: rulingSetting(RULING) }))!;
    assert.ok(setting, 'the boot ran it already');
    await store.repo(C.systemSettings).delete(setting.id);

    const [out] = await applyRoleRulings(store, clock);
    assert.deepEqual(out!.roles, ['mswdo'], 'the edited role (the unedited ones come from the reference seed)');
    assert.deepEqual(out!.holders.sort(), ['mswdo-head', 'mswdo2'], 'not the new MSWDO Staff 7, who already has it');
    const m2 = (await store.repo(C.staffGrants).findOne({ staff_id: profile.id, tab: 'dokyu' }))!;
    assert.deepEqual(m2.subs, MSWDO_SUBS);
    // The ruling reads the vendored role, which since BE-18 (owner, 18 Nov 2026) gives MSWDO staff Approve as well.
    assert.deepEqual(m2.items, {
      Indigency: ['View'],
      'Live Birth copy': ['View', 'Process', 'Approve', 'Release'],
      'Death Certificate copy': ['View', 'Process', 'Approve', 'Release'],
    });
    const head = (await store.repo(C.staffGrants).findOne({ staff_id: headProfile.id, tab: 'dokyu' }))!;
    assert.deepEqual(head.items, {
      'Live Birth copy': ['View', 'Process', 'Approve', 'Release'],
      'Death Certificate copy': ['View', 'Process', 'Approve', 'Release'],
    });
    const stored = (await store.repo(C.roles).findOne({ key: 'mswdo' }))!;
    assert.deepEqual(stored.grant, roleByKey('mswdo')!.grant, 'the edited role now matches the vendored one again');
    assert.deepEqual(await store.repo(C.staffGrants).all({ staff_id: tawad.id }), tawadBefore, 'another role is untouched');
    const audits = (await store.repo(C.auditLog).all()).filter(
      (a) => a.actor_name === 'system' && (a.action.endsWith('.ruling') || a.action === `settings.${rulingSetting(RULING)}.apply`),
    );
    // One row per person and role changed. The boot wrote none: it ran before the demo staff were seeded (already with it).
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
    assert.equal(audits.filter((a) => a.action.startsWith('settings.')).length, 2, 'the boot run and this one');

    // Once per environment: access taken away afterwards stays taken away.
    await store.repo(C.staffGrants).update(m2.id, { items: { Indigency: ['View'] } });
    assert.ok((await applyRoleRulings(store, clock)).every((r) => r === null));
    assert.deepEqual((await store.repo(C.staffGrants).require(m2.id)).items, { Indigency: ['View'] });
  });
});
