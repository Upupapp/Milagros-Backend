// Owner, 17 Dec 2026: "staff create and send, head validates and can do everything the staff can" (Sakuna > Damage & needs).
// With the owner's wider rule of 15 Dec 2026 ("MDRRMO should have full access of sakuna features": the head everything, the staff
// all but the deciding actions). A new setup, a restart, the sample people, someone given the role later and staging, where the
// narrower rule was applied first, must all get it. Sample staff and synthetic records only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { PDFDocument } from 'pdf-lib';
import { C } from '../../src/data/collections.ts';
import { storeUpload } from '../../src/modules/files/service.ts';
import { roleByKey } from '../../src/modules/access/portal/roles.ts';
import { ROLE_RULINGS, applyRoleRulings, rulingSetting } from '../../src/modules/access/role-rulings.ts';
import { seedReference } from '../../src/seed/reference.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';
import { damageFixture } from '../damage-fixtures.ts';

const FULL = ROLE_RULINGS.find((r) => r.id === 'mdrrmo_full_sakuna')!;
const CAPTURE = ROLE_RULINGS.find((r) => r.id === 'mdrrmo_staff_damage_capture')!;
const ITEM = 'Damage & needs';
const STAFF = ['Edit assessment', 'Export reports', 'Submit assessment', 'View'];
const HEAD = [...STAFF, 'Consolidate assessments', 'Validate assessment'].sort();
/** The actions that stay the head's on the pages the wider rule opened. */
const HEAD_ONLY = [
  'Validate assessment',
  'Consolidate assessments',
  'Approve relief',
  'Manage disasters',
  'Close improvements',
  'Decide administrative review',
  'Revoke administrative review',
  'Approve centre readiness',
  'Publish',
];

