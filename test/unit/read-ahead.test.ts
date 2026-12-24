import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { ReadAhead } from '../../src/lib/read-ahead.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import { defineCollection, ReadOnlyUnitError, type RepositoryFactory, type Row } from '../../src/ports/repository.ts';

const Parts = defineCollection<Row & { kit: string; kind: string; n: number }>('read_ahead_parts', [], { indexes: [['kit']] });

describe('ReadAhead', () => {
  it('answers single-row reads as the store does, from rows read in one query', async () => {
    const store = new MemoryEngine(new ManualClock('2026-12-25T00:00:00.000Z'), new SequentialIdGen());
    const [a, b, c] = await store.repo(Parts).insertMany([
      { kit: 'k1', kind: 'opening', n: 1 },
      { kit: 'k1', kind: 'receipt', n: 2 },
      { kit: 'k2', kind: 'opening', n: 3 },
    ]);
    let reads = 0;
    const counted: RepositoryFactory = {
      repo: (spec) =>
        new Proxy(store.repo(spec), {
          get(target, key) {
            const value = Reflect.get(target, key) as unknown;
            if (typeof value !== 'function') return value;
            return (...args: unknown[]) => {
              reads++;
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          },
        }),
    };
    const ahead = new ReadAhead(counted);
    await ahead.byId(Parts, [a!.id, b!.id, a!.id]);
    await ahead.oneEach(Parts, 'kit', ['k1', 'k2', 'k3'], { kind: 'opening' });
    assert.equal(reads, 2);
    const parts = ahead.repo(Parts);
    assert.deepEqual(await parts.get(a!.id), a);
    assert.deepEqual(await parts.require(b!.id), b);
    assert.deepEqual(await parts.findOne({ kind: 'opening', kit: 'k1' }), a, 'the fields in any order');
    assert.deepEqual(await parts.findOne({ kit: 'k2', kind: 'opening' }), c);
    assert.equal(await parts.findOne({ kit: 'k3', kind: 'opening' }), null);
    assert.equal(reads, 2, 'nothing was read again');
    // What was not read ahead is read once.
    assert.deepEqual(await parts.findOne({ kit: 'k1', kind: 'receipt' }), b);
    assert.deepEqual(await parts.findOne({ kit: 'k1', kind: 'receipt' }), b);
    assert.deepEqual(await parts.require(c!.id), c);
    assert.equal(reads, 4);
    await assert.rejects(parts.require('missing'), /not found/);
    await assert.rejects(parts.insert({ kit: 'k4', kind: 'opening', n: 4 }), ReadOnlyUnitError);
    assert.equal(await store.repo(Parts).count(), 3);
  });
});
