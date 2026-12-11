// Sakuna step 5a (Kim, 19 Nov 2026): Farmer and Fisherfolk sectors with optional RSBSA and FishR numbers, set by staff
// and by the resident. Demo residents only; the numbers are samples.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { bearer, buildDemoApp, signIn, PERLITA } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';

describe('Sakuna step 5a: farmer and fisherfolk sectors', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: Record<string, string>;
  beforeEach(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  afterEach(() => app.close());

  it('staff set Farmer with an RSBSA number; the record and its sectors show them; clearing sets null', async () => {
    const list = await call('GET', '/staff/residents', sa);
    assert.equal(list.statusCode, 200, list.body);
    const r = (list.json().items ?? list.json())[0];
    const saved = await call('PATCH', `/staff/residents/${r.id}`, sa, {
      classes: [...r.classes.filter((c: string) => c !== 'Farmer'), 'Farmer'],
      rsbsa_no: ' SAMPLE-RSBSA-9 ',
    });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.ok(saved.json().classes.includes('Farmer'));
    assert.equal(saved.json().rsbsaNo, 'SAMPLE-RSBSA-9');
    assert.equal(saved.json().fishrNo, null);
    // Only the two real changes are in the history, in words; the untouched Fisherfolk flag adds no line.
    assert.deepEqual(
      saved
        .json()
        .history.slice(0, 2)
        .map((h: { what: string }) => h.what)
        .sort(),
      ['Farmer sector changed', 'RSBSA number changed'],
    );
    assert.ok(!saved.json().history.some((h: { field: string }) => h.field === 'is_fisherfolk'));
    const cleared = await call('PATCH', `/staff/residents/${r.id}`, sa, { rsbsa_no: '' });
    assert.equal(cleared.json().rsbsaNo, null);
    assert.equal((await call('PATCH', `/staff/residents/${r.id}`, sa, { fishr_no: 'x'.repeat(41) })).statusCode, 400);
  });

  it('the resident ticks Fisherfolk with a FishR number in the app profile', async () => {
    const me = bearer(await signIn(app, PERLITA));
    const before = await call('GET', '/citizen/profile', me);
    assert.equal(before.statusCode, 200, before.body);
    assert.equal(before.json().profile.personal.isFisherfolk, false);
    const patched = await call('PATCH', '/citizen/profile', me, { personal: { is_fisherfolk: true, fishr_no: 'SAMPLE-FISHR-7' } });
    assert.equal(patched.statusCode, 200, patched.body);
    const after = (await call('GET', '/citizen/profile', me)).json().profile;
    assert.equal(after.personal.isFisherfolk, true);
    assert.equal(after.personal.fishrNo, 'SAMPLE-FISHR-7');
    assert.equal(after.personal.isFarmer, false);
  });
});
