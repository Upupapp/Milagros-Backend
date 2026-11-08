import { C, type JobRow } from '../../data/collections.ts';
import type { Clock } from '../../ports/clock.ts';
import type { EnqueueOptions, JobHandler, JobQueue } from '../../ports/jobs.ts';
import { UniqueViolationError, VersionConflictError, type DataStore } from '../../ports/repository.ts';

/**
 * Retries back off 1 s, 2 s, 4 s … per attempt, up to max_attempts (default 5); then the job is "dead".
 *
 * Each job is claimed before it runs: a version-checked update to `running` inside a unit of work, so when several API
 * instances share one database only one of them runs it. While running, `run_at` holds the claim's lease deadline;
 * a job still `running` after its lease (its worker died) is claimed again. Handlers stay idempotent anyway.
 */
export const JOB_LEASE_MS = 10 * 60_000;

export class InProcessJobQueue implements JobQueue {
  private readonly handlers = new Map<string, JobHandler>();
  private readonly recurring: Array<{ name: string; intervalMs: number; payload: Record<string, unknown>; next: number }> = [];
  private running: Promise<number> | null = null;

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
        name, payload, run_at: (opts.runAt ?? this.clock.now()).toISOString(), status: 'pending', attempts: 0,
        max_attempts: opts.maxAttempts ?? 5, last_error: null, key: opts.key ?? null, finished_at: null,
      });
    } catch (err) {
      if (err instanceof UniqueViolationError) return null;
      throw err;
    }
  }

  every(name: string, intervalMs: number, payload: Record<string, unknown> = {}): void {
    this.recurring.push({ name, intervalMs, payload, next: this.clock.now().getTime() + intervalMs });
  }

  /** Serialised: concurrent callers share the same pass. */
  runDue(): Promise<number> {
    if (this.running) return this.running;
    this.running = this.pass().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async pass(): Promise<number> {
    const now = this.clock.now();
    for (const r of this.recurring) {
      // The clock moved back (dev time travel reset): re-align to the next slot from now.
      if (r.next - now.getTime() > r.intervalMs) r.next = (Math.floor(now.getTime() / r.intervalMs) + 1) * r.intervalMs;
      if (now.getTime() >= r.next) {
        const slot = Math.floor(now.getTime() / r.intervalMs);
        await this.enqueue(r.name, r.payload, { key: `${r.name}@${slot}` });
        r.next = (slot + 1) * r.intervalMs;
      }
    }
    const jobs = this.store.repo(C.jobs);
    // Pending jobs that are due, and running jobs whose lease ran out (their worker stopped mid-job).
    const due = (await jobs.find({ in: { status: ['pending', 'running'] } }))
      .filter((j) => j.run_at <= now.toISOString())
      .sort((a, b) => (a.run_at === b.run_at ? a.created_at.localeCompare(b.created_at) : a.run_at.localeCompare(b.run_at)));
    let ran = 0;
    for (const candidate of due) {
      const handler = this.handlers.get(candidate.name);
      if (!handler) continue;
      const job = await this.claim(candidate.id);
      if (!job) continue; // another instance claimed it first, or it changed meanwhile
      const attempt = job.attempts + 1;
      try {
        await handler(job.payload, job);
        await jobs.update(job.id, { status: 'done', attempts: attempt, finished_at: this.clock.now().toISOString(), last_error: null });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const dead = attempt >= job.max_attempts;
        this.log.error({ job: job.name, id: job.id, attempt, err: message }, dead ? 'job failed permanently' : 'job failed; will retry');
        await jobs.update(job.id, {
          status: dead ? 'dead' : 'pending', attempts: attempt, last_error: message.slice(0, 500),
          run_at: new Date(this.clock.now().getTime() + 1000 * 2 ** (attempt - 1)).toISOString(),
          finished_at: dead ? this.clock.now().toISOString() : null,
        });
      }
      ran++;
    }
    return ran;
  }

  /** Marks a due job `running` with a lease, if it is still due; null when someone else got it first. */
  private claim(id: string): Promise<JobRow | null> {
    return this.store.run(async (tx) => {
      const jobs = tx.repo(C.jobs);
      const now = this.clock.now();
      const cur = await jobs.get(id);
      if (!cur || (cur.status !== 'pending' && cur.status !== 'running') || cur.run_at > now.toISOString()) return null;
      try {
        return await jobs.update(id, { status: 'running', run_at: new Date(now.getTime() + JOB_LEASE_MS).toISOString() }, cur.version);
      } catch (err) {
        if (err instanceof VersionConflictError) return null;
        throw err;
      }
    });
  }
}
