// Kim, 26 Dec 2026: "everyone should have their dashboard". Every role and everyone with some access opens Dashboard >
// Overview, and the page counts only what the person's own access holds. Synthetic records only.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ROLES } from '../../src/modules/access/portal/roles.ts';
import { ROLE_RULINGS, applyRoleRulings, rulingSetting } from '../../src/modules/access/role-rulings.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';

const OVERVIEW = { subs: ['overview'], items: { Overview: ['View'] } };

describe('Dashboard overview for everyone (26 Dec 2026)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  before(async () => {
    app = await buildDemoApp({ SEED_DEMO_REQUESTS: 'true' });
    call = caller(app);
  });
  after(() => app.close());

  it('every built-in role holds it', () => {
    for (const r of ROLES) {
      assert.ok(r.grant['dashboard']?.subs.includes('overview'), r.key);
      assert.ok(r.grant['dashboard']?.items['Overview']?.includes('View'), r.key);
    }
  });

  it('each low-access role gets the page with nothing outside its own areas', async () => {
    for (const key of ['kagawad', 'sk-chair', 'barangay-treasurer', 'mswdo-staff', 'information-staff']) {
      const role = ROLES.find((r) => r.key === key)!;
      const tabs = Object.fromEntries(Object.entries(role.grant).map(([k, g]) => [k, structuredClone(g)]));
      const { store } = app.deps;
      const profile = (await store.repo(C.staffProfiles).findOne({ person_id: 'tawad1' }))!;
      for (const g of await store.repo(C.staffGrants).all({ staff_id: profile.id })) await store.repo(C.staffGrants).delete(g.id);
      for (const [tab, g] of Object.entries(tabs)) await store.repo(C.staffGrants).insert({ staff_id: profile.id, tab, ...g });
      const r = await call('GET', '/staff/dashboard', bearer(await signIn(app, staff('tawad1'))));
      assert.equal(r.statusCode, 200, key + ' ' + r.body);
      const body = r.json() as { scope: unknown; cards: Array<{ tab: string }> };
      assert.deepEqual(body.scope, ['Tawad'], key);
      for (const c of body.cards) assert.ok(c.tab in role.grant, key + ' sees a figure of ' + c.tab);
    }
  });

  it('roles staff made and people without a role are brought up to it once; no access stays no access', async () => {
    const { store, clock } = app.deps;
    const ruling = ROLE_RULINGS.find((r) => r.id === 'everyone_overview')!;
    const kagawad = (await store.repo(C.roles).findOne({ key: 'kagawad' }))!;
    const { id: _i, version: _v, created_at: _c, updated_at: _u, ...copy } = kagawad;
    const { dashboard: _d, ...without } = kagawad.grant;
    await store.repo(C.roles).insert({ ...copy, key: 'made-here', title: 'Made here', built_in: false, grant: without });
    const of = async (id: string) => (await store.repo(C.staffProfiles).findOne({ person_id: id }))!;
    const grants = async (id: string) => store.repo(C.staffGrants).all({ staff_id: (await of(id)).id });
    // One person with a page and no role, and one with nothing at all.
    await store.repo(C.staffProfiles).update((await of('mswdo2')).id, { role_key: null });
    for (const g of await grants('mswdo2')) if (g.tab === 'dashboard') await store.repo(C.staffGrants).delete(g.id);
    for (const g of await grants('editor1')) await store.repo(C.staffGrants).delete(g.id);
    const kept = (await grants('mswdo2')).map((g) => [g.tab, g.items]);
    await store.repo(C.systemSettings).delete((await store.repo(C.systemSettings).findOne({ key: rulingSetting(ruling) }))!.id);
    const out = (await applyRoleRulings(store, clock)).filter((x) => x !== null);
    assert.deepEqual(
      out.map((x) => [x.id, x.roles, x.holders]),
      [['everyone_overview', ['made-here'], ['mswdo2']]],
    );
    assert.deepEqual((await store.repo(C.roles).findOne({ key: 'made-here' }))!.grant['dashboard'], OVERVIEW);
    const after = await grants('mswdo2');
    const dash = after.find((g) => g.tab === 'dashboard')!;
    assert.deepEqual({ subs: dash.subs, items: dash.items }, OVERVIEW);
    assert.deepEqual(
      after.filter((g) => g.tab !== 'dashboard').map((g) => [g.tab, g.items]),
      kept,
      'nothing else changes',
    );
    assert.deepEqual(await grants('editor1'), []);
    assert.ok((await applyRoleRulings(store, clock)).every((x) => x === null));
  });
});
