import type { AlertTransport } from '../../ports/alerts.ts';
export class UnavailableAlertTransport implements AlertTransport {
  readonly kind = 'unavailable' as const;
  readonly channels = [] as const;
  readonly smsPolicy = null;
  readonly maxPushUtf8Bytes = 0;
  readonly maxSmsUtf8Bytes = 0;
  async send(): Promise<never> {
    throw new Error('No configured sandbox advisory transport');
  }
  verifyReceipt() {
    return false;
  }
}
