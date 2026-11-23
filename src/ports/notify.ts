/**
 * Outbound channel port (push now; SMS/email later). MockChannel records the payloads; FcmChannel (`NOTIFY=fcm`)
 * sends push through Firebase Cloud Messaging. An SMS gateway comes later. The payload built here is the FCM v1
 * message shape.
 */
export interface PushMessage {
  transport: 'push';
  to: string;
  /** FCM HTTP v1 `message` object (token, notification, data, android, apns). */
  message: {
    token: string;
    notification: { title: string; body: string };
    data: Record<string, string>;
    /** Quiet hours add `default_sound: false` and `notification_priority: 'PRIORITY_LOW'`. */
    android: {
      priority: 'high' | 'normal';
      notification: { channel_id: string; default_sound?: boolean; notification_priority?: 'PRIORITY_LOW' };
    };
    /** Urgent (emergency) adds `interruption-level: time-sensitive`; quiet hours leave out `sound`. */
    apns: { payload: { aps: { sound?: string; 'thread-id': string; 'interruption-level'?: 'time-sensitive' } } };
  };
}
export interface TextMessage {
  transport: 'sms' | 'email';
  to: string;
  subject?: string;
  body: string;
}
export type OutboundMessage = PushMessage | TextMessage;

export interface SendResult {
  ok: boolean;
  provider_ref: string | null;
  error: string | null;
}

/**
 * The provider says this push token will never work again (the app was uninstalled, or the token is not a real
 * one). The device row should be dropped; retrying cannot succeed.
 */
export class DeadPushTokenError extends Error {
  constructor(readonly code: string) {
    super(`push token rejected: ${code}`);
    this.name = 'DeadPushTokenError';
  }
}

export interface NotificationChannel {
  readonly kind: 'mock' | 'fcm';
  /** Throws DeadPushTokenError when the token is permanently invalid; any other throw is retried. */
  send(msg: OutboundMessage): Promise<SendResult>;
}
