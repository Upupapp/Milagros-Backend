import { createHash } from 'node:crypto';
import { readZip, zip } from '../../lib/zip.ts';
import { dateSerial, xmlText } from '../../lib/xlsx.ts';

/**
 * Fills the LGU's Pre-DisasterProfile template (sheet `Pre-DisasterProfile`, data rows 7–36, TOTAL row 37) without
 * touching its structure. Only these parts change:
 * - xl/worksheets/sheet1.xml: the data cells, keeping every template style; when more than 30 people are listed,
 *   clones of row 36 are inserted, and the TOTAL row, the filler rows, the per-row merges, the conditional formats,
 *   the drop-down ranges, the shared-formula ranges and the dimension are moved or extended to match;
 * - xl/calcChain.xml: only when rows are added, regenerated in the template's own order;
 * - docProps/custom.xml: only for a partial export, two properties saying so (the sheet is never marked).
 * Formulas are kept exactly. Their cached values are computed with the template's own formula semantics as of the
 * export date, so viewers that do not recalculate show what Excel shows.
 */
export const TEMPLATE_ROWS = 30;
const FIRST_ROW = 7;
const LAST_TEMPLATE_ROW = FIRST_ROW + TEMPLATE_ROWS - 1; // 36
const TOTAL_ROW = LAST_TEMPLATE_ROW + 1; // 37
const SHEET = 'xl/worksheets/sheet1.xml';
const BANDS = ['W', 'X', 'Y', 'Z', 'AA', 'AB', 'AC', 'AD', 'AE', 'AF', 'AG', 'AH', 'AI', 'AJ'] as const;
type Band = (typeof BANDS)[number];

export const PREFER_NOT = 'PREFER NOT TO SAY';
export type Sex = 'MALE' | 'FEMALE' | typeof PREFER_NOT | null;
/** Column K when no sex is on record (live test D10.5). The template counts nobody without MALE or FEMALE in an age column. */
const NO_SEX = 'NOT RECORDED';
/** Whether the template can count this person: its age, disability and solo parent columns are all by male and female. */
export const isMaleOrFemale = (k: Sex): k is 'MALE' | 'FEMALE' => k === 'MALE' || k === 'FEMALE';
/** One person's row. Text fields are written as typed; null/false is left blank, except the sex (NO_SEX). */
export interface PersonRow {
  A: string | null;
  C: string | null;
  D: string | null;
  E: string | null;
  F: string | null;
  G: string | null;
  /** YYYY-MM-DD, already checked to be a real, non-future date. */
  H: string | null;
  J: string | null;
  K: Sex;
  L: string | null;
  O: string | null;
  P: string | null;
  T: string | null;
  V: string | null;
  pwd: boolean;
  solo_parent: boolean;
  four_ps: boolean;
}

