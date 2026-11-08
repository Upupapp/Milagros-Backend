import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import type { Clock } from '../../../ports/clock.ts';
import type { IdGen } from '../../../ports/idgen.ts';
import {
  InvalidCursorError,
  NotFoundError,
  UniqueViolationError,
  VersionConflictError,
  type CollectionSpec,
  type DataStore,
  type FindQuery,
  type ListQuery,
  type NewRow,
  type Page,
  type Patch,
  type Repository,
  type RepositoryFactory,
  type Row,
} from '../../../ports/repository.ts';

/**
 * Postgres adapter for the data port (DATA_ADAPTER=postgres). It passes the same contract suite as the memory and file
 * adapters (test/contract/repository.contract.ts), so route and service code does not change.
 *
 * Storage: one table per collection, `(id, version, created_at, updated_at, data jsonb)`. Every other field lives in
 * `data`, so adding a field never needs a migration. The spec's `unique` keys become unique expression indexes,
 * `indexes` become btree indexes on the jsonb fields, and `sorted` fields get a btree for range filters. Tables and
 * indexes are created on the first write (CREATE ... IF NOT EXISTS), inside that write's unit of work.
 *
 * Text order is byte order (COLLATE "C") everywhere, to match the JavaScript string comparison the other adapters use
 * for ISO timestamps, cursors and range filters.
 *
 * Units of work are Postgres transactions, and they are serialised with one transaction-scoped advisory lock (the
 * same guarantee the memory adapter's mutex gives: concurrent read-modify-write units never lose an update). That is
 * plenty for one municipality's traffic and holds across several API instances. Each write inside a unit runs in a
 * savepoint, so a rejected write (a duplicate, a version conflict) leaves the unit usable, as in the other adapters.
 */

const MAX_LIMIT = 500;
const SYSTEM = new Set(['id', 'version', 'created_at', 'updated_at']);
/** Advisory lock key for "one writer at a time" (any constant; scoped to this database). */
const WRITE_LOCK = 7_313_001;
const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

type Queryable = Pick<pg.PoolClient, 'query'>;

interface Tx {
  client: pg.PoolClient;
  /** Tables this transaction created; they become known only if it commits. */
  created: Set<string>;
  /** One statement sequence at a time on the transaction's connection (savepoints must not interleave). */
  chain: Promise<unknown>;
  savepoints: number;
}

export interface PgStoreOptions {
  connectionString: string;
  /** Schema that holds the collection tables (created if missing). */
  schema?: string;
  /** Pool size per API instance. */
  max?: number;
}

export class PgStore implements DataStore {
  readonly kind = 'postgres' as const;
  readonly pool: pg.Pool;
  readonly schema: string;
  private readonly als = new AsyncLocalStorage<Tx>();
  private readonly known = new Set<string>();
  private closed = false;

  constructor(
    options: PgStoreOptions,
    readonly clock: Clock,
    readonly ids: IdGen,
  ) {
    this.schema = options.schema ?? 'milagros';
    if (!IDENT.test(this.schema)) throw new Error(`invalid schema name ${this.schema}`);
    this.pool = new pg.Pool({ connectionString: options.connectionString, max: options.max ?? 10 });
    // An idle client that loses its connection must not crash the process; the next query reconnects.
    this.pool.on('error', () => undefined);
  }

  repo<T extends Row>(spec: CollectionSpec<T>): Repository<T> {
    if (!IDENT.test(spec.name)) throw new Error(`invalid collection name ${spec.name}`);
    return new PgRepository<T>(this, spec);
  }

