import { AsyncLocalStorage } from 'node:async_hooks';
import type { Clock } from '../../../ports/clock.ts';
import type { IdGen } from '../../../ports/idgen.ts';
import {
  InvalidCursorError,
  NotFoundError,
  ReadOnlyUnitError,
  UniqueViolationError,
  VersionConflictError,
  cursorAfter,
  type CollectionSpec,
  type DataStore,
  type CountField,
  type FindQuery,
  type InsertOptions,
  type ListQuery,
  type NewRow,
  type Page,
  type Patch,
  type Repository,
  type RepositoryFactory,
  type Row,
} from '../../../ports/repository.ts';

const clone = <T>(v: T): T => structuredClone(v);
const MAX_LIMIT = 500;
/** Actual transaction changes and committed bases, captured under the existing write mutex. */
export type CommitChanges = Map<string, Map<string, { before: Row | null; after: Row | null }>>;

// ---------------------------------------------------------------- keys and ordering

/** Stable equality key for one value (same semantics as `isEqual`: objects compare by JSON). */
function vk(v: unknown): string {
  if (v === undefined) return '\u0001u';
  if (v === null) return '\u0001n';
  switch (typeof v) {
    case 'string':
      return `s${v}`;
    case 'number':
      return `n${v}`;
    case 'boolean':
      return v ? 'b1' : 'b0';
    default:
      return `j${JSON.stringify(v)}`;
  }
}
const keyOf = (row: Row, fields: readonly string[]) => fields.map((f) => vk((row as unknown as Record<string, unknown>)[f])).join('\u0000');
const fieldsKey = (fields: readonly string[]) => fields.join('\u0000');

type OrderKey = { c: string; i: string };
const cmpKey = (a: OrderKey, b: OrderKey) => (a.c < b.c ? -1 : a.c > b.c ? 1 : a.i < b.i ? -1 : a.i > b.i ? 1 : 0);
const keyOfRow = (r: Row): OrderKey => ({ c: r.created_at, i: r.id });

