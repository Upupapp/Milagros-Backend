import { setImmediate as nextTurn } from 'node:timers/promises';
import { C, type PaymentRow, type PaymentStatus, type RequestRow, type VerificationStatus } from '../../data/collections.ts';
import { DAY_MS } from '../../lib/time.ts';
import type { CollectionSpec, FindQuery, ListQuery, RepositoryFactory, Row } from '../../ports/repository.ts';
import { deleteRequestChat } from '../request-chat/service.ts';
import { DONE_STATUSES } from '../requests/dto.ts';
import { releaseFiles, requestPapers } from './papers.ts';
import {
  decide,
  PAYMENT_KEPT,
  ruleState,
  type FinishedRequest,
  type RetentionRule,
  type SavedRules,
  type Subject,
  type SweptRecord,
} from './rules.ts';

/** The rules as they are stored (system setting `retention`). */
export async function savedRules(tx: RepositoryFactory): Promise<SavedRules> {
  return ((await tx.repo(C.systemSettings).findOne({ key: 'retention' }))?.value as SavedRules | undefined) ?? {};
}
/** The rule that counts for this record type now. */
export const ruleNow = async (tx: RepositoryFactory, record: string, now: Date): Promise<RetentionRule> =>
  ruleState(await savedRules(tx), record, now).counts;

/** Requests with their payments and the rule for those, which decide with them whether they may go. */
export async function requestSubjects(tx: RepositoryFactory, rows: readonly RequestRow[], now: Date): Promise<Subject[]> {
  const payment_rule = await ruleNow(tx, 'payments', now);
  const payments = new Map<string, PaymentRow[]>();
  for (const p of await tx.repo(C.payments).find({ in: { request_id: rows.map((r) => r.id) } }))
    payments.set(p.request_id, [...(payments.get(p.request_id) ?? []), p]);
  return rows.map((row) => ({
    record: row.kind === 'dokyu' ? 'document_requests' : 'assistance_applications',
    row,
    payments: payments.get(row.id) ?? [],
    payment_rule,
  }));
}

/** Payments with the request each is for. */
export async function paymentSubjects(tx: RepositoryFactory, rows: readonly PaymentRow[]): Promise<Subject[]> {
  const requests = new Map<string, FinishedRequest>();
  const ids = [...new Set(rows.map((p) => p.request_id))];
  for (const r of await tx
    .repo(C.requests)
    .project({ in: { id: ids } }, [
      'id',
      'status',
      'status_history',
      'submitted_at',
      'created_at',
      'updated_at',
      'closed_at',
      'rejected_at',
      'appeal',
      'receipt',
      'requires_payment',
      'fee',
    ]))
    requests.set(r.id, r);
  return rows.map((row) => ({ record: 'payments', row, request: requests.get(row.request_id) ?? null }));
}

/** The finished statuses, spelled out so each is an indexed equality read. Keyed by the type: a new status fails to compile here. */
const PAYMENT_SETTLED: Record<Exclude<PaymentStatus, 'pending'>, true> = { paid: true, failed: true, expired: true, refunded: true };
const VERIFICATION_DECIDED: Record<Exclude<VerificationStatus, 'Pending Review' | 'Resubmitted'>, true> = {
  Approved: true,
  Rejected: true,
  Revoked: true,
};

/**
 * Where a record type's finished rows are read. `filed` is the day a row came in, which its finishing day is never before
 * (rules.ts), so rows filed inside the period need no reading.
 */
function source<T extends Row>(
  spec: CollectionSpec<T>,
  filed: keyof T & string,
  finished: Pick<ListQuery<T>, 'where' | 'in'>[],
  subjects: (tx: RepositoryFactory, rows: T[], now: Date) => Promise<Subject[]>,
) {
  return {
    reads: finished.map((query) => async (tx: RepositoryFactory, lt: string, limit: number, cursor: string | null, now: Date) => {
      const page = await tx.repo(spec).list({ ...query, range: { field: filed, lt }, limit, cursor });
      return { subjects: await subjects(tx, page.items, now), next_cursor: page.next_cursor };
    }),
    again: async (tx: RepositoryFactory, ids: string[], now: Date) =>
      subjects(tx, await tx.repo(spec).find({ in: { id: ids } as unknown as { [K in keyof T & string]?: ReadonlyArray<T[K]> } }), now),
  };
}
const requests = (kind: RequestRow['kind']) =>
  source(
    C.requests,
    'submitted_at',
    [...DONE_STATUSES].map((status) => ({ where: { kind, status } })),
    // What the clean-up left of an application (`clearedHelp`) stays: there is nothing more to take from it.
    (tx, rows, now) =>
      requestSubjects(
        tx,
        rows.filter((r) => !r.cleared_at),
        now,
      ),
  );
