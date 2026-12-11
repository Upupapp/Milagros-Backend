/**
 * BE-17: the Semaphore SMS transport over a fake HTTP client (never the real API), the SMS part count, and the
 * SMS_PROVIDER config. Synthetic numbers only (the demo 9xxx block).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SemaphoreSmsTransport, SEMAPHORE_ENDPOINT, type SemaphoreFetch } from '../../src/adapters/alerts/semaphore.ts';
import { smsParts } from '../../src/ports/alerts.ts';
import { ConfigError, parseConfig } from '../../src/config/env.ts';
import { createDeps } from '../../src/container.ts';

const KEY = 'synthetic-semaphore-key-0000';
type Call = { url: string; form: URLSearchParams; headers: Record<string, string> };
function fake(reply: (call: Call) => { status: number; body: unknown } | Promise<never>) {
  const calls: Call[] = [];
  const fetch: SemaphoreFetch = async (url, init) => {
    const call = { url, form: new URLSearchParams(init.body), headers: init.headers };
    calls.push(call);
    const r = await reply(call);
    return { status: r.status, text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)) };
  };
  return { calls, fetch };
}
const accepted = (id: number | string, status = 'Queued') => ({
  status: 200,
  body: [
    {
      message_id: id,
      user_id: 1,
      user: 'synthetic@example.com',
      account_id: 1,
      account: 'Synthetic',
      recipient: '639190009002',
      message: 'x',
      sender_name: 'MILAGROS',
      network: 'Globe',
      status,
      type: 'single',
      source: 'Api',
      created_at: '2026-11-18 08:00:00',
      updated_at: '2026-11-18 08:00:00',
    },
  ],
});
const input = (over: Partial<Parameters<SemaphoreSmsTransport['send']>[0]> = {}) => ({
  channel: 'sms' as const,
  user_id: 'u1',
  idempotency_key: 'alert:a:1:' + Math.random(),
  text: 'Synthetic advisory: move to the evacuation centre.',
  advisory_id: 'a',
  content_revision: 1,
  to: '09190009002',
  ...over,
});
const transport = (fetch: SemaphoreFetch, senderName: string | null = 'MILAGROS') =>
  new SemaphoreSmsTransport({ apiKey: KEY, senderName, dailyPartCap: 500, fetch });

describe('BE-17 Semaphore SMS transport', () => {
  it('posts the form Semaphore expects and maps a queued message to provider_accepted', async () => {
    const f = fake(() => accepted(4242));
    const r = await transport(f.fetch).send(input());
    assert.deepEqual(r, { state: 'provider_accepted', provider_ref: 'semaphore:4242', error: null, retry_safe: false });
    assert.equal(f.calls.length, 1);
    const c = f.calls[0]!;
    assert.equal(c.url, SEMAPHORE_ENDPOINT);
    assert.equal(c.headers['content-type'], 'application/x-www-form-urlencoded');
    assert.equal(c.form.get('apikey'), KEY);
    assert.equal(c.form.get('number'), '639190009002');
    assert.equal(c.form.get('message'), input().text);
    assert.equal(c.form.get('sendername'), 'MILAGROS');
  });
  it('leaves sendername out when none is configured (the account default applies)', async () => {
    const f = fake(() => accepted(1));
    await transport(f.fetch, null).send(input());
    assert.equal(f.calls[0]!.form.has('sendername'), false);
  });
  it('accepts +63 and spaced forms of the number', async () => {
    const f = fake(() => accepted(2));
    await transport(f.fetch).send(input({ to: '+63 919 000 9002' }));
    assert.equal(f.calls[0]!.form.get('number'), '639190009002');
  });
  it('calls Semaphore once per idempotency key, even when asked twice', async () => {
    const f = fake(() => accepted(7));
    const t = transport(f.fetch);
    const one = input();
    const [a, b] = await Promise.all([t.send(one), t.send(one)]);
    const c = await t.send(one);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(a, b);
    assert.deepEqual(a, c);
    await t.send(input());
    assert.equal(f.calls.length, 2);
  });
  it('never calls Semaphore without a valid PH mobile, for push, or for text Semaphore would drop', async () => {
    const f = fake(() => accepted(1));
    const t = transport(f.fetch);
    assert.deepEqual(await t.send(input({ to: null })), {
      state: 'failed',
      provider_ref: null,
      error: 'SMS_NO_VALID_NUMBER',
      retry_safe: true,
    });
    assert.equal((await t.send(input({ to: '12345' }))).error, 'SMS_NO_VALID_NUMBER');
    assert.equal((await t.send(input({ channel: 'push', to: null }))).error, 'SMS_ONLY');
    assert.equal((await t.send(input({ text: 'TEST advisory' }))).error, 'SEMAPHORE_TEST_PREFIX');
    assert.equal(f.calls.length, 0);
  });
  it('maps a Failed or Refunded message to a retry-safe failure', async () => {
    for (const status of ['Failed', 'Refunded']) {
      const r = await transport(fake(() => accepted(9, status)).fetch).send(input());
      assert.deepEqual(r, { state: 'failed', provider_ref: null, error: 'SEMAPHORE_MESSAGE_FAILED', retry_safe: true });
    }
    assert.equal((await transport(fake(() => accepted(9, 'Pending')).fetch).send(input())).state, 'provider_accepted');
  });
  it('maps rejections to short codes that never carry the number or the key', async () => {
    const cases: [number, unknown, string][] = [
      [401, { message: 'Unauthorized' }, 'SEMAPHORE_AUTH_REJECTED'],
      [403, 'Forbidden', 'SEMAPHORE_AUTH_REJECTED'],
      [429, 'slow down', 'SEMAPHORE_RATE_LIMITED'],
      [422, { number: ['The number 639190009002 is invalid.'] }, 'SEMAPHORE_REJECTED:number'],
      [400, { sendername: ['The selected sendername is invalid.'], message: ['bad'] }, 'SEMAPHORE_REJECTED:message,sendername'],
      [200, { apikey: ['The apikey field is required.'] }, 'SEMAPHORE_AUTH_REJECTED'],
      [404, '<html>', 'SEMAPHORE_REJECTED'],
    ];
    for (const [status, body, code] of cases) {
      const r = await transport(fake(() => ({ status, body })).fetch).send(input());
      assert.equal(r.state, 'failed');
      assert.equal(r.error, code, String(status));
      assert.equal(r.retry_safe, true);
      assert.ok(!r.error!.includes('9190009002') && !r.error!.includes(KEY));
    }
  });
  it('throws (the delivery records Unknown, never a blind resend) on a server error, a timeout or an unreadable reply', async () => {
    for (const reply of [
      () => ({ status: 502, body: 'Bad gateway' }),
      () => Promise.reject(new Error('socket hang up')),
      () => ({ status: 200, body: 'not json' }),
      () => ({ status: 200, body: [] }),
      () => ({ status: 200, body: [{ status: 'Queued' }] }),
    ])
      await assert.rejects(transport(fake(reply).fetch).send(input()));
  });
  it('has no signed receipts, sends SMS only and states its credit policy', () => {
    const t = transport(fake(() => accepted(1)).fetch);
    assert.equal(t.verifyReceipt(), false);
    assert.deepEqual([...t.channels], ['sms']);
    assert.deepEqual(t.smsPolicy, { maxParts: 3, dailyPartCap: 500 });
  });
});

describe('BE-17 SMS parts', () => {
  it('counts GSM-7 at 160 then 153 per part, extension characters as two', () => {
    assert.equal(smsParts('a'.repeat(160)), 1);
    assert.equal(smsParts('a'.repeat(161)), 2);
    assert.equal(smsParts('a'.repeat(306)), 2);
    assert.equal(smsParts('a'.repeat(307)), 3);
    assert.equal(smsParts('€'.repeat(80)), 1);
    assert.equal(smsParts('€'.repeat(81)), 2);
    assert.equal(smsParts('Lumikas sa Barangay Hall, ñ Ñ'.padEnd(160, '.')), 1);
  });
  it('counts anything outside GSM-7 as UCS-2 at 70 then 67 per part', () => {
    assert.equal(smsParts('“'.repeat(70)), 1);
    assert.equal(smsParts('“'.repeat(71)), 2);
    assert.equal(smsParts('🚨'.repeat(35)), 1);
    assert.equal(smsParts('🚨'.repeat(36)), 2);
  });
});

describe('BE-17 SMS_PROVIDER config', () => {
  const base = { NODE_ENV: 'test', DATA_ADAPTER: 'memory' };
  it('is off by default with a 500-part daily cap', () => {
    const c = parseConfig(base);
    assert.equal(c.SMS_PROVIDER, 'none');
    assert.equal(c.SMS_DAILY_CAP, 500);
    assert.equal(createDeps(c).deps.alertTransport.kind, 'unavailable');
  });
  it('refuses semaphore without its key, and never echoes a key it was given', () => {
    assert.throws(
      () => parseConfig({ ...base, SMS_PROVIDER: 'semaphore' }),
      (e: unknown) => e instanceof ConfigError && e.message.includes('SEMAPHORE_API_KEY'),
    );
    assert.throws(
      () => parseConfig({ ...base, SMS_PROVIDER: 'semaphore', SEMAPHORE_API_KEY: 'zq7' }),
      (e: unknown) => e instanceof ConfigError && e.message.includes('SEMAPHORE_API_KEY') && !e.message.includes('zq7'),
    );
    assert.throws(
      () => parseConfig({ ...base, SMS_PROVIDER: 'semaphore', SEMAPHORE_API_KEY: KEY, SEMAPHORE_SENDER_NAME: 'MILAGROS LGU MASBATE' }),
      /SEMAPHORE_SENDER_NAME/,
    );
    assert.throws(() => parseConfig({ ...base, SMS_DAILY_CAP: '0' }), /SMS_DAILY_CAP/);
  });
  it('selects the Semaphore transport with the configured cap', () => {
    const c = parseConfig({
      ...base,
      SMS_PROVIDER: 'semaphore',
      SEMAPHORE_API_KEY: KEY,
      SEMAPHORE_SENDER_NAME: 'MILAGROS',
      SMS_DAILY_CAP: '40',
    });
    const t = createDeps(c).deps.alertTransport;
    assert.equal(t.kind, 'semaphore');
    assert.deepEqual(t.smsPolicy, { maxParts: 3, dailyPartCap: 40 });
  });
});
