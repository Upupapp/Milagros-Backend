import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { LogMail, UnavailableMail } from '../../src/adapters/mail/index.ts';
import { C } from '../../src/data/collections.ts';
import { oneTimePassword } from '../../src/modules/identity/password-reset.ts';
import { passwordProblem } from '../../src/lib/password-policy.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, PERLITA, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

/** A forgotten password, and the first one of a staff member (decided 26 Dec 2026). */
const NEXT = 'Bagong-Umaga7';

describe('a forgotten password', () => {
  let app: FastifyInstance;
  let mail: LogMail;
  let clock: ManualClock;
  let call: ReturnType<typeof caller>;
  const start = async (over: Record<string, string> = {}) => {
    clock = new ManualClock('2026-12-26T01:00:00Z');
    mail = new LogMail();
    app = await buildDemoApp(
      { MAIL_PROVIDER: 'log', PORTAL_URL: 'https://portal.example.ph/', ...over },
      { clock, mail: over['MAIL_PROVIDER'] === 'none' ? new UnavailableMail() : mail },
    );
    call = caller(app);
  };
  afterEach(() => app.close());

  const guest: H = {};
  const code = (email: string) => call('POST', '/auth/password-reset/email-code', guest, { email });
  const verify = (challenge_id: string, c: string) =>
    call('POST', '/auth/password-reset/email-code/verify', guest, { challenge_id, code: c });
  const finish = (reset_token: string, new_password = NEXT) => call('POST', '/auth/password-reset', guest, { reset_token, new_password });
  const tries = async (identifier: string, password: string) =>
    (await call('POST', '/auth/sign-in', guest, { method: 'password', identifier, password })).statusCode;
  async function passFor(email: string) {
    const sent = await code(email);
    assert.equal(sent.statusCode, 200, sent.body);
    const ok = await verify(sent.json().challenge_id, sent.json().dev_code);
    assert.equal(ok.statusCode, 200, ok.body);
    return ok.json().reset_token as string;
  }

  it('a resident proves the email and sets a new password; every session ends and the pass works once', async () => {
    await start();
    const before = bearer(await signIn(app, PERLITA));
    const token = await passFor(PERLITA);
    assert.match(mail.sent.at(-1)!.subject, /code for a new password/);
    const weak = await finish(token, 'short');
    assert.equal(weak.statusCode, 400, weak.body);
    const done = await finish(token);
    assert.deepEqual([done.statusCode, done.json()], [200, { changed: true, account: 'resident' }]);
    assert.equal((await call('GET', '/auth/me', before)).statusCode, 401);
    assert.equal(await tries(PERLITA, 'demo'), 401);
    assert.equal(await tries(PERLITA, NEXT), 200);
    const again = await finish(token, 'Another-Pass8');
    assert.equal(again.json().error.code, 'RESET_USED');
    assert.equal(await tries(PERLITA, NEXT), 200);
    const rows = await app.deps.store.repo(C.auditLog).all();
    assert.ok(rows.some((r) => r.action === 'resident.password_reset'));
    assert.ok(!JSON.stringify(rows).includes(NEXT) && !JSON.stringify(rows).includes(token));
  });

  it('never tells whether an email has an account, and sends staff nothing', async () => {
    await start();
    const known = (await code(PERLITA)).json(),
      n = mail.sent.length;
    for (const email of ['nobody.sample@example.com', staff('mswdo2')]) {
      const r = await code(email);
      assert.equal(r.statusCode, 200, r.body);
      assert.deepEqual(Object.keys(r.json()), Object.keys(known));
      assert.equal(r.json().dev_code, null);
      assert.equal(mail.sent.length, n);
      assert.equal((await verify(r.json().challenge_id, '123456')).json().error.code, 'CODE_INVALID');
    }
  });

  it('a code expires, locks after five wrong tries, and one for a sign-up is not good here', async () => {
    await start();
    const sent = (await code(PERLITA)).json();
    assert.equal((await code(PERLITA)).json().error.code, 'CODE_RESEND_WAIT');
    const wrong = sent.dev_code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) assert.equal((await verify(sent.challenge_id, wrong)).json().error.code, 'CODE_INVALID');
    assert.equal((await verify(sent.challenge_id, wrong)).json().error.code, 'CODE_LOCKED');
    assert.equal((await verify(sent.challenge_id, sent.dev_code)).json().error.code, 'CODE_LOCKED');
    clock.advance(61_000);
    const later = (await code(PERLITA)).json();
    clock.advance(301_000);
    assert.equal((await verify(later.challenge_id, later.dev_code)).json().error.code, 'CODE_EXPIRED');
    const signup = (await call('POST', '/citizen/register/email-code', guest, { email: 'new.sample@example.com' })).json();
    assert.equal((await verify(signup.challenge_id, signup.dev_code)).json().error.code, 'CODE_INVALID');
    const token = await passFor(PERLITA);
    clock.advance(15 * 60_000 + 1000);
    assert.equal((await finish(token)).json().error.code, 'RESET_EXPIRED');
  });

  it('a verified mobile number works as well; a number nobody verified does not', async () => {
    await start();
    const user = (await app.deps.store.repo(C.users).findOne({ email: PERLITA }))!;
    const account = (await app.deps.store.repo(C.residentAccounts).findOne({ user_id: user.id }))!;
    const prove = async () => {
      const s = (await call('POST', '/auth/otp/start', guest, { phone: account.mobile })).json();
      const i = (await call('POST', '/auth/sign-in', guest, { method: 'otp', challenge_id: s.challenge_id, code: s.dev_code })).json();
      return call('POST', '/auth/password-reset/phone', guest, { phone_token: i.token, mobile: account.mobile });
    };
    const verified = (at: string | null) =>
      app.deps.store.run(async (tx) => {
        await tx.repo(C.residentAccounts).update(account.id, { mobile_verified_at: at });
      });
    await verified(null);
    assert.equal((await prove()).json().error.code, 'NO_ACCOUNT_FOR_NUMBER');
    await verified('2026-12-01T00:00:00.000Z');
    const ok = await prove();
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal((await finish(ok.json().reset_token)).statusCode, 200);
    assert.equal(await tries(PERLITA, NEXT), 200);
  });

  it('the Super Admin emails a staff member a link that works once', async () => {
    await start();
    const sa = bearer(await signIn(app, staff('sa')));
    const sent = await call('POST', '/staff/users/mswdo2/password-link', sa);
    assert.equal(sent.statusCode, 200, sent.body);
    const text = mail.sent.at(-1)!.text;
    const token = /https:\/\/portal\.example\.ph\/set-password#t=(\S+)/.exec(text)![1]!;
    assert.ok(!sent.body.includes(token), 'the link is not in the answer');
    assert.deepEqual((await finish(token)).json(), { changed: true, account: 'staff' });
    assert.equal(await tries(staff('mswdo2'), NEXT), 200);
    assert.equal((await finish(token)).json().error.code, 'RESET_USED');
    clock.advance(25 * 3600_000);
    const sa2 = bearer(await signIn(app, staff('sa')));
    assert.equal((await call('POST', '/staff/users/mswdo2/password-link', sa2)).statusCode, 200);
    const late = /#t=(\S+)/.exec(mail.sent.at(-1)!.text)![1]!;
    clock.advance(24 * 3600_000 + 1000);
    assert.equal((await finish(late)).json().error.code, 'RESET_EXPIRED');
    assert.ok(!JSON.stringify(await app.deps.store.repo(C.auditLog).all()).includes(token));
  });

  it('a one-time password opens nothing but choosing their own', async () => {
    await start();
    const sa = bearer(await signIn(app, staff('sa')));
    const old = bearer(await signIn(app, staff('mswdo2')));
    const given = await call('POST', '/staff/users/mswdo2/one-time-password', sa);
    assert.equal(given.statusCode, 200, given.body);
    assert.equal(given.headers['cache-control'], 'no-store');
    const { password } = given.json();
    assert.equal((await call('GET', '/staff/me', old)).statusCode, 401, 'signed out');
    assert.equal(await tries(staff('mswdo2'), 'demo'), 401);
    const h = bearer(await signIn(app, staff('mswdo2'), password));
    for (const url of ['/staff/me', '/staff/residents'])
      assert.equal((await call('GET', url, h)).json().error.code, 'PASSWORD_CHANGE_REQUIRED', url);
    const chosen = await call('POST', '/staff/me/password', h, { current_password: password, new_password: NEXT });
    assert.equal(chosen.statusCode, 200, chosen.body);
    assert.equal((await call('GET', '/staff/me', bearer(await signIn(app, staff('mswdo2'), NEXT)))).statusCode, 200);
    assert.ok(!JSON.stringify(await app.deps.store.repo(C.auditLog).all()).includes(password));
  });

  it('a one-time password stops working after a day', async () => {
    await start();
    const { password } = (await call('POST', '/staff/users/mswdo2/one-time-password', bearer(await signIn(app, staff('sa'))))).json();
    clock.advance(24 * 3600_000 + 1000);
    const h = bearer(await signIn(app, staff('mswdo2'), password));
    const r = await call('POST', '/staff/me/password', h, { current_password: password, new_password: NEXT });
    assert.equal(r.json().error.code, 'ONE_TIME_PASSWORD_EXPIRED');
  });

  it('only the Super Admin, as themselves, for somebody else whose account is on', async () => {
    await start();
    const sa = bearer(await signIn(app, staff('sa')));
    for (const what of ['password-link', 'one-time-password']) {
      const other = await call('POST', `/staff/users/mswdo2/${what}`, bearer(await signIn(app, staff('viewer'))));
      assert.equal(other.statusCode, 403, other.body);
      assert.equal((await call('POST', `/staff/users/sa/${what}`, sa)).json().error.code, 'SELF_EDIT');
      const viewing = await call('POST', `/staff/users/mswdo2/${what}`, { ...sa, 'x-view-as': 'viewer' });
      assert.equal(viewing.json().error.code, 'VIEW_AS_FORBIDDEN');
    }
    assert.equal((await call('PATCH', '/staff/users/mswdo2', sa, { disabled: true })).statusCode, 200);
    assert.equal((await call('POST', '/staff/users/mswdo2/one-time-password', sa)).json().error.code, 'ACCOUNT_OFF');
  });

  it('says what this server can do, and can’t', async () => {
    await start({ MAIL_PROVIDER: 'none' });
    const m = (await call('GET', '/auth/methods', guest)).json();
    assert.deepEqual([m.password_reset, m.staff_password_link], [true, false]);
    assert.equal((await code(PERLITA)).json().error.code, 'NOT_SUPPORTED');
    const sa = bearer(await signIn(app, staff('sa')));
    assert.equal((await call('POST', '/staff/users/mswdo2/password-link', sa)).json().error.code, 'NOT_SUPPORTED');
  });

  it('a one-time password always meets the password rule and has no letters that look alike', () => {
    for (let i = 0; i < 200; i++) {
      const p = oneTimePassword();
      assert.equal(passwordProblem(p), null, p);
      assert.doesNotMatch(p, /[01OIl]/);
    }
  });
});
