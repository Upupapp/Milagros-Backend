/**
 * Repository contract suite. EVERY data adapter must pass it (memory and file now, Postgres later), which is what keeps
 * an adapter swap honest. Call `repositoryContract(name, open)` from an adapter's test file.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ManualClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import {
  NotFoundError,
  ReadOnlyUnitError,
  UniqueViolationError,
  VersionConflictError,
  defineCollection,
  type DataStore,
  type FindQuery,
  type Repository,
  type Row,
} from '../../src/ports/repository.ts';
import { ReferenceSequences } from '../../src/modules/reference/sequences.ts';

interface Widget extends Row {
  sku: string;
  name: string;
  owner: string | null;
  tags: string[];
}
export const Widgets = defineCollection<Widget>('contract_widgets', [['sku'], ['name', 'owner']]);
/** Same rows with declared secondary indexes: every query must answer exactly as on the unindexed collection. */
const IndexedWidgets = defineCollection<Widget>('contract_indexed_widgets', [['sku'], ['name', 'owner']], {
  indexes: [['owner']],
  sorted: ['name'],
});
/** A row that keeps its state inside an object, as a relief approval does. */
const Boxes = defineCollection<Row & { owner: string; label: { state?: string | null; n?: number } | null }>('contract_boxes', [], {
  indexes: [['owner']],
});
const Notes = defineCollection<Row & { widget_id: string; text: string }>('contract_notes');

type OpenStore = (clock: ManualClock, ids: SequentialIdGen) => Promise<DataStore> | DataStore;

