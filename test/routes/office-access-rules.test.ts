// Office assignment reads and write rules (IG-09, P1-PRE-01): the GET lists the portal reads instead of the audit log,
// and the access-control rules on the command, alert, damage and report writes (no self, no Super Admin, no view-as).
// I-10: every write refuses giving a turned-off account anything while still letting offices be taken away. The
// evacuation and relief writes still let the Super Admin hold an explicit scope, which relief stock and the evacuation
// receiving flows require even for them (Q-01). All people and data are synthetic demo seed.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { reliefFixture } from '../relief-fixtures.ts';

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
    app.inject({
      method: method as 'GET',
      url: `/api/v1${url}`,
      headers,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });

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
  const version = async (spec: (typeof FOUR)[number]['spec'], person: string) =>
    (await app.deps.store.repo(spec).findOne({ person_id: person }))?.version ?? 0;
  const counts = async () => ({
    audit: await app.deps.store.repo(C.auditLog).count(),
    rows: await Promise.all(FOUR.map((d) => app.deps.store.repo(d.spec).count())),
  });

  beforeEach(async () => {
    app = await buildDemoApp();
    sa = bearer(await signIn(app, email('sa')));
    offices = (await app.deps.store.repo(C.offices).find({ limit: 2 })).map((o) => o.id);
    assert.equal(offices.length, 2);
    // BE-14 (approved by the owner, 19 Nov 2026): the demo MDRRMO people are seeded with the MDRRMO office for advisories and Command & response,
    // and (owner, 21 Nov 2026) the MDRRMO head with every office for damage assessments, and (15 Dec 2026) both with the MDRRMO
    // office for reports. These tests start from no rows, so those are taken out here.
    for (const spec of [C.commandAccess, C.alertAccess, C.damageAccess, C.reportAccess]) {
      for (const row of await app.deps.store.repo(spec).all())
        if (['mdrrmo-head', 'mdrrmo1'].includes(row.person_id)) await app.deps.store.repo(spec).delete(row.id);
    }
  });
  afterEach(() => app.close());

  it('an administrator with View on Permissions reads current rows, versions and the office catalogue, without writes', async () => {
    const admin = await administrator(['View']);
    for (const d of FOUR) {
      const empty = await call('GET', d.path, admin);
      assert.equal(empty.statusCode, 200, `${d.key} ${empty.body}`);
      assert.deepEqual(empty.json().items, [], d.key);
      assert.equal(empty.json().offices.length, await app.deps.store.repo(C.offices).count(), d.key);
      assert.ok(
        empty.json().offices.every((o: { id: string; name: string }) => o.id && o.name),
        d.key,
      );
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
      const viewAs = await call(
        'PUT',
        `${d.path}/viewer`,
        { ...sa, 'x-view-as': 'editor1' },
        { expected_version: 0, office_ids: [offices[0]] },
      );
      assert.equal(viewAs.statusCode, 403, `${d.key} ${viewAs.body}`);
      assert.equal(viewAs.json().error.code, 'VIEW_AS_READ_ONLY', d.key);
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
    const give = await call('PUT', path, sa, {
      expected_version: 1,
      office_ids: [...offices, (await app.deps.store.repo(C.offices).find({ limit: 3 }))[2]!.id],
    });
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
    const evac = await call('PUT', `/staff/evacuation-office-access/${profile.id}`, sa, {
      expected_version: 0,
      office_ids: [offices[0]],
      receiving_centre_ids: [],
    });
    assert.equal(evac.statusCode, 200, evac.body);
    const relief = await call('PUT', `/staff/relief-access/${profile.id}`, sa, {
      expected_version: 0,
      office_ids: [offices[0]],
      warehouse_ids: [],
    });
    assert.equal(relief.statusCode, 200, relief.body);
    const mswdo = (await app.deps.store.repo(C.offices).findOne({ key: 'mswdo' }))!;
    for (const [path, extra] of [
      ['/staff/evacuation-office-access', 'receiving_centre_ids'],
      ['/staff/relief-access', 'warehouse_ids'],
    ] as const) {
      const r = await call('GET', path, sa);
      assert.equal(r.statusCode, 200, r.body);
      // BE-22: the demo MDRRMO Head and MDRRMO Staff 1 hold the MDRRMO office for Evacuee monitoring (from their role).
      const items = r.json().items as Array<Record<string, unknown>>;
      if (extra === 'receiving_centre_ids')
        assert.deepEqual(
          items.filter((i) => String(i.person_id).startsWith('mdrrmo')).map((i) => i.person_id),
          ['mdrrmo-head', 'mdrrmo1'],
        );
      assert.deepEqual(
        items.filter((i) => !String(i.person_id).startsWith('mdrrmo')).map((i) => [i.person_id, i.office_ids, i[extra], i.version]),
        // 26 Dec 2026: the MSWDO head has the MSWDO's own relief operations, from the role.
        [...(extra === 'warehouse_ids' ? [['mswdo-head', [mswdo.id], [], 1]] : []), ['viewer', [offices[0]], [], 1]],
      );
      assert.ok(r.json().offices.length >= 2);
      for (const headers of [admin, { ...sa, 'x-view-as': 'editor1' }]) {
        const denied = await call('GET', path, headers);
        assert.equal(denied.statusCode, 403, `${path} ${denied.body}`);
        // Both lists name the rule, never a missing relief or evacuation permission (I-10).
        assert.equal(denied.json().error.code, 'SUPER_ADMIN_ONLY', `${path} ${denied.body}`);
      }
    }
  });

  // I-10: the same rules on every office assignment write, through the shared helpers in office-access.ts.
  async function turnOff(person: string) {
    const user = (await call('GET', `/staff/users/${person}`, sa)).json();
    const off = await call('PATCH', `/staff/users/${person}`, sa, { expected_version: user.version, disabled: true });
    assert.equal(off.statusCode, 200, off.body);
  }
  const auditCount = () => app.deps.store.repo(C.auditLog).count();

  it('a turned-off staff member can have alert, damage and report offices taken away, never given', async () => {
    const third = (await app.deps.store.repo(C.offices).find({ limit: 3 }))[2]!.id;
    for (const d of FOUR.slice(1)) {
      assert.equal((await call('PUT', `${d.path}/viewer`, sa, { expected_version: 0, office_ids: offices })).statusCode, 200, d.key);
    }
    // mswdo2 has no row yet: a first row that gives offices is refused too.
    await turnOff('viewer');
    await turnOff('mswdo2');
    for (const d of FOUR.slice(1)) {
      const audits = await auditCount();
      const give = await call('PUT', `${d.path}/viewer`, sa, { expected_version: 1, office_ids: [...offices, third] });
      assert.equal(give.statusCode, 409, `${d.key} ${give.body}`);
      assert.equal(give.json().error.code, 'ASSIGNMENT_TARGET_DISABLED', d.key);
      // A swap gives an office the person did not have, so it is refused as well.
      const swap = await call('PUT', `${d.path}/viewer`, sa, { expected_version: 1, office_ids: [offices[0], third] });
      assert.equal(swap.statusCode, 409, `${d.key} ${swap.body}`);
      const first = await call('PUT', `${d.path}/mswdo2`, sa, { expected_version: 0, office_ids: [offices[0]] });
      assert.equal(first.statusCode, 409, `${d.key} ${first.body}`);
      assert.equal(first.json().error.code, 'ASSIGNMENT_TARGET_DISABLED', d.key);
      assert.equal(await version(d.spec, 'viewer'), 1, `${d.key}: refusal wrote nothing`);
      assert.equal(await app.deps.store.repo(d.spec).findOne({ person_id: 'mswdo2' }), null, d.key);
      assert.equal(await auditCount(), audits, `${d.key}: refusal audited nothing`);
      // Taking away still works, and an unchanged resend is a no-op.
      const narrow = await call('PUT', `${d.path}/viewer`, sa, { expected_version: 1, office_ids: [offices[0]] });
      assert.equal(narrow.statusCode, 200, `${d.key} ${narrow.body}`);
      assert.deepEqual(narrow.json().office_ids, [offices[0]], d.key);
      assert.equal(narrow.json().version, 2, d.key);
      assert.equal((await call('PUT', `${d.path}/viewer`, sa, { expected_version: 2, office_ids: [offices[0]] })).statusCode, 200, d.key);
      const clear = await call('PUT', `${d.path}/viewer`, sa, { expected_version: 2, office_ids: [] });
      assert.equal(clear.statusCode, 200, `${d.key} ${clear.body}`);
      assert.deepEqual(clear.json().office_ids, [], d.key);
      assert.equal(await auditCount(), audits + 2, `${d.key}: one audit row per change`);
    }
  });

  it('evacuation and relief still let the Super Admin hold their own explicit scope (Q-01)', async () => {
    // Relief stock and the evacuation receiving flows require an explicit scope even for the Super Admin, so these two
    // writes do not take the SUPER_ADMIN_IMMUTABLE / SELF_EDIT rule of the other four until the owner decides otherwise.
    const own = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'sa' }))!;
    for (const [path, body] of [
      ['/staff/evacuation-office-access/', { expected_version: 0, office_ids: [offices[0]], receiving_centre_ids: [] }],
      ['/staff/relief-access/', { expected_version: 0, office_ids: [offices[0]], warehouse_ids: [] }],
    ] as const) {
      const self = await call('PUT', path + own.id, sa, body);
      assert.equal(self.statusCode, 200, `${path} ${self.body}`);
      assert.equal(self.json().version, 1, path);
    }
  });

  it('evacuation and relief take offices, centres and warehouses away from a turned-off staff member, never give them', async () => {
    const f = await reliefFixture(app);
    const office = f.office.id,
      other = offices.find((o) => o !== office)!;
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
    const centre = randomUUID(),
      centre2 = randomUUID();
    const evac = `/staff/evacuation-office-access/${profile.id}`,
      relief = `/staff/relief-access/${profile.id}`;
    assert.equal(
      (await call('PUT', evac, sa, { expected_version: 0, office_ids: [office, other], receiving_centre_ids: [centre] })).statusCode,
      200,
    );
    assert.equal((await call('PUT', relief, sa, { expected_version: 0, office_ids: [office, other], warehouse_ids: [] })).statusCode, 200);
    await turnOff('viewer');
    const rows = async () => ({
      audit: await auditCount(),
      evac: (await app.deps.store.repo(C.evacuationAccess).findOne({ person_id: 'viewer' }))!.version,
      relief: (await app.deps.store.repo(C.reliefAccess).findOne({ person_id: 'viewer' }))!.version,
    });
    const before = await rows();
    for (const [path, body] of [
      [
        evac,
        {
          expected_version: 1,
          office_ids: [office, other, (await app.deps.store.repo(C.offices).find({ limit: 3 }))[2]!.id],
          receiving_centre_ids: [centre],
        },
      ],
      [evac, { expected_version: 1, office_ids: [office, other], receiving_centre_ids: [centre, centre2] }],
      [relief, { expected_version: 1, office_ids: [office, other], warehouse_ids: [f.w.id] }],
    ] as const) {
      const give = await call('PUT', path, sa, body);
      assert.equal(give.statusCode, 409, `${path} ${give.body}`);
      assert.equal(give.json().error.code, 'ASSIGNMENT_TARGET_DISABLED', path);
    }
    assert.deepEqual(await rows(), before, 'refusals wrote nothing');
    const evacNarrow = await call('PUT', evac, sa, { expected_version: 1, office_ids: [office], receiving_centre_ids: [] });
    assert.equal(evacNarrow.statusCode, 200, evacNarrow.body);
    assert.equal(evacNarrow.json().version, 2);
    const reliefNarrow = await call('PUT', relief, sa, { expected_version: 1, office_ids: [office], warehouse_ids: [] });
    assert.equal(reliefNarrow.statusCode, 200, reliefNarrow.body);
    assert.equal(reliefNarrow.json().version, 2);
    assert.equal(await auditCount(), before.audit + 2);
  });
});
