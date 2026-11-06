import { applicationDefault, getApps, initializeApp } from 'firebase-admin/app';
import { getMessaging, type TokenMessage } from 'firebase-admin/messaging';
import { DeadPushTokenError, type NotificationChannel, type OutboundMessage, type PushMessage, type SendResult } from '../../ports/notify.ts';

/** The one Firebase Messaging call this adapter makes; tests pass a fake. */
export interface FcmSender {
  send(message: TokenMessage): Promise<string>;
}

/** Firebase error codes that mean the token will never work again, so the device should be forgotten. */
const DEAD_TOKEN_CODES = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token']);

/**
 * The notifier builds the FCM HTTP v1 wire shape (snake_case `channel_id`, `thread-id`). The Admin SDK takes its
 * own camelCase names and renames them on the wire, so the message is restated here rather than passed through.
 */
export function toAdminMessage(m: PushMessage['message']): TokenMessage {
  const aps = m.apns.payload.aps;
  const an = m.android.notification;
  return {
    token: m.token,
    notification: { title: m.notification.title, body: m.notification.body },
    data: m.data,
    android: {
      priority: m.android.priority,
      notification: {
        channelId: an.channel_id,
        ...(an.default_sound !== undefined ? { defaultSound: an.default_sound } : {}),
        ...(an.notification_priority === 'PRIORITY_LOW' ? { priority: 'low' as const } : {}),
      },
    },
    apns: {
      payload: {
        aps: {
          ...(aps.sound ? { sound: aps.sound } : {}),
          threadId: aps['thread-id'],
          // Not one of the SDK's named fields, so it goes on the wire as written.
          ...(aps['interruption-level'] ? { 'interruption-level': aps['interruption-level'] } : {}),
        },
      },
    },
  };
}

/** Push through Firebase Cloud Messaging. SMS and email are not this channel's job. */
export class FcmChannel implements NotificationChannel {
  readonly kind = 'fcm' as const;
  constructor(private readonly sender: FcmSender) {}

  async send(msg: OutboundMessage): Promise<SendResult> {
    if (msg.transport !== 'push') throw new Error(`FCM cannot send ${msg.transport}`);
    try {
      const id = await this.sender.send(toAdminMessage(msg.message));
      return { ok: true, provider_ref: id, error: null };
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? (err as { code: unknown }).code : null;
      if (typeof code === 'string' && DEAD_TOKEN_CODES.has(code)) throw new DeadPushTokenError(code);
      throw err;
    }
  }
}

/**
 * Uses the runtime's Google credentials (GOOGLE_APPLICATION_CREDENTIALS locally, the service account on a host).
 * That identity needs only the "Firebase Cloud Messaging API Admin" role on the project.
 */
export function createFcmChannel(projectId: string): FcmChannel {
  const name = `milagros-fcm-${projectId}`;
  const app = getApps().find((a) => a.name === name) ?? initializeApp({ projectId, credential: applicationDefault() }, name);
  return new FcmChannel(getMessaging(app));
}
