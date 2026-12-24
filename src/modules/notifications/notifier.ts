import {
  C,
  type DeliveryLogRow,
  type DeviceRow,
  type NotificationCategory,
  type NotificationLevel,
  type NotificationPreferenceRow,
  type NotificationRow,
  type PrefChannel,
} from '../../data/collections.ts';
import { manilaMinutes } from '../../lib/time.ts';
import type { Clock } from '../../ports/clock.ts';
import type { JobQueue } from '../../ports/jobs.ts';
import { DeadPushTokenError, type NotificationChannel, type PushMessage } from '../../ports/notify.ts';
import { NotFoundError, UniqueViolationError, type DataStore, type RepositoryFactory } from '../../ports/repository.ts';
import { phoneDevices } from '../identity/devices.ts';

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
  /** Explicit dedupe key (unique per user), for notices not tied to one outbox event (reminders, broadcasts). */
  dedupe_key?: string | null;
  /** The resident asked for this one (e.g. marked an event Interested), so an off opt-in channel does not drop or mute it. */
  requested?: boolean;
}

/** One resident's push in a `notify.push` job: held back (`suppress`), or sent without sound (`quiet`). */
interface Push {
  notification_id: string;
  suppress?: 'muted' | 'paused';
  quiet?: true;
}
/** Residents pushed to at the same moment. */
const PUSH_TOGETHER = 10;

const HIGH: NotificationCategory[] = ['requests', 'advisories', 'account'];

/** Mobile notification preferences. Balita and Events are opt-in; Emergency advisories are always on. */
export const DEFAULT_CHANNELS: Record<PrefChannel, boolean> = {
  requests: true,
  balita: false,
  events: false,
  general_advisories: true,
  emergency_advisories: true,
  account: true,
};
export const DEFAULT_QUIET = { enabled: false, start: '22:00', end: '06:00' };
/** Opt-in channels: when off, nothing is written to the inbox either (they are fan-outs, not records). */
const OPT_IN: PrefChannel[] = ['balita', 'events'];

function prefChannel(category: NotificationCategory, level: NotificationLevel): PrefChannel {
  if (category === 'advisories') return level === 'urgent' ? 'emergency_advisories' : 'general_advisories';
  return category;
}

const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
/** When quiet hours are on and `now` falls inside them, the instant they end; otherwise null. */
function quietUntil(q: NotificationPreferenceRow['quiet_hours'], now: Date): Date | null {
  if (!q.enabled) return null;
  const n = manilaMinutes(now);
  const s = toMin(q.start);
  const e = toMin(q.end);
  const inside = s <= e ? n >= s && n < e : n >= s || n < e;
  if (!inside) return null;
  const wait = (e - n + 1440) % 1440;
  return new Date(Math.floor(now.getTime() / 60_000) * 60_000 + wait * 60_000);
}

