/**
 * Outbound channel port (push now; SMS/email later). MockChannel records the payloads; FCM (push) and an SMS
 * gateway replace it in the infrastructure phase. The payload built here is already the FCM v1 message shape.
 */
export interface PushMessage {
  transport: 'push';
  to: string;
  /** FCM HTTP v1 `message` object (token, notification, data, android, apns). */
  message: {
    token: string;
    notification: { title: string; body: string };
    data: Record<string, string>;
    android: { priority: 'high' | 'normal'; notification: { channel_id: string } };
    apns: { payload: { aps: { sound?: string; 'thread-id': string } } };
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

export interface NotificationChannel {
  readonly kind: 'mock';
  send(msg: OutboundMessage): Promise<SendResult>;
}
