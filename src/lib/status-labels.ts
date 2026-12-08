/**
 * Status labels in text the backend writes (standards batch 4, owner, 6 Dec 2026): notices, messages, exports, PDFs and
 * summaries. The one place the backend names a status; stored values and enum values never change here.
 *
 * - **Labels** are the mobile app's (`lib/theme/app_status.dart`, pinned by `test/fixtures/app-status-labels.json`). They
 *   are also the stored request and account values, so they are written exactly as stored. Never invent one.
 * - **Tone** is the app's `StatusStyle` colour for each label and the tone family it belongs to, so the portal and the app
 *   colour a status alike. The backend draws no status in colour today (its PDFs and pages print status words only);
 *   the table is here so anything it renders in colour later takes the same tone, and `status-labels.test.ts` pins it.
 * - **What a resident reads** (Q-05, MO-15): "Mark to Release" is the staff's instruction, so residents read "Ready for
 *   pickup". Staff texts keep the label.
 * - **Incident (command) phases**: the status label a resident reads for each phase (the app's `commandPhaseStatus`), the
 *   word staff read (the portal's `PHASE_LABELS`) and one tone per phase, the tone of the phase's resident status.
 */

/** A tone family and the app colour it is drawn in (`AppColors.<colour>50/700/500` in the app). */
export interface StatusTone {
  family: 'neutral' | 'info' | 'progress' | 'warning' | 'attention' | 'success' | 'release' | 'danger';
  app: string;
}

interface StatusDef {
  /** The app's `AppStatus` name. */
  key: string;
  label: string;
  /** `isDone` in app_status.dart. */
  done: boolean;
  /** `allowsCitizenCancel` in app_status.dart. */
  cancel: boolean;
  tone: StatusTone;
}

const tone = (family: StatusTone['family'], app: string): StatusTone => ({ family, app });

/**
 * The canonical labels, in the app's order, with the app's flags and colours. Batch 4 decisions (owner, 8 Dec 2026): the
 * app made Submitted sky and Processing blue (beside Under Verification's indigo, the three had read as one blue),
 * Completed its seal's deeper brand green (beside Approved's emerald) and Cancelled slate (a green-tinted wash before).
 */
export const STATUS_DEFS: readonly StatusDef[] = [
  { key: 'draft', label: 'Draft', done: false, cancel: true, tone: tone('neutral', 'slate') },
  { key: 'submitted', label: 'Submitted', done: false, cancel: true, tone: tone('info', 'sky') },
  { key: 'pendingReview', label: 'Pending Review', done: false, cancel: true, tone: tone('warning', 'amber') },
  { key: 'underVerification', label: 'Under Verification', done: false, cancel: true, tone: tone('info', 'indigo') },
  { key: 'assigned', label: 'Assigned', done: false, cancel: true, tone: tone('progress', 'purple') },
  { key: 'processing', label: 'Processing', done: false, cancel: true, tone: tone('progress', 'blue') },
  { key: 'approved', label: 'Approved', done: false, cancel: false, tone: tone('success', 'emerald') },
  { key: 'rejected', label: 'Rejected', done: true, cancel: false, tone: tone('danger', 'rose') },
  { key: 'readyForRelease', label: 'Mark to Release', done: false, cancel: false, tone: tone('release', 'teal') },
  { key: 'released', label: 'Released', done: true, cancel: false, tone: tone('release', 'cyan') },
  { key: 'completed', label: 'Completed', done: true, cancel: false, tone: tone('success', 'brand') },
  { key: 'cancelled', label: 'Cancelled', done: true, cancel: false, tone: tone('neutral', 'slate') },
  { key: 'archived', label: 'Archived', done: true, cancel: false, tone: tone('neutral', 'slate') },
  { key: 'underReview', label: 'Under Review', done: false, cancel: true, tone: tone('attention', 'orange') },
  { key: 'resubmitted', label: 'Resubmitted', done: false, cancel: true, tone: tone('info', 'sky') },
  { key: 'verified', label: 'Verified', done: false, cancel: false, tone: tone('success', 'emerald') },
  { key: 'unverified', label: 'Unverified', done: false, cancel: false, tone: tone('warning', 'amber') },
];