// ---------------------------------------------------------------- the template's formula semantics
/** Excel DATEDIF(start, end, "y"|"m"): whole years or months from start to end. A blank start is serial 0 (1899-12-31). */
export function datedif(start: string | null, end: string, unit: 'y' | 'm'): number {
  const s = start ?? '1899-12-31';
  const [sy, sm, sd] = s.split('-').map(Number) as [number, number, number];
  const [ey, em, ed] = end.split('-').map(Number) as [number, number, number];
  let months = (ey - sy) * 12 + (em - sm);
  if (ed < sd) months--;
  return unit === 'm' ? months : Math.floor(months / 12);
}
/** Column I: "" for no date, "<m> month(s)" under one year, else whole years. */
export function ageCell(h: string | null, today: string): string | number {
  if (!h) return '';
  return datedif(h, today, 'y') < 1 ? `${datedif(h, today, 'm')} month(s)` : datedif(h, today, 'y');
}
/** Excel comparison of column I (text or number) with a number: any text is greater than any number. */
const iGe = (i: string | number, n: number) => (typeof i === 'string' ? true : i >= n);
const iLe = (i: string | number, n: number) => (typeof i === 'string' ? false : i <= n);
/** The fourteen band cells exactly as the template's formulas compute them (1 or "-"), defects included. */
export function templateBands(h: string | null, k: Sex, today: string): Record<Band, 1 | '-'> {
  const y = datedif(h, today, 'y'),
    m = datedif(h, today, 'm'),
    i = ageCell(h, today);
  const male = k === 'MALE',
    female = k === 'FEMALE';
  const v = (b: boolean): 1 | '-' => (b ? 1 : '-');
  return {
    W: v(m >= 0 && m <= 6 && male),
    X: v(m >= 0 && m <= 6 && female),
    Y: v(iGe(i, 1) && iLe(i, 3) && male),
    Z: v(m >= 7 && y < 2 && female),
    AA: v(y >= 3 && y <= 5 && male),
    AB: v(y >= 3 && y <= 5 && female),
    AC: v(y >= 6 && y <= 12 && male),
    AD: v(y >= 6 && y <= 12 && female),
    AE: v(y >= 13 && y <= 17 && male),
    AF: v(y >= 13 && y <= 17 && female),
    AG: v(y >= 18 && y <= 59 && male),
    AH: v(y >= 18 && y <= 59 && female),
    AI: v(y >= 60 && male),
    AJ: v(y >= 60 && female),
  };
}
/** The class the header names intend (0–6 months, 7 months–2 years, 3–5, 6–12, 13–17, 18–59, 60+), or null. */
export function headerClass(h: string | null, today: string) {
  if (!h) return null;
  const y = datedif(h, today, 'y'),
    m = datedif(h, today, 'm');
  if (m <= 6) return 'infant_0_6m';
  if (y <= 2) return 'toddler_7m_2y';
  if (y <= 5) return 'preschool_3_5';
  if (y <= 12) return 'school_6_12';
  if (y <= 17) return 'teen_13_17';
  if (y <= 59) return 'adult_18_59';
  return 'senior_60_plus';
}
/** People whose template count differs from the header's intent (defects D-1 and D-2), by code. */
export function templateDifferences(people: Array<Pick<PersonRow, 'H' | 'K'>>, today: string) {
  const out = {
    MALE_7_11_MONTHS_UNCOUNTED: 0,
    MALE_AGE_3_COUNTED_TWICE: 0,
    FEMALE_AGE_2_UNCOUNTED: 0,
    SEX_WITHOUT_BIRTHDATE_COUNTED_SENIOR: 0,
  };
  for (const p of people) {
    if (!isMaleOrFemale(p.K)) continue;
    if (!p.H) {
      out.SEX_WITHOUT_BIRTHDATE_COUNTED_SENIOR++;
      continue;
    }
    const y = datedif(p.H, today, 'y'),
      m = datedif(p.H, today, 'm');
    if (p.K === 'MALE' && m >= 7 && m <= 11) out.MALE_7_11_MONTHS_UNCOUNTED++;
    if (p.K === 'MALE' && y === 3) out.MALE_AGE_3_COUNTED_TWICE++;
    if (p.K === 'FEMALE' && y === 2) out.FEMALE_AGE_2_UNCOUNTED++;
  }
  return Object.entries(out).map(([code, people]) => ({ code, people }));
}

// ---------------------------------------------------------------- XML helpers
const cellRe = /<c r="([A-Z]+)(\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
const styleOf = (attrs: string) => /\ss="(\d+)"/.exec(attrs)?.[1];
const withStyle = (ref: string, attrs: string, rest: string) => {
  const s = styleOf(attrs);
  return `<c r="${ref}"${s ? ` s="${s}"` : ''}${rest}`;
};
const text = (ref: string, attrs: string, v: string) =>
  withStyle(ref, attrs, ` t="inlineStr"><is><t xml:space="preserve">${xmlText(v)}</t></is></c>`);
const num = (ref: string, attrs: string, v: number) => withStyle(ref, attrs, `><v>${v}</v></c>`);
const bool = (ref: string, attrs: string) => withStyle(ref, attrs, ` t="b"><v>1</v></c>`);
/** A formula cell keeping its <f> exactly, with a new cached value (number, or string with t="str"). */
function cached(ref: string, attrs: string, inner: string, v: string | number) {
  const f = /<f[^>]*?(?:\/>|>[\s\S]*?<\/f>)/.exec(inner)?.[0] ?? '';
  const keep = attrs.replace(/\st="[^"]*"/, '');
  return typeof v === 'number' ? `<c r="${ref}"${keep}>${f}<v>${v}</v></c>` : `<c r="${ref}"${keep} t="str">${f}<v>${xmlText(v)}</v></c>`;
}
const renumber = (rowXml: string, from: number, to: number) =>
  rowXml
    .replace(new RegExp(`(<row r=")${from}(")`), (_m, a: string, b: string) => `${a}${to}${b}`)
    .replace(new RegExp(`(<c r="[A-Z]+)${from}(")`, 'g'), (_m, a: string, b: string) => `${a}${to}${b}`);

