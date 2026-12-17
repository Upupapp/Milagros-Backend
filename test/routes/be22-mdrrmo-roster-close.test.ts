// BE-22 (owner, 18 Nov 2026): the MDRRMO may print the evacuee roster (its roles read Evacuee monitoring and export, and
// since 15 Dec 2026 work it too; existing holders get it once with the MDRRMO office for Evacuee monitoring), and a problem report
// can be closed before anyone replied, with a required note the resident reads. Sample staff and demo residents only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { PEOPLE } from '../../src/modules/access/portal/people.ts';
import { roleByKey } from '../../src/modules/access/portal/roles.ts';
import { ROLE_RULINGS, applyRoleRulings, rulingSetting } from '../../src/modules/access/role-rulings.ts';
import { NICANOR, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';
import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';

const RULING = ROLE_RULINGS.find((r) => r.id === 'mdrrmo_evacuee_roster')!;
const ROSTER = ['View', 'View evacuee needs', 'Export reports'];
const WRITES = ['Register evacuees', 'Manage evacuation', 'Receive evacuation', 'Record evacuee assistance'];

describe('BE-22: the MDRRMO prints the evacuee roster (owner, 18 Nov 2026)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-11-18T01:00:00.000Z');
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock });
  });
  afterEach(() => app.close());

  it('the vendored MDRRMO roles and the sample people read and export Evacuee monitoring (and, since 15 Dec 2026, work it)', () => {
    for (const key of ['mdrrmo', 'mdrrmo-staff']) {
      const g = roleByKey(key)!.grant['sakuna']!;
      assert.ok(g.subs.includes('evacuee-monitoring'), key);
      for (const a of [...ROSTER, ...WRITES]) assert.ok(g.items['Evacuee monitoring']!.includes(a), `${key} ${a}`);
    }
    assert.deepEqual(PEOPLE.find((p) => p.id === 'mdrrmo-head')!.tabs, roleByKey('mdrrmo')!.grant);
    assert.deepEqual(PEOPLE.find((p) => p.id === 'mdrrmo1')!.tabs, roleByKey('mdrrmo-staff')!.grant);
    // The ruling adds only Evacuee monitoring, and the MDRRMO office for it.
    assert.deepEqual(RULING.adds['mdrrmo'], { sakuna: { subs: ['evacuee-monitoring'], items: { 'Evacuee monitoring': ROSTER } } });
    assert.deepEqual(RULING.offices, { key: 'mdrrmo', kinds: ['evacuation'] });
    assert.equal(RULING.heldItemsOnly, undefined, 'a new sub function, so not held items only');
  });

  it('the demo MDRRMO head and staff list the family registry and a centre with people present, may export it, and may register', async () => {
    const f = await normalArrivalFixture(app);
    await f.grantOps();
    await f.arrive();
    const call = caller(app);
    const mdrrmo = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    for (const who of ['mdrrmo-head', 'mdrrmo1']) {
      assert.deepEqual(
        (await app.deps.store.repo(C.evacuationAccess).findOne({ person_id: who }))!.office_ids,
        [mdrrmo.id],
        `${who}: the seed gives the MDRRMO office`,
      );
      const h = bearer(await signIn(app, staff(who)));
      const families = await call('GET', '/staff/evacuation-families', h);
      assert.equal(families.statusCode, 200, families.body);
      assert.ok(
        families.json().items.some((b: { aggregate: { id: string } }) => b.aggregate.id === f.aggregateId),
        `${who} sees the family the roster prints`,
      );
      const centres = await call('GET', '/staff/evacuee-profiling/centres', h);
      assert.equal(centres.statusCode, 200, centres.body);
      const row = centres.json().items.find((c: { centre_id: string }) => c.centre_id === f.id);
      assert.ok(row, `${who} lists the centre`);
      assert.deepEqual([row.can_export, row.reasons], [true, []]);
      const summary = await call('GET', `/staff/evacuee-profiling/centres/${f.id}/summary`, h);
      assert.equal(summary.statusCode, 200, summary.body);
      assert.equal(summary.json().export.allowed, true);
      const file = await app.inject({ method: 'GET', url: `/api/v1/staff/evacuee-profiling/centres/${f.id}/export`, headers: h });
      assert.equal(file.statusCode, 200, file.body);
      // Owner, 15 Dec 2026: they may register a family; this one is already registered, so only that refuses it.
      const reg = await call('POST', '/staff/evacuation-families', h, {
        client_uuid: randomUUID(),
        family_id: f.familyId,
        office_id: mdrrmo.id,
      });
      assert.equal(reg.json().error.code, 'EVAC_FAMILY_EXISTS', reg.body);
    }
  });

  it('existing holders get it once, with the MDRRMO office for Evacuee monitoring; their other access and receiving centres stay', async () => {
    const store = app.deps.store;
    const mdrrmo = (await store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    const centre = randomUUID();
    // The environment before the ruling: no Evacuee monitoring, no evacuation office, one receiving centre recorded.
    for (const id of ['mdrrmo-head', 'mdrrmo1']) {
      const p = (await store.repo(C.staffProfiles).findOne({ person_id: id }))!;
      const row = (await store.repo(C.staffGrants).findOne({ staff_id: p.id, tab: 'sakuna' }))!;
      const items = { ...row.items };
      delete items['Evacuee monitoring'];
      await store.repo(C.staffGrants).update(row.id, { subs: row.subs.filter((s) => s !== 'evacuee-monitoring'), items });
      const acl = await store.repo(C.evacuationAccess).findOne({ person_id: id });
      if (acl)
        await store.repo(C.evacuationAccess).update(acl.id, { office_ids: [], receiving_centre_ids: id === 'mdrrmo1' ? [centre] : [] });
    }
    const setting = (await store.repo(C.systemSettings).findOne({ key: rulingSetting(RULING) }))!;
    assert.ok(setting, 'the boot ran it already');
    await store.repo(C.systemSettings).delete(setting.id);

    const out = (await applyRoleRulings(store, clock)).find((r) => r?.id === RULING.id)!;
    assert.deepEqual(out.holders.sort(), ['mdrrmo-head', 'mdrrmo1']);
    assert.deepEqual(out.offices.sort(), ['mdrrmo-head', 'mdrrmo1']);
    for (const id of ['mdrrmo-head', 'mdrrmo1']) {
      const p = (await store.repo(C.staffProfiles).findOne({ person_id: id }))!;
      const g = (await store.repo(C.staffGrants).findOne({ staff_id: p.id, tab: 'sakuna' }))!;
      // Added sub functions and items go after the stored ones (mergeGrant), so compare them as sets. The ruling gives back
      // what it added on its day (the roster); the rest of Evacuee monitoring is ruling mdrrmo_full_sakuna's (15 Dec 2026).
      const role = roleByKey(p.role_key!)!.grant['sakuna']!;
      const sorted = (items: Record<string, string[]>) => Object.fromEntries(Object.entries(items).sort(([a], [b]) => a.localeCompare(b)));
      assert.deepEqual(
        { subs: [...g.subs].sort(), items: sorted(g.items) },
        { subs: [...role.subs].sort(), items: sorted({ ...role.items, 'Evacuee monitoring': ROSTER }) },
        `${id} holds the role's Sakuna access again, with the roster`,
      );
      assert.deepEqual((await store.repo(C.evacuationAccess).findOne({ person_id: id }))!.office_ids, [mdrrmo.id]);
    }
    assert.deepEqual(
      (await store.repo(C.evacuationAccess).findOne({ person_id: 'mdrrmo1' }))!.receiving_centre_ids,
      [centre],
      'receiving centres untouched',
    );
    const audits = (await store.repo(C.auditLog).all())
      .filter((a) => a.actor_name === 'system' && a.action === 'evacuation.office_access.ruling')
      .map((a) => a.entity_id);
    assert.ok(audits.includes('mdrrmo-head') && audits.includes('mdrrmo1'));
    // Once per environment.
    assert.ok((await applyRoleRulings(store, clock)).every((r) => r === null));
  });
});

