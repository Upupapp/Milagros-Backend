/** Shared in-memory page slicing (v1 review sweep): walks every row once, keeps the legacy cursor formats. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AppError } from '../../src/lib/errors.ts';
import { byKeyDesc, keysetPageDesc, pageAfterId } from '../../src/lib/pagination.ts';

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
