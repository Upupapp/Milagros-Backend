/**
 * BE-17: advisory SMS through the Semaphore and Firebase + Twilio transports, end to end through the send pipeline, over
 * fake HTTP and Firestore clients (never a real API). Synthetic residents and numbers only.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, PERLITA, signIn } from '../helpers.ts';
import { alertFixture } from '../alert-fixtures.ts';
import { caller } from '../request-helpers.ts';
import { SemaphoreSmsTransport, type SemaphoreFetch } from '../../src/adapters/alerts/semaphore.ts';
import { SMS_DAILY_USAGE_SETTING } from '../../src/modules/alerts/delivery.ts';
import { FirebaseTwilioSmsTransport } from '../../src/adapters/alerts/firebase-twilio.ts';

type Reply = { status: number; body: unknown };
function semaphore(replies: Reply[], dailyPartCap = 500) {
  const numbers: string[] = [];
  let n = 0;
  const fetch: SemaphoreFetch = async (_url, init) => {
    numbers.push(new URLSearchParams(init.body).get('number')!);
    const r = replies[Math.min(n++, replies.length - 1)]!;
    return { status: r.status, text: async () => JSON.stringify(r.body) };
  };
  return {
    numbers,
    transport: new SemaphoreSmsTransport({ apiKey: 'synthetic-semaphore-key-0000', senderName: 'MILAGROS', dailyPartCap, fetch }),
  };
}
const queued = (id: number): Reply => ({
  status: 200,
  body: [{ message_id: id, recipient: '639190009002', status: 'Queued', network: 'Smart' }],
});

describe('BE-17 advisory SMS through Semaphore', () => {
  let app: FastifyInstance;
  let sa: Record<string, string>;
  let clock: ManualClock;
  let call: ReturnType<typeof caller>;
  beforeEach(async () => {
    clock = new ManualClock('2026-11-18T00:00:00.000Z');
    app = await buildDemoApp({}, { clock });
    sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
    call = caller(app);
  });
  afterEach(() => app.close());
  const send = (path: string, version: number, channels: string[]) =>
    call('POST', path + '/send', sa, { client_uuid: randomUUID(), expected_version: version, channels });

  it('sends the SMS channel once to the profile number, records the reference, and leaves push to publication', async () => {
    const s = semaphore([queued(5150)]);
    app.deps.alertTransport = s.transport;
    const f = await alertFixture(app, sa, 'Published');
    assert.equal((await call('GET', '/staff/alert-context', sa)).json().provider, 'semaphore');
    assert.equal(f.bundle.provider.state, 'semaphore');
    let r = await send(f.path, f.bundle.advisory.version, ['push', 'sms']);
    assert.equal(r.statusCode, 400, r.body);
    assert.equal(r.json().error.code, 'ADVISORY_CHANNEL_NOT_CONNECTED');
    assert.equal(await app.deps.store.repo(C.alertDeliveries).count(), 0);
    const command = { client_uuid: randomUUID(), expected_version: f.bundle.advisory.version, channels: ['sms'] };
    r = await call('POST', f.path + '/send', sa, command);
    assert.equal(r.statusCode, 200, r.body);
    const [d0] = r.json().deliveries;
    assert.equal(d0.provider, 'semaphore');
    assert.equal(d0.channel, 'sms');
    await app.deps.background.drain();
    const d = await app.deps.store.repo(C.alertDeliveries).require(d0.id);
    assert.equal(d.state, 'provider_accepted');
    assert.equal(d.provider_ref, 'semaphore:5150');
    assert.equal(d.error, null);
    assert.deepEqual(s.numbers, ['639190009002']);
    r = await call('POST', f.path + '/send', sa, command);
    assert.equal(r.statusCode, 200, r.body);
    await app.deps.background.drain();
    assert.equal(s.numbers.length, 1);
    const history = (await call('GET', f.path + '/history?limit=50', sa)).json().items as { action: string; reason: string }[];
    assert.match(history.find((h) => h.action === 'send')!.reason, /^1 attempt queued through semaphore\./);
    assert.deepEqual((await app.deps.store.repo(C.systemSettings).findOne({ key: SMS_DAILY_USAGE_SETTING }))!.value, {
      day: '2026-11-18',
      parts: 1,
    });
  });

  it('stops at the daily cap: nothing is sent and the attempt is a retry-safe failure that names the cap', async () => {
    const s = semaphore([queued(1), queued(2)], 1);
    app.deps.alertTransport = s.transport;
    const first = await alertFixture(app, sa, 'Published');
    let r = await send(first.path, first.bundle.advisory.version, ['sms']);
    assert.equal(r.statusCode, 200, r.body);
    await app.deps.background.drain();
    const second = await alertFixture(app, sa, 'Published');
    r = await send(second.path, second.bundle.advisory.version, ['sms']);
    assert.equal(r.statusCode, 200, r.body);
    await app.deps.background.drain();
    const d = await app.deps.store.repo(C.alertDeliveries).require(r.json().deliveries[0].id);
    assert.equal(d.state, 'failed');
    assert.equal(d.error, 'SMS_DAILY_CAP_REACHED');
    assert.equal(d.retry_eligible, true);
    assert.equal(s.numbers.length, 1);
    r = await call('POST', second.path + '/retry', sa, {
      client_uuid: randomUUID(),
      expected_version: r.json().advisory_version,
      channels: ['sms'],
      delivery_ids: [d.id],
    });
    assert.equal(r.statusCode, 200, r.body);
    await app.deps.background.drain();
    assert.equal((await app.deps.store.repo(C.alertDeliveries).require(d.id)).error, 'SMS_DAILY_CAP_REACHED');
    assert.equal(s.numbers.length, 1);
  });

  it('retries a rejected message only after Semaphore said nothing was queued', async () => {
    const s = semaphore([{ status: 422, body: { sendername: ['The selected sendername is invalid.'] } }, queued(77)]);
    app.deps.alertTransport = s.transport;
    const f = await alertFixture(app, sa, 'Published');
    let r = await send(f.path, f.bundle.advisory.version, ['sms']);
    await app.deps.background.drain();
    const id = r.json().deliveries[0].id;
    let d = await app.deps.store.repo(C.alertDeliveries).require(id);
    assert.equal(d.state, 'failed');
    assert.equal(d.error, 'SEMAPHORE_REJECTED:sendername');
    assert.equal(d.retry_eligible, true);
    r = await call('POST', f.path + '/retry', sa, {
      client_uuid: randomUUID(),
      expected_version: r.json().advisory_version,
      channels: ['sms'],
      delivery_ids: [id],
    });
    assert.equal(r.statusCode, 200, r.body);
    await app.deps.background.drain();
    d = await app.deps.store.repo(C.alertDeliveries).require(id);
    assert.equal(d.state, 'provider_accepted');
    assert.equal(d.attempt_number, 2);
    assert.equal(s.numbers.length, 2);
  });

  it('skips residents with no valid PH mobile and says why', async () => {
    const s = semaphore([queued(1)]);
    app.deps.alertTransport = s.transport;
    const account = (await app.deps.store.repo(C.residentAccounts).findOne({ email: PERLITA }))!;
    for (const [mobile, reason] of [
      ['0812345', 'invalid_phone'],
      [null, 'missing_phone'],
    ] as const) {
      const current = await app.deps.store.repo(C.residentAccounts).require(account.id);
      await app.deps.store.repo(C.residentAccounts).update(current.id, { mobile }, current.version);
      const f = await alertFixture(app, sa, 'Published');
      const r = await send(f.path, f.bundle.advisory.version, ['sms']);
      assert.equal(r.statusCode, 409, r.body);
      assert.equal(r.json().error.code, 'ADVISORY_NO_NEW_ELIGIBLE_ATTEMPTS');
      assert.deepEqual(r.json().error.details, { [reason]: 1 });
      assert.match(
        r.json().error.message,
        reason === 'missing_phone' ? /no mobile number \(1\)/ : /mobile number is not a PH mobile \(1\)/,
      );
    }
    assert.equal(s.numbers.length, 0);
  });

  it('refuses SMS text over three parts before anything is queued', async () => {
    app.deps.alertTransport = semaphore([queued(1)]).transport;
    const f = await alertFixture(app, sa, 'Published', false, { sms_text: 'a'.repeat(460) });
    const r = await send(f.path, f.bundle.advisory.version, ['sms']);
    assert.equal(r.statusCode, 400, r.body);
    assert.equal(r.json().error.code, 'ADVISORY_PROVIDER_TEXT_LIMIT');
    assert.equal(await app.deps.store.repo(C.alertDeliveries).count(), 0);
  });

  it('Firebase + Twilio: one extension document per attempt, the same daily cap and the same skip rules', async () => {
    const docs = new Map<string, { to: string; body: string }>();
    app.deps.alertTransport = new FirebaseTwilioSmsTransport(
      {
        async create(id, data) {
          if (docs.has(id)) throw Object.assign(new Error('exists'), { code: 6 });
          docs.set(id, data);
        },
      },
      'messages',
      1,
    );
    const first = await alertFixture(app, sa, 'Published');
    assert.equal(first.bundle.provider.state, 'firebase-twilio');
    let r = await send(first.path, first.bundle.advisory.version, ['push', 'sms']);
    assert.equal(r.json().error.code, 'ADVISORY_CHANNEL_NOT_CONNECTED');
    r = await send(first.path, first.bundle.advisory.version, ['sms']);
    assert.equal(r.statusCode, 200, r.body);
    await app.deps.background.drain();
    const d = await app.deps.store.repo(C.alertDeliveries).require(r.json().deliveries[0].id);
    assert.equal(d.provider, 'firebase-twilio');
    assert.equal(d.state, 'provider_accepted');
    assert.equal(d.provider_ref, 'firebase:messages/' + d.idempotency_key);
    assert.deepEqual([...docs.values()], [{ to: '+639190009002', body: first.content.sms_text }]);
    const second = await alertFixture(app, sa, 'Published');
    r = await send(second.path, second.bundle.advisory.version, ['sms']);
    await app.deps.background.drain();
    assert.equal((await app.deps.store.repo(C.alertDeliveries).require(r.json().deliveries[0].id)).error, 'SMS_DAILY_CAP_REACHED');
    assert.equal(docs.size, 1);
    const big = await alertFixture(app, sa, 'Published', false, { sms_text: 'a'.repeat(460) });
    r = await send(big.path, big.bundle.advisory.version, ['sms']);
    assert.equal(r.json().error.code, 'ADVISORY_PROVIDER_TEXT_LIMIT');
  });
});
