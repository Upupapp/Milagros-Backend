/**
 * MAIL_PROVIDER=brevo (Kim, 22 Dec 2026): sign-up codes go out through Brevo's transactional API. No test reaches Brevo.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BrevoMail, BREVO_ENDPOINT, type BrevoFetch } from '../../src/adapters/mail/brevo.ts';
import { ConfigError, parseConfig } from '../../src/config/env.ts';
import { createDeps } from '../../src/container.ts';

const KEY = 'xkeysib-test-0000000000000000000000';
const message = { to: 'juana.prueba@example.com', subject: 'Your code', text: 'Code 123456', html: '<p>Code 123456</p>' };

function fake(statuses: number[]) {
  const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const fetch: BrevoFetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> });
    const status = statuses.shift() ?? 201;
    return { status, text: async () => '{}' };
  };
  return { calls, fetch };
}

describe('Brevo mail', () => {
  it('posts one transactional email with the key header, the sender and both bodies', async () => {
    const f = fake([201]);
    const mail = new BrevoMail({ apiKey: KEY, fromEmail: 'sender@example.com', fromName: 'Milagros, Masbate', fetch: f.fetch });
    await mail.send('signup-1', message);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0]!.url, BREVO_ENDPOINT);
    assert.equal(f.calls[0]!.headers['api-key'], KEY);
    assert.deepEqual(f.calls[0]!.body.sender, { name: 'Milagros, Masbate', email: 'sender@example.com' });
    assert.deepEqual(f.calls[0]!.body.to, [{ email: message.to }]);
    assert.equal(f.calls[0]!.body.subject, message.subject);
    assert.equal(f.calls[0]!.body.htmlContent, message.html);
    assert.equal(f.calls[0]!.body.textContent, message.text);
  });

  it('sends the same id once, but tries again after a failure', async () => {
    const f = fake([500, 201]);
    const mail = new BrevoMail({ apiKey: KEY, fromEmail: 'sender@example.com', fromName: 'M', fetch: f.fetch });
    await assert.rejects(mail.send('signup-2', message), /BREVO_REJECTED:500/);
    await mail.send('signup-2', message);
    await mail.send('signup-2', message);
    assert.equal(f.calls.length, 2);
  });

  it('fails with short codes that never carry the key or the address', async () => {
    for (const [status, code] of [
      [401, 'BREVO_AUTH_REJECTED'],
      [429, 'BREVO_RATE_LIMITED'],
      [400, 'BREVO_REJECTED:400'],
    ] as const) {
      const mail = new BrevoMail({ apiKey: KEY, fromEmail: 'sender@example.com', fromName: 'M', fetch: fake([status]).fetch });
      await assert.rejects(mail.send(`id-${status}`, message), (e: Error) => {
        assert.equal(e.message, code);
        return true;
      });
    }
  });

  it('config: brevo needs its key and a sender, never echoes the key, and selects the Brevo sender', () => {
    const base = { NODE_ENV: 'test', DATA_ADAPTER: 'memory' };
    assert.throws(
      () => parseConfig({ ...base, MAIL_PROVIDER: 'brevo', MAIL_FROM_EMAIL: 'sender@example.com' }),
      (e: unknown) => e instanceof ConfigError && e.message.includes('BREVO_API_KEY'),
    );
    assert.throws(
      () => parseConfig({ ...base, MAIL_PROVIDER: 'brevo', BREVO_API_KEY: 'short-zq7', MAIL_FROM_EMAIL: 'sender@example.com' }),
      (e: unknown) => e instanceof ConfigError && e.message.includes('BREVO_API_KEY') && !e.message.includes('short-zq7'),
    );
    assert.throws(() => parseConfig({ ...base, MAIL_PROVIDER: 'brevo', BREVO_API_KEY: KEY }), /MAIL_FROM_EMAIL/);
    const c = parseConfig({ ...base, MAIL_PROVIDER: 'brevo', BREVO_API_KEY: KEY, MAIL_FROM_EMAIL: 'sender@example.com' });
    assert.equal(c.MAIL_FROM_NAME, 'Milagros, Masbate');
    assert.equal(createDeps(c).deps.mail.kind, 'brevo');
  });
});
