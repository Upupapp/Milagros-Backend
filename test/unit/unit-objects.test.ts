/**
 * Object storage never runs inside a unit of work (src/lib/unit-objects.ts, QA D1): direct calls inside one are
 * refused, and reads made through readObject / objectIntact happen with no unit open, before the unit runs again.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { MemoryStorage } from '../../src/adapters/storage/memory.ts';
import { C } from '../../src/data/collections.ts';
import { answersPending, objectIntact, readObject, undoOnRerun, withUnitObjects } from '../../src/lib/unit-objects.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import { StorageUnavailableError, type StorageProvider } from '../../src/ports/storage.ts';

const KEY = '2026/11/0b5c3c4e-1d2a-4c1e-9f00-123456789abc.pdf';
const BYTES = Buffer.from('%PDF-1.4 synthetic');
const FILE = { key: KEY, size: BYTES.length, sha256: createHash('sha256').update(BYTES).digest('hex') };

function setup(inner: StorageProvider = new MemoryStorage()) {
  const misuse: string[] = [];
  const raw = new MemoryEngine(new ManualClock(), new SequentialIdGen());
  const { store, storage } = withUnitObjects(raw, inner, (op) => {
    misuse.push(op);
    throw new Error(`object storage ${op} inside a unit of work`);
  });
  return { store, storage, misuse, inner };
}

describe('object storage and units of work', () => {
  it('refuses a direct storage call inside a unit of work, and allows it outside', async () => {
    const { store, storage, misuse } = setup();
    await storage.put(KEY, BYTES);
    for (const call of [() => storage.put(KEY, BYTES), () => storage.get(KEY), () => storage.delete(KEY), () => storage.list()]) {
      await assert.rejects(
        store.run(async () => call()),
        /inside a unit of work/,
      );
    }
    assert.deepEqual(misuse, ['put', 'get', 'delete', 'list']);
    assert.deepEqual(await storage.get(KEY), BYTES);
  });

  it('a unit that reads no object runs once', async () => {
    const { store } = setup();
    let runs = 0;
    await store.run(async (tx) => {
      runs++;
      await tx.repo(C.jobs).count();
    });
    assert.equal(runs, 1);
  });

  it('objectIntact inside a unit: the unit runs again with the real answer, and only its last run commits', async () => {
    const { store, storage, misuse } = setup();
    await storage.put(KEY, BYTES);
    const seen: boolean[] = [];
    const out = await store.run(async (tx) => {
      const ok = await objectIntact(storage, FILE);
      seen.push(ok);
      await tx.repo(C.jobs).insert({
        name: 'probe',
        payload: {},
        run_at: '2026-11-09T00:00:00.000Z',
        status: 'pending',
        attempts: 0,
        max_attempts: 1,
        last_error: null,
        key: null,
        finished_at: null,
      });
      return ok;
    });
    assert.equal(out, true);
    assert.deepEqual(seen, [false, true], 'a provisional answer, then the real one');
    assert.equal(await store.repo(C.jobs).count(), 1, 'the provisional run rolled back');
    assert.deepEqual(misuse, []);
    // A changed object no longer matches the recorded digest.
    await storage.put(KEY, Buffer.from('corrupt'));
    assert.equal(await store.run(() => objectIntact(storage, FILE)), false);
  });

  it('readObject inside a unit returns the bytes; a missing object is null', async () => {
    const { store, storage } = setup();
    await storage.put(KEY, BYTES);
    assert.deepEqual(await store.run(() => readObject(storage, KEY)), BYTES);
    assert.equal(await store.run(() => readObject(storage, KEY.replace('abc', 'abd'))), null);
  });

  it('a storage outage reaches the unit as StorageUnavailableError (503), read outside the unit', async () => {
    const { store, storage } = setup({
      kind: 'memory',
      put: async () => undefined,
      get: async () => {
        throw new StorageUnavailableError('get');
      },
      delete: async () => undefined,
      list: async () => [],
    });
    await assert.rejects(
      store.run(() => objectIntact(storage, FILE)),
      StorageUnavailableError,
    );
    await assert.rejects(
      store.run(() => readObject(storage, KEY)),
      StorageUnavailableError,
    );
  });

  it('request state a provisional run changed is undone before the unit runs again', async () => {
    const { store, storage } = setup();
    await storage.put(KEY, BYTES);
    const req = { auditCount: 0 };
    await store.run(async () => {
      req.auditCount++;
      undoOnRerun(() => void req.auditCount--);
      await objectIntact(storage, FILE);
    });
    assert.equal(req.auditCount, 1);
  });

  it('a nested unit joins the outer one and its reads are answered by the outer rerun', async () => {
    const { store, storage } = setup();
    await storage.put(KEY, BYTES);
    let outer = 0;
    const ok = await store.run(async () => {
      outer++;
      return store.run(() => objectIntact(storage, FILE));
    });
    assert.equal(ok, true);
    assert.equal(outer, 2);
  });

  it('a storage outage fails a 5-object unit after about one timeout, not one per object (QA3 S1)', async () => {
    // Counted, not timed (a wall-clock bound fails on a busy machine): every read the unit makes starts before any
    // outage is reported, so the unit waits for one storage timeout, not one per object.
    let started = 0;
    let failed = 0;
    const failedBeforeStart: number[] = [];
    const { store, storage } = setup({
      kind: 'memory',
      put: async () => undefined,
      get: async () => {
        started++;
        failedBeforeStart.push(failed);
        await new Promise((resolve) => setImmediate(resolve)); // the storage "times out" a turn later
        failed++;
        throw new StorageUnavailableError('get');
      },
      delete: async () => undefined,
      list: async () => [],
    });
    const files = Array.from({ length: 5 }, (_, i) => ({ ...FILE, key: KEY.replace('abc', `ab${i}`) }));
    await assert.rejects(
      store.run(async () => {
        for (const file of files) if (!(await objectIntact(storage, file)) && !answersPending()) throw new Error('unavailable');
      }),
      StorageUnavailableError,
    );
    assert.ok(started > 1, `${started} read was started; the reads run together`);
    assert.ok(started <= 4, `${started} reads were started; reading stops at the first outage`);
    assert.deepEqual(failedBeforeStart, Array(started).fill(0), 'no read waited for another one to time out');
  });

  it('a unit that checks 50 objects asks for all of them in one run, so it runs twice (QA3 M1)', async () => {
    const { store, storage } = setup();
    const files = Array.from({ length: 50 }, (_, i) => ({ ...FILE, key: KEY.replace('abc', String(100 + i)) }));
    for (const file of files) await storage.put(file.key, BYTES);
    let runs = 0;
    const out = await store.run(async () => {
      runs++;
      let intact = 0;
      for (const file of files) {
        if (!(await objectIntact(storage, file)) && !answersPending()) throw new Error(`unavailable: ${file.key}`);
        intact++;
      }
      return intact;
    });
    assert.equal(out, 50);
    assert.equal(runs, 2);
    assert.equal(answersPending(), false, 'always false outside a unit of work');
    // A really missing object still fails the unit, on its second run.
    await storage.delete(files[37]!.key);
    await assert.rejects(
      store.run(async () => {
        for (const file of files)
          if (!(await objectIntact(storage, file)) && !answersPending()) throw new Error(`unavailable: ${file.key}`);
      }),
      new RegExp(`unavailable: ${files[37]!.key}`),
    );
  });

  it('an object checked and read in the same unit is read once (QA3 M6)', async () => {
    const inner = new MemoryStorage();
    let gets = 0;
    const counting: StorageProvider = {
      kind: 'memory',
      put: (k, d) => inner.put(k, d),
      delete: (k) => inner.delete(k),
      list: () => inner.list(),
      get: (k) => (gets++, inner.get(k)),
    };
    const { store, storage } = setup(counting);
    await storage.put(KEY, BYTES);
    // Checked, then read: one rerun reads the key once for both.
    const first = await store.run(async () => ({ ok: await objectIntact(storage, FILE), bytes: await readObject(storage, KEY) }));
    assert.deepEqual(first, { ok: true, bytes: BYTES });
    assert.equal(gets, 1);
    // Read, then checked: the check is answered from the bytes already read.
    gets = 0;
    let runs = 0;
    const second = await store.run(async () => {
      runs++;
      const bytes = await readObject(storage, KEY);
      return { ok: await objectIntact(storage, FILE), bytes };
    });
    assert.deepEqual(second, { ok: true, bytes: BYTES });
    assert.equal(gets, 1);
    assert.equal(runs, 2);
  });
});