/** First index in a sorted array whose element is >= target (by cmp). */
function lowerBound<E, K>(arr: E[], target: K, cmp: (e: E, k: K) => number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cmp(arr[mid]!, target) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

type SortedEntry = { v: string; i: string };
const cmpSorted = (a: SortedEntry, b: SortedEntry) => (a.v < b.v ? -1 : a.v > b.v ? 1 : a.i < b.i ? -1 : a.i > b.i ? 1 : 0);

// ---------------------------------------------------------------- committed collection with indexes

/**
 * One committed collection: rows by id, the (created_at, id) order, and the declared indexes. Hash indexes (unique
 * keys and `indexes`) and sorted indexes (`sorted`) are built on first use and then kept up to date on every commit.
 */
class Coll {
  readonly rows = new Map<string, Row>();
  /** Every row's (created_at, id), ascending. Appends are O(1) in the usual case (the clock moves forward). */
  readonly order: OrderKey[] = [];
  private readonly hash = new Map<string, { fields: readonly string[]; map: Map<string, Set<string>> }>();
  private readonly sorted = new Map<string, SortedEntry[]>();

  add(row: Row): void {
    this.rows.set(row.id, row);
    const k = keyOfRow(row);
    const last = this.order[this.order.length - 1];
    if (!last || cmpKey(last, k) < 0) this.order.push(k);
    else this.order.splice(lowerBound(this.order, k, cmpKey), 0, k);
    for (const { fields, map } of this.hash.values()) {
      const key = keyOf(row, fields);
      let set = map.get(key);
      if (!set) map.set(key, (set = new Set()));
      set.add(row.id);
    }
    for (const [field, arr] of this.sorted) {
      const v = (row as unknown as Record<string, unknown>)[field];
      if (typeof v !== 'string') continue;
      const e = { v, i: row.id };
      arr.splice(lowerBound(arr, e, cmpSorted), 0, e);
    }
  }

  remove(row: Row): void {
    this.rows.delete(row.id);
    const k = keyOfRow(row);
    const at = lowerBound(this.order, k, cmpKey);
    if (this.order[at] && cmpKey(this.order[at], k) === 0) this.order.splice(at, 1);
    for (const { fields, map } of this.hash.values()) {
      const key = keyOf(row, fields);
      const set = map.get(key);
      if (set) {
        set.delete(row.id);
        if (set.size === 0) map.delete(key);
      }
    }
    for (const [field, arr] of this.sorted) {
      const v = (row as unknown as Record<string, unknown>)[field];
      if (typeof v !== 'string') continue;
      const e = { v, i: row.id };
      const j = lowerBound(arr, e, cmpSorted);
      if (arr[j] && cmpSorted(arr[j], e) === 0) arr.splice(j, 1);
    }
  }

  /** Ids whose `fields` equal the given key (building the index on first use). */
  lookup(fields: readonly string[], key: string): ReadonlySet<string> {
    const fk = fieldsKey(fields);
    let idx = this.hash.get(fk);
    if (!idx) {
      idx = { fields, map: new Map() };
      for (const row of this.rows.values()) {
        const k = keyOf(row, fields);
        let set = idx.map.get(k);
        if (!set) idx.map.set(k, (set = new Set()));
        set.add(row.id);
      }
      this.hash.set(fk, idx);
    }
    return idx.map.get(key) ?? EMPTY;
  }

  /** How many ids range() would return (two binary searches). */
  rangeSize(field: string, gte: string | undefined, lt: string | undefined): number {
    const [from, to] = this.bounds(field, gte, lt);
    return to - from;
  }

  /** Ids with gte <= field < lt, in field order (building the sorted index on first use). */
  range(field: string, gte: string | undefined, lt: string | undefined): string[] {
    const [from, to] = this.bounds(field, gte, lt);
    const arr = this.sorted.get(field)!;
    const out: string[] = [];
    for (let j = from; j < to; j++) out.push(arr[j]!.i);
    return out;
  }

  private bounds(field: string, gte: string | undefined, lt: string | undefined): [number, number] {
    let arr = this.sorted.get(field);
    if (!arr) {
      arr = [];
      for (const row of this.rows.values()) {
        const v = (row as unknown as Record<string, unknown>)[field];
        if (typeof v === 'string') arr.push({ v, i: row.id });
      }
      arr.sort(cmpSorted);
      this.sorted.set(field, arr);
    }
    const from = gte === undefined ? 0 : lowerBound(arr, { v: gte, i: '' }, cmpSorted);
    const to = lt === undefined ? arr.length : lowerBound(arr, { v: lt, i: '' }, cmpSorted);
    return [from, Math.max(from, to)];
  }
}
const EMPTY: ReadonlySet<string> = new Set();

// ---------------------------------------------------------------- unit of work

/** Changes one unit of work made to one collection: id → new row, or null when deleted. Applied only on commit. */
class Delta {
  readonly changes = new Map<string, Row | null>();
  /** Unique key → id for rows written in this unit (verified on read, so stale entries are harmless). */
  readonly uniq = new Map<string, string>();
}

class Tx {
  readonly deltas = new Map<string, Delta>();
  readonly factory: RepositoryFactory;
  /** `store.read`: a write throws ReadOnlyUnitError. */
  constructor(
    engine: MemoryEngine,
    readonly readOnly = false,
  ) {
    this.factory = { repo: (spec) => engine.repo(spec) };
  }
  delta(name: string): Delta {
    let d = this.deltas.get(name);
    if (!d) this.deltas.set(name, (d = new Delta()));
    return d;
  }
}

/** What one commit does to one collection, for durable adapters. */
export interface ChangedCollection {
  /** Every row of the collection after the commit. Built only when asked for: a growing log is costly to copy. */
  rows(): Row[];
  /** The new rows when the commit only adds rows; null when it also changes or deletes one. */
  added: Row[] | null;
}

/** Serialises writers: one unit of work at a time (the "single-writer lock" of the plan). */
class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  lock<R>(fn: () => Promise<R>): Promise<R> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => undefined);
    return run;
  }
}

