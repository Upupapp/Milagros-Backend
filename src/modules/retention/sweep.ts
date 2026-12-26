import { performance } from 'node:perf_hooks';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { Deps } from '../../container.ts';
import { C } from '../../data/collections.ts';
import { DAY_MS, manilaDate } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { appendSystemAudit } from '../audit/audit.ts';
import { STAFF_NOTICE_KEEP_DAYS } from '../staff-notices/service.ts';
import { erasedPeople, erasureChanged, finishErasure, unfinishedErasures } from '../support/erasure.ts';
import { queueRuleNotices } from './notices.ts';
import { lostPapers, releaseFiles, type LostPaper } from './papers.ts';
import { removeRecords, ruleNow, savedRules, scan, stillDue, SWEPT_RECORDS, type ScanPlace } from './records.ts';
import { periodOver, ruleState, withStarts, type SweptRecord } from './rules.ts';

export interface SweepResult {
  at: string;
  /** False while it runs and when it broke off. The next run of that day goes on and adds to these numbers. */
  finished: boolean;
  files_expired: number;
  /** Owner, 27 Nov 2026: staff notices past 90 days removed by this run (a fixed period, not a Settings rule). */
  staff_notices_removed: number;
  deleted: Record<string, number>;
  skipped: string[];
  /** Old enough, but staying for a while: an appeal is still possible, money is owed back or not matched, or a payment is kept. */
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

export const SWEEP_JOB = 'retention.sweep';
/**
 * One queue does all background work, one job at a time, so phone messages wait for the clean-up. It works this long at a
 * stretch at most, and goes on after the pause: whatever was queued meanwhile, and in the pause, goes out first.
 */
export const SWEEP_STRETCH_MS = 20_000;
const PAUSE_MS = 5_000;

/** Where a run that let others go first goes on: the payload of the job for its next part. */
export interface SweepPart {
  /** The day in Manila it belongs to. The next day has a run of its own. */
  day: string;
  part: number;
  step: number;
  /** Where in the records of this step it was. */
  place: ScanPlace | null;
  skipped: string[];
  kept_back: Record<string, number>;
}
/** The time is up: thrown between two units, caught by the run itself. */
class LetOthersFirst extends Error {}

/** A run that broke off or let others go first is taken up again the same day, with the numbers it had. */
function goOn(last: SweepResult | null, now: Date, from: SweepPart | null): SweepResult {
  const broke = last?.finished === false && manilaDate(new Date(last.at)) === manilaDate(now) ? last : null;
  return {
    at: now.toISOString(),
    finished: false,
    files_expired: broke?.files_expired ?? 0,
    staff_notices_removed: broke?.staff_notices_removed ?? 0,
    deleted: { ...broke?.deleted },
    skipped: [...(from?.skipped ?? [])],
    kept_back: { ...from?.kept_back },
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
  const value = withStarts(await savedRules(tx), now);
  if (value) await repo.update((await repo.findOne({ key: 'retention' }))!.id, { value });
}

/**
 * One line in the audit log for a night in which something went, also when the run never finished: how many of what, for
 * how long that kind is kept and since when that counts. No names, and no line for the other nights.
 */
async function noteInAuditLog(tx: RepositoryFactory, r: SweepResult, now: Date): Promise<void> {
  const deleted = Object.fromEntries(Object.entries(r.deleted).filter(([, n]) => n > 0));
  const kinds = Object.keys(deleted);
  if (!(r.files_expired || r.staff_notices_removed || r.papers_deleted || r.profiles_cleared || kinds.length)) return;
  const saved = await savedRules(tx);
  const rules = kinds.map((k) => [k, ruleState(saved, k, now)] as const);
  await appendSystemAudit(tx, {
    action: SWEEP_JOB,
    entity: 'retention_sweep',
    entity_id: null,
    after: {
      finished: r.finished,
      files_expired: r.files_expired,
      staff_notices_removed: r.staff_notices_removed,
      deleted,
      rules: Object.fromEntries(rules.map(([k, { counts, since }]) => [k, { keep_days: counts.keep_days, since }])),
      papers_deleted: r.papers_deleted,
      profiles_cleared: r.profiles_cleared,
    },
  });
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
 * rule again, and saves the run's numbers with it: whatever breaks off, the numbers say what is gone. With `stretch_ms`
 * the run stops after that time and puts the job for the rest in the queue.
 */
export async function retentionSweep(
  deps: Deps,
  opts: { batch?: number; stretch_ms?: number; from?: SweepPart | null } = {},
): Promise<SweepResult> {
  const { store, clock, jobs } = deps;
  const batch = opts.batch ?? BATCH;
  const now = clock.now();
  const at = now.toISOString();
  const last = ((await store.repo(C.systemSettings).findOne({ key: 'retention_sweep' }))?.value as SweepResult | undefined) ?? null;
  const from = opts.from ?? null;
  // The rest of a day that is done already, or that is over: today's own run looks at everything anyway.
  if (from && last && (last.finished || from.day !== manilaDate(now))) return last;
  let result = goOn(last, now, from);
  let step = from?.step ?? 0;
  let place = from?.place ?? null;
  const began = performance.now();

  /** Between two units: the server answers others, and once the time is up the rest is for later. */
  const pause = async (): Promise<void> => {
    await nextTurn();
    if (performance.now() - began >= (opts.stretch_ms ?? Infinity)) throw new LetOthersFirst();
  };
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
    while ((await unit(take)) === batch) await pause();
  };
  /** Works through a list, a few items per unit. */
  const inUnits = async <T>(items: readonly T[], size: number, work: (some: T[]) => Work<void>): Promise<void> => {
    for (let i = 0; i < items.length; i += size) {
      if (i) await pause();
      await unit(work(items.slice(i, i + size)));
    }
  };
  const few = Math.min(batch, UNIT);

  const expireFiles = () =>
    untilDone(async (tx, r) => {
      const files = await tx
        .repo(C.files)
        .find({ where: { deleted_at: null }, range: { field: 'retention_until', gte: '', lt: at }, limit: batch });
      for (const f of files) await tx.repo(C.files).update(f.id, { deleted_at: at });
      r.files_expired += files.length;
      return files.length;
    });
  const noticesBefore = new Date(now.getTime() - STAFF_NOTICE_KEEP_DAYS * DAY_MS).toISOString();
  const removeNotices = () =>
    untilDone(async (tx, r) => {
      const notices = await tx.repo(C.staffNotices).find({ range: { field: 'created_at', lt: noticesBefore }, limit: batch });
      for (const n of notices) await tx.repo(C.staffNotices).delete(n.id);
      r.staff_notices_removed += notices.length;
      return notices.length;
    });
  const takeRecords = async (record: SweptRecord) => {
    const rule = await ruleNow(store, record, now);
    if (rule.action !== 'delete') {
      result.skipped.push(record);
      return;
    }
    result.deleted[record] ??= 0;
    result.kept_back[record] ??= 0;
    let first = true;
    for await (const page of scan(store, record, rule, now, batch, place)) {
      if (!first) await pause();
      first = false;
      await inUnits(page.due, few, (some) => async (tx, r) => {
        const ids = some.map((d) => d.id);
        // A rule that was changed meanwhile counts from here on; so does a record that was (an appeal, a refund).
        const gone = await stillDue(tx, record, ids, await ruleNow(tx, record, now), now);
        const { papers, payments } = await removeRecords(tx, gone, at, true);
        r.papers_deleted += papers;
        r.deleted[record] = (r.deleted[record] ?? 0) + gone.length;
        if (payments) r.deleted['payments'] = (r.deleted['payments'] ?? 0) + payments;
      });
      // Counted once the page is done, with the place: a run that goes on from here counts nothing twice.
      result.kept_back[record] = (result.kept_back[record] ?? 0) + page.held;
      place = page.next;
    }
  };
  const lookAtErasures = async () => {
    for (const id of await unfinishedErasures(store)) {
      if (place?.cursor && id <= place.cursor) continue; // the part before this one looked at it
      if (await store.read((tx) => erasureChanged(tx, id, now)))
        await unit(async (tx, r) => {
          if (await finishErasure(tx, id, now)) r.profiles_cleared++;
        });
      place = { read: 0, cursor: id };
      await pause();
    }
  };
  const releaseLost = async () => {
    const lost = await store.read((tx) => lostPapers(tx));
    const certain = await store.read((tx) => goneForSure(tx, lost, now));
    await inUnits(certain, few, (some) => async (tx, r) => {
      const ids = some.map((f) => f.id);
      r.papers_deleted += await releaseFiles(tx, ids, at);
    });
    await unit(async (tx, r) => {
      r.papers_without_record = lost.length - certain.length;
      r.finished = true;
      r.skipped.push('audit_log', 'resident_profiles');
      await noteInAuditLog(tx, r, now);
    });
  };
  const steps = [expireFiles, removeNotices, ...SWEPT_RECORDS.map((k) => () => takeRecords(k)), lookAtErasures, releaseLost];

  await store.run(async (tx) => {
    // A run that never finished its day still says what it took.
    if (last?.finished === false && manilaDate(new Date(last.at)) !== manilaDate(now)) await noteInAuditLog(tx, last, now);
    await saveRun(tx, result); // on record from its start
    await startOldRules(tx, now);
    await queueRuleNotices(jobs, tx, await savedRules(tx), now);
  });
  try {
    while (step < steps.length) {
      await steps[step]!();
      step++;
      place = null;
      if (step < steps.length) await pause();
    }
  } catch (err) {
    if (!(err instanceof LetOthersFirst)) throw err;
    const { skipped, kept_back } = result;
    const next: SweepPart = { day: manilaDate(now), part: (from?.part ?? 1) + 1, step, place, skipped, kept_back };
    await store.run(async (tx) => {
      await saveRun(tx, result);
      const runAt = new Date(clock.now().getTime() + PAUSE_MS);
      await jobs.enqueue(SWEEP_JOB, { from: next }, { tx, runAt, key: `${SWEEP_JOB}@${next.day}#${next.part}` });
    });
  }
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
