import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import type { Clock } from '../../../ports/clock.ts';
import type { IdGen } from '../../../ports/idgen.ts';
import {
  InvalidCursorError,
  InvalidValueError,
  NotFoundError,
  ReadOnlyUnitError,
  UniqueViolationError,
  VersionConflictError,
  type CollectionSpec,
  type DataStore,
  type FindQuery,
  type ListQuery,
  type InsertOptions,
  type NewRow,
  type Page,
  type Patch,
  type Repository,
  type RepositoryFactory,
  type Row,
} from '../../../ports/repository.ts';
import { checkout } from './checkout.ts';
import { collectionDdl, IDENT, lit, MIGRATIONS_TABLE, schemaLockKey, SYSTEM, WRITE_LOCK } from './ddl.ts';
import { migrate, migrationStatus, MigrationError } from './migrations.ts';

/**
 * Postgres adapter for the data port (DATA_ADAPTER=postgres). It passes the same contract suite as the memory and file
 * adapters (test/contract/repository.contract.ts), so route and service code does not change.
 *
 * Storage: one table per collection, `(id, version, created_at, updated_at, data jsonb)` (see ddl.ts). Every other
 * field lives in `data`, so adding a field never needs a migration. The spec's `unique` keys become unique expression
 * indexes, `indexes` become btree indexes on the jsonb fields, and `sorted` fields get a btree for range filters.
 *
 * Schema management (`migrations` option, DATABASE_MIGRATIONS):
 * - `off`: tables and indexes are created on the first write to a collection (CREATE ... IF NOT EXISTS, inside that
 *   write's unit of work). Local development and tests. An existing table never gets new indexes this way.
 * - `check`: the numbered migrations (migrations.ts, `npm run db:migrate`) own the schema. The first use of the store
 *   verifies every migration is applied unchanged and fails otherwise; the store never runs DDL, so the database role
 *   needs no CREATE privilege.
 * - `apply`: like `check`, but the first use applies pending migrations (one instance at a time, advisory lock).
 *
 * Text order is byte order (COLLATE "C") everywhere, to match the JavaScript string comparison the other adapters use
 * for ISO timestamps, cursors and range filters.
 *
 * Units of work are Postgres transactions, and they are serialised with one transaction-scoped advisory lock per
 * schema (the same guarantee the memory adapter's mutex gives: concurrent read-modify-write units never lose an
 * update). It holds across several API instances on the same schema. The cost is throughput: every write waits for
 * the previous unit of work to commit, whatever it touched, and a waiting writer holds a pooled connection while it
 * waits. That is plenty for one municipality's traffic (units take milliseconds); `lock_timeout` turns a stuck
 * holder into an error instead of a hang. Reads outside a unit of work never wait for the lock. Each write inside a
 * unit runs in a savepoint, so a rejected write (a duplicate, a version conflict) leaves the unit usable, as in the
 * other adapters.
 *
 * Read units (`store.read`, round 2 item 7, 23 Nov 2026) are `READ ONLY` transactions at `REPEATABLE READ`: every
 * statement in one sees the same snapshot (taken at its first statement), which is a state between two write units
 * because every write unit holds the schema's lock until it commits. They take no advisory lock, so a page that only
 * reads never queues behind a long write unit, and a writer never waits for readers (a read takes only ACCESS SHARE
 * table locks, which conflict with nothing a unit of work does). A write inside one is refused before it reaches the
 * database (ReadOnlyUnitError), and Postgres would refuse it too (SQLSTATE 25006).
 */

const MAX_LIMIT = 500;

type Queryable = Pick<pg.PoolClient, 'query'>;

interface Tx {
  client: pg.PoolClient;
  /** Tables this transaction created; they become known only if it commits. */
  created: Set<string>;
  /** One statement sequence at a time on the transaction's connection (savepoints must not interleave). */
  chain: Promise<unknown>;
  savepoints: number;
  /** Set once COMMIT or ROLLBACK is under way: a straggling statement must not run on a released connection. */
  ended: boolean;
  /** A read unit (`store.read`): no write lock, a READ ONLY snapshot, and every write refused. */
  readOnly: boolean;
}

export type MigrationMode = 'off' | 'check' | 'apply';

