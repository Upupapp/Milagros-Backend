import { C, type PaymentStatus, type RequestRow, type VerificationStatus } from '../../data/collections.ts';
import type { Deps } from '../../container.ts';
import type { RepositoryFactory, Row } from '../../ports/repository.ts';
import { DONE_STATUSES } from '../requests/dto.ts';
import { deleteRequestChat } from '../request-chat/service.ts';
import { retentionRules, type RetentionRule } from '../directory/service.ts';
import { retentionDecision } from '../support/service.ts';
import { STAFF_NOTICE_KEEP_DAYS } from '../staff-notices/service.ts';

interface SweepResult {
  at: string;
  files_expired: number;
  /** Owner, 27 Nov 2026: staff notices past 90 days removed by this run (a fixed period, not a Settings rule). */
  staff_notices_removed: number;
  deleted: Record<string, number>;
  skipped: string[];
}

/** Rows handled per unit of work. Each batch is its own short transaction, so the write lock is never held for long. */
const BATCH = 200;
const DAY = 86_400_000;

/** The finished statuses, spelled out so each is an indexed equality read. Keyed by the type: a new status fails to compile here. */
const PAYMENT_SETTLED: Record<Exclude<PaymentStatus, 'pending'>, true> = { paid: true, failed: true, expired: true, refunded: true };
const VERIFICATION_DECIDED: Record<Exclude<VerificationStatus, 'Pending Review' | 'Resubmitted'>, true> = {
  Approved: true,
  Rejected: true,
  Revoked: true,
};

/** One indexed read: at most `limit` candidate rows created before `lt`, oldest first. */
type Candidates<T> = (tx: RepositoryFactory, lt: string, limit: number) => Promise<T[]>;

/**
 * Daily retention sweep (Sprint 28).
 * - Generated files past `retention_until` (privacy exports, CSV exports) are soft-deleted; the hourly cleanup removes the bytes.
 * - A record type whose rule is Set to `delete` loses rows older than its period, but only rows that are finished
 *   (closed incidents, done requests, settled payments, decided verifications). `keep`, `archive` and unset rules
 *   delete nothing. Resident profiles are never swept: they go only through a deletion request (Support).
 * - Staff notices older than 90 days are removed (owner, 27 Nov 2026: a fixed period, not a Settings rule), counted
 *   in `staff_notices_removed`.
 * The run is recorded in system setting `retention_sweep`.
 *
 * 23 Nov 2026: a record type without a delete rule is not read at all. With one, only finished rows past the period
 * are read, through indexed queries (status + created_at), and removed in batches of `batch`, each in its own unit of
 * work: on Postgres every unit holds the schema's write lock, so one big unit would stall every request. A failed
 * batch rolls back alone; the batches before it stay done (and are recorded), and the next run carries on from there.
 */