describe('Owner ruling of 17 Dec 2026: MDRRMO staff record and send damage assessments, the head does too and validates', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  beforeEach(async () => {
    app = await buildDemoApp();
    call = caller(app);
  });
  afterEach(() => app.close());

  const actionsOf = async (person_id: string) => {
    const p = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id }))!;
    const g = await app.deps.store.repo(C.staffGrants).findOne({ staff_id: p.id, tab: 'sakuna' });
    return [...(g?.items[ITEM] ?? [])].sort();
  };
  const roleActions = async (key: string) => {
    const role = (await app.deps.store.repo(C.roles).findOne({ key }))!;
    assert.ok(role.grant['sakuna']!.subs.includes('damage-and-needs'), key);
    return [...role.grant['sakuna']!.items[ITEM]!].sort();
  };
  const officesOf = async (person_id: string) => (await app.deps.store.repo(C.damageAccess).findOne({ person_id }))?.office_ids ?? null;

  it('a new setup starts with it: both roles, the sample people and their offices; of the others only two barangay roles send', async () => {
    const offices = await app.deps.store.repo(C.offices).find({});
    assert.deepEqual(await roleActions('mdrrmo-staff'), STAFF);
    assert.deepEqual(await roleActions('mdrrmo'), HEAD);
    assert.deepEqual(await actionsOf('mdrrmo1'), STAFF);
    assert.deepEqual(await actionsOf('mdrrmo-head'), HEAD);
    for (const id of ['mdrrmo1', 'mdrrmo-head']) assert.equal((await officesOf(id))!.length, offices.length, id);
    // 27 Dec 2026: the Punong Barangay and the Secretary send the first report too; the MDRRMO checks it.
    const barangay = ['barangay-secretary', 'punong-barangay'];
    for (const r of await app.deps.store.repo(C.roles).all()) {
      if (r.key.startsWith('mdrrmo')) continue;
      const has = r.grant['sakuna']?.items[ITEM] ?? [];
      assert.equal(has.includes('Edit assessment'), barangay.includes(r.key), r.key);
      if (barangay.includes(r.key)) assert.deepEqual([...has].sort(), ['Edit assessment', 'Submit assessment', 'View'], r.key);
    }
  });

  it('everything the staff can do, the head can; the deciding actions are the head’s only', () => {
    const head = roleByKey('mdrrmo')!.grant,
      worker = roleByKey('mdrrmo-staff')!.grant;
    for (const [tab, g] of Object.entries(worker))
      for (const [item, actions] of Object.entries(g.items))
        for (const a of actions) assert.ok(head[tab]?.items[item]?.includes(a), `${tab} › ${item} › ${a}`);
    const held = (g: typeof head) => new Set(Object.values(g['sakuna']!.items).flat());
    for (const a of HEAD_ONLY) {
      assert.ok(held(head).has(a), `the head: ${a}`);
      assert.ok(!held(worker).has(a), `not the staff: ${a}`);
    }
  });

  it('staff record and send but cannot validate; the head validates what they sent, and can record and send too', async () => {
    const store = app.deps.store;
    const sa = bearer(await signIn(app, staff('sa'))),
      worker = bearer(await signIn(app, staff('mdrrmo1'))),
      head = bearer(await signIn(app, staff('mdrrmo-head')));
    const f = await damageFixture(app, sa, 'draft');
    const own = (await store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    const places = (await store.repo(C.barangays).find({})).filter((b) => b.id !== f.barangay.id);
    const record = async (person: string, as: Record<string, string>, barangay_id: string) => {
      const p = (await store.repo(C.staffProfiles).findOne({ person_id: person }))!;
      const user = (await store.repo(C.users).get(p.user_id))!;
      const pdf = await PDFDocument.create();
      pdf.addPage([100, 100]);
      const file = await storeUpload(app.deps, { user, account: null }, 'damage_evidence', Buffer.from(await pdf.save()), 'synthetic.pdf');
      return call('POST', '/staff/damage-assessments', as, {
        client_uuid: randomUUID(),
        event_id: f.event.id,
        barangay_id,
        office_id: own.id,
        data: { ...f.b.assessment.data, evidence_ids: [file.id], families: 4 },
      });
    };
    const send = (as: Record<string, string>, b: { assessment: { id: string; version: number } }) =>
      call('POST', `/staff/damage-assessments/${b.assessment.id}/submit`, as, {
        client_uuid: randomUUID(),
        expected_version: b.assessment.version,
        source: 'Synthetic submit',
      });
    const validate = (as: Record<string, string>, b: { assessment: { id: string; version: number }; evidence_digest: string }) =>
      call('POST', `/staff/damage-assessments/${b.assessment.id}/validate`, as, {
        client_uuid: randomUUID(),
        expected_version: b.assessment.version,
        source: 'Synthetic review',
        evidence_attested: true,
        evidence_digest: b.evidence_digest,
      });

    const made = await record('mdrrmo1', worker, places[0]!.id);
    assert.equal(made.statusCode, 201, made.body);
    const sent = await send(worker, made.json());
    assert.equal(sent.statusCode, 200, sent.body);
    assert.equal(sent.json().assessment.status, 'submitted');
    const refused = await validate(worker, sent.json());
    assert.equal(refused.statusCode, 403, refused.body);
    assert.equal(refused.json().error.code, 'MISSING_ACTION');

    const validated = await validate(head, sent.json());
    assert.equal(validated.statusCode, 200, validated.body);
    assert.equal(validated.json().assessment.status, 'validated');
    const mine = await record('mdrrmo-head', head, places[1]!.id);
    assert.equal(mine.statusCode, 201, mine.body);
    assert.equal((await send(head, mine.json())).statusCode, 200);
  });

  it('a restart keeps it, and someone given the staff role later gets the role and its offices', async () => {
    const store = app.deps.store;
    await seedReference(store);
    assert.deepEqual(await roleActions('mdrrmo-staff'), STAFF, 'the reference seed does not take it back');
    assert.deepEqual(await roleActions('mdrrmo'), HEAD);
    const sa = bearer(await signIn(app, staff('sa')));
    const made = await call('POST', '/staff/users', sa, { name: 'MDRRMO Staff 9', email: 'mdrrmo9@milagros-admin.test' });
    assert.equal(made.statusCode, 201, made.body);
    const id = made.json().person.id as string;
    const applied = await call('POST', `/staff/users/${id}/apply-role`, sa, { role_key: 'mdrrmo-staff' });
    assert.equal(applied.statusCode, 200, applied.body);
    assert.deepEqual(await actionsOf(id), STAFF);
    assert.ok((await officesOf(id))!.includes((await store.repo(C.offices).findOne({ key: 'mdrrmo' }))!.id));
  });

  it('staging: the narrower rule came first, on edited roles; the next boot adds the rest once, to the roles and the people', async () => {
    const store = app.deps.store,
      clock = app.deps.clock;
    const own = (await store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    // As staging was left on 17 Dec 2026: the edited staff role and its holder with Damage & needs only, and one damage office.
    const narrow = { subs: ['damage-and-needs'], items: { [ITEM]: ['View', 'Edit assessment', 'Submit assessment'] } };
    const role = (await store.repo(C.roles).findOne({ key: 'mdrrmo-staff' }))!;
    const { sakuna: _all, ...rest } = role.grant;
    await store.repo(C.roles).update(role.id, { grant: { ...rest, sakuna: narrow }, customized_at: clock.now().toISOString() });
    const p = (await store.repo(C.staffProfiles).findOne({ person_id: 'mdrrmo1' }))!;
    const row = (await store.repo(C.staffGrants).findOne({ staff_id: p.id, tab: 'sakuna' }))!;
    await store.repo(C.staffGrants).update(row.id, narrow);
    const acl = (await store.repo(C.damageAccess).findOne({ person_id: 'mdrrmo1' }))!;
    await store.repo(C.damageAccess).update(acl.id, { office_ids: [own.id] });
    await store.repo(C.reportAccess).delete((await store.repo(C.reportAccess).findOne({ person_id: 'mdrrmo1' }))!.id);
    await store.repo(C.reliefAccess).delete((await store.repo(C.reliefAccess).findOne({ person_id: 'mdrrmo1' }))!.id);
    await store.repo(C.systemSettings).delete((await store.repo(C.systemSettings).findOne({ key: rulingSetting(FULL) }))!.id);
    assert.ok(await store.repo(C.systemSettings).findOne({ key: rulingSetting(CAPTURE) }), 'already applied there');

    await seedReference(store);
    const out = (await applyRoleRulings(store, clock)).filter((r) => r !== null);
    assert.deepEqual(
      out.map((r) => r.id),
      [FULL.id],
    );
    assert.deepEqual(out[0]!.holders, ['mdrrmo1']);
    const want = roleByKey('mdrrmo-staff')!.grant['sakuna']!;
    const sets = (g: { items: Record<string, string[]> }) =>
      Object.fromEntries(
        Object.entries(g.items)
          .map(([k, v]): [string, string[]] => [k, [...v].sort()])
          .sort(([a], [b]) => a.localeCompare(b)),
      );
    assert.deepEqual(sets((await store.repo(C.roles).findOne({ key: 'mdrrmo-staff' }))!.grant['sakuna']!), sets(want));
    assert.deepEqual(sets((await store.repo(C.staffGrants).findOne({ staff_id: p.id, tab: 'sakuna' }))!), sets(want));
    assert.equal((await officesOf('mdrrmo1'))!.length, (await store.repo(C.offices).find({})).length);
    assert.deepEqual((await store.repo(C.reportAccess).findOne({ person_id: 'mdrrmo1' }))!.office_ids, [own.id]);
    assert.deepEqual((await store.repo(C.reliefAccess).findOne({ person_id: 'mdrrmo1' }))!.office_ids, [own.id]);
    assert.ok(!(await applyRoleRulings(store, clock)).some(Boolean), 'applied once per environment');
  });
});