const SOURCES: Record<SweptRecord, ReturnType<typeof source>> = {
  incident_reports: source(
    C.incidents,
    'created_at',
    [{ where: { status: 'Closed' }, in: { command_managed: [false, undefined] } }],
    async (_tx, rows) => rows.map((row) => ({ record: 'incident_reports', row })),
  ),
  document_requests: requests('dokyu'),
  assistance_applications: requests('tulong'),
  payments: source(
    C.payments,
    'created_at',
    (Object.keys(PAYMENT_SETTLED) as PaymentStatus[]).map((status) => ({ where: { status } })),
    paymentSubjects,
  ),
  verification_documents: source(
    C.verificationSubmissions,
    'created_at',
    (Object.keys(VERIFICATION_DECIDED) as VerificationStatus[]).map((status) => ({ where: { status } })),
    async (_tx, rows) => rows.map((row) => ({ record: 'verification_documents', row })),
  ),
};
export const SWEPT_RECORDS = Object.keys(SOURCES) as SweptRecord[];
export const isSwept = (record: string): record is SweptRecord => record in SOURCES;

/** Where a scan goes on: at which of the record type's reads, and after which row of it. */
export interface ScanPlace {
  read: number;
  cursor: string | null;
}

/**
 * Every finished record of this type that is old enough at `now`, a page at a time: which ones go (`due`), how many stay
 * for a while (`held`, of them `for_payment` because their payment is still kept), and where the next page starts. A page
 * on which nothing goes does not end it.
 */
export async function* scan(
  tx: RepositoryFactory,
  record: SweptRecord,
  rule: RetentionRule,
  now: Date,
  limit: number,
  from: ScanPlace | null = null,
) {
  if (rule.action !== 'delete' || rule.keep_days === null) return;
  // A record goes once now >= its finishing day + keep_days.
  const lt = new Date(now.getTime() - rule.keep_days * DAY_MS + 1).toISOString();
  const { reads } = SOURCES[record];
  let cursor = from?.cursor ?? null;
  for (let read = from?.read ?? 0; read < reads.length; read++) {
    do {
      const page: { subjects: Subject[]; next_cursor: string | null } = await reads[read]!(tx, lt, limit, cursor, now);
      const due: { id: string; finished_at: string }[] = [];
      let held = 0;
      let for_payment = 0;
      for (const s of page.subjects) {
        const d = decide(s, rule, now);
        if (d.erase) due.push({ id: s.row.id, finished_at: d.finished_at });
        else if (d.held) {
          held++;
          if (d.reason === PAYMENT_KEPT) for_payment++;
        }
      }
      cursor = page.next_cursor;
      const next: ScanPlace = cursor ? { read, cursor } : { read: read + 1, cursor: null };
      yield { due, held, for_payment, next };
    } while (cursor);
  }
}

/** What a clean-up at `now` would take under this rule. The same scan and the same decision as the clean-up itself. */
export async function countDue(tx: RepositoryFactory, record: SweptRecord, rule: RetentionRule, now: Date) {
  let count = 0;
  let kept_back = 0;
  let kept_for_payment = 0;
  let oldest_at: string | null = null;
  for await (const { due, held, for_payment } of scan(tx, record, rule, now, 500)) {
    count += due.length;
    kept_back += held;
    kept_for_payment += for_payment;
    for (const d of due) if (!oldest_at || Date.parse(d.finished_at) < Date.parse(oldest_at)) oldest_at = d.finished_at;
    await nextTurn(); // the server answers others meanwhile
  }
  return { count, oldest_at, kept_back, kept_for_payment };
}

interface Total {
  /** Null: not counted. */
  total: number | null;
  oldest_at: string | null;
}

/**
 * For each line of the settings page: how many of these records there are today, finished or not, and the day the oldest
 * one was filed, so that a period is chosen knowing what it is about. The database counts.
 */
