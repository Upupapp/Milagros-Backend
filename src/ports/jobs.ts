import type { JobRow } from '../data/collections.ts';
import type { RepositoryFactory } from './repository.ts';

export type JobHandler = (payload: Record<string, unknown>, job: JobRow) => Promise<void>;

export interface EnqueueOptions {
  runAt?: Date;
  /** Idempotency key; a second enqueue with the same key is ignored. */
  key?: string;
  maxAttempts?: number;
  /** Join the caller's unit of work (the job exists only if it commits). */
  tx?: RepositoryFactory;
}

/**
 * Background jobs. The in-process queue (jobs stored in the data store, so they survive a restart on the file
 * adapter) implements it now; Cloud Tasks / a worker replaces it in the infrastructure phase.
 */
export interface JobQueue {
  register(name: string, handler: JobHandler): void;
  enqueue(name: string, payload: Record<string, unknown>, opts?: EnqueueOptions): Promise<JobRow | null>;
  /** The jobs of this name that are still to run, or running (not the done or dead ones). */
  unfinished(name: string): Promise<JobRow[]>;
  /** Runs `name` every `intervalMs` (by the injected clock, so /dev/clock moves it too). */
  every(name: string, intervalMs: number, payload?: Record<string, unknown>): void;
  /**
   * Runs every job that is due now; returns how many ran. With `shouldStop`, checked before each job is claimed, the
   * pass ends after the job it is running (shutdown): due jobs it did not claim stay pending, with no attempt counted.
   */
  runDue(opts?: { shouldStop?: () => boolean }): Promise<number>;
  /**
   * Gives the job this worker is running back to the queue without counting an attempt (pending, due now), when the
   * process must exit before it finishes (shutdown timeout). False when nothing was running or it already finished.
   */
  release(): Promise<boolean>;
}
