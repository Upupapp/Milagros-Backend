import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { TokenMessage } from 'firebase-admin/messaging';
import { InProcessJobQueue } from '../../src/adapters/jobs/in-process.ts';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { FcmChannel, toAdminMessage, type FcmSender } from '../../src/adapters/notify/fcm.ts';
import { ConfigError, parseConfig } from '../../src/config/env.ts';
import { C } from '../../src/data/collections.ts';
import { Background } from '../../src/modules/events/background.ts';
import { EventBus } from '../../src/modules/events/bus.ts';
import { Notifier } from '../../src/modules/notifications/notifier.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import { DeadPushTokenError, type PushMessage } from '../../src/ports/notify.ts';

/** Stands in for Firebase Messaging: records what it is given, and fails tokens it was told to fail. */
class FakeSender implements FcmSender {
  readonly sent: TokenMessage[] = [];
  readonly failures = new Map<string, string | { code: string; message: string }>();
  async send(message: TokenMessage): Promise<string> {
    const failure = this.failures.get(message.token);
    if (failure) {
      const { code, message: text } = typeof failure === 'string' ? { code: failure, message: `fake ${failure}` } : failure;
      throw Object.assign(new Error(text), { code });
    }
    this.sent.push(message);
    return `projects/milagros-test/messages/${this.sent.length}`;
  }
}

const wire: PushMessage['message'] = {
  token: 'tok-1',
  notification: { title: 'Approved', body: 'Your Cedula is approved' },
  data: { kind: 'request.approved', deep_link: 'milagros://requests/1' },
  android: { priority: 'high', notification: { channel_id: 'requests' } },
  apns: { payload: { aps: { sound: 'default', 'thread-id': 'requests' } } },
};

function setup(sender: FakeSender) {
  const clock = new ManualClock();
  const store = new MemoryEngine(clock, new SequentialIdGen());
  const jobs = new InProcessJobQueue(store, clock);
  const events = new EventBus(store, jobs);
  const notifier = new Notifier(store, jobs, new FcmChannel(sender), clock);
  const bg = new Background(events, jobs, clock);
  return { clock, store, notifier, bg };
}

describe('FCM channel', () => {
  it('restates the wire message in the Admin SDK names', () => {
    assert.deepEqual(toAdminMessage(wire), {
      token: 'tok-1',
      notification: { title: 'Approved', body: 'Your Cedula is approved' },
      data: { kind: 'request.approved', deep_link: 'milagros://requests/1' },
      android: { priority: 'high', notification: { channelId: 'requests' } },
      apns: { payload: { aps: { sound: 'default', threadId: 'requests' } } },
    });
  });

  it('keeps quiet hours silent on both platforms', () => {
    const quiet: PushMessage['message'] = {
      ...wire,
      android: { priority: 'high', notification: { channel_id: 'requests', default_sound: false, notification_priority: 'PRIORITY_LOW' } },
      apns: { payload: { aps: { 'thread-id': 'requests' } } },
    };
    const m = toAdminMessage(quiet);
    assert.deepEqual(m.android, { priority: 'high', notification: { channelId: 'requests', defaultSound: false, priority: 'low' } });
    assert.deepEqual(m.apns, { payload: { aps: { threadId: 'requests' } } });
  });

  it('keeps an emergency time-sensitive on iOS', () => {
    const urgent: PushMessage['message'] = {
      ...wire,
      android: { priority: 'high', notification: { channel_id: 'emergency' } },
      apns: { payload: { aps: { sound: 'default', 'thread-id': 'advisories', 'interruption-level': 'time-sensitive' } } },
    };
    const m = toAdminMessage(urgent);
    assert.equal(m.android?.notification?.channelId, 'emergency');
    assert.deepEqual(m.apns, { payload: { aps: { sound: 'default', threadId: 'advisories', 'interruption-level': 'time-sensitive' } } });
  });

  it('every field the notifier really builds reaches the Admin SDK message', async () => {
    // Drive the real notifier (urgent, so every optional field is set) and compare key by key.
    const sender = new FakeSender();
    const { store, notifier, bg } = setup(sender);
    await store.repo(C.devices).insert({ user_id: 'u1', push_token: 'tok', platform: 'android', app_version: null, last_seen_at: 'x' });
    await store.run((tx) =>
      notifier.notify(tx, {
        user_id: 'u1',
        category: 'advisories',
        kind: 'advisory.published',
        level: 'urgent',
        title: 'Flood',
        body: 'Evacuate',
        deep_link: 'milagros://inbox',
      }),
    );
    await bg.drain();
    const m = sender.sent[0]!;
    assert.equal(m.android?.notification?.channelId, 'emergency');
    assert.equal(m.android?.priority, 'high');
    assert.equal((m.apns?.payload?.aps as Record<string, unknown>)['interruption-level'], 'time-sensitive');
    assert.equal(m.data?.['deep_link'], 'milagros://inbox');
  });

  it('returns the Firebase message id as the provider reference', async () => {
    const sender = new FakeSender();
    const r = await new FcmChannel(sender).send({ transport: 'push', to: 'tok-1', message: wire });
    assert.deepEqual(r, { ok: true, provider_ref: 'projects/milagros-test/messages/1', error: null });
    assert.equal(sender.sent.length, 1);
  });

  it('reports a token Firebase will never accept again as dead', async () => {
    for (const code of ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token']) {
      const sender = new FakeSender();
      sender.failures.set('tok-1', code);
      await assert.rejects(
        new FcmChannel(sender).send({ transport: 'push', to: 'tok-1', message: wire }),
        (e: unknown) => e instanceof DeadPushTokenError && e.code === code,
      );
    }
  });

  it('treats invalid-argument about the token as dead, but not about the payload', async () => {
    // The exact error Firebase returned for a fake token against milagros-mdrrmo.
    const sender = new FakeSender();
    sender.failures.set('tok-1', {
      code: 'messaging/invalid-argument',
      message: 'The registration token is not a valid FCM registration token',
    });
    await assert.rejects(
      new FcmChannel(sender).send({ transport: 'push', to: 'tok-1', message: wire }),
      (e: unknown) => e instanceof DeadPushTokenError,
    );
    sender.failures.set('tok-1', {
      code: 'messaging/invalid-argument',
      message: 'Invalid value at message.android.notification.channel_id',
    });
    await assert.rejects(
      new FcmChannel(sender).send({ transport: 'push', to: 'tok-1', message: wire }),
      (e: unknown) => !(e instanceof DeadPushTokenError),
    );
  });

  it('passes any other failure through, so the job is retried', async () => {
    const sender = new FakeSender();
    sender.failures.set('tok-1', 'messaging/server-unavailable');
    await assert.rejects(
      new FcmChannel(sender).send({ transport: 'push', to: 'tok-1', message: wire }),
      (e: unknown) => !(e instanceof DeadPushTokenError) && (e as { code?: string }).code === 'messaging/server-unavailable',
    );
  });

  it('does not send SMS or email', async () => {
    await assert.rejects(new FcmChannel(new FakeSender()).send({ transport: 'sms', to: '+639170000000', body: 'x' }), /cannot send sms/);
  });
});

