/** Shared in-memory page slicing (v1 review sweep): walks every row once, keeps the legacy cursor formats. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AppError } from '../../src/lib/errors.ts';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { byKeyDesc, keysetPageDesc, pageAfterId, scanPage } from '../../src/lib/pagination.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import { cursorAfter, defineCollection, type Row } from '../../src/ports/repository.ts';

const rows = Array.from({ length: 7 }, (_, i) => ({ id: `r${i}`, at: `2026-01-0${(i % 3) + 1}` }));
const b64 = (s: string) => Buffer.from(s).toString('base64url');

function walk<T extends { id: string }>(next: (c: string | undefined) => { items: T[]; next_cursor: string | null }) {
  const seen: string[] = [];
  let c: string | undefined;
  for (let guard = 0; guard < 20; guard++) {
    const p = next(c);
    seen.push(...p.items.map((r) => r.id));
    if (!p.next_cursor) return seen;
    c = p.next_cursor;
  }
  throw new Error('did not terminate');
}

describe('pageAfterId', () => {
  it('visits every row once in order and uses the raw (or prefixed) id as the cursor', () => {
    assert.deepEqual(
      walk((c) => pageAfterId(rows, c, 3)),
      rows.map((r) => r.id),
    );
    assert.deepEqual(
      walk((c) => pageAfterId(rows, c, 3, 'a:')),
      rows.map((r) => r.id),
    );
    assert.equal(pageAfterId(rows, undefined, 3).next_cursor, b64('r2'));
    assert.equal(pageAfterId(rows, undefined, 3, 'a:').next_cursor, b64('a:r2'));
    assert.equal(pageAfterId(rows, undefined, 7).next_cursor, null);
  });
  it('rejects an unknown or wrongly prefixed cursor with INVALID_CURSOR', () => {
    for (const c of [b64('nope'), b64('r2')]) {
      assert.throws(
        () => pageAfterId(rows, c, 3, 'a:'),
        (e: unknown) => e instanceof AppError && e.code === 'INVALID_CURSOR',
      );
    }
  });
});

describe('scanPage (edge check X3 and X4)', () => {
  const Things = defineCollection<Row & { n: number }>('scan_page_things');
  it('gives whole pages at any size, says the true end, and never leaves a row out when it stops at its budget', async () => {
    const store = new MemoryEngine(new ManualClock('2026-12-25T00:00:00.000Z'), new SequentialIdGen());
    await store.run(async (tx) => {
      for (let n = 0; n < 1200; n++) await tx.repo(Things).insert({ n });
    });
    let reads = 0;
    const page = (cursor: string | null, limit: number, budget: number, every: number) =>
      scanPage(
        store.repo(Things),
        {},
        { limit, cursor, budget },
        (rows) => {
          reads += rows.length;
          return Promise.resolve(rows.filter((r) => r.n % every === 0));
        },
        // Refused at the last check, as a family outside the person's access is.
        (r) => Promise.resolve(r.n === 300 ? null : r.n),
      );
    const all = async (limit: number, budget: number, every: number) => {
      const seen: number[] = [];
      const sizes: number[] = [];
      for (let cursor: string | null = null, guard = 0; guard < 100; guard++) {
        const p = await page(cursor, limit, budget, every);
        seen.push(...p.items);
        sizes.push(p.items.length);
        if (!p.after) return { seen, sizes };
        cursor = cursorAfter(p.after);
      }
      throw new Error('did not terminate');
    };
    const every100 = [0, 100, 200, 400, 500, 600, 700, 800, 900, 1000, 1100];
    // Within the budget every page is full but the last, and 11 rows in pages of 11 leave no empty page after them.
    assert.deepEqual(await all(5, 5000, 100), { seen: every100, sizes: [5, 5, 1] });
    assert.deepEqual(await all(11, 5000, 100), { seen: every100, sizes: [11] });
    // Past the budget pages are short or empty, and following them still gives every row once.
    const short = await all(5, 150, 100);
    assert.deepEqual(short.seen, every100);
    assert.ok(short.sizes.some((n) => n < 5));
    // Without a filter a page reads about its own size, not the list.
    reads = 0;
    assert.equal((await page(null, 20, 5000, 1)).items.length, 20);
    assert.equal(reads, 21);
    await store.close();
  });
});

describe('keysetPageDesc', () => {
  const sorted = [...rows].sort(byKeyDesc((r) => r.at));
  it('visits every row once newest first, stable on ties', () => {
    assert.deepEqual(
      walk((c) => keysetPageDesc(sorted, (r) => r.at, c, 2, 'error')),
      sorted.map((r) => r.id),
    );
    assert.equal(keysetPageDesc(sorted, (r) => r.at, undefined, 2, 'error').next_cursor, b64(`${sorted[1]!.at}|${sorted[1]!.id}`));
  });
  it('malformed cursor: VALIDATION_FAILED or an empty page, per caller', () => {
    assert.throws(
      () => keysetPageDesc(sorted, (r) => r.at, b64('junk'), 2, 'error'),
      (e: unknown) => e instanceof AppError && e.code === 'VALIDATION_FAILED',
    );
    assert.deepEqual(
      keysetPageDesc(sorted, (r) => r.at, b64('junk'), 2, 'empty'),
      { items: [], next_cursor: null },
    );
  });
});