export async function recordTotals(tx: RepositoryFactory): Promise<Record<string, Total>> {
  const first = async <T extends Row>(spec: CollectionSpec<T>, query: Pick<FindQuery<T>, 'in'> = {}): Promise<string | null> =>
    (await tx.repo(spec).project({ ...query, limit: 1 }, ['created_at']))[0]?.created_at ?? null;
  const all = async <T extends Row>(spec: CollectionSpec<T>): Promise<Total> => ({
    total: await tx.repo(spec).count(),
    oldest_at: await first(spec),
  });
  const filed = async (kind: RequestRow['kind']): Promise<Total> => {
    const repo = tx.repo(C.requests);
    const days = async (query: Pick<FindQuery<RequestRow>, 'range' | 'limit'>) =>
      (await repo.project({ where: { kind }, ...query }, ['submitted_at'])).map((r) => r.submitted_at);
    const [day] = await days({ limit: 1 });
    // A past record that staff imported came in long after it was filed, so older ones can stand behind the first.
    const older = day ? await days({ range: { field: 'submitted_at', lt: day } }) : [];
    return { total: await repo.count({ kind }), oldest_at: older.sort()[0] ?? day ?? null };
  };
  // A report that is part of the emergency response record has no rule (rules.ts), so it isn't counted either.
  const reports = { in: { command_managed: [false, undefined] } };
  const byStatus = await tx.repo(C.incidents).countBy('status', reports);
  return {
    resident_profiles: await all(C.residentAccounts),
    verification_documents: await all(C.verificationSubmissions),
    document_requests: await filed('dokyu'),
    assistance_applications: await filed('tulong'),
    incident_reports: { total: Object.values(byStatus).reduce((a, b) => a + b, 0), oldest_at: await first(C.incidents, reports) },
    payments: await all(C.payments),
    // Its first entry is found at once; counting them would read the whole log.
    audit_log: { total: null, oldest_at: await first(C.auditLog) },
  };
}

/** Of these records, read again in this unit of work, the ones that still go. */
export async function stillDue(tx: RepositoryFactory, record: SweptRecord, ids: string[], rule: RetentionRule, now: Date) {
  return (await SOURCES[record].again(tx, ids, now)).filter((s) => decide(s, rule, now).erase);
}

/** An application whose help was given. The town keeps who got which help and when, for as long as the account is there. */
const helpGiven = (r: RequestRow) => r.kind === 'tulong' && (r.status === 'Released' || r.status === 'Completed');
/**
 * Decided 26 Dec 2026: a clean-up of old applications never lets somebody get help twice, and past years go on counting it. Only
 * what the resident wrote and uploaded goes, and what staff wrote about it.
 */
const clearedHelp = (r: RequestRow, at: string): Partial<RequestRow> => ({
  cleared_at: at,
  purpose: '',
  form_fields: {},
  contact: null,
  attachments: [],
  flagged_requirements: [],
  citizen_remarks: null,
  admin_remarks: null,
  rejection_guidance: null,
  appeal: null,
  status_history: r.status_history.filter((h) => h.kind !== 'note').map((h) => ({ ...h, remarks: null })),
  ...(r.imported ? { imported: { ...r.imported, remarks: null } } : {}),
});

/**
 * Deletes these records with what hangs on them: a request's chat, and the uploads that nothing else uses. `keepHelp`: the
 * daily clean-up leaves who got which help; a resident who had their account deleted takes that along too.
 */
export async function removeRecords(tx: RepositoryFactory, subjects: readonly Subject[], at: string, keepHelp = false) {
  const files = new Set(
    await requestPapers(
      tx,
      subjects.flatMap((s) => (isRequest(s) ? [s.row] : [])),
    ),
  );
  let chat_messages = 0;
  let payments = 0;
  const listed = new Set(subjects.map((s) => s.row.id));
  for (const s of subjects) {
    if (isRequest(s)) {
      chat_messages += await deleteRequestChat(tx, s.row.id, at);
      // They may go too, or the request would have stayed (rules.ts, `holdOf`). In the same step, so that no payment is ever
      // left without its request, also when somebody changes the rule for payments a minute later.
      for (const p of s.payments.filter((x) => !listed.has(x.id))) {
        await tx.repo(C.payments).delete(p.id);
        payments++;
      }
      if (keepHelp && helpGiven(s.row)) await tx.repo(C.requests).update(s.row.id, clearedHelp(s.row, at));
      else await tx.repo(C.requests).delete(s.row.id);
    } else if (s.record === 'payments') {
      const p = s.row;
      const r = p.refunded_centavos > 0 ? await tx.repo(C.requests).get(p.request_id) : null;
      // Its request may stay for years more. Without this note its receipt would read as money that is still owed back.
      if (r?.receipt?.reference_number === p.ref)
        await tx.repo(C.requests).update(r.id, {
          given_back: { amount_centavos: p.refunded_centavos, at: p.refunds.at(-1)?.at ?? p.updated_at },
        });
      await tx.repo(C.payments).delete(p.id);
    } else if (s.record === 'verification_documents') {
      for (const f of [s.row.id_scan_file_id, s.row.selfie_file_id]) if (f) files.add(f);
      await tx.repo(C.verificationSubmissions).delete(s.row.id);
    } else {
      if (s.row.photo_file_id) files.add(s.row.photo_file_id);
      await tx.repo(C.incidents).delete(s.row.id);
    }
  }
  return { papers: await releaseFiles(tx, files, at), chat_messages, payments };
}
const isRequest = (s: Subject): s is Extract<Subject, { payments: PaymentRow[] }> => 'payments' in s;
