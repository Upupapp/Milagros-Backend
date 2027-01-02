/** MAIL_PROVIDER=smtp (Kim, 2 Jan 2027): emails go out through an SMTP server such as Gmail. No test opens a connection. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SmtpMail } from '../../src/adapters/mail/smtp.ts';
import { ConfigError, parseConfig } from '../../src/config/env.ts';
import { createDeps } from '../../src/container.ts';

const message = { to: 'juana.prueba@example.com', subject: 'Your code', text: 'Code 123456', html: '<p>Code 123456</p>' };

describe('SMTP mail', () => {
  const opts = {
    host: 'smtp.example.test',
    port: 587,
    user: 'login@example.test',
    password: 'pw-123456789',
    fromEmail: 'sender@example.com',
    fromName: 'Milagros, Masbate',
  };

  it('sends one email from the sender name and address, with both bodies', async () => {
    const mails: unknown[] = [];
    const mail = new SmtpMail({ ...opts, transport: { sendMail: async (m) => void mails.push(m) } });
    await mail.send('signup-1', message);
    await mail.send('signup-1', message);
    assert.deepEqual(mails, [
      {
        from: { name: 'Milagros, Masbate', address: 'sender@example.com' },
        to: message.to,
        subject: message.subject,
        text: message.text,
        html: message.html,
      },
    ]);
  });

  it('turns failures into short codes and lets a failed id be tried again', async () => {
    let calls = 0;
    const errors = [
      Object.assign(new Error('Invalid login: 535 pw-123456789'), { code: 'EAUTH', responseCode: 535 }),
      new Error('connect ETIMEDOUT'),
    ];
    const mail = new SmtpMail({
      ...opts,
      transport: {
        sendMail: async () => {
          calls++;
          const e = errors.shift();
          if (e) throw e;
        },
      },
    });
    await assert.rejects(mail.send('a', message), (e: Error) => e.message === 'SMTP_AUTH_REJECTED');
    await assert.rejects(mail.send('a', message), (e: Error) => e.message === 'SMTP_UNAVAILABLE');
    await mail.send('a', message);
    assert.equal(calls, 3);
  });

  it('config: smtp needs host, login, password and sender, never echoes the password, and selects the SMTP sender', () => {
    const base = { NODE_ENV: 'test', DATA_ADAPTER: 'memory', MAIL_PROVIDER: 'smtp' };
    const full = {
      ...base,
      SMTP_HOST: 'smtp.gmail.com',
      SMTP_USER: 'sender@example.com',
      SMTP_PASSWORD: 'abcdefghijklmnop',
      MAIL_FROM_EMAIL: 'sender@example.com',
    };
    for (const key of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASSWORD', 'MAIL_FROM_EMAIL'] as const) {
      const { [key]: _gone, ...rest } = full;
      assert.throws(
        () => parseConfig(rest),
        (e: unknown) => e instanceof ConfigError && e.message.includes(key),
      );
    }
    assert.throws(
      () => parseConfig({ ...full, SMTP_PASSWORD: 'zq7' }),
      (e: unknown) => e instanceof ConfigError && e.message.includes('SMTP_PASSWORD') && !e.message.includes('zq7'),
    );
    const c = parseConfig(full);
    assert.equal(c.SMTP_PORT, 587);
    assert.equal(createDeps(c).deps.mail.kind, 'smtp');
  });
});
