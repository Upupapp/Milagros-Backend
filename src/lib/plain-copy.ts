/**
 * Demo copy (Kim's demo round): every message a staff member or resident can see reads as plain product language. The
 * error `code` stays as it is (clients branch on it); only the human `message` is made plain here, in one place:
 * 1. internal tags are dropped: decision and ticket references ("(Q-17)", "QA1-06", "S05"), route hints
 *    ("POST /api/v1/…") and field keys in backticks;
 * 2. a message that still carries developer wording (canonical, fixture, contract, payload, endpoint, API, mock, backend,
 *    UUID, idempotency, digest, schema, authority, …) is replaced by a plain sentence for its kind of failure.
 * The honesty labels ("Sample: confirm with the office", "Test data", "Test payments only") are product wording and stay.
 */
const TAGS: RegExp[] = [
  /\s*\((?:Q|QA\d?|DB|BE|S|GF|BL|UX|E2E\d?)-?[A-Z0-9-]*(?:[;,][^)]*)?\)/g, // (Q-17), (QA1-06), (S05), (Q-58; audited)
  /\b(?:Q-\d+|QA\d+-[A-Z]?\d+|BE-S\d+|S\d{2}|DB-\d+|GF-\d+|BL-\d+)\b:?\s*/g,
  /\s*\((?:GET|POST|PUT|PATCH|DELETE) \/[^)]*\)/g, // (POST /api/v1/citizen/register)
  /\s*\(use [^)]*\)/gi,
];
const JARGON = /\b(canonical|fixtures?|contract|payloads?|endpoints?|API|mock|backend|dev|UUIDs?|idempoten\w*|digests?|schemas?|authority|projections?|adapters?|sentinels?|invariants?|ACLs?|nonces?|sha-?256|hash(?:es)?|cursor|bound\d*|aggregates?|lineage|provenance|manifest|OP|S\d{2}|NUL|U\+\w+|[a-z]+_[a-z_]+)\b/;

const BY_STATUS: Record<number, string> = {
  400: 'Some details need attention. Check them and try again.',
  401: 'Please sign in again.',
  403: 'Your access does not include this.',
  404: 'We could not find that.',
  409: 'This cannot be done right now: it changed or is not ready yet. Refresh and try again.',
  413: 'That is too large to send.',
  415: 'That kind of file or form is not accepted here.',
  422: 'Some details need attention before this can go ahead.',
  429: 'Too many tries. Wait a moment and try again.',
  503: 'This is not available right now. Please try again shortly.',
};
const fallback = (status: number) => BY_STATUS[status] ?? (status >= 500 ? 'Something went wrong. Please try again.' : BY_STATUS[400]!);

export function plainMessage(status: number, message: string): string {
  let m = message;
  for (const t of TAGS) m = m.replace(t, '');
  m = m.replace(/`[^`]*`/g, 'it').replace(/\s{2,}/g, ' ').replace(/\s+([.,;:])/g, '$1').trim();
  if (!m || JARGON.test(m)) return fallback(status);
  return m.charAt(0).toUpperCase() + m.slice(1);
}
