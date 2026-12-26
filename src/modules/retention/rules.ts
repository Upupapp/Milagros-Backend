import type { IncidentRow, PaymentRow, RequestRow, VerificationSubmissionRow } from '../../data/collections.ts';
import { formatDate } from '../../lib/format-date.ts';
import { DAY_MS } from '../../lib/time.ts';
import { refundDue } from '../payments/rows.ts';
import { appealDeadline, isOpenRequest, refundView } from '../requests/dto.ts';

/**
 * Settings > Data retention, the one place that decides what goes and when (26 Dec 2026). The daily clean-up
 * (sweep.ts), a resident's deletion request (support/service.ts) and the number shown before a rule is saved
 * (settings.ts) all ask `decide`, so the three cannot differ. Nothing here reads or writes the store.
 */

export const RETENTION_RECORDS: Record<string, string> = {
  resident_profiles: 'Resident profiles',
  verification_documents: 'Verification documents',
  document_requests: 'Document requests',
  assistance_applications: 'Assistance applications',
  incident_reports: 'Incident reports',
  payments: 'Payments',
  audit_log: 'Audit log',
};

/** The shortest time a Delete rule may keep these; the other two have none (a profile goes with its owner's request only). */
const MIN_DAYS: Record<string, number> = {
  verification_documents: 30,
  document_requests: 365,
  assistance_applications: 365,
  incident_reports: 365,
  payments: 365,
};
export const minDays = (record: string): number | null => MIN_DAYS[record] ?? null;

/** A new or shorter Delete rule starts this many days after it is saved. Until then it can be stopped. */
const START_DAYS = 7;

export interface RetentionRule {
  record: string;
  label: string;
  keep_days: number | null;
  action: 'delete' | 'keep';
  basis: string | null;
  status: 'To be set' | 'Set';
  set_by: string | null;
  set_at: string | null;
}
type WaitingRule = RetentionRule & { starts_at: string };

/**
 * One record type under the system setting `retention`. The rule itself is always the one that counts today; a Delete
 * rule that has not started waits in `next`, so an older server put back in place goes on with the rule that counts.
 * `next` is missing on a rule saved before 26 Dec 2026, which could also be `archive` or shorter than the minimum.
 */
export type SavedRule = Omit<RetentionRule, 'action'> & {
  action: 'archive' | 'delete' | 'keep';
  version?: number;
  /** Since when it counts, when that is not the day it was saved: a rule that waited first. */
  since?: string | null;
  next?: WaitingRule | null;
};
export type SavedRules = Record<string, SavedRule>;

export interface RuleState {
  /** The rule that counts now. */
  counts: RetentionRule;
  /** Since when it does. Null: never set. */
  since: string | null;
  /** The Delete rule that starts later, if one is waiting. */
  next: WaitingRule | null;
  /** 0: never set. One higher on every save and stop. */
  version: number;
}

const unset = (record: string): RetentionRule => ({
  record,
  label: RETENTION_RECORDS[record]!,
  keep_days: null,
  action: 'keep',
  basis: null,
  status: 'To be set',
  set_by: null,
  set_at: null,
});

/** Archive never did anything, so it reads as keep. Audit entries are never deleted, and no period is below its minimum. */
function clean(record: string, r: Omit<RetentionRule, 'action'> & { action: string }): RetentionRule {
  const { basis, status, set_by, set_at } = r;
  const deletes = r.action === 'delete' && r.keep_days !== null && record !== 'audit_log';
  return {
    ...unset(record),
    action: deletes ? 'delete' : 'keep',
    keep_days: deletes ? Math.max(r.keep_days!, minDays(record) ?? 1) : null,
    basis,
    status,
    set_by,
    set_at,
  };
}

const plusDays = (at: string, days: number) => new Date(Date.parse(at) + days * DAY_MS).toISOString();

