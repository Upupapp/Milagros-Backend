import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { CollectionSpec, DataStore, Repository, RepositoryFactory, Row } from '../ports/repository.ts';
import type { StorageProvider } from '../ports/storage.ts';

/**
 * Object storage is never called inside a unit of work.
 *
 * On Postgres a unit of work holds the schema's write lock until it commits, so an object storage call inside one (a
 * slow or hanging bucket) made every other writer wait, then fail on `lock_timeout`, and could outlast
 * `idle_in_transaction_session_timeout` (QA D1). So:
 *
 * - Writes store the object first and record the row in a unit of work afterwards (files `storeThenRecord`); deletes
 *   remove the object after the change committed (`removeStoredObjects`) or leave it to the orphan sweep.
 * - Reads inside a unit of work go through `readObject` / `objectIntact`. The first time a unit asks for an object the
 *   answer is not known: `objectIntact` answers false for now and `readObject` stops the unit. The unit is then rolled
 *   back, the objects it asked for are read with no unit of work open, and the unit runs again with the answers
 *   (`withUnitObjects`). A unit that reads no object runs once, exactly as before. A unit that reads some runs at
 *   least twice, so it must not have effects outside the data store (units already must not: a rolled-back unit
 *   would leave them behind too); request state it counts (the audit invariant's rows) registers an `undoOnRerun`.
 * - Every other storage call made inside a unit of work is a programming error (`onMisuse`): the tests fail on it;
 *   elsewhere it is logged and still runs.
 */

/** Stops a unit of work whose answer is not known yet; `withUnitObjects` rolls it back and runs it again. */
class ObjectsNeeded extends Error {
  constructor() {
    super('stored objects needed: read outside the unit of work and run it again');
    this.name = 'ObjectsNeeded';
  }
}

interface Need {
  kind: 'bytes' | 'intact';
  key: string;
  size: number;
  sha256: string;
}

interface UnitObjects {
  bytes: Map<string, Buffer | null | Error>;
  intact: Map<string, boolean | Error>;
  missing: Map<string, Need>;
  /** Undo steps for request state this run changed (audit counters), applied before the unit runs again. */
  undo: Array<() => void>;
}

const unit = new AsyncLocalStorage<UnitObjects>();

/** How often one unit of work may be run again for objects it had not asked for before. */
const MAX_ROUNDS = 10;

const intactId = (f: StoredFile) => `${f.key}\n${f.size}\n${f.sha256}`;

interface StoredFile {
  key: string;
  size: number;
  sha256: string;
}

function digestMatches(bytes: Buffer | null, file: StoredFile): boolean {
  return !!bytes && bytes.length === file.size && createHash('sha256').update(bytes).digest('hex') === file.sha256;
}

/** The object's bytes (null when it does not exist). Inside a unit of work they are read before the unit's next run. */
export async function readObject(storage: StorageProvider, key: string): Promise<Buffer | null> {
  const objects = unit.getStore();
  if (!objects) return storage.get(key);
  if (objects.bytes.has(key)) {
    const known = objects.bytes.get(key)!;
    if (known instanceof Error) throw known;
    return known;
  }
  objects.missing.set(`bytes\n${key}`, { kind: 'bytes', key, size: 0, sha256: '' });
  throw new ObjectsNeeded();
}

/**
 * Whether the file's object exists with its recorded size and SHA-256 (original evidence availability). Inside a unit
 * of work the first answer is a provisional false; the unit then runs again with the real answer, and only a boolean
 * is kept between the runs, never the bytes.
 */
export async function objectIntact(storage: StorageProvider, file: StoredFile): Promise<boolean> {
  const objects = unit.getStore();
  if (!objects) return digestMatches(await storage.get(file.key), file);
  const id = intactId(file);
  if (objects.intact.has(id)) {
    const known = objects.intact.get(id)!;
    if (known instanceof Error) throw known;
    return known;
  }
  objects.missing.set(`intact\n${id}`, { kind: 'intact', key: file.key, size: file.size, sha256: file.sha256 });
  return false;
}

/** Inside a unit of work: `undo` reverts a change to request state if the unit is rolled back to run again. */
export function undoOnRerun(undo: () => void): void {
  unit.getStore()?.undo.push(undo);
}

/**
 * Wraps the data store and object storage the app uses (container.ts): units of work run as described above, and a
 * storage call made directly inside a unit of work goes to `onMisuse` first.
 */
export function withUnitObjects(store: DataStore, storage: StorageProvider, onMisuse: (operation: string) => void): { store: DataStore; storage: StorageProvider } {
  const guard = (operation: string) => {
    if (unit.getStore()) onMisuse(operation);
  };
  const guarded: StorageProvider = {
    kind: storage.kind,
    put: (key, data) => (guard('put'), storage.put(key, data)),
    get: (key) => (guard('get'), storage.get(key)),
    delete: (key) => (guard('delete'), storage.delete(key)),
    list: () => (guard('list'), storage.list()),
    ...(storage.close ? { close: () => storage.close!() } : {}),
  };

  /** Reads what the rolled-back run asked for, with no unit of work open (through `guarded`, so tests can wrap it). */
  async function fetch(objects: UnitObjects): Promise<void> {
    for (const need of objects.missing.values()) {
      let bytes: Buffer | null | Error;
      try {
        bytes = await guarded.get(need.key);
      } catch (err) {
        bytes = err instanceof Error ? err : new Error(String(err));
      }
      if (need.kind === 'bytes') objects.bytes.set(need.key, bytes);
      else objects.intact.set(intactId(need), bytes instanceof Error ? bytes : digestMatches(bytes, need));
    }
    objects.missing.clear();
  }

  async function run<R>(fn: (tx: RepositoryFactory) => Promise<R>): Promise<R> {
    if (unit.getStore()) return store.run(fn); // nested: joins the outer unit of work
    const objects: UnitObjects = { bytes: new Map(), intact: new Map(), missing: new Map(), undo: [] };
    for (let round = 1; ; round++) {
      objects.undo = [];
      try {
        return await store.run(async (tx) => {
          const out = await unit.run(objects, () => fn(tx));
          if (objects.missing.size) throw new ObjectsNeeded();
          return out;
        });
      } catch (err) {
        // Whatever the unit failed with, it may have been because of a provisional answer: run it again with the real one.
        if (!objects.missing.size) throw err;
        if (round >= MAX_ROUNDS) throw new Error(`a unit of work still needed more stored objects after ${MAX_ROUNDS} runs`, { cause: err });
        for (const undo of objects.undo.reverse()) undo();
        await fetch(objects);
      }
    }
  }

  const wrapped: DataStore = {
    kind: store.kind,
    ready: () => store.ready(),
    revision: (collection) => store.revision(collection),
    clear: () => store.clear(),
    close: () => store.close(),
    repo: <T extends Row>(spec: CollectionSpec<T>): Repository<T> => store.repo(spec),
    run,
  };
  return { store: wrapped, storage: guarded };
}
