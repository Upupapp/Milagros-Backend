// Sakuna step 5b (Kim, 19 Nov 2026): who a disaster affected, by sector (the families named in its validated damage
// assessments), the named farmers and fisherfolk for BFAR and DA, and the disaster's own SitReps. Demo households only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';
import { damageFixture, damageOffice } from '../damage-fixtures.ts';

describe('Sakuna step 5b: affected people by sector and the disaster SitRep', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: Record<string, string>;
  let eventId: string;
  let members: number;
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-11-19T02:00:00.000Z') });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    const store = app.deps.store;
    // A demo family, moved to Tawad (the damage fixture's barangay) for this test, with sample sector flags.
    const family = (await store.repo(C.families).find({ limit: 50 })).find((f) => f.family_name)!;
    const tawad = (await store.repo(C.barangays).findOne({ name: 'Tawad' }))!;
    await store.repo(C.families).update(family.id, { barangay_id: tawad.id, barangay: 'Tawad' }, family.version);
    const hh = (await store.repo(C.households).get(family.household_id))!;
    await store.repo(C.households).update(hh.id, { barangay_id: tawad.id }, hh.version);
    const head = (await store.repo(C.individuals).get(family.head_individual_id))!;
    await store.repo(C.individuals).update(head.id, { is_farmer: true, rsbsa_no: 'SAMPLE-RSBSA-001' }, head.version);
    const ms = await store.repo(C.familyMembers).find({ where: { family_id: family.id } });
    members = ms.length;
    if (ms[0]) await store.repo(C.familyMembers).update(ms[0].id, { is_fisherfolk: true, fishr_no: 'SAMPLE-FISHR-002' }, ms[0].version);
    const f = await damageFixture(app, sa, 'validated', { family_ids: [family.id], families: 3, people: 12 });
    eventId = f.event.id;
  });
  afterEach(() => app.close());

  it('counts everyone in the named families once, by sector, and hides 1 to 4 as "<5"', async () => {
    const r = await call('GET', `/staff/disasters/${eventId}/affected`, sa);
    assert.equal(r.statusCode, 200, r.body);
    const a = r.json();
    assert.deepEqual(a.coverage, {
      assessments_validated: 1,
      families_named: 1,
      people_named: 1 + members,
      families_reported: 3,
      people_reported: 12,
    });
    assert.equal(a.by_barangay[0].barangay, 'Tawad');
    assert.equal(a.totals.farmers, '<5');
    assert.equal(a.totals.pwd, 0);
    const named = a.farmers_fisherfolk.find((p: { rsbsa_no: string | null }) => p.rsbsa_no === 'SAMPLE-RSBSA-001');
    assert.ok(named && named.farmer && named.barangay === 'Tawad');
    if (members)
      assert.ok(
        a.farmers_fisherfolk.some(
          (p: { fishr_no: string | null; fisherfolk: boolean }) => p.fisherfolk && p.fishr_no === 'SAMPLE-FISHR-002',
        ),
      );
  });

  it('the empty family of somebody listed in another named one is not a second family (2 Jan 2027)', async () => {
    const store = app.deps.store;
    const familyOf = async (firstName: string, lastName: string, birthdate: string) => {
      const who = { firstName, lastName, birthdate, sex: 'Female', barangay: 'Tawad', classes: [] };
      const r = await call('POST', '/staff/residents', sa, who);
      assert.equal(r.statusCode, 201, r.body);
      return (await store.repo(C.families).findOne({ owner_account_id: r.json().id }))!;
    };
    const lived = await familyOf('Juana', 'Kamias', '1980-03-04');
    const own = await familyOf('Ana', 'Molina', '1984-06-02');
    await store.repo(C.individuals).update(own.head_individual_id, { is_farmer: true, rsbsa_no: 'SAMPLE-RSBSA-009' });
    const linked = await call('POST', `/staff/households/${lived.household_id}/members`, sa, {
      full_name: 'Ana Molina',
      relationship_to_head: 'Sibling',
      birthdate: '1984-06-02',
      linked_account_id: own.owner_account_id,
    });
    assert.equal(linked.statusCode, 201, linked.body);
    const named = async (family_ids: string[]) => {
      const f = await damageFixture(app, sa, 'validated', { family_ids, families: family_ids.length, people: 2 });
      const r = await call('GET', `/staff/disasters/${f.event.id}/affected`, sa);
      assert.equal(r.statusCode, 200, r.body);
      const a = r.json();
      const farmers = a.farmers_fisherfolk.map((p: { name: string; rsbsa_no: string | null }) => [p.name, p.rsbsa_no]);
      return [a.coverage.families_named, a.coverage.people_named, a.by_barangay[0].families, farmers];
    };
    // She counts once, in the family she lives with, and what her own record says of her is kept.
    const ana = [['Ana Molina', 'SAMPLE-RSBSA-009']];
    assert.deepEqual(await named([lived.id, own.id]), [1, 2, 1, ana]);
    assert.deepEqual(await named([own.id, lived.id]), [1, 2, 1, ana]);
    assert.deepEqual(await named([own.id]), [1, 1, 1, ana], 'named alone, her family is the one that was affected');
  });

  it('keeps names to municipal staff who consolidate or manage disasters; exports and logs a names download', async () => {
    const viewer = bearer(await signIn(app, staff('viewer')));
    const g = await call('PUT', '/staff/users/viewer/grants', sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['damage-and-needs'], items: { 'Damage & needs': ['View'] } } },
    });
    assert.equal(g.statusCode, 200, g.body);
    const office = await damageOffice(app);
    const old = await app.deps.store.repo(C.damageAccess).findOne({ person_id: 'viewer' });
    assert.equal(
      (await call('PUT', '/staff/damage-office-access/viewer', sa, { expected_version: old?.version ?? 0, office_ids: [office.id] }))
        .statusCode,
      200,
    );
    const v = (await call('GET', `/staff/disasters/${eventId}/affected`, viewer)).json();
    assert.equal(v.farmers_fisherfolk, null);
    assert.equal(v.totals.farmers, '<5');
    const sectors = await app.inject({
      method: 'GET',
      url: `/api/v1/staff/disasters/${eventId}/affected/export?part=sectors`,
      headers: viewer,
    });
    assert.equal(sectors.statusCode, 200, sectors.body);
    assert.ok(sectors.body.includes('Barangay,Families,People,Senior citizens,PWD,Solo parents,4Ps,Farmers,Fisherfolk'));
    assert.ok(sectors.body.includes('Tawad,') && sectors.body.includes('<5'));
    assert.equal(
      (await app.inject({ method: 'GET', url: `/api/v1/staff/disasters/${eventId}/affected/export?part=farmers`, headers: viewer }))
        .statusCode,
      403,
    );
    const names = await app.inject({ method: 'GET', url: `/api/v1/staff/disasters/${eventId}/affected/export?part=farmers`, headers: sa });
    assert.equal(names.statusCode, 200, names.body);
    assert.ok(names.body.includes('SAMPLE-RSBSA-001'));
    const logged = await app.deps.store.repo(C.auditLog).find({ where: { action: 'disaster.affected_export' } });
    assert.equal(logged.length, 1);
    assert.ok(!JSON.stringify(logged[0]).includes('SAMPLE-RSBSA-001'), 'the log keeps counts, never names');
  });

  it('a SitRep freezes the disaster’s own figures, is numbered, counts towards the schedule and downloads', async () => {
    const id = randomUUID();
    const r = await call('POST', `/staff/disasters/${eventId}/sitreps`, sa, { client_uuid: id });
    assert.equal(r.statusCode, 201, r.body);
    const s = r.json();
    assert.equal(s.number, 1);
    assert.equal(s.content.damage.families, 3);
    assert.equal(s.content.affected.sectors.farmers, '<5');
    assert.equal(
      (await call('POST', `/staff/disasters/${eventId}/sitreps`, sa, { client_uuid: id })).json().id,
      s.id,
      'the same request again returns the same SitRep',
    );
    // Edge test X2: a second tab still showing none is told about it, and makes no second SitRep.
    const stale = await call('POST', `/staff/disasters/${eventId}/sitreps`, sa, { client_uuid: randomUUID(), last_number: 0 });
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().error.code, 'SITREP_ALREADY_MADE');
    assert.deepEqual(stale.json().error.details, {
      count: 1,
      latest: { id: s.id, number: 1, by_name: s.by_name, cutoff_at: s.cutoff_at },
    });
    const retried = await call('POST', `/staff/disasters/${eventId}/sitreps`, sa, { client_uuid: id, last_number: 0 });
    assert.deepEqual([retried.statusCode, retried.json().id], [201, s.id], 'a retry of the one that was made still gets it');
    const d = (await call('GET', `/staff/disasters/${eventId}`, sa)).json();
    assert.equal(d.sitrep.count, 1);
    assert.deepEqual(
      d.sitrep.reports.map((x: { kind: string; number: number }) => [x.kind, x.number]),
      [['sitrep', 1]],
    );
    assert.equal(d.sitrep.last_at, s.cutoff_at);
    const csv = await app.inject({ method: 'GET', url: `/api/v1/staff/disaster-sitreps/${s.id}/export`, headers: sa });
    assert.equal(csv.statusCode, 200, csv.body);
    assert.ok(csv.body.includes('Affected people (named),All,Farmers,<5'));
    // Without Generate reports (since 15 Dec 2026 MDRRMO staff have it, so the sample viewer stands in).
    const worker = bearer(await signIn(app, staff('viewer')));
    assert.equal((await call('POST', `/staff/disasters/${eventId}/sitreps`, worker, { client_uuid: randomUUID() })).statusCode, 403);
    const head = bearer(await signIn(app, staff('mdrrmo-head')));
    const second = await call('POST', `/staff/disasters/${eventId}/sitreps`, head, { client_uuid: randomUUID(), last_number: 1 });
    assert.equal(second.statusCode, 201, second.body);
    assert.equal(second.json().number, 2);
    // Owner, 21 Nov 2026: the head opens Damage & needs (with every office for damage assessments), so the SitRep carries them.
    assert.equal(second.json().content.damage.families, 3, "the head's SitRep carries the damage figures");
    assert.equal(second.json().content.affected.sectors.farmers, '<5');
    assert.equal((await call('GET', `/staff/disaster-sitreps/${s.id}`, head)).statusCode, 200);
  });
});