describe('notifier with FCM', () => {
  it('forgets a dead device, still delivers to the live one, and does not retry', async () => {
    const sender = new FakeSender();
    const { store, notifier, bg, clock } = setup(sender);
    const dead = await store
      .repo(C.devices)
      .insert({ user_id: 'u1', push_token: 'gone', platform: 'android', app_version: null, last_seen_at: 'x' });
    await store.repo(C.devices).insert({ user_id: 'u1', push_token: 'live', platform: 'android', app_version: null, last_seen_at: 'x' });
    sender.failures.set('gone', 'messaging/registration-token-not-registered');
    await store.run((tx) =>
      notifier.notify(tx, { user_id: 'u1', category: 'requests', kind: 'k', level: 'success', title: 't', body: 'b' }),
    );
    await bg.drain();
    clock.advance(60_000);
    await bg.drain();
    assert.deepEqual(
      sender.sent.map((m) => m.token),
      ['live'],
    );
    assert.equal(await store.repo(C.devices).get(dead.id), null);
    const log = await store.repo(C.deliveryLog).all();
    assert.deepEqual(log.map((l) => [l.to, l.status, l.provider]).sort(), [
      ['gone', 'failed', 'fcm'],
      ['live', 'sent', 'fcm'],
    ]);
    assert.match(log.find((l) => l.to === 'gone')!.error!, /^unregistered/);
  });

  it('a temporary failure is retried and the device is kept', async () => {
    const sender = new FakeSender();
    const { store, notifier, bg, clock } = setup(sender);
    const device = await store
      .repo(C.devices)
      .insert({ user_id: 'u1', push_token: 'flaky', platform: 'ios', app_version: null, last_seen_at: 'x' });
    sender.failures.set('flaky', 'messaging/server-unavailable');
    await store.run((tx) => notifier.notify(tx, { user_id: 'u1', category: 'account', kind: 'k', level: 'info', title: 't', body: 'b' }));
    await bg.drain();
    assert.equal(sender.sent.length, 0);
    sender.failures.clear();
    clock.advance(60_000);
    await bg.drain();
    assert.deepEqual(
      sender.sent.map((m) => m.token),
      ['flaky'],
    );
    assert.notEqual(await store.repo(C.devices).get(device.id), null);
  });
});

describe('NOTIFY=fcm config', () => {
  it('needs the Firebase project id', () => {
    assert.throws(() => parseConfig({ NOTIFY: 'fcm' }), ConfigError);
    assert.equal(parseConfig({ NOTIFY: 'fcm', FIREBASE_PROJECT_ID: 'milagros-mdrrmo' }).NOTIFY, 'fcm');
  });
});
