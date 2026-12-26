import type { Deps } from '../../container.ts';
import { C } from '../../data/collections.ts';
import { DAY_MS, manilaDate } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { appendSystemAudit } from '../audit/audit.ts';
import { STAFF_NOTICE_KEEP_DAYS } from '../staff-notices/service.ts';
import { erasedPeople, finishErasure, unfinishedErasures } from '../support/erasure.ts';
import { lostPapers, releaseFiles, type LostPaper } from './papers.ts';
import { removeRecords, ruleNow, savedRules, scan, stillDue, SWEPT_RECORDS } from './records.ts';
import { periodOver, ruleState, withStarts, type SavedRules } from './rules.ts';

export interface SweepResult {
  at: string;
  /** False while it runs and when it broke off. The next run of that day goes on and adds to these numbers. */
  finished: boolean;
  files_expired: number;
  /** Owner, 27 Nov 2026: staff notices past 90 days removed by this run (a fixed period, not a Settings rule). */
  staff_notices_removed: number;
  deleted: Record<string, number>;
  skipped: string[];
  /** Old enough, but staying for a while: an appeal is still possible, or money is owed back or not matched yet. */
  kept_back: Record<string, number>;
  /** Uploads that went with their records, or whose record was gone already. */
  papers_deleted: number;
  /** Uploads whose record is gone, left alone because nothing says for certain that they have to go. */
  papers_without_record: number;
  /** Completed deletion requests whose profile was cleared, because nothing of them is kept any more. */
  profiles_cleared: number;
}

/** Rows read at a time, and records deleted per unit of work: on Postgres a unit holds the write lock, so it stays short. */
const BATCH = 200;
const UNIT = 25;

/** A run that broke off is taken up again the same day (the job is tried again), with the numbers it had. */
function goOn(last: SweepResult | null, now: Date): SweepResult {
  const broke = last?.finished === false && manilaDate(new Date(last.at)) === manilaDate(now) ? last : null;
  return {
    at: now.toISOString(),
    finished: false,
    files_expired: broke?.files_expired ?? 0,
    staff_notices_removed: broke?.staff_notices_removed ?? 0,
    deleted: { ...broke?.deleted },
    skipped: [],
    kept_back: {},
    papers_deleted: broke?.papers_deleted ?? 0,
    papers_without_record: 0,
    profiles_cleared: broke?.profiles_cleared ?? 0,
  };
}

async function saveRun(tx: RepositoryFactory, value: SweepResult): Promise<void> {
  const repo = tx.repo(C.systemSettings);
  const cur = await repo.findOne({ key: 'retention_sweep' });
  if (cur) await repo.update(cur.id, { value });
  else await repo.insert({ key: 'retention_sweep', value });
}

/** Delete rules of an older server get their starting day at the first clean-up here, which so takes nothing under them. */
async function startOldRules(tx: RepositoryFactory, now: Date): Promise<void> {
  const repo = tx.repo(C.systemSettings);
  const row = await repo.findOne({ key: 'retention' });
  if (!row) return;
  const value = withStarts(row.value as SavedRules, now);
  if (value) await repo.update(row.id, { value });
}

/**
 * The daily clean-up (Sprint 28; rewritten 26 Dec 2026).
 * - Generated files past `retention_until` (privacy exports, CSV exports) are soft-deleted; the hourly cleanup removes the bytes.
 * - Staff notices older than 90 days are removed (owner, 27 Nov 2026: a fixed period, not a Settings rule).
 * - A record type with a Delete rule that has started loses its finished records once their time is over (rules.ts
 *   `decide`), each with its chat and its uploads. Any other rule deletes nothing, and its records are not read. Audit
 *   entries are never deleted. A resident's profile goes only through a deletion request.
 * - Completed deletion requests that still had something kept are looked at again.
 * - Uploads whose record is gone already are found; the ones that certainly had to go with it are deleted.
 *
 * Rows are read in pages without the write lock. Every deletion is a short unit of its own that reads its rows and the
 * rule again, and saves the run's numbers with it: whatever breaks off, the numbers say what is gone.
 */
