// Q-17 acceptance (QA1-01, QA1-02): no hidden count can be worked out from any combination of the published tables.
// Three independent checks:
// 1. exhaustive and algorithm-aware: every table of a small shape and total is published; tables that publish the same
//    thing must disagree on every hidden count and hidden total (so nothing is recovered, whatever the reasoning);
// 2. the same across tables: two barangays and their combined table, all published together;
// 3. QA's linear solver (scratchpad qa1-scripts/suppress-attack.ts) on random sparse 6 × 4 tables.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { combineTables, suppressTable, TOO_FEW, type SuppressedTable } from '../../src/modules/overview/suppress.ts';

/** What a reader sees: every display and every shown value (hidden counts carry no value). */
const published = (t: SuppressedTable) =>
  JSON.stringify([
    t.hidden_table,
    t.total,
    t.cells.map((r) => r.map((c) => [c.display, c.value])),
    t.row_totals.map((c) => [c.display, c.value]),
    t.column_totals.map((c) => [c.display, c.value]),
  ]);
/** Every table of R × K cells summing to n. */
function* tables(R: number, K: number, n: number): Generator<number[][]> {
  const cells = R * K,
    cur = new Array<number>(cells).fill(0);
  function* place(i: number, left: number): Generator<number[][]> {
    if (i === cells - 1) {
      cur[i] = left;
      yield Array.from({ length: R }, (_, r) => cur.slice(r * K, r * K + K));
      return;
    }
    for (let v = 0; v <= left; v++) {
      cur[i] = v;
      yield* place(i + 1, left - v);
    }
  }
  yield* place(0, n);
}
const rows = (R: number) => Array.from({ length: R }, (_, i) => `r${i}`);
const cols = (K: number) => Array.from({ length: K }, (_, i) => `c${i}`);
/** The true values behind each hidden figure of a table: its hidden cells and hidden totals, keyed by position. */
function hiddenTruth(t: SuppressedTable, counts: number[][]): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  t.cells.forEach((row, r) =>
    row.forEach((c, k) => {
      if (c.value === null) out.push([`c${r},${k}`, counts[r]![k]!]);
    }),
  );
  t.row_totals.forEach((c, r) => {
    if (c.value === null) out.push([`r${r}`, counts[r]!.reduce((a, b) => a + b, 0)]);
  });
  t.column_totals.forEach((c, k) => {
    if (c.value === null) out.push([`k${k}`, counts.reduce((a, row) => a + row[k]!, 0)]);
  });
  return out;
}

