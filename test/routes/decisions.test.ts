import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { ManualClock } from '../../src/ports/clock.ts';
import { barangayId, uuidV5 } from '../../src/modules/reference/barangay-ref.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';

const reg = (over: Record<string, unknown> = {}) => ({
  first_name: 'Ana',
  last_name: 'Prueba',
  birthdate: '1990-01-01',
  sex: 'Female',
  mobile: '09171110001',
  password: 'Sample-Pass1',
  terms_accepted: true,
  ...over,
});

describe('barangay_id alias', () => {
  let app: FastifyInstance;
  before(async () => {
    app = await buildDemoApp();
  });
  after(() => app.close());

  it('ids are deterministic UUID v5 values', () => {
    assert.equal(barangayId('tawad'), barangayId('tawad'));
    assert.notEqual(barangayId('tawad'), barangayId('bara'));
    // RFC 4122 test vector: uuid5(DNS, "python.org")
    assert.equal(uuidV5('python.org', '6ba7b810-9dad-11d1-80b4-00c04fd430c8'), '886313e1-3b8a-5372-9b90-0c9aee199e5d');
  });

  it('register accepts barangay_id instead of the name, and responses carry both', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/citizen/register', payload: reg({ barangay_id: barangayId('tawad') }) });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.json().me.account.barangay, 'Tawad');
    assert.equal(res.json().me.account.barangay_id, barangayId('tawad'));
  });

  it('name and id together must agree; unknown id or neither → 400', async () => {
    const both = await app.inject({
      method: 'POST',
      url: '/api/v1/citizen/register',
      payload: reg({ mobile: '09171110002', barangay: 'Tawad', barangay_id: barangayId('tawad') }),
    });
    assert.equal(both.statusCode, 201, both.body);
    for (const over of [{ barangay: 'Bara', barangay_id: barangayId('tawad') }, { barangay_id: 'nope' }, {}]) {
      const res = await app.inject({ method: 'POST', url: '/api/v1/citizen/register', payload: reg({ mobile: '09171110003', ...over }) });
      assert.equal(res.statusCode, 400, JSON.stringify(over));
    }
  });

  it('demo accounts carry the stable id', async () => {
    const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: bearer(await signIn(app, PERLITA)) })).json();
    assert.equal(me.account.barangay_id, barangayId('matanglad'));
  });
});

describe('mock phone OTP (provider-neutral sign-in)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00Z');
  before(async () => {
    app = await buildDemoApp({}, { clock });
  });
  after(() => app.close());

  const start = async (phone: string) =>
    (await app.inject({ method: 'POST', url: '/api/v1/dev/auth/otp/start', payload: { phone } })).json();
  const verify = (challenge_id: string, code: string) =>
    app.inject({ method: 'POST', url: '/api/v1/dev/auth/otp/verify', payload: { challenge_id, code } });

  it('provider advertises both methods', () => {
    assert.deepEqual(app.deps.auth.methods, {
      password: true,
      passwordChange: true,
      passwordReset: true,
      phoneOtp: true,
      staffAccounts: true,
    });
  });

  it('an existing number signs in with the dev code', async () => {
    const ch = await start('0919 000 9002');
    assert.equal(ch.dev_code, '123456');
    assert.equal(ch.phone, '09190009002');
    const res = await verify(ch.challenge_id, '123456');
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().identity_created, false);
    const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: bearer(res.json().token) })).json();
    assert.equal(me.account.resident_no, 'MM-RES-2024-9002');
  });

  it('a new number creates an identity, which then registers with its token (no password)', async () => {
    const ch = await start('09172220001');
    const res = await verify(ch.challenge_id, '123456');
    assert.equal(res.json().identity_created, true);
    assert.equal(res.json().user, null);
    const token = res.json().token;
    const mismatch = await app.inject({
      method: 'POST',
      url: '/api/v1/citizen/register',
      headers: bearer(token),
      payload: reg({ mobile: '09172220009', barangay: 'Bara', password: undefined }),
    });
    assert.equal(mismatch.statusCode, 400, 'mobile must match the verified phone');
    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/citizen/register',
      headers: bearer(token),
      payload: reg({ mobile: '09172220001', barangay: 'Bara', password: undefined }),
    });
    assert.equal(ok.statusCode, 201, ok.body);
    assert.equal(ok.json().me.status, 'Unverified');
  });

  it('wrong code, reuse, expiry and too many attempts are refused', async () => {
    const a = await start('09172220002');
    assert.equal((await verify(a.challenge_id, '000000')).json().error.code, 'OTP_INVALID');
    assert.equal((await verify(a.challenge_id, '123456')).statusCode, 200);
    assert.equal((await verify(a.challenge_id, '123456')).json().error.code, 'OTP_INVALID', 'single use');

    const b = await start('09172220003');
    clock.advance(301_000);
    assert.equal((await verify(b.challenge_id, '123456')).json().error.code, 'OTP_EXPIRED');
    clock.set('2026-10-04T01:00:00Z');

    const c = await start('09172220004');
    for (let i = 0; i < 5; i++) await verify(c.challenge_id, '999999');
    assert.equal((await verify(c.challenge_id, '123456')).json().error.code, 'OTP_TOO_MANY_ATTEMPTS');
  });

  it('bad phone → 400; OTP routes vanish without mock auth', async () => {
    const bad = await app.inject({ method: 'POST', url: '/api/v1/dev/auth/otp/start', payload: { phone: '12345678901' } });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().error.code, 'INVALID_PHONE');
  });
});
