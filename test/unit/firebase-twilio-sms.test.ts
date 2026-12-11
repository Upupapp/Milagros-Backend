/**
 * BE-17: SMS through the Firebase "Send Messages with Twilio" extension, over a fake Firestore writer (never a real
 * project), and its SMS_PROVIDER config. Synthetic numbers only (the demo 9xxx block).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FirebaseTwilioSmsTransport, type SmsQueueWriter } from '../../src/adapters/alerts/firebase-twilio.ts';
import { ConfigError, parseConfig } from '../../src/config/env.ts';

function fakeFirestore(fail?: (id: string) => unknown) {
  const docs = new Map<string, { to: string; body: string }>();
  const writer: SmsQueueWriter = {
    async create(id, data) {
      const error = fail?.(id);
      if (error) throw error;
      if (docs.has(id)) throw Object.assign(new Error('6 ALREADY_EXISTS: Document already exists'), { code: 6 });
      docs.set(id, data);
    },
  };
  return { docs, writer };
}
const input = (over: Partial<Parameters<FirebaseTwilioSmsTransport['send']>[0]> = {}) => ({
  channel: 'sms' as const,
  user_id: 'u1',
  idempotency_key: 'alert:a:1:' + Math.random().toString(36).slice(2),
  text: 'Synthetic advisory: move to the evacuation centre.',
  advisory_id: 'a',
  content_revision: 1,
  to: '09190009002',
  ...over,
});

describe('BE-17 Firebase + Twilio extension SMS transport', () => {
  it('writes one {to, body} document named by the idempotency key, with the number in E.164', async () => {
    const f = fakeFirestore();
    const t = new FirebaseTwilioSmsTransport(f.writer, 'messages', 500);
    const one = input();
    const r = await t.send(one);
    assert.deepEqual(r, {
      state: 'provider_accepted',
      provider_ref: 'firebase:messages/' + one.idempotency_key,
      error: null,
      retry_safe: false,
    });
    assert.deepEqual(f.docs.get(one.idempotency_key), { to: '+639190009002', body: one.text });
    assert.deepEqual(Object.keys(f.docs.get(one.idempotency_key)!).sort(), ['body', 'to']);
  });
  it('never makes a second document (or text) for the same attempt', async () => {
    const f = fakeFirestore();
    const t = new FirebaseTwilioSmsTransport(f.writer, 'messages', 500);
    const one = input();
    const a = await t.send(one);
    const b = await t.send(one);
    assert.equal(f.docs.size, 1);
    assert.deepEqual(a, b);
  });
  it('writes nothing without a valid PH mobile, or for push', async () => {
    const f = fakeFirestore();
    const t = new FirebaseTwilioSmsTransport(f.writer, 'messages', 500);
    assert.equal((await t.send(input({ to: null }))).error, 'SMS_NO_VALID_NUMBER');
    assert.equal((await t.send(input({ to: '0812345' }))).error, 'SMS_NO_VALID_NUMBER');
    assert.equal((await t.send(input({ channel: 'push', to: null }))).error, 'SMS_ONLY');
    assert.equal(f.docs.size, 0);
  });
  it('reports a refused write as retry-safe, and anything uncertain by throwing (Unknown)', async () => {
    for (const code of [7, 16, 'permission-denied']) {
      const t = new FirebaseTwilioSmsTransport(fakeFirestore(() => Object.assign(new Error('denied'), { code })).writer, 'messages', 500);
      assert.deepEqual(await t.send(input()), {
        state: 'failed',
        provider_ref: null,
        error: 'FIREBASE_SMS_WRITE_REFUSED',
        retry_safe: true,
      });
    }
    for (const code of [4, 14, undefined]) {
      const t = new FirebaseTwilioSmsTransport(
        fakeFirestore(() => Object.assign(new Error('deadline or unavailable'), { code })).writer,
        'messages',
        500,
      );
      await assert.rejects(t.send(input()));
    }
  });
  it('sends SMS only, states its credit policy and has no signed receipts', () => {
    const t = new FirebaseTwilioSmsTransport(fakeFirestore().writer, 'sms/lgu/outbox', 40);
    assert.deepEqual([...t.channels], ['sms']);
    assert.deepEqual(t.smsPolicy, { maxParts: 3, dailyPartCap: 40 });
    assert.equal(t.verifyReceipt(), false);
  });
});

describe('BE-17 SMS_PROVIDER=firebase-twilio config', () => {
  const base = { NODE_ENV: 'test', DATA_ADAPTER: 'memory' };
  it('needs the Firebase project and defaults the collection to messages', () => {
    assert.throws(
      () => parseConfig({ ...base, SMS_PROVIDER: 'firebase-twilio' }),
      (e: unknown) => e instanceof ConfigError && e.message.includes('FIREBASE_PROJECT_ID'),
    );
    const c = parseConfig({ ...base, SMS_PROVIDER: 'firebase-twilio', FIREBASE_PROJECT_ID: 'synthetic-project' });
    assert.equal(c.SMS_FIRESTORE_COLLECTION, 'messages');
    assert.equal(
      parseConfig({
        ...base,
        SMS_PROVIDER: 'firebase-twilio',
        FIREBASE_PROJECT_ID: 'synthetic-project',
        SMS_FIRESTORE_COLLECTION: 'sms/lgu/outbox',
      }).SMS_FIRESTORE_COLLECTION,
      'sms/lgu/outbox',
    );
    assert.throws(() => parseConfig({ ...base, SMS_FIRESTORE_COLLECTION: 'sms/lgu' }), /SMS_FIRESTORE_COLLECTION/);
  });
});
