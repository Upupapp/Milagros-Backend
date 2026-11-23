/**
 * Postgres-only behaviour of the data adapter that the shared repository contract cannot express: several API
 * instances on one schema, the schema-scoped write lock, timeouts, connection failure, text Postgres cannot store,
 * and statements issued after a unit of work ended. Runs when MILAGROS_PG_TEST_URL is set; throwaway schemas only.
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { PgStore, type PgStoreOptions } from '../../src/adapters/data/postgres/pg-store.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import { defineCollection, InvalidValueError, ReadOnlyUnitError, type Row } from '../../src/ports/repository.ts';
import { dropSchemas, PG_SKIP, PG_URL, schemaName } from '../pg-schemas.ts';

interface Counter extends Row {
  key: string;
  n: number;
}
const Counters = defineCollection<Counter>('pg_counters', [['key']]);

describe('postgres store: instances, locks and failures', { skip: PG_SKIP }, () => {
  const schemas: string[] = [];
  const stores: PgStore[] = [];
  const open = (schema: string, extra: Partial<PgStoreOptions> = {}) => {
    const s = new PgStore(
      { connectionString: PG_URL!, schema, max: 4, ...extra },
      new ManualClock('2026-11-09T00:00:00.000Z'),
      new SequentialIdGen(),
    );
    stores.push(s);
    return s;
  };
  const fresh = () => {
    const s = schemaName('pgstore_test');
    schemas.push(s);
    return s;
  };
  after(async () => {
    await Promise.all(stores.map((s) => s.close()));
    await dropSchemas(...schemas);
  });

  it('the test helper refuses to drop any schema that is not a test schema (QA D10)', async () => {
    for (const s of ['demo', 'e2e', 'e2e2', 'public', 'milagros', 'pgstore_test', 'routes_pg', 'Demo', 'e2e; DROP SCHEMA demo']) {
      await assert.rejects(dropSchemas(s), /refusing to drop schema/, s);
    }
  });

  it('two instances on one schema never lose an update (read-modify-write under the shared write lock)', async () => {
    const schema = fresh();
    const a = open(schema);
    const b = open(schema);
    const row = await a.repo(Counters).insert({ key: 'k', n: 0 });
    const bump = (s: PgStore) =>
      s.run(async (tx) => {
        const cur = await tx.repo(Counters).require(row.id);
        await new Promise((r) => setImmediate(r)); // widen the race window
        await tx.repo(Counters).update(cur.id, { n: cur.n + 1 }, cur.version);
      });
    await Promise.all(Array.from({ length: 30 }, (_, i) => bump(i % 2 ? a : b)));
    const end = await b.repo(Counters).require(row.id);
    assert.equal(end.n, 30);
    assert.equal(end.version, 31);
  });

  it('the write lock is per schema: a long unit of work in one schema does not block writes in another', async () => {
    const one = open(fresh());
    const two = open(fresh());
    await one.repo(Counters).insert({ key: 'warm', n: 0 });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const holding = new Promise<void>((r) => (started = r));
    const long = one.run(async (tx) => {
      await tx.repo(Counters).insert({ key: 'long', n: 1 });
      started();
      await held;
    });
    await holding;
    const t0 = Date.now();
    await two.repo(Counters).insert({ key: 'other', n: 1 });
    assert.ok(Date.now() - t0 < 5_000, 'the other schema did not wait for the lock');
    release();
    await long;
  });

  it('a read unit never waits on a held write lock, and sees the state before the open write unit (round 2, item 7)', async () => {
    const schema = fresh();
    const writer = open(schema);
    // Its own store and a short lock_timeout: had the read unit queued for the write lock, it would fail with 55P03.
    const reader = open(schema, { lockTimeoutMs: 300 });
    const row = await writer.repo(Counters).insert({ key: 'k', n: 1 });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const holding = new Promise<void>((r) => (started = r));
    const long = writer.run(async (tx) => {
      await tx.repo(Counters).update(row.id, { n: 2 }, 1);
      await tx.repo(Counters).insert({ key: 'new', n: 0 });
      started();
      await held;
    });
    await holding;
    try {
      const t0 = Date.now();
      // Several at once, on both stores: none of them queues behind the write unit.
      const reads = await Promise.all(
        [reader, writer, reader, writer].map((s) =>
          s.read(async (tx) => ({ n: (await tx.repo(Counters).require(row.id)).n, rows: await tx.repo(Counters).count() })),
        ),
      );
      const waited = Date.now() - t0;
      assert.ok(waited < 2_000, `the read units waited ${waited} ms for the write lock`);
      for (const r of reads) assert.deepEqual(r, { n: 1, rows: 1 }, 'a read unit sees committed state only');
    } finally {
      release();
      await long;
    }
    assert.deepEqual(
      await reader.read(async (tx) => ({ n: (await tx.repo(Counters).require(row.id)).n, rows: await tx.repo(Counters).count() })),
      { n: 2, rows: 2 },
    );
  });

  it('a writer never waits for an open read unit, and the read unit keeps its snapshot', async () => {
    const schema = fresh();
    const a = open(schema);
    const b = open(schema, { lockTimeoutMs: 300 });
    await a.repo(Counters).insert({ key: 'k', n: 1 });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const reading = new Promise<void>((r) => (started = r));
    const read = a.read(async (tx) => {
      const before = await tx.repo(Counters).count();
      started();
      await held;
      return { before, after: await tx.repo(Counters).count() };
    });
    await reading;
    const t0 = Date.now();
    try {
      await b.run(async (tx) => {
        const k = await tx.repo(Counters).findOne({ key: 'k' });
        await tx.repo(Counters).update(k!.id, { n: 5 }, k!.version);
        await tx.repo(Counters).insert({ id: 'second-instance-row', key: 'other', n: 0 });
      });
      assert.ok(Date.now() - t0 < 2_000, 'the writer waited for the read unit');
    } finally {
      release();
    }
    assert.deepEqual(await read, { before: 1, after: 1 });
    assert.equal(await a.repo(Counters).count(), 2);
  });

  it('a write inside a read unit is refused before it reaches the database; a read unit holds no write lock while it waits', async () => {
    const schema = fresh();
    const s = open(schema);
    const row = await s.repo(Counters).insert({ key: 'k', n: 1 });
    await s.read(async (tx) => {
      await assert.rejects(tx.repo(Counters).update(row.id, { n: 9 }), ReadOnlyUnitError);
      await assert.rejects(
        s.run(async () => undefined),
        ReadOnlyUnitError,
      );
      // The database refuses a write in a READ ONLY transaction too (SQLSTATE 25006), whatever path it came by.
      await assert.rejects(
        s.onConnection((db) => db.query(`UPDATE "${schema}"."pg_counters" SET version = version + 1`)),
        (err: { code?: string }) => err.code === '25006',
      );
    });
    assert.equal((await s.repo(Counters).require(row.id)).version, 1);
  });

  it('a writer waiting longer than lock_timeout fails instead of hanging', async () => {
    const schema = fresh();
    const holder = open(schema);
    const waiter = open(schema, { lockTimeoutMs: 200 });
    await holder.repo(Counters).insert({ key: 'a', n: 0 });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const holding = new Promise<void>((r) => (started = r));
    const long = holder.run(async () => {
      started();
      await held;
    });
    await holding;
    await assert.rejects(waiter.repo(Counters).insert({ key: 'b', n: 0 }), (err: { code?: string }) => err.code === '55P03');
    release();
    await long;
    assert.equal(await holder.repo(Counters).count(), 1, 'the timed-out write left nothing');
  });

  it('a connection the server closes mid-unit fails that unit of work and never crashes the process', async () => {
    // QA D1: a unit idle past idle_in_transaction_session_timeout had its connection closed by the server (25P03); the
    // checked-out client had no 'error' listener, so the event was unhandled and the process exited 1.
    const schema = fresh();
    const st = open(schema, { idleInTransactionTimeoutMs: 300 });
    await st.repo(Counters).insert({ key: 'before', n: 0 });
    const unhandled: unknown[] = [];
    const onUncaught = (err: unknown) => unhandled.push(err);
    process.on('uncaughtException', onUncaught);
    try {
      await assert.rejects(
        st.run(async (tx) => {
          await tx.repo(Counters).insert({ key: 'idle', n: 0 });
          await new Promise((r) => setTimeout(r, 1_200)); // the server closes the connection meanwhile
          await tx.repo(Counters).insert({ key: 'after-idle', n: 0 });
        }),
      );
      // A pg 'error' event without a listener is thrown asynchronously: give it the chance to surface.
      await new Promise((r) => setTimeout(r, 100));
    } finally {
      process.off('uncaughtException', onUncaught);
    }
    assert.deepEqual(unhandled, [], 'no unhandled connection error');
    assert.deepEqual(
      (await st.repo(Counters).all()).map((r) => r.key),
      ['before'],
      'the failed unit left nothing',
    );
    await st.repo(Counters).insert({ key: 'next', n: 0 }); // the pool replaced the broken connection
    assert.equal(await st.repo(Counters).count(), 2);
  });

  it('an unreachable database fails fast: ready() is false and reads and writes reject', async () => {
    const down = open(fresh(), { connectionString: 'postgres://milagros@127.0.0.1:1/none', connectionTimeoutMs: 1_000 });
    assert.equal(await down.ready(), false);
    await assert.rejects(down.repo(Counters).get('x'));
    await assert.rejects(down.repo(Counters).insert({ key: 'x', n: 0 }));
  });

  it('text Postgres cannot store (U+0000) is an InvalidValueError, and the unit stays usable', async () => {
    const st = open(fresh());
    await st.run(async (tx) => {
      await assert.rejects(tx.repo(Counters).insert({ key: 'bad\u0000key', n: 0 }), InvalidValueError);
      await tx.repo(Counters).insert({ key: 'good', n: 0 });
    });
    assert.equal(await st.repo(Counters).count(), 1);
    // Reads: no stored value can contain U+0000, so such a filter matches nothing (as on the other adapters) ...
    assert.equal(await st.repo(Counters).findOne({ key: 'bad\u0000key' }), null);
    assert.deepEqual(
      await st
        .repo(Counters)
        .find({ in: { key: ['good', 'bad\u0000key'] } })
        .then((r) => r.map((x) => x.key)),
      ['good'],
    );
    // ... also nested in an object or array value (QA D8: that check never matched, and Postgres answered 400 instead).
    assert.deepEqual(await st.repo(Counters).find({ where: { key: { nested: 'bad\u0000' } as unknown as string } }), []);
    assert.deepEqual(await st.repo(Counters).find({ where: { key: ['x', 'bad\u0000'] as unknown as string } }), []);
    assert.deepEqual(
      await st
        .repo(Counters)
        .find({ in: { key: [{ k: 'bad\u0000' } as unknown as string, 'good'] } })
        .then((r) => r.map((x) => x.key)),
      ['good'],
    );
    // ... and a range bound is cut at it: `lt: s + U+0000` is "<= s" (the delivery log's inclusive cursor), `gte` is "> s".
    assert.deepEqual(
      (await st.repo(Counters).find({ range: { field: 'key', lt: 'good\u0000' } })).map((x) => x.key),
      ['good'],
    );
    assert.deepEqual(await st.repo(Counters).find({ range: { field: 'key', gte: 'good\u0000' } }), []);
  });

  it('a repository call issued after its unit of work ended is refused, never run outside the transaction', async () => {
    const st = open(fresh());
    await st.repo(Counters).insert({ key: 'base', n: 0 });
    let late!: Promise<unknown>;
    await st.run(async (tx) => {
      late = new Promise((r) => setTimeout(r, 30)).then(() => tx.repo(Counters).insert({ key: 'late', n: 0 }));
    });
    await assert.rejects(late, /unit of work already ended/);
    assert.equal(await st.repo(Counters).count(), 1);
  });

  it('restart persistence: a new store on the same schema reads every row with its version and timestamps', async () => {
    const schema = fresh();
    const first = open(schema);
    const row = await first.repo(Counters).insert({ key: 'persist', n: 1 });
    const updated = await first.repo(Counters).update(row.id, { n: 2 });
    await first.close();
    const second = open(schema);
    assert.deepEqual(await second.repo(Counters).require(row.id), updated);
  });
});
