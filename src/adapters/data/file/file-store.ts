import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { AppError } from '../../../lib/errors.ts';
import type { Clock } from '../../../ports/clock.ts';
import type { IdGen } from '../../../ports/idgen.ts';
import type { Row, RepositoryFactory } from '../../../ports/repository.ts';
import { MemoryEngine } from '../memory/engine.ts';

const LOCK = '.lock';
/**
 * Data dirs this process has locked. A lock file naming this process's pid that is NOT in this set was left by an
 * earlier process that had the same pid: in a container the server is always pid 1, so a container stopped before
 * it could release its lock leaves "pid 1" behind for the next one (staging outage, 3 Dec 2026).
 */
const HELD = new Set<string>();
const FORMAT = 1;
const COMMIT = '.transaction.pending';

interface CollectionFile {
  format: number;
  collection: string;
  rows: Row[];
}

export class DataDirLockedError extends Error {}

/**
 * JSON-file data store for local dev: one file per collection under DATA_DIR (`<collection>.json`), loaded at open.
 * Each unit of work writes every changed collection to a temp file (fsync) and then renames them all into place,
 * so a crash never leaves a half-written file. A `.lock` file (holding the pid) keeps a second process out.
 * Single-process and NOT for real data; the Postgres adapter replaces it in the infrastructure phase.
 */
export class FileStore extends MemoryEngine {
  override readonly kind = 'file' as const;
  readonly dir: string;
  protected override readonly persistsRows = true;
  private locked = false;
  private commitFailed = false;
  private unsafe = false;
  private strict = false;

  private constructor(dir: string, clock: Clock, ids: IdGen) {
    super(clock, ids);
    this.dir = resolve(dir);
  }

  static open(dir: string, clock: Clock, ids: IdGen, strict = false): FileStore {
    const store = new FileStore(dir, clock, ids);
    store.strict = strict;
    mkdirSync(store.dir, { recursive: true });
    store.acquireLock();
    try {
      if (!strict && (existsSync(join(store.dir, '.arrival-integrity')) || existsSync(join(store.dir, '.arrival-persist-incomplete'))))
        throw new AppError(503, 'ARRIVAL_STORE_UNSAFE', 'These sample records cannot be reopened while their protection is switched off.');
      store.verifyIntegrity();
      if (!strict) store.recoverCommit();
      store.loadAll();
    } catch (err) {
      store.releaseLock();
      throw err;
    }
    return store;
  }

