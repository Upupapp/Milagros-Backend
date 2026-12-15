// BE-14 / QA-04 H1/H3/H4/H5, proposed 17 Nov 2026 and approved by the owner, 19 Nov 2026: the MDRRMO roles (portal a446300, FE-22) work the
// incident reports the app files and compose advisories; existing holders get the access and the MDRRMO's own office once.
// Synthetic reports, sample staff and demo residents only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { PEOPLE } from '../../src/modules/access/portal/people.ts';
import { roleByKey } from '../../src/modules/access/portal/roles.ts';
import { ROLE_RULINGS, applyRoleRulings, rulingSetting } from '../../src/modules/access/role-rulings.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';
import { commandData } from '../command-fixtures.ts';
import { alertFixture } from '../alert-fixtures.ts';

const RULING = ROLE_RULINGS.find((r) => r.id === 'mdrrmo_incident_response_advisories')!;
const NEW_SUBS = ['command-and-response', 'coordination-directory', 'centre-profiles', 'centre-readiness'];
const STAFF_LACKS = [
  'Close',
  'Publish',
  'Approve advisory',
  'Send advisory',
  'Publish coordination contacts',
  'Revoke coordination contacts',
  'Share centre profiles',
  'Approve centre readiness',
];

describe('BE-14 (approved 19 Nov 2026): MDRRMO roles cover incident response and advisories', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  const clock = new ManualClock('2026-11-17T01:00:00.000Z');
  let sa: H, head: H, mdrrmoStaff: H, perlita: H;
  let mdrrmo: { id: string };

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    head = bearer(await signIn(app, staff('mdrrmo-head')));
    mdrrmoStaff = bearer(await signIn(app, staff('mdrrmo1')));
    perlita = bearer(await signIn(app, PERLITA));
    mdrrmo = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
  });
  after(() => app.close());

  it('the vendored roles add Command & response, the advisory actions and the backend Sakuna sub functions; staff lack the deciding actions', () => {
    const h = roleByKey('mdrrmo')!.grant['sakuna']!;
    const s = roleByKey('mdrrmo-staff')!.grant['sakuna']!;
    for (const sub of NEW_SUBS) assert.ok(h.subs.includes(sub) && s.subs.includes(sub), sub);
    assert.deepEqual(h.items['Command & response'], ['View', 'Edit', 'Verify', 'Dispatch', 'Respond', 'Close']);
    assert.deepEqual(s.items['Command & response'], ['View', 'Edit', 'Verify', 'Dispatch', 'Respond']);
    assert.ok(h.items['Advisories & alerts']!.includes('Approve advisory') && h.items['Advisories & alerts']!.includes('Send advisory'));
    for (const a of STAFF_LACKS) assert.ok(!Object.values(s.items).flat().includes(a), a);
    // The portal's samples hold exactly the roles.
    assert.deepEqual(PEOPLE.find((p) => p.id === 'mdrrmo-head')!.tabs, roleByKey('mdrrmo')!.grant);
    assert.deepEqual(PEOPLE.find((p) => p.id === 'mdrrmo1')!.tabs, roleByKey('mdrrmo-staff')!.grant);
    // The ruling adds only the proposal's part of the role.
    assert.deepEqual(Object.keys(RULING.adds).sort(), ['mdrrmo', 'mdrrmo-staff']);
    assert.deepEqual(RULING.adds['mdrrmo']!['sakuna']!.subs, NEW_SUBS);
    assert.ok(!('Hotlines' in RULING.adds['mdrrmo']!['sakuna']!.items));
  });

  it('H1: the demo MDRRMO staff see and triage the report a resident files in the app', async () => {
    const filed = await call('POST', '/citizen/command-reports', perlita, {
      client_uuid: randomUUID(),
      event_id: null,
      data: commandData(),
    });
    assert.equal(filed.statusCode, 201, filed.body);
    const list = await call('GET', '/staff/command-incidents', mdrrmoStaff);
    assert.equal(list.statusCode, 200, list.body);
    assert.ok(
      list.json().items.some((i: { id: string }) => i.id === filed.json().id),
      'the MDRRMO queue lists it',
    );
    const one = await call('GET', `/staff/command-incidents/${filed.json().id}`, head);
    assert.equal(one.statusCode, 200, one.body);
    assert.equal((await call('GET', '/staff/alert-advisories', head)).json().withheld_reason, null);
  });

  it('H3: the MDRRMO head composes an advisory for the MDRRMO office; its staff cannot approve one', async () => {
    const f = await alertFixture(app, sa, 'Draft', true);
    const created = await call('POST', '/staff/alert-advisories', head, {
      client_uuid: randomUUID(),
      content: { ...f.content, title: 'Sample MDRRMO advisory draft' },
    });
    assert.equal(created.statusCode, 201, created.body);
    const approve = await call('POST', `/staff/alert-advisories/${created.json().advisory.id}/approve`, mdrrmoStaff, {
      client_uuid: randomUUID(),
      expected_version: created.json().advisory.version,
      checks: { audience: true, action: true, equivalence: true },
      source: 'Synthetic',
    });
    assert.equal(approve.statusCode, 403, approve.body);
  });

  it('giving the MDRRMO role assigns the MDRRMO office for advisories and Command & response (added, audited)', async () => {
    const made = await call('POST', '/staff/users', sa, { name: 'MDRRMO Staff 9', email: 'mdrrmo9@milagros-admin.test' });
    assert.equal(made.statusCode, 201, made.body);
    const id = made.json().person.id as string;
    const applied = await call('POST', `/staff/users/${id}/apply-role`, sa, { role_key: 'mdrrmo-staff' });
    assert.equal(applied.statusCode, 200, applied.body);
    const h = bearer(await signIn(app, 'mdrrmo9@milagros-admin.test'));
    assert.equal((await call('GET', '/staff/alert-advisories', h)).json().withheld_reason, null);
    assert.deepEqual((await app.deps.store.repo(C.commandAccess).findOne({ person_id: id }))!.office_ids, [mdrrmo.id]);
    assert.deepEqual((await app.deps.store.repo(C.alertAccess).findOne({ person_id: id }))!.office_ids, [mdrrmo.id]);
    const q = await call('GET', '/staff/command-incidents', h);
    assert.equal(q.statusCode, 200, q.body);
    const audit = (await app.deps.store.repo(C.auditLog).all()).find((a) => a.entity_id === id && a.action === 'staff_user.role.apply')!;
    assert.deepEqual(
      (audit.after as { office_access: Array<{ kind: string }> }).office_access.map((c) => c.kind),
      ['alert', 'command', 'evacuation', 'directory', 'damage', 'report', 'relief'],
      'in the one audit row of the write (BE-22 adds Evacuee monitoring; owner, 21 Nov 2026, the directory scope; 15 Dec 2026, damage, reports and relief)',
    );
    // Another role gives no office.
    const other = await call('POST', '/staff/users', sa, { name: 'Health Office Staff 9', email: 'health9@milagros-admin.test' });
    assert.equal(
      (await call('POST', `/staff/users/${other.json().person.id}/apply-role`, sa, { role_key: 'health-staff' })).statusCode,
      200,
    );
    assert.equal(await app.deps.store.repo(C.alertAccess).findOne({ person_id: other.json().person.id }), null);
  });

  it('existing holders: once per environment they get the added access and the MDRRMO office (additive, audited); a turned-off account gets no office', async () => {
    const store = app.deps.store;
    const oldSakuna = (key: string) => {
      const g = structuredClone(roleByKey(key)!.grant['sakuna']!);
      g.subs = g.subs.filter((s) => !NEW_SUBS.includes(s));
      for (const i of ['Command & response', 'Coordination directory', 'Centre profiles', 'Centre readiness']) delete g.items[i];
      g.items['Advisories & alerts'] = g.items['Advisories & alerts']!.filter((a) => ['View', 'Respond', 'Publish'].includes(a));
      return g;
    };
    // The environment before the proposal: the two demo holders with the old Sakuna grant and no office rows, one of them
    // with an unrelated office already; a turned-off holder; no setting row.
    for (const id of ['mdrrmo-head', 'mdrrmo1']) {
      const p = (await store.repo(C.staffProfiles).findOne({ person_id: id }))!;
      const row = (await store.repo(C.staffGrants).findOne({ staff_id: p.id, tab: 'sakuna' }))!;
      await store.repo(C.staffGrants).update(row.id, { ...oldSakuna(p.role_key!) });
      for (const repo of [store.repo(C.alertAccess), store.repo(C.commandAccess)]) {
        const acl = await repo.findOne({ person_id: id });
        if (acl) await repo.delete(acl.id);
      }
    }
    const other = (await store.repo(C.offices).find({ limit: 30 })).find((o) => o.id !== mdrrmo.id)!;
    await store.repo(C.alertAccess).insert({ person_id: 'mdrrmo1', office_ids: [other.id] });
    const off = await call('POST', '/staff/users', sa, { name: 'MDRRMO Staff 8', email: 'mdrrmo8@milagros-admin.test' });
    const offId = off.json().person.id as string;
    const offProfile = (await store.repo(C.staffProfiles).findOne({ person_id: offId }))!;
    await store.repo(C.users).update(offProfile.user_id, { disabled_at: clock.now().toISOString() });
    assert.equal((await call('POST', `/staff/users/${offId}/apply-role`, sa, { role_key: 'mdrrmo-staff' })).statusCode, 200);
    assert.equal(await store.repo(C.alertAccess).findOne({ person_id: offId }), null, 'a turned-off account is given no office');
    const setting = (await store.repo(C.systemSettings).findOne({ key: rulingSetting(RULING) }))!;
    assert.ok(setting, 'the boot ran it already');
    await store.repo(C.systemSettings).delete(setting.id);

    const out = (await applyRoleRulings(store, clock)).find((r) => r?.id === RULING.id)!;
    assert.deepEqual(out.holders.sort(), ['mdrrmo-head', 'mdrrmo1'], 'not the holders who already have it');
    assert.ok(out.offices.includes('mdrrmo-head') && out.offices.includes('mdrrmo1'));
    assert.ok(!out.offices.includes(offId), 'a turned-off account is given no office');
    for (const id of ['mdrrmo-head', 'mdrrmo1']) {
      const p = (await store.repo(C.staffProfiles).findOne({ person_id: id }))!;
      const g = (await store.repo(C.staffGrants).findOne({ staff_id: p.id, tab: 'sakuna' }))!;
      // Sub functions compared as a set: a ruling appends what it adds (BE-22's Evacuee monitoring sits where it was).
      const role = roleByKey(p.role_key!)!.grant['sakuna']!;
      assert.deepEqual(
        { subs: [...g.subs].sort(), items: g.items },
        { subs: [...role.subs].sort(), items: role.items },
        `${id} now holds the role's Sakuna access`,
      );
      assert.ok((await store.repo(C.commandAccess).findOne({ person_id: id }))!.office_ids.includes(mdrrmo.id));
    }
    assert.deepEqual(
      (await store.repo(C.alertAccess).findOne({ person_id: 'mdrrmo1' }))!.office_ids,
      [other.id, mdrrmo.id].sort(),
      'added, the other office kept',
    );
    assert.equal(await store.repo(C.alertAccess).findOne({ person_id: offId }), null);
    const audits = (await store.repo(C.auditLog).all()).filter((a) => a.actor_name === 'system');
    assert.deepEqual(
      audits
        .filter((a) => a.action === 'staff_user.grants.ruling' && !!a.entity_id?.startsWith('mdrrmo'))
        .map((a) => a.entity_id)
        .sort(),
      ['mdrrmo-head', 'mdrrmo1'],
    );
    for (const kind of ['alert', 'command']) {
      const ids = audits.filter((a) => a.action === `${kind}.office_access.ruling`).map((a) => a.entity_id);
      assert.ok(ids.includes('mdrrmo-head') && ids.includes('mdrrmo1'), kind);
      assert.ok(!ids.includes(offId), `${kind}: not the turned-off account`);
      assert.equal(new Set(ids).size, ids.length, `${kind}: one row per person`);
    }

    // Once per environment: an office taken away afterwards stays taken away.
    const acl = (await store.repo(C.alertAccess).findOne({ person_id: 'mdrrmo-head' }))!;
    await store.repo(C.alertAccess).update(acl.id, { office_ids: [] });
    assert.ok((await applyRoleRulings(store, clock)).every((r) => r === null));
    assert.deepEqual((await store.repo(C.alertAccess).require(acl.id)).office_ids, []);
  });
});