describe('BE-22: a problem report closes before anyone replied, with the note as the answer (owner, 18 Nov 2026)', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-11-18T01:00:00.000Z') });
  });
  afterEach(() => app.close());

  it('the MIO closes a new report with a note; without one it is refused naming the field; the resident reads the note', async () => {
    const call = caller(app);
    const nicanor = bearer(await signIn(app, NICANOR));
    const mio = bearer(await signIn(app, staff('mio1')));
    const viewer = bearer(await signIn(app, staff('viewer')));
    const r = await call('POST', '/citizen/problem-reports', nicanor, {
      client_uuid: randomUUID(),
      category: 'App issue',
      screen: null,
      text: 'Sample: the same problem I reported yesterday.',
    });
    assert.equal(r.statusCode, 201, r.body);
    const id = r.json().id as string;
    for (const body of [undefined, {}, { note: '   ' }]) {
      const e = (await call('POST', `/staff/problem-reports/${id}/close`, mio, body)).json().error;
      assert.equal(e.code, 'VALIDATION_FAILED', JSON.stringify(body));
      assert.equal(e.details[0].path, '/note');
    }
    assert.equal(
      (await call('POST', `/staff/problem-reports/${id}/close`, mio, { note: 'x' })).json().error.code,
      'VALIDATION_FAILED',
      'at least 5 characters',
    );
    assert.equal(
      (await call('POST', `/staff/problem-reports/${id}/close`, viewer, { note: 'Not mine to close.' })).statusCode,
      403,
      'Close is still needed',
    );
    const c = await call('POST', `/staff/problem-reports/${id}/close`, mio, {
      note: 'This is the same as your report PR-sample; we are fixing it there.',
    });
    assert.equal(c.statusCode, 200, c.body);
    assert.deepEqual(
      [c.json().status, c.json().replies.length, c.json().closing_note],
      ['Closed', 0, 'This is the same as your report PR-sample; we are fixing it there.'],
    );
    await app.deps.background.drain();
    const mine = (await call('GET', '/citizen/problem-reports', nicanor)).json().items.find((x: { id: string }) => x.id === id);
    assert.deepEqual(
      [mine.status_label, mine.replies.length, mine.closing_note],
      ['Completed', 0, 'This is the same as your report PR-sample; we are fixing it there.'],
    );
    const notice = (await call('GET', '/citizen/notifications?channel=account', nicanor))
      .json()
      .items.find((n: { kind: string; data: { report_id?: string } }) => n.kind === 'support.closed' && n.data.report_id === id);
    assert.match(notice.body, /same as your report/);
    assert.equal(
      (await call('POST', `/staff/problem-reports/${id}/close`, mio, { note: 'Again, please.' })).json().error.code,
      'INVALID_TRANSITION',
    );
  });
});
