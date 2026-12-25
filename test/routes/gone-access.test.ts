// Administration, 26 Dec 2026 (P3, R14): what somebody still holds of a page or program that no longer exists never stops a
// change to them. Before, every save was refused ("Unknown item …"), and the screen had nothing left to take off.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C, type RoleRow } from '../../src/data/collections.ts';
import type { TabGrant } from '../../src/modules/access/engine.ts';
import { withoutGone } from '../../src/modules/access/grants.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

const GONE = 'Typhoon Ada Relief';
type Tabs = Record<string, TabGrant>;

describe('access that no longer exists', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  const user = async (id: string) =>
    (await call('GET', `/staff/users/${id}`, sa)).json() as { version: number; scope: 'lgu' | string[]; person: { tabs: Tabs } };
  const audits = async () => (await app.deps.store.repo(C.auditLog).all({ action: 'staff_user.grants.update' })).length;
  /** Stored as an older version of the portal left it: a deleted program, a removed page with its action, a removed tab. */
  const leaveOver = async (id: string) => {
    const store = app.deps.store,
      profile = (await store.repo(C.staffProfiles).findOne({ person_id: id }))!,
      row = (await store.repo(C.staffGrants).findOne({ staff_id: profile.id, tab: 'tulong' }))!;
    await store.repo(C.staffGrants).update(row.id, {
      subs: [...row.subs, 'old-page'],
      items: { ...row.items, [GONE]: ['View', 'Approve'], 'Medical AICS': ['View', 'Old action'] },
    });
    await store.repo(C.staffGrants).insert({ staff_id: profile.id, tab: 'old-tab', subs: ['x'], items: { X: ['View'] } });
  };
  const nothingLeft = (tabs: Tabs) => {
    assert.equal(tabs['old-tab'], undefined);
    assert.equal(tabs['tulong']!.items[GONE], undefined);
    assert.ok(!tabs['tulong']!.subs.includes('old-page'));
    assert.ok(!tabs['tulong']!.items['Medical AICS']!.includes('Old action'));
  };
  const giveEditor = async (actions: string[]) => {
    const r = await call('PUT', '/staff/users/editor1/grants', sa, {
      tabs: { access: { subs: ['admin-users', 'permissions'], items: { 'Admin users': ['View'], Permissions: actions } } },
    });
    assert.equal(r.statusCode, 200, r.body);
    return bearer(await signIn(app, staff('editor1')));
  };

  before(async () => {
    app = await buildDemoApp();
    call = caller(app);
  });
  beforeEach(async () => {
    sa = bearer(await signIn(app, staff('sa')));
    await call('POST', '/staff/access/reset', sa);
    await leaveOver('mswdo2');
  });
  after(() => app.close());

  it('saving the ticks goes through, with the old ones sent back or left out, and they come off', async () => {
    for (const sendBack of [true, false]) {
      if (!sendBack) {
        await call('POST', '/staff/access/reset', sa);
        await leaveOver('mswdo2');
      }
      const them = await user('mswdo2');
      const tabs = sendBack ? structuredClone(them.person.tabs) : withoutGone(them.person.tabs);
      tabs['tulong']!.items['Food AICS'] = ['View'];
      const r = await call('PUT', '/staff/users/mswdo2/grants', sa, { tabs, expected_version: them.version });
      assert.equal(r.statusCode, 200, r.body);
      nothingLeft(r.json().person.tabs);
      assert.deepEqual(r.json().person.tabs.tulong.items['Food AICS'], ['View']);
      nothingLeft((await user('mswdo2')).person.tabs);
    }
  });

  it('changing only the barangays goes through too, sent back with the old ticks', async () => {
    const them = await user('mswdo2');
    const r = await call('PUT', '/staff/users/mswdo2/grants', sa, { scope: ['Bacolod'], tabs: them.person.tabs });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json().scope, ['Bacolod']);
    nothingLeft(r.json().person.tabs);
  });

  it('it is not counted as taken away: someone with Grant only can save, and what still exists needs Revoke as before', async () => {
    const editor = await giveEditor(['View', 'Grant']);
    const them = await user('mswdo2');
    const tabs = structuredClone(them.person.tabs);
    tabs['tulong']!.items['Food AICS'] = ['View'];
    const ok = await call('PUT', '/staff/users/mswdo2/grants', editor, { tabs });
    assert.equal(ok.statusCode, 200, ok.body);
    nothingLeft(ok.json().person.tabs);
    delete tabs['tulong']!.items['Food AICS'];
    const taken = await call('PUT', '/staff/users/mswdo2/grants', editor, { tabs: withoutGone(tabs) });
    assert.equal(taken.statusCode, 403);
    assert.equal(taken.json().error.details.action, 'Revoke');
  });

  it('a save that changes nothing else takes them off once, without a notice to the person; then nothing is left to do', async () => {
    const before = await audits();
    const them = await user('mswdo2');
    const userId = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'mswdo2' }))!.user_id;
    const notices = async () => (await app.deps.store.repo(C.staffNotices).all({ user_id: userId })).length;
    const told = await notices();
    const first = await call('PUT', '/staff/users/mswdo2/grants', sa, { tabs: them.person.tabs });
    assert.equal(first.statusCode, 200, first.body);
    nothingLeft((await user('mswdo2')).person.tabs);
    assert.equal(await audits(), before + 1);
    assert.equal(await notices(), told, 'nothing they could do changed');
    const again = await call('PUT', '/staff/users/mswdo2/grants', sa, { tabs: first.json().person.tabs });
    assert.equal(again.statusCode, 200);
    assert.equal(again.json().version, first.json().version);
    assert.equal(await audits(), before + 1);
  });

  it('someone who may only look changes nothing by it', async () => {
    const viewer = await giveEditor(['View']);
    const them = await user('mswdo2');
    const r = await call('PUT', '/staff/users/mswdo2/grants', viewer, { tabs: them.person.tabs });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal((await user('mswdo2')).version, them.version);
  });

  it('a name they never held is still refused; a colleague’s change is told first', async () => {
    const them = await user('mswdo2');
    for (const tabs of [
      { tulong: { subs: ['applications'], items: { 'Typhoon Nobody Relief': ['View'] } } },
      { tulong: { subs: ['applications', 'nowhere'], items: {} } },
      { tulong: { subs: ['applications'], items: { 'Food AICS': ['View', 'Fly'] } } },
      { nowhere: { subs: ['x'], items: {} } },
      { constructor: { subs: ['x'], items: {} } },
      { tulong: { subs: ['applications'], items: { constructor: ['View'] } } },
    ]) {
      const r = await call('PUT', '/staff/users/mswdo2/grants', sa, { tabs });
      assert.equal(r.statusCode, 400, JSON.stringify(tabs) + r.body);
      assert.equal(r.json().error.code, 'INVALID_GRANT');
    }
    const late = await call('PUT', '/staff/users/mswdo2/grants', sa, {
      tabs: { nowhere: { subs: ['x'], items: {} } },
      expected_version: them.version + 5,
    });
    assert.equal(late.json().error.code, 'VERSION_CONFLICT');
  });

  it('a role that still names it can be opened, saved with Grant only, and given to people', async () => {
    const store = app.deps.store;
    const made = (
      await call('POST', '/staff/roles', sa, {
        title: 'Relief reviewer',
        scope: 'lgu',
        grant: { tulong: { subs: ['applications'], items: { 'Food AICS': ['View'] } } },
      })
    ).json();
    const role = (await store.repo(C.roles).findOne({ key: made.key })) as RoleRow;
    await store.repo(C.roles).update(role.id, {
      grant: { tulong: { subs: ['applications', 'old-page'], items: { 'Food AICS': ['View'], [GONE]: ['View'] } } },
    });
    const given = await call('POST', '/staff/users/editor1/apply-role', sa, { role_key: made.key });
    assert.equal(given.statusCode, 200, given.body);
    assert.deepEqual(given.json().person.tabs, { tulong: { subs: ['applications'], items: { 'Food AICS': ['View'] } } });
    const editor = await giveEditor(['View', 'Grant']);
    // Grant only, and the Roles page.
    const access = (await user('editor1')).person.tabs;
    access['access'] = { subs: ['admin-users', 'roles', 'permissions'], items: { ...access['access']!.items, Roles: ['View'] } };
    assert.equal((await call('PUT', '/staff/users/editor1/grants', sa, { tabs: access })).statusCode, 200);
    const sent = (await call('GET', `/staff/roles/${made.key}`, editor)).json().grant;
    assert.ok(sent.tulong.items[GONE], 'the screen still gets it, and says it comes off');
    const r = await call('PATCH', `/staff/roles/${made.key}`, editor, { note: 'Reviews food help', grant: sent });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json().grant, { tulong: { subs: ['applications'], items: { 'Food AICS': ['View'] } } });
  });
});
