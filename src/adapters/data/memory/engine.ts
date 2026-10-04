import { AsyncLocalStorage } from 'node:async_hooks';
import type { Clock } from '../../../ports/clock.ts';
import type { IdGen } from '../../../ports/idgen.ts';
import {
  NotFoundError,
  UniqueViolationError,
  VersionConflictError,
  type CollectionSpec,
  type DataStore,
  type ListQuery,
  type NewRow,
  type Page,
  type Patch,
  type Repository,
  type RepositoryFactory,
  type Row,
} from '../../../ports/repository.ts';

type Coll = Map<string, Row>;

/** Serialises writers: one unit of work at a time (the "single-writer lock" of the plan). */
class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  lock<R>(fn: () => Promise<R>): Promise<R> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => undefined);
    return run;
  }
}

/** Copy-on-write view of the committed state for one unit of work. */
class Tx {
  readonly working = new Map<string, Coll>();
  readonly factory: RepositoryFactory;
  constructor(private readonly engine: MemoryEngine) {
    this.factory = { repo: (spec) => engine.repo(spec) };
  }
  coll(name: string): Coll {
    let c = this.working.get(name);
    if (!c) {
      c = new Map(this.engine.committedColl(name));
      this.working.set(name, c);
    }
    return c;
  }
}

const clone = <T>(v: T): T => structuredClone(v);
const MAX_LIMIT = 500;

/**
 * In-memory data store: the reference implementation of the repository contract. Writes are serialised and
 * applied to a copy-on-write working set that is swapped in only when the unit of work succeeds.
 * Subclasses (the file adapter) persist the changed collections before the swap.
 */
export class MemoryEngine implements DataStore {
  readonly kind: 'memory' | 'file' = 'memory';
  protected committed = new Map<string, Coll>();
  private readonly mutex = new Mutex();
  private readonly als = new AsyncLocalStorage<Tx>();
  private readonly specs = new Map<string, CollectionSpec<Row>>();
  private closed = false;

  constructor(
    readonly clock: Clock,
    readonly ids: IdGen,
  ) {}

  committedColl(name: string): Coll {
    return this.committed.get(name) ?? new Map();
  }

  currentTx(): Tx | undefined {
    return this.als.getStore();
  }

  specOf(name: string): CollectionSpec<Row> | undefined {
    return this.specs.get(name);
  }

  repo<T extends Row>(spec: CollectionSpec<T>): Repository<T> {
    this.specs.set(spec.name, spec as unknown as CollectionSpec<Row>);
    return new EngineRepository<T>(this, spec);
  }

  async run<R>(fn: (tx: RepositoryFactory) => Promise<R>): Promise<R> {
    this.assertOpen();
    const current = this.als.getStore();
    if (current) return fn(current.factory); // nested: join the outer unit of work
    return this.mutex.lock(async () => {
      const tx = new Tx(this);
      const result = await this.als.run(tx, () => fn(tx.factory));
      if (tx.working.size > 0) {
        await this.persist(tx.working);
        for (const [name, coll] of tx.working) this.committed.set(name, coll);
      }
      return result;
    });
  }

  /** Hook for durable adapters; called with the full new state of each changed collection, before the swap. */
  protected async persist(_changed: Map<string, Coll>): Promise<void> {}

  async ready(): Promise<boolean> {
    return !this.closed;
  }