export function repositoryContract(adapter: string, open: OpenStore) {
  describe(`repository contract: ${adapter}`, () => {
    let store: DataStore;
    let clock: ManualClock;

    beforeEach(async () => {
      clock = new ManualClock('2026-10-04T01:00:00.000Z');
      store = await open(clock, new SequentialIdGen());
    });
    afterEach(() => store.close());

    const w = (sku: string, extra: Partial<Widget> = {}) => ({ sku, name: `Widget ${sku}`, owner: null, tags: [], ...extra });

    it('insert assigns id, version 1 and timestamps from the clock; get returns it', async () => {
      const row = await store.repo(Widgets).insert(w('A'));
      assert.match(row.id, /^[0-9a-f-]{36}$/);
      assert.equal(row.version, 1);
      assert.equal(row.created_at, '2026-10-04T01:00:00.000Z');
      assert.equal(row.updated_at, row.created_at);
      assert.deepEqual(await store.repo(Widgets).get(row.id), row);
      assert.deepEqual(await store.repo(Widgets).require(row.id), row);
    });

    it('insert with created_at keeps that time (a historical row) and orders by it; updated_at is now', async () => {
      await store.repo(Widgets).insert(w('N'));
      const old = await store.repo(Widgets).insert(w('O'), { created_at: '2024-10-21T00:00:00.000Z' });
      assert.equal(old.created_at, '2024-10-21T00:00:00.000Z');
      assert.equal(old.updated_at, '2026-10-04T01:00:00.000Z');
      assert.deepEqual(await store.repo(Widgets).get(old.id), old);
      assert.deepEqual(
        (await store.repo(Widgets).find({})).map((r) => r.sku),
        ['O', 'N'],
      );
      assert.deepEqual(
        (await store.repo(Widgets).find({ range: { field: 'created_at', lt: '2025-01-01' } })).map((r) => r.id),
        [old.id],
      );
    });

    it('insert honours a caller-supplied id and rejects a duplicate id', async () => {
      await store.repo(Widgets).insert({ ...w('A'), id: 'fixed-id' });
      assert.ok(await store.repo(Widgets).get('fixed-id'));
      await assert.rejects(store.repo(Widgets).insert({ ...w('B'), id: 'fixed-id' }), UniqueViolationError);
    });

    it('get of a missing id is null; require throws NotFoundError', async () => {
      assert.equal(await store.repo(Widgets).get('nope'), null);
      await assert.rejects(store.repo(Widgets).require('nope'), NotFoundError);
    });

    it('update merges the patch, bumps version and updated_at, and ignores attempts to change system columns', async () => {
      const a = await store.repo(Widgets).insert(w('A'));
      clock.advance(60_000);
      const b = await store.repo(Widgets).update(a.id, { name: 'Renamed', ...({ id: 'hack', version: 99, created_at: 'x' } as object) });
      assert.equal(b.id, a.id);
      assert.equal(b.name, 'Renamed');
      assert.equal(b.sku, 'A');
      assert.equal(b.version, 2);
      assert.equal(b.created_at, a.created_at);
      assert.equal(b.updated_at, '2026-10-04T01:01:00.000Z');
    });

    it('update with an undefined value removes that field; null is kept as null', async () => {
      const a = await store.repo(Widgets).insert(w('A', { owner: 'ana' }));
      const b = await store.repo(Widgets).update(a.id, { owner: undefined });
      assert.equal(b.owner, undefined);
      assert.equal((await store.repo(Widgets).get(a.id))?.owner, undefined);
      assert.equal((await store.repo(Widgets).update(a.id, { owner: null })).owner, null);
    });

    it('update with a stale expectedVersion throws VersionConflictError and changes nothing', async () => {
      const a = await store.repo(Widgets).insert(w('A'));
      await store.repo(Widgets).update(a.id, { name: 'v2' }, 1);
      await assert.rejects(store.repo(Widgets).update(a.id, { name: 'lost update' }, 1), VersionConflictError);
      assert.equal((await store.repo(Widgets).get(a.id))?.name, 'v2');
    });

    it('update/delete of a missing row throws NotFoundError', async () => {
      await assert.rejects(store.repo(Widgets).update('nope', { name: 'x' }), NotFoundError);
      await assert.rejects(store.repo(Widgets).delete('nope'), NotFoundError);
    });

    it('enforces single and composite unique keys on insert and update; null never collides', async () => {
      const repo = store.repo(Widgets);
      await repo.insert(w('A', { name: 'Same', owner: 'u1' }));
      await assert.rejects(repo.insert(w('A')), UniqueViolationError);
      await assert.rejects(repo.insert(w('B', { name: 'Same', owner: 'u1' })), UniqueViolationError);
      await repo.insert(w('C', { name: 'Same', owner: 'u2' }));
      await repo.insert(w('D', { name: 'Nulls' }));
      await repo.insert(w('E', { name: 'Nulls' })); // owner null twice: allowed
      const e = await repo.findOne({ sku: 'E' });
      await assert.rejects(repo.update(e!.id, { sku: 'A' }), UniqueViolationError);
      assert.equal(await repo.count(), 4);
    });

    it('delete removes the row and respects expectedVersion', async () => {
      const a = await store.repo(Widgets).insert(w('A'));
      await assert.rejects(store.repo(Widgets).delete(a.id, 7), VersionConflictError);
      await store.repo(Widgets).delete(a.id, 1);
      assert.equal(await store.repo(Widgets).get(a.id), null);
    });

    it('IN with undefined matches rows without the field, never an explicit null (with and without an index)', async () => {
      for (const spec of [Widgets, IndexedWidgets]) {
        const a = await store.repo(spec).insert(w('A', { owner: 'ana' }));
        await store.repo(spec).insert(w('B', { owner: null }));
        const c = await store.repo(spec).insert(w('C', { owner: undefined as unknown as null }));
        const skus = async (owners: ReadonlyArray<string | null | undefined>) =>
          (await store.repo(spec).find({ in: { owner: owners as Array<string | null> } })).map((r) => r.sku).sort();
        assert.deepEqual(await skus(['ana', undefined]), ['A', 'C'], spec.name);
        assert.deepEqual(await skus([undefined]), ['C'], spec.name);
        assert.deepEqual(await skus([null]), ['B'], spec.name);
        assert.deepEqual(
          await store.repo(spec).countBy('sku', { in: { owner: [false as unknown as string, undefined as unknown as string] } }),
          { C: 1 },
          spec.name,
        );
        assert.ok(a.id && c.id);
      }
    });

    it('countBy counts by a field inside an object, over the rows the query matches', async () => {
      const repo = store.repo(Boxes);
      assert.deepEqual(await repo.countBy(['label', 'state']), {}, 'nothing stored yet');
      for (const [owner, label] of [
        ['u1', { state: 'approved' }],
        ['u1', { state: 'approved', n: 2 }],
        ['u1', { state: 'cancelled' }],
        ['u1', { state: null }],
        ['u1', {}],
        ['u1', null],
        ['u2', { state: 'approved' }],
      ] as const)
        await repo.insert({ owner, label });
      assert.deepEqual(await repo.countBy(['label', 'state'], { where: { owner: 'u1' } }), { approved: 2, cancelled: 1, null: 3 });
      assert.deepEqual(await repo.countBy(['label', 'state'], { in: { owner: ['u2'] } }), { approved: 1 });
    });

    it('insertMany stores every row in one write, in the order given, or none of them', async () => {
      const repo = store.repo(Widgets);
      assert.deepEqual(await repo.insertMany([]), []);
      const skus = Array.from({ length: 1201 }, (_, i) => `M${1200 - i}`);
      const saved = await repo.insertMany(skus.map((sku) => w(sku, { tags: [sku, '{"a"}'] })));
      assert.deepEqual(
        saved.map((r) => r.sku),
        skus,
        'answered in the order given',
      );
      assert.equal(saved[0]!.version, 1);
      assert.equal(saved[0]!.created_at, '2026-10-04T01:00:00.000Z');
      assert.equal(await repo.count(), 1201);
      assert.deepEqual(await repo.get(saved[700]!.id), saved[700]);
      // A row that breaks a unique key takes the rest of its write with it, and the unit around it goes on.
      await store.run(async (tx) => {
        await tx.repo(Widgets).insert(w('kept'));
        await assert.rejects(
          tx.repo(Widgets).insertMany([w('new-1'), w('new-2'), w('M7')]),
          (e: unknown) => e instanceof UniqueViolationError && e.fields.join() === 'sku',
        );
        await tx.repo(Widgets).insertMany([w('new-2')]);
      });
      assert.equal(await repo.count(), 1203);
      assert.equal(await repo.findOne({ sku: 'new-1' }), null);
    });

    it('findOne / all / count filter by equality, including arrays', async () => {
      const repo = store.repo(Widgets);
      await repo.insert(w('A', { owner: 'u1', tags: ['x'] }));
      await repo.insert(w('B', { owner: 'u1' }));
      await repo.insert(w('C', { owner: 'u2' }));
      assert.equal((await repo.findOne({ sku: 'B' }))?.sku, 'B');
      assert.equal(await repo.findOne({ sku: 'Z' }), null);
      assert.deepEqual(
        (await repo.all({ owner: 'u1' })).map((r) => r.sku),
        ['A', 'B'],
      );
      assert.equal(await repo.count({ owner: 'u2' }), 1);
      assert.equal((await repo.findOne({ tags: ['x'] }))?.sku, 'A');
    });

    it('list is ordered by (created_at, id) and cursor-paginated without gaps or repeats', async () => {
      const repo = store.repo(Widgets);
      for (let i = 0; i < 7; i++) {
        await repo.insert(w(`S${i}`));
        clock.advance(1000);
      }
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page = await repo.list({ limit: 3, cursor });
        seen.push(...page.items.map((r) => r.sku));
        cursor = page.next_cursor;
        pages++;
      } while (cursor);
      assert.deepEqual(seen, ['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6']);
      assert.equal(pages, 3);
      const filtered = await repo.list({ where: { sku: 'S3' } });
      assert.deepEqual(
        filtered.items.map((r) => r.sku),
        ['S3'],
      );
      assert.equal(filtered.next_cursor, null);
    });

    it('list takes a range before pagination: only string values in it, cursor-paged without gaps or repeats', async () => {
      for (const spec of [Widgets, IndexedWidgets]) {
        const repo = store.repo(spec);
        for (let i = 0; i < 6; i++) {
          // Owners: a string on S0, S2, S4; null on S1, S5; no field on S3.
          const owner = i % 2 === 0 ? `o${i}` : i === 3 ? (undefined as unknown as null) : null;
          await repo.insert(w(`${spec.name}-S${i}`, { owner }));
          clock.advance(1000);
        }
        const seen: string[] = [];
        let cursor: string | null = null;
        do {
          const page = await repo.list({ range: { field: 'owner', gte: '' }, limit: 2, cursor });
          seen.push(...page.items.map((r) => r.sku.slice(spec.name.length + 1)));
          cursor = page.next_cursor;
        } while (cursor);
        assert.deepEqual(seen, ['S0', 'S2', 'S4'], spec.name);
        const bounded = await repo.list({ range: { field: 'owner', gte: 'o2', lt: 'o4' } });
        assert.deepEqual(
          bounded.items.map((r) => r.owner),
          ['o2'],
          spec.name,
        );
        const unset = await repo.list({ in: { owner: [null, undefined as unknown as null] }, limit: 2 });
        const rest = await repo.list({ in: { owner: [null, undefined as unknown as null] }, cursor: unset.next_cursor });
        assert.deepEqual(
          [...unset.items, ...rest.items].map((r) => r.sku.slice(spec.name.length + 1)),
          ['S1', 'S3', 'S5'],
          spec.name,
        );
      }
    });

    it('find takes the newest rows with a limit: inside a time, at one exact time, and after writes in the same unit', async () => {
      const repo = store.repo(Widgets);
      // Two rows share each second: S0 and S1, S2 and S3, S4 and S5, S6 and S7.
      for (let i = 0; i < 8; i++) {
        await repo.insert(w(`S${i}`, { owner: i % 2 ? 'odd' : 'even', name: `n${i}` }));
        if (i % 2) clock.advance(1000);
      }
      const at = (second: number) => `2026-10-04T01:00:0${second}.000Z`;
      const skus = async (q: FindQuery<Widget>, from: Repository<Widget> = repo) =>
        (await from.find({ order: 'desc', ...q })).map((r) => r.sku);
      assert.deepEqual(await skus({ limit: 3 }), ['S7', 'S6', 'S5']);
      assert.deepEqual(await skus({ limit: 0 }), []);
      assert.deepEqual(await skus({ where: { owner: 'even' }, limit: 2 }), ['S6', 'S4']);
      assert.deepEqual(await skus({ range: { field: 'created_at', gte: at(1), lt: at(3) }, limit: 3 }), ['S5', 'S4', 'S3']);
      assert.deepEqual(await skus({ range: { field: 'created_at', gte: at(3), lt: at(1) } }), []);
      assert.deepEqual(await skus({ order: 'asc', range: { field: 'created_at', gte: at(1) }, limit: 3 }), ['S2', 'S3', 'S4']);
      // A page that ended at S3 goes on with the other row of that second.
      const s3 = (await repo.findOne({ sku: 'S3' }))!;
      assert.deepEqual(await skus({ where: { created_at: s3.created_at }, range: { field: 'id', lt: s3.id }, limit: 5 }), ['S2']);
      await store.run(async (tx) => {
        const r = tx.repo(Widgets);
        await r.delete(s3.id);
        await r.insert(w('Late', { owner: 'even' }), { created_at: at(1) });
        assert.deepEqual(await skus({ range: { field: 'created_at', gte: at(1), lt: at(2) }, limit: 1 }, r), ['Late']);
        assert.deepEqual(await skus({ where: { created_at: at(1) } }, r), ['Late', 'S2']);
        assert.deepEqual(await skus({ limit: 1 }, r), ['S7']);
      });
      assert.deepEqual(await skus({ range: { field: 'created_at', lt: at(2) }, limit: 3 }), ['Late', 'S2', 'S1']);
    });

    it('list rejects a garbage cursor', async () => {
      await assert.rejects(store.repo(Widgets).list({ cursor: 'not-a-cursor' }), /cursor/);
    });

    it('returned rows are copies: mutating them never changes stored data', async () => {
      const a = await store.repo(Widgets).insert(w('A', { tags: ['x'] }));
      a.tags.push('mutated');
      a.name = 'mutated';
      const again = await store.repo(Widgets).get(a.id);
      assert.deepEqual(again?.tags, ['x']);
      assert.equal(again?.name, 'Widget A');
    });

    it('unit of work commits all writes together', async () => {
      await store.run(async (tx) => {
        const a = await tx.repo(Widgets).insert(w('A'));
        await tx.repo(Notes).insert({ widget_id: a.id, text: 'hello' });
        assert.equal(await tx.repo(Notes).count(), 1, 'reads inside see own writes');
      });
      assert.equal(await store.repo(Widgets).count(), 1);
      assert.equal(await store.repo(Notes).count(), 1);
    });

    it('unit of work is all-or-nothing: a throw keeps nothing (a status never outlives its record)', async () => {
      const kept = await store.repo(Widgets).insert(w('KEEP'));
      await assert.rejects(
        store.run(async (tx) => {
          await tx.repo(Widgets).insert(w('A'));
          await tx.repo(Widgets).update(kept.id, { name: 'changed' });
          await tx.repo(Notes).insert({ widget_id: kept.id, text: 'orphan' });
          throw new Error('boom');
        }),
        /boom/,
      );
      assert.equal(await store.repo(Widgets).count(), 1);
      assert.equal((await store.repo(Widgets).get(kept.id))?.name, 'Widget KEEP');
      assert.equal(await store.repo(Notes).count(), 0);
    });

    it('a unit that fails while sibling writes are still in flight (Promise.all) keeps none of them', async () => {
      await assert.rejects(
        store.run(async (tx) => {
          await Promise.all([
            tx.repo(Widgets).insert(w('A')),
            Promise.reject(new Error('boom')),
            tx.repo(Widgets).insert(w('B')),
            tx.repo(Notes).insert({ widget_id: 'x', text: 'late' }),
          ]);
        }),
        /boom/,
      );
      await new Promise((r) => setTimeout(r, 50)); // let any straggler run
      assert.equal(await store.repo(Widgets).count(), 0);
      assert.equal(await store.repo(Notes).count(), 0);
    });

    it('a constraint violation mid-unit rolls back earlier writes in that unit', async () => {
      await store.repo(Widgets).insert(w('A'));
      await assert.rejects(
        store.run(async (tx) => {
          await tx.repo(Widgets).insert(w('B'));
          await tx.repo(Widgets).insert(w('A'));
        }),
        UniqueViolationError,
      );
      assert.deepEqual(
        (await store.repo(Widgets).all()).map((r) => r.sku),
        ['A'],
      );
    });

    it('nested run and repositories obtained outside the unit join the outer unit of work', async () => {
      const outside = store.repo(Widgets);
      await assert.rejects(
        store.run(async () => {
          await outside.insert(w('A'));
          await store.run(async (inner) => {
            await inner.repo(Widgets).insert(w('B'));
          });
          assert.equal(await outside.count(), 2);
          throw new Error('rollback both');
        }),
        /rollback both/,
      );
      assert.equal(await outside.count(), 0);
    });

    it('a read unit sees committed rows, through its own repositories and ones obtained outside it', async () => {
      const outside = store.repo(Widgets);
      const a = await outside.insert(w('A'));
      const seen = await store.read(async (tx) => ({
        inside: await tx.repo(Widgets).get(a.id),
        outside: await outside.count(),
        page: (await tx.repo(Widgets).list()).items.length,
      }));
      assert.deepEqual(seen, { inside: a, outside: 1, page: 1 });
    });

    it('a read unit refuses every write (insert, update, delete, a nested run) and writes nothing', async () => {
      const a = await store.repo(Widgets).insert(w('A'));
      const outside = store.repo(Notes);
      await store.read(async (tx) => {
        await assert.rejects(tx.repo(Widgets).insert(w('B')), ReadOnlyUnitError);
        await assert.rejects(tx.repo(Widgets).insertMany([w('B')]), ReadOnlyUnitError);
        await assert.rejects(tx.repo(Widgets).update(a.id, { name: 'changed' }), ReadOnlyUnitError);
        await assert.rejects(tx.repo(Widgets).delete(a.id), ReadOnlyUnitError);
        await assert.rejects(outside.insert({ widget_id: a.id, text: 'x' }), ReadOnlyUnitError);
        await assert.rejects(
          store.run(async (inner) => inner.repo(Notes).insert({ widget_id: a.id, text: 'y' })),
          ReadOnlyUnitError,
        );
        // A refused write leaves the read unit usable.
        assert.equal((await tx.repo(Widgets).require(a.id)).name, 'Widget A');
      });
      assert.deepEqual(
        (await store.repo(Widgets).all()).map((r) => [r.sku, r.name, r.version]),
        [['A', 'Widget A', 1]],
      );
      assert.equal(await store.repo(Notes).count(), 0);
    });

    it('a read inside a write unit joins it (sees its uncommitted writes) and rolls back with it', async () => {
      await assert.rejects(
        store.run(async (tx) => {
          await tx.repo(Widgets).insert(w('A'));
          assert.equal(await store.read(async (r) => r.repo(Widgets).count()), 1);
          throw new Error('rollback');
        }),
        /rollback/,
      );
      assert.equal(await store.repo(Widgets).count(), 0);
    });

    it('a read unit sees one state: a write committed while it is open does not show in it', async () => {
      await store.repo(Widgets).insert(w('A'));
      let started!: () => void;
      let release!: () => void;
      const isOpen = new Promise<void>((r) => (started = r));
      const gate = new Promise<void>((r) => (release = r));
      const reading = store.read(async (tx) => {
        const before = await tx.repo(Widgets).count();
        started();
        await gate;
        return { before, after: await tx.repo(Widgets).count(), skus: (await tx.repo(Widgets).all()).map((r) => r.sku) };
      });
      await isOpen;
      // Memory and file: the writer waits for the read unit. Postgres: it commits while the read unit is open.
      const writing = store.repo(Widgets).insert(w('B'));
      await Promise.race([writing, new Promise((r) => setTimeout(r, 100))]);
      release();
      const seen = await reading;
      await writing;
      assert.deepEqual(seen, { before: 1, after: 1, skus: ['A'] });
      assert.equal(await store.repo(Widgets).count(), 2);
    });

    it('a failing read unit passes its error on and leaves the store usable', async () => {
      await assert.rejects(
        store.read(async () => {
          throw new Error('read failed');
        }),
        /read failed/,
      );
      await store.repo(Widgets).insert(w('A'));
      assert.equal(await store.read(async (tx) => tx.repo(Widgets).count()), 1);
    });

    it('find by id (where or IN) answers from the primary key, including rows written earlier in the unit', async () => {
      const a = await store.repo(Widgets).insert(w('A'));
      const b = await store.repo(Widgets).insert(w('B'));
      assert.deepEqual(
        (await store.repo(Widgets).find({ in: { id: [b.id, 'missing', a.id] } })).map((r) => r.sku),
        ['A', 'B'],
      );
      assert.deepEqual(
        (await store.repo(Widgets).find({ where: { id: b.id } })).map((r) => r.sku),
        ['B'],
      );
      assert.deepEqual(await store.repo(Widgets).find({ in: { id: [] } }), []);
      await store.run(async (tx) => {
        const c = await tx.repo(Widgets).insert(w('C'));
        await tx.repo(Widgets).delete(a.id);
        await tx.repo(Widgets).update(b.id, { name: 'renamed' });
        assert.deepEqual(
          (await tx.repo(Widgets).find({ in: { id: [a.id, b.id, c.id] } })).map((r) => [r.sku, r.name]),
          [
            ['B', 'renamed'],
            ['C', 'Widget C'],
          ],
        );
        assert.deepEqual(await tx.repo(Widgets).find({ where: { id: a.id } }), []);
      });
    });

    it('project returns only the asked fields, a missing field as undefined, in find order', async () => {
      await store.repo(Widgets).insert(w('A', { owner: 'o1', tags: ['t'] }));
      await store.repo(Widgets).insert(w('B'));
      const legacy = await store.repo(Notes).insert({ widget_id: 'w', text: 'n' });
      await store.repo(Notes).update(legacy.id, { text: undefined } as never);
      const rows = await store.repo(Widgets).project({ order: 'desc' }, ['sku', 'owner', 'tags', 'version']);
      assert.deepEqual(rows, [
        { sku: 'B', owner: null, tags: [], version: 1 },
        { sku: 'A', owner: 'o1', tags: ['t'], version: 1 },
      ]);
      const notes = await store.repo(Notes).project({}, ['id', 'text']);
      assert.equal(notes.length, 1);
      assert.equal(notes[0]!.id, legacy.id);
      assert.equal(notes[0]!.text, undefined);
      assert.deepEqual(await store.repo(Widgets).project({ where: { sku: 'A' }, limit: 1 }, ['name']), [{ name: 'Widget A' }]);
    });

    it('writers are serialised: concurrent read-modify-write units never lose an update', async () => {
      const a = await store.repo(Widgets).insert(w('A', { tags: [] }));
      await Promise.all(
        Array.from({ length: 25 }, (_, i) =>
          store.run(async (tx) => {
            const cur = await tx.repo(Widgets).require(a.id);
            await tx.repo(Widgets).update(a.id, { tags: [...cur.tags, String(i)] }, cur.version);
          }),
        ),
      );
      const final = await store.repo(Widgets).require(a.id);
      assert.equal(final.tags.length, 25);
      assert.equal(final.version, 26);
    });

    it('100 concurrent next("DR") give unique, sequential, gapless references', async () => {
      const refs = new ReferenceSequences(store, clock);
      const got = await Promise.all(Array.from({ length: 100 }, () => refs.next('DR')));
      assert.equal(new Set(got).size, 100);
      const expected = Array.from({ length: 100 }, (_, i) => `DOK-2026-${String(i + 1).padStart(4, '0')}`);
      assert.deepEqual([...got].sort(), expected);
      assert.equal(await refs.next('DR'), 'DOK-2026-0101');
      assert.equal(await refs.next('AR'), 'TUL-2026-0001', 'each prefix has its own counter');
    });

    it('a failed unit of work does not burn a reference number', async () => {
      const refs = new ReferenceSequences(store, clock);
      await refs.next('IR');
      await assert.rejects(
        store.run(async () => {
          await refs.next('IR');
          throw new Error('submission failed');
        }),
      );
      assert.equal(await refs.next('IR'), 'IR-2026-0002');
    });

    it('clear drops every collection', async () => {
      await store.repo(Widgets).insert(w('A'));
      await store.repo(Notes).insert({ widget_id: 'x', text: 'y' });
      await store.clear();
      assert.equal(await store.repo(Widgets).count(), 0);
      assert.equal(await store.repo(Notes).count(), 0);
    });

    for (const spec of [Widgets, IndexedWidgets]) {
      const label = spec === Widgets ? 'without indexes' : 'with declared indexes';
      it(`find: where + IN + range + order + limit agree ${label}, including this unit's own uncommitted writes`, async () => {
        const repo = store.repo(spec);
        for (const [i, owner] of ['u1', 'u2', 'u1', null, 'u3', 'u1'].entries()) {
          await repo.insert(w(`K${i}`, { owner, name: `n${i}` }));
          clock.advance(1000);
        }
        const skus = (rows: Widget[]) => rows.map((r) => r.sku);
        assert.deepEqual(skus(await repo.find({ where: { owner: 'u1' } })), ['K0', 'K2', 'K5']);
        assert.deepEqual(skus(await repo.find({ in: { owner: ['u2', 'u3'] } })), ['K1', 'K4']);
        assert.deepEqual(skus(await repo.find({ in: { owner: [] } })), []);
        assert.deepEqual(skus(await repo.find({ range: { field: 'name', gte: 'n1', lt: 'n4' } })), ['K1', 'K2', 'K3']);
        assert.deepEqual(skus(await repo.find({ where: { owner: 'u1' }, order: 'desc', limit: 2 })), ['K5', 'K2']);
        assert.deepEqual(skus(await repo.find({ where: { owner: null } })), ['K3']);
        assert.deepEqual(await repo.countBy('owner'), { u1: 3, u2: 1, u3: 1, null: 1 });
        const projected = await repo.project({ where: { owner: 'u1' }, limit: 2 }, ['sku', 'tags']);
        assert.deepEqual(projected, [
          { sku: 'K0', tags: [] },
          { sku: 'K2', tags: [] },
        ]);
        (projected[0]!.tags as string[]).push('mutated');
        assert.deepEqual((await repo.findOne({ sku: 'K0' }))!.tags, [], 'projections are copies too');
        assert.deepEqual(await repo.countBy('owner', { range: { field: 'name', gte: 'n2' } }), { u1: 2, u3: 1, null: 1 });
        await store.run(async (tx) => {
          const r = tx.repo(spec);
          const k0 = (await r.findOne({ sku: 'K0' }))!;
          await r.update(k0.id, { owner: 'u2' }); // moves out of the u1 index key
          await r.insert(w('K9', { owner: 'u1', name: 'n9' }));
          await r.delete((await r.findOne({ sku: 'K5' }))!.id);
          assert.deepEqual(skus(await r.find({ where: { owner: 'u1' } })), ['K2', 'K9']);
          assert.deepEqual(skus(await r.find({ in: { owner: ['u2'] } })), ['K0', 'K1']);
          assert.equal(await r.count(), 6);
          assert.equal(await r.count({ owner: 'u1' }), 2);
          assert.deepEqual(skus(await repo.find({ where: { owner: 'u1' } })), ['K2', 'K9'], 'a repository obtained outside joins the unit');
        });
        assert.deepEqual(skus(await repo.find({ where: { owner: 'u1' } })), ['K2', 'K9']);
        assert.deepEqual(await repo.countBy('owner'), { u1: 2, u2: 2, u3: 1, null: 1 });
      });

      it(`unique keys inside one unit of work ${label}: freed keys can be reused, taken ones cannot`, async () => {
        const repo = store.repo(spec);
        const a = await repo.insert(w('A'));
        await store.run(async (tx) => {
          const r = tx.repo(spec);
          await r.update(a.id, { sku: 'A2' });
          await r.insert(w('A')); // 'A' was freed by the update above
          await assert.rejects(r.insert(w('A2', { name: 'other' })), UniqueViolationError);
          const b = await r.insert(w('B'));
          await r.delete(b.id);
          await r.insert(w('B', { name: 'B again' })); // freed by the delete
        });
        assert.deepEqual((await repo.all()).map((r) => r.sku).sort(), ['A', 'A2', 'B']);
        await assert.rejects(repo.insert(w('B', { name: 'third' })), UniqueViolationError);
      });
    }

    it('revision changes on every committed write to a collection and not on a rolled-back one', async () => {
      const r0 = store.revision(Widgets.name);
      await store.repo(Widgets).insert(w('A'));
      const r1 = store.revision(Widgets.name);
      if (r0 === null || r1 === null) return; // adapters may opt out of revisions
      assert.notEqual(r1, r0);
      await assert.rejects(
        store.run(async (tx) => {
          await tx.repo(Widgets).insert(w('B'));
          throw new Error('boom');
        }),
      );
      assert.equal(store.revision(Widgets.name), r1);
      await store.repo(Notes).insert({ widget_id: 'x', text: 'other collection' });
      assert.equal(store.revision(Widgets.name), r1);
    });

    it('ready() is true while open', async () => {
      assert.equal(await store.ready(), true);
    });
  });
}