/**
 * In-memory data store: the reference implementation of the repository contract.
 * - Writes are serialised; a unit of work records its changes in a per-collection delta (copy-on-write per row, not
 *   per collection) that is applied to the committed state only when the unit succeeds.
 * - Declared indexes (spec.unique / indexes / sorted) serve equality, IN and range reads and unique checks without
 *   scanning, so the cost of a read or write no longer grows with the size of the collection.
 * Subclasses (the file adapter) persist the changed collections before the commit is applied.
 */
export class MemoryEngine implements DataStore {
  readonly kind: 'memory' | 'file' = 'memory';
  protected readonly committed = new Map<string, Coll>();
  private readonly revisions = new Map<string, number>();
  private readonly mutex = new Mutex();
  private readonly als = new AsyncLocalStorage<Tx>();
  private readonly specs = new Map<string, CollectionSpec<Row>>();
  private closed = false;
  /** Narrow cloud-authority seam; unset for every existing memory/file deployment. */
  beforeProjectionCommit?: (changes: CommitChanges) => Promise<void>;
  private readonly projecting = new AsyncLocalStorage<boolean>();
  /** Whether persist() has work to do (the file adapter does). */
  protected readonly persistsRows: boolean = false;

  constructor(
    readonly clock: Clock,
    readonly ids: IdGen,
  ) {}

  /** @internal */
  coll(name: string): Coll {
    let c = this.committed.get(name);
    if (!c) this.committed.set(name, (c = new Coll()));
    return c;
  }

  /** @internal */
  currentTx(): Tx | undefined {
    return this.als.getStore();
  }

  /** Loads rows straight into the committed state (adapters' startup only). */
  protected load(name: string, rows: Row[]): void {
    const c = this.coll(name);
    for (const r of rows) c.add(r);
  }

  repo<T extends Row>(spec: CollectionSpec<T>): Repository<T> {
    if (!this.specs.has(spec.name)) this.specs.set(spec.name, spec as unknown as CollectionSpec<Row>);
    return new EngineRepository<T>(this, spec);
  }

  revision(collection: string): number {
    return this.revisions.get(collection) ?? 0;
  }

  async run<R>(fn: (tx: RepositoryFactory) => Promise<R>): Promise<R> {
    this.assertOpen();
    const current = this.als.getStore();
    if (current?.readOnly) throw new ReadOnlyUnitError('store.run');
    if (current) return fn(current.factory); // nested: join the outer unit of work
    return this.mutex.lock(async () => {
      const tx = new Tx(this);
      const result = await this.als.run(tx, () => fn(tx.factory));
      const changed = [...tx.deltas].filter(([, d]) => d.changes.size > 0);
      if (changed.length > 0) {
        if (this.beforeProjectionCommit && !this.projecting.getStore()) {
          const changes: CommitChanges = new Map();
          for (const [name, delta] of changed)
            changes.set(
              name,
              new Map([...delta.changes].map(([id, after]) => [id, { before: this.coll(name).rows.get(id) ?? null, after }])),
            );
          await this.beforeProjectionCommit(changes);
        }
        if (this.persistsRows) {
          const parts = new Map<string, ChangedCollection>();
          for (const [name, d] of changed) {
            const c = this.coll(name);
            parts.set(name, { rows: () => mergedRows(c, d), added: onlyAdded(c, d) });
          }
          await this.persist(parts);
        }
        for (const [name, d] of changed) {
          const c = this.coll(name);
          for (const [id, row] of d.changes) {
            const old = c.rows.get(id);
            if (old) c.remove(old);
            if (row) c.add(row);
          }
          this.revisions.set(name, this.revision(name) + 1);
        }
      }
      return result;
    });
  }

  /**
   * A read-only unit of work. Here it takes the same mutex as `run` (one unit at a time, so its reads see one committed
   * state, as on Postgres), but nothing it does can write: there is nothing to commit and nothing to persist. Postgres
   * is where it matters: there a read unit never waits for the write lock (pg-store.ts).
   */
  async read<R>(fn: (tx: RepositoryFactory) => Promise<R>): Promise<R> {
    this.assertOpen();
    const current = this.als.getStore();
    if (current) return fn(current.factory); // nested: join the outer unit of work (read or write)
    return this.mutex.lock(async () => {
      const tx = new Tx(this, true);
      return this.als.run(tx, () => fn(tx.factory));
    });
  }

