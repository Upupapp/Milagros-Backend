/**
 * Demo copy (Kim's demo round; QA9-01): every message a staff member or resident can see reads as plain product
 * language. Each message is written that way at its source and keeps its instruction (who must act, what to change);
 * the error `code` stays as it is, for clients. This filter only drops internal tags a message may still carry:
 * decision and ticket references ("(Q-17)", "QA1-06"), route hints ("(POST /api/v1/…)") and backticked field keys. It
 * never replaces a message. test/unit/plain-copy.test.ts checks every message in the source.
 */
const TAGS: RegExp[] = [
  /\s*\((?:Q|QA\d?|DB|BE|GF|BL|UX|E2E\d?)-[A-Z0-9-]*(?:[;,][^)]*)?\)/g, // (Q-17), (QA1-06), (Q-58; audited)
  /\s*\((?:GET|POST|PUT|PATCH|DELETE) \/[^)]*\)/g, // (POST /api/v1/citizen/register)
];

export function plainMessage(_status: number, message: string): string {
  let m = message;
  for (const t of TAGS) m = m.replace(t, '');
  m = m
    .replace(/`[^`]*`/g, 'it')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,;:])(?![A-Za-z0-9])/g, '$1')
    .trim();
  return m ? m.charAt(0).toUpperCase() + m.slice(1) : message;
}

/** Words and shapes no message a person reads may carry (the test of every source message uses these). */
const WORDS =
  /\b(canonical|fixtures?|contracts?|payloads?|endpoints?|mock|backend|dev|UUIDs?|idempoten\w*|digests?|schemas?|projections?|lineage|provenance|invariants?|manifest|namespace|invocation|authority|inferred?|nonexecution|ACLs?|sha-?256|synthetic)\b/i;
const SHAPES = /\bAPI\b|\bQ-\d+|\bQA\d+-\w+|\bS0\d\b|\([A-Z][A-Z0-9]*_[A-Z0-9_]+\)|\b[a-z]+_[a-z_]+\b/;
export const BANNED = { test: (t: string) => WORDS.test(t) || SHAPES.test(t) };
