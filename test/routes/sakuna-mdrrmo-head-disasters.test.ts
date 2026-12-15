// Owner, 19 Nov 2026 (Sakuna restructure step 2): the MDRRMO head starts, changes and closes disasters. The head role
// also reads Reports & executive (View, Manage disasters); MDRRMO staff get neither. Existing holders get it once through
// the ruling mdrrmo_head_manage_disasters. Sample staff only.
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

const RULING = ROLE_RULINGS.find((r) => r.id === 'mdrrmo_head_manage_disasters')!;
// Historical imports (20 Nov 2026): the head also imports past disasters, incident reports and evacuee lists.
const HEAD_RE = ['View', 'Manage disasters', 'Import records'];

describe('Sakuna step 2: the MDRRMO head manages disasters (owner, 19 Nov 2026)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-11-19T01:00:00.000Z');
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock });
  });
  afterEach(() => app.close());

  it('the vendored head role and sample head hold Reports & executive with Manage disasters; the staff (since 15 Dec 2026) open it without', () => {
    const head = roleByKey('mdrrmo')!.grant['sakuna']!,
      staffRole = roleByKey('mdrrmo-staff')!.grant['sakuna']!;
    assert.ok(head.subs.includes('reports-and-executive'));
    for (const a of HEAD_RE) assert.ok(head.items['Reports & executive']!.includes(a), a);
    assert.ok(staffRole.subs.includes('reports-and-executive'));
    assert.ok(!staffRole.items['Reports & executive']!.includes('Manage disasters'));
    assert.ok(!staffRole.items['Damage & needs']!.includes('Consolidate assessments'), 'consolidating also manages disasters');
    assert.deepEqual(PEOPLE.find((p) => p.id === 'mdrrmo-head')!.tabs, roleByKey('mdrrmo')!.grant);
    assert.deepEqual(PEOPLE.find((p) => p.id === 'mdrrmo1')!.tabs, roleByKey('mdrrmo-staff')!.grant);
    assert.deepEqual(RULING.adds, {
      mdrrmo: { sakuna: { subs: ['reports-and-executive'], items: { 'Reports & executive': ['View', 'Manage disasters'] } } },
    });
  });

  it('the demo MDRRMO head starts and changes a disaster; MDRRMO staff can read disasters but not change them', async () => {
    const call = caller(app);
    const head = bearer(await signIn(app, staff('mdrrmo-head'))),
      worker = bearer(await signIn(app, staff('mdrrmo1')));
    const body = {
      client_uuid: randomUUID(),
      name: 'Sample typhoon',
      hazard: 'typhoon',
      level: 'signal_2',
      state: 'active',
      started_on: '2026-11-19',
      source: 'Sample bulletin',
    };
    const made = await call('POST', '/staff/disasters', head, body);
    assert.equal(made.statusCode, 201, made.body);
    const up = await call('PATCH', `/staff/disasters/${made.json().id}`, head, {
      expected_version: made.json().version,
      level: 'signal_3',
    });
    assert.equal(up.statusCode, 200, up.body);
    assert.equal((await call('GET', '/staff/disasters', worker)).statusCode, 200);
    assert.equal(
      (await call('POST', '/staff/disasters', worker, { ...body, client_uuid: randomUUID(), name: 'Staff typhoon' })).statusCode,
      403,
    );
  });

  it('existing holders of the head role get it once; the staff are left as they are', async () => {
    const store = app.deps.store;
    const p = (await store.repo(C.staffProfiles).findOne({ person_id: 'mdrrmo-head' }))!;
    const row = (await store.repo(C.staffGrants).findOne({ staff_id: p.id, tab: 'sakuna' }))!;
    const items = { ...row.items };
    delete items['Reports & executive'];
    await store.repo(C.staffGrants).update(row.id, { subs: row.subs.filter((s) => s !== 'reports-and-executive'), items });
    const setting = (await store.repo(C.systemSettings).findOne({ key: rulingSetting(RULING) }))!;
    assert.ok(setting, 'the boot ran it already');
    await store.repo(C.systemSettings).delete(setting.id);
    const out = (await applyRoleRulings(store, clock)).find((r) => r?.id === RULING.id)!;
    assert.deepEqual(out.holders, ['mdrrmo-head']);
    const after = (await store.repo(C.staffGrants).findOne({ staff_id: p.id, tab: 'sakuna' }))!;
    assert.ok(after.subs.includes('reports-and-executive'));
    // The ruling gives back what it added on its day; the rest of the head's Reports & executive came from later rulings.
    assert.deepEqual(after.items['Reports & executive'], ['View', 'Manage disasters']);
    const again = (await applyRoleRulings(store, clock)).find((r) => r?.id === RULING.id);
    assert.equal(again, undefined, 'applied once per environment');
  });
});
