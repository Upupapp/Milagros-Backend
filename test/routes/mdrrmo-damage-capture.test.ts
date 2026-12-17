// Owner, 17 Dec 2026: "staff create and send, head validates and can do everything the staff can" (Sakuna > Damage & needs).
// The ruling mdrrmo_staff_damage_capture is the backend's own (the vendored role list does not carry it), so a new setup, a
// restart, the sample people and someone given the role later must all get it. Sample staff and synthetic records only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { PDFDocument } from 'pdf-lib';
import { C } from '../../src/data/collections.ts';
import { storeUpload } from '../../src/modules/files/service.ts';
import { ROLE_RULINGS, applyRoleRulings, rulingSetting } from '../../src/modules/access/role-rulings.ts';
import { seedReference } from '../../src/seed/reference.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';
import { damageFixture } from '../damage-fixtures.ts';

const RULING = ROLE_RULINGS.find((r) => r.id === 'mdrrmo_staff_damage_capture')!;
const ITEM = 'Damage & needs';
const STAFF = ['Edit assessment', 'Submit assessment', 'View'];
const HEAD = [...STAFF, 'Consolidate assessments', 'Export reports', 'Validate assessment'].sort();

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

  it('a new setup starts with it: both roles, the sample people and their offices; no other role gains it', async () => {
    const offices = await app.deps.store.repo(C.offices).find({});
    const own = offices.find((o) => o.key === 'mdrrmo')!;
    assert.deepEqual(await roleActions('mdrrmo-staff'), STAFF);
    assert.deepEqual(await roleActions('mdrrmo'), HEAD);
    assert.deepEqual(await actionsOf('mdrrmo1'), STAFF);
    assert.deepEqual(await actionsOf('mdrrmo-head'), HEAD);
    assert.deepEqual(await officesOf('mdrrmo1'), [own.id], 'the staff get their own office only');
    assert.equal((await officesOf('mdrrmo-head'))!.length, offices.length);
    for (const r of await app.deps.store.repo(C.roles).all())
      if (!r.key.startsWith('mdrrmo')) assert.ok(!r.grant['sakuna']?.items[ITEM]?.includes('Edit assessment'), r.key);
  });

  it('staff record and send but cannot validate; the head validates what they sent, and can record and send too', async () => {
    const store = app.deps.store;
    const sa = bearer(await signIn(app, staff('sa'))),
      worker = bearer(await signIn(app, staff('mdrrmo1'))),
      head = bearer(await signIn(app, staff('mdrrmo-head')));
    const f = await damageFixture(app, sa, 'draft');
    const own = (await store.repo(C.offices).findOne({ key: 'mdrrmo' }))!,
      other = (await store.repo(C.offices).find({})).find((o) => o.key !== 'mdrrmo')!;
    const places = (await store.repo(C.barangays).find({})).filter((b) => b.id !== f.barangay.id);
    const record = async (person: string, as: Record<string, string>, barangay_id: string, office_id = own.id) => {
      const p = (await store.repo(C.staffProfiles).findOne({ person_id: person }))!;
      const user = (await store.repo(C.users).get(p.user_id))!;
      const pdf = await PDFDocument.create();
      pdf.addPage([100, 100]);
      const file = await storeUpload(app.deps, { user, account: null }, 'damage_evidence', Buffer.from(await pdf.save()), 'synthetic.pdf');
      return call('POST', '/staff/damage-assessments', as, {
        client_uuid: randomUUID(),
        event_id: f.event.id,
        barangay_id,
        office_id,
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
    const elsewhere = await record('mdrrmo1', worker, places[1]!.id, other.id);
    assert.equal(elsewhere.statusCode, 403, 'another office is outside the staff member’s offices');

    const validated = await validate(head, sent.json());
    assert.equal(validated.statusCode, 200, validated.body);
    assert.equal(validated.json().assessment.status, 'validated');
    const mine = await record('mdrrmo-head', head, places[1]!.id);
    assert.equal(mine.statusCode, 201, mine.body);
    assert.equal((await send(head, mine.json())).statusCode, 200);
  });

  it('a restart keeps it, existing holders are brought up once, and someone given the staff role later gets the role and office', async () => {
    const store = app.deps.store,
      clock = app.deps.clock;
    const own = (await store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    await seedReference(store);
    assert.deepEqual(await roleActions('mdrrmo-staff'), STAFF, 'the reference seed does not take it back');
    assert.deepEqual(await roleActions('mdrrmo'), HEAD);

    // An environment from before the ruling: the staff member without Damage & needs and with no damage office.
    const p = (await store.repo(C.staffProfiles).findOne({ person_id: 'mdrrmo1' }))!;
    const row = (await store.repo(C.staffGrants).findOne({ staff_id: p.id, tab: 'sakuna' }))!;
    const items = { ...row.items };
    delete items[ITEM];
    await store.repo(C.staffGrants).update(row.id, { subs: row.subs.filter((s) => s !== 'damage-and-needs'), items });
    await store.repo(C.damageAccess).delete((await store.repo(C.damageAccess).findOne({ person_id: 'mdrrmo1' }))!.id);
    const setting = (await store.repo(C.systemSettings).findOne({ key: rulingSetting(RULING) }))!;
    await store.repo(C.systemSettings).delete(setting.id);
    const out = (await applyRoleRulings(store, clock)).find((r) => r?.id === RULING.id)!;
    assert.deepEqual(out.holders, ['mdrrmo1']);
    assert.deepEqual(out.offices, ['mdrrmo1']);
    assert.deepEqual(await actionsOf('mdrrmo1'), STAFF);
    assert.deepEqual(await officesOf('mdrrmo1'), [own.id]);
    assert.ok(!(await applyRoleRulings(store, clock)).some(Boolean), 'applied once per environment');

    const sa = bearer(await signIn(app, staff('sa')));
    const made = await call('POST', '/staff/users', sa, { name: 'MDRRMO Staff 9', email: 'mdrrmo9@milagros-admin.test' });
    assert.equal(made.statusCode, 201, made.body);
    const id = made.json().person.id as string;
    const applied = await call('POST', `/staff/users/${id}/apply-role`, sa, { role_key: 'mdrrmo-staff' });
    assert.equal(applied.statusCode, 200, applied.body);
    assert.deepEqual(await actionsOf(id), STAFF);
    assert.deepEqual(await officesOf(id), [own.id]);
  });
});
