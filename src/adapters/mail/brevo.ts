import type { MailMessage, MailSender } from '../../ports/mail.ts';

/** The part of `fetch` this adapter uses, so tests pass a fake and never reach the real API. */
export type BrevoFetch = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ status: number; text(): Promise<string> }>;

interface BrevoOptions {
  apiKey: string;
  fromEmail: string;
  fromName: string;
  fetch?: BrevoFetch;
  endpoint?: string;
  timeoutMs?: number;
}

export const BREVO_ENDPOINT = 'https://api.brevo.com/v3/smtp/email';

/**
 * MAIL_PROVIDER=brevo (Kim, 22 Dec 2026): the server sends each email itself through Brevo's transactional API
 * (POST /v3/smtp/email with the `api-key` header; 201 with a `messageId` means Brevo accepted it). The sender address
 * must be verified in Brevo, or its domain authenticated there. Idempotency: one call per `id` per process (a second
 * call with the same id waits on the first one, and a failed one can be tried again). Never logs or returns the API key,
 * the address or the body; a failure is a short code (BREVO_AUTH_REJECTED, BREVO_RATE_LIMITED, BREVO_REJECTED:<status>).
 */
export class BrevoMail implements MailSender {
  readonly kind = 'brevo' as const;
  private readonly sent = new Map<string, Promise<void>>();
  private readonly fetch: BrevoFetch;
  constructor(private readonly options: BrevoOptions) {
    if (!options.apiKey) throw new Error('Brevo needs an API key');
    if (!options.fromEmail) throw new Error('Brevo needs a sender address');
    this.fetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  }

  send(id: string, message: MailMessage): Promise<void> {
    const prior = this.sent.get(id);
    if (prior) return prior;
    const attempt = this.issue(message).catch((err: unknown) => {
      this.sent.delete(id);
      throw err;
    });
    this.sent.set(id, attempt);
    if (this.sent.size > 10000) this.sent.delete(this.sent.keys().next().value!);
    return attempt;
  }

  private async issue(message: MailMessage): Promise<void> {
    const res = await this.fetch(this.options.endpoint ?? BREVO_ENDPOINT, {
      method: 'POST',
      headers: { 'api-key': this.options.apiKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: this.options.fromName, email: this.options.fromEmail },
        to: [{ email: message.to }],
        subject: message.subject,
        htmlContent: message.html,
        textContent: message.text,
        tags: ['signup-code'],
      }),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 15000),
    });
    if (res.status >= 200 && res.status < 300) return;
    if (res.status === 401 || res.status === 403) throw new Error('BREVO_AUTH_REJECTED');
    if (res.status === 429) throw new Error('BREVO_RATE_LIMITED');
    throw new Error(`BREVO_REJECTED:${res.status}`);
  }
}
