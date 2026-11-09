// Office assignment reads and write rules (IG-09, P1-PRE-01): the GET lists the portal reads instead of the audit log,
// and the access-control rules on the command, alert, damage and report writes (no self, no Super Admin, no view-as).
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';

type H = Record<string, string>;
const email = (id: string) => `${id}@milagros-admin.test`;
const FOUR = [
  { key: 'command', path: '/staff/command-office-access', spec: C.commandAccess },
  { key: 'alert', path: '/staff/alert-office-access', spec: C.alertAccess },
  { key: 'damage', path: '/staff/damage-office-access', spec: C.damageAccess },
  { key: 'report', path: '/staff/report-office-access', spec: C.reportAccess },
] as const;

describe('office assignments: reads and write rules', () => {
  let app: FastifyInstance;
  let sa: H;
  let offices: string[];
  const call = (method: string, url: string, headers: H, payload?: unknown) =>
    app.inject({ method: method as 'GET', url: `/api/v1${url}`, headers, ...(payload === undefined ? {} : { payload: payload as object }) });

  /** A synthetic non-Super Admin administrator: editor1 with the listed Permissions actions only. */
  async function administrator(actions: string[]) {
    const cur = (await call('GET', '/staff/users/editor1', sa)).json().person;
    const access = actions.length
      ? { subs: ['admin-users', 'permissions'], items: { 'Admin users': ['View'], Permissions: actions } }
      : { subs: ['admin-users'], items: { 'Admin users': ['View'] } };
    const res = await call('PUT', '/staff/users/editor1/grants', sa, { tabs: { ...cur.tabs, access } });
    assert.equal(res.statusCode, 200, res.body);
    return bearer(await signIn(app, email('editor1')));
  }
  const version = async (spec: (typeof FOUR)[number]['spec'], person: string) => (await app.deps.store.repo(spec).findOne({ person_id: person }))?.version ?? 0;
  const counts = async () => ({
    audit: await app.deps.store.repo(C.auditLog).count(),
    rows: await Promise.all(FOUR.map((d) => app.deps.store.repo(d.spec).count())),
  });

  beforeEach(async () => {
    app = await buildDemoApp();
    sa = bearer(await signIn(app, email('sa')));
    offices = (await app.deps.store.repo(C.offices).find({ limit: 2 })).map((o) => o.id);
    assert.equal(offices.length, 2);
  });
  afterEach(() => app.close());

  it('an administrator with View on Permissions reads current rows, versions and the office catalogue, without writes', async () => {
    const admin = await administrator(['View']);
    for (const d of FOUR) {
      const empty = await call('GET', d.path, admin);
      assert.equal(empty.statusCode, 200, `${d.key} ${empty.body}`);
      assert.deepEqual(empty.json().items, [], d.key);
      assert.equal(empty.json().offices.length, await app.deps.store.repo(C.offices).count(), d.key);
      assert.ok(empty.json().offices.every((o: { id: string; name: string }) => o.id && o.name), d.key);
      const put = await call('PUT', `${d.path}/viewer`, sa, { expected_version: 0, office_ids: [offices[1], offices[0]] });
      assert.equal(put.statusCode, 200, `${d.key} ${put.body}`);
      const before = await counts();
      const list = await call('GET', d.path, admin);
      assert.equal(list.statusCode, 200, list.body);
      const [row] = list.json().items;
      assert.equal(list.json().items.length, 1);
      assert.equal(row.person_id, 'viewer');
      assert.deepEqual(row.office_ids, [...offices].sort());
      assert.equal(row.version, 1);
      assert.equal(row.version, await version(d.spec, 'viewer'));
      assert.match(row.updated_at, /^\d{4}-\d{2}-\d{2}T/);
      if (d.key === 'command') assert.equal(row.event_ids, null);
      else assert.equal('event_ids' in row, false);
      assert.deepEqual(await counts(), before, `${d.key} GET wrote nothing`);
      // The version read is the one the write accepts.
      const next = await call('PUT', `${d.path}/viewer`, sa, { expected_version: row.version, office_ids: [] });
      assert.equal(next.statusCode, 200, next.body);
      assert.equal((await call('GET', d.path, admin)).json().items[0].version, 2);
    }
  });

  it('pages through rows with a cursor', async () => {
    for (const person of ['viewer', 'mswdo2']) {
      const r = await call('PUT', `/staff/alert-office-access/${person}`, sa, { expected_version: 0, office_ids: [offices[0]] });
      assert.equal(r.statusCode, 200, r.body);
    }
    const first = (await call('GET', '/staff/alert-office-access?limit=1', sa)).json();
    assert.equal(first.items.length, 1);
    assert.ok(first.next_cursor);
    const second = (await call('GET', `/staff/alert-office-access?limit=1&cursor=${encodeURIComponent(first.next_cursor)}`, sa)).json();
    assert.equal(second.items.length, 1);
    assert.notEqual(second.items[0].person_id, first.items[0].person_id);
  });

  it('reads need View on Access control › Permissions', async () => {
    const viewer = bearer(await signIn(app, email('viewer')));
    const citizen = bearer(await signIn(app, PERLITA));
    const noView = await administrator([]);
    for (const d of FOUR) {
      assert.equal((await call('GET', d.path, {})).statusCode, 401, d.key);
      assert.equal((await call('GET', d.path, citizen)).statusCode, 403, d.key);
      assert.equal((await call('GET', d.path, viewer)).statusCode, 403, d.key);
      assert.equal((await call('GET', d.path, noView)).statusCode, 403, d.key);
      assert.equal((await call('GET', d.path, sa)).statusCode, 200, d.key);
    }
  });

  it('refuses self-assignment, a Super Admin target and a write while viewing as someone, writing nothing', async () => {
    const admin = await administrator(['View', 'Grant', 'Revoke']);
    const before = await counts();
    for (const d of FOUR) {
      const self = await call('PUT', `${d.path}/editor1`, admin, { expected_version: 0, office_ids: [offices[0]] });
      assert.equal(self.statusCode, 403, `${d.key} ${self.body}`);
      assert.equal(self.json().error.code, 'SELF_EDIT', d.key);
      for (const actor of [admin, sa]) {
        const top = await call('PUT', `${d.path}/sa`, actor, { expected_version: 0, office_ids: [offices[0]] });
        assert.equal(top.statusCode, 403, `${d.key} ${top.body}`);
        assert.equal(top.json().error.code, 'SUPER_ADMIN_IMMUTABLE', d.key);
      }
      // editor1 holds Grant and Revoke, so only the view-as rule refuses this.
      const viewAs = await call('PUT', `${d.path}/viewer`, { ...sa, 'x-view-as': 'editor1' }, { expected_version: 0, office_ids: [offices[0]] });
      assert.equal(viewAs.statusCode, 403, `${d.key} ${viewAs.body}`);
      assert.equal(viewAs.json().error.code, 'OFFICE_ACCESS_ACTUAL_ACTOR_REQUIRED', d.key);
      const unknown = await call('PUT', `${d.path}/nobody-here`, admin, { expected_version: 0, office_ids: [] });
      assert.equal(unknown.statusCode, 404, `${d.key} ${unknown.body}`);
    }
    assert.deepEqual(await counts(), before);
    // The same administrator may assign someone else.
    for (const d of FOUR) {
      const ok = await call('PUT', `${d.path}/viewer`, admin, { expected_version: 0, office_ids: [offices[0]] });
      assert.equal(ok.statusCode, 200, `${d.key} ${ok.body}`);
    }
  });

  it('a turned-off staff member can have command offices and events taken away, never given', async () => {
    const path = '/staff/command-office-access/viewer';
    assert.equal((await call('PUT', path, sa, { expected_version: 0, office_ids: offices })).statusCode, 200);
    const user = (await call('GET', '/staff/users/viewer', sa)).json();
    const off = await call('PATCH', '/staff/users/viewer', sa, { expected_version: user.version, disabled: true });
    assert.equal(off.statusCode, 200, off.body);
    const give = await call('PUT', path, sa, { expected_version: 1, office_ids: [...offices, (await app.deps.store.repo(C.offices).find({ limit: 3 }))[2]!.id] });
    assert.equal(give.statusCode, 409, give.body);
    assert.equal(give.json().error.code, 'ASSIGNMENT_TARGET_DISABLED');
    const narrow = await call('PUT', path, sa, { expected_version: 1, office_ids: [offices[0]], event_ids: [] });
    assert.equal(narrow.statusCode, 200, narrow.body);
    const broaden = await call('PUT', path, sa, { expected_version: 2, office_ids: [offices[0]], event_ids: null });
    assert.equal(broaden.statusCode, 409, broaden.body);
    assert.equal(broaden.json().error.code, 'ASSIGNMENT_TARGET_DISABLED');
    const clear = await call('PUT', path, sa, { expected_version: 2, office_ids: [] });
    assert.equal(clear.statusCode, 200, clear.body);
    assert.deepEqual(clear.json().office_ids, []);
    assert.equal(clear.json().version, 3);
  });

  it('evacuation and relief reads are for the actual Super Admin, like their writes', async () => {
    const admin = await administrator(['View', 'Grant', 'Revoke']);
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
    const evac = await call('PUT', `/staff/evacuation-office-access/${profile.id}`, sa, { expected_version: 0, office_ids: [offices[0]], receiving_centre_ids: [] });
    assert.equal(evac.statusCode, 200, evac.body);
    const relief = await call('PUT', `/staff/relief-access/${profile.id}`, sa, { expected_version: 0, office_ids: [offices[0]], warehouse_ids: [] });
    assert.equal(relief.statusCode, 200, relief.body);
    for (const [path, extra] of [['/staff/evacuation-office-access', 'receiving_centre_ids'], ['/staff/relief-access', 'warehouse_ids']] as const) {
      const r = await call('GET', path, sa);
      assert.equal(r.statusCode, 200, r.body);
      assert.deepEqual(r.json().items.map((i: Record<string, unknown>) => [i.person_id, i.office_ids, i[extra], i.version]), [['viewer', [offices[0]], [], 1]]);
      assert.ok(r.json().offices.length >= 2);
      for (const headers of [admin, { ...sa, 'x-view-as': 'editor1' }]) {
        const denied = await call('GET', path, headers);
        assert.equal(denied.statusCode, 403, `${path} ${denied.body}`);
      }
    }
  });
});
