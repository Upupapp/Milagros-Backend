/**
 * Data-layer ports. The memory, file and Postgres adapters implement them, and each passes the same contract suite
 * (test/contract/repository.contract.ts). Route and service code only ever sees these.
 */

/** Columns every stored row carries. `version` drives optimistic concurrency. */
export interface Row {
  id: string;
  version: number;
  created_at: string;
  updated_at: string;
}

export type RowData<T extends Row> = Omit<T, keyof Row>;
export type NewRow<T extends Row> = RowData<T> & { id?: string };
export type Patch<T extends Row> = Partial<RowData<T>>;
export interface InsertOptions {
  created_at?: string | undefined;
}

type Fields<T> = ReadonlyArray<ReadonlyArray<keyof T & string>>;

/**
 * Describes one collection (a table later): its name, unique keys and secondary indexes. Each maps 1:1 to SQL:
 * `unique` → UNIQUE constraints, `indexes` → `CREATE INDEX ON t (a, b)` (equality and `IN` lookups),
 * `sorted` → a btree on one text column for range filters (`>= / <`). Every table is also ordered by (created_at, id).
 */
export interface CollectionSpec<T extends Row> {
  name: string;
  unique?: Fields<T>;
  indexes?: Fields<T>;
  sorted?: ReadonlyArray<keyof T & string>;
  /** Phantom marker so a spec carries its row type. */
  readonly __row?: T;
}

export function defineCollection<T extends Row>(
  name: string,
  unique: Fields<T> = [],
  extra: { indexes?: Fields<T>; sorted?: ReadonlyArray<keyof T & string> } = {},
): CollectionSpec<T> {
  return { name, unique, indexes: extra.indexes ?? [], sorted: extra.sorted ?? [] };
}

export interface ListQuery<T extends Row> {
  /** Indexed scope filters, applied before pagination. */
  in?: { [K in keyof T & string]?: ReadonlyArray<T[K]> };
  /** Equality filter on top-level fields (portable to SQL `WHERE a = $1 AND b = $2`). */
  where?: Partial<T>;
  /** Half-open range on one text field, as in `find`, applied before pagination (`gte: ''` means "is a string"). */
  range?: FindQuery<T>['range'];
  /** Page size, 1–500 (default 50). */
  limit?: number;
  /** Opaque cursor from a previous page's `next_cursor`. */
  cursor?: string | null;
}

/**
 * The cursor `list` answers for a page that ends at `row`: the next page starts right after it, by (created_at, id).
 * Both adapters use it, and so does a list that decides row by row where its page ends (lib/pagination.ts `scanPage`).
 */
export function cursorAfter(row: Pick<Row, 'id' | 'created_at'>): string {
  return Buffer.from(JSON.stringify({ c: row.created_at, i: row.id })).toString('base64url');
}

/**
 * A portable filtered read: `WHERE a = $1 AND b = ANY($2) AND c >= $3 AND c < $4 ORDER BY created_at, id LIMIT n`.
 * Declared indexes make it cheap; without one the adapter scans (still correct).
 */
export interface FindQuery<T extends Row> {
  where?: Partial<T>;
  /** Field IN (values). An empty list matches nothing. */
  in?: { [K in keyof T & string]?: ReadonlyArray<T[K]> };
  /** Half-open range on one text field (ISO dates and timestamps compare as text). */
  range?: { field: keyof T & string; gte?: string; lt?: string };
  /** By (created_at, id). Default ascending. */
  order?: 'asc' | 'desc';
  /** Default: no limit (internal reads only; routes paginate). */
  limit?: number;
}

export type CountField<T extends Row> = (keyof T & string) | readonly [keyof T & string, string];

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

