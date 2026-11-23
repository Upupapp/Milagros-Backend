import { C, type OutboxEventRow } from '../../data/collections.ts';
import type { JobQueue } from '../../ports/jobs.ts';
import type { DataStore, RepositoryFactory } from '../../ports/repository.ts';

interface DomainEvent {
  type: string;
  entity: string;
  entity_id: string | null;
  payload?: Record<string, unknown>;
}

type EventHandler = (event: OutboxEventRow) => Promise<void>;

/**
 * Transactional outbox. `emit` writes the event in the caller's unit of work, so an event exists only if the change
 * committed (a failed unit of work sends nothing). `dispatch` fans each committed event out to one job per
 * subscribed handler (idempotent key event:handler), so a handler that fails is retried on its own.
 */
export class EventBus {
  private readonly subs = new Map<string, string[]>();

  constructor(
    private readonly store: DataStore,
    private readonly jobs: JobQueue,
  ) {}

  on(type: string, handlerName: string, handler: EventHandler): void {
    const job = `event:${handlerName}`;
    this.jobs.register(job, async (payload) => {
      const event = await this.store.repo(C.outboxEvents).get(String(payload['event_id']));
      if (event) await handler(event);
    });
    this.subs.set(type, [...(this.subs.get(type) ?? []), handlerName]);
  }

  async emit(
    tx: RepositoryFactory,
    e: DomainEvent,
    ctx: { actor_user_id?: string | null; request_id?: string | null } = {},
  ): Promise<OutboxEventRow> {
    return tx.repo(C.outboxEvents).insert({
      type: e.type,
      entity: e.entity,
      entity_id: e.entity_id,
      payload: e.payload ?? {},
      actor_user_id: ctx.actor_user_id ?? null,
      request_id: ctx.request_id ?? null,
      dispatched_at: null,
    });
  }

  /** Moves committed events to handler jobs. Returns how many events were dispatched. `shouldStop` ends it early (shutdown). */
  async dispatch(now: Date, shouldStop: () => boolean = () => false): Promise<number> {
    const pending = (await this.store.repo(C.outboxEvents).all({ dispatched_at: null })).sort(
      (a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
    );
    let n = 0;
    for (const ev of pending) {
      if (shouldStop()) break;
      n++;
      await this.store.run(async (tx) => {
        for (const h of this.subs.get(ev.type) ?? [])
          await this.jobs.enqueue(`event:${h}`, { event_id: ev.id }, { key: `${ev.id}:${h}`, tx });
        await tx.repo(C.outboxEvents).update(ev.id, { dispatched_at: now.toISOString() });
      });
    }
    return n;
  }
}