export async function retentionSweep(deps: Deps, opts: { batch?: number } = {}): Promise<SweepResult> {
  const { store, clock } = deps;
  const batch = opts.batch ?? BATCH;
  const now = clock.now();
  const at = now.toISOString();
  const last = await store.repo(C.systemSettings).findOne({ key: 'retention_sweep' });
  let result = goOn((last?.value as SweepResult | undefined) ?? null, now);

  type Work<R> = (tx: RepositoryFactory, r: SweepResult) => Promise<R>;
  const unit = async <R>(work: Work<R>): Promise<R> => {
    const done = await store.run(async (tx) => {
      const r = structuredClone(result);
      const answer = await work(tx, r);
      await saveRun(tx, r);
      return { r, answer };
    });
    result = done.r;
    return done.answer;
  };
  /** Repeats a unit that takes at most `batch` rows, until it finds fewer. */
  const untilDone = async (take: Work<number>): Promise<void> => {
    let taken = batch;
    while (taken === batch) taken = await unit(take);
  };
  /** Works through a list, a few items per unit. */
  const inUnits = async <T>(items: readonly T[], work: (some: T[]) => Work<void>): Promise<void> => {
    const size = Math.min(batch, UNIT);
    for (let i = 0; i < items.length; i += size) await unit(work(items.slice(i, i + size)));
  };

  await store.run(async (tx) => {
    await saveRun(tx, result); // on record from its start
    await startOldRules(tx, now);
  });

  await untilDone(async (tx, r) => {
    const files = await tx
      .repo(C.files)
      .find({ where: { deleted_at: null }, range: { field: 'retention_until', gte: '', lt: at }, limit: batch });
    for (const f of files) await tx.repo(C.files).update(f.id, { deleted_at: at });
    r.files_expired += files.length;
    return files.length;
  });
  const noticesBefore = new Date(now.getTime() - STAFF_NOTICE_KEEP_DAYS * DAY_MS).toISOString();
  await untilDone(async (tx, r) => {
    const notices = await tx.repo(C.staffNotices).find({ range: { field: 'created_at', lt: noticesBefore }, limit: batch });
    for (const n of notices) await tx.repo(C.staffNotices).delete(n.id);
    r.staff_notices_removed += notices.length;
    return notices.length;
  });

  for (const record of SWEPT_RECORDS) {
    const rule = await ruleNow(store, record, now);
    if (rule.action !== 'delete') {
      result.skipped.push(record);
      continue;
    }
    result.deleted[record] ??= 0;
    result.kept_back[record] = 0;
    for await (const { due, held } of scan(store, record, rule, now, batch)) {
      result.kept_back[record] = (result.kept_back[record] ?? 0) + held;
      await inUnits(due, (some) => async (tx, r) => {
        const ids = some.map((d) => d.id);
        // A rule that was changed meanwhile counts from here on; so does a record that was (an appeal, a refund).
        const gone = await stillDue(tx, record, ids, await ruleNow(tx, record, now), now);
        r.papers_deleted += (await removeRecords(tx, gone, at)).papers;
        r.deleted[record] = (r.deleted[record] ?? 0) + gone.length;
      });
    }
  }
  result.skipped.push('audit_log', 'resident_profiles');

  for (const id of await store.read((tx) => unfinishedErasures(tx, now)))
    await unit(async (tx, r) => {
      if (await finishErasure(tx, id, now)) r.profiles_cleared++;
    });

  const lost = await store.read((tx) => lostPapers(tx));
  const certain = await store.read((tx) => goneForSure(tx, lost, now));
  await inUnits(certain, (some) => async (tx, r) => {
    const ids = some.map((f) => f.id);
    r.papers_deleted += await releaseFiles(tx, ids, at);
  });
  await unit(async (tx, r) => {
    r.papers_without_record = lost.length - certain.length;
    r.finished = true;
    // One line in the audit log for a night in which something went, with the counts only; none for the other nights.
    const deleted = Object.fromEntries(Object.entries(r.deleted).filter(([, n]) => n > 0));
    if (r.files_expired || r.staff_notices_removed || r.papers_deleted || r.profiles_cleared || Object.keys(deleted).length)
      await appendSystemAudit(tx, {
        action: 'retention.sweep',
        entity: 'retention_sweep',
        entity_id: null,
        after: {
          files_expired: r.files_expired,
          staff_notices_removed: r.staff_notices_removed,
          deleted,
          papers_deleted: r.papers_deleted,
          profiles_cleared: r.profiles_cleared,
        },
      });
  });
  return result;
}

/** The record types a lost upload can have belonged to. */
const BELONGED_TO: Record<string, readonly string[]> = {
  request: ['document_requests', 'assistance_applications'],
  request_chat: ['document_requests', 'assistance_applications'],
  verification_submission: ['verification_documents'],
  incident: ['incident_reports'],
};

/**
 * The lost uploads that had to go with their record: the resident's deletion request was completed, or the Delete rule of
 * that record type is over even counted from the day they were sent. Any other one is only counted.
 */
async function goneForSure(tx: RepositoryFactory, lost: readonly LostPaper[], now: Date): Promise<LostPaper[]> {
  if (!lost.length) return [];
  const rules = await savedRules(tx);
  const erased = await erasedPeople(tx, [...new Set(lost.map((f) => f.subject_user_id ?? f.owner_user_id))]);
  return lost.filter(
    (f) =>
      erased.has(f.subject_user_id ?? f.owner_user_id) ||
      BELONGED_TO[f.attached_to!.entity]!.every((k) => periodOver(ruleState(rules, k, now).counts, f.created_at, now).over),
  );
}