export interface Repository<T extends Row> {
  get(id: string): Promise<T | null>;
  /** Like get, but throws NotFoundError. */
  require(id: string): Promise<T>;
  findOne(where: Partial<T>): Promise<T | null>;
  /** Ordered by (created_at, id) ascending; cursor-paginated. */
  list(query?: ListQuery<T>): Promise<Page<T>>;
  /** Every matching row, unpaginated (reference data, internal use). */
  all(where?: Partial<T>): Promise<T[]>;
  count(where?: Partial<T>): Promise<number>;
  /** Filtered read with IN, range, order and limit (see FindQuery). */
  find(query: FindQuery<T>): Promise<T[]>;
  /** Like find, but only `fields` of each row (SQL column projection): cheaper for counts and read models. */
  project<K extends keyof T & string>(query: FindQuery<T>, fields: readonly K[]): Promise<Array<Pick<T, K>>>;
  /**
   * `SELECT field, count(*) … GROUP BY field` over the rows the query matches. Keys are String(value); null → "null".
   * `['claim', 'state']` counts by a field inside a top-level object, so no row is read to be counted.
   */
  countBy(field: CountField<T>, query?: FindQuery<T>): Promise<Record<string, number>>;
  /**
   * `opts.created_at`: a historical row's own time (historical imports, Kim, 20 Nov 2026: a past incident report keeps
   * the day it was received). Without it, now. `updated_at` is always now.
   */
  insert(data: NewRow<T>, opts?: InsertOptions): Promise<T>;
  /**
   * Inserts many rows as one write: all of them or none, answered in the order given (they share one `created_at`). For
   * a list as long as the people an advisory reaches, where a statement per row would hold the write lock for minutes.
   */
  insertMany(rows: ReadonlyArray<NewRow<T>>): Promise<T[]>;
  /** Throws VersionConflictError when `expectedVersion` is given and does not match. */
  update(id: string, patch: Patch<T>, expectedVersion?: number): Promise<T>;
  delete(id: string, expectedVersion?: number): Promise<void>;
}

/** Hands out repositories. Inside `run`, every repository call joins the same unit of work. */
export interface RepositoryFactory {
  repo<T extends Row>(spec: CollectionSpec<T>): Repository<T>;
}

/** All-or-nothing: if `fn` throws, nothing it wrote is kept (in memory or on disk). Nested calls join the outer one. */
export interface UnitOfWork {
  run<R>(fn: (tx: RepositoryFactory) => Promise<R>): Promise<R>;
  /**
   * A read-only unit of work (round 2, item 7, 23 Nov 2026): every read inside `fn` sees one consistent state of the
   * store, as inside `run`, but it never takes the write lock, so on Postgres it neither waits for writers nor makes
   * them wait (a READ ONLY, REPEATABLE READ transaction). Any write inside it (an insert, update or delete, or a `run`
   * started inside it) throws `ReadOnlyUnitError` and nothing is written. Called inside `run`, it joins that unit (and
   * sees its uncommitted writes); called inside another `read`, it joins that one.
   */
  read<R>(fn: (tx: RepositoryFactory) => Promise<R>): Promise<R>;
}

export interface DataStore extends RepositoryFactory, UnitOfWork {
  readonly kind: 'memory' | 'file' | 'postgres';
  ready(): Promise<boolean>;
  /**
   * A number that changes whenever the collection commits a write (for caching derived read models such as the
   * staff search index). Adapters that cannot tell return null, and callers then skip the cache.
   */
  revision(collection: string): number | null;
  /** Drops every collection (dev reset / tests). */
  clear(): Promise<void>;
  close(): Promise<void>;
}

class DataError extends Error {}
/** A write attempted inside a read-only unit of work (`store.read`): a programming error, so a 500. Nothing is written. */
export class ReadOnlyUnitError extends DataError {
  constructor(what: string) {
    super(`${what} inside a read-only unit of work (store.read): use store.run for anything that writes`);
    this.name = 'ReadOnlyUnitError';
  }
}
/** A `cursor` that the adapter did not issue (mapped to 400 INVALID_CURSOR). */
export class InvalidCursorError extends DataError {}
/** A value the store cannot hold (Postgres rejects U+0000 in text); mapped to 400 VALIDATION_FAILED. */
export class InvalidValueError extends DataError {}
export class NotFoundError extends DataError {
  constructor(
    public readonly collection: string,
    public readonly id: string,
  ) {
    super(`${collection} ${id} not found`);
    this.name = 'NotFoundError';
  }
}
export class VersionConflictError extends DataError {
  constructor(
    public readonly collection: string,
    public readonly id: string,
    public readonly expected: number,
    public readonly actual: number,
    /** What the person knows the record by. Set only after checking that they may see it: it goes out in the refusal. */
    public readonly recordName?: string,
  ) {
    super(`${collection} ${id} is at version ${actual}, expected ${expected}`);
    this.name = 'VersionConflictError';
  }
}
export class UniqueViolationError extends DataError {
  constructor(
    public readonly collection: string,
    public readonly fields: readonly string[],
  ) {
    super(`${collection}: duplicate value for (${fields.join(', ')})`);
    this.name = 'UniqueViolationError';
  }
}