/** `{name}` placeholders: {title} and {body} are the built-in wording, other names come from `data`. */
function render(template: string, vars: Record<string, string>): string {
  return template
    .replace(/\{([a-z_]+)\}/g, (_m, k: string) => vars[k] ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * FCM refuses a payload over 4 KB (notification plus data). Inbox bodies can be long (an advisory body is up to 4,000
 * characters), so the push carries at most PUSH_BODY_BYTES of the body, cut on a character boundary with "…"; the
 * full text stays in the inbox row. Short bodies pass through unchanged.
 */
export const PUSH_BODY_BYTES = 1500;
export function pushBody(body: string, max = PUSH_BODY_BYTES): string {
  if (Buffer.byteLength(body, 'utf8') <= max) return body;
  let out = '';
  for (const ch of body) {
    if (Buffer.byteLength(out + ch + '…', 'utf8') > max) break;
    out += ch;
  }
  return out.trimEnd() + '…';
}

/** The FCM HTTP v1 message a real push would send (the mock channel records exactly this). */
/** `quiet`: inside the resident's quiet hours the push still arrives, without sound (the app's "sound only"). */
function fcmMessage(n: NotificationRow, token: string, quiet = false): PushMessage {
  return {
    transport: 'push',
    to: token,
    message: {
      token,
      notification: { title: n.title, body: pushBody(n.body) },
      data: {
        notification_id: n.id,
        kind: n.kind,
        level: n.level,
        category: n.category,
        ...(n.deep_link ? { deep_link: n.deep_link } : {}),
        ...n.data,
        ...(quiet ? { quiet: 'true' } : {}),
      },
      android: {
        priority: HIGH.includes(n.category) || n.level === 'urgent' ? 'high' : 'normal',
        notification: {
          channel_id: n.level === 'urgent' ? 'emergency' : n.category,
          ...(quiet ? { default_sound: false, notification_priority: 'PRIORITY_LOW' } : {}),
        },
      },
      apns: {
        payload: {
          aps: {
            ...(quiet ? {} : { sound: 'default' }),
            'thread-id': n.category,
            ...(n.level === 'urgent' ? { 'interruption-level': 'time-sensitive' } : {}),
          },
        },
      },
    },
  };
}

/**
 * Writes the in-app notification and queues its push in the caller's unit of work.
 * - Idempotent per (event, user, kind) and per (user, dedupe_key), so a retried handler or job never notifies twice.
 * - Preferences (S25): an opt-in channel that is off writes nothing; another channel that is off keeps the inbox
 *   item but does not push ("muted"). Emergency (`urgent`) always goes through.
 * - Templates (S25): an Active template for the kind rewrites title/body; a Paused one stops the push.
 * - Quiet hours (S25): the push goes out silently (no sound) while they last; urgent always rings.
 */
export class Notifier {
  constructor(
    private readonly store: DataStore,
    private readonly jobs: JobQueue,
    private readonly channel: NotificationChannel,
    private readonly clock: Clock,
  ) {
    // The pushes of a mass notice, or one resident's own.
    jobs.register('notify.push', (p) => this.push((p['pushes'] ?? [p]) as Push[]));
  }

  /** `pushes`: where a mass notice gathers its pushes (`notifyMany`); without it, the push gets its own job here. */
  async notify(tx: RepositoryFactory, input: NewNotification, pushes?: Push[]): Promise<NotificationRow | null> {
    const repo = tx.repo(C.notifications);
    if (input.event_id) {
      const existing = await repo.findOne({ event_id: input.event_id, user_id: input.user_id, kind: input.kind });
      if (existing) return existing;
    }
    if (input.dedupe_key) {
      const existing = await repo.findOne({ user_id: input.user_id, dedupe_key: input.dedupe_key });
      if (existing) return existing;
    }
    const pref = await tx.repo(C.notificationPreferences).findOne({ user_id: input.user_id });
    const channels = { ...DEFAULT_CHANNELS, ...(pref?.channels ?? {}), emergency_advisories: true };
    const ch = prefChannel(input.category, input.level);
    const urgent = input.level === 'urgent';
    const asked = input.requested === true && OPT_IN.includes(ch);
    if (!urgent && !asked && !channels[ch] && OPT_IN.includes(ch)) return null;
    let title = input.title;
    let body = input.body;
    let suppress: 'muted' | 'paused' | null = !urgent && !asked && !channels[ch] ? 'muted' : null;
    const tpl = await tx.repo(C.notificationTemplates).findOne({ key: input.kind });
    if (tpl) {
      const vars = { ...(input.data ?? {}), title: input.title, body: input.body };
      title = render(tpl.title, vars) || input.title;
      body = render(tpl.body, vars) || input.body;
      if (tpl.status === 'Paused' && !urgent) suppress ??= 'paused';
    }
    let row: NotificationRow;
    try {
      row = await repo.insert({
        user_id: input.user_id,
        category: input.category,
        kind: input.kind,
        level: input.level,
        title,
        body,
        deep_link: input.deep_link ?? null,
        data: input.data ?? {},
        event_id: input.event_id ?? null,
        read_at: null,
        dedupe_key: input.dedupe_key ?? null,
      });
    } catch (err) {
      if (err instanceof UniqueViolationError) {
        const again = input.event_id
          ? await repo.findOne({ event_id: input.event_id, user_id: input.user_id, kind: input.kind })
          : input.dedupe_key
            ? await repo.findOne({ user_id: input.user_id, dedupe_key: input.dedupe_key })
            : null;
        if (again) return again;
      }
      throw err;
    }
    const quiet = !urgent && !suppress && pref ? quietUntil(pref.quiet_hours, this.clock.now()) !== null : false;
    const push: Push = { notification_id: row.id, ...(suppress ? { suppress } : {}), ...(quiet ? { quiet } : {}) };
    if (pushes) pushes.push(push);
    else await this.jobs.enqueue('notify.push', { ...push }, { key: `push:${row.id}`, tx });
    return row;
  }

  /**
   * A mass notice, at most FANOUT_CHUNK residents a call: `notify` for each, and one job for all their pushes. A job per
   * resident (second reader, 25 Dec 2026) put thousands in the queue at once, ahead of whatever came after them.
   */
  async notifyMany(tx: RepositoryFactory, inputs: readonly NewNotification[]): Promise<NotificationRow[]> {
    const rows: NotificationRow[] = [],
      pushes: Push[] = [];
    for (const input of inputs) {
      const row = await this.notify(tx, input, pushes);
      if (row) rows.push(row);
    }
    if (pushes.length) await this.jobs.enqueue('notify.push', { pushes }, { key: `push:${pushes[0]!.notification_id}`, tx });
    return rows;
  }

  /**
   * Sends each notice to every device of its resident that has not had it yet (a retry never double-sends, nor logs a
   * resident twice), PUSH_TOGETHER residents at once. One that fails does not stop the others; the job is then retried.
   */
  private async push(pushes: readonly Push[]): Promise<void> {
    const ids = pushes.map((p) => p.notification_id);
    const notices = new Map((await this.store.repo(C.notifications).find({ in: { id: ids } })).map((n) => [n.id, n]));
    const user_id = [...new Set([...notices.values()].map((n) => n.user_id))];
    const accounts = await this.store.repo(C.residentAccounts).project({ in: { user_id } }, ['user_id', 'barangay']);
    const barangay = new Map(accounts.map((a) => [a.user_id, a.barangay]));
    const devices = await this.store.repo(C.devices).find({ in: { user_id } });
    const logged = await this.store.repo(C.deliveryLog).find({ in: { notification_id: ids } });
    const failures: Error[] = [];
    for (let i = 0; i < pushes.length; i += PUSH_TOGETHER)
      await Promise.all(
        pushes.slice(i, i + PUSH_TOGETHER).map(async (p) => {
          const n = notices.get(p.notification_id);
          if (!n) return;
          const failure = await this.pushOne(n, p, {
            barangay: barangay.get(n.user_id) ?? null,
            devices: devices.filter((d) => d.user_id === n.user_id),
            logged: logged.filter((l) => l.notification_id === n.id),
          });
          if (failure) failures.push(failure);
        }),
      );
    if (failures.length) throw failures[0]!;
  }

  /** One resident's push; the last device failure that a retry may mend, or null. */
  private async pushOne(
    n: NotificationRow,
    { suppress, quiet }: Push,
    known: { barangay: string | null; devices: DeviceRow[]; logged: DeliveryLogRow[] },
  ): Promise<Error | null> {
    const base = {
      notification_id: n.id,
      user_id: n.user_id,
      transport: 'push' as const,
      provider: this.channel.kind,
      broadcast_id: n.data['broadcast_id'] ?? null,
      barangay: known.barangay,
    };
    const log = (row: Pick<DeliveryLogRow, 'device_id' | 'to' | 'status' | 'error' | 'payload'>) =>
      this.store.repo(C.deliveryLog).insert({ ...base, ...row });
    // Final-QA F-4: a placeholder token (web, iOS before Firebase, no provider) is not a phone, so it is never sent to
    // or counted as "sent"; a resident with only those has no device.
    const devices = phoneDevices(known.devices);
    if (suppress || !devices.length) {
      // Already logged: this resident was dealt with, and the job runs again for another one.
      if (!known.logged.length) await log({ device_id: null, to: null, status: suppress ?? 'no_device', error: null, payload: null });
      return null;
    }
    const done = new Set(known.logged.filter((d) => d.status === 'sent').map((d) => d.device_id));
    let failure: Error | null = null;
    for (const d of devices) {
      if (done.has(d.id)) continue;
      const msg = fcmMessage(n, d.push_token, quiet);
      try {
        await this.channel.send(msg);
        await log({ device_id: d.id, to: d.push_token, status: 'sent', error: null, payload: msg.message });
      } catch (err) {
        if (err instanceof DeadPushTokenError) {
          // The app was uninstalled or the token was never real: forget the device and do not retry it.
          await log({ device_id: d.id, to: d.push_token, status: 'failed', error: `unregistered (${err.code})`, payload: msg.message });
          // Already gone (signed out meanwhile) is fine.
          await this.store
            .repo(C.devices)
            .delete(d.id)
            .catch((e: unknown) => {
              if (!(e instanceof NotFoundError)) throw e;
            });
          continue;
        }
        failure = err instanceof Error ? err : new Error(String(err));
        await log({ device_id: d.id, to: d.push_token, status: 'failed', error: failure.message, payload: msg.message });
      }
    }
    return failure;
  }
}