function fillRow(rowXml: string, r: number, p: PersonRow, today: string) {
  const bands = templateBands(p.H, p.K, today);
  const values: Record<string, string | number | true | null> = {
    A: p.A,
    C: p.C,
    D: p.D,
    E: p.E,
    F: p.F,
    G: p.G,
    H: p.H ? dateSerial(p.H) : null,
    J: p.J,
    K: p.K ?? NO_SEX,
    L: p.L,
    O: p.O,
    P: p.P,
    T: p.T,
    V: p.V,
    AO: p.pwd && p.K === 'MALE' ? true : null,
    AP: p.pwd && p.K === 'FEMALE' ? true : null,
    AS: p.solo_parent && p.K === 'MALE' ? true : null,
    AT: p.solo_parent && p.K === 'FEMALE' ? true : null,
    BB: p.four_ps ? true : null,
  };
  return rowXml.replace(cellRe, (whole, col: string, row: string, attrs: string, inner: string | undefined) => {
    const ref = `${col}${row}`;
    if (Number(row) !== r) return whole;
    if (col === 'I') return cached(ref, attrs, inner ?? '', ageCell(p.H, today));
    if ((BANDS as readonly string[]).includes(col)) return cached(ref, attrs, inner ?? '', bands[col as Band]);
    const v = values[col];
    if (v === undefined || v === null || v === '') return whole;
    if (v === true) return bool(ref, attrs);
    return typeof v === 'number' ? num(ref, attrs, v) : text(ref, attrs, v);
  });
}

/** The TOTAL row: ranges extended to the last data row and cached totals recomputed from the written values. */
function totalRow(rowXml: string, last: number, people: PersonRow[], today: string) {
  const bandTotals = Object.fromEntries(BANDS.map((b) => [b, 0])) as Record<Band, number>;
  for (const p of people) {
    const b = templateBands(p.H, p.K, today);
    for (const k of BANDS) if (b[k] === 1) bandTotals[k]++;
  }
  const trueCount: Record<string, number> = {
    AM: 0,
    AN: 0,
    AO: people.filter((p) => p.pwd && p.K === 'MALE').length,
    AP: people.filter((p) => p.pwd && p.K === 'FEMALE').length,
    AS: people.filter((p) => p.solo_parent && p.K === 'MALE').length,
    AT: people.filter((p) => p.solo_parent && p.K === 'FEMALE').length,
    AU: 0,
    AV: 0,
    AW: 0,
    AX: 0,
    AY: 0,
    AZ: 0,
    BB: people.filter((p) => p.four_ps).length,
  };
  const out = rowXml.replace(
    /((?:SUM|COUNTIF)\([A-Z]+)7:([A-Z]+)36([,)])/g,
    (_m, a: string, b: string, c: string) => `${a}${FIRST_ROW}:${b}${last}${c}`,
  );
  return out.replace(cellRe, (whole, col: string, row: string, attrs: string, inner: string | undefined) => {
    if (!inner || !inner.includes('<f')) return whole;
    const ref = `${col}${row}`;
    if (col === 'B') return cached(ref, attrs, inner, 0); // B is left blank (Q-25), so its SUM is 0
    if (col in bandTotals) return cached(ref, attrs, inner, bandTotals[col as Band]);
    if (col in trueCount) return cached(ref, attrs, inner, trueCount[col]!);
    return whole;
  });
}

interface FillOptions {
  today: string;
  partial: { withheld_families: number } | null;
}

