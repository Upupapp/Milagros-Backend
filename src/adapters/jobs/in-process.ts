import { C, type JobRow } from '../../data/collections.ts';
import type { Clock } from '../../ports/clock.ts';
import type { EnqueueOptions, JobHandler, JobQueue, RecurringOptions } from '../../ports/jobs.ts';
import { UniqueViolationError, VersionConflictError, type DataStore } from '../../ports/repository.ts';

/**
 * Retries back off 1 s, 2 s, 4 s … per attempt, up to max_attempts (default 5); then the job is "dead" (kept, with
 * `last_error`, as the dead-letter record; `npm run jobs:status` lists them).
 *
 * Each job is claimed before it runs: a version-checked update to `running` inside a unit of work, so when several API
 * instances share one database only one of them runs it. While running, `run_at` holds the claim's lease deadline;
 * a job still `running` after its lease (its worker died) is claimed again, and that lost run counts as a failed
 * attempt, so a job that kills its worker every time ends up dead instead of looping. The outcome is written only if
 * the claim still holds (version check), so a run that outlived its lease never overwrites the newer claim's result.
 * Handlers stay idempotent anyway: a run that outlives its lease can overlap the reclaimed one.
 */
export const JOB_LEASE_MS = 10 * 60_000;

/** `last_error` of a run whose worker stopped before recording an outcome. */
export const LEASE_EXPIRED_ERROR = 'lease expired: the worker stopped during the job';

/** `last_error` of a run given back at shutdown before it finished (not counted as an attempt). */
export const RELEASED_ERROR = 'released at shutdown before it finished; not counted as an attempt';

type Claim = { job: JobRow } | { dead: JobRow } | null;

interface Recurring {
  name: string;
  intervalMs: number;
  payload: Record<string, unknown>;
  offsetMs: number;
  next: number;
}
/** The interval that `at` is in: the unique key of a recurring job's run, so it never runs twice for one interval. */
const slotAt = (r: Pick<Recurring, 'intervalMs' | 'offsetMs'>, at: number) => Math.floor((at + r.offsetMs) / r.intervalMs);
const nextSlotStart = (r: Recurring, at: number) => (slotAt(r, at) + 1) * r.intervalMs - r.offsetMs;

export class InProcessJobQueue implements JobQueue {
  private readonly handlers = new Map<string, JobHandler>();
  private readonly recurring: Recurring[] = [];
  private running: Promise<number> | null = null;
  /** The claimed job this worker is running, if any. */
  private current: JobRow | null = null;

  constructor(
    private readonly store: DataStore,
    private readonly clock: Clock,
    private readonly log: { error: (o: object, m: string) => void } = { error: () => {} },
  ) {}

  register(name: string, handler: JobHandler): void {
    this.handlers.set(name, handler);
  }

  async enqueue(name: string, payload: Record<string, unknown>, opts: EnqueueOptions = {}): Promise<JobRow | null> {
    const repo = (opts.tx ?? this.store).repo(C.jobs);
    if (opts.key && (await repo.findOne({ key: opts.key }))) return null;
    try {
      return await repo.insert({
        name,
        payload,
        run_at: (opts.runAt ?? this.clock.now()).toISOString(),
        status: 'pending',
        attempts: 0,
        max_attempts: opts.maxAttempts ?? 5,
        last_error: null,
        key: opts.key ?? null,
        finished_at: null,
      });
    } catch (err) {
      if (err instanceof UniqueViolationError) return null;
      throw err;
    }
  }

  unfinished(name: string): Promise<JobRow[]> {
    return this.store.repo(C.jobs).find({ where: { name }, in: { status: ['pending', 'running'] } });
  }

  every(name: string, intervalMs: number, payload: Record<string, unknown> = {}, opts: RecurringOptions = {}): void {
    const now = this.clock.now().getTime();
    this.recurring.push({ name, intervalMs, payload, offsetMs: opts.offsetMs ?? 0, next: opts.atStart ? now : now + intervalMs });
  }