/** What counts now for this record type, and what is waiting. */
export function ruleState(rules: SavedRules, record: string, now: Date): RuleState {
  const saved = rules[record];
  if (!saved) return { counts: unset(record), since: null, next: null, version: 0 };
  const version = saved.version ?? 1;
  const rule = clean(record, saved);
  const since = saved.since ?? rule.set_at;
  const waits = (starts_at: string) => Date.parse(starts_at) > now.getTime();
  if (saved.next) {
    const { starts_at } = saved.next;
    const next = clean(record, saved.next);
    return waits(starts_at)
      ? { counts: rule, since, next: { ...next, starts_at }, version }
      : { counts: next, since: starts_at, next: null, version };
  }
  // A Delete rule of an older server, however old: nobody was shown what it takes, and that server may never have carried it
  // out. It waits as well, 7 days from the first clean-up of this server (`withStarts`), and nothing goes until then.
  if (saved.next === undefined && rule.action === 'delete')
    return { counts: unset(record), since: null, next: { ...rule, starts_at: plusDays(now.toISOString(), START_DAYS) }, version };
  return { counts: rule, since, next: null, version };
}

/**
 * The rules with the day written down on which each Delete rule of an older server starts. Null when there is none: every
 * rule that this server saves has `next`. The clean-up asks this before it does anything else.
 */
export function withStarts(rules: SavedRules, now: Date): SavedRules | null {
  const dated: SavedRules = {};
  for (const [record, saved] of Object.entries(rules)) {
    const { counts, next, version } = ruleState(rules, record, now);
    if (saved.next === undefined && next) dated[record] = { ...counts, version, next };
  }
  return Object.keys(dated).length ? { ...rules, ...dated } : null;
}

/**
 * When a Delete rule with this period starts, or null when it counts at once: it deletes nothing that the rule that counts
 * today would keep. A rule that waits already keeps its day unless it gets shorter.
 */
export function startOf(state: RuleState, keepDays: number, now: Date): string | null {
  if (state.counts.action === 'delete' && keepDays >= state.counts.keep_days!) return null;
  if (state.next && keepDays >= state.next.keep_days!) return state.next.starts_at;
  return plusDays(now.toISOString(), START_DAYS);
}

/** What is stored once this rule is saved, or null when the rule already reads like this. */
export function savedAs(state: RuleState, rule: RetentionRule, now: Date): SavedRule | null {
  const { counts, since, next, version } = state;
  const last = next ?? counts;
  if (last.status === 'Set' && last.action === rule.action && last.keep_days === rule.keep_days && last.basis === rule.basis) return null;
  const starts_at = rule.action === 'delete' ? startOf(state, rule.keep_days!, now) : null;
  return starts_at
    ? { ...counts, since, version: version + 1, next: { ...rule, starts_at } }
    : { ...rule, version: version + 1, next: null };
}

/** What is stored once the waiting rule is stopped: the rule that counts today, as it was. */
export const stopped = ({ counts, since, version }: RuleState): SavedRule => ({ ...counts, since, version: version + 1, next: null });

// ---------------------------------------------------------------- the decision about one record

/** What `decide` needs to know about a request, on its own or as the request that a payment is for. */
export type FinishedRequest = Pick<
  RequestRow,
  | 'id'
  | 'status'
  | 'status_history'
  | 'submitted_at'
  | 'created_at'
  | 'updated_at'
  | 'closed_at'
  | 'rejected_at'
  | 'appeal'
  | 'receipt'
  | 'requires_payment'
  | 'fee'
>;
/**
 * A record and what it hangs on: a request with its payments and the rule that counts for those, a payment with its
 * request (null when that is gone).
 */
export type Subject =
  | { record: 'document_requests' | 'assistance_applications'; row: RequestRow; payments: PaymentRow[]; payment_rule: RetentionRule }
  | { record: 'payments'; row: PaymentRow; request: FinishedRequest | null }
  | { record: 'verification_documents'; row: VerificationSubmissionRow }
  | { record: 'incident_reports'; row: IncidentRow };
export type SweptRecord = Subject['record'];

type Decision =
  | { erase: true; finished_at: string }
  /** `held`: old enough, but it stays for a while (an appeal, money that is not settled, a payment that is kept). */
  | { erase: false; held: boolean; reason: string };

/** The latest of these days. One that can't be read wins: its time is never over (`periodOver`), so the record stays. */
function latest(...at: (string | null | undefined)[]): string | null {
  const days = at.filter((d): d is string => !!d);
  const unreadable = days.find((d) => Number.isNaN(Date.parse(d)));
  return unreadable ?? days.reduce<string | null>((a, b) => (a && Date.parse(a) >= Date.parse(b) ? a : b), null);
}

/**
 * The day a request ended, or null while it is open. Never before the day it was filed, nor before the day it came in: a
 * past record that staff imported ended years ago, and the next clean-up would take it before anybody had a look at it.
 */