export interface PgStoreOptions {
  connectionString: string;
  /** Schema that holds the collection tables (created if missing). */
  schema?: string;
  /** Pool size per API instance. */
  max?: number;
  /** How the schema is managed (see the class comment). Default `off` (on-demand tables). */
  migrations?: MigrationMode;
  /** Milliseconds to wait for a connection (new or from the pool) before failing. Default 10 000. */
  connectionTimeoutMs?: number;
  /** Milliseconds a unit of work waits for the write lock (or a row lock) before failing. Default 30 000. */
  lockTimeoutMs?: number;
  /** Milliseconds a connection may sit idle inside a transaction before the server closes it. Default 60 000. */
  idleInTransactionTimeoutMs?: number;
}

export class PgStore implements DataStore {
  readonly kind = 'postgres' as const;
  readonly pool: pg.Pool;
  readonly schema: string;
  readonly migrations: MigrationMode;
  private readonly als = new AsyncLocalStorage<Tx>();
  private readonly known = new Set<string>();
  private readonly lockKey: number;
  private initialised: Promise<void> | null = null;
  private closed = false;

  constructor(
    options: PgStoreOptions,
    readonly clock: Clock,
    readonly ids: IdGen,
  ) {
    this.schema = options.schema ?? 'milagros';
    if (!IDENT.test(this.schema)) throw new Error(`invalid schema name ${this.schema}`);
    this.migrations = options.migrations ?? 'off';
    this.lockKey = schemaLockKey(this.schema);
    this.pool = new pg.Pool({
      connectionString: options.connectionString,
      max: options.max ?? 10,
      connectionTimeoutMillis: options.connectionTimeoutMs ?? 10_000,
      lock_timeout: options.lockTimeoutMs ?? 30_000,
      // A connection left idle inside a transaction (a crashed handler) would hold the write lock for every instance.
      idle_in_transaction_session_timeout: options.idleInTransactionTimeoutMs ?? 60_000,
    });
    // An idle client that loses its connection must not crash the process; the next query reconnects.
    this.pool.on('error', () => undefined);
  }

  repo<T extends Row>(spec: CollectionSpec<T>): Repository<T> {
    if (!IDENT.test(spec.name)) throw new Error(`invalid collection name ${spec.name}`);
    if (spec.name === MIGRATIONS_TABLE) throw new Error(`collection name ${MIGRATIONS_TABLE} is reserved`);
    return new PgRepository<T>(this, spec);
  }

  /**
   * With migrations on: once, before the first statement, apply (`apply`) or verify (`check`) the migrations and learn
   * the existing tables. A failure reaches every caller and is retried on the next use.
   */
  private init(): Promise<void> {
    if (this.migrations === 'off') return Promise.resolve();
    if (!this.initialised) {
      const ready = this.prepare();
      this.initialised = ready;
      ready.then(
        () => undefined,
        () => {
          if (this.initialised === ready) this.initialised = null;
        },
      );
    }
    return this.initialised;
  }

  private async prepare(): Promise<void> {
    if (this.migrations === 'apply') await migrate(this.pool, this.schema);
    const status = await migrationStatus(this.pool, this.schema);
    const problems = [...status.problems];
    if (!status.tracked) problems.push(`schema ${this.schema} has never been migrated`);
    else if (status.pending.length)
      problems.push(`schema ${this.schema} is missing migrations ${status.pending.map((m) => m.file).join(', ')}`);
    if (problems.length) {
      throw new MigrationError(
        `${problems.join('; ')}. Run \`npm run db:migrate\` with DATABASE_URL and DATABASE_SCHEMA=${this.schema} (or set DATABASE_MIGRATIONS=apply).`,
      );
    }
    const r = await this.pool.query<{ t: string }>('SELECT tablename AS t FROM pg_tables WHERE schemaname = $1', [this.schema]);
    for (const { t } of r.rows) this.known.add(t);
  }

  async run<R>(fn: (tx: RepositoryFactory) => Promise<R>): Promise<R> {
    this.assertOpen();
    const current = this.als.getStore();
    if (current?.readOnly) throw new ReadOnlyUnitError('store.run');
    if (current) return fn(this); // nested: join the outer unit of work
    return this.unit(fn, false);
  }

  /** A read-only unit of work: one snapshot, no write lock (see the class comment). Nested calls join the outer unit. */
  async read<R>(fn: (tx: RepositoryFactory) => Promise<R>): Promise<R> {
    this.assertOpen();
    if (this.als.getStore()) return fn(this); // nested: join the outer unit of work (read or write)
    return this.unit(fn, true);
  }

