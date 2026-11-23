import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { manilaDate } from '../../lib/time.ts';
import type { Checkout, OnlineMethod, PaymentProvider, ProviderEvent, SettlementLine } from '../../ports/payments.ts';
import { WebhookSignatureError } from '../../ports/payments.ts';

const MOCK_SIGNATURE_HEADER = 'x-mock-signature';
/** Signed webhooks older than this are refused (replay window). */
const TOLERANCE_MS = 5 * 60_000;

const manilaDay = (iso: string) => manilaDate(new Date(iso));

/**
 * Simulated GCash/Maya gateway. No money moves and nothing leaves the process: the "checkout page" is a dev route, and
 * `signedEvent` produces the webhook a real gateway would POST (HMAC-SHA256 over `${t}.${body}`, Stripe-style header).
 */
export class MockPaymentProvider implements PaymentProvider {
  readonly name = 'mock';
  private readonly settled = new Map<string, SettlementLine>();
  private readonly checkouts = new Map<string, { amount_centavos: number; method: OnlineMethod }>();

  constructor(
    private readonly secret: string,
    private readonly baseUrl: string,
  ) {}

  async createCheckout(input: {
    payment_ref: string;
    amount_centavos: number;
    method: OnlineMethod;
    description: string;
    expires_at: string;
  }): Promise<Checkout> {
    const provider_ref = `mock_${randomUUID()}`;
    this.checkouts.set(provider_ref, { amount_centavos: input.amount_centavos, method: input.method });
    return { provider_ref, checkout_url: `${this.baseUrl}/dev/payment-checkouts/${provider_ref}`, expires_at: input.expires_at };
  }

  sign(body: string, t: number): string {
    return `t=${t},v1=${createHmac('sha256', this.secret).update(`${t}.${body}`).digest('hex')}`;
  }

  /** The webhook the gateway would send for an outcome (dev simulate route and tests). */
  signedEvent(provider_ref: string, outcome: 'paid' | 'failed', amount_centavos: number, now: Date, eventId = `evt_${randomUUID()}`) {
    const event: ProviderEvent = {
      id: eventId,
      type: outcome === 'paid' ? 'payment.paid' : 'payment.failed',
      provider_ref,
      amount_centavos,
      occurred_at: now.toISOString(),
    };
    const body = JSON.stringify(event);
    return {
      body,
      headers: { [MOCK_SIGNATURE_HEADER]: this.sign(body, Math.floor(now.getTime() / 1000)), 'content-type': 'application/json' },
    };
  }

  parseWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>, now: Date): ProviderEvent {
    const h = headers[MOCK_SIGNATURE_HEADER];
    const header = Array.isArray(h) ? h[0] : h;
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? '');
    if (!m) throw new WebhookSignatureError('missing or malformed signature');
    const t = Number(m[1]);
    if (Math.abs(now.getTime() - t * 1000) > TOLERANCE_MS) throw new WebhookSignatureError('signature timestamp outside the tolerance');
    const expected = Buffer.from(this.sign(rawBody, t).split('v1=')[1]!, 'hex');
    const got = Buffer.from(m[2]!, 'hex');
    if (expected.length !== got.length || !timingSafeEqual(expected, got)) throw new WebhookSignatureError('signature mismatch');
    const e = JSON.parse(rawBody) as ProviderEvent;
    if (!e || typeof e.id !== 'string' || typeof e.provider_ref !== 'string' || !Number.isInteger(e.amount_centavos))
      throw new WebhookSignatureError('malformed event');
    if (e.type === 'payment.paid')
      this.settled.set(e.provider_ref, { provider_ref: e.provider_ref, amount_centavos: e.amount_centavos, paid_at: e.occurred_at });
    return e;
  }

  /** Refunds the gateway has been asked for (inspectable in tests). */
  readonly refunds: { refund_ref: string; provider_ref: string; amount_centavos: number }[] = [];

  async refund(input: { provider_ref: string; amount_centavos: number; reason: string }): Promise<{ refund_ref: string }> {
    const refund_ref = `mock_rf_${randomUUID()}`;
    this.refunds.push({ refund_ref, provider_ref: input.provider_ref, amount_centavos: input.amount_centavos });
    return { refund_ref };
  }

  async settlementReport(date: string): Promise<SettlementLine[]> {
    return [...this.settled.values()].filter((l) => manilaDay(l.paid_at) === date);
  }

  /** Test hook: pretend the provider settled something we have no record of (reconciliation discrepancy). */
  injectSettlement(line: SettlementLine) {
    this.settled.set(line.provider_ref, line);
  }
}
