import assert from 'node:assert/strict';
import { it } from 'node:test';
import { buildDemoApp, bearer, signIn } from '../helpers.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { ManualClock } from '../../src/ports/clock.ts';

/**
 * H-2: a missing Release or Receive relief action is a 403 MISSING_ACTION naming the action (QA 1.4), in the read
 * capability and on the command. PHYSICAL_ACTION_UNAVAILABLE stays for state problems. All data is synthetic.
 */
async function setup(actions: string[]) {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') }),
    f = await physicalFixture(app, { separate: true }),
    a = await f.approved();
  await f.reserve(a.id);
  const grant = async (list: string[]) =>
    f.okay('PUT', '/staff/users/editor1/grants', f.sa, {
      scope: 'lgu',
      tabs: {
        sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': list } },
        tulong: { subs: ['programs', 'applications'], items: { [f.svc.item]: ['View', 'Approve'] } },
      },
    });
  await grant(actions);
  const acl = await f.okay('GET', '/staff/relief-access-targets/editor1', f.sa);
  await f.okay('PUT', '/staff/relief-access/' + acl.target.profile_id, f.sa, {
    expected_version: acl.access.version,
    office_ids: [f.office.id],
    warehouse_ids: [f.warehouse.id],
  });
  await f.okay('PUT', '/staff/relief-intake-assignments/editor1', f.sa, {
    contract: 'S07-INTAKE-ASSIGNMENTS-1',
    client_uuid: crypto.randomUUID(),
    attempt_id: crypto.randomUUID(),
    expected_version: 0,
    scope: { kind: 'tulong_overall' },
    active: true,
  });
  const staff = bearer(await signIn(app, 'editor1@milagros-admin.test'));
  return { app, f, a, staff, grant };
}
// Physical commands wrap a refusal's details as {reason, rejection}: reason is the standard MISSING_ACTION details.
const missing = (
  r: {
    statusCode: number;
    body: string;
    json(): { error: { code: string; message: string; details: { reason: unknown; rejection: { invocation: string } } } };
  },
  action: string,
) => {
  assert.equal(r.statusCode, 403, r.body);
  const e = r.json().error;
  assert.equal(e.code, 'MISSING_ACTION', r.body);
  assert.deepEqual(e.details.reason, { tab: 'sakuna', item: 'Relief & logistics', action });
  assert.ok(e.message.includes(action), r.body);
  assert.equal(e.details.rejection.invocation, 'rejected_no_commit');
};

it('Release without the Release relief action is MISSING_ACTION naming it; the read capability names it too', async () => {
  const { app, f, a, staff } = await setup(['View', 'Receive relief']);
  try {
    const c = await f.context(a.id, staff);
    assert.equal(c.capabilities.release.allowed, false);
    assert.deepEqual(
      c.capabilities.release.reasons.map((r: { code: string }) => r.code),
      ['MISSING_ACTION'],
    );
    assert.ok(c.capabilities.release.reasons[0].detail.includes('Release relief'));
    const before = await f.context(a.id);
    missing(await f.call('POST', a.root + '/releases', staff, { ...(await f.releaseBody(a.id)), ...f.expected(c) }), 'Release relief');
    const after = await f.context(a.id);
    assert.equal(after.physical.version, before.physical.version);
    assert.equal(after.intake.stage, 'reserved');
  } finally {
    await app.close();
  }
});

it('Receive without the Receive relief action is MISSING_ACTION, even when the state would also refuse it', async () => {
  const { app, f, a, staff } = await setup(['View', 'Release relief']);
  try {
    const c = await f.context(a.id, staff);
    assert.equal(c.capabilities.release.allowed, true);
    const released = await f.okay('POST', a.root + '/releases', staff, { ...(await f.releaseBody(a.id)), ...f.expected(c) });
    const codes = released.current.capabilities.receive.reasons.map((r: { code: string }) => r.code);
    assert.deepEqual(codes, ['MISSING_ACTION', 'PHYSICAL_RECEIVE_UNAVAILABLE']);
    missing(
      await f.call('POST', a.root + '/receipts', staff, { ...(await f.receiveBody(a.id)), ...f.expected(released.current) }),
      'Receive relief',
    );
  } finally {
    await app.close();
  }
});

it('a state problem with the action held stays PHYSICAL_ACTION_UNAVAILABLE, for Release and Receive', async () => {
  const { app, f, a, staff } = await setup(['View', 'Release relief', 'Receive relief']);
  try {
    // The approver may not also issue under a separate-issuer policy: a state rule, not a permission.
    const approver = await f.context(a.id);
    assert.equal(approver.capabilities.release.allowed, false);
    assert.deepEqual(
      approver.capabilities.release.reasons.map((r: { code: string }) => r.code),
      ['PHYSICAL_RELEASE_UNAVAILABLE'],
    );
    let r = await f.call('POST', a.root + '/releases', f.reviewer, await f.releaseBody(a.id));
    assert.equal(r.statusCode, 403, r.body);
    assert.equal(r.json().error.code, 'PHYSICAL_ACTION_UNAVAILABLE');
    const c = await f.context(a.id, staff),
      released = await f.okay('POST', a.root + '/releases', staff, { ...(await f.releaseBody(a.id)), ...f.expected(c) });
    // The issuer may not also receive under a separate-receiver policy.
    r = await f.call('POST', a.root + '/receipts', staff, { ...(await f.receiveBody(a.id)), ...f.expected(released.current) });
    assert.equal(r.statusCode, 403, r.body);
    assert.equal(r.json().error.code, 'PHYSICAL_ACTION_UNAVAILABLE');
  } finally {
    await app.close();
  }
});