const requestEnd = (r: FinishedRequest) =>
  isOpenRequest(r) ? null : latest(r.submitted_at, r.created_at, r.rejected_at, r.closed_at ?? r.status_history.at(-1)?.at ?? r.updated_at);

/** The day the record was finished (released, cancelled, rejected, settled, decided, closed), or null while it is not. */
function finishedAt(s: Subject): string | null {
  switch (s.record) {
    case 'document_requests':
    case 'assistance_applications':
      return requestEnd(s.row);
    case 'payments': {
      const p = s.row;
      if (p.status === 'pending') return null;
      return latest(
        p.created_at,
        p.paid_at,
        ...p.events.map((e) => e.at),
        ...p.refunds.map((r) => r.at),
        s.request && requestEnd(s.request),
      );
    }
    case 'verification_documents': {
      const v = s.row;
      if (v.status === 'Pending Review' || v.status === 'Resubmitted') return null;
      return latest(v.created_at, v.revoked_at, v.decided_at ?? v.updated_at);
    }
    case 'incident_reports': {
      const i = s.row;
      return i.status === 'Closed' && !i.command_managed ? latest(i.created_at, i.history.at(-1)?.at ?? i.updated_at) : null;
    }
  }
}

/** An online payment that the office has not matched with the bank yet. Cash at the counter has no bank to match. */
const unmatched = (p: PaymentRow) => p.paid_at !== null && p.provider_ref !== null && p.reconciliation_id === null;
const OWED = 'Money is still owed back to the resident';
const UNMATCHED = 'The payment is not matched with the bank yet';
export const PAYMENT_KEPT = 'Its payment is still kept';

/** Why a finished record that is old enough still stays, or null. */
function holdOf(s: Subject, now: Date): string | null {
  if (s.record === 'payments') {
    if (s.request && isOpenRequest(s.request)) return 'The request it pays is still open';
    return refundDue(s.row, s.request) ? OWED : unmatched(s.row) ? UNMATCHED : null;
  }
  if (s.record !== 'document_requests' && s.record !== 'assistance_applications') return null;
  const { row: r, payments, payment_rule } = s;
  // Owner's ruling: one appeal within 30 days of the rejection, the last day included.
  const last = r.status === 'Rejected' && !r.appeal ? appealDeadline(r) : null;
  if (last && now.getTime() < Date.parse(`${last}T00:00:00.000+08:00`) + DAY_MS)
    return `The resident can still appeal until ${formatDate(last)}`;
  if (payments.some((p) => p.status === 'pending')) return 'A payment for it is still open';
  // refundView also knows a receipt with no payment behind it (filed before payments were kept).
  if (payments.some((p) => refundDue(p, r)) || refundView(r, payments)?.state === 'due') return OWED;
  if (payments.some(unmatched)) return UNMATCHED;
  // Who paid, the receipt, its number, a refund and the fees are all read through the request, so it goes when they may.
  return payments.every((p) => decide({ record: 'payments', row: p, request: r }, payment_rule, now).erase) ? null : PAYMENT_KEPT;
}

/** The part every record type shares, a resident's profile too: is there a Delete rule, and is its time over? */
export function periodOver(rule: RetentionRule, from: string | null, now: Date): { over: true } | { over: false; reason: string } {
  if (rule.status !== 'Set') return { over: false, reason: 'Retention period not set yet: nothing is deleted until the LGU sets it' };
  if (rule.action !== 'delete' || rule.keep_days === null)
    return { over: false, reason: `Kept by the retention rule${rule.basis ? ` (${rule.basis})` : ''}` };
  if (from === null) return { over: false, reason: 'Still open: the time to keep it starts when it is finished' };
  const until = new Date(Date.parse(from) + rule.keep_days * DAY_MS);
  if (Number.isNaN(until.getTime())) return { over: false, reason: 'The day it was finished can’t be read, so it stays' };
  return now < until ? { over: false, reason: `Kept until ${formatDate(until)} under the retention rule` } : { over: true };
}

/** Whether this record goes under this rule at this moment. */
export function decide(s: Subject, rule: RetentionRule, now: Date): Decision {
  const finished_at = finishedAt(s);
  const period = periodOver(rule, finished_at, now);
  if (!period.over) return { erase: false, held: false, reason: period.reason };
  const hold = holdOf(s, now);
  return hold ? { erase: false, held: true, reason: hold } : { erase: true, finished_at: finished_at! };
}