type StatusKey =
  | 'draft'
  | 'submitted'
  | 'pendingReview'
  | 'underVerification'
  | 'assigned'
  | 'processing'
  | 'approved'
  | 'rejected'
  | 'readyForRelease'
  | 'released'
  | 'completed'
  | 'cancelled'
  | 'archived'
  | 'underReview'
  | 'resubmitted'
  | 'verified'
  | 'unverified';

/** Label by the app's key: `STATUS.readyForRelease` is "Mark to Release". */
export const STATUS = Object.fromEntries(STATUS_DEFS.map((s) => [s.key, s.label])) as Record<StatusKey, string>;

/** The tone of a label; null for a word that is not a canonical status (a stored word of another record kind). */
export function statusTone(label: string): StatusTone | null {
  return STATUS_DEFS.find((s) => s.label === label)?.tone ?? null;
}

/** What a resident reads for a step that is worded for staff (Q-05, MO-15). The retired "Ready for Release" reads the same. */
export const READY_FOR_PICKUP = 'Ready for pickup';
const RESIDENT_WORDING: Record<string, string> = { [STATUS.readyForRelease]: READY_FOR_PICKUP, 'Ready for Release': READY_FOR_PICKUP };

/** A stored status as a resident reads it ("Mark to Release" → "Ready for pickup"; every other label as it is). */
export function residentStatusLabel(status: string): string {
  return RESIDENT_WORDING[status] ?? status;
}

/** The command (incident report) phases, in order; `legacy_closed` is an older report closed before command review. */
export const COMMAND_PHASES = ['received', 'validated', 'dispatched', 'responding', 'closure_review', 'closed', 'legacy_closed'] as const;
type CommandPhase = (typeof COMMAND_PHASES)[number];

/**
 * The status label a resident reads for each phase: a copy of the app's `commandPhaseStatus`
 * (lib/services/command_report_history.dart). Closure review is Under Verification (owner, 18 Nov 2026), so the resident
 * does not see Under Review twice.
 */
export const COMMAND_PHASE_STATUS: Record<CommandPhase, string> = {
  received: STATUS.submitted,
  validated: STATUS.underReview,
  dispatched: STATUS.assigned,
  responding: STATUS.processing,
  closure_review: STATUS.underVerification,
  closed: STATUS.completed,
  legacy_closed: STATUS.archived,
};

/** The word staff read for each phase: the portal's `PHASE_LABELS` (Command & response). Not a status label. */
export const COMMAND_PHASE_WORD: Record<CommandPhase, string> = {
  received: 'Received',
  validated: 'Validated',
  dispatched: 'Dispatched',
  responding: 'Responding',
  closure_review: 'Closure review',
  closed: 'Closed',
  legacy_closed: 'Closed before this system',
};

/** One tone per phase: the tone of the status a resident reads for it, so portal and app colour a phase alike. */
export const COMMAND_PHASE_TONE = Object.fromEntries(COMMAND_PHASES.map((p) => [p, statusTone(COMMAND_PHASE_STATUS[p])!])) as Record<
  CommandPhase,
  StatusTone
>;

/** Payment states (stored lowercase) as words in exports and summaries. Not request statuses. */
export const PAYMENT_STATUS_WORD: Record<'pending' | 'paid' | 'failed' | 'expired' | 'refunded', string> = {
  pending: 'Pending',
  paid: 'Paid',
  failed: 'Failed',
  expired: 'Expired',
  refunded: 'Refunded',
};

/**
 * A privacy request's stored status as the resident reads it (`status_label` on the resident's privacy requests): a
 * canonical label, never a word of its own (batch 4 decisions, owner, 8 Dec 2026; it read "Received", "Checking your
 * identity" and "Declined" before). A new request reads Submitted and a finished one Completed. A declined one reads
 * Cancelled, not Rejected: a rejection can be appealed once within 30 days (owner ruling, the app's "Appeal this
 * decision" and the FAQ), but a privacy request has no appeal, so Rejected would promise one. The reason staff gave is
 * shown with it, and the resident may ask again.
 */
export const PRIVACY_STATUS_RESIDENT: Record<'Pending Review' | 'Under Verification' | 'Released' | 'Rejected', string> = {
  'Pending Review': STATUS.submitted,
  'Under Verification': STATUS.underVerification,
  Released: STATUS.completed,
  Rejected: STATUS.cancelled,
};
