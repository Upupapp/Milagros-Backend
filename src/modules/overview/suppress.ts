/**
 * Small-cell suppression for counts of people (Q-17, applied on the server; Q-59: age × sex only for now, reusable).
 * Safe against recovery from row, column and grand totals, and across the per-barangay and multi-barangay tables
 * (QA1-01, QA1-02). The method, in Kim's rule's terms (API-DASHBOARDS §3.1):
 *
 * Per barangay (the unit):
 * 1. Primary: a count from 1 to 4 shows "<5". A true 0 is never shown as "<5".
 * 2. Complementary, widened (secondary suppression): every other cell in a row or a column that holds a "<5" is
 *    hidden too ("hidden"), so no line is left with one hidden cell and the choice depends on no hidden value.
 * 3. Totals: a row or column total that includes a hidden cell shows "hidden". The grand total (the registered count,
 *    published anyway) stays.
 * 4. Audit: what is published leaves one equation over the hidden cells (their sum = total − visible cells), with
 *    each "<5" in 1..4 and each "hidden" cell 0 or 5+. Every hidden cell and hidden total must keep at least two
 *    possible values; otherwise the whole table is hidden: "Too few residents in this selection to show safely".
 *
 * Several barangays (the LGU-wide or a scoped table) are summed from the barangays' published tables only: a figure is
 * exact when every part is shown, else a range (or "<5") worked out from the published parts. So a combined table
 * adds no information beyond the barangay tables, and nothing can be subtracted out of it.
 */
const SUPPRESS_BELOW = 5;
export const TOO_FEW = 'Too few residents in this selection to show safely';
export type Cell = {
  value: number | null;
  display: string;
  suppressed: null | 'under_5' | 'hidden' | 'range';
  range: { min: number; max: number } | null;
};
export interface SuppressedTable {
  rows: string[];
  columns: string[];
  cells: Cell[][];
  row_totals: Cell[];
  column_totals: Cell[];
  total: number;
  hidden_table: boolean;
  sentence: string | null;
  rule: { primary: string; complementary: string; totals: string; table: string; combined: string };
}
const RULE = {
  primary: 'counts from 1 to 4 are shown as "<5"; a true 0 shows as 0',
  complementary: 'every other count in a row or column holding a "<5" is hidden too',
  totals: 'a row or column total that includes a hidden count is hidden',
  table: `when a hidden count could still be worked out, the whole table is hidden ("${TOO_FEW}")`,
  combined: 'a table over several barangays is summed from their shown tables: exact where every part is shown, otherwise a range',
};
const shown = (v: number): Cell => ({ value: v, display: String(v), suppressed: null, range: null });
const hid = (kind: 'under_5' | 'hidden', min: number, max: number): Cell => ({
  value: null,
  display: kind === 'under_5' ? '<5' : 'hidden',
  suppressed: kind,
  range: { min, max },
});

/** Sums that k cells in 1..4 and m cells in {0} ∪ 5.. can make, as a membership test. */
const reachable = (k: number, m: number) => (s: number) => (s >= k && s <= 4 * k) || (m > 0 && s >= k + 5);
/** Feasible values of a group (k "<5", m hidden) whose complement (k2, m2) must make the rest of `total`. */
function feasible(k: number, m: number, k2: number, m2: number, total: number): number[] {
  const group = reachable(k, m),
    rest = reachable(k2, m2),
    out: number[] = [];
  for (let s = 0; s <= total; s++) if (group(s) && rest(total - s)) out.push(s);
  return out;
}