  /** Hook for durable adapters; called with what changed in each collection, before the commit is applied. */
  protected async persist(_changed: Map<string, ChangedCollection>): Promise<void> {}

  /** Import only externally verified authoritative rows, preserving versions and IDs. */
  async projectAuthority(rows: Map<string, Row[]>, validate?: () => void, insertOnly: ReadonlySet<string> = new Set()): Promise<void> {
    await this.projecting.run(true, () =>
      this.run(async () => {
        validate?.();
        const tx = this.currentTx()!;
        for (const [name, values] of rows)
          for (const row of values) {
            // Registration event hydration must not rewind an existing local dispatch state.
            if (insertOnly.has(name) && this.coll(name).rows.has(row.id)) continue;
            tx.delta(name).changes.set(row.id, clone(row));
          }
      }),
    );
  }

  async ready(): Promise<boolean> {
    return !this.closed;
  }

  async clear(): Promise<void> {
    await this.run(async () => {
      const tx = this.currentTx()!;
      for (const name of new Set([...this.committed.keys(), ...this.specs.keys()])) {
        const d = tx.delta(name);
        for (const id of this.coll(name).rows.keys()) d.changes.set(id, null);
        for (const id of d.changes.keys()) d.changes.set(id, null);
      }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  protected assertOpen(): void {
    if (this.closed) throw new Error('data store is closed');
  }
}

function onlyAdded(c: Coll, d: Delta): Row[] | null {
  const out: Row[] = [];
  for (const [id, row] of d.changes) {
    if (c.rows.has(id)) return null;
    if (row) out.push(row);
  }
  return out;
}

function mergedRows(c: Coll, d: Delta): Row[] {
  const out: Row[] = [];
  for (const [id, row] of c.rows) if (!d.changes.has(id)) out.push(row);
  for (const row of d.changes.values()) if (row) out.push(row);
  return out;
}

// ---------------------------------------------------------------- repository

class EngineRepository<T extends Row> implements Repository<T> {
  private readonly hashIndexes: ReadonlyArray<readonly string[]>;
  constructor(
    private readonly engine: MemoryEngine,
    private readonly spec: CollectionSpec<T>,
  ) {
    this.hashIndexes = [...(spec.unique ?? []), ...(spec.indexes ?? [])];
  }

  private get base(): Coll {
    return this.engine.coll(this.spec.name);
  }
  /** This unit of work's changes to the collection, or null outside a unit of work. */
  private delta(): Delta | null {
    const tx = this.engine.currentTx();
    return tx ? (tx.deltas.get(this.spec.name) ?? null) : null;
  }
  private rowOf(id: string, d: Delta | null): Row | undefined {
    if (d && d.changes.has(id)) return d.changes.get(id) ?? undefined;
    return this.base.rows.get(id);
  }
  private write<R>(fn: (d: Delta) => R): Promise<R> {
    if (this.engine.currentTx()?.readOnly) return Promise.reject(new ReadOnlyUnitError(`a write to ${this.spec.name}`));
    return this.engine.run(async () => fn(this.engine.currentTx()!.delta(this.spec.name)));
  }

  /**
   * Rows matching the query (uncloned, unordered unless `ordered` is true). Candidates come from the narrowest
   * declared index (equality, IN or sorted range); without one, a scan in (created_at, id) order. `limit` is the most
   * rows the caller will use, from the end `q.order` starts at: a scan stops there.
   */
  private select(q: FindQuery<T>, limit = Infinity): { rows: Row[]; ordered: boolean } {
    const where = (q.where ?? {}) as Record<string, unknown>;
    const ins = (q.in ?? {}) as Record<string, ReadonlyArray<unknown> | undefined>;
    for (const v of Object.values(ins)) if (v && v.length === 0) return { rows: [], ordered: true };
    // A long list of plain values is looked up, not walked for every row (2 Jan 2027: the members of some hundred households).
    const long: Record<string, ReadonlySet<unknown>> = {};
    for (const [k, v] of Object.entries(ins)) if (v && v.length > 20 && v.every((x) => typeof x !== 'object')) long[k] = new Set(v);
    const d = this.delta();
    const base = this.base;
    // Candidate sources from the declared indexes; the smallest one wins (a scan is the fallback).
    const options: Array<{ size: number; ids: () => Iterable<string> }> = [];
    // The primary key: `where: {id}` and `in: {id: [...]}` look rows up by id instead of scanning.
    if (typeof where['id'] === 'string') options.push({ size: 1, ids: () => [where['id'] as string] });
    const inIds = ins['id'];
    if (inIds) options.push({ size: inIds.length, ids: () => new Set(inIds.filter((v): v is string => typeof v === 'string')) });
    for (const fields of this.hashIndexes) {
      if (!fields.every((f) => where[f] !== undefined)) continue;
      const set = base.lookup(fields, fields.map((f) => vk(where[f])).join('\u0000'));
      options.push({ size: set.size, ids: () => set });
    }
    for (const f of Object.keys(ins)) {
      const vs = ins[f];
      if (!vs || !this.hashIndexes.some((fs) => fs.length === 1 && fs[0] === f)) continue;
      const sets = vs.map((v) => base.lookup([f], vk(v)));
      options.push({
        size: sets.reduce((n, x) => n + x.size, 0),
        ids: () => {
          const u = new Set<string>();
          for (const x of sets) for (const id of x) u.add(id);
          return u;
        },
      });
    }
    if (q.range && (this.spec.sorted ?? []).includes(q.range.field)) {
      const r = q.range;
      options.push({ size: base.rangeSize(r.field, r.gte, r.lt), ids: () => base.range(r.field, r.gte, r.lt) });
    }
    options.sort((a, b) => a.size - b.size);
    const ids: Iterable<string> | null = options[0] ? options[0].ids() : null;
    const out: Row[] = [];
    const seen = d && d.changes.size ? new Set<string>() : null;
    const take = (row: Row | undefined) => {
      if (row && this.matchesQuery(row, where, ins, long, q.range)) out.push(row);
    };
    if (ids) {
      for (const id of ids) {
        if (seen) seen.add(id);
        take(this.rowOf(id, d));
      }
      if (d) for (const [id, row] of d.changes) if (!seen!.has(id)) take(row ?? undefined);
      return { rows: out, ordered: false };
    }
    // 4. scan in (created_at, id) order, only the time asked for; this unit's new rows are merged afterwards (so a limit
    // may stop the scan only when there are none). The newest page of a long log doesn't walk the whole log (26 Dec 2026).
    const at = where['created_at'];
    const time = q.range?.field === 'created_at' ? q.range : undefined;
    const from = typeof at === 'string' ? { c: at, i: '' } : time?.gte === undefined ? undefined : { c: time.gte, i: '' };
    const to = typeof at === 'string' ? { c: at, i: '\uffff' } : time?.lt === undefined ? undefined : { c: time.lt, i: '' };
    const start = from ? lowerBound(base.order, from, cmpKey) : 0,
      end = to ? lowerBound(base.order, to, cmpKey) : base.order.length,
      most = seen ? Infinity : limit,
      newestFirst = q.order === 'desc';
    for (let n = 0; n < end - start && out.length < most; n++) take(this.rowOf(base.order[newestFirst ? end - 1 - n : start + n]!.i, d));
    if (newestFirst) out.reverse();
    let ordered = true;
    if (d)
      for (const [id, row] of d.changes)
        if (row && !base.rows.has(id)) {
          take(row);
          ordered = false;
        }
    return { rows: out, ordered };
  }

  private matchesQuery(
    row: Row,
    where: Record<string, unknown>,
    ins: Record<string, ReadonlyArray<unknown> | undefined>,
    long: Record<string, ReadonlySet<unknown>>,
    range: FindQuery<T>['range'],
  ): boolean {
    const r = row as unknown as Record<string, unknown>;
    for (const k in where) {
      const v = where[k];
      if (v !== undefined && !isEqual(r[k], v)) return false;
    }
    for (const k in ins) {
      const vs = ins[k];
      if (vs && !(long[k]?.has(r[k]) ?? vs.some((v) => isEqual(r[k], v)))) return false;
    }
    if (range) {
      const v = r[range.field];
      if (typeof v !== 'string' || (range.gte !== undefined && v < range.gte) || (range.lt !== undefined && v >= range.lt)) return false;
    }
    return true;
  }

  private ordered(q: FindQuery<T>): Row[] {
    const { rows, ordered } = this.select(q, q.limit === undefined ? undefined : Math.max(0, Math.trunc(q.limit)));
    if (!ordered) rows.sort((a, b) => cmpKey(keyOfRow(a), keyOfRow(b)));
    if (q.order === 'desc') rows.reverse();
    return rows;
  }

  async get(id: string): Promise<T | null> {
    const row = this.rowOf(id, this.delta());
    return row ? (clone(row) as T) : null;
  }

  async require(id: string): Promise<T> {
    const row = await this.get(id);
    if (!row) throw new NotFoundError(this.spec.name, id);
    return row;
  }

  async findOne(where: Partial<T>): Promise<T | null> {
    const rows = this.ordered({ where });
    return rows[0] ? (clone(rows[0]) as T) : null;
  }

  async all(where: Partial<T> = {}): Promise<T[]> {
    return this.ordered({ where }).map((r) => clone(r) as T);
  }

  async find(query: FindQuery<T>): Promise<T[]> {
    const rows = this.ordered(query);
    const limit = query.limit === undefined ? rows.length : Math.max(0, Math.trunc(query.limit));
    return rows.slice(0, limit).map((r) => clone(r) as T);
  }

  async project<K extends keyof T & string>(query: FindQuery<T>, fields: readonly K[]): Promise<Array<Pick<T, K>>> {
    const rows = this.ordered(query);
    const limit = query.limit === undefined ? rows.length : Math.max(0, Math.trunc(query.limit));
    const out: Array<Pick<T, K>> = [];
    for (let i = 0; i < Math.min(limit, rows.length); i++) {
      const r = rows[i] as unknown as Record<string, unknown>;
      const o: Record<string, unknown> = {};
      for (const f of fields) {
        const v = r[f];
        o[f] = v !== null && typeof v === 'object' ? clone(v) : v;
      }
      out.push(o as Pick<T, K>);
    }
    return out;
  }

  async count(where: Partial<T> = {}): Promise<number> {
    if (Object.values(where).every((v) => v === undefined)) {
      const d = this.delta();
      let n = this.base.rows.size;
      if (d) for (const [id, row] of d.changes) n += (row ? 1 : 0) - (this.base.rows.has(id) ? 1 : 0);
      return n;
    }
    return this.select({ where }).rows.length;
  }

  async countBy(field: CountField<T>, query: FindQuery<T> = {}): Promise<Record<string, number>> {
    const [top, inner] = typeof field === 'string' ? [field, null] : field;
    const out: Record<string, number> = {};
    for (const row of this.select(query).rows) {
      const at = (row as unknown as Record<string, unknown>)[top];
      const v = inner === null ? at : (at as Record<string, unknown> | null | undefined)?.[inner];
      const k = v === null || v === undefined ? 'null' : typeof v === 'object' ? JSON.stringify(v) : String(v);
      out[k] = (out[k] ?? 0) + 1;
    }
    return out;
  }

  async list(query: ListQuery<T> = {}): Promise<Page<T>> {
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), MAX_LIMIT);
    const after = query.cursor ? decodeCursor(query.cursor) : null;
    const d = this.delta();
    const plain =
      !query.in && !query.range && Object.values(query.where ?? {}).every((v) => v === undefined) && (!d || d.changes.size === 0);
    let rows: Row[];
    if (plain) {
      // Fast path: walk the committed order from the cursor.
      const order = this.base.order;
      let from = 0;
      if (after) {
        from = lowerBound(order, after, cmpKey);
        const at = order[from];
        if (at && cmpKey(at, after) === 0) from++;
      }
      rows = order.slice(from, from + limit + 1).map((k) => this.base.rows.get(k.i)!);
    } else {
      rows = this.ordered({ where: query.where ?? {}, in: query.in, range: query.range });
      if (after) rows = rows.filter((r) => cmpKey(keyOfRow(r), after) > 0);
    }
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return { items: items.map((r) => clone(r) as T), next_cursor: rows.length > limit && last ? cursorAfter(last) : null };
  }

  insert(data: NewRow<T>, opts?: InsertOptions): Promise<T> {
    return this.write((d) => this.add(d, data, opts));
  }

  insertMany(rows: ReadonlyArray<NewRow<T>>): Promise<T[]> {
    return this.write((d) => {
      const before = new Map(d.changes);
      try {
        return rows.map((data) => this.add(d, data));
      } catch (err) {
        // One write: a refused row takes the ones added before it with it, even when the caller catches the error.
        d.changes.clear();
        for (const [id, row] of before) d.changes.set(id, row);
        throw err;
      }
    });
  }

  private add(d: Delta, data: NewRow<T>, opts?: InsertOptions): T {
    const now = this.engine.clock.now().toISOString();
    const id = data.id ?? this.engine.ids.uuid();
    if (this.rowOf(id, d)) throw new UniqueViolationError(this.spec.name, ['id']);
    const row = { ...clone(data), id, version: 1, created_at: opts?.created_at ?? now, updated_at: now } as T;
    this.checkUnique(d, row);
    this.put(d, row);
    return clone(row);
  }

  update(id: string, patch: Patch<T>, expectedVersion?: number): Promise<T> {
    return this.write((d) => {
      const current = this.rowOf(id, d) as T | undefined;
      if (!current) throw new NotFoundError(this.spec.name, id);
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new VersionConflictError(this.spec.name, id, expectedVersion, current.version);
      }
      const { id: _i, version: _v, created_at: _c, updated_at: _u, ...rest } = clone(patch) as Partial<Row>;
      const row = { ...current, ...rest, id, version: current.version + 1, updated_at: this.engine.clock.now().toISOString() } as T;
      this.checkUnique(d, row);
      this.put(d, row);
      return clone(row);
    });
  }

