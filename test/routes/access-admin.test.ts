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
    delete (less as Record<string, unknown>).tulong;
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

  it('apply-role with barangays (portal, 19 Dec 2026): role and barangays in one write and one audit entry; checked like scope', async () => {
    const bara = (await call('GET', '/barangays', {})).json().items.find((x: { name: string }) => x.name === 'Bara');
    const entries = async () => (await app.deps.store.repo(C.auditLog).all({ entity: 'staff_user', entity_id: 'mswdo2' })).length;
    const before = (await call('GET', '/staff/users/mswdo2', sa)).json();
    assert.deepEqual(before.scope, ['Tawad', 'Bacolod']);
    const n = await entries();
    const res = await call('POST', '/staff/users/mswdo2/apply-role', sa, {
      role_key: 'barangay-secretary',
      barangays: [bara.id, 'Tawad', bara.id],
      expected_version: before.version,
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json().scope, ['Bara', 'Tawad'], 'exactly the list, stored as names, each once');
    assert.deepEqual(res.json().person.scope, ['Bara', 'Tawad']);
    assert.equal(res.json().person.roleKey, 'barangay-secretary');
    assert.equal(res.json().version, before.version + 1, 'one write');
    assert.equal(await entries(), n + 1, 'one audit entry');
    const [row] = (await call('GET', '/staff/audit-log?entity_id=mswdo2&limit=1', sa)).json().items;
    assert.equal(row.action, 'staff_user.role.apply');
    assert.deepEqual(row.before.scope, ['Tawad', 'Bacolod']);
    assert.deepEqual(row.after.scope, ['Bara', 'Tawad']);
    assert.equal(row.after.roleKey, 'barangay-secretary');

    // Without barangays nothing changes: a barangay role keeps the barangays the person had. [] chooses none.
    assert.deepEqual((await call('POST', '/staff/users/mswdo2/apply-role', sa, { role_key: 'barangay-secretary' })).json().scope, [
      'Bara',
      'Tawad',
    ]);
    assert.deepEqual(
      (await call('POST', '/staff/users/mswdo2/apply-role', sa, { role_key: 'barangay-secretary', barangays: [] })).json().scope,
      [],
    );

    // Refused before anything is written: a whole-LGU role, an unknown barangay. The field is named for the form.
    const version = (await call('GET', '/staff/users/mswdo2', sa)).json().version;
    const m = await entries();
    for (const body of [
      { role_key: 'auditor', barangays: [bara.id] },
      { role_key: 'auditor', barangays: [] },
      { role_key: 'barangay-secretary', barangays: ['Atlantis'] },
      { role_key: 'barangay-secretary', barangays: ['00000000-0000-5000-8000-000000000000'] },
    ]) {
      const bad = await call('POST', '/staff/users/mswdo2/apply-role', sa, body);
      assert.equal(bad.statusCode, 400, JSON.stringify(body));
      assert.equal(bad.json().error.code, 'VALIDATION_FAILED');
      assert.equal(bad.json().error.details[0].path, '/barangays');
    }
    assert.equal((await call('GET', '/staff/users/mswdo2', sa)).json().version, version);
    assert.equal(await entries(), m);
  });

  it('apply-role with barangays also needs the Permissions page, as setting barangays on PUT grants does', async () => {
    const ed = await giveEditorAccess(['View', 'Grant', 'Revoke']);
    // Grant and Revoke on Permissions without the Permissions page (stored as is; the editor never saves this shape).
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'editor1' }))!;
    const row = (await app.deps.store.repo(C.staffGrants).findOne({ staff_id: profile.id, tab: 'access' }))!;
    await app.deps.store.repo(C.staffGrants).update(row.id, { subs: row.subs.filter((s) => s !== 'permissions') });
    const res = await call('POST', '/staff/users/mswdo2/apply-role', ed, { role_key: 'barangay-secretary', barangays: ['Tawad'] });
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(res.json().error.code, 'NO_ACCESS');
    assert.equal((await call('POST', '/staff/users/mswdo2/apply-role', ed, { role_key: 'barangay-secretary' })).statusCode, 200);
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

  it('an email that is already used says so at the email, and what kind of account has it; only somebody with Grant hears it', async () => {
    const make = (headers: H, used: string, name = 'Generated email twin') => call('POST', '/staff/users', headers, { name, email: used });
    const kept = async () => [await app.deps.store.repo(C.staffProfiles).count(), await app.deps.store.repo(C.auditLog).count()];
    const twin = 'email.twin@milagros-admin.test';
    const made = (await make(sa, twin, 'Generated first owner')).json();
    const refused = async (used: string) => {
      const before = await kept();
      const r = await make(sa, used);
      assert.deepEqual([r.statusCode, r.json().error.code, r.json().error.details.field], [409, 'DUPLICATE', 'email']);
      assert.deepEqual(await kept(), before, 'nothing is made and nothing is written');
      assert.doesNotMatch(r.body, /Perlita|Generated first owner/i);
      return r.json().error.details.account;
    };
    assert.equal(await refused(twin.toUpperCase()), 'staff');
    assert.equal((await call('PATCH', `/staff/users/${made.person_id}`, sa, { disabled: true })).statusCode, 200);
    assert.equal(await refused(twin), 'staff', 'also when it is turned off');
    assert.equal((await call('DELETE', `/staff/users/${made.person_id}`, sa)).statusCode, 204);
    assert.equal(await refused(twin), 'deleted', 'a deleted staff account keeps its email');
    assert.equal(await refused(PERLITA), 'resident');
    const other = await make(await giveEditorAccess(['View']), PERLITA);
    assert.deepEqual([other.statusCode, other.json().error.code, other.json().error.details?.account], [403, 'MISSING_ACTION', undefined]);
  });

  it('a second space makes no second name: names are kept and compared with one space between the words', async () => {
    const first = await call('POST', '/staff/users', sa, { name: ' Generated   space  A ', email: 'space.a@milagros-admin.test' });
    assert.equal(first.statusCode, 201, first.body);
    assert.equal(first.json().name, 'Generated space A');
    const twin = await call('POST', '/staff/users', sa, { name: 'Generated  SPACE A', email: 'space.b@milagros-admin.test' });
    assert.deepEqual([twin.statusCode, twin.json().error.code], [409, 'NAME_TAKEN']);
    const renamed = await call('PATCH', '/staff/users/mswdo2', sa, { name: 'generated space  a' });
    assert.deepEqual([renamed.statusCode, renamed.json().error.code], [409, 'NAME_TAKEN']);
    // Their own name with one space more is no change: nothing is saved.
    const same = await call('PATCH', `/staff/users/${first.json().person_id}`, sa, { name: 'Generated  space A' });
    assert.deepEqual([same.statusCode, same.json().name, same.json().version], [200, 'Generated space A', first.json().version]);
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
      assert.equal(res.json().error.code, 'VIEW_AS_READ_ONLY');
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

  it('rule: only the Super Admin can view as someone; it is logged; and it is to look only (decided 26 Dec 2026)', async () => {
    const ed = await giveEditorAccess(['View', 'Grant', 'Revoke']);
    assert.equal((await call('POST', '/staff/view-as/mswdo2', ed)).json().error.code, 'VIEW_AS_FORBIDDEN');
    const start = await call('POST', '/staff/view-as/editor1', sa);
    assert.equal(start.statusCode, 200);
    assert.equal(start.json().person.id, 'editor1');
    // While viewing as editor1 (who now has Grant/Revoke): the pages open, and nothing is changed, whoever it is for.
    const looking = { ...sa, 'x-view-as': 'editor1' };
    assert.equal((await call('GET', '/staff/users', looking)).statusCode, 200);
    const mswdo2 = (await call('GET', '/staff/users/mswdo2', sa)).json();
    for (const [m, url, body] of [
      ['PUT', '/staff/users/mswdo2/grants', { tabs: {} }],
      ['PUT', '/staff/users/editor1/grants', { tabs: {} }],
      ['PATCH', '/staff/users/mswdo2', { disabled: true }],
      ['DELETE', '/staff/users/mswdo2', undefined],
    ] as const) {
      const r = await call(m, url, looking, body);
      assert.deepEqual([r.statusCode, r.json().error.code], [403, 'VIEW_AS_READ_ONLY'], `${m} ${url}`);
    }
    assert.deepEqual((await call('GET', '/staff/users/mswdo2', sa)).json(), mswdo2);
    const log = (await call('GET', '/staff/audit-log?limit=1', sa)).json().items;
    assert.deepEqual([log[0].action, log[0].entity_id, log[0].actor_person_id], ['view_as.start', 'editor1', 'sa']);
    // Going on to somebody else works from there too, and the own view changes things again.
    assert.equal((await call('POST', '/staff/view-as/mswdo2', looking)).statusCode, 200);
    assert.equal((await call('PUT', '/staff/users/mswdo2/grants', sa, { tabs: {} })).statusCode, 200);
  });

  it('rule: only the Super Admin gives the right to give access; whoever holds it keeps it when something else is changed', async () => {
    const ed = await giveEditorAccess(['View', 'Grant', 'Revoke']);
    const permissions = (actions: string[]) => ({
      access: { subs: ['permissions'], items: { Permissions: actions } },
    });
    for (const right of ['Grant', 'Revoke']) {
      const r = await call('PUT', '/staff/users/mswdo2/grants', ed, { tabs: permissions(['View', right]) });
      assert.deepEqual([r.statusCode, r.json().error?.code], [403, 'ACCESS_RIGHT_SUPER_ADMIN_ONLY'], right);
    }
    const role = await call('POST', '/staff/roles', ed, { title: 'Quiet helper', scope: 'lgu', grant: permissions(['View', 'Grant']) });
    assert.deepEqual([role.statusCode, role.json().error?.code], [403, 'ACCESS_RIGHT_SUPER_ADMIN_ONLY'], 'nor hidden in a role');
    // Opening the page only is something they may pass on.
    assert.equal((await call('PUT', '/staff/users/mswdo2/grants', ed, { tabs: permissions(['View']) })).statusCode, 200);
    assert.equal((await call('PUT', '/staff/users/mswdo2/grants', sa, { tabs: permissions(['View', 'Grant']) })).statusCode, 200);
    // They hold it already: another change by editor1 leaves it, and taking it away is allowed.
    const more = { ...permissions(['View', 'Grant']), directory: { subs: ['hours'], items: { 'Office hours': ['View'] } } };
    const kept = await call('PUT', '/staff/users/mswdo2/grants', ed, { tabs: more });
    assert.equal(kept.statusCode, 200, kept.body);
    assert.equal((await call('PUT', '/staff/users/mswdo2/grants', ed, { tabs: permissions(['View']) })).statusCode, 200);
  });

  it('rule: staff limited to some barangays manage only the staff of these barangays', async () => {
    await giveEditorAccess(['View', 'Grant', 'Revoke']);
    const mine = (await call('GET', '/staff/users/editor1', sa)).json().person;
    assert.equal((await call('PUT', '/staff/users/editor1/grants', sa, { tabs: mine.tabs, scope: ['Tawad', 'Bara'] })).statusCode, 200);
    const ed = bearer(await signIn(app, email('editor1')));
    const refused = async (m: string, url: string, body?: unknown) => {
      const r = await call(m, url, ed, body);
      assert.deepEqual([r.statusCode, r.json().error?.code], [403, 'STAFF_OUT_OF_SCOPE'], `${m} ${url} ${r.body}`);
      assert.match(r.json().error.message, /only the staff of .*Tawad/);
    };
    const tawad = (await call('GET', '/staff/users/tawad1', sa)).json().person;
    assert.deepEqual(tawad.scope, ['Tawad']);
    // mswdo2 works for the whole municipality.
    await refused('PUT', '/staff/users/mswdo2/grants', { tabs: {} });
    await refused('POST', '/staff/users/mswdo2/apply-role', { role_key: 'auditor' });
    await refused('PATCH', '/staff/users/mswdo2', { disabled: true });
    await refused('DELETE', '/staff/users/mswdo2');
    // Their own barangay's staff: yes, and never beyond their own barangays.
    assert.equal((await call('PUT', '/staff/users/tawad1/grants', ed, { tabs: {} })).statusCode, 200);
    await refused('PUT', '/staff/users/tawad1/grants', { tabs: {}, scope: 'lgu' });
    await refused('PUT', '/staff/users/tawad1/grants', { tabs: {}, scope: ['Tawad', 'Bangad'] });
    const made = await call('POST', '/staff/users', ed, { name: 'Bara Helper', email: 'bara.helper@milagros-admin.test' });
    assert.equal(made.statusCode, 201, made.body);
    assert.deepEqual([...made.json().person.scope].sort(), ['Bara', 'Tawad'], 'a new account is for the barangays of who made it');
    // Roles are everybody's: looking is fine, changing one is for the whole municipality.
    assert.equal((await call('GET', '/staff/roles', ed)).statusCode, 200);
    for (const [m, u, b] of [
      ['POST', '/staff/roles', { title: 'Barangay helper', scope: 'barangay', grant: {} }],
      ['PATCH', '/staff/roles/auditor', { note: 'Changed by a barangay' }],
      ['DELETE', '/staff/roles/auditor', undefined],
    ] as const) {
      const r = await call(m, u, ed, b);
      assert.deepEqual([r.statusCode, r.json().error?.code], [403, 'STAFF_OUT_OF_SCOPE'], `${m} ${u} ${r.body}`);
    }
    await refused('POST', '/staff/users', { name: 'Town Helper', email: 'town.helper@milagros-admin.test', scope: 'lgu' });
    assert.equal(await app.deps.store.repo(C.users).findOne({ email: 'town.helper@milagros-admin.test' }), null);
  });

  it('rule: a Super Admin turns another one off and on, never themselves, and changes nothing else of them', async () => {
    const made = (await call('POST', '/staff/users', sa, { name: 'Second Super', email: 'second.super@milagros-admin.test' })).json();
    const profiles = app.deps.store.repo(C.staffProfiles);
    const row = (await profiles.findOne({ person_id: made.person_id }))!;
    await app.deps.store.run((tx) => tx.repo(C.staffProfiles).update(row.id, { super_admin: true }));
    const second = bearer(await signIn(app, 'second.super@milagros-admin.test'));
    const url = '/staff/users/' + made.person_id;
    const code = async (h: H, m: string, u: string, body?: unknown) => (await call(m, u, h, body)).json()?.error?.code;
    assert.equal(await code(sa, 'PATCH', '/staff/users/sa', { disabled: true }), 'SUPER_ADMIN_IMMUTABLE');
    assert.equal(await code(second, 'PATCH', url, { disabled: true }), 'SUPER_ADMIN_IMMUTABLE');
    assert.equal(await code(sa, 'PATCH', url, { disabled: true, name: 'Someone' }), 'SUPER_ADMIN_IMMUTABLE');
    assert.equal(await code(sa, 'DELETE', url), 'SUPER_ADMIN_IMMUTABLE');
    const ed = await giveEditorAccess(['View', 'Grant', 'Revoke']);
    assert.equal(await code(ed, 'PATCH', url, { disabled: true }), 'SUPER_ADMIN_IMMUTABLE');
    const off = await call('PATCH', url, sa, { disabled: true });
    assert.equal(off.statusCode, 200, off.body);
    assert.ok(off.json().disabled_at);
    // The one turned off is out at once, and can't turn the other one off any more.
    assert.equal(await code(second, 'PATCH', '/staff/users/sa', { disabled: true }), 'ACCOUNT_DISABLED');
    const on = await call('PATCH', url, sa, { disabled: false });
    assert.deepEqual([on.statusCode, on.json().disabled_at], [200, null]);
    const log = (await call('GET', '/staff/audit-log?limit=2', sa)).json().items;
    assert.deepEqual(
      log.map((x: { entity_id: string }) => x.entity_id),
      [made.person_id, made.person_id],
    );
  });

  it('rule: when somebody was last in the portal shows only to those who manage staff accounts', async () => {
    const seen = async (h: H, id: string) =>
      (await call('GET', '/staff/users', h)).json().items.find((u: { person_id: string }) => u.person_id === id);
    assert.equal((await seen(sa, 'tawad1')).last_in_at, null, 'not since it is recorded');
    const from = app.deps.clock.now().toISOString();
    const session = await call('POST', '/auth/sign-in', {}, { method: 'password', identifier: email('tawad1'), password: 'demo' });
    assert.equal(session.statusCode, 200, session.body);
    const first = (await seen(sa, 'tawad1')).last_in_at;
    assert.ok(first >= from, first);
    // The portal stays signed in for days: a new access token counts too.
    const again = await call('POST', '/auth/refresh', {}, { refresh_token: session.json().refresh_token });
    assert.equal(again.statusCode, 200, again.body);
    assert.ok((await seen(sa, 'tawad1')).last_in_at >= first);
    const viewOnly = await giveEditorAccess(['View']);
    assert.equal('last_in_at' in (await seen(viewOnly, 'editor1')), false);
    const revokes = await giveEditorAccess(['View', 'Revoke']);
    assert.equal('last_in_at' in (await seen(revokes, 'editor1')), true);
    assert.equal('last_in_at' in (await call('GET', '/staff/users/editor1', revokes)).json(), true);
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

  it('audit log entries for a role or a staff account say whether it is gone (entity_deleted); one read per kind per page', async () => {
    type Entry = { action: string; entity: string; entity_id: string | null; entity_deleted?: boolean };
    const log = async (q: string) => (await call('GET', `/staff/audit-log?limit=500&${q}`, sa)).json().items as Entry[];
    const flags = async (q: string) => [...new Set((await log(q)).map((e) => e.entity_deleted))];

    // A role added here and deleted: gone.
    assert.equal(
      (await call('POST', '/staff/roles', sa, { key: 'gone-audit', title: 'Gone Audit', scope: 'lgu', grant: {} })).statusCode,
      201,
    );
    assert.deepEqual(await flags('entity=role&entity_id=gone-audit'), [false]);
    assert.equal((await call('DELETE', '/staff/roles/gone-audit', sa)).statusCode, 204);
    assert.deepEqual(await flags('entity=role&entity_id=gone-audit'), [true]);

    // A built-in role is kept as removed (deleted_at): gone until it is restored.
    const roles = (await call('GET', '/staff/roles', sa)).json().items as { key: string; built_in: boolean; holders: string[] }[];
    const free = roles.find((r) => r.built_in && !r.holders.length && !['auditor', 'barangay-secretary'].includes(r.key))!;
    assert.equal((await call('DELETE', `/staff/roles/${free.key}`, sa)).statusCode, 204);
    assert.deepEqual(await flags(`entity=role&entity_id=${free.key}`), [true]);
    assert.equal((await call('POST', `/staff/roles/${free.key}/restore`, sa)).statusCode, 200);
    assert.deepEqual(await flags(`entity=role&entity_id=${free.key}`), [false]);

    // A removed staff account: gone. One that exists: not.
    const temp = (await call('POST', '/staff/users', sa, { name: 'Gone admin', email: 'gone.admin@milagros-admin.test' })).json();
    assert.deepEqual(await flags(`entity_id=${temp.person_id}`), [false]);
    assert.equal((await call('DELETE', `/staff/users/${temp.person_id}`, sa)).statusCode, 204);
    assert.deepEqual(await flags(`entity_id=${temp.person_id}`), [true]);
    await call('PUT', '/staff/users/mswdo2/grants', sa, { tabs: {} });
    assert.deepEqual(await flags('entity=staff_user&entity_id=mswdo2'), [false]);

    // No entity id, or any other entity: the field is left out.
    assert.ok((await log('action=access.reset')).length > 0);
    assert.ok((await log('action=access.reset')).every((e) => !('entity_deleted' in e)));
    await app.deps.store.repo(C.auditLog).insert({
      actor_user_id: null,
      actor_person_id: null,
      actor_name: 'system',
      viewing_as_person_id: null,
      viewing_as_name: null,
      action: 'office.update',
      entity: 'office',
      entity_id: 'gone-audit',
      before: null,
      after: null,
      request_id: null,
      ip: null,
    });
    const other = await log('entity=office&entity_id=gone-audit');
    assert.equal(other.length, 1);
    assert.ok(!('entity_deleted' in other[0]!));

    // One roles read and one staff profiles read for the whole page, however many entries it has.
    const store = app.deps.store;
    const finds: Record<string, number> = {};
    const orig = store.repo.bind(store);
    (store as { repo: typeof store.repo }).repo = ((spec: Parameters<typeof store.repo>[0]) => {
      const r = orig(spec);
      if (spec.name !== C.roles.name && spec.name !== C.staffProfiles.name) return r;
      return new Proxy(r, {
        get: (t, k) => {
          if (k === 'find' || k === 'all') finds[`${spec.name}.${k}`] = (finds[`${spec.name}.${k}`] ?? 0) + 1;
          const v = (t as never)[k];
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
      });
    }) as typeof store.repo;
    try {
      const page = await log('');
      assert.ok(page.filter((e) => e.entity === 'role' || e.entity === 'staff_user').length > 5);
      assert.deepEqual(finds, { [`${C.roles.name}.find`]: 1, [`${C.staffProfiles.name}.find`]: 1 });
    } finally {
      (store as { repo: typeof store.repo }).repo = orig;
    }
  });

  it('a failed write leaves no audit row (same unit of work)', async () => {
    const n = await app.deps.store.repo(C.auditLog).count();
    await call('PUT', '/staff/users/mswdo2/grants', sa, { tabs: {}, expected_version: 9999 });
    assert.equal(await app.deps.store.repo(C.auditLog).count(), n);
  });
});
