import type { AlertTransport } from '../../ports/alerts.ts';
import { normalizeMobile } from '../../ports/auth.ts';

/** The part of `fetch` this adapter uses, so tests pass a fake and never reach the real API. */
export type SemaphoreFetch = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ status: number; text(): Promise<string> }>;
interface SemaphoreOptions {
  apiKey: string;
  senderName: string | null;
  dailyPartCap: number;
  maxParts?: number;
  fetch?: SemaphoreFetch;
  endpoint?: string;
  timeoutMs?: number;
}
type Result = Awaited<ReturnType<AlertTransport['send']>>;

export const SEMAPHORE_ENDPOINT = 'https://api.semaphore.co/api/v4/messages';
const failed = (error: string, retry_safe: boolean): Result => ({ state: 'failed', provider_ref: null, error, retry_safe });

/**
 * SMS for advisories through Semaphore (https://semaphore.co), BE-17. Off unless `SMS_PROVIDER=semaphore`; push is not
 * sent here (it follows publication). POST /api/v4/messages with apikey, number, message and sendername as a form; the
 * reply is a JSON array with one message object per number (`message_id`, `status`: Queued, Pending, Sent, Failed or
 * Refunded). Semaphore has no client reference and no signed delivery callback, so:
 * - idempotency: one call per `idempotency_key` per process (a second call returns the first result), on top of the
 *   delivery pipeline's one claim per attempt;
 * - receipts: unsupported (`verifyReceipt` is always false); `provider_accepted` means Semaphore queued it, and the
 *   final carrier status is in the Semaphore dashboard.
 * Never logs or returns the API key or the phone number; errors are short codes the portal explains.
 */
export class SemaphoreSmsTransport implements AlertTransport {
  readonly kind = 'semaphore' as const;
  readonly channels = ['sms'] as const;
  readonly maxPushUtf8Bytes = 0;
  /** The part policy below is the real limit; this only bounds the bytes (1000 characters of 4-byte UTF-8). */
  readonly maxSmsUtf8Bytes = 4000;
  readonly smsPolicy: { maxParts: number; dailyPartCap: number };
  /** Semaphore answers 120 calls a minute and refuses the rest (429). No 60 seconds can hold more than seven of these. */
  readonly smsPace = { calls: 17, seconds: 10 };
  private readonly sent = new Map<string, Promise<Result>>();
  private readonly fetch: SemaphoreFetch;
  constructor(private readonly options: SemaphoreOptions) {
    if (!options.apiKey) throw new Error('Semaphore needs an API key');
    this.smsPolicy = { maxParts: options.maxParts ?? 3, dailyPartCap: options.dailyPartCap };
    this.fetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  }
  send(input: Parameters<AlertTransport['send']>[0]): Promise<Result> {
    const prior = this.sent.get(input.idempotency_key);
    if (prior) return prior;
    const result = this.issue(input);
    this.sent.set(input.idempotency_key, result);
    if (this.sent.size > 10000) this.sent.delete(this.sent.keys().next().value!);
    return result;
  }
  private async issue(input: Parameters<AlertTransport['send']>[0]): Promise<Result> {
    if (input.channel !== 'sms') return failed('SMS_ONLY', true);
    const local = input.to ? normalizeMobile(input.to) : null;
    if (!local) return failed('SMS_NO_VALID_NUMBER', true);
    // Semaphore silently drops a message that starts with the word TEST, and still answers as if it were queued.
    if (/^\s*test\b/i.test(input.text)) return failed('SEMAPHORE_TEST_PREFIX', true);
    const form = new URLSearchParams({ apikey: this.options.apiKey, number: '63' + local.slice(1), message: input.text });
    if (this.options.senderName) form.set('sendername', this.options.senderName);
    // A timeout or a lost connection throws: the delivery records Unknown and is never resent blindly.
    const res = await this.fetch(this.options.endpoint ?? SEMAPHORE_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 10000),
    });
    const body = parse(await res.text());
    if (res.status >= 500) throw new Error('Semaphore server error ' + res.status);
    if (res.status === 429) return failed('SEMAPHORE_RATE_LIMITED', true);
    if (res.status === 401 || res.status === 403) return failed('SEMAPHORE_AUTH_REJECTED', true);
    if (res.status >= 200 && res.status < 300 && Array.isArray(body)) {
      const m = body[0] as { message_id?: unknown; status?: unknown } | undefined;
      if (body.length !== 1 || !m || (typeof m.message_id !== 'number' && typeof m.message_id !== 'string') || String(m.message_id) === '')
        throw new Error('Semaphore reply without a message id');
      const status = String(m.status ?? '').toLowerCase();
      if (status === 'failed' || status === 'refunded') return failed('SEMAPHORE_MESSAGE_FAILED', true);
      return { state: 'provider_accepted', provider_ref: 'semaphore:' + String(m.message_id), error: null, retry_safe: false };
    }
    // A validation reply ({"number": ["..."]}, any status) means nothing was queued. Only field names are kept: the
    // texts can repeat the number.
    if (res.status < 500 && isFieldErrors(body)) return failed(rejected(body), true);
    if (res.status >= 400) return failed('SEMAPHORE_REJECTED', true);
    throw new Error('Semaphore reply not understood');
  }
  verifyReceipt() {
    return false;
  }
}
function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
function isFieldErrors(body: unknown): body is Record<string, unknown> {
  return (
    !!body &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    Object.keys(body).length > 0 &&
    Object.values(body).every((v) => Array.isArray(v) || typeof v === 'string')
  );
}
function rejected(body: Record<string, unknown>) {
  const fields = Object.keys(body).filter((k) => /^[a-z_]{1,20}$/.test(k) && k !== 'apikey');
  if (Object.keys(body).includes('apikey')) return 'SEMAPHORE_AUTH_REJECTED';
  return fields.length ? 'SEMAPHORE_REJECTED:' + fields.sort().join(',') : 'SEMAPHORE_REJECTED';
}
