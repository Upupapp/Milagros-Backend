// Kim, 27 Dec 2026: "yes, remove them and give move approvals to the civil registrar". The planning office roles are gone,
// the office is not, and a database that already has the roles is brought up to that once. Synthetic records only.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ROLES } from '../../src/modules/access/portal/roles.ts';
import { ROLE_RULINGS, applyRoleRulings, rulingSetting } from '../../src/modules/access/role-rulings.ts';
import { seedReference } from '../../src/seed/reference.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';

describe('planning office roles retired (27 Dec 2026)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  before(async () => {
    app = await buildDemoApp();
    call = caller(app);
  });
  after(() => app.close());

  const listed = async (removed = false) =>
    (await call('GET', '/staff/roles' + (removed ? '?removed=true' : ''), bearer(await signIn(app, staff('sa')))))
      .json()
      .items.map((r: { key: string }) => r.key) as string[];

  it('a new database has the office and no role or sample account for it', async () => {
    const { store } = app.deps;
    assert.ok(ROLES.every((r) => !r.key.startsWith('mpdc')));
    assert.ok((await listed()).every((k) => !k.startsWith('mpdc')));
    assert.equal((await store.repo(C.offices).findOne({ key: 'mpdc' }))?.name, "Municipal Planning & Development Coordinator's Office");
    assert.equal(await store.repo(C.staffProfiles).findOne({ person_id: 'mpdc1' }), null);
  });

  it('an older database: the free role goes, the held one stays with its holder, the Civil Registrar gets moves, once', async () => {
    const { store, clock } = app.deps;
    const ruling = ROLE_RULINGS.find((r) => r.id === 'moves_to_civil_registrar')!;
    const moves = { subs: ['barangay-updates'], items: { 'Barangay updates': ['View', 'Approve moves'] } };
    const base = (await store.repo(C.roles).findOne({ key: 'kagawad' }))!;
    const { id: _i, version: _v, created_at: _c, updated_at: _u, ...copy } = base;
    for (const [key, title] of [
      ['mpdc', 'Municipal Planning and Development Coordinator'],
      ['mpdc-staff', 'Planning office staff'],
    ] as const)
      await store.repo(C.roles).insert({ ...copy, key, title, grant: { residents: moves } });
    const of = async (id: string) => (await store.repo(C.staffProfiles).findOne({ person_id: id }))!;
    const actions = async (id: string) =>
      (await store.repo(C.staffGrants).findOne({ staff_id: (await of(id)).id, tab: 'residents' }))?.items['Barangay updates'];
    // A planning officer, and the Civil Registrar's staff as they were.
    await store.repo(C.staffProfiles).update((await of('miostaff1')).id, { role_key: 'mpdc' });
    await store.repo(C.staffGrants).insert({ staff_id: (await of('miostaff1')).id, tab: 'residents', ...moves });
    const old = (await store.repo(C.staffGrants).findOne({ staff_id: (await of('mcr1')).id, tab: 'residents' }))!;
    await store.repo(C.staffGrants).update(old.id, { items: { ...old.items, 'Barangay updates': ['View', 'Approve births and deaths'] } });
    await store.repo(C.systemSettings).delete((await store.repo(C.systemSettings).findOne({ key: rulingSetting(ruling) }))!.id);

    const out = (await applyRoleRulings(store, clock)).filter((x) => x !== null);
    assert.deepEqual(
      out.map((x) => [x.id, x.roles, x.holders]),
      [['moves_to_civil_registrar', ['mpdc-staff'], [(await of('mcr1')).person_id]]],
    );
    assert.deepEqual([...(await actions('mcr1'))!].sort(), ['Approve births and deaths', 'Approve moves', 'View']);
    assert.deepEqual(await actions('miostaff1'), ['View', 'Approve moves'], 'nobody loses access to a ruling');
    assert.ok((await listed()).includes('mpdc') && !(await listed()).includes('mpdc-staff'));
    assert.deepEqual(await listed(true), ['mpdc-staff']);
    // The next start changes nothing and does not bring the role back.
    await seedReference(store);
    assert.ok((await applyRoleRulings(store, clock)).every((x) => x === null));
    assert.ok(!(await listed()).includes('mpdc-staff'));
  });
});
