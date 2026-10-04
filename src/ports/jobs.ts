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
  /** Runs `name` every `intervalMs` (by the injected clock, so /dev/clock moves it too). */
  every(name: string, intervalMs: number, payload?: Record<string, unknown>): void;
  /** Runs every job that is due now; returns how many ran. */
  runDue(): Promise<number>;
}