  async clear(): Promise<void> {
    await this.run(async () => {
      const tx = this.currentTx()!;
      for (const name of new Set([...this.committed.keys(), ...this.specs.keys()])) tx.coll(name).clear();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  protected assertOpen(): void {
    if (this.closed) throw new Error('data store is closed');
  }
}

class EngineRepository<T extends Row> implements Repository<T> {
  constructor(
    private readonly engine: MemoryEngine,
    private readonly spec: CollectionSpec<T>,
  ) {}

  private read(): Map<string, T> {
    const tx = this.engine.currentTx();
    return (tx ? tx.coll(this.spec.name) : this.engine.committedColl(this.spec.name)) as Map<string, T>;
  }

  private write<R>(fn: (coll: Map<string, T>) => R): Promise<R> {
    return this.engine.run(async () => fn(this.engine.currentTx()!.coll(this.spec.name) as Map<string, T>));
  }

  async get(id: string): Promise<T | null> {
    const row = this.read().get(id);
    return row ? clone(row) : null;
  }

  async require(id: string): Promise<T> {
    const row = await this.get(id);
    if (!row) throw new NotFoundError(this.spec.name, id);
    return row;
  }

  async findOne(where: Partial<T>): Promise<T | null> {
    for (const row of this.read().values()) if (matches(row, where)) return clone(row);
    return null;
  }

  async all(where: Partial<T> = {}): Promise<T[]> {
    return sorted([...this.read().values()].filter((r) => matches(r, where))).map(clone);
  }

  async count(where: Partial<T> = {}): Promise<number> {
    let n = 0;
    for (const row of this.read().values()) if (matches(row, where)) n++;
    return n;
  }

  async list(query: ListQuery<T> = {}): Promise<Page<T>> {
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), MAX_LIMIT);
    let rows = sorted([...this.read().values()].filter((r) => matches(r, query.where ?? {})));
    if (query.cursor) {
      const after = decodeCursor(query.cursor);
      rows = rows.filter((r) => compareKey(r, after) > 0);
    }
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return { items: items.map(clone), next_cursor: rows.length > limit && last ? encodeCursor(last) : null };
  }

  insert(data: NewRow<T>): Promise<T> {
    return this.write((coll) => {
      const now = this.engine.clock.now().toISOString();
      const id = data.id ?? this.engine.ids.uuid();
      if (coll.has(id)) throw new UniqueViolationError(this.spec.name, ['id']);
      const row = { ...clone(data), id, version: 1, created_at: now, updated_at: now } as T;
      this.checkUnique(coll, row);
      coll.set(id, row);
      return clone(row);
    });
  }

  update(id: string, patch: Patch<T>, expectedVersion?: number): Promise<T> {
    return this.write((coll) => {
      const current = coll.get(id);
      if (!current) throw new NotFoundError(this.spec.name, id);
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new VersionConflictError(this.spec.name, id, expectedVersion, current.version);
      }
      const { id: _i, version: _v, created_at: _c, updated_at: _u, ...rest } = clone(patch) as Partial<Row>;
      const row = { ...current, ...rest, id, version: current.version + 1, updated_at: this.engine.clock.now().toISOString() } as T;
      this.checkUnique(coll, row);
      coll.set(id, row);
      return clone(row);
    });
  }

  delete(id: string, expectedVersion?: number): Promise<void> {
    return this.write((coll) => {
      const current = coll.get(id);
      if (!current) throw new NotFoundError(this.spec.name, id);
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new VersionConflictError(this.spec.name, id, expectedVersion, current.version);
      }
      coll.delete(id);
    });
  }

  /** SQL semantics: a unique key containing a null/undefined value never collides. */
  private checkUnique(coll: Map<string, T>, row: T): void {
    for (const fields of this.spec.unique ?? []) {
      const values = fields.map((f) => row[f]);
      if (values.some((v) => v === null || v === undefined)) continue;
      for (const other of coll.values()) {
        if (other.id !== row.id && fields.every((f, i) => isEqual(other[f], values[i]))) {
          throw new UniqueViolationError(this.spec.name, fields);
        }
      }
    }
  }
}

function matches<T>(row: T, where: Partial<T>): boolean {
  for (const [k, v] of Object.entries(where)) {
    if (v === undefined) continue;
    if (!isEqual((row as Record<string, unknown>)[k], v)) return false;
  }
  return true;
}

function isEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

type CursorKey = { c: string; i: string };
function compareKey(r: Row, k: CursorKey): number {
  return r.created_at < k.c ? -1 : r.created_at > k.c ? 1 : r.id < k.i ? -1 : r.id > k.i ? 1 : 0;
}
function sorted<T extends Row>(rows: T[]): T[] {
  return rows.sort((a, b) => compareKey(a, { c: b.created_at, i: b.id }));
}
function encodeCursor(r: Row): string {
  return Buffer.from(JSON.stringify({ c: r.created_at, i: r.id })).toString('base64url');
}
export class InvalidCursorError extends Error {}
function decodeCursor(cursor: string): CursorKey {
  try {
    const k = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as CursorKey;
    if (typeof k.c !== 'string' || typeof k.i !== 'string') throw new Error('shape');
    return k;
  } catch {
    throw new InvalidCursorError('invalid cursor');
  }
}
