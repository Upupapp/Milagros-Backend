// Administration, 26 Dec 2026 (R4, R12, R18, U15): one title for one role, a new name of a role reaches the people who hold
// it, a built-in role that was changed here can go back to how it came, deleting one and putting it back doesn't mark it as
// changed, and giving somebody the role they have already tells them nothing.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C, type RoleRow } from '../../src/data/collections.ts';
import { followRoleTitles } from '../../src/modules/access/admin.ts';
import { seedReference } from '../../src/seed/reference.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

interface Role {
  key: string;
  title: string;
  note: string | null;
  holders: string[];
  built_in: boolean;
  version: number;
  customized_at: string | null;
  grant: Record<string, { subs: string[]; items: Record<string, string[]> }>;
  contacts: unknown;
  offices: unknown;
  shipped: { title: string; note: string | null; grant: Role['grant'] } | null;
}

describe('roles: one name each, and back to how a built-in role came', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  const roles = async () => (await call('GET', '/staff/roles', sa)).json().items as Role[];
  const role = async (key: string) => (await call('GET', `/staff/roles/${key}`, sa)).json() as Role;
  const row = async (key: string) => (await app.deps.store.repo(C.roles).findOne({ key })) as RoleRow;
  const create = (title: string, more: object = {}) => call('POST', '/staff/roles', sa, { title, scope: 'lgu', grant: {}, ...more });
  const person = async (id: string) => (await call('GET', `/staff/users/${id}`, sa)).json();
  const lines = async (action: string) => app.deps.store.repo(C.auditLog).count({ action });
  const notices = async (id: string) => {
    const p = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: id }))!;
    return app.deps.store.repo(C.staffNotices).count({ user_id: p.user_id });
  };
  const member = async (name: string, email: string) => {
    const made = await call('POST', '/staff/users', sa, { name, email });
    assert.equal(made.statusCode, 201, made.body);
    return made.json().person.id as string;
  };
  const freeBuiltIn = async (skip: string[] = []) =>
    (await roles()).find((r) => r.built_in && !r.holders.length && Object.keys(r.grant).length > 1 && !skip.includes(r.key))!;

  before(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  after(() => app.close());

  it('a title is used once, whatever its capitals, accents and spaces; two long ones that start the same are two roles', async () => {
    const first = await create('Sample Peña Desk');
    assert.equal(first.statusCode, 201, first.body);
    const taken = { key: first.json().key as string, title: 'Sample Peña Desk', deleted: false };
    for (const title of ['sample pena  desk', 'SAMPLE PEÑA DESK', ' Sample Peña Desk ']) {
      const r = await create(title);
      assert.equal(r.statusCode, 409, title);
      assert.equal(r.json().error.code, 'DUPLICATE');
      assert.deepEqual(r.json().error.details, { field: 'title', role: taken });
    }
    // The same first 60 letters.
    const long = 'Municipal Social Welfare and Development Office staff for evacuation centers, ';
    const bacolod = await create(long + 'Bacolod');
    const tawad = await create(long + 'Tawad');
    assert.deepEqual([bacolod.statusCode, tawad.statusCode], [201, 201], tawad.body);
    assert.notEqual(tawad.json().key, bacolod.json().key);
    assert.match(tawad.json().key, /-2$/);
    assert.ok(tawad.json().key.length <= 60);
    // A key somebody sends is theirs to choose: a taken one is refused, and says who has it.
    const sent = await create('Another desk', { key: taken.key });
    assert.equal(sent.statusCode, 409);
    assert.deepEqual(sent.json().error.details, { field: 'key', role: taken });
  });

  it('renaming to a used title is refused; a double from before can still be changed; so can capitals of its own title', async () => {
    assert.equal((await create('Records desk')).statusCode, 201);
    const clash = await call('PATCH', '/staff/roles/records-desk', sa, { title: 'sample peña  DESK' });
    assert.equal(clash.statusCode, 409, clash.body);
    assert.equal(clash.json().error.details.role.title, 'Sample Peña Desk');
    assert.equal((await role('records-desk')).title, 'Records desk');
    assert.equal((await call('PATCH', '/staff/roles/records-desk', sa, { title: 'Records Desk' })).json().title, 'Records Desk');
    await app.deps.store.repo(C.roles).update((await row('records-desk')).id, { title: 'Sample Peña Desk' });
    const double = await call('PATCH', '/staff/roles/records-desk', sa, { title: 'Sample Peña Desk', note: 'Which one is right?' });
    assert.equal(double.statusCode, 200, double.body);
    assert.equal((await call('DELETE', '/staff/roles/records-desk', sa)).statusCode, 204);
  });

  it('a deleted built-in role: its title can be used, and then it can’t be put back beside the new one', async () => {
    const free = await freeBuiltIn();
    assert.equal((await call('DELETE', `/staff/roles/${free.key}`, sa)).statusCode, 204);
    assert.equal((await create(free.title, { key: 'in-its-place' })).statusCode, 201);
    const back = await call('POST', `/staff/roles/${free.key}/restore`, sa);
    assert.equal(back.statusCode, 409, back.body);
    assert.equal(back.json().error.details.role.key, 'in-its-place');
    assert.equal((await call('DELETE', '/staff/roles/in-its-place', sa)).statusCode, 204);
    assert.equal((await call('POST', `/staff/roles/${free.key}/restore`, sa)).statusCode, 200);
  });

  it('a new name reaches everyone who holds the role; what they can do stays, and nobody gets a notice', async () => {
    const made = await create('Relief encoder', { grant: { tulong: { subs: ['applications'], items: { 'Food AICS': ['View'] } } } });
    assert.equal(made.statusCode, 201, made.body);
    for (const id of ['editor1', 'tawad1'])
      assert.equal((await call('POST', `/staff/users/${id}/apply-role`, sa, { role_key: 'relief-encoder' })).statusCode, 200);
    const before = [await person('editor1'), await person('tawad1')];
    const told = [await notices('editor1'), await notices('tawad1')];
    const renamed = await call('PATCH', '/staff/roles/relief-encoder', sa, { title: 'Social Welfare Assistant' });
    assert.equal(renamed.statusCode, 200, renamed.body);
    for (const [i, id] of ['editor1', 'tawad1'].entries()) {
      const now = await person(id);
      assert.deepEqual([now.role, now.role_key], ['Social Welfare Assistant', 'relief-encoder']);
      assert.deepEqual(now.person.tabs, before[i].person.tabs);
      assert.deepEqual(now.scope, before[i].scope);
      assert.equal(await notices(id), told[i]);
    }
    assert.deepEqual((await role('relief-encoder')).holders.sort(), ['editor1', 'tawad1']);
  });

  it('at start: a name that changed without its people reaches them, once; sample people keep their own titles', async () => {
    const id = await member('Sample Encoder 1', 'encoder1@milagros-admin.test');
    assert.equal((await call('POST', `/staff/users/${id}/apply-role`, sa, { role_key: 'relief-encoder' })).statusCode, 200);
    const samples = (await app.deps.store.repo(C.staffProfiles).all()).filter((p) => p.person_id !== id).map((p) => p.role_title);
    await app.deps.store.repo(C.roles).update((await row('relief-encoder')).id, { title: 'Relief Desk Encoder' });
    assert.deepEqual(await followRoleTitles(app.deps.store), [id]);
    assert.equal((await person(id)).role, 'Relief Desk Encoder');
    assert.deepEqual(await followRoleTitles(app.deps.store), []);
    const written = await app.deps.store.repo(C.auditLog).all({ entity_id: id, action: 'staff_user.update' });
    assert.deepEqual(
      written.map((l) => [l.actor_name, l.before, l.after]),
      [['system', { role: 'Social Welfare Assistant' }, { role: 'Relief Desk Encoder' }]],
    );
    assert.deepEqual(
      (await app.deps.store.repo(C.staffProfiles).all()).filter((p) => p.person_id !== id).map((p) => p.role_title),
      samples,
    );
  });

  it('a title typed for one person, which the role never had, stays: at a start and when the role gets a new name', async () => {
    const id = await member('Sample Encoder 3', 'encoder3@milagros-admin.test');
    assert.equal((await call('POST', `/staff/users/${id}/apply-role`, sa, { role_key: 'relief-encoder' })).statusCode, 200);
    // Until 19 Dec 2026 somebody given another title kept the role.
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: id }))!;
    await app.deps.store.repo(C.staffProfiles).update(profile.id, { role_title: 'Relief focal person' });
    assert.deepEqual(await followRoleTitles(app.deps.store), []);
    const renamed = await call('PATCH', '/staff/roles/relief-encoder', sa, { title: 'Relief Records Encoder' });
    assert.equal(renamed.statusCode, 200, renamed.body);
    assert.deepEqual(await followRoleTitles(app.deps.store), []);
    const now = await person(id);
    assert.deepEqual([now.role, now.role_key], ['Relief focal person', 'relief-encoder']);
    // The others were called by its last name, or by an earlier one.
    const others = (await role('relief-encoder')).holders.filter((h) => h !== id);
    assert.equal(others.length, 3);
    for (const other of others) assert.equal((await person(other)).role, 'Relief Records Encoder', other);
  });

  it('a built-in role that a new version of the server calls something else: the log keeps the old name, and its people follow', async () => {
    const { title } = await role('peso-staff');
    const id = await member('Sample Encoder 4', 'encoder4@milagros-admin.test');
    assert.equal((await call('POST', `/staff/users/${id}/apply-role`, sa, { role_key: 'peso-staff' })).statusCode, 200);
    // As the version before had it.
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: id }))!;
    await app.deps.store.repo(C.roles).update((await row('peso-staff')).id, { title: 'PESO office staff' });
    await app.deps.store.repo(C.staffProfiles).update(profile.id, { role_title: 'PESO office staff' });
    await seedReference(app.deps.store);
    assert.equal((await role('peso-staff')).title, title);
    const written = await app.deps.store.repo(C.auditLog).all({ entity_id: 'peso-staff', action: 'role.update' });
    assert.deepEqual(
      written.map((l) => [l.actor_name, l.before, l.after]),
      [['system', { title: 'PESO office staff' }, { title }]],
    );
    assert.deepEqual(await followRoleTitles(app.deps.store), [id]);
    assert.equal((await person(id)).role, title);
  });

  it('a built-in role changed here says what it was, and goes back to it; its people keep what they have', async () => {
    const was = await role('mswdo-staff');
    assert.equal(was.shipped, null, 'unchanged');
    assert.ok(was.holders.includes('mswdo2'));
    const office = (await app.deps.store.repo(C.offices).find({ limit: 1 }))[0]!;
    const grant = structuredClone(was.grant);
    grant['payments'] = { subs: ['transactions'], items: { Transactions: ['View'] } };
    const changed = await call('PATCH', '/staff/roles/mswdo-staff', sa, {
      title: 'Social worker',
      note: 'Changed by the LGU',
      grant,
      contacts: { lgu: true, office_ids: [], barangay_ids: [] },
      offices: { relief: { mode: 'list', office_ids: [office.id] } },
    });
    assert.equal(changed.statusCode, 200, changed.body);
    assert.deepEqual(changed.json().shipped.grant, was.grant);
    assert.deepEqual([changed.json().shipped.title, changed.json().shipped.note], [was.title, was.note]);
    const holder = await person('mswdo2');
    assert.equal(holder.role, 'Social worker');

    const stale = await call('POST', '/staff/roles/mswdo-staff/reset', sa, { expected_version: was.version });
    assert.equal(stale.json().error.code, 'VERSION_CONFLICT');
    const back = await call('POST', '/staff/roles/mswdo-staff/reset', sa, { expected_version: changed.json().version });
    assert.equal(back.statusCode, 200, back.body);
    const { version: _v, ...now } = back.json();
    const { version: _w, ...then } = was;
    assert.deepEqual({ ...now, holders: [] }, { ...then, holders: [] });
    assert.deepEqual((await person('mswdo2')).person.tabs, holder.person.tabs);
    assert.equal((await person('mswdo2')).role, was.title);
    assert.equal(await lines('role.reset'), 1);

    // Once more changes nothing.
    const again = await call('POST', '/staff/roles/mswdo-staff/reset', sa, {});
    assert.equal(again.statusCode, 200, again.body);
    assert.equal(again.json().version, back.json().version);
    assert.equal(await lines('role.reset'), 1);

    // From now on it follows the server's list again.
    await app.deps.store.repo(C.roles).update((await row('mswdo-staff')).id, { note: 'As an older server had it' });
    await seedReference(app.deps.store);
    assert.equal((await role('mswdo-staff')).note, was.note);
  });

  it('who may put it back: Grant, and Revoke too when something comes off; not for a role made here or a deleted one', async () => {
    const free = await freeBuiltIn();
    const grant = structuredClone(free.grant);
    grant['payments'] = { subs: ['transactions'], items: { Transactions: ['View', 'Refund'] } };
    const give = async (actions: string[]) => {
      const r = await call('PUT', '/staff/users/editor1/grants', sa, {
        tabs: { access: { subs: ['roles', 'permissions'], items: { Roles: ['View'], Permissions: actions } } },
      });
      assert.equal(r.statusCode, 200, r.body);
      return bearer(await signIn(app, staff('editor1')));
    };
    assert.equal((await call('PATCH', `/staff/roles/${free.key}`, sa, { note: 'Changed' })).statusCode, 200);
    const reset = (h: H, key = free.key) => call('POST', `/staff/roles/${key}/reset`, h, {});
    assert.equal((await reset(await give(['View']))).json().error.details.action, 'Grant');
    // Only words were changed: Grant is enough.
    assert.equal((await reset(await give(['View', 'Grant']))).statusCode, 200);
    assert.equal((await call('PATCH', `/staff/roles/${free.key}`, sa, { grant })).statusCode, 200);
    assert.equal((await reset(await give(['View', 'Grant']))).json().error.details.action, 'Revoke');
    assert.equal((await reset(await give(['View', 'Grant', 'Revoke']))).statusCode, 200);

    assert.equal((await reset(sa, 'relief-encoder')).statusCode, 404);
    assert.equal((await call('DELETE', `/staff/roles/${free.key}`, sa)).statusCode, 204);
    assert.equal((await reset(sa)).statusCode, 404);
    assert.equal((await call('POST', `/staff/roles/${free.key}/restore`, sa)).statusCode, 200);
  });

  it('deleted and put back: an unchanged role stays unchanged, a changed one comes back as it was', async () => {
    const repo = app.deps.store.repo(C.roles);
    const free = await freeBuiltIn();
    const other = await freeBuiltIn([free.key]);
    assert.equal(free.customized_at, null);
    assert.equal((await call('DELETE', `/staff/roles/${free.key}`, sa)).statusCode, 204);
    assert.equal((await row(free.key)).customized_at ?? null, null);
    // A restart meanwhile leaves the deleted role as it is.
    await repo.update((await row(free.key)).id, { note: 'As it was when deleted' });
    await seedReference(app.deps.store);
    const back = await call('POST', `/staff/roles/${free.key}/restore`, sa);
    assert.deepEqual([back.json().note, back.json().customized_at], ['As it was when deleted', null]);
    await seedReference(app.deps.store);
    assert.equal((await role(free.key)).note, free.note, 'and it follows the server’s list again');

    // Deleted before 26 Dec 2026: the server wrote the same time into both.
    const at = '2026-12-20T01:00:00.000Z';
    await repo.update((await row(free.key)).id, { deleted_at: at, customized_at: at });
    assert.equal((await call('POST', `/staff/roles/${free.key}/restore`, sa)).json().customized_at, null);

    const edited = await call('PATCH', `/staff/roles/${other.key}`, sa, { note: 'Changed by the LGU' });
    assert.equal((await call('DELETE', `/staff/roles/${other.key}`, sa)).statusCode, 204);
    const again = await call('POST', `/staff/roles/${other.key}/restore`, sa);
    assert.deepEqual([again.json().note, again.json().customized_at], ['Changed by the LGU', edited.json().customized_at]);
  });

  it('giving somebody the role they have already saves nothing and tells them nothing', async () => {
    const id = await member('Sample Encoder 2', 'encoder2@milagros-admin.test');
    const give = (body: object) => call('POST', `/staff/users/${id}/apply-role`, sa, body);
    const first = await give({ role_key: 'barangay-secretary', barangays: ['Tawad', 'Bacolod'] });
    assert.equal(first.statusCode, 200, first.body);
    const saved = [first.json().version, await lines('staff_user.role.apply'), await notices(id)];
    for (const body of [{ role_key: 'barangay-secretary' }, { role_key: 'barangay-secretary', barangays: ['Bacolod', 'Tawad'] }]) {
      const again = await give(body);
      assert.equal(again.statusCode, 200, again.body);
      assert.deepEqual([again.json().version, await lines('staff_user.role.apply'), await notices(id)], saved);
    }
    assert.equal((await give({ role_key: 'barangay-secretary', expected_version: saved[0]! - 1 })).statusCode, 409);
    const moved = await give({ role_key: 'barangay-secretary', barangays: ['Tawad'] });
    assert.deepEqual(moved.json().scope, ['Tawad']);
    assert.equal(await notices(id), saved[2]! + 1);
  });
});
