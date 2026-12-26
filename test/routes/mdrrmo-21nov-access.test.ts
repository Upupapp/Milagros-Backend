// Owner rulings of 21 Nov 2026: (1) the MDRRMO head gets Sakuna > Damage & needs (View, Validate assessment, Consolidate
// assessments, Export reports), with every office for damage assessments, so the head's disaster figures, Affected people
// and SitReps carry the damage; (2) "all of the mdrrmo should be able to edit the hotlines": every MDRRMO role holder gets a
// whole-LGU Coordination directory scope unless one is already set. Sample staff, synthetic contacts and assessments only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { PEOPLE } from '../../src/modules/access/portal/people.ts';
import { roleByKey } from '../../src/modules/access/portal/roles.ts';
import { ROLE_RULINGS, applyRoleRulings, rulingSetting } from '../../src/modules/access/role-rulings.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';
import { damageFixture } from '../damage-fixtures.ts';
import { withoutSeededHotlines } from '../coordination-fixtures.ts';

const DAMAGE = ROLE_RULINGS.find((r) => r.id === 'mdrrmo_head_damage_needs')!;
const DIRECTORY = ROLE_RULINGS.find((r) => r.id === 'mdrrmo_directory_scope')!;
const HEAD_DAMAGE = ['View', 'Validate assessment', 'Consolidate assessments', 'Export reports'];
const LGU = { lgu: true, office_ids: [], barangay_ids: [], event_ids: [], centre_ids: [] };
const scopeOf = (r: { lgu: boolean; office_ids: string[]; barangay_ids: string[]; event_ids: string[]; centre_ids: string[] } | null) =>
  r && { lgu: r.lgu, office_ids: r.office_ids, barangay_ids: r.barangay_ids, event_ids: r.event_ids, centre_ids: r.centre_ids };