describe('Q-17 small-count suppression (QA1-01, QA1-02)', () => {
  it('the rule: 1–4 read "<5"; a true 0 is never "<5"; rows and columns with a "<5" are hidden; totals with a hidden count are hidden', () => {
    const t = suppressTable(
      ['a', 'b', 'c'],
      ['x', 'y', 'z'],
      [
        [20, 3, 30],
        [12, 15, 0],
        [8, 9, 40],
      ],
    );
    assert.deepEqual(
      t.cells.map((r) => r.map((c) => c.display)),
      [
        ['hidden', '<5', 'hidden'],
        ['12', 'hidden', '0'],
        ['8', 'hidden', '40'],
      ],
    );
    assert.deepEqual(
      t.row_totals.map((c) => c.display),
      ['hidden', 'hidden', 'hidden'],
    );
    assert.deepEqual(
      t.column_totals.map((c) => c.display),
      ['hidden', 'hidden', 'hidden'],
      'every column crosses a hidden row',
    );
    assert.equal(t.total, 137);
    assert.equal(t.cells[0]![1]!.value, null);
    assert.deepEqual(t.cells[0]![1]!.range, { min: 1, max: 4 });
    // No count from 1 to 4 at all: everything shows.
    const clear = suppressTable(['a'], ['x', 'y'], [[0, 7]]);
    assert.deepEqual(
      clear.cells[0]!.map((c) => c.display),
      ['0', '7'],
    );
    assert.equal(clear.hidden_table, false);
  });

  it('QA1-01 fixtures: the Tigbao table leaks nothing; the one-resident Jamorawon table is hidden whole', () => {
    // 0-17 Female ×5; 45-59 Male ×1; 45-59 Prefer not ×3; 60+ Female ×4.
    const tigbao = [
      [0, 5, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [1, 0, 3, 0],
      [4 - 4, 4, 0, 0],
      [0, 0, 0, 0],
    ];
    const t = suppressTable(rows(6), cols(4), tigbao);
    assert.equal(t.hidden_table, false);
    assert.ok(
      t.row_totals.every((c) => c.display === 'hidden'),
      'every row total holds a hidden count',
    );
    assert.equal(t.total, 13);
    const jamorawon = Array.from({ length: 6 }, () => [0, 0, 0, 0]);
    jamorawon[2]![0] = 1;
    const j = suppressTable(rows(6), cols(4), jamorawon);
    assert.equal(j.hidden_table, true);
    assert.equal(j.sentence, TOO_FEW);
    assert.ok(j.cells.flat().every((c) => c.value === null && c.display === 'hidden'));
  });

  it('exhaustive, one table: tables that publish the same figures disagree on every hidden count and total', () => {
    for (const [R, K, maxN] of [
      [2, 3, 11],
      [3, 3, 9],
      [2, 4, 9],
    ] as const) {
      for (let n = 0; n <= maxN; n++) {
        const groups = new Map<string, Map<string, Set<number>>>();
        for (const counts of tables(R, K, n)) {
          const t = suppressTable(rows(R), cols(K), counts);
          for (const c of t.cells.flat()) if (c.display === '<5') assert.ok(c.range!.min >= 1, 'a "<5" is never a 0');
          t.cells.forEach((row, r) =>
            row.forEach((c, k) => {
              if (c.display === '<5') assert.ok(counts[r]![k]! >= 1 && counts[r]![k]! <= 4);
              if (c.value !== null) assert.equal(c.value, counts[r]![k]);
            }),
          );
          const key = published(t);
          const g = groups.get(key) ?? new Map<string, Set<number>>();
          for (const [pos, v] of hiddenTruth(t, counts)) g.set(pos, (g.get(pos) ?? new Set()).add(v));
          groups.set(key, g);
        }
        for (const [key, g] of groups)
          for (const [pos, values] of g) assert.ok(values.size >= 2, `${R}x${K} n=${n}: ${pos} is always ${[...values]} given ${key}`);
      }
    }
  });

  it('exhaustive, across tables: two barangays and their combined table together leak no hidden count', () => {
    // Every pair of 2 × 2 barangay tables with totals 0..6, published with the combined table (and both totals).
    const all = Array.from({ length: 7 }, (_, n) => [...tables(2, 2, n)]);
    const groups = new Map<string, Map<string, Set<number>>>();
    for (let n1 = 0; n1 <= 6; n1++)
      for (let n2 = 0; n2 <= 6; n2++)
        for (const a of all[n1]!)
          for (const b of all[n2]!) {
            const ta = suppressTable(rows(2), cols(2), a),
              tb = suppressTable(rows(2), cols(2), b);
            const key = [published(ta), published(tb), published(combineTables([ta, tb]))].join('|');
            const g = groups.get(key) ?? new Map<string, Set<number>>();
            for (const [pos, v] of hiddenTruth(ta, a)) g.set(`A${pos}`, (g.get(`A${pos}`) ?? new Set()).add(v));
            for (const [pos, v] of hiddenTruth(tb, b)) g.set(`B${pos}`, (g.get(`B${pos}`) ?? new Set()).add(v));
            groups.set(key, g);
          }
    for (const [, g] of groups) for (const [pos, values] of g) assert.ok(values.size >= 2, `${pos} recovered: ${[...values]}`);
  });

  it('a combined table is built from the published barangay tables only (raw counts never reach it)', () => {
    let seed = 11;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    for (let i = 0; i < 200; i++) {
      const parts = Array.from({ length: 3 }, () =>
        suppressTable(
          rows(6),
          cols(4),
          Array.from({ length: 6 }, () =>
            Array.from({ length: 4 }, () => (rnd() < 0.5 ? 0 : rnd() < 0.4 ? 1 + Math.floor(rnd() * 4) : 5 + Math.floor(rnd() * 20))),
          ),
        ),
      );
      // The same published parts with the hidden truths scrubbed give the same combined table.
      const scrubbed = parts.map((p) => JSON.parse(JSON.stringify(p)) as SuppressedTable);
      assert.deepEqual(combineTables(scrubbed), combineTables(parts));
      const c = combineTables(parts);
      for (const cell of c.cells.flat()) {
        if (cell.value !== null) assert.equal(cell.suppressed, null);
        else assert.ok(cell.range && cell.range.min <= cell.range.max);
        if (cell.display === '<5') assert.ok(cell.range!.min >= 1 && cell.range!.max <= 4);
      }
      assert.equal(
        c.total,
        parts.reduce((s, p) => s + p.total, 0),
      );
    }
  });

  it("QA's linear solver: no hidden count is determined by the published row, column and grand totals", () => {
    const rank = (m0: number[][]) => {
      const m = m0.map((r) => [...r]);
      let rk = 0;
      const cols = m[0]?.length ?? 0;
      for (let c = 0; c < cols && rk < m.length; c++) {
        let p = -1;
        for (let r = rk; r < m.length; r++)
          if (Math.abs(m[r]![c]!) > 1e-9) {
            p = r;
            break;
          }
        if (p < 0) continue;
        [m[rk], m[p]] = [m[p]!, m[rk]!];
        for (let r = 0; r < m.length; r++)
          if (r !== rk) {
            const f = m[r]![c]! / m[rk]![c]!;
            for (let k = c; k < cols; k++) m[r]![k]! -= f * m[rk]![k]!;
          }
        rk++;
      }
      return rk;
    };
    let seed = 1,
      leaks = 0;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let n = 0; n < 20000; n++) {
      const counts = Array.from({ length: 6 }, () =>
        Array.from({ length: 4 }, () => {
          const x = rnd();
          return x < 0.6 ? 0 : x < 0.8 ? 1 + Math.floor(rnd() * 4) : 5 + Math.floor(rnd() * 30);
        }),
      );
      const t = suppressTable(rows(6), cols(4), counts);
      const hid: boolean[][] = Array.from({ length: 7 }, (_, r) =>
        Array.from(
          { length: 5 },
          (_, c) =>
            (r < 6 && c < 4 ? t.cells[r]![c]! : r < 6 ? t.row_totals[r]! : c < 4 ? t.column_totals[c]! : { value: t.total }).value === null,
        ),
      );
      const vars: Array<[number, number]> = [];
      for (let r = 0; r <= 6; r++) for (let c = 0; c <= 4; c++) if (hid[r]![c]) vars.push([r, c]);
      if (!vars.length) continue;
      const idx = new Map(vars.map((v, i) => [`${v[0]},${v[1]}`, i]));
      const eqs: number[][] = [];
      const add = (cs: Array<[number, number, number]>) => {
        const e = new Array(vars.length).fill(0);
        let any = false;
        for (const [r, c, s] of cs) {
          const i = idx.get(`${r},${c}`);
          if (i !== undefined) {
            e[i] += s;
            any = true;
          }
        }
        if (any) eqs.push(e);
      };
      for (let r = 0; r <= 6; r++) add([...Array.from({ length: 4 }, (_, c) => [r, c, 1] as [number, number, number]), [r, 4, -1]]);
      for (let c = 0; c <= 4; c++) add([...Array.from({ length: 6 }, (_, r) => [r, c, 1] as [number, number, number]), [6, c, -1]]);
      const base = rank(eqs);
      vars.forEach((_, i) => {
        const e = new Array(vars.length).fill(0);
        e[i] = 1;
        if (rank([...eqs, e]) === base) leaks++;
      });
    }
    assert.equal(leaks, 0);
  });
});
