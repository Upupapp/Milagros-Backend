/**
 * Payment provider port (Sprint 17). The mock provider simulates a GCash/Maya checkout and signs its webhooks; a real
 * gateway adapter (e.g. PayMongo / Xendit / Maya Business) replaces it in the infrastructure phase. Amounts are integer centavos.
 */
export type OnlineMethod = 'GCash' | 'Maya';

export interface Checkout {
  provider_ref: string;
  checkout_url: string;
  expires_at: string;
}

export interface ProviderEvent {
  /** Provider's event id: the dedupe key (a repeated webhook is a no-op). */
  id: string;
  type: 'payment.paid' | 'payment.failed';
  provider_ref: string;
  amount_centavos: number;
  occurred_at: string;
}

export interface SettlementLine {
  provider_ref: string;
  amount_centavos: number;
  paid_at: string;
}

export interface PaymentProvider {
  readonly name: string;
  createCheckout(input: {
    payment_ref: string;
    amount_centavos: number;
    method: OnlineMethod;
    description: string;
    expires_at: string;
  }): Promise<Checkout>;
  /** Verifies the signature over the raw body and parses it; throws WebhookSignatureError when it does not verify. */
  parseWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>, now: Date): ProviderEvent;
  refund(input: { provider_ref: string; amount_centavos: number; reason: string }): Promise<{ refund_ref: string }>;
  /** What the provider says it settled on a Manila date (reconciliation). */
  settlementReport(date: string): Promise<SettlementLine[]>;
  /**
   * Dev only: a signed webhook for a checkout's outcome, as the gateway would send it. Only simulators (the mock)
   * implement it; real gateways leave it undefined and /dev/payments/:id/simulate answers 409 NOT_MOCK.
   */
  signedEvent?(
    providerRef: string,
    outcome: 'paid' | 'failed',
    amountCentavos: number,
    now: Date,
  ): { body: string; headers: Record<string, string> };
}

export class WebhookSignatureError extends Error {}
