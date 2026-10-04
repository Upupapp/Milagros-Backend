import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Clock } from '../../../ports/clock.ts';
import type { IdGen } from '../../../ports/idgen.ts';
import type { Row } from '../../../ports/repository.ts';
import { MemoryEngine } from '../memory/engine.ts';

const LOCK = '.lock';
const FORMAT = 1;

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
  private locked = false;

  private constructor(dir: string, clock: Clock, ids: IdGen) {
    super(clock, ids);
    this.dir = resolve(dir);
  }

  static open(dir: string, clock: Clock, ids: IdGen): FileStore {
    const store = new FileStore(dir, clock, ids);
    mkdirSync(store.dir, { recursive: true });
    store.acquireLock();
    try {
      store.load();
    } catch (err) {
      store.releaseLock();
      throw err;
    }
    return store;
  }

  private load(): void {
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith('.json')) continue;
      const parsed = JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as CollectionFile;
      if (parsed.format !== FORMAT || typeof parsed.collection !== 'string' || !Array.isArray(parsed.rows)) {
        throw new Error(`${name}: not a Milagros data file (format ${String(parsed.format)})`);
      }
      this.committed.set(parsed.collection, new Map(parsed.rows.map((r) => [r.id, r])));
    }
  }

  protected override async persist(changed: Map<string, Map<string, Row>>): Promise<void> {
    const staged: [string, string][] = [];
    try {
      for (const [collection, coll] of changed) {
        if (!/^[a-z0-9_]+$/.test(collection)) throw new Error(`bad collection name ${collection}`);
        const file = join(this.dir, `${collection}.json`);
        const tmp = `${file}.tmp-${process.pid}`;
        const body: CollectionFile = { format: FORMAT, collection, rows: [...coll.values()] };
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
    for (const [tmp, file] of staged) renameSync(tmp, file);
  }

  private acquireLock(): void {
    const path = join(this.dir, LOCK);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(path, 'wx');
        writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
        closeSync(fd);
        this.locked = true;
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        const holder = readLockPid(path);
        if (holder !== null && holder !== process.pid && isAlive(holder)) {
          throw new DataDirLockedError(`data dir ${this.dir} is in use by process ${holder}`);
        }
        if (holder === process.pid) throw new DataDirLockedError(`data dir ${this.dir} is already open in this process`);
        rmSync(path, { force: true }); // stale lock from a process that died (e.g. tsx watch restart)
      }
    }
    throw new DataDirLockedError(`could not lock ${this.dir}`);
  }

  private releaseLock(): void {
    if (!this.locked) return;
    rmSync(join(this.dir, LOCK), { force: true });
    this.locked = false;
  }

  override async ready(): Promise<boolean> {
    return (await super.ready()) && this.locked && existsSync(this.dir);
  }

  override async close(): Promise<void> {
    await this.run(async () => undefined); // wait for in-flight writers
    await super.close();
    this.releaseLock();
  }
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
