// One test per rule in the portal's docs/ACCESS_MODEL.md that the server can enforce (Sprint 5), plus the CRUD routes.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { AuthError } from '../../src/ports/auth.ts';
import { PEOPLE } from '../../src/modules/access/portal/people.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';

const email = (id: string) => `${id}@milagros-admin.test`;
type H = Record<string, string>;

describe('access control API (Sprint 5)', () => {
  let app: FastifyInstance;
  let sa: H;
  const call = (method: string, url: string, headers: H, payload?: unknown) =>
    app.inject({
      method: method as 'GET',
      url: `/api/v1${url}`,
      headers,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });

  /** Gives editor1 the Access control tab with the listed Permissions actions (done by the Super Admin). */
  async function giveEditorAccess(actions: string[]) {
    const cur = (await call('GET', '/staff/users/editor1', sa)).json().person;
    const res = await call('PUT', '/staff/users/editor1/grants', sa, {
      tabs: {
        ...cur.tabs,
        access: {
          subs: ['admin-users', 'roles', 'permissions', 'audit-log'],
          items: { 'Admin users': ['View'], Roles: ['View'], Permissions: actions, 'Audit log': ['View'] },
        },
      },
    });
    assert.equal(res.statusCode, 200, res.body);
    return bearer(await signIn(app, email('editor1')));
  }

  before(async () => {
    app = await buildDemoApp();
  });
  beforeEach(async () => {
    sa = bearer(await signIn(app, email('sa')));
    await call('POST', '/staff/access/reset', sa);
  });
  after(() => app.close());

  it('lists admin users and roles', async () => {
    const users = (await call('GET', '/staff/users', sa)).json();
    assert.deepEqual(
      users.items.map((u: { person_id: string }) => u.person_id).slice(0, PEOPLE.length),
      PEOPLE.map((p) => p.id),
    );
    assert.equal(users.items[0].tab_count, 14);
    const roles = (await call('GET', '/staff/roles', sa)).json();
    assert.ok(roles.items.find((r: { key: string; holders: string[] }) => r.key === 'mswdo-staff')?.holders.includes('mswdo2'));
    const detail = (await call('GET', '/staff/users/mswdo2', sa)).json();
    assert.deepEqual(
      detail.person,
      PEOPLE.find((p) => p.id === 'mswdo2'),
    );
  });

  it('nobody reaches the access API without the Access control tab (viewer, citizen, guest)', async () => {
    assert.equal((await call('GET', '/staff/users', bearer(await signIn(app, email('viewer'))))).json().error.code, 'NO_ACCESS');
    assert.equal((await call('GET', '/staff/users', bearer(await signIn(app, PERLITA)))).json().error.code, 'STAFF_ONLY');
    assert.equal((await call('GET', '/staff/users', {})).statusCode, 401);
  });

  it('rule: any action also gives View; removing View removes the rest; a tab needs a sub function', async () => {
    const res = await call('PUT', '/staff/users/mswdo2/grants', sa, {
      tabs: {
        tulong: { subs: ['applications'], items: { 'Medical AICS': ['Approve'], 'Food AICS': [] } },
        directory: { subs: [], items: { 'Office hours': ['Edit'] } },
        sakuna: { subs: [], items: {} },
      },
    });
    assert.equal(res.statusCode, 200, res.body);
    const p = res.json().person;
    assert.deepEqual(p.tabs.tulong.items, { 'Medical AICS': ['View', 'Approve'] });
    assert.deepEqual(
      p.tabs.directory,
      { subs: ['office-hours'], items: { 'Office hours': ['View', 'Edit'] } },
      'per-sub tab: action opens the sub',
    );
    assert.equal(p.tabs.sakuna, undefined, 'a tab with no sub function is dropped');
  });

  it('rejects unknown tabs, subs, items and actions', async () => {
    for (const tabs of [
      { nope: { subs: [], items: {} } },
      { tulong: { subs: ['nope'], items: {} } },
      { tulong: { subs: ['applications'], items: { Nope: ['View'] } } },
      { tulong: { subs: ['applications'], items: { 'Medical AICS': ['Grant'] } } },
    ]) {
      const res = await call('PUT', '/staff/users/mswdo2/grants', sa, { tabs });
      assert.equal(res.statusCode, 400);
      assert.equal(res.json().error.code, 'INVALID_GRANT');
    }
  });

  it('rule: the Super Admin always has everything and cannot be edited', async () => {
    const ed = await giveEditorAccess(['View', 'Grant', 'Revoke']);
    for (const [m, url, body] of [
      ['PUT', '/staff/users/sa/grants', { tabs: {} }],
      ['POST', '/staff/users/sa/apply-role', { role_key: 'auditor' }],
      ['PATCH', '/staff/users/sa', { disabled: true }],
      ['DELETE', '/staff/users/sa', undefined],
    ] as const) {
      const res = await call(m, url, ed, body);
      assert.equal(res.json().error.code, 'SUPER_ADMIN_IMMUTABLE', `${m} ${url}`);
    }
  });

  it('rule: nobody edits their own access', async () => {
    const ed = await giveEditorAccess(['View', 'Grant', 'Revoke']);
    assert.equal((await call('PUT', '/staff/users/editor1/grants', ed, { tabs: {} })).json().error.code, 'SELF_EDIT');
    assert.equal((await call('PATCH', '/staff/users/editor1', ed, { name: 'Me' })).json().error.code, 'SELF_EDIT');
  });

  it('rule: giving needs Grant, taking away needs Revoke', async () => {
    const grantOnly = await giveEditorAccess(['View', 'Grant']);
    const mswdo2 = PEOPLE.find((p) => p.id === 'mswdo2')!;
    const less = { ...mswdo2.tabs };
    delete (less as Record<string, unknown>).dokyu;
    let res = await call('PUT', '/staff/users/mswdo2/grants', grantOnly, { tabs: less });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error.message, 'Needs the Revoke action on Permissions');
    res = await call('PUT', '/staff/users/mswdo2/grants', grantOnly, {
      tabs: { ...mswdo2.tabs, sakuna: { subs: ['incident-reports'], items: { 'Incident reports': ['View'] } } },
    });
    assert.equal(res.statusCode, 200, 'adding with Grant is fine');
    res = await call('PUT', '/staff/users/mswdo2/grants', grantOnly, { scope: ['Tawad'], tabs: res.json().person.tabs });
    assert.equal(res.json().error.code, 'MISSING_ACTION', 'dropping a barangay takes access away');

    const revokeOnly = await giveEditorAccess(['View', 'Revoke']);
    res = await call('PUT', '/staff/users/mswdo2/grants', revokeOnly, { scope: 'lgu', tabs: mswdo2.tabs });
    assert.equal(res.json().error.message, 'Needs the Grant action on Permissions', 'widening to the whole LGU gives access');
    res = await call('PUT', '/staff/users/mswdo2/grants', revokeOnly, { scope: ['Tawad'], tabs: mswdo2.tabs });
    assert.equal(res.statusCode, 200, 'narrowing with Revoke is fine');
  });

  it('applying a role replaces access and needs both Grant and Revoke; barangay roles keep barangays', async () => {
    const grantOnly = await giveEditorAccess(['View', 'Grant']);
    assert.equal(
      (await call('POST', '/staff/users/mswdo2/apply-role', grantOnly, { role_key: 'auditor' })).json().error.code,
      'MISSING_ACTION',
    );
    const res = await call('POST', '/staff/users/mswdo2/apply-role', sa, { role_key: 'barangay-secretary' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().person.role, (await app.deps.store.repo(C.roles).findOne({ key: 'barangay-secretary' }))!.title);
    assert.deepEqual(res.json().scope, ['Tawad', 'Bacolod']);
    const lgu = await call('POST', '/staff/users/mswdo2/apply-role', sa, { role_key: 'auditor' });
    assert.equal(lgu.json().scope, 'lgu');
    assert.equal((await call('POST', '/staff/users/mswdo2/apply-role', sa, { role_key: 'nope' })).statusCode, 404);
  });

  it('scope accepts barangay names or barangay ids and stores names', async () => {
    const b = (await call('GET', '/barangays', {})).json().items.find((x: { name: string }) => x.name === 'Bara');
    const res = await call('PUT', '/staff/users/mswdo2/grants', sa, {
      scope: [b.id, 'Tawad'],
      tabs: PEOPLE.find((p) => p.id === 'mswdo2')!.tabs,
    });
    assert.deepEqual(res.json().scope, ['Bara', 'Tawad']);
    assert.equal((await call('PUT', '/staff/users/mswdo2/grants', sa, { scope: ['Atlantis'], tabs: {} })).statusCode, 400);
  });

  it('inviting creates a sign-in identity with no access; it needs Grant; names are unique', async () => {
    const viewOnly = await giveEditorAccess(['View']);
    assert.equal(
      (await call('POST', '/staff/users', viewOnly, { name: 'X', email: 'x@milagros-admin.test' })).json().error.code,
      'MISSING_ACTION',
    );
    const res = await call('POST', '/staff/users', sa, { name: 'New admin 1', email: 'new.admin1@milagros-admin.test' });
    assert.equal(res.statusCode, 201, res.body);
    assert.match(res.json().person_id, /^invited-/);
    assert.deepEqual(res.json().person.tabs, {});
    const token = bearer(await signIn(app, 'new.admin1@milagros-admin.test'));
    const me = await call('GET', '/staff/me', token);
    assert.equal(me.statusCode, 200);
    assert.deepEqual(me.json().sidebar, []);
    assert.equal(
      (await call('POST', '/staff/users', sa, { name: 'new ADMIN 1', email: 'other@milagros-admin.test' })).json().error.code,
      'NAME_TAKEN',
    );
    assert.equal(
      (await call('POST', '/staff/users', sa, { name: 'Other', email: 'new.admin1@milagros-admin.test' })).json().error.code,
      'DUPLICATE',
    );
  });

  it('creation rejects view-as even when the viewed person has Grant, without calling the identity provider', async () => {
    await giveEditorAccess(['View', 'Grant']);
    const auth = app.deps.auth,
      original = auth.createIdentity;
    let calls = 0;
    auth.createIdentity = async () => {
      calls++;
      throw new Error('identity provider must not run');
    };
    try {
      const before = await app.deps.store.repo(C.staffProfiles).count();
      const res = await call(
        'POST',
        '/staff/users',
        { ...sa, 'x-view-as': 'editor1' },
        { name: 'Generated viewed create', email: 'viewed-create@milagros-admin.test' },
      );
      assert.equal(res.statusCode, 403, res.body);
      assert.equal(res.json().error.code, 'VIEW_AS_FORBIDDEN');
      assert.equal(calls, 0);
      assert.equal(await app.deps.store.repo(C.staffProfiles).count(), before);
    } finally {
      auth.createIdentity = original;
    }
  });

  it('unsupported identity creation returns the declared 501 envelope and creates no profile', async () => {
    const auth = app.deps.auth,
      original = auth.createIdentity;
    auth.createIdentity = async () => {
      throw new AuthError('NOT_SUPPORTED', 'Generated unsupported provider');
    };
    try {
      const before = await app.deps.store.repo(C.staffProfiles).count();
      const res = await call('POST', '/staff/users', sa, {
        name: 'Generated unsupported create',
        email: 'unsupported-create@milagros-admin.test',
      });
      assert.equal(res.statusCode, 501, res.body);
      assert.equal(res.json().error.code, 'NOT_SUPPORTED');
      assert.equal(await app.deps.store.repo(C.staffProfiles).count(), before);
      const spec = (await app.inject({ method: 'GET', url: '/openapi.json' })).json();
      assert(spec.paths['/api/v1/staff/users'].post.responses['501']);
    } finally {
      auth.createIdentity = original;
    }
  });

  it('rule: disabling a user revokes their tokens; re-enabling needs Grant', async () => {
    const victim = bearer(await signIn(app, email('tawad1')));
    assert.equal((await call('GET', '/staff/me', victim)).statusCode, 200);
    const revokeOnly = await giveEditorAccess(['View', 'Revoke']);
    const res = await call('PATCH', '/staff/users/tawad1', revokeOnly, { disabled: true });
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(res.json().disabled_at);
    const after = await call('GET', '/staff/me', victim);
    assert.equal(after.statusCode, 401);
    assert.equal(after.json().error.code, 'ACCOUNT_DISABLED');
    assert.equal((await call('PATCH', '/staff/users/tawad1', revokeOnly, { disabled: false })).json().error.code, 'MISSING_ACTION');
    assert.equal((await call('PATCH', '/staff/users/tawad1', sa, { disabled: false })).statusCode, 200);
    const old = await call('GET', '/staff/me', victim);
    assert.equal(old.json().error.code, 'TOKEN_REVOKED', 'old tokens stay revoked after re-enabling');
    assert.equal((await call('GET', '/staff/me', bearer(await signIn(app, email('tawad1'))))).statusCode, 200);
  });

  it('rule: a removed person is signed out and their id matches nobody', async () => {
    const created = (await call('POST', '/staff/users', sa, { name: 'Temp admin', email: 'temp@milagros-admin.test' })).json();
    const token = bearer(await signIn(app, 'temp@milagros-admin.test'));
    assert.equal((await call('DELETE', `/staff/users/${created.person_id}`, sa)).statusCode, 204);
    assert.equal((await call('GET', '/staff/me', token)).statusCode, 401);
    assert.equal((await call('GET', `/staff/users/${created.person_id}`, sa)).statusCode, 404);
    assert.equal((await call('POST', `/staff/view-as/${created.person_id}`, sa)).statusCode, 404, 'never falls back to anyone');
    assert.equal((await call('GET', '/staff/me', { ...sa, 'x-view-as': created.person_id })).statusCode, 404);
  });

  it('rename and retitle need Grant; stale expected_version → 409', async () => {
    const detail = (await call('GET', '/staff/users/tawad1', sa)).json();
    const ok = await call('PATCH', '/staff/users/tawad1', sa, {
      role_title: 'Barangay Secretary (acting)',
      expected_version: detail.version,
    });
    assert.equal(ok.statusCode, 200);
    const stale = await call('PATCH', '/staff/users/tawad1', sa, { name: 'Brgy. Tawad Staff One', expected_version: detail.version });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, 'VERSION_CONFLICT');
    assert.equal((await call('PATCH', '/staff/users/tawad1', sa, { name: 'Super Admin' })).json().error.code, 'NAME_TAKEN');
  });

  it('rule: only the Super Admin can view as someone; it is logged; actions while viewing as are logged under the real actor', async () => {
    const ed = await giveEditorAccess(['View', 'Grant', 'Revoke']);
    assert.equal((await call('POST', '/staff/view-as/mswdo2', ed)).json().error.code, 'VIEW_AS_FORBIDDEN');
    const start = await call('POST', '/staff/view-as/editor1', sa);
    assert.equal(start.statusCode, 200);
    assert.equal(start.json().person.id, 'editor1');
    // While viewing as editor1 (who now has Grant/Revoke), change mswdo2.
    const res = await call('PUT', '/staff/users/mswdo2/grants', { ...sa, 'x-view-as': 'editor1' }, { tabs: {} });
    assert.equal(res.statusCode, 200, res.body);
    const log = (await call('GET', '/staff/audit-log?limit=2', sa)).json().items;
    assert.equal(log[0].action, 'staff_user.grants.update');
    assert.equal(log[0].actor_person_id, 'sa');
    assert.equal(log[0].viewing_as_person_id, 'editor1');
    assert.equal(log[0].actor_label, 'Super Admin (viewing as Content Editor 1)');
    assert.equal(log[1].action, 'view_as.start');
    assert.equal(log[1].entity_id, 'editor1');
    // Viewing as someone does not let them edit that person's own access either.
    assert.equal(
      (await call('PUT', '/staff/users/editor1/grants', { ...sa, 'x-view-as': 'editor1' }, { tabs: {} })).json().error.code,
      'SELF_EDIT',
    );
  });

  it('rule: only the Super Admin can reset the sample access', async () => {
    const ed = await giveEditorAccess(['View', 'Grant', 'Revoke']);
    assert.equal((await call('POST', '/staff/access/reset', ed)).json().error.code, 'SUPER_ADMIN_ONLY');
    await call('PUT', '/staff/users/mswdo2/grants', sa, { tabs: {} });
    const res = await call('POST', '/staff/access/reset', sa);
    assert.deepEqual(res.json().reset.sort(), ['editor1', 'mswdo2']);
    assert.deepEqual(
      (await call('GET', '/staff/users/mswdo2', sa)).json().person,
      PEOPLE.find((p) => p.id === 'mswdo2'),
    );
  });

  it('audit log rows carry before/after, request id; newest first with a cursor; filters', async () => {
    await call('PUT', '/staff/users/mswdo2/grants', { ...sa, 'x-request-id': 'req-audit-1' }, { tabs: {} });
    const page1 = (await call('GET', '/staff/audit-log?entity_id=mswdo2&limit=1', sa)).json();
    assert.equal(page1.items[0].request_id, 'req-audit-1');
    assert.deepEqual(
      page1.items[0].before,
      PEOPLE.find((p) => p.id === 'mswdo2'),
    );
    assert.deepEqual(page1.items[0].after.tabs, {});
    assert.ok(page1.next_cursor);
    const page2 = (await call('GET', `/staff/audit-log?entity_id=mswdo2&limit=1&cursor=${page1.next_cursor}`, sa)).json();
    assert.notEqual(page2.items[0].id, page1.items[0].id);
    assert.equal((await call('GET', '/staff/audit-log?cursor=bogus', sa)).statusCode, 400);
  });

  it('a failed write leaves no audit row (same unit of work)', async () => {
    const n = await app.deps.store.repo(C.auditLog).count();
    await call('PUT', '/staff/users/mswdo2/grants', sa, { tabs: {}, expected_version: 9999 });
    assert.equal(await app.deps.store.repo(C.auditLog).count(), n);
  });
});
