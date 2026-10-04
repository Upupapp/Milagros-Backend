import { C, type NotificationCategory, type NotificationLevel, type NotificationRow } from '../../data/collections.ts';
import type { Clock } from '../../ports/clock.ts';
import type { JobQueue } from '../../ports/jobs.ts';
import type { NotificationChannel, PushMessage } from '../../ports/notify.ts';
import { UniqueViolationError, type DataStore, type RepositoryFactory } from '../../ports/repository.ts';

export interface NewNotification {
  user_id: string;
  category: NotificationCategory;
  kind: string;
  level: NotificationLevel;
  title: string;
  body: string;
  deep_link?: string | null;
  data?: Record<string, string>;
  event_id?: string | null;
}

const HIGH: NotificationCategory[] = ['requests', 'advisories', 'account'];

/** The FCM HTTP v1 message a real push would send (the mock channel records exactly this). */
export function fcmMessage(n: NotificationRow, token: string): PushMessage {
  return {
    transport: 'push',
    to: token,
    message: {
      token,
      notification: { title: n.title, body: n.body },
      data: { notification_id: n.id, kind: n.kind, level: n.level, category: n.category, ...(n.deep_link ? { deep_link: n.deep_link } : {}), ...n.data },
      android: { priority: HIGH.includes(n.category) ? 'high' : 'normal', notification: { channel_id: n.category } },
      apns: { payload: { aps: { sound: 'default', 'thread-id': n.category } } },
    },
  };
}

/**
 * Writes the in-app notification and queues its push in the caller's unit of work. Idempotent per
 * (event, user, kind), so a retried event handler never notifies twice.
 */
export class Notifier {
  constructor(
    private readonly store: DataStore,
    private readonly jobs: JobQueue,
    private readonly channel: NotificationChannel,
    private readonly clock: Clock,
  ) {
    jobs.register('notify.push', (p) => this.push(String(p['notification_id'])));
  }

  async notify(tx: RepositoryFactory, input: NewNotification): Promise<NotificationRow> {
    const repo = tx.repo(C.notifications);
    if (input.event_id) {
      const existing = await repo.findOne({ event_id: input.event_id, user_id: input.user_id, kind: input.kind });
      if (existing) return existing;
    }
    let row: NotificationRow;
    try {
      row = await repo.insert({
        user_id: input.user_id, category: input.category, kind: input.kind, level: input.level, title: input.title, body: input.body,
        deep_link: input.deep_link ?? null, data: input.data ?? {}, event_id: input.event_id ?? null, read_at: null,
      });
    } catch (err) {
      if (err instanceof UniqueViolationError && input.event_id) return (await repo.findOne({ event_id: input.event_id, user_id: input.user_id, kind: input.kind }))!;
      throw err;
    }
    await this.jobs.enqueue('notify.push', { notification_id: row.id }, { key: `push:${row.id}`, tx });
    return row;
  }

  /** Sends to every device of the user that has not had it yet (a retry never double-sends). */
  private async push(notificationId: string): Promise<void> {
    const n = await this.store.repo(C.notifications).get(notificationId);
    if (!n) return;
    const log = this.store.repo(C.deliveryLog);
    const devices = await this.store.repo(C.devices).all({ user_id: n.user_id });
    if (devices.length === 0) {
      await log.insert({ notification_id: n.id, user_id: n.user_id, device_id: null, transport: 'push', to: null, status: 'no_device', error: null, payload: null, provider: this.channel.kind });
      return;
    }
    const done = new Set((await log.all({ notification_id: n.id, status: 'sent' })).map((d) => d.device_id));
    let failure: Error | null = null;
    for (const d of devices) {
      if (done.has(d.id)) continue;
      const msg = fcmMessage(n, d.push_token);
      try {
        await this.channel.send(msg);
        await log.insert({ notification_id: n.id, user_id: n.user_id, device_id: d.id, transport: 'push', to: d.push_token, status: 'sent', error: null, payload: msg.message, provider: this.channel.kind });
      } catch (err) {
        failure = err instanceof Error ? err : new Error(String(err));
        await log.insert({ notification_id: n.id, user_id: n.user_id, device_id: d.id, transport: 'push', to: d.push_token, status: 'failed', error: failure.message, payload: msg.message, provider: this.channel.kind });
      }
    }
    void this.clock;
    if (failure) throw failure;
  }
}
