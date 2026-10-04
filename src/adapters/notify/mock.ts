import type { NotificationChannel, OutboundMessage, SendResult } from '../../ports/notify.ts';

/** Records every message instead of sending it. `failNext` lets tests exercise retries. */
export class MockChannel implements NotificationChannel {
  readonly kind = 'mock' as const;
  readonly sent: OutboundMessage[] = [];
  private failures = 0;
  private n = 0;
  failNext(times = 1) {
    this.failures += times;
  }
  async send(msg: OutboundMessage): Promise<SendResult> {
    if (this.failures > 0) {
      this.failures--;
      throw new Error('mock channel: simulated provider failure');
    }
    this.sent.push(structuredClone(msg));
    return { ok: true, provider_ref: `mock-${++this.n}`, error: null };
  }
}
