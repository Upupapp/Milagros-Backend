import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { cardStatus, issueOnVerification } from '../../src/modules/residentid/service.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, verifiedCitizen, type H } from '../request-helpers.ts';

describe('Resident ID and signed QR (Sprint 19)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let sa: H;
  let tawad1: H;
  let viewer: H;
  let rosa: Awaited<ReturnType<typeof verifiedCitizen>>;
  const scan = (qr: string, h: H = sa) => call('POST', '/staff/id-scans/verify', h, { qr, location: 'MSWDO counter' });
  const myQr = async (h: H) => (await call('GET', '/citizen/resident-id', h)).json();

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    viewer = bearer(await signIn(app, staff('viewer')));
    rosa = await verifiedCitizen(app, { first: 'Rosa', last: 'Cardholder', mobile: '09175551919', barangay: 'Tawad' });
  });
  after(() => app.close());

  it('verification issues the card (number = resident no, 3 years); the demo citizen has one; unverified get 409', async () => {
    const me = await myQr(rosa.h);
    assert.deepEqual(
      [me.number, me.status, me.valid_until, me.qr_notice],
      [rosa.residentNo, 'Active', '2029-10-04', 'DEMO ONLY - NOT A VALID GOVERNMENT ID'],
    );
    assert.equal(me.qr.split('.').length, 3);
    const perlita = await myQr(bearer(await signIn(app, PERLITA)));
    assert.equal(perlita.number, 'MM-RES-2024-9002');
    const nic = await call('GET', '/citizen/resident-id', bearer(await signIn(app, 'nicanor.sarmiento@example.com')));
    assert.equal(nic.json().error.code, 'NOT_ISSUED');
    assert.deepEqual(
      [
        cardStatus({ status: 'Active', valid_until: '2026-10-03' }, '2026-10-04'),
        cardStatus({ status: 'Suspended', valid_until: '2099-01-01' }, '2026-10-04'),
      ],
      ['Expired', 'Suspended'],
    );
    // 2 Jan 2027: staff find a card by the holder's names in any order, or by its number.
    for (const [q, numbers] of [
      ['Cardholder, Rosa', [rosa.residentNo]],
      ['rosa cardholder', [rosa.residentNo]],
      [rosa.residentNo.toLowerCase(), [rosa.residentNo]],
      ['Cardholder Nobody', []],
    ] as [string, string[]][]) {
      const r = await call('GET', `/staff/resident-ids?q=${encodeURIComponent(q)}`, sa);
      assert.deepEqual(
        r.json().items.map((x: { number: string }) => x.number),
        numbers,
        q,
      );
    }
  });

  it('a valid QR scans Valid; an edited QR fails; the public JWKS verifies offline; the scan is logged', async () => {
    const { qr } = await myQr(rosa.h);
    const ok = await scan(qr);
    assert.equal(ok.statusCode, 200, ok.body);
    assert.deepEqual([ok.json().result, ok.json().holder.number], ['Valid', rosa.residentNo]);
    const [h, p, s] = qr.split('.');
    const body = JSON.parse(Buffer.from(p, 'base64url').toString());
    const edited = `${h}.${Buffer.from(JSON.stringify({ ...body, exp: '2099-12-31' })).toString('base64url')}.${s}`;
    const bad = (await scan(edited)).json();
    assert.deepEqual([bad.result, bad.holder], ['Invalid', null]);
    assert.match(bad.reason, /signature/);
    assert.equal((await scan('garbage')).json().result, 'Invalid');
    const { createPublicKey, verify } = await import('node:crypto');
    const jwk = (await call('GET', '/id-keys', {})).json().keys[0];
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    assert.equal(verify(null, Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url')), true);
    const log = (await call('GET', '/staff/id-scans', sa)).json().items;
    assert.ok(log.length >= 3 && log.some((x: { result: string; number: string }) => x.result === 'Valid' && x.number === rosa.residentNo));
    // Scoped: Tawad staff (no QR scan log sub) cannot open the log but can check an ID at the hall.
    assert.equal((await call('GET', '/staff/id-scans', tawad1)).statusCode, 403);
    assert.equal((await scan(qr, tawad1)).json().result, 'Valid');
  });

  it('suspend → scans Suspended and the app gets no QR; reissue never lifts it; reinstate needs Suspend', async () => {
    const { qr } = await myQr(rosa.h);
    const id = rosa.residentNo;
    assert.equal((await call('POST', `/staff/resident-ids/${id}/suspend`, sa, { reason: 'short' })).json().error.code, 'REASON_REQUIRED');
    assert.equal(
      (await call('POST', `/staff/resident-ids/${id}/suspend`, viewer, { reason: 'Shown by someone other than the holder' })).json().error
        .code,
      'MISSING_ACTION',
    );
    const sus = await call('POST', `/staff/resident-ids/${id}/suspend`, sa, { reason: 'Shown by someone other than the holder' });
    assert.equal(sus.json().status, 'Suspended');
    assert.equal((await scan(qr)).json().result, 'Suspended');
    const me = await myQr(rosa.h);
    assert.deepEqual([me.status, me.qr], ['Suspended', null]);
    const re = await call('POST', `/staff/resident-ids/${id}/reissue`, sa, { years: 5, reason: 'The resident changed phones' });
    assert.equal(re.json().error.code, 'ID_SUSPENDED');
    assert.equal((await call('GET', `/staff/resident-ids/${id}`, sa)).json().status, 'Suspended');
    assert.equal((await call('POST', `/staff/resident-ids/${id}/reinstate`, sa)).json().status, 'Active');
    assert.equal((await scan(qr)).json().result, 'Valid');
  });

  it('reissue (1/3/5 years) replaces the old QR; expiry is derived; Expired cards renew with "The ID expired"', async () => {
    const id = rosa.residentNo;
    const old = (await myQr(rosa.h)).qr;
    assert.equal(
      (await call('POST', `/staff/resident-ids/${id}/reissue`, sa, { years: 1, reason: 'The ID expired' })).json().error.code,
      'REASON_INVALID',
    );
    const re = await call('POST', `/staff/resident-ids/${id}/reissue`, sa, { years: 1, reason: 'A detail on the card was corrected' });
    assert.equal(re.statusCode, 200, re.body);
    assert.deepEqual([re.json().valid_until, re.json().generation], ['2027-10-04', 2]);
    assert.equal((await scan(old)).json().result, 'Replaced');
    const fresh = (await myQr(rosa.h)).qr;
    assert.equal((await scan(fresh)).json().result, 'Valid');
    clock.advance(400 * 24 * 3600_000);
    sa = bearer(await signIn(app, staff('sa')));
    assert.equal((await scan(fresh)).json().result, 'Expired');
    assert.equal(
      (await call('GET', '/staff/resident-ids?status=Expired', sa)).json().items.some((x: { number: string }) => x.number === id),
      true,
    );
    // 27 Dec 2026: the numbers beside the choices are those of the whole list, whichever status is chosen.
    const every = (await call('GET', '/staff/resident-ids', sa)).json();
    const chosen = (await call('GET', '/staff/resident-ids?status=Suspended', sa)).json();
    assert.deepEqual(chosen.counts, every.counts);
    assert.ok(every.counts.Expired > 0);
    assert.ok(chosen.items.every((x: { status: string }) => x.status === 'Suspended'));
    const renew = await call('POST', `/staff/resident-ids/${id}/reissue`, sa, { years: 3, reason: 'The ID expired' });
    assert.equal(renew.json().status, 'Active');
  });

  it('revoking verification suspends the card; approval again lifts only that system suspension; template toggles', async () => {
    sa = bearer(await signIn(app, staff('sa')));
    const r = await call('POST', `/staff/residents/${rosa.residentNo}/verification/revoke`, sa, {
      reason: 'ID photo did not match the holder',
    });
    assert.equal(r.statusCode, 200, r.body);
    const row = await app.deps.store.repo(C.residentIds).findOne({ number: rosa.residentNo });
    assert.deepEqual([row!.status, row!.suspended_by_system], ['Suspended', true]);
    assert.equal((await call('POST', `/staff/resident-ids/${rosa.residentNo}/reinstate`, sa)).json().error.code, 'NOT_VERIFIED');
    const locked = await call('PUT', '/staff/id-templates', sa, { fields: { name: false } });
    assert.equal(locked.json().error.code, 'FIELD_LOCKED');
    const t = await call('PUT', '/staff/id-templates', sa, { fields: { qr: false, birthday: true } });
    assert.equal(t.json().fields.find((f: { key: string }) => f.key === 'birthday').on, true);
    const perlita = bearer(await signIn(app, PERLITA));
    const me = await myQr(perlita);
    assert.equal(me.qr, null);
    assert.ok(me.shown_fields.includes('birthday'));
    viewer = bearer(await signIn(app, staff('viewer')));
    assert.equal((await call('PUT', '/staff/id-templates', viewer, { fields: { qr: true } })).statusCode, 403);
    // A new approval lifts the system suspension (and only that kind).
    const account = await app.deps.store.repo(C.residentAccounts).require(row!.account_id);
    const lifted = await app.deps.store.run((tx) => issueOnVerification(tx, account, clock.now().toISOString(), 3));
    assert.equal(lifted.status, 'Active');
  });
});
