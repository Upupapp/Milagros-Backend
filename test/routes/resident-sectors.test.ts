// Sakuna step 5a (Kim, 19 Nov 2026): Farmer and Fisherfolk sectors with optional RSBSA and FishR numbers, set by staff
// and by the resident. Demo residents only; the numbers are samples.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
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

describe('4Ps member since (2 Jan 2027): the year, or the year and the month, kept only beside the 4Ps mark', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: Record<string, string>;
  let id = '';
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2027-01-15T01:00:00.000Z') });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    id = (await app.deps.store.repo(C.residentAccounts).findOne({ email: PERLITA }))!.id;
  });
  afterEach(() => app.close());
  const record = async () => (await call('GET', `/staff/residents/${id}`, sa)).json();

  it('staff save and change it; the history says it once; taking the 4Ps mark away clears it', async () => {
    const before = await record();
    assert.ok(before.classes.includes('4Ps Beneficiary'), 'the demo resident is a 4Ps member');
    assert.equal(before.fourPsSince, null);
    const saved = await call('PATCH', `/staff/residents/${id}`, sa, { four_ps_since: '2019-03' });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().fourPsSince, '2019-03');
    const lines = saved.json().history.filter((h: { what: string }) => h.what === '4Ps member since changed');
    assert.deepEqual([lines.length, lines[0]?.new], [1, '2019-03']);
    assert.equal((await record()).fourPsSince, '2019-03');
    // Only the year is fine too, and a save without the field leaves it as it is.
    assert.equal((await call('PATCH', `/staff/residents/${id}`, sa, { four_ps_since: '2018' })).json().fourPsSince, '2018');
    assert.equal((await call('PATCH', `/staff/residents/${id}`, sa, { occupation: 'Vendor' })).json().fourPsSince, '2018');
    const off = await call('PATCH', `/staff/residents/${id}`, sa, {
      classes: before.classes.filter((c: string) => c !== '4Ps Beneficiary'),
    });
    assert.equal(off.statusCode, 200, off.body);
    assert.equal(off.json().fourPsSince, null, 'no date without the mark');
    const without = await call('PATCH', `/staff/residents/${id}`, sa, { four_ps_since: '2019' });
    assert.deepEqual([without.statusCode, without.json().fourPsSince], [200, null], 'a date sent without the mark is not kept');
    const on = await call('PATCH', `/staff/residents/${id}`, sa, { classes: before.classes, four_ps_since: '2008' });
    assert.equal(on.json().fourPsSince, '2008');
    assert.equal((await call('PATCH', `/staff/residents/${id}`, sa, { four_ps_since: '' })).json().fourPsSince, null, 'emptied');
  });

  it('says what is wrong with a date before 2008, one that has not come yet, and one that is no year or month', async () => {
    const refused = async (four_ps_since: string) => {
      const r = await call('PATCH', `/staff/residents/${id}`, sa, { four_ps_since });
      const { code, details, message } = r.json().error;
      assert.deepEqual([r.statusCode, code, details[0].path], [400, 'VALIDATION_FAILED', '/four_ps_since'], r.body);
      return message as string;
    };
    assert.equal(await refused('2007'), '4Ps started in 2008. Check the year.');
    assert.equal(await refused('2007-12'), '4Ps started in 2008. Check the year.');
    assert.equal(await refused('2027-02'), 'This month has not come yet.');
    assert.equal(await refused('2028'), 'This month has not come yet.');
    const how = 'Give the year they joined 4Ps, for example 2019, or the year and the month, for example 2019-03.';
    for (const odd of ['2019-13', '03/2019', 'soon']) assert.equal(await refused(odd), how, odd);
    for (const fine of ['2027-01', '2027']) {
      const r = await call('PATCH', `/staff/residents/${id}`, sa, { four_ps_since: fine });
      assert.deepEqual([r.statusCode, r.json().fourPsSince], [200, fine], 'this month and this year are fine');
    }
    assert.equal((await record()).fourPsSince, '2027', 'a refused date changed nothing');
  });

  it('the resident sets it in the app; an older app that sends only the mark clears it with the mark', async () => {
    const me = bearer(await signIn(app, PERLITA));
    const personal = async () => (await call('GET', '/citizen/profile', me)).json().profile.personal;
    assert.equal((await personal()).fourPsSince, null);
    const patched = await call('PATCH', '/citizen/profile', me, { personal: { fourPsSince: '2016-06' } });
    assert.equal(patched.statusCode, 200, patched.body);
    assert.equal((await personal()).fourPsSince, '2016-06');
    assert.equal((await record()).fourPsSince, '2016-06', 'staff see the same');
    const ahead = await call('PATCH', '/citizen/profile', me, { personal: { four_ps_since: '2027-03' } });
    assert.deepEqual([ahead.statusCode, ahead.json().error.message], [400, 'This month has not come yet.']);
    const off = await call('PATCH', '/citizen/profile', me, { personal: { isFourPsBeneficiary: false } });
    assert.equal(off.statusCode, 200, off.body);
    const now = await personal();
    assert.deepEqual([now.isFourPsBeneficiary, now.fourPsSince], [false, null]);
  });
});
