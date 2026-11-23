import { applicationDefault, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import type { AlertTransport } from '../../ports/alerts.ts';
import { normalizeMobile } from '../../ports/auth.ts';

/** The one Firestore write this adapter makes; tests pass a fake. Rejects with the Firestore error on failure. */
export interface SmsQueueWriter {
  create(id: string, data: { to: string; body: string }): Promise<void>;
}
type Result = Awaited<ReturnType<AlertTransport['send']>>;
const failed = (error: string, retry_safe: boolean): Result => ({ state: 'failed', provider_ref: null, error, retry_safe });
// gRPC status codes the Admin SDK puts on `code` (numeric) or as a name in the message.
const ALREADY_EXISTS = 6,
  PERMISSION_DENIED = 7,
  UNAUTHENTICATED = 16;

/**
 * SMS for advisories through the Firebase "Send Messages with Twilio" extension (twilio/send-message), BE-17. Off unless
 * `SMS_PROVIDER=firebase-twilio`. Writes one document `{to, body}` (to in E.164, +639…) to the extension's collection;
 * the extension sends it through Twilio and writes `delivery.state` back to that document.
 * - The document id is the attempt's idempotency key, created with `create()` (fails if it exists), so the same attempt
 *   can never make a second document, and so never a second text. An existing document counts as accepted.
 * - `provider_accepted` means Firebase stored it for the extension; the Twilio outcome (`delivery.state`, `delivery.info`)
 *   is read in the Firestore console. No signed receipts: `verifyReceipt` is always false.
 * - Never logs or returns the phone number.
 */
export class FirebaseTwilioSmsTransport implements AlertTransport {
  readonly kind = 'firebase-twilio' as const;
  readonly channels = ['sms'] as const;
  readonly maxPushUtf8Bytes = 0;
  /** The part policy is the real limit; this only bounds the bytes (1000 characters of 4-byte UTF-8). */
  readonly maxSmsUtf8Bytes = 4000;
  readonly smsPolicy: { maxParts: number; dailyPartCap: number };
  constructor(
    private readonly writer: SmsQueueWriter,
    private readonly collection: string,
    dailyPartCap: number,
    maxParts = 3,
  ) {
    this.smsPolicy = { maxParts, dailyPartCap };
  }
  async send(input: Parameters<AlertTransport['send']>[0]): Promise<Result> {
    if (input.channel !== 'sms') return failed('SMS_ONLY', true);
    const local = input.to ? normalizeMobile(input.to) : null;
    if (!local) return failed('SMS_NO_VALID_NUMBER', true);
    const ref = `firebase:${this.collection}/${input.idempotency_key}`;
    try {
      await this.writer.create(input.idempotency_key, { to: '+63' + local.slice(1), body: input.text });
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (code === ALREADY_EXISTS || code === 'already-exists')
        return { state: 'provider_accepted', provider_ref: ref, error: null, retry_safe: false };
      if (code === PERMISSION_DENIED || code === UNAUTHENTICATED || code === 'permission-denied' || code === 'unauthenticated')
        return failed('FIREBASE_SMS_WRITE_REFUSED', true);
      // Unavailable, deadline exceeded and anything else: the write may have landed, so the delivery records Unknown.
      throw error;
    }
    return { state: 'provider_accepted', provider_ref: ref, error: null, retry_safe: false };
  }
  verifyReceipt() {
    return false;
  }
}

/** Uses the runtime's Google credentials, like FCM; that identity needs Firestore write access (Cloud Datastore User). */
export function createFirebaseTwilioTransport(projectId: string, collection: string, dailyPartCap: number): FirebaseTwilioSmsTransport {
  const name = `milagros-sms-${projectId}`;
  const app = getApps().find((a) => a.name === name) ?? initializeApp({ projectId, credential: applicationDefault() }, name);
  const db = getFirestore(app);
  return new FirebaseTwilioSmsTransport(
    {
      create: async (id, data) => {
        await db.collection(collection).doc(id).create(data);
      },
    },
    collection,
    dailyPartCap,
  );
}
