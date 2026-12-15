import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { LogMail } from '../../src/adapters/mail/index.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { buildDemoApp } from '../helpers.ts';

/**
 * Sign-up contact check (Kim, 15 Dec 2026): before an account is made the person proves the email or the mobile number
 * with a 6-digit code; POST /citizen/register then needs the resulting contact_token when the server requires it.
 */
const body = (over: Record<string, unknown> = {}) => ({
  first_name: 'Juana',
  last_name: 'Dela Prueba',
  birthdate: '1995-03-12',
  sex: 'Female',
  mobile: '0917 555 0101',
  email: 'juana.prueba@example.com',
  barangay: 'Tawad',
  purok: 'Purok 3',
  address: 'Purok 3, Tawad, Milagros, Masbate',
  password: 'Correct-Horse1',
  terms_accepted: true,
  ...over,
});

describe('Sign-up contact check', () => {
  let app: FastifyInstance;
  let mail: LogMail;
  let clock: ManualClock;
  const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url: `/api/v1${url}`, payload: payload as object });
  const start = async (over: Record<string, string> = {}, verification = 'required') => {
    clock = new ManualClock('2026-12-15T01:00:00Z');
    mail = new LogMail();
    app = await buildDemoApp({ SIGNUP_CONTACT_VERIFICATION: verification, MAIL_PROVIDER: 'log', ...over }, { clock, mail });
  };
  afterEach(() => app.close());

  const emailCode = async (email = 'juana.prueba@example.com') => {
    const r = await post('/citizen/register/email-code', { email });
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as { challenge_id: string; dev_code: string; sent_to: string };
  };
  const phoneToken = async (phone: string) => {
    const s = await post('/auth/otp/start', { phone });
    assert.equal(s.statusCode, 200, s.body);
    const i = await post('/auth/sign-in', { method: 'otp', challenge_id: s.json().challenge_id, code: s.json().dev_code });
    assert.equal(i.statusCode, 200, i.body);
    return i.json().token as string;
  };

  it('emails a code, checks it once, and the pass lets the same email register', async () => {
    await start();
    const sent = await emailCode();
    assert.equal(sent.sent_to, 'ju•••@example.com');
    assert.match(sent.dev_code, /^\d{6}$/);
    assert.equal(mail.sent.length, 1);
    assert.equal(mail.sent[0]!.to, 'juana.prueba@example.com');
    assert.match(mail.sent[0]!.text, new RegExp(sent.dev_code));
    const ok = await post('/citizen/register/email-code/verify', { challenge_id: sent.challenge_id, code: sent.dev_code });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().channel, 'email');
    const again = await post('/citizen/register/email-code/verify', { challenge_id: sent.challenge_id, code: sent.dev_code });
    assert.equal(again.json().error.code, 'CODE_LOCKED', 'a code works once');
    const reg = await post('/citizen/register', body({ contact_token: ok.json().contact_token }));
    assert.equal(reg.statusCode, 201, reg.body);
    assert.equal(reg.json().me.account.mobile_verified, false, 'an email pass leaves the mobile unverified');
  });

  it('refuses sign-up without a pass when required, and a pass for another email or number', async () => {
    await start();
    const none = await post('/citizen/register', body());
    assert.equal(none.statusCode, 400);
    assert.equal(none.json().error.code, 'CONTACT_NOT_VERIFIED');
    const sent = await emailCode('someone.else@example.com');
    const ok = await post('/citizen/register/email-code/verify', { challenge_id: sent.challenge_id, code: sent.dev_code });
    const other = await post('/citizen/register', body({ contact_token: ok.json().contact_token }));
    assert.equal(other.json().error.code, 'CONTACT_MISMATCH');
    const forged = await post('/citizen/register', body({ contact_token: 'x.y.z' }));
    assert.equal(forged.json().error.code, 'CONTACT_NOT_VERIFIED');
  });

  it('counts wrong codes, locks after five, and expires after five minutes', async () => {
    await start();
    const sent = await emailCode();
    const wrong = sent.dev_code === '000000' ? '111111' : '000000';
    for (let left = 4; left >= 1; left--) {
      const r = await post('/citizen/register/email-code/verify', { challenge_id: sent.challenge_id, code: wrong });
      assert.equal(r.json().error.code, 'CODE_INVALID');
      assert.equal(r.json().error.details.tries_left, left);
    }
    const fifth = await post('/citizen/register/email-code/verify', { challenge_id: sent.challenge_id, code: wrong });
    assert.equal(fifth.json().error.code, 'CODE_LOCKED');
    const right = await post('/citizen/register/email-code/verify', { challenge_id: sent.challenge_id, code: sent.dev_code });
    assert.equal(right.json().error.code, 'CODE_LOCKED', 'locked even with the right code');

    clock.advance(61_000);
    const fresh = await emailCode();
    clock.advance(301_000);
    const late = await post('/citizen/register/email-code/verify', { challenge_id: fresh.challenge_id, code: fresh.dev_code });
    assert.equal(late.json().error.code, 'CODE_EXPIRED');
  });

  it('waits 60 seconds between codes to the same address', async () => {
    await start();
    await emailCode();
    const soon = await post('/citizen/register/email-code', { email: 'Juana.Prueba@example.com' });
    assert.equal(soon.statusCode, 429);
    assert.equal(soon.json().error.code, 'CODE_RESEND_WAIT');
    clock.advance(60_000);
    await emailCode();
  });

  it('swaps a phone verification for a pass for that mobile only', async () => {
    await start();
    const token = await phoneToken('09175550101');
    const wrong = await post('/citizen/register/phone-proof', { phone_token: token, mobile: '0917 555 0199' });
    assert.equal(wrong.json().error.code, 'MOBILE_MISMATCH');
    const ok = await post('/citizen/register/phone-proof', { phone_token: token, mobile: '0917 555 0101' });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().channel, 'phone');
    // The pass outlives the 10-minute phone token: the resident submits several steps later.
    clock.advance(30 * 60_000);
    // Mock auth: the code sign-in already made the login for this number, so register with that session.
    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/citizen/register',
      headers: { authorization: `Bearer ${token}` },
      payload: body({ password: undefined, contact_token: ok.json().contact_token }),
    });
    assert.equal(reg.statusCode, 201, reg.body);
    assert.equal(reg.json().me.account.mobile_verified, true, 'a phone pass stores the mobile as verified');
  });

  it('a pass expires after an hour', async () => {
    await start();
    const sent = await emailCode();
    const ok = await post('/citizen/register/email-code/verify', { challenge_id: sent.challenge_id, code: sent.dev_code });
    clock.advance(61 * 60_000);
    const reg = await post('/citizen/register', body({ contact_token: ok.json().contact_token }));
    assert.equal(reg.json().error.code, 'CONTACT_EXPIRED');
  });

  it('off by default: sign-up without a pass still works; email codes are 501 without a mail provider', async () => {
    clock = new ManualClock('2026-12-15T01:00:00Z');
    app = await buildDemoApp({}, { clock });
    const reg = await post('/citizen/register', body());
    assert.equal(reg.statusCode, 201, reg.body);
    const code = await post('/citizen/register/email-code', { email: 'a@example.com' });
    assert.equal(code.statusCode, 501);
  });

  it('never returns the code when mail is really sent', async () => {
    await start({}, 'off');
    const sent = await emailCode();
    assert.ok(sent.dev_code, 'log mail returns it');
    await app.close();
    clock = new ManualClock('2026-12-15T01:00:00Z');
    const queued: unknown[] = [];
    const { FirebaseTriggerEmail } = await import('../../src/adapters/mail/index.ts');
    app = await buildDemoApp({}, { clock, mail: new FirebaseTriggerEmail({ create: async (_id, data) => void queued.push(data) }) });
    const r = await post('/citizen/register/email-code', { email: 'juana.prueba@example.com' });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().dev_code, null);
    assert.equal(queued.length, 1);
    assert.deepEqual(Object.keys((queued[0] as { message: object }).message).sort(), ['html', 'subject', 'text']);
  });
});
