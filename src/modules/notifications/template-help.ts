import { AppError } from '../../lib/errors.ts';
import { READY_FOR_PICKUP } from '../../lib/status-labels.ts';

/**
 * What a template's edit page needs: the codes the message knows, and the standard wording with sample values. The
 * wording itself is written where each notice is sent (wiring/domain-handlers.ts, remindEvents);
 * test/routes/content-notices-dec25.test.ts sends each one with the same sample values and compares.
 */
interface Example {
  title: string;
  body: string;
}
/** Sample values only: no real request, person or place. */
export const SAMPLE_REFERENCE = 'DOK-2026-0001';
const ref = `Sample document · ${SAMPLE_REFERENCE}`;
const EXAMPLES: Record<string, Example> = {
  'verification.approved': {
    title: 'You are verified',
    body: 'Your Resident ID is active (resident number MM-RES-2026-0001). Dokyu requests and Tulong applications are now open to you.',
  },
  'verification.rejected': { title: 'Verification needs a fix', body: 'The ID photo is not clear. Take a new photo in good light.' },
  'verification.info_requested': {
    title: 'Your barangay needs more information',
    body: 'The address needs checking. Tell us your purok.',
  },
  'request.submitted': { title: 'Request received', body: `${ref}. We will let you know as it moves along.` },
  'request.flagged': {
    title: 'A requirement needs attention',
    body: `${ref}: The photo is not clear. Replace it, then resubmit.`,
  },
  'request.ready': {
    title: READY_FOR_PICKUP,
    body: `${ref} is ready for pickup. Show claim code 123456 when you claim it.`,
  },
  'event.reminder': { title: 'Your event is coming up', body: 'Sample event is tomorrow (8:00 AM) at Sample venue.' },
  'request.approved': { title: 'Request approved', body: `${ref} was approved.` },
  'request.rejected': {
    title: 'Request not approved',
    body: `${ref}: The details do not match. Send a new request with the right details.`,
  },
  'request.released': { title: 'Released', body: `${ref} was released.` },
  'payment.paid': {
    title: 'Payment received',
    body: `We received ₱100.00 (GCash) for ${SAMPLE_REFERENCE}. Receipt PAY-2026-0001.`,
  },
  'request.appeal_granted': { title: 'Appeal granted', body: `${ref} goes back to verification. The new document is accepted.` },
  // An advisory has no standard wording: it is sent as staff wrote it.
  'advisory.published': { title: 'The advisory’s title', body: 'The advisory’s message' },
};

/** Codes besides {title} and {body}: the request notices know their request number. */
const codesOf = (key: string) => ['title', 'body', ...(key.startsWith('request.') ? ['reference'] : [])];

export const templateHelp = (key: string) => ({
  placeholders: codesOf(key),
  example: EXAMPLES[key] ?? { title: '', body: '' },
});

const braced = (codes: string[]) => codes.map((c) => `{${c}}`);
/** Refuses words with a code in braces that the message does not know: residents would read a blank in its place. */
export function checkPlaceholders(key: string, field: 'title' | 'body', text: string): void {
  const allowed = codesOf(key);
  const unknown = [...new Set([...text.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]!))].filter((c) => !allowed.includes(c));
  if (!unknown.length) return;
  throw new AppError(
    400,
    'UNKNOWN_PLACEHOLDER',
    `${braced(unknown).join(', ')} will not work in this message. Use only ${braced(allowed).join(', ')}.`,
    { field, unknown, allowed },
  );
}