  /** Serialised: concurrent callers share the same pass. */
  runDue(opts: { shouldStop?: () => boolean } = {}): Promise<number> {
    if (this.running) return this.running;
    this.running = this.pass(opts.shouldStop ?? (() => false)).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async pass(shouldStop: () => boolean): Promise<number> {
    const now = this.clock.now();
    for (const r of this.recurring) {
      // The clock moved back (dev time travel reset): re-align to the next slot from now.
      if (r.next - now.getTime() > r.intervalMs) r.next = nextSlotStart(r, now.getTime());
      if (now.getTime() >= r.next) {
        await this.enqueue(r.name, r.payload, { key: `${r.name}@${slotAt(r, now.getTime())}` });
        r.next = nextSlotStart(r, now.getTime());
      }
    }
    const jobs = this.store.repo(C.jobs);
    // Pending jobs that are due, and running jobs whose lease ran out (their worker stopped mid-job).
    const due = (await jobs.find({ in: { status: ['pending', 'running'] } }))
      .filter((j) => j.run_at <= now.toISOString())
      .sort((a, b) => (a.run_at === b.run_at ? a.created_at.localeCompare(b.created_at) : a.run_at.localeCompare(b.run_at)));
    let ran = 0;
    for (const candidate of due) {
      if (shouldStop()) break; // shutdown: claim nothing more; unclaimed jobs stay pending with no attempt counted
      const handler = this.handlers.get(candidate.name);
      if (!handler) continue;
      const claim = await this.claim(candidate.id);
      if (!claim) continue; // another instance claimed it first, or it changed meanwhile
      if ('dead' in claim) {
        const d = claim.dead;
        this.log.error({ job: d.name, id: d.id, attempt: d.attempts, err: LEASE_EXPIRED_ERROR }, 'job failed permanently');
        continue;
      }
      const { job } = claim;
      const attempt = job.attempts + 1;
      let outcome: Partial<JobRow>;
      this.current = job;
      try {
        await handler(job.payload, job);
        outcome = { status: 'done', attempts: attempt, finished_at: this.clock.now().toISOString(), last_error: null };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const dead = attempt >= job.max_attempts;
        this.log.error({ job: job.name, id: job.id, attempt, err: message }, dead ? 'job failed permanently' : 'job failed; will retry');
        outcome = {
          status: dead ? 'dead' : 'pending',
          attempts: attempt,
          last_error: message.slice(0, 500),
          run_at: new Date(this.clock.now().getTime() + 1000 * 2 ** (attempt - 1)).toISOString(),
          finished_at: dead ? this.clock.now().toISOString() : null,
        };
      }
      this.current = null;
      await this.record(job, outcome);
      ran++;
    }
    return ran;
  }

  /**
   * Gives the running job back to the queue, only while this worker's claim on it still holds and its handler has not
   * returned: the row must still be `running` at the claimed version (no outcome recorded, not reclaimed). A handler
   * that returns while the release is being written still has its outcome recorded over the release (`record`), so a
   * job that finished is never run again because of a shutdown.
   */
  async release(): Promise<boolean> {
    const job = this.current;
    if (!job) return false;
    const released = await this.store.run(async (tx) => {
      const jobs = tx.repo(C.jobs);
      const row = await jobs.get(job.id);
      if (this.current !== job || row?.status !== 'running' || row.version !== job.version) return false; // it finished, or was reclaimed
      try {
        await jobs.update(job.id, { status: 'pending', run_at: this.clock.now().toISOString(), last_error: RELEASED_ERROR }, job.version);
        return true;
      } catch (err) {
        if (err instanceof VersionConflictError) return false;
        throw err;
      }
    });
    if (released)
      this.log.error(
        { job: job.name, id: job.id, attempt: job.attempts + 1 },
        'job released at shutdown before it finished; it runs again (attempt not counted)',
      );
    return released;
  }

  /**
   * Writes a run's outcome if this worker's claim still holds. If this worker released the job at shutdown while the
   * handler was finishing (the row is exactly that release: one version on, pending, `RELEASED_ERROR`), the outcome is
   * written over the release. Otherwise the job was reclaimed after its lease and the newer claim owns it.
   */
  private async record(job: JobRow, outcome: Partial<JobRow>): Promise<void> {
    const jobs = this.store.repo(C.jobs);
    try {
      await jobs.update(job.id, outcome, job.version);
      return;
    } catch (err) {
      if (!(err instanceof VersionConflictError)) throw err;
    }
    const row = await jobs.get(job.id);
    if (row && row.status === 'pending' && row.last_error === RELEASED_ERROR && row.version === job.version + 1) {
      try {
        await jobs.update(job.id, outcome, row.version);
        this.log.error(
          { job: job.name, id: job.id, outcome: outcome.status },
          'job finished after it was released at shutdown; its outcome is recorded over the release',
        );
        return;
      } catch (err) {
        if (!(err instanceof VersionConflictError)) throw err;
      }
    }
    this.log.error(
      { job: job.name, id: job.id, outcome: outcome.status },
      'job outlived its lease and was reclaimed; outcome not recorded',
    );
  }

  /**
   * Marks a due job `running` with a lease, if it is still due; null when someone else got it first. A job found
   * `running` past its lease lost its worker mid-run: that counts as a failed attempt, and the last one makes it dead.
   */
  private claim(id: string): Promise<Claim> {
    return this.store.run(async (tx): Promise<Claim> => {
      const jobs = tx.repo(C.jobs);
      const now = this.clock.now();
      const cur = await jobs.get(id);
      if (!cur || (cur.status !== 'pending' && cur.status !== 'running') || cur.run_at > now.toISOString()) return null;
      const lost = cur.status === 'running';
      const attempts = lost ? cur.attempts + 1 : cur.attempts;
      try {
        if (lost && attempts >= cur.max_attempts) {
          return {
            dead: await jobs.update(
              id,
              { status: 'dead', attempts, last_error: LEASE_EXPIRED_ERROR, finished_at: now.toISOString() },
              cur.version,
            ),
          };
        }
        const lease = new Date(now.getTime() + JOB_LEASE_MS).toISOString();
        return {
          job: await jobs.update(
            id,
            { status: 'running', run_at: lease, ...(lost ? { attempts, last_error: LEASE_EXPIRED_ERROR } : {}) },
            cur.version,
          ),
        };
      } catch (err) {
        if (err instanceof VersionConflictError) return null;
        throw err;
      }
    });
  }
}