  delete(id: string, expectedVersion?: number): Promise<void> {
    return this.write((d) => {
      const current = this.rowOf(id, d);
      if (!current) throw new NotFoundError(this.spec.name, id);
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new VersionConflictError(this.spec.name, id, expectedVersion, current.version);
      }
      d.changes.set(id, null);
    });
  }

  private put(d: Delta, row: T): void {
    d.changes.set(row.id, row);
    for (const fields of this.spec.unique ?? []) d.uniq.set(`${fieldsKey(fields)}\u0002${keyOf(row, fields)}`, row.id);
  }

  /** SQL semantics: a unique key containing a null/undefined value never collides. O(1) via the unique index. */
  private checkUnique(d: Delta, row: T): void {
    const r = row as unknown as Record<string, unknown>;
    for (const fields of this.spec.unique ?? []) {
      if (fields.some((f) => r[f] === null || r[f] === undefined)) continue;
      const key = keyOf(row, fields);
      for (const id of this.base.lookup(fields, key)) {
        if (id !== row.id && !d.changes.has(id)) throw new UniqueViolationError(this.spec.name, fields);
      }
      const other = d.uniq.get(`${fieldsKey(fields)}\u0002${key}`);
      if (other && other !== row.id) {
        const o = d.changes.get(other);
        if (o && keyOf(o, fields) === key) throw new UniqueViolationError(this.spec.name, fields);
      }
    }
  }
}

function isEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function decodeCursor(cursor: string): OrderKey {
  try {
    const k = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as OrderKey;
    if (typeof k.c !== 'string' || typeof k.i !== 'string') throw new Error('shape');
    return k;
  } catch {
    throw new InvalidCursorError('invalid cursor');
  }
}
