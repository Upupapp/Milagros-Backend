import assert from 'node:assert/strict';
import { it } from 'node:test';
import { buildDemoApp, bearer, signIn } from '../helpers.ts';
import { reliefFixture } from '../relief-fixtures.ts';
import { C } from '../../src/data/collections.ts';
const path = '/staff/relief-access-targets/viewer';
it('WEB-A-INTEGRATION-002 normal discovery supplies exact PUT target and preserves present access without GET mutations', async () => {
  const app = await buildDemoApp();
  try {
    const f = await reliefFixture(app),
      before = await f.call('GET', path, f.sa);
    assert.equal(before.statusCode, 200, before.body);
    const d = before.json();
    assert.equal(d.contract, 'S07-RELIEF-ACCESS-1');
    assert.equal(d.target.person_id, 'viewer');
    assert.equal(d.target.disabled, false);
    assert.equal(d.capabilities.assign.allowed, true);
    assert.match(d.target.profile_id, /^[a-f0-9-]{36}$/i);
    const admin = await f.call('GET', '/staff/users/viewer', f.sa);
    assert.equal(admin.statusCode, 200, admin.body);
    assert.equal(d.target.user_id, admin.json().id);
    assert.notEqual(d.target.profile_id, d.target.user_id);
    assert.deepEqual(d.access, { id: null, version: 0, office_ids: [], warehouse_ids: [] });
    assert.match(String(before.headers['cache-control']), /private, no-store/);
    const set = await f.call('PUT', '/staff/relief-access/' + d.target.profile_id, f.sa, {
      expected_version: d.access.version,
      office_ids: [...d.access.office_ids, f.office.id],
      warehouse_ids: [...d.access.warehouse_ids, f.w.id],
    });
    assert.equal(set.statusCode, 200, set.body);
    const snapshot = async () => ({
      profiles: await app.deps.store.repo(C.staffProfiles).all(),
      users: await app.deps.store.repo(C.users).all(),
      grants: await app.deps.store.repo(C.staffGrants).all(),
      access: await app.deps.store.repo(C.reliefAccess).all(),
      audit: await app.deps.store.repo(C.auditLog).all(),
    });
    const baseline = await snapshot();
    for (let i = 0; i < 2; i++) {
      const r = await f.call('GET', path, f.sa);
      assert.equal(r.statusCode, 200, r.body);
      assert.deepEqual(r.json().access, { id: set.json().id, version: 1, office_ids: [f.office.id], warehouse_ids: [f.w.id] });
      assert.equal(r.json().target.profile_id, d.target.profile_id);
    }
    assert.deepEqual(await snapshot(), baseline);
  } finally {
    await app.close();
  }
});
it('discovery rejects guests, citizens, non-controller, all view-as and unknown/non-person targets', async () => {
  const app = await buildDemoApp();
  try {
    const f = await reliefFixture(app),
      viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    for (const [headers, status] of [
      [{}, 401],
      [f.citizen, 403],
      [viewer, 403],
      [{ ...f.sa, 'x-view-as': 'viewer' }, 403],
      [{ ...f.sa, 'x-view-as': 'sa' }, 403],
    ] as const) {
      const r = await f.call('GET', path, headers);
      assert.equal(r.statusCode, status, r.body);
      assert(!r.json().error.details?.rejection);
    }
    assert.equal((await f.call('GET', '/staff/relief-access-targets/not-a-person', f.sa)).statusCode, 404);
    const d = await f.call('GET', path, f.sa);
    assert.equal((await f.call('GET', '/staff/relief-access-targets/' + d.json().target.user_id, f.sa)).statusCode, 404);
  } finally {
    await app.close();
  }
});
it('disabled target remains discoverable with explicit disabled/denied assignment and unchanged ACL', async () => {
  const app = await buildDemoApp();
  try {
    const f = await reliefFixture(app),
      before = await f.call('GET', path, f.sa),
      admin = await f.call('GET', '/staff/users/viewer', f.sa);
    const disabled = await f.call('PATCH', '/staff/users/viewer', f.sa, { expected_version: admin.json().version, disabled: true });
    assert.equal(disabled.statusCode, 200, disabled.body);
    const audit = await app.deps.store.repo(C.auditLog).count(),
      r = await f.call('GET', path, f.sa);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().target.disabled, true);
    assert.equal(r.json().capabilities.assign.allowed, false);
    assert.equal(r.json().capabilities.assign.reasons[0].code, 'TARGET_DISABLED');
    assert.deepEqual(r.json().access, before.json().access);
    assert.equal(await app.deps.store.repo(C.auditLog).count(), audit);
  } finally {
    await app.close();
  }
});