describe('Owner rulings of 21 Nov 2026: the MDRRMO head reads damage; the whole MDRRMO edits the hotlines', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  const clock = new ManualClock('2026-11-21T01:00:00.000Z');
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
  });
  afterEach(() => app.close());

  it("the vendored roles and sample people hold Damage & needs (since 15 Dec 2026 with field work; validating and consolidating stay the head's); the rulings name only that", () => {
    const head = roleByKey('mdrrmo')!.grant['sakuna']!,
      worker = roleByKey('mdrrmo-staff')!.grant['sakuna']!;
    assert.ok(head.subs.includes('damage-and-needs') && worker.subs.includes('damage-and-needs'));
    for (const a of HEAD_DAMAGE) assert.ok(head.items['Damage & needs']!.includes(a), a);
    assert.deepEqual(worker.items['Damage & needs'], ['View', 'Edit assessment', 'Submit assessment', 'Export reports']);
    assert.deepEqual(PEOPLE.find((p) => p.id === 'mdrrmo-head')!.tabs, roleByKey('mdrrmo')!.grant);
    assert.deepEqual(PEOPLE.find((p) => p.id === 'mdrrmo1')!.tabs, roleByKey('mdrrmo-staff')!.grant);
    assert.deepEqual(DAMAGE.adds, { mdrrmo: { sakuna: { subs: ['damage-and-needs'], items: { 'Damage & needs': HEAD_DAMAGE } } } });
    assert.deepEqual(DAMAGE.offices, { key: 'mdrrmo', kinds: ['damage'] });
    // The directory ruling changes no grant (Publish and Revoke stay the head's), only the scope.
    assert.deepEqual(DIRECTORY.adds, { mdrrmo: {}, 'mdrrmo-staff': {} });
    assert.deepEqual(DIRECTORY.offices, { key: 'mdrrmo', kinds: ['directory'] });
    // Nobody else gains Damage & needs actions from a ruling, but the barangay hall for its own first report (26 Dec 2026).
    for (const r of ROLE_RULINGS)
      for (const [role, add] of Object.entries(r.adds))
        if (add['sakuna']?.items['Damage & needs'])
          assert.ok(
            [
              'mdrrmo',
              'mdrrmo-staff',
              ...(r.id === 'barangay_first_damage_report' ? ['punong-barangay', 'barangay-secretary'] : []),
            ].includes(role),
            r.id,
          );
  });

  it("the demo MDRRMO head reads a disaster's damage figures and Affected people, whichever office filed the assessment; the staff read the figures", async () => {
    const store = app.deps.store;
    const offices = await store.repo(C.offices).find({});
    assert.deepEqual(
      [...(await store.repo(C.damageAccess).findOne({ person_id: 'mdrrmo-head' }))!.office_ids].sort(),
      offices.map((o) => o.id).sort(),
      'the seed gives the head every office for damage',
    );
    assert.deepEqual(
      [...(await store.repo(C.damageAccess).findOne({ person_id: 'mdrrmo1' }))!.office_ids].sort(),
      offices.map((o) => o.id).sort(),
      'since 15 Dec 2026 the staff get every office for damage too',
    );
    const sa = bearer(await signIn(app, staff('sa')));
    const f = await damageFixture(app, sa, 'validated', { families: 3, people: 12 });
    const head = bearer(await signIn(app, staff('mdrrmo-head'))),
      worker = bearer(await signIn(app, staff('mdrrmo1')));
    const one = await call('GET', `/staff/disasters/${f.event.id}`, head);
    assert.equal(one.statusCode, 200, one.body);
    assert.equal(one.json().figures.damage.families, 3);
    assert.equal(one.json().figures.damage.validated, 1);
    const list = await call('GET', '/staff/disasters', head);
    assert.equal(
      list.json().items.find((i: { disaster: { id: string } }) => i.disaster.id === f.event.id).figures.damage.families,
      3,
      'the disaster card carries families affected',
    );
    const aff = await call('GET', `/staff/disasters/${f.event.id}/affected`, head);
    assert.equal(aff.statusCode, 200, aff.body);
    assert.equal(aff.json().coverage.families_reported, 3);
    const sitrep = await call('POST', `/staff/disasters/${f.event.id}/sitreps`, head, { client_uuid: randomUUID() });
    assert.equal(sitrep.statusCode, 201, sitrep.body);
    assert.equal(sitrep.json().content.damage.families, 3);
    assert.notEqual(sitrep.json().content.affected, null);
    // Since 15 Dec 2026 the staff open Damage & needs and read the figures and Affected people.
    assert.equal((await call('GET', `/staff/disasters/${f.event.id}`, worker)).json().figures.damage.families, 3);
    assert.equal((await call('GET', `/staff/disasters/${f.event.id}/affected`, worker)).statusCode, 200);
    // Since 15 Dec 2026 the head also writes an assessment (field work).
    const draft = await call('POST', '/staff/damage-assessments', head, {
      client_uuid: randomUUID(),
      event_id: f.event.id,
      barangay_id: f.barangay.id,
      office_id: f.office.id,
      data: f.b.assessment.data,
    });
    assert.notEqual(draft.statusCode, 403, draft.body);
  });

  it('MDRRMO staff create and edit a hotline contact with no Super Admin step, and still cannot publish it', async () => {
    await withoutSeededHotlines(app);
    const store = app.deps.store;
    for (const id of ['mdrrmo-head', 'mdrrmo1'])
      assert.deepEqual(scopeOf(await store.repo(C.directoryAccess).findOne({ person_id: id })), LGU, `${id}: the seed gives the whole LGU`);
    const worker = bearer(await signIn(app, staff('mdrrmo1')));
    const ctx = await call('GET', '/staff/coordination-context', worker);
    assert.equal(ctx.statusCode, 200, ctx.body);
    assert.deepEqual(ctx.json().scope, LGU, 'the context reports the stored scope');
    const office = (await store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    const at = clock.now().toISOString(),
      until = new Date(clock.now().getTime() + 3_600_000).toISOString();
    const data = {
      name: 'Sample MDRRMO desk',
      organization: 'Sample office only',
      group: 'MDRRMO',
      office_id: office.id,
      barangay_ids: [],
      event_ids: [],
      centre_ids: [],
      phone: '+999000777001',
      website: null,
      visibility: 'public',
      public_location: 'Sample public location',
      private_location: '',
      public_source_label: 'Sample public source',
      source_evidence: 'Sample private evidence',
      source_checked_at: at,
      source_expires_at: until,
      fallback: 'Sample fallback; call 911',
      private_note: '',
    };
    const made = await call('POST', '/staff/coordination-contacts', worker, { client_uuid: randomUUID(), data });
    assert.equal(made.statusCode, 200, made.body);
    const id = made.json().entity_id as string;
    const edited = await call('PATCH', `/staff/coordination-contacts/${id}`, worker, {
      client_uuid: randomUUID(),
      expected_version: made.json().version,
      data: { ...data, name: 'Sample MDRRMO desk (edited)' },
    });
    assert.equal(edited.statusCode, 200, edited.body);
    const listed = await call('GET', '/staff/coordination-contacts', worker);
    assert.ok(
      listed
        .json()
        .items.some(
          (c: { id: string; state: { data: { name: string } } }) => c.id === id && c.state.data.name === 'Sample MDRRMO desk (edited)',
        ),
    );
    const verified = await call('POST', `/staff/coordination-contacts/${id}/verify`, worker, {
      client_uuid: randomUUID(),
      expected_version: edited.json().version,
      attested: true,
      checked_at: at,
      expires_at: until,
      evidence: 'Sample staff attestation',
    });
    assert.equal(verified.statusCode, 200, verified.body);
    const publish = await call('POST', `/staff/coordination-contacts/${id}/publish`, worker, {
      client_uuid: randomUUID(),
      expected_version: verified.json().version,
    });
    assert.equal(publish.statusCode, 403, publish.body);
    assert.equal(publish.json().error.code, 'MISSING_ACTION');
    const head = bearer(await signIn(app, staff('mdrrmo-head')));
    assert.equal(
      (
        await call('POST', `/staff/coordination-contacts/${id}/publish`, head, {
          client_uuid: randomUUID(),
          expected_version: verified.json().version,
        })
      ).statusCode,
      200,
      'the head publishes',
    );
  });

  it('existing holders are brought up once (audited); a directory scope a Super Admin set is kept; giving the role later assigns it too', async () => {
    const store = app.deps.store;
    const sa = bearer(await signIn(app, staff('sa')));
    const offices = await store.repo(C.offices).find({});
    const mdrrmo = offices.find((o) => o.key === 'mdrrmo')!,
      other = offices.find((o) => o.key !== 'mdrrmo')!;
    // Before the rulings: the head without Damage & needs and with no damage or directory rows; MDRRMO Staff 1 with a narrower
    // directory scope a Super Admin set.
    const hp = (await store.repo(C.staffProfiles).findOne({ person_id: 'mdrrmo-head' }))!;
    const row = (await store.repo(C.staffGrants).findOne({ staff_id: hp.id, tab: 'sakuna' }))!;
    const items = { ...row.items };
    delete items['Damage & needs'];
    await store.repo(C.staffGrants).update(row.id, { subs: row.subs.filter((s) => s !== 'damage-and-needs'), items });
    await store.repo(C.damageAccess).delete((await store.repo(C.damageAccess).findOne({ person_id: 'mdrrmo-head' }))!.id);
    for (const id of ['mdrrmo-head', 'mdrrmo1'])
      await store.repo(C.directoryAccess).delete((await store.repo(C.directoryAccess).findOne({ person_id: id }))!.id);
    const narrow = { lgu: false, office_ids: [mdrrmo.id], barangay_ids: [], event_ids: [], centre_ids: [] };
    const put = await call('PUT', '/staff/coordination-access/mdrrmo1', sa, { ...narrow, expected_version: 0 });
    assert.equal(put.statusCode, 200, put.body);
    await store.repo(C.damageAccess).insert({ person_id: 'mdrrmo-head', office_ids: [other.id] });
    for (const r of [DAMAGE, DIRECTORY])
      await store.repo(C.systemSettings).delete((await store.repo(C.systemSettings).findOne({ key: rulingSetting(r) }))!.id);

    const out = await applyRoleRulings(store, clock);
    const dmg = out.find((r) => r?.id === DAMAGE.id)!,
      dir = out.find((r) => r?.id === DIRECTORY.id)!;
    assert.deepEqual(dmg.holders, ['mdrrmo-head']);
    assert.deepEqual(dmg.offices, ['mdrrmo-head']);
    assert.deepEqual(dir.holders, [], 'no grant changes');
    assert.deepEqual(dir.offices, ['mdrrmo-head'], 'only the head had no scope row');
    const g = (await store.repo(C.staffGrants).findOne({ staff_id: hp.id, tab: 'sakuna' }))!;
    assert.deepEqual(g.items['Damage & needs'], HEAD_DAMAGE);
    assert.deepEqual(
      [...(await store.repo(C.damageAccess).findOne({ person_id: 'mdrrmo-head' }))!.office_ids].sort(),
      offices.map((o) => o.id).sort(),
      'the office already there stays, the rest are added',
    );
    assert.deepEqual(scopeOf(await store.repo(C.directoryAccess).findOne({ person_id: 'mdrrmo-head' })), LGU);
    assert.deepEqual(
      scopeOf(await store.repo(C.directoryAccess).findOne({ person_id: 'mdrrmo1' })),
      narrow,
      "the Super Admin's scope is kept",
    );
    const audit = await store.repo(C.auditLog).all();
    assert.ok(audit.some((a) => a.action === 'damage.office_access.ruling' && a.entity_id === 'mdrrmo-head'));
    assert.ok(
      audit.some(
        (a) => a.action === 'coordination.scope_assign.ruling' && a.entity_id === 'mdrrmo-head' && a.entity === 'coordination_access',
      ),
    );
    assert.ok(!audit.some((a) => a.action === 'coordination.scope_assign.ruling' && a.entity_id === 'mdrrmo1'));
    const again = await applyRoleRulings(store, clock);
    assert.equal(
      again.find((r) => r?.id === DAMAGE.id),
      undefined,
      'applied once per environment',
    );
    assert.equal(
      again.find((r) => r?.id === DIRECTORY.id),
      undefined,
    );

    // Giving the role now: a new MDRRMO staff member gets the whole-LGU scope and (since 15 Dec 2026) every damage office, a new head both; an existing
    // scope is kept; another office's role gets neither.
    const mk = async (name: string, email: string, role: string) => {
      const made = await call('POST', '/staff/users', sa, { name, email });
      assert.equal(made.statusCode, 201, made.body);
      const id = made.json().person.id as string;
      return { id, apply: () => call('POST', `/staff/users/${id}/apply-role`, sa, { role_key: role }) };
    };
    const s9 = await mk('MDRRMO Staff 9', 'mdrrmo9@milagros-admin.test', 'mdrrmo-staff');
    assert.equal((await s9.apply()).statusCode, 200);
    assert.deepEqual(scopeOf(await store.repo(C.directoryAccess).findOne({ person_id: s9.id })), LGU);
    assert.equal((await store.repo(C.damageAccess).findOne({ person_id: s9.id }))!.office_ids.length, offices.length);
    const h9 = await mk('MDRRMO Head 9', 'mdrrmohead9@milagros-admin.test', 'mdrrmo');
    assert.equal((await call('PUT', `/staff/coordination-access/${h9.id}`, sa, { ...narrow, expected_version: 0 })).statusCode, 200);
    assert.equal((await h9.apply()).statusCode, 200);
    assert.deepEqual(
      scopeOf(await store.repo(C.directoryAccess).findOne({ person_id: h9.id })),
      narrow,
      'an explicit scope is never overwritten',
    );
    assert.equal((await store.repo(C.damageAccess).findOne({ person_id: h9.id }))!.office_ids.length, offices.length);
    const applied = (await store.repo(C.auditLog).all()).find((a) => a.entity_id === h9.id && a.action === 'staff_user.role.apply')!;
    assert.ok((applied.after as { office_access: Array<{ kind: string }> }).office_access.some((c) => c.kind === 'damage'));
    const x9 = await mk('Health Office Staff 9', 'health9@milagros-admin.test', 'health-staff');
    assert.equal((await x9.apply()).statusCode, 200);
    assert.equal(await store.repo(C.directoryAccess).findOne({ person_id: x9.id }), null, "another office's role gets no directory scope");
    assert.equal(await store.repo(C.damageAccess).findOne({ person_id: x9.id }), null);
  });
});
