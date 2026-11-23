// BE-24 (owner, 19 Nov 2026): staff cannot overwrite or clear a number the resident verified; they remove it with a
// reason (audited) and the resident verifies a new one in the app. Demo residents, role-named staff, synthetic numbers.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, PERLITA, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';

describe("BE-24 a verified mobile is the resident's", () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  const ok = async (method: string, url: string, h: Record<string, string>, body?: unknown, status = 200) => {
    const r = await call(method, url, h, body);
    assert.equal(r.statusCode, status, r.body);
    return r.json();
  };
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-11-19T00:00:00.000Z') });
    call = caller(app);
  });
  afterEach(() => app.close());

  it('staff cannot change or clear a verified number; Remove with a reason clears it, is audited, and the app shows none', async () => {
    const citizen = bearer(await signIn(app, PERLITA));
    const start = await call('POST', '/auth/otp/start', {}, { phone: '09190009077' });
    const token = (
      await call('POST', '/auth/sign-in', {}, { method: 'otp', challenge_id: start.json().challenge_id, code: start.json().dev_code })
    ).json().token;
    const id = (await ok('POST', '/citizen/profile/mobile/verified', citizen, { phone_token: token })).account.id;
    const sa = bearer(await signIn(app, staff('sa')));
    for (const mobile of ['09190009088', null]) {
      const r = await call('PATCH', `/staff/residents/${id}`, sa, { mobile, occupation: 'Farmer' });
      assert.equal(r.statusCode, 409, r.body);
      assert.equal(r.json().error.code, 'MOBILE_VERIFIED_BY_RESIDENT');
    }
    assert.equal((await ok('GET', `/staff/residents/${id}`, sa)).mobileSource, 'verified', 'nothing saved');
    // Saving the same number with other fields is not a change.
    assert.equal(
      (await ok('PATCH', `/staff/residents/${id}`, sa, { mobile: '09190009077', occupation: 'Farmer' })).mobileSource,
      'verified',
    );
    let r = await call('POST', `/staff/residents/${id}/mobile/remove`, sa, {});
    assert.equal(r.statusCode, 400, r.body);
    assert.equal(r.json().error.code, 'VALIDATION_FAILED');
    assert.equal((await call('POST', `/staff/residents/${id}/mobile/remove`, citizen, { reason: 'Lost SIM' })).statusCode, 403);
    const removed = await ok('POST', `/staff/residents/${id}/mobile/remove`, sa, { reason: 'Lost SIM (resident at the barangay hall)' });
    assert.deepEqual([removed.mobile, removed.mobileSource], ['', null]);
    assert.ok((removed.history as { field: string }[]).some((h) => h.field === 'mobile'));
    const audit = await app.deps.store.repo(C.auditLog).find({ where: { action: 'resident.mobile_remove', entity_id: id } });
    assert.equal(audit.length, 1);
    assert.equal((audit[0]!.after as { reason: string }).reason, 'Lost SIM (resident at the barangay hall)');
    assert.equal((audit[0]!.after as { removed_source: string }).removed_source, 'verified');
    const profile = await ok('GET', '/citizen/profile', citizen);
    assert.deepEqual(profile.mobile, { number: null, verified: false, source: null, verified_at: null });
    r = await call('POST', `/staff/residents/${id}/mobile/remove`, sa, { reason: 'Again' });
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.code, 'NO_MOBILE');
    // A staff-entered number stays editable.
    assert.equal((await ok('PATCH', `/staff/residents/${id}`, sa, { mobile: '09190009088' })).mobileSource, 'staff');
    assert.equal((await ok('PATCH', `/staff/residents/${id}`, sa, { mobile: '09190009089' })).mobile, '09190009089');
  });
});