  private loadAll(): void {
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith('.json')) continue;
      const parsed = JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as CollectionFile;
      if (parsed.format !== FORMAT || typeof parsed.collection !== 'string' || !Array.isArray(parsed.rows)) {
        throw new Error(`${name}: not a Milagros data file (format ${String(parsed.format)})`);
      }
      this.load(parsed.collection, parsed.rows);
    }
  }

  protected override async persist(changed: Map<string, Row[]>): Promise<void> {
    this.verifyIntegrity();
    if (this.strict) {
      const fd = openSync(join(this.dir, '.arrival-persist-incomplete'), 'wx');
      try {
        writeSync(fd, 'Incomplete multi-collection synthetic commit; refuse recovery inference\n');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    try {
      await this.persistCollections(changed);
      if (this.strict) {
        const expected: Record<string, string> = {};
        for (const n of readdirSync(this.dir)
          .filter((n) => n.endsWith('.json'))
          .sort())
          expected[n] = createHash('sha256')
            .update(readFileSync(join(this.dir, n)))
            .digest('hex');
        const tmp = join(this.dir, '.arrival-integrity.tmp'),
          fd = openSync(tmp, 'w');
        try {
          writeSync(fd, JSON.stringify(expected));
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        renameSync(tmp, join(this.dir, '.arrival-integrity'));
        rmSync(join(this.dir, '.arrival-persist-incomplete'));
      }
    } catch (e) {
      if (this.strict) this.unsafe = true;
      throw e;
    }
  }

  private verifyIntegrity() {
    if (!this.strict) return;
    if (this.unsafe || existsSync(join(this.dir, '.arrival-persist-incomplete')) || existsSync(join(this.dir, COMMIT)))
      throw new AppError(
        503,
        'ARRIVAL_STORE_UNSAFE',
        'The sample records were interrupted, so all sample actions are paused. Nothing was reset; check the list before you try again.',
      );
    const seal = join(this.dir, '.arrival-integrity'),
      files = readdirSync(this.dir)
        .filter((n) => n.endsWith('.json'))
        .sort();
    if (!existsSync(seal)) {
      if (files.length)
        throw new AppError(503, 'ARRIVAL_STORE_UNSAFE', 'These records cannot be used for sample actions. Start a new sample set.');
      return;
    }
    try {
      const expected = JSON.parse(readFileSync(seal, 'utf8')) as Record<string, string>;
      if (JSON.stringify(Object.keys(expected).sort()) !== JSON.stringify(files)) throw new Error('Collection set changed');
      for (const n of files)
        if (
          createHash('sha256')
            .update(readFileSync(join(this.dir, n)))
            .digest('hex') !== expected[n]
        )
          throw new Error('Collection checksum changed');
    } catch {
      this.unsafe = true;
      throw new AppError(
        503,
        'ARRIVAL_STORE_UNSAFE',
        'The sample records cannot be checked right now, so nothing is assumed about earlier actions. Try again shortly.',
      );
    }
  }

  private async persistCollections(changed: Map<string, Row[]>): Promise<void> {
    const staged: [string, string][] = [];
    try {
      for (const [collection, rows] of changed) {
        if (!/^[a-z0-9_]+$/.test(collection)) throw new Error(`bad collection name ${collection}`);
        const file = join(this.dir, `${collection}.json`);
        const tmp = `${file}.tmp-${process.pid}`;
        const body: CollectionFile = { format: FORMAT, collection, rows };
        const fd = openSync(tmp, 'w');
        try {
          writeSync(fd, JSON.stringify(body, null, 1) + '\n');
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        staged.push([tmp, file]);
      }
    } catch (err) {
      for (const [tmp] of staged) rmSync(tmp, { force: true });
      throw err;
    }
    // This fsynced redo record is the durable commit point for ALL changed collections.
    // A crash/lost response thereafter is ambiguous, not proof of rollback; restart finishes it once.
    const pending = join(this.dir, COMMIT),
      journal = pending + '.tmp-' + process.pid;
    try {
      const fd = openSync(journal, 'w');
      try {
        writeSync(
          fd,
          JSON.stringify({ format: FORMAT, collections: [...changed].map(([collection, rows]) => ({ format: FORMAT, collection, rows })) }),
        );
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(journal, pending);
      for (const [tmp, file] of staged) renameSync(tmp, file);
      rmSync(pending);
    } catch (error) {
      this.commitFailed = true;
      throw error;
    }
  }

  private recoverCommit(): void {
    const pending = join(this.dir, COMMIT);
    if (!existsSync(pending)) return;
    const commit: unknown = JSON.parse(readFileSync(pending, 'utf8'));
    if (!isRecord(commit) || commit.format !== FORMAT || !Array.isArray(commit.collections) || !commit.collections.length)
      throw new Error('Invalid pending transaction; preserve data for review');
    // Validate EVERY entry before touching any collection, including later entries.
    const names = new Set<string>();
    const collections: CollectionFile[] = commit.collections.map((part: unknown) => {
      if (
        !isRecord(part) ||
        part.format !== FORMAT ||
        typeof part.collection !== 'string' ||
        !/^[a-z0-9_]+$/.test(part.collection) ||
        !Array.isArray(part.rows) ||
        names.has(part.collection)
      )
        throw new Error('Invalid pending transaction collection');
      names.add(part.collection);
      const ids = new Set<string>();
      for (const row of part.rows as unknown[]) {
        if (
          !isRecord(row) ||
          typeof row.id !== 'string' ||
          !row.id.length ||
          ids.has(row.id) ||
          !Number.isSafeInteger(row.version) ||
          Number(row.version) < 1 ||
          typeof row.created_at !== 'string' ||
          !Number.isFinite(Date.parse(row.created_at)) ||
          typeof row.updated_at !== 'string' ||
          !Number.isFinite(Date.parse(row.updated_at))
        )
          throw new Error('Invalid pending transaction row');
        ids.add(row.id);
      }
      return part as unknown as CollectionFile;
    });
    for (const part of collections) {
      const file = join(this.dir, part.collection + '.json'),
        tmp = file + '.recover-' + process.pid,
        fd = openSync(tmp, 'w');
      try {
        writeSync(fd, JSON.stringify(part, null, 1) + '\n');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, file);
    }
    rmSync(pending);
  }

  override async run<R>(fn: (tx: RepositoryFactory) => Promise<R>): Promise<R> {
    this.verifyIntegrity();
    return super.run(async (tx) => {
      this.verifyIntegrity();
      if (this.commitFailed) throw new Error('Durable commit interrupted; close and restart before further access');
      return fn(tx);
    });
  }

  /** A read unit refuses the same interrupted or unsafe store a write unit does. */
  override async read<R>(fn: (tx: RepositoryFactory) => Promise<R>): Promise<R> {
    this.verifyIntegrity();
    return super.read(async (tx) => {
      this.verifyIntegrity();
      if (this.commitFailed) throw new Error('Durable commit interrupted; close and restart before further access');
      return fn(tx);
    });
  }

  private acquireLock(): void {
    const path = join(this.dir, LOCK);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(path, 'wx');
        writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
        closeSync(fd);
        this.locked = true;
        HELD.add(resolve(this.dir));
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        const holder = readLockPid(path);
        if (holder !== null && holder !== process.pid && isAlive(holder)) {
          throw new DataDirLockedError(`data dir ${this.dir} is in use by process ${holder}`);
        }
        if (holder === process.pid && HELD.has(resolve(this.dir))) {
          throw new DataDirLockedError(`data dir ${this.dir} is already open in this process`);
        }
        rmSync(path, { force: true }); // stale lock from a process that died (tsx watch restart, a stopped container)
      }
    }
    throw new DataDirLockedError(`could not lock ${this.dir}`);
  }

  private releaseLock(): void {
    if (!this.locked) return;
    rmSync(join(this.dir, LOCK), { force: true });
    HELD.delete(resolve(this.dir));
    this.locked = false;
  }

  override async ready(): Promise<boolean> {
    try {
      this.verifyIntegrity();
    } catch (e) {
      if (e instanceof AppError && e.code === 'ARRIVAL_STORE_UNSAFE') return false;
      throw e;
    }
    return !this.commitFailed && (await super.ready()) && this.locked && existsSync(this.dir);
  }

  override async close(): Promise<void> {
    if (!this.locked) return;
    await super.run(async () => undefined); // wait even when an interrupted commit fenced requests
    await super.close();
    this.releaseLock();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readLockPid(path: string): number | null {
  try {
    const pid = (JSON.parse(readFileSync(path, 'utf8')) as { pid?: unknown }).pid;
    return typeof pid === 'number' ? pid : null;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
