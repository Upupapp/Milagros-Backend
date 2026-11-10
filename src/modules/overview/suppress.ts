/**
 * Small-cell suppression for counts of people (Q-17, applied on the server; Q-59: age × sex only for now, reusable).
 * - Primary: a cell (or a row or column total) from 1 to 4 is shown as "<5".
 * - Complementary: if a row or column has exactly one hidden cell, the next smallest visible cell of that line is hidden
 *   too ("hidden"), so the hidden value can't be worked out from the total. Repeated until no line has exactly one.
 * The grand total is never hidden (it is the registered count shown elsewhere). Hidden cells carry no value.
 */
export const SUPPRESS_BELOW = 5;
export type Cell = { value: number | null; display: string; suppressed: null | 'under_5' | 'complementary' };
export interface SuppressedTable { rows: string[]; columns: string[]; cells: Cell[][]; row_totals: Cell[]; column_totals: Cell[]; total: number; rule: { primary: string; complementary: string } }

export function suppressTable(rows: string[], columns: string[], counts: number[][]): SuppressedTable {
  const R = rows.length, K = columns.length;
  // The grid with margins: rows 0..R-1 and R (column totals), columns 0..K-1 and K (row totals).
  const v: number[][] = Array.from({ length: R + 1 }, (_, r) => Array.from({ length: K + 1 }, (_, c) => {
    if (r < R && c < K) return counts[r]![c]!;
    if (r < R) return counts[r]!.reduce((a, b) => a + b, 0);
    if (c < K) return counts.reduce((a, row) => a + row[c]!, 0);
    return counts.flat().reduce((a, b) => a + b, 0);
  }));
  const hide: Array<Array<null | 'under_5' | 'complementary'>> = v.map((row, r) => row.map((x, c) => (r === R && c === K ? null : x >= 1 && x < SUPPRESS_BELOW ? 'under_5' : null)));
  // A line is a row (its K cells plus its row total) or a column (its R cells plus its column total).
  const lines: Array<Array<[number, number]>> = [
    ...Array.from({ length: R + 1 }, (_, r) => Array.from({ length: K + 1 }, (_, c) => [r, c] as [number, number])),
    ...Array.from({ length: K + 1 }, (_, c) => Array.from({ length: R + 1 }, (_, r) => [r, c] as [number, number])),
  ];
  for (let changed = true; changed;) {
    changed = false;
    for (const line of lines) {
      const cells = line.filter(([r, c]) => !(r === R && c === K));
      if (cells.filter(([r, c]) => hide[r]![c]).length !== 1) continue;
      const open = cells.filter(([r, c]) => !hide[r]![c]).sort(([a, b], [c, d]) => (v[a]![b]! === 0 ? 1 : 0) - (v[c]![d]! === 0 ? 1 : 0) || v[a]![b]! - v[c]![d]!);
      const next = open[0];
      if (!next) continue;
      hide[next[0]]![next[1]] = 'complementary';
      changed = true;
    }
  }
  const cell = (r: number, c: number): Cell => {
    const h = hide[r]![c] ?? null;
    return { value: h ? null : v[r]![c]!, display: h === 'under_5' ? '<5' : h === 'complementary' ? 'hidden' : String(v[r]![c]!), suppressed: h };
  };
  return {
    rows, columns,
    cells: Array.from({ length: R }, (_, r) => Array.from({ length: K }, (_, c) => cell(r, c))),
    row_totals: Array.from({ length: R }, (_, r) => cell(r, K)),
    column_totals: Array.from({ length: K }, (_, c) => cell(R, c)),
    total: v[R]![K]!,
    rule: { primary: 'counts from 1 to 4 are shown as "<5"', complementary: 'when a row or column has exactly one hidden count, its next smallest count is hidden too' },
  };
}