export async function retentionSweep(deps: Deps, opts: { batch?: number } = {}): Promise<SweepResult> {
  const { store, clock } = deps;
  const batch = opts.batch ?? BATCH;
  const now = clock.now();
  const at = now.toISOString();
  const rules = await retentionRules(store);
  const result: SweepResult = { at, files_expired: 0, staff_notices_removed: 0, deleted: {}, skipped: [] };

  /** Runs batches of `read`, each its own unit of work, until one comes back short; `done` gets what each batch took. */
  const inBatches = async <T>(
    read: (tx: RepositoryFactory) => Promise<T[]>,
    handle: (tx: RepositoryFactory, r: T) => Promise<boolean>,
    done: (n: number) => void,
  ) => {
    for (;;) {
      const { seen, taken } = await store.run(async (tx) => {
        const rows = await read(tx);
        let taken = 0;
        for (const r of rows) if (await handle(tx, r)) taken++;
        return { seen: rows.length, taken };
      });
      done(taken);
      // A row the query matched but the check refused (never expected: the query is exact) is left for a later run;
      // stopping when a batch takes nothing means such rows can never loop the sweep.
      if (seen < batch || taken === 0) return;
    }
  };

  const sweep = async <T extends Row>(
    record: string,
    reads: Array<Candidates<T>>,
    finished: (r: T) => boolean,
    remove: (tx: RepositoryFactory, r: T) => Promise<void>,
  ) => {
    const rule: RetentionRule | undefined = rules[record];
    if (!rule || rule.status !== 'Set' || rule.action !== 'delete') {
      result.skipped.push(record);
      return;
    }
    result.deleted[record] = 0;
    if (rule.keep_days === null) return; // retentionDecision erases nothing without a period
    // retentionDecision erases a row once now >= created_at + keep_days, i.e. created_at <= now - keep_days.
    const lt = new Date(now.getTime() - rule.keep_days * DAY + 1).toISOString();
    for (const read of reads) {
      await inBatches(
        (tx) => read(tx, lt, batch),
        async (tx, r) => {
          if (!finished(r) || !retentionDecision(rule, r.created_at, now).erase) return false;
          await remove(tx, r);
          return true;
        },
        (n) => {
          result.deleted[record]! += n;
        },
      );
    }
  };
  const before = (lt: string) => ({ field: 'created_at' as const, lt });

  try {
    await inBatches(
      (tx) => tx.repo(C.files).find({ where: { deleted_at: null }, range: { field: 'retention_until', lt: at }, limit: batch }),
      async (tx, f) => {
        if (!f.retention_until || f.retention_until >= at) return false;
        await tx.repo(C.files).update(f.id, { deleted_at: at });
        return true;
      },
      (n) => {
        result.files_expired += n;
      },
    );
    // Owner, 27 Nov 2026: staff notices are kept 90 days; older ones (created_at < now - 90 days) go, whatever the rules say.
    const noticesBefore = new Date(now.getTime() - STAFF_NOTICE_KEEP_DAYS * DAY).toISOString();
    await inBatches(
      (tx) => tx.repo(C.staffNotices).find({ range: before(noticesBefore), limit: batch }),
      async (tx, n) => {
        if (n.created_at >= noticesBefore) return false;
        await tx.repo(C.staffNotices).delete(n.id);
        return true;
      },
      (n) => {
        result.staff_notices_removed += n;
      },
    );
    await sweep(
      'incident_reports',
      [
        (tx, lt, limit) =>
          tx.repo(C.incidents).find({ where: { status: 'Closed' }, in: { command_managed: [false, undefined] }, range: before(lt), limit }),
      ],
      (r) => !r.command_managed && r.status === 'Closed',
      (tx, r) => tx.repo(C.incidents).delete(r.id),
    );
    // BE-10: a request's chat follows the request's retention (it goes with it).
    const dropRequest = async (tx: RepositoryFactory, id: string) => {
      await deleteRequestChat(tx, id, at);
      await tx.repo(C.requests).delete(id);
    };
    const doneRequests = (kind: 'dokyu' | 'tulong') =>
      [...DONE_STATUSES].map(
        (status): Candidates<RequestRow> =>
          (tx, lt, limit) =>
            tx.repo(C.requests).find({ where: { kind, status }, range: before(lt), limit }),
      );
    await sweep(
      'document_requests',
      doneRequests('dokyu'),
      (r) => DONE_STATUSES.has(r.status),
      (tx, r) => dropRequest(tx, r.id),
    );
    await sweep(
      'assistance_applications',
      doneRequests('tulong'),
      (r) => DONE_STATUSES.has(r.status),
      (tx, r) => dropRequest(tx, r.id),
    );
    await sweep(
      'payments',
      (Object.keys(PAYMENT_SETTLED) as PaymentStatus[]).map(
        (status) => (tx: RepositoryFactory, lt: string, limit: number) =>
          tx.repo(C.payments).find({ where: { status }, range: before(lt), limit }),
      ),
      (r) => r.status !== 'pending',
      (tx, r) => tx.repo(C.payments).delete(r.id),
    );
    await sweep(
      'verification_documents',
      (Object.keys(VERIFICATION_DECIDED) as VerificationStatus[]).map(
        (status) => (tx: RepositoryFactory, lt: string, limit: number) =>
          tx.repo(C.verificationSubmissions).find({ where: { status }, range: before(lt), limit }),
      ),
      (r) => r.status !== 'Pending Review' && r.status !== 'Resubmitted',
      async (tx, r) => {
        for (const fid of [r.id_scan_file_id, r.selfie_file_id])
          if (fid) {
            const f = await tx.repo(C.files).get(fid);
            if (f && !f.deleted_at) await tx.repo(C.files).update(fid, { deleted_at: at });
          }
        await tx.repo(C.verificationSubmissions).delete(r.id);
      },
    );
    await sweep(
      'audit_log',
      [(tx, lt, limit) => tx.repo(C.auditLog).find({ range: before(lt), limit })],
      () => true,
      (tx, r) => tx.repo(C.auditLog).delete(r.id),
    );
    result.skipped.push('resident_profiles');
  } catch (err) {
    // The batches before the failure are committed: record them, then fail the job (the next run resumes).
    await recordRun(deps, result);
    throw err;
  }
  await recordRun(deps, result);
  return result;
}

async function recordRun(deps: Deps, result: SweepResult): Promise<void> {
  await deps.store.run(async (tx) => {
    const cur = await tx.repo(C.systemSettings).findOne({ key: 'retention_sweep' });
    if (cur) await tx.repo(C.systemSettings).update(cur.id, { value: result });
    else await tx.repo(C.systemSettings).insert({ key: 'retention_sweep', value: result });
  });
}
