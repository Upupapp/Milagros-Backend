type AlertChannel = 'push' | 'sms';
/**
 * The advisory sending port. `unavailable` (the default) refuses every send; `sandbox` is the injected test exercise
 * adapter; `semaphore` and `firebase-twilio` send the SMS channel (BE-17, `SMS_PROVIDER`, docs/sms.md).
 */
export interface AlertTransport {
  readonly kind: 'unavailable' | 'sandbox' | 'semaphore' | 'firebase-twilio';
  /** The channels this transport sends. The SMS providers are SMS only: residents get the push when the advisory is published. */
  readonly channels: readonly AlertChannel[];
  readonly maxPushUtf8Bytes: number;
  readonly maxSmsUtf8Bytes: number;
  /**
   * Credit protection for a real SMS provider, or null (sandbox, unavailable). `maxParts`: most parts one SMS text may
   * use (each part is one credit). `dailyPartCap`: parts sent per Manila day across all advisories; past it nothing is sent.
   */
  readonly smsPolicy: { maxParts: number; dailyPartCap: number } | null;
  /** The provider's rate limit, kept to: at most `calls` messages in each `seconds`. Without it, as fast as they go. */
  readonly smsPace?: { calls: number; seconds: number };
  /** `to` is the resident's PH mobile as 09XXXXXXXXX for the SMS channel, null for push. */
  send(input: {
    channel: AlertChannel;
    user_id: string;
    idempotency_key: string;
    text: string;
    advisory_id: string;
    content_revision: number;
    to: string | null;
  }): Promise<{ state: 'provider_accepted' | 'failed'; provider_ref: string | null; error: string | null; retry_safe: boolean }>;
  verifyReceipt(input: { payload: Buffer; signature: string; timestamp: string; now: Date }): boolean;
}

// GSM 03.38: the basic set counts one septet, the extension set two. Anything else makes the whole text UCS-2.
const GSM_BASIC = new Set(
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà',
);
const GSM_EXTENDED = new Set('^{}\\[~]|€');
/**
 * How many SMS parts (credits) a text takes: GSM-7 is 160 characters in one part, else 153 per part; any character
 * outside GSM-7 (an emoji, curly quotes) makes it UCS-2: 70 in one part, else 67 per part. Filipino ñ/Ñ are GSM-7.
 */
export function smsParts(text: string): number {
  let septets = 0;
  let gsm = true;
  for (const ch of text) {
    if (GSM_BASIC.has(ch)) septets += 1;
    else if (GSM_EXTENDED.has(ch)) septets += 2;
    else {
      gsm = false;
      break;
    }
  }
  if (gsm) return septets <= 160 ? 1 : Math.ceil(septets / 153);
  const units = text.length;
  return units <= 70 ? 1 : Math.ceil(units / 67);
}