  private async unit<R>(fn: (tx: RepositoryFactory) => Promise<R>, readOnly: boolean): Promise<R> {
    await this.init();
    // The checked-out client has its own 'error' listener: a connection the server closes mid-unit fails this unit of
    // work instead of crashing the process.
    const { client, release } = await checkout(this.pool);
    const tx: Tx = { client, created: new Set(), chain: Promise.resolve(), savepoints: 0, ended: false, readOnly };
    /** Set when ROLLBACK itself fails: the connection is then broken and must not go back to the pool. */
    let broken: Error | undefined;
    try {
      if (readOnly) {
        // No advisory lock: the snapshot is enough for a consistent read, and writers never wait for it.
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      } else {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1, $2)', [WRITE_LOCK, this.lockKey]);
      }
      const result = await this.als.run(tx, () => fn(this));
      await tx.chain; // never rejects (see onConnection): only waits for statements still queued
      tx.ended = true;
      await client.query('COMMIT');
      for (const t of tx.created) this.known.add(t);
      return result;
    } catch (err) {
      // `fn` can fail while sibling statements (Promise.all) are still queued: let them finish on this connection
      // first, so none of them runs after the ROLLBACK, outside the transaction or on a released connection.
      await tx.chain;
      tx.ended = true;
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
      }
      throw err; // the caller's error, not the rollback's
    } finally {
      tx.ended = true;
      release(broken);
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
    if (!tx) {
      await this.init();
      return fn(this.pool, undefined);
    }
    const run = tx.chain.then(() => {
      // A statement issued after the unit committed or failed (a call that was not awaited inside `run`).
      if (tx.ended) throw new Error('unit of work already ended: await every repository call inside store.run');
      return fn(tx.client, tx);
    });
    // The queue keeps going after a failed statement; the failure still reaches this statement's caller via `run`.
    tx.chain = run.catch(() => undefined);
    return run;
  }

  /** A write: inside the caller's unit when there is one, else its own; always in a savepoint. */
  async write<R>(fn: (db: Queryable, tx: Tx) => Promise<R>, what = 'a write'): Promise<R> {
    const current = this.als.getStore();
    if (current?.readOnly) throw new ReadOnlyUnitError(what);
    if (!current) return this.run(() => this.write(fn, what));
    return this.onConnection(async (db, tx) => {
      const sp = `sp${++tx!.savepoints}`;
      // A table created inside this write disappears with the savepoint, so forget it too.
      const created = new Set(tx!.created);
      await db.query(`SAVEPOINT ${sp}`);
      try {
        const out = await fn(db, tx!);
        await db.query(`RELEASE SAVEPOINT ${sp}`);
        return out;
      } catch (err) {
        await db.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        tx!.created = created;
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
    const r = await db.query<{ t: string | null }>('SELECT to_regclass($1) AS t', [`"${this.schema}"."${name}"`]);
    const found = r.rows[0]?.t != null;
    if (found && !tx) this.known.add(name);
    else if (found) tx!.created.add(name);
    return found;
  }

  /**
   * Makes sure the collection's table exists before a write. Without migrations it creates the table and its indexes
   * inside the current write (rolled back with it); with migrations a missing table is a deployment error.
   */
  async ensure(db: Queryable, tx: Tx, spec: CollectionSpec<Row>): Promise<void> {
    if (await this.exists(db, tx, spec.name)) return;
    if (this.migrations !== 'off') {
      throw new MigrationError(
        `table ${this.schema}.${spec.name} does not exist: add a migration for it (npm run db:migration:new) and run npm run db:migrate`,
      );
    }
    await db.query(`CREATE SCHEMA IF NOT EXISTS "${this.schema}"`);
    for (const st of collectionDdl(spec, this.schema)) await db.query(st.sql);
    tx.created.add(spec.name);
  }

  async ready(): Promise<boolean> {
    if (this.closed) return false;
    try {
      await this.init();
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

  /**
   * Drops every collection (dev reset / tests). Without migrations the schema is dropped; with migrations the tables
   * are emptied and the schema and its migration history stay.
   */
  async clear(): Promise<void> {
    this.assertOpen();
    if (this.migrations === 'off') {
      await this.pool.query(`DROP SCHEMA IF EXISTS "${this.schema}" CASCADE`);
      this.known.clear();
      return;
    }
    await this.run(() =>
      this.onConnection(async (db) => {
        const r = await db.query<{ t: string }>('SELECT tablename AS t FROM pg_tables WHERE schemaname = $1 AND tablename <> $2', [
          this.schema,
          MIGRATIONS_TABLE,
        ]);
        if (r.rows.length) await db.query(`TRUNCATE ${r.rows.map(({ t }) => this.table(t)).join(', ')}`);
      }),
    );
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

  /** A write, in a savepoint of the caller's unit (refused inside a read unit). */
  private write<R>(fn: (db: Queryable, tx: Tx) => Promise<R>): Promise<R> {
    return this.store.write(fn, `a write to ${this.spec.name}`);
  }

  /** A read: empty when the table has never been written. */
  private read<R>(empty: R, fn: (db: Queryable) => Promise<R>): Promise<R> {
    return this.store.onConnection(async (db, tx) => {
      if (!(await this.store.exists(db, tx, this.spec.name))) return empty;
      try {
        return await fn(db);
      } catch (err) {
        throw this.mapError(err);
      }
    });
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

  /**
   * Only `fields` leave the database (round 2 item 8): the jsonb body is cut to those keys in SQL, so a read model or a
   * count over thousands of rows moves a few bytes per row instead of every row's whole body. A field the row does not
   * have reads back undefined (not null), as in the other adapters.
   */
  async project<K extends keyof T & string>(query: FindQuery<T>, fields: readonly K[]): Promise<Array<Pick<T, K>>> {
    return this.read([], async (db) => {
      const q = buildWhere(query);
      const dir = query.order === 'desc' ? 'DESC' : 'ASC';
      const limit = query.limit === undefined ? '' : ` LIMIT ${Math.max(0, Math.trunc(query.limit))}`;
      const keys = fields.filter((f) => !SYSTEM.has(f));
      const params = [...q.params, keys];
      const r = await db.query<{
        id: string;
        version: number;
        created_at: string;
        updated_at: string;
        data: Record<string, unknown> | null;
      }>(
        `SELECT id, version, created_at, updated_at, (SELECT jsonb_object_agg(e.k, e.v) FROM jsonb_each(data) AS e(k, v) WHERE e.k = ANY($${params.length}::text[])) AS data ` +
          `FROM ${this.t}${q.sql} ORDER BY created_at ${dir}, id ${dir}${limit}`,
        params,
      );
      return r.rows.map((row) => {
        const full = toRow<T>({ ...row, data: row.data ?? {} });
        const out = {} as Pick<T, K>;
        for (const f of fields) out[f] = full[f];
        return out;
      });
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

  async insert(data: NewRow<T>, opts?: InsertOptions): Promise<T> {
    return this.write(async (db, tx) => {
      await this.store.ensure(db, tx, this.spec as unknown as CollectionSpec<Row>);
      const now = this.store.clock.now().toISOString();
      const { id: given, ...rest } = data as NewRow<T> & { id?: string };
      const id = given ?? this.store.ids.uuid();
      const body = stripSystem(rest as Record<string, unknown>);
      try {
        const r = await db.query(
          `INSERT INTO ${this.t} (id, version, created_at, updated_at, data) VALUES ($1, 1, $2, $4, $3::jsonb) ` +
            'RETURNING id, version, created_at, updated_at, data',
          [id, opts?.created_at ?? now, JSON.stringify(body), now],
        );
        return toRow<T>(r.rows[0]);
      } catch (err) {
        throw this.mapError(err);
      }
    });
  }

  async update(id: string, patch: Patch<T>, expectedVersion?: number): Promise<T> {
    return this.write(async (db) => {
      const current = await this.locked(db, id);
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new VersionConflictError(this.spec.name, id, expectedVersion, current.version);
      }
      const merged = applyPatch(dataOf(current), patch);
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
    await this.write(async (db) => {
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

  /**
   * Postgres errors the port names: unique violations become UniqueViolationError (naming the key's fields), and text
   * Postgres cannot store (jsonb and text reject U+0000, which JSON allows) becomes InvalidValueError (a 400, not a
   * 500). Everything else (connection loss, timeouts) is rethrown unchanged.
   */
  private mapError(err: unknown): unknown {
    const e = err as { code?: string; constraint?: string };
    if (e?.code === '22P05' || e?.code === '22021')
      return new InvalidValueError(`${this.spec.name}: text must not contain the NUL character (U+0000)`);
    if (e?.code !== '23505') return err;
    if (e.constraint?.endsWith('_pkey')) return new UniqueViolationError(this.spec.name, ['id']);
    const m = /__u(\d+)$/.exec(e.constraint ?? '');
    const fields = m ? (this.spec.unique?.[Number(m[1])] ?? []) : [];
    return new UniqueViolationError(this.spec.name, fields as readonly string[]);
  }
}

// ---------------------------------------------------------------- helpers

function stripSystem(o: Record<string, unknown>): Record<string, unknown> {
  const { id: _i, version: _v, created_at: _c, updated_at: _u, ...rest } = o;
  return rest;
}

/**
 * The memory adapter's merge (`{...current, ...patch}`) on the jsonb body: a key patched to `undefined` is removed
 * (as it reads back undefined there), every other value goes through JSON as it would be stored.
 */
function applyPatch(current: Record<string, unknown>, patch: object | null | undefined): Record<string, unknown> {
  const out = { ...current };
  for (const [k, v] of Object.entries(stripSystem((patch ?? {}) as Record<string, unknown>))) {
    if (v === undefined) delete out[k];
    else out[k] = JSON.parse(JSON.stringify(v)) as unknown;
  }
  return out;
}

function dataOf(row: Row): Record<string, unknown> {
  return stripSystem(row as unknown as Record<string, unknown>);
}

function toRow<T extends Row>(r: {
  id: string;
  version: number;
  created_at: string;
  updated_at: string;
  data: Record<string, unknown>;
}): T {
  return { ...r.data, id: r.id, version: r.version, created_at: r.created_at, updated_at: r.updated_at } as unknown as T;
}

/**
 * WHERE for the portable query shape. Equality compares jsonb (strings, numbers, booleans, arrays and objects; a
 * missing field never equals null, as in the other adapters). IN with an empty list matches nothing. Range is a
 * half-open byte-order comparison on a string field.
 *
 * Postgres text and jsonb cannot hold U+0000, so no stored value contains it: an equality or IN value containing it
 * matches nothing (rather than failing), and a range bound is cut at its first U+0000, which is exact for the
 * strings that can be stored (an `lt` of `at` plus U+0000 means "<= at"; a `gte` of `at` plus U+0000 means "> at").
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
    if (hasNul(v)) parts.push('FALSE');
    else if (SYSTEM.has(k)) parts.push(v === null ? 'FALSE' : `${k} = ${p(v)}`);
    else parts.push(`data->${lit(k)} = ${p(JSON.stringify(v))}::jsonb`);
  }
  for (const [k, vs] of Object.entries((q.in ?? {}) as Record<string, ReadonlyArray<unknown> | undefined>)) {
    if (!vs) continue;
    if (vs.length === 0) {
      parts.push('FALSE');
      continue;
    }
    if (SYSTEM.has(k)) {
      parts.push(`${k} = ANY(${p(vs.filter((v) => v !== undefined && !hasNul(v)))})`);
      continue;
    }
    // As in the other adapters, `undefined` in the list matches a row without the field (not an explicit null),
    // e.g. `{command_managed: [false, undefined]}` for rows written before the field existed.
    const values = vs.filter((v) => v !== undefined && !hasNul(v));
    const terms = values.length ? [`data->${lit(k)} = ANY(${p(values.map((v) => JSON.stringify(v)))}::jsonb[])`] : [];
    if (vs.includes(undefined)) terms.push(`NOT (data ? ${lit(k)})`);
    parts.push(terms.length === 0 ? 'FALSE' : terms.length === 1 ? terms[0]! : `(${terms.join(' OR ')})`);
  }
  if (q.range) {
    const f = q.range.field;
    const col = SYSTEM.has(f) ? f : `(data->>${lit(f)}) COLLATE "C"`;
    if (!SYSTEM.has(f)) parts.push(`jsonb_typeof(data->${lit(f)}) = 'string'`);
    const bound = (v: string, open: string, closed: string) => {
      const cut = v.indexOf(NUL);
      parts.push(cut < 0 ? `${col} ${open} ${p(v)}` : `${col} ${closed} ${p(v.slice(0, cut))}`);
    };
    if (q.range.gte !== undefined) bound(q.range.gte, '>=', '>');
    if (q.range.lt !== undefined) bound(q.range.lt, '<', '<=');
  }
  return { sql: parts.length ? ` WHERE ${parts.join(' AND ')}` : '', params };
}

const NUL = String.fromCharCode(0);
/**
 * Whether a filter value holds U+0000 anywhere (in a string, or in a key or string inside an array or object). Such a
 * value can never equal a stored one, so it matches nothing, as on the other adapters. (JSON.stringify escapes U+0000 as
 * `\u0000`, so the serialised text cannot be searched for the character itself.)
 */
function hasNul(v: unknown): boolean {
  if (typeof v === 'string') return v.includes(NUL);
  if (Array.isArray(v)) return v.some(hasNul);
  if (v !== null && typeof v === 'object') return Object.entries(v).some(([k, x]) => k.includes(NUL) || hasNul(x));
  return false;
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