/** The filled workbook's parts, from the template's parts. Throws if the template is not the expected one. */
export function fillParts(parts: Map<string, Buffer>, people: PersonRow[], o: FillOptions): Map<string, Buffer> {
  const out = new Map(parts);
  const sheet = parts.get(SHEET)?.toString('utf8');
  if (!sheet || !sheet.includes('<sheetData>') || !parts.get('xl/workbook.xml')?.toString('utf8').includes('name="Pre-DisasterProfile"'))
    throw new Error('Not the Pre-DisasterProfile template');
  const head = sheet.slice(0, sheet.indexOf('<sheetData>') + '<sheetData>'.length);
  const tail = sheet.slice(sheet.indexOf('</sheetData>'));
  const rows = [...sheet.slice(head.length, sheet.length - tail.length).matchAll(/<row r="(\d+)"[^>]*?(?:\/>|>[\s\S]*?<\/row>)/g)].map(
    (m) => ({ r: Number(m[1]), xml: m[0] }),
  );
  const byNo = new Map(rows.map((x) => [x.r, x.xml]));
  const n = people.length;
  const extra = Math.max(0, n - TEMPLATE_ROWS);
  const last = LAST_TEMPLATE_ROW + extra; // last data row
  const total = TOTAL_ROW + extra;
  const body: string[] = [];
  for (const x of rows) {
    if (x.r < FIRST_ROW) {
      body.push(x.xml);
      continue;
    }
    if (x.r <= LAST_TEMPLATE_ROW) {
      const i = x.r - FIRST_ROW;
      body.push(i < n ? fillRow(x.xml, x.r, people[i]!, o.today) : x.xml);
      if (x.r === LAST_TEMPLATE_ROW) {
        for (let r = TOTAL_ROW; r <= last; r++)
          body.push(fillRow(renumber(byNo.get(LAST_TEMPLATE_ROW)!, LAST_TEMPLATE_ROW, r), r, people[r - FIRST_ROW]!, o.today));
      }
      continue;
    }
    if (x.r === TOTAL_ROW) {
      body.push(totalRow(renumber(x.xml, TOTAL_ROW, total), last, people, o.today));
      continue;
    }
    body.push(extra ? renumber(x.xml, x.r, x.r + extra) : x.xml);
  }
  let h = head,
    t = tail;
  // Shared formula masters (in row 7) cover every data row.
  const joined = body.join('').replace(/(<f t="shared" ref="[A-Z]+7:[A-Z]+)36(")/g, (_m, a: string, b: string) => `${a}${last}${b}`);
  if (extra) {
    h = h.replace(/<dimension ref="A1:BH(\d+)"\/>/, (_m, d: string) => `<dimension ref="A1:BH${Number(d) + extra}"/>`);
    // Per-row merges: data rows get AK:AL and AQ:AR like the template rows; the TOTAL row keeps its own.
    t = t.replace(/<mergeCells count="\d+">([\s\S]*?)<\/mergeCells>/, (_m, inner: string) => {
      const kept = [...inner.matchAll(/<mergeCell ref="([A-Z]+\d+:[A-Z]+\d+)"\/>/g)]
        .map((m) => m[1]!)
        .filter((ref) => !/^(AK|AQ)37:/.test(ref));
      const added: string[] = [];
      for (let r = TOTAL_ROW; r <= last; r++) added.push(`AK${r}:AL${r}`, `AQ${r}:AR${r}`);
      added.push(`AK${total}:AL${total}`, `AQ${total}:AR${total}`);
      const all = [...kept, ...added];
      return `<mergeCells count="${all.length}">${all.map((ref) => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>`;
    });
    // Conditional formats and drop-downs: data ranges reach the last data row; the TOTAL row's ranges move with it.
    const moveRef = (part: string) => {
      const data = /^([A-Z]+)7:([A-Z]+)36$/.exec(part);
      if (data) return `${data[1]}7:${data[2]}${last}`;
      const one = /^([A-Z]+)37$/.exec(part);
      if (one) return `${one[1]}${total}`;
      const span = /^([A-Z]+)37:([A-Z]+)37$/.exec(part);
      return span ? `${span[1]}${total}:${span[2]}${total}` : part;
    };
    t = t.replace(/sqref="([^"]*)"/g, (_m, sq: string) => `sqref="${sq.split(' ').map(moveRef).join(' ')}"`);
    const chain = parts.get('xl/calcChain.xml')!.toString('utf8');
    out.set('xl/calcChain.xml', Buffer.from(extendCalcChain(chain, last, total), 'utf8'));
  }
  out.set(SHEET, Buffer.from(h + joined + t, 'utf8'));
  if (o.partial) {
    const custom = parts.get('docProps/custom.xml')!.toString('utf8');
    const pid = Math.max(1, ...[...custom.matchAll(/pid="(\d+)"/g)].map((m) => Number(m[1]))) + 1;
    const props = `<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="${pid}" name="SakunaExportPartial"><vt:lpwstr>true</vt:lpwstr></property><property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="${pid + 1}" name="SakunaExportWithheldFamilies"><vt:i4>${o.partial.withheld_families}</vt:i4></property>`;
    out.set('docProps/custom.xml', Buffer.from(custom.replace('</Properties>', `${props}</Properties>`), 'utf8'));
  }
  return out;
}

/** calcChain for more rows: the TOTAL row's entries renumbered, and the row-36 data pattern repeated for every data row. */
function extendCalcChain(chain: string, last: number, total: number) {
  const entries = [...chain.matchAll(/<c [^>]*\/>/g)].map((m) => m[0]);
  const rowOf = (e: string) => Number(/r="[A-Z]+(\d+)"/.exec(e)![1]);
  const firstData = entries.findIndex((e) => rowOf(e) === LAST_TEMPLATE_ROW);
  const pattern = entries.filter((e) => rowOf(e) === LAST_TEMPLATE_ROW);
  const before = entries.slice(0, firstData).map((e) => e.replace(/(r="[A-Z]+)37"/, (_m, a: string) => `${a}${total}"`));
  const after = entries
    .slice(firstData)
    .filter((e) => rowOf(e) === TOTAL_ROW)
    .map((e) => e.replace(/(r="[A-Z]+)37"/, (_m, a: string) => `${a}${total}"`));
  const data: string[] = [];
  for (let r = last; r >= FIRST_ROW; r--) for (const e of pattern) data.push(e.replace(/(r="[A-Z]+)36"/, (_m, a: string) => `${a}${r}"`));
  return chain.slice(0, chain.indexOf('<c ')) + [...before, ...data, ...after].join('') + '</calcChain>';
}

export function buildWorkbook(template: Buffer, people: PersonRow[], o: FillOptions, at: Date): Buffer {
  const parts = readZip(template);
  const filled = fillParts(parts, people, o);
  return zip(
    [...filled].map(([name, data]) => ({ name, data })),
    at,
  );
}

export const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
