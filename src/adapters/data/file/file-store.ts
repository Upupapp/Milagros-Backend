import {
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { AppError } from '../../../lib/errors.ts';
import type { Clock } from '../../../ports/clock.ts';
import type { IdGen } from '../../../ports/idgen.ts';
import type { Row, RepositoryFactory } from '../../../ports/repository.ts';
import { MemoryEngine, type ChangedCollection } from '../memory/engine.ts';

const LOCK = '.lock';
/**
 * Data dirs this process has locked. A lock file naming this process's pid that is NOT in this set was left by an
 * earlier process that had the same pid: in a container the server is always pid 1, so a container stopped before
 * it could release its lock leaves "pid 1" behind for the next one (staging outage, 3 Dec 2026).
 */
const HELD = new Set<string>();
const FORMAT = 1;
const COMMIT = '.transaction.pending';
/**
 * Collections that only ever grow. Their new rows go to the end of a second file, `<collection>.added.ndjson` (one line
 * per commit: a JSON array of rows), instead of writing the whole collection again. The audit log gets a row for every
 * look at people's data: on staging each such look took 0.5 to 1 second, and more every week (29 Dec 2026). The name
 * doesn't end in .json, so a reader of whole collections never takes it for one. Closing the store puts the lines into
 * `<collection>.json` and removes the second file, so an older server version finds everything where it looks.
 */
const GROWING: ReadonlySet<string> = new Set(['audit_log']);
export const ADDED = '.added.ndjson';

interface CollectionFile {
  format: number;
  collection: string;
  rows: Row[];
  /** In a pending commit: the rows hold everything, so the collection's second file has to go. */
  replaces?: true;
}

/** In a pending commit: rows for the end of a growing collection's second file, which was `at` bytes long before. */
interface AddedPart {
  format: number;
  collection: string;
  added: Row[];
  at: number;
}

export class DataDirLockedError extends Error {}

/**
 * JSON-file data store for local dev: one file per collection under DATA_DIR (`<collection>.json`), loaded at open.
 * Each unit of work writes every changed collection to a temp file (fsync) and then renames them all into place,
 * so a crash never leaves a half-written file. A growing collection's new rows are added to a second file (GROWING).
 * A `.lock` file (holding the pid) keeps a second process out.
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
  /** Length in bytes of each growing collection's second file; missing when there is none. */
  private readonly addedSize = new Map<string, number>();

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
      if (strict && readdirSync(store.dir).some((n) => n.endsWith(ADDED)))
        throw new AppError(503, 'ARRIVAL_STORE_UNSAFE', 'These records cannot be used for sample actions. Start a new sample set.');
      store.verifyIntegrity();
      if (!strict) store.recoverCommit();
      store.loadAll();
      if (!strict) store.loadAdded();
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

  /**
   * Rows of a second file that was left by a server that stopped without closing its store. A row the collection's own
   * file has too is older there or the same, so that file wins. Afterwards everything is in the one file again.
   */
  private loadAdded(): void {
    for (const collection of GROWING) {
      const file = this.addedFile(collection);
      if (!existsSync(file)) continue;
      const known = this.coll(collection).rows;
      const { rows, size } = readAdded(file);
      this.load(
        collection,
        rows.filter((r) => !known.has(r.id)),
      );
      this.addedSize.set(collection, size);
    }
    this.foldAdded();
  }

  /**
   * Writes each growing collection whole and removes its second file. A crash in between only leaves rows twice. When it
   * fails (a full disk) nothing is lost: the second file stays in use, and the next close or start tries again.
   */
  private foldAdded(): void {
    for (const collection of [...this.addedSize.keys()]) {
      const file = join(this.dir, `${collection}.json`);
      const tmp = `${file}.tmp-${process.pid}`;
      try {
        writeWhole(tmp, collectionText(collection, [...this.coll(collection).rows.values()]) + '\n');
        renameSync(tmp, file);
        rmSync(this.addedFile(collection));
        this.addedSize.delete(collection);
      } catch {
        rmSync(tmp, { force: true });
      }
    }
  }

  private addedFile(collection: string): string {
    return join(this.dir, collection + ADDED);
  }

  protected override async persist(changed: Map<string, ChangedCollection>): Promise<void> {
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

  private async persistCollections(changed: Map<string, ChangedCollection>): Promise<void> {
    const staged: [string, string][] = [];
    /** What the redo record says about each collection, as JSON. */
    const parts: string[] = [];
    const lines: AddedPart[] = [];
    /** Growing collections that are written whole now: their second file is out of date with this commit. */
    const replaced: string[] = [];
    try {
      for (const [collection, change] of changed) {
        if (!/^[a-z0-9_]+$/.test(collection)) throw new Error(`bad collection name ${collection}`);
        if (!this.strict && change.added && GROWING.has(collection)) {
          if (!change.added.length) continue;
          const line: AddedPart = { format: FORMAT, collection, added: change.added, at: this.addedSize.get(collection) ?? 0 };
          lines.push(line);
          parts.push(JSON.stringify(line));
          continue;
        }
        const file = join(this.dir, `${collection}.json`);
        const tmp = `${file}.tmp-${process.pid}`;
        const rows = change.rows();
        const text = collectionText(collection, rows);
        const replaces = this.addedSize.has(collection);
        if (replaces) replaced.push(collection);
        parts.push(replaces ? collectionText(collection, rows, true) : text);
        staged.push([tmp, file]);
        writeWhole(tmp, text + '\n');
      }
    } catch (err) {
      for (const [tmp] of staged) rmSync(tmp, { force: true });
      throw err;
    }
    if (!parts.length) return;
    // One change to one file is complete or absent by itself: it needs no redo record.
    if (!this.strict && parts.length === 1 && !replaced.length) {
      if (lines[0]) return this.addAlone(lines[0]);
      const [tmp, file] = staged[0]!;
      try {
        renameSync(tmp, file);
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
      return;
    }
    // This fsynced redo record is the durable commit point for ALL changed collections.
    // A crash/lost response thereafter is ambiguous, not proof of rollback; restart finishes it once.
    const pending = join(this.dir, COMMIT),
      journal = pending + '.tmp-' + process.pid;
    try {
      writeWhole(journal, `{"format":${FORMAT},"collections":[${parts.join(',')}]}`);
      renameSync(journal, pending);
      for (const [tmp, file] of staged) renameSync(tmp, file);
      for (const line of lines) this.addedSize.set(line.collection, writeAdded(this.addedFile(line.collection), line));
      for (const collection of replaced) {
        rmSync(this.addedFile(collection));
        this.addedSize.delete(collection);
      }
      rmSync(pending);
    } catch (error) {
      this.commitFailed = true;
      throw error;
    }
  }

  /** A commit that is one line: the line is the commit. When it can't be written it is taken back, or the store stops. */
  private addAlone(line: AddedPart): void {
    const file = this.addedFile(line.collection);
    try {
      this.addedSize.set(line.collection, writeAdded(file, line));
    } catch (err) {
      try {
        if (existsSync(file) && statSync(file).size !== line.at) truncateSync(file, line.at);
      } catch {
        this.commitFailed = true;
      }
      throw err;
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
    const collections = commit.collections.map((part: unknown): CollectionFile | AddedPart => {
      if (
        !isRecord(part) ||
        part.format !== FORMAT ||
        typeof part.collection !== 'string' ||
        !/^[a-z0-9_]+$/.test(part.collection) ||
        names.has(part.collection)
      )
        throw new Error('Invalid pending transaction collection');
      const adds = 'added' in part;
      if (!Array.isArray(adds ? part.added : part.rows)) throw new Error('Invalid pending transaction collection');
      if (adds) {
        const file = this.addedFile(part.collection);
        const size = existsSync(file) ? statSync(file).size : 0;
        if (!GROWING.has(part.collection) || !Number.isSafeInteger(part.at) || Number(part.at) < 0 || Number(part.at) > size)
          throw new Error('Invalid pending transaction addition');
      }
      names.add(part.collection);
      const ids = new Set<string>();
      for (const row of (adds ? part.added : part.rows) as unknown[]) {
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
      return part as unknown as CollectionFile | AddedPart;
    });
    for (const part of collections) {
      if ('added' in part) {
        writeAdded(this.addedFile(part.collection), part);
        continue;
      }
      const file = join(this.dir, part.collection + '.json'),
        tmp = file + '.recover-' + process.pid;
      writeWhole(tmp, collectionText(part.collection, part.rows) + '\n');
      renameSync(tmp, file);
      if (part.replaces) rmSync(this.addedFile(part.collection), { force: true });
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
    // Not after an interrupted commit: what is in memory is then older than the pending record.
    if (!this.commitFailed) this.foldAdded();
    this.releaseLock();
  }
}

/** A collection's file: one row on each line, so it stays readable without the cost of indenting every field. */
function collectionText(collection: string, rows: Row[], replaces = false): string {
  const head = `{"format":${FORMAT},"collection":${JSON.stringify(collection)},${replaces ? '"replaces":true,' : ''}"rows":[`;
  return rows.length ? `${head}\n${rows.map((r) => JSON.stringify(r)).join(',\n')}\n]}` : `${head}]}`;
}

function writeWhole(file: string, text: string): void {
  const fd = openSync(file, 'w');
  try {
    writeAll(fd, Buffer.from(text, 'utf8'), 0);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** writeSync may write less than it was given (a nearly full disk): then the rest follows, or it throws. */
function writeAll(fd: number, bytes: Buffer, at: number): void {
  let done = 0;
  while (done < bytes.length) done += writeSync(fd, bytes, done, bytes.length - done, at + done);
}

/** Puts the line right after the first `at` bytes, whatever stood there, and returns the new length. */
function writeAdded(file: string, part: AddedPart): number {
  const line = Buffer.from(JSON.stringify(part.added) + '\n', 'utf8');
  const fd = openSync(file, existsSync(file) ? 'r+' : 'w');
  try {
    ftruncateSync(fd, part.at);
    writeAll(fd, line, part.at);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return part.at + line.length;
}

/**
 * The rows of a second file. Only its last line can be incomplete (the server stopped while writing it, so nobody was
 * told that it was saved): that one is left out. Anything else that can't be read stops the start.
 */
function readAdded(file: string): { rows: Row[]; size: number } {
  const lines = readFileSync(file, 'utf8').split('\n');
  const torn = lines.pop() !== '';
  const rows = new Map<string, Row>();
  /** Bytes of the complete lines: the next line goes right behind them. */
  let size = 0;
  lines.forEach((line, i) => {
    let part: unknown;
    try {
      part = JSON.parse(line);
    } catch (err) {
      if (i === lines.length - 1 && !torn) return;
      throw new Error(`${file}: line ${i + 1} is not a Milagros data line`, { cause: err });
    }
    if (!Array.isArray(part) || !part.every((r) => isRecord(r) && typeof r.id === 'string' && r.id))
      throw new Error(`${file}: line ${i + 1} is not a Milagros data line`);
    for (const row of part as Row[]) rows.set(row.id, row);
    size += Buffer.byteLength(line, 'utf8') + 1;
  });
  return { rows: [...rows.values()], size };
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
