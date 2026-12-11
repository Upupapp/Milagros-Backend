import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { AlertTransport } from '../../ports/alerts.ts';
/** Explicit local exercise adapter, never configured by the default runtime or represented as a real provider. */
export class LocalSandboxAlertTransport implements AlertTransport {
  readonly kind = 'sandbox' as const;
  readonly channels = ['push', 'sms'] as const;
  readonly smsPolicy = null;
  readonly maxPushUtf8Bytes = 4096;
  /** Synthetic UTF8 budget only; not GSM/UCS2 segmentation or operational SMS readiness. */
  readonly maxSmsUtf8Bytes = 320;
  constructor(private readonly secret: Buffer) {
    if (secret.length < 32) throw new Error('Sandbox receipt secret needs at least32 bytes');
  }
  async send(input: Parameters<AlertTransport['send']>[0]): ReturnType<AlertTransport['send']> {
    return {
      state: 'provider_accepted' as const,
      provider_ref: 'local-sandbox:' + createHash('sha256').update(input.idempotency_key).digest('hex'),
      error: null,
      retry_safe: false,
    };
  }
  verifyReceipt(input: Parameters<AlertTransport['verifyReceipt']>[0]) {
    if (
      !/^\d{10}$/.test(input.timestamp) ||
      Math.abs(input.now.getTime() / 1000 - Number(input.timestamp)) > 300 ||
      !/^v1=[a-f0-9]{64}$/.test(input.signature)
    )
      return false;
    const expected = createHmac('sha256', this.secret)
      .update(input.timestamp + '.')
      .update(input.payload)
      .digest();
    const received = Buffer.from(input.signature.slice(3), 'hex');
    return received.length === expected.length && timingSafeEqual(received, expected);
  }
}
