import type { Clock } from '../../ports/clock.ts';
import type { JobQueue } from '../../ports/jobs.ts';
import type { EventBus } from './bus.ts';

/**
 * Drives the outbox and the job queue. Tests and /dev routes call `drain()` for a deterministic run; the dev
 * server also calls `start()` (a timer, plus a nudge after every response).
 */
export class Background {
  private timer: NodeJS.Timeout | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  /** Set while stop() waits: the drain finishes the job it is running and claims nothing more. */
  private stopping = false;

  constructor(
    private readonly events: EventBus,
    private readonly jobs: JobQueue,
    private readonly clock: Clock,
    private readonly log: { error: (o: object, m: string) => void } = { error: () => {} },
    private readonly disabled = false,
  ) {}

  /** Dispatches events and runs due jobs until nothing is left (bounded). Serialised. */
  drain(): Promise<{ events: number; jobs: number }> {
    if (this.disabled) return Promise.reject(new Error('Recovery background execution disabled'));
    const run = this.chain.then(async () => {
      let events = 0;
      let jobs = 0;
      const shouldStop = () => this.stopping;
      for (let i = 0; i < 25 && !this.stopping; i++) {
        const e = await this.events.dispatch(this.clock.now(), shouldStop);
        const j = await this.jobs.runDue({ shouldStop });
        events += e;
        jobs += j;
        if (e === 0 && j === 0) break;
      }
      return { events, jobs };
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  nudge(): void {
    if (!this.timer) return;
    this.drain().catch((err: unknown) => this.log.error({ err }, 'background drain failed'));
  }

  start(intervalMs = 1000): void {
    if (this.disabled) throw new Error('Recovery background execution disabled');
    if (this.timer) return;
    this.timer = setInterval(() => this.nudge(), intervalMs);
    this.timer.unref();
  }

  /**
   * Stops the loop: the drain under way finishes the job it is running (its outcome is recorded) and claims nothing
   * more, so due jobs it had not started stay pending with no attempt counted. A later drain() (tests, /dev) runs again.
   */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stopping = true;
    try {
      await this.chain;
    } finally {
      this.stopping = false;
    }
  }

  /** Shutdown timed out: gives the running job back to the queue, not counted as an attempt (see JobQueue.release). */
  release(): Promise<boolean> {
    return this.jobs.release();
  }

  get running(): boolean {
    return this.timer !== null;
  }
}