  async run<R>(fn: (tx: RepositoryFactory) => Promise<R>): Promise<R> {
    this.assertOpen();
    if (this.als.getStore()) return fn(this); // nested: join the outer unit of work
    const client = await this.pool.connect();
    const tx: Tx = { client, created: new Set(), chain: Promise.resolve(), savepoints: 0 };
    /** Set when ROLLBACK itself fails: the connection is then broken and must not go back to the pool. */
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [WRITE_LOCK]);
      const result = await this.als.run(tx, () => fn(this));
      await tx.chain; // never rejects (see onConnection): only waits for statements still queued
      await client.query('COMMIT');
      for (const t of tx.created) this.known.add(t);
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
      }
      throw err; // the caller's error, not the rollback's
    } finally {
      client.release(broken);
    }
  }

  /** The current unit of work, if the caller is inside `run`. */
  currentTx(): Tx | undefined {
    return this.als.getStore();
  }

  /** Runs `fn` on the unit's connection (queued behind its other statements), or on the pool outside a unit. */
  async onConnection<R>(fn: (db: Queryable, tx: Tx | undefined) => Promise<R>): Promise<R> {
    this.assertOpen();
    const tx = this.als.getStore();
    if (!tx) return fn(this.pool, undefined);
    const run = tx.chain.then(() => fn(tx.client, tx));
    // The queue keeps going after a failed statement; the failure still reaches this statement's caller via `run`.
    tx.chain = run.catch(() => undefined);
    return run;
  }

  /** A write: inside the caller's unit when there is one, else its own; always in a savepoint. */
  async write<R>(fn: (db: Queryable, tx: Tx) => Promise<R>): Promise<R> {
    if (!this.als.getStore()) return this.run(() => this.write(fn));
    return this.onConnection(async (db, tx) => {
      const sp = `sp${++tx!.savepoints}`;
      await db.query(`SAVEPOINT ${sp}`);
      try {
        const out = await fn(db, tx!);
        await db.query(`RELEASE SAVEPOINT ${sp}`);
        return out;
      } catch (err) {
        await db.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        throw err;
      }
    });
  }

  table(name: string): string {
    return `"${this.schema}"."${name}"`;
  }

  /** Whether the collection's table exists (reads of a collection never written are empty, not errors). */
  async exists(db: Queryable, tx: Tx | undefined, name: string): Promise<boolean> {
    if (this.known.has(name) || tx?.created.has(name)) return true;
    const r = await db.query<{ t: string | null }>('SELECT to_regclass($1) AS t', [`${this.schema}.${name}`]);
    const found = r.rows[0]?.t != null;
    if (found && !tx) this.known.add(name);
    else if (found) tx!.created.add(name);
    return found;
  }

  /** Creates the table and its indexes inside the current write (rolled back with it). */
  async ensure(db: Queryable, tx: Tx, spec: CollectionSpec<Row>): Promise<void> {
    if (await this.exists(db, tx, spec.name)) return;
    const t = this.table(spec.name);
    await db.query(`CREATE SCHEMA IF NOT EXISTS "${this.schema}"`);
    await db.query(
      `CREATE TABLE IF NOT EXISTS ${t} (id text COLLATE "C" PRIMARY KEY, version integer NOT NULL, ` +
        `created_at text COLLATE "C" NOT NULL, updated_at text COLLATE "C" NOT NULL, data jsonb NOT NULL)`,
    );
    await db.query(`CREATE INDEX IF NOT EXISTS "${idx(spec.name, 'order')}" ON ${t} (created_at, id)`);
    // A unique key with a null part never collides (SQL semantics, as in the other adapters): NULLIF turns a JSON
    // null into SQL NULL, and jsonb keeps 1 and "1" distinct.
    for (const [i, fields] of (spec.unique ?? []).entries()) {
      const cols = fields.map((f) => `(NULLIF(data->${lit(f)}, 'null'::jsonb))`).join(', ');
      await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS "${idx(spec.name, `u${i}`)}" ON ${t} (${cols})`);
    }
    for (const [i, fields] of (spec.indexes ?? []).entries()) {
      const cols = fields.map((f) => (SYSTEM.has(f) ? f : `(data->${lit(f)})`)).join(', ');
      await db.query(`CREATE INDEX IF NOT EXISTS "${idx(spec.name, `i${i}`)}" ON ${t} (${cols})`);
    }
    for (const [i, f] of (spec.sorted ?? []).entries()) {
      if (SYSTEM.has(f)) continue;
      await db.query(`CREATE INDEX IF NOT EXISTS "${idx(spec.name, `s${i}`)}" ON ${t} (((data->>${lit(f)}) COLLATE "C"))`);
    }
    tx.created.add(spec.name);
  }

  async ready(): Promise<boolean> {
    if (this.closed) return false;
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  /** Postgres changes can come from any API instance, so there is no cheap local revision; callers skip caching. */
  revision(): number | null {
    return null;
  }

  async clear(): Promise<void> {
    this.assertOpen();
    await this.pool.query(`DROP SCHEMA IF EXISTS "${this.schema}" CASCADE`);
    this.known.clear();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.pool.end();
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('data store is closed');
  }
}

class PgRepository<T extends Row> implements Repository<T> {
  constructor(
    private readonly store: PgStore,
    private readonly spec: CollectionSpec<T>,
  ) {}

  private get t(): string {
    return this.store.table(this.spec.name);
  }

  /** A read: empty when the table has never been written. */
  private read<R>(empty: R, fn: (db: Queryable) => Promise<R>): Promise<R> {
    return this.store.onConnection(async (db, tx) => ((await this.store.exists(db, tx, this.spec.name)) ? fn(db) : empty));
  }

  async get(id: string): Promise<T | null> {
    return this.read(null, async (db) => {
      const r = await db.query(`SELECT id, version, created_at, updated_at, data FROM ${this.t} WHERE id = $1`, [id]);
      return r.rows[0] ? toRow<T>(r.rows[0]) : null;
    });
  }

  async require(id: string): Promise<T> {
    const row = await this.get(id);
    if (!row) throw new NotFoundError(this.spec.name, id);
    return row;
  }

  async findOne(where: Partial<T>): Promise<T | null> {
    return (await this.find({ where, limit: 1 }))[0] ?? null;
  }

  async all(where: Partial<T> = {}): Promise<T[]> {
    return this.find({ where });
  }

  async count(where: Partial<T> = {}): Promise<number> {
    return this.read(0, async (db) => {
      const q = buildWhere({ where });
      const r = await db.query<{ n: string }>(`SELECT count(*) AS n FROM ${this.t}${q.sql}`, q.params);
      return Number(r.rows[0]!.n);
    });
  }

  async find(query: FindQuery<T>): Promise<T[]> {
    return this.read([], async (db) => {
      const q = buildWhere(query);
      const dir = query.order === 'desc' ? 'DESC' : 'ASC';
      const limit = query.limit === undefined ? '' : ` LIMIT ${Math.max(0, Math.trunc(query.limit))}`;
      const r = await db.query(
        `SELECT id, version, created_at, updated_at, data FROM ${this.t}${q.sql} ORDER BY created_at ${dir}, id ${dir}${limit}`,
        q.params,
      );
      return r.rows.map((row) => toRow<T>(row));
    });
  }

  async project<K extends keyof T & string>(query: FindQuery<T>, fields: readonly K[]): Promise<Array<Pick<T, K>>> {
    const rows = await this.find(query);
    return rows.map((row) => {
      const out = {} as Pick<T, K>;
      for (const f of fields) out[f] = row[f];
      return out;
    });
  }

  async countBy(field: keyof T & string, query: FindQuery<T> = {}): Promise<Record<string, number>> {
    return this.read({}, async (db) => {
      const q = buildWhere(query);
      const expr = SYSTEM.has(field) ? `to_jsonb(${field})` : `data->${lit(field)}`;
      const r = await db.query<{ v: unknown; n: string }>(`SELECT ${expr} AS v, count(*) AS n FROM ${this.t}${q.sql} GROUP BY 1`, q.params);
      const out: Record<string, number> = {};
      for (const { v, n } of r.rows) {
        const k = v === null || v === undefined ? 'null' : typeof v === 'object' ? JSON.stringify(v) : String(v);
        out[k] = (out[k] ?? 0) + Number(n);
      }
      return out;
    });
  }

  async list(query: ListQuery<T> = {}): Promise<Page<T>> {
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), MAX_LIMIT);
    const after = query.cursor ? decodeCursor(query.cursor) : null;
    return this.read({ items: [], next_cursor: null }, async (db) => {
      const q = buildWhere({ where: query.where, in: query.in });
      const params = [...q.params];
      let sql = q.sql;
      if (after) {
        params.push(after.c, after.i);
        sql += `${sql ? ' AND' : ' WHERE'} (created_at, id) > ($${params.length - 1}, $${params.length})`;
      }
      const r = await db.query(
        `SELECT id, version, created_at, updated_at, data FROM ${this.t}${sql} ORDER BY created_at, id LIMIT ${limit + 1}`,
        params,
      );
      const rows = r.rows.map((row) => toRow<T>(row));
      const items = rows.slice(0, limit);
      const last = items[items.length - 1];
      return { items, next_cursor: rows.length > limit && last ? encodeCursor(last) : null };
    });
  }

  async insert(data: NewRow<T>): Promise<T> {
    return this.store.write(async (db, tx) => {
      await this.store.ensure(db, tx, this.spec as unknown as CollectionSpec<Row>);
      const now = this.store.clock.now().toISOString();
      const { id: given, ...rest } = data as NewRow<T> & { id?: string };
      const id = given ?? this.store.ids.uuid();
      const body = stripSystem(rest as Record<string, unknown>);
      try {
        const r = await db.query(
          `INSERT INTO ${this.t} (id, version, created_at, updated_at, data) VALUES ($1, 1, $2, $2, $3::jsonb) ` +
            'RETURNING id, version, created_at, updated_at, data',
          [id, now, JSON.stringify(body)],
        );
        return toRow<T>(r.rows[0]);
      } catch (err) {
        throw this.mapError(err);
      }
    });
  }

  async update(id: string, patch: Patch<T>, expectedVersion?: number): Promise<T> {
    return this.store.write(async (db) => {
      const current = await this.locked(db, id);
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new VersionConflictError(this.spec.name, id, expectedVersion, current.version);
      }
      const merged = { ...dataOf(current), ...stripSystem(JSON.parse(JSON.stringify(patch ?? {})) as Record<string, unknown>) };
      try {
        const r = await db.query(
          `UPDATE ${this.t} SET version = version + 1, updated_at = $2, data = $3::jsonb WHERE id = $1 ` +
            'RETURNING id, version, created_at, updated_at, data',
          [id, this.store.clock.now().toISOString(), JSON.stringify(merged)],
        );
        return toRow<T>(r.rows[0]);
      } catch (err) {
        throw this.mapError(err);
      }
    });
  }

  async delete(id: string, expectedVersion?: number): Promise<void> {
    await this.store.write(async (db) => {
      const current = await this.locked(db, id);
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new VersionConflictError(this.spec.name, id, expectedVersion, current.version);
      }
      await db.query(`DELETE FROM ${this.t} WHERE id = $1`, [id]);
    });
  }

  /** The current row, for a write (NotFoundError if missing, including a never-written collection). */
  private async locked(db: Queryable, id: string): Promise<T> {
    const tx = this.store.currentTx();
    if (!(await this.store.exists(db, tx, this.spec.name))) throw new NotFoundError(this.spec.name, id);
    const r = await db.query(`SELECT id, version, created_at, updated_at, data FROM ${this.t} WHERE id = $1 FOR UPDATE`, [id]);
    if (!r.rows[0]) throw new NotFoundError(this.spec.name, id);
    return toRow<T>(r.rows[0]);
  }

  /** Postgres unique violations become the port's UniqueViolationError, naming the key's fields. */
  private mapError(err: unknown): unknown {
    const e = err as { code?: string; constraint?: string };
    if (e?.code !== '23505') return err;
    if (e.constraint?.endsWith('_pkey')) return new UniqueViolationError(this.spec.name, ['id']);
    const m = /__u(\d+)$/.exec(e.constraint ?? '');
    const fields = m ? (this.spec.unique?.[Number(m[1])] ?? []) : [];
    return new UniqueViolationError(this.spec.name, fields as readonly string[]);
  }
}

// ---------------------------------------------------------------- helpers

/** A SQL string literal for a field name (field names are code, but quote them anyway). */
function lit(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** Index names: `<table>__<suffix>`, kept under Postgres's 63-byte limit. */
function idx(table: string, suffix: string): string {
  const name = `${table}__${suffix}`;
  return name.length <= 63 ? name : `${table.slice(0, 63 - suffix.length - 11)}_${hash(table)}__${suffix}`;
}

function hash(s: string): string {
  let h = 2166136261;
  for (const ch of s) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return (h >>> 0).toString(16).padStart(8, '0');
}

function stripSystem(o: Record<string, unknown>): Record<string, unknown> {
  const { id: _i, version: _v, created_at: _c, updated_at: _u, ...rest } = o;
  return rest;
}

function dataOf(row: Row): Record<string, unknown> {
  return stripSystem(row as unknown as Record<string, unknown>);
}

function toRow<T extends Row>(r: { id: string; version: number; created_at: string; updated_at: string; data: Record<string, unknown> }): T {
  return { ...r.data, id: r.id, version: r.version, created_at: r.created_at, updated_at: r.updated_at } as unknown as T;
}

/**
 * WHERE for the portable query shape. Equality compares jsonb (strings, numbers, booleans, arrays and objects; a
 * missing field never equals null, as in the other adapters). IN with an empty list matches nothing. Range is a
 * half-open byte-order comparison on a string field.
 */
function buildWhere<T extends Row>(q: Pick<FindQuery<T>, 'where' | 'in' | 'range'>): { sql: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  for (const [k, v] of Object.entries(q.where ?? {})) {
    if (v === undefined) continue;
    if (SYSTEM.has(k)) parts.push(v === null ? 'FALSE' : `${k} = ${p(v)}`);
    else parts.push(`data->${lit(k)} = ${p(JSON.stringify(v))}::jsonb`);
  }
  for (const [k, vs] of Object.entries((q.in ?? {}) as Record<string, ReadonlyArray<unknown> | undefined>)) {
    if (!vs) continue;
    if (vs.length === 0) {
      parts.push('FALSE');
      continue;
    }
    if (SYSTEM.has(k)) parts.push(`${k} = ANY(${p(vs)})`);
    else parts.push(`data->${lit(k)} = ANY(${p(vs.map((v) => JSON.stringify(v ?? null)))}::jsonb[])`);
  }
  if (q.range) {
    const f = q.range.field;
    const col = SYSTEM.has(f) ? f : `(data->>${lit(f)}) COLLATE "C"`;
    if (!SYSTEM.has(f)) parts.push(`jsonb_typeof(data->${lit(f)}) = 'string'`);
    if (q.range.gte !== undefined) parts.push(`${col} >= ${p(q.range.gte)}`);
    if (q.range.lt !== undefined) parts.push(`${col} < ${p(q.range.lt)}`);
  }
  return { sql: parts.length ? ` WHERE ${parts.join(' AND ')}` : '', params };
}

function encodeCursor(r: Row): string {
  return Buffer.from(JSON.stringify({ c: r.created_at, i: r.id })).toString('base64url');
}

function decodeCursor(cursor: string): { c: string; i: string } {
  try {
    const k = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { c: unknown; i: unknown };
    if (typeof k.c !== 'string' || typeof k.i !== 'string') throw new Error('shape');
    return { c: k.c, i: k.i };
  } catch {
    throw new InvalidCursorError('invalid cursor');
  }
}