export function suppressTable(rows: string[], columns: string[], counts: number[][]): SuppressedTable {
  const R = rows.length,
    K = columns.length;
  const total = counts.flat().reduce((a, b) => a + b, 0);
  const rowSum = (r: number) => counts[r]!.reduce((a, b) => a + b, 0);
  const colSum = (c: number) => counts.reduce((a, row) => a + row[c]!, 0);
  const primary = (r: number, c: number) => counts[r]![c]! >= 1 && counts[r]![c]! < SUPPRESS_BELOW;
  const pRows = new Set<number>(),
    pCols = new Set<number>();
  for (let r = 0; r < R; r++)
    for (let c = 0; c < K; c++)
      if (primary(r, c)) {
        pRows.add(r);
        pCols.add(c);
      }
  const hidden = (r: number, c: number) => pRows.has(r) || pCols.has(c);
  if (!pRows.size) {
    return {
      rows,
      columns,
      cells: counts.map((row) => row.map(shown)),
      row_totals: rows.map((_, r) => shown(rowSum(r))),
      column_totals: columns.map((_, c) => shown(colSum(c))),
      total,
      hidden_table: false,
      sentence: null,
      rule: RULE,
    };
  }
  // The published equation: the hidden cells sum to S; "<5" cells lie in 1..4, other hidden cells are 0 or 5+.
  let k = 0,
    m = 0,
    visible = 0;
  for (let r = 0; r < R; r++)
    for (let c = 0; c < K; c++) {
      if (!hidden(r, c)) visible += counts[r]![c]!;
      else if (primary(r, c)) k++;
      else m++;
    }
  const S = total - visible;
  const range = (vals: number[]) => ({ min: vals[0]!, max: vals.at(-1)! });
  let safe = true;
  const cells = counts.map((row, r) =>
    row.map((v, c) => {
      if (!hidden(r, c)) return shown(v);
      const p = primary(r, c);
      const vals = feasible(p ? 1 : 0, p ? 0 : 1, k - (p ? 1 : 0), m - (p ? 0 : 1), S).filter((x) =>
        p ? x >= 1 && x <= 4 : x === 0 || x >= 5,
      );
      if (vals.length < 2) safe = false;
      return vals.length ? hid(p ? 'under_5' : 'hidden', vals[0]!, vals.at(-1)!) : hid(p ? 'under_5' : 'hidden', 0, 0);
    }),
  );
  const line = (indices: Array<[number, number]>, sum: number): Cell => {
    if (!indices.some(([r, c]) => hidden(r, c))) return shown(sum);
    let gk = 0,
      gm = 0,
      gv = 0;
    for (const [r, c] of indices) {
      if (!hidden(r, c)) gv += counts[r]![c]!;
      else if (primary(r, c)) gk++;
      else gm++;
    }
    const vals = feasible(gk, gm, k - gk, m - gm, S);
    if (vals.length < 2) safe = false;
    const rg = vals.length ? range(vals) : { min: 0, max: 0 };
    return { value: null, display: 'hidden', suppressed: 'hidden', range: { min: gv + rg.min, max: gv + rg.max } };
  };
  const row_totals = rows.map((_, r) =>
    line(
      columns.map((__, c) => [r, c] as [number, number]),
      rowSum(r),
    ),
  );
  const column_totals = columns.map((_, c) =>
    line(
      rows.map((__, r) => [r, c] as [number, number]),
      colSum(c),
    ),
  );
  if (!safe) return hiddenTable(rows, columns, total);
  return { rows, columns, cells, row_totals, column_totals, total, hidden_table: false, sentence: null, rule: RULE };
}

/** The whole table hidden: only its total (published elsewhere) is shown; each count lies in 0..total. */
function hiddenTable(rows: string[], columns: string[], total: number): SuppressedTable {
  const h = (): Cell => ({ value: null, display: 'hidden', suppressed: 'hidden', range: { min: 0, max: total } });
  return {
    rows,
    columns,
    cells: rows.map(() => columns.map(h)),
    row_totals: rows.map(h),
    column_totals: columns.map(h),
    total,
    hidden_table: true,
    sentence: TOO_FEW,
    rule: RULE,
  };
}

/**
 * The table over several barangays, from their published tables only (never from the raw counts): exact where every
 * part is shown; else the range the published parts allow ("<5" when that range is 1..4). One part: that part as is.
 */
export function combineTables(parts: SuppressedTable[]): SuppressedTable {
  if (parts.length === 1) return parts[0]!;
  const first = parts[0]!;
  const add = (pick: (t: SuppressedTable) => Cell): Cell => {
    let min = 0,
      max = 0,
      exact = true;
    for (const p of parts) {
      const c = pick(p);
      if (c.value !== null) {
        min += c.value;
        max += c.value;
      } else {
        exact = false;
        min += c.range!.min;
        max += c.range!.max;
      }
    }
    if (exact) return shown(min);
    if (min >= 1 && max <= 4) return { value: null, display: '<5', suppressed: 'under_5', range: { min, max } };
    return { value: null, display: min === max ? String(min) : `${min}–${max}`, suppressed: 'range', range: { min, max } };
  };
  const total = parts.reduce((s, p) => s + p.total, 0);
  const all = parts.every((p) => p.hidden_table);
  if (all && parts.length) return hiddenTable(first.rows, first.columns, total);
  const cells = first.rows.map((_, r) => first.columns.map((__, c) => add((t) => t.cells[r]![c]!)));
  // UX-41, QA3-P10: when every count would be a range or hidden, the table says nothing exact, so it is hidden whole too
  // (the page and the exports then show the same sentence).
  if (!cells.flat().some((c) => c.value !== null)) return hiddenTable(first.rows, first.columns, total);
  return {
    rows: first.rows,
    columns: first.columns,
    cells,
    row_totals: first.rows.map((_, r) => add((t) => t.row_totals[r]!)),
    column_totals: first.columns.map((_, c) => add((t) => t.column_totals[c]!)),
    total,
    hidden_table: false,
    sentence: null,
    rule: RULE,
  };
}
