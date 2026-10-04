/**
 * Data-layer ports. The memory and file adapters implement them now; a Postgres adapter must pass the same
 * contract suite (test/contract/repository.contract.ts) later. Route and service code only ever sees these.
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

/** Describes one collection (a table later): its name and unique keys (each a list of fields). */
export interface CollectionSpec<T extends Row> {
  name: string;
  unique?: ReadonlyArray<ReadonlyArray<keyof T & string>>;
  /** Phantom marker so a spec carries its row type. */
  readonly __row?: T;
}

export function defineCollection<T extends Row>(name: string, unique: ReadonlyArray<ReadonlyArray<keyof T & string>> = []): CollectionSpec<T> {
  return { name, unique };
}

export interface ListQuery<T extends Row> {
  /** Equality filter on top-level fields (portable to SQL `WHERE a = $1 AND b = $2`). */
  where?: Partial<T>;
  /** Page size, 1–500 (default 50). */
  limit?: number;
  /** Opaque cursor from a previous page's `next_cursor`. */
  cursor?: string | null;
}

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
  insert(data: NewRow<T>): Promise<T>;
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
}

export interface DataStore extends RepositoryFactory, UnitOfWork {
  readonly kind: 'memory' | 'file';
  ready(): Promise<boolean>;
  /** Drops every collection (dev reset / tests). */
  clear(): Promise<void>;
  close(): Promise<void>;
}

export class DataError extends Error {}
export class NotFoundError extends DataError {
  constructor(public readonly collection: string, public readonly id: string) {
    super(`${collection} ${id} not found`);
    this.name = 'NotFoundError';
  }
}
export class VersionConflictError extends DataError {
  constructor(public readonly collection: string, public readonly id: string, public readonly expected: number, public readonly actual: number) {
    super(`${collection} ${id} is at version ${actual}, expected ${expected}`);
    this.name = 'VersionConflictError';
  }
}
export class UniqueViolationError extends DataError {
  constructor(public readonly collection: string, public readonly fields: readonly string[]) {
    super(`${collection}: duplicate value for (${fields.join(', ')})`);
    this.name = 'UniqueViolationError';
  }
}
