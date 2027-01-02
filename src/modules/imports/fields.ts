/**
 * Historical imports (Kim, 20 Nov 2026): the columns of an import, how a file's headers are matched to them, and how a
 * cell's text becomes a value (dates, amounts, choices). Shared by every kind of import.
 */
import type { ImportMapping } from '../../data/collections.ts';
import { serialToDate } from '../../lib/xlsx-read.ts';
import { fullName } from '../../lib/format-name.ts';

/** `month`: a month or only a year, "2019-03" or "2019" (2 Jan 2027). */
export type FieldKind = 'text' | 'date' | 'month' | 'number' | 'enum';
export interface FieldDef {
  key: string;
  label: string;
  required: boolean;
  kind: FieldKind;
  options?: string[];
  /** How staff see an option when it is a stored key ("storm_surge" → "Storm surge"); options without one are shown as they are. */
  optionLabels?: Record<string, string>;
  /** Header names that mean this field (English and Tagalog), compared without case, spaces or punctuation. */
  headers: string[];
  /** Header names that mean this field only as the whole header, never inside a longer one (QA, 1 Dec 2026: "Incident" is the type). */
  exactHeaders?: string[];
  /** Cell values that mean an option (compared the same way) → the option. */
  aliases?: Record<string, string>;
  /** What to enter (the template's Instructions sheet). */
  hint: string;
  max?: number;
  /** date and month: not after today. */
  past?: boolean;
  /** month: the first one that can be right, and what to say about an earlier one. */
  earliest?: { value: string; message: string };
}
export type Value = string | number | null;
export type Normalized = Record<string, Value>;

/** Lower case, letters and digits only, accents dropped: "Brgy. Tawad" → "brgytawad". */
export const squash = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

/** The file's columns matched to the fields: an exact header first, then a header that contains a known name. */
export function suggestMapping(fields: readonly FieldDef[], columns: readonly string[]): Record<string, number | null> {
  const cols = columns.map(squash);
  const out: Record<string, number | null> = Object.fromEntries(fields.map((f) => [f.key, null]));
  const used = new Set<number>();
  const names = (f: FieldDef) => [f.label, ...f.headers].map(squash).filter(Boolean);
  const exact = (f: FieldDef) => [...names(f), ...(f.exactHeaders ?? []).map(squash)];
  for (const f of fields) {
    const i = cols.findIndex((c, i) => !used.has(i) && c !== '' && exact(f).includes(c));
    if (i >= 0) {
      out[f.key] = i;
      used.add(i);
    }
  }
  // Then containment, longest known name first (so "date applied" is not taken by "date").
  const pairs = fields.flatMap((f) => names(f).map((n) => ({ f, n }))).sort((a, b) => b.n.length - a.n.length);
  for (const { f, n } of pairs) {
    if (out[f.key] !== null || n.length < 3) continue;
    const i = cols.findIndex((c, i) => !used.has(i) && c.includes(n));
    if (i >= 0) {
      out[f.key] = i;
      used.add(i);
    }
  }
  return out;
}

const looksLikeData = (c: string) => /^[\d\s.,/:₱-]+$/.test(c);
/**
 * The header row: among the first 30 rows, the one that names the most fields (at least 2); else the first row with at
 * least 2 filled cells that are not numbers or dates.
 */
export function guessHeaderRow(rows: readonly string[][], fields: readonly FieldDef[]): number {
  let best = -1,
    bestHits = 1;
  for (let r = 0; r < Math.min(rows.length, 30); r++) {
    const hits = Object.values(suggestMapping(fields, rows[r] ?? [])).filter((v) => v !== null).length;
    if (hits > bestHits) {
      best = r;
      bestHits = hits;
    }
  }
  if (best >= 0) return best;
  return rows.findIndex((row) => {
    const filled = row.filter((c) => c !== '');
    return filled.length >= 2 && filled.every((c) => !looksLikeData(c));
  });
}

/**
 * The header row's column names. A blank name, or one the row repeats (a form's "Male" and "Female" under several
 * headings), takes the nearest different heading above it: "PERSON WITH DISABILITY · Male".
 */
export function columnNames(table: readonly string[][], header: number, width: number): string[] {
  const row = table[header] ?? [];
  const tidy = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
  const counts = new Map<string, number>();
  for (let i = 0; i < width; i++) {
    const k = squash(tidy(row[i]));
    if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return Array.from({ length: width }, (_, i) => {
    const own = tidy(row[i]);
    if (own && counts.get(squash(own)) === 1) return own;
    for (let r = header - 1; r >= Math.max(0, header - 5); r--) {
      const above = tidy(table[r]?.[i]);
      if (above && squash(above) !== squash(own)) return own ? `${above} · ${own}` : above;
    }
    return own || `Column ${i + 1}`;
  });
}
/** A row with nothing in it but a form's fillers ("-", "Please choose"). */
const FILLERS = new Set(['', 'pleasechoose', 'pleaseselect', 'choose', 'select']);
export const isBlankRow = (row: readonly string[]) => row.every((c) => FILLERS.has(squash(c)));
/** A row number or a formula's count ("13", "13.", "0"). Never a record's data on its own. */
const NUMBERING = /^\d{1,4}\.?$/;
/**
 * An empty line of a numbered form (the LGU Pre-Disaster Profile's rows below the last family): nothing in it but
 * fillers, row numbers and formula results such as 0. No name and no other real value: a line with a name, a date, a
 * contact number or any word is a record, and still fails when it has no name.
 */
export const isBlankFormLine = (row: readonly string[]) => row.every((c) => FILLERS.has(squash(c)) || NUMBERING.test(c.trim()));
/** A form's TOTAL row (rows end above it). */
export const isTotalRow = (row: readonly string[]) => row.some((c) => /^(grand ?)?totals?:?$/i.test(c.trim()));

// ---------------------------------------------------------------- values

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  enero: 1,
  ene: 1,
  feb: 2,
  february: 2,
  pebrero: 2,
  peb: 2,
  mar: 3,
  march: 3,
  marso: 3,
  apr: 4,
  april: 4,
  abril: 4,
  may: 5,
  mayo: 5,
  jun: 6,
  june: 6,
  hunyo: 6,
  jul: 7,
  july: 7,
  hulyo: 7,
  aug: 8,
  august: 8,
  agosto: 8,
  ago: 8,
  sep: 9,
  sept: 9,
  september: 9,
  setyembre: 9,
  set: 9,
  oct: 10,
  october: 10,
  oktubre: 10,
  okt: 10,
  nov: 11,
  november: 11,
  nobyembre: 11,
  dec: 12,
  december: 12,
  disyembre: 12,
  dis: 12,
};
function ymd(y: number, m: number, d: number): string | null {
  if (y < 100) y += y <= new Date().getUTCFullYear() % 100 ? 2000 : 1900;
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return new Date(`${iso}T00:00:00Z`).toISOString().slice(0, 10) === iso ? iso : null;
}
/**
 * A date as people write it in the Philippines: 2023-03-15, 03/15/2023 (month first, unless the first number is above
 * 12), 15 March 2023, Mar 15, 2023, 15-Mar-23, or an Excel date serial (45000).
 */
export function parseDate(raw: string): string | null {
  const s = raw.trim().replace(/\s+/g, ' ');
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?$/.exec(s);
  if (m) return ymd(+m[1]!, +m[2]!, +m[3]!);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(s);
  if (m) {
    const a = +m[1]!,
      b = +m[2]!;
    return a > 12 ? ymd(+m[3]!, b, a) : ymd(+m[3]!, a, b);
  }
  if (/^\d{4,6}(\.\d+)?$/.test(s)) return serialToDate(Number(s));
  m = /^([a-z]+)\.? (\d{1,2}),? (\d{2}|\d{4})$/i.exec(s);
  if (m && MONTHS[m[1]!.toLowerCase()]) return ymd(+m[3]!, MONTHS[m[1]!.toLowerCase()]!, +m[2]!);
  m = /^(\d{1,2})[ -]([a-z]+)\.?[ ,-]+(\d{2}|\d{4})$/i.exec(s);
  if (m && MONTHS[m[2]!.toLowerCase()]) return ymd(+m[3]!, MONTHS[m[2]!.toLowerCase()]!, +m[1]!);
  return null;
}
/**
 * A month, or only a year, as people write it: 2019, 2019-03, 03/2019, Mar 2019, Marso 2019, Mar-19, or a whole date
 * (also an Excel date serial), of which the month is kept. A number of four digits is always a year, never a serial.
 */
export function parseMonth(raw: string): string | null {
  const s = raw.trim().replace(/\s+/g, ' ');
  const of = (y: string, month: number | undefined) => (month ? (ymd(Number(y), month, 1)?.slice(0, 7) ?? null) : null);
  let m = /^(\d{4})(?:\.0+)?$/.exec(s);
  if (m) return m[1]!;
  m = /^(\d{4})[-/. ](\d{1,2})$/.exec(s);
  if (m) return of(m[1]!, Number(m[2]));
  m = /^(\d{1,2})[-/. ](\d{4})$/.exec(s);
  if (m) return of(m[2]!, Number(m[1]));
  m = /^([a-z]+)\.?[ ,'-]+(\d{2}|\d{4})$/i.exec(s);
  if (m) return of(m[2]!, MONTHS[m[1]!.toLowerCase()]);
  m = /^(\d{4})[ ,-]+([a-z]+)\.?$/i.exec(s);
  if (m) return of(m[1]!, MONTHS[m[2]!.toLowerCase()]);
  return parseDate(s)?.slice(0, 7) ?? null;
}
/** An amount in pesos: "₱1,500.00", "PHP 1500", "1 500" → 1500. */
export function parseAmount(raw: string): number | null {
  const s = raw
    .replace(/₱|php|peso[s]?/gi, '')
    .replace(/[,\s]/g, '')
    .replace(/^p(?=\d)/i, '');
  return /^\d+(\.\d{1,2})?$/.test(s) ? Number(s) : null;
}
export const YES = 'Yes';
const NO = 'No';
export const YES_NO_ALIASES: Record<string, string> = {
  y: YES,
  oo: YES,
  opo: YES,
  true: YES,
  '1': YES,
  x: YES,
  '✓': YES,
  check: YES,
  n: NO,
  hindi: NO,
  false: NO,
  '0': NO,
  none: NO,
  wala: NO,
};

/**
 * What the LGU form holds where nobody answered: its drop-downs start at "Please Choose", and our own export writes "NOT RECORDED".
 * It also writes "PREFER NOT TO SAY"; a list that takes only Male and Female (past evacuees) reads that as blank too, so the file
 * comes back in. Where it is one of the choices (residents), optionOf has found it before this is asked.
 */
const NO_ANSWER = new Set(['Please choose', 'Not recorded', 'Prefer not to say'].map(squash));

/** The option a cell means: staff's own remap for this value first, then the option itself, then a known alias. */
export function optionOf(f: FieldDef, raw: string, remap: Record<string, string> | undefined): string | null {
  const key = squash(raw);
  const mapped = remap ? (remap[raw] ?? Object.entries(remap).find(([k]) => squash(k) === key)?.[1]) : undefined;
  const value = mapped ?? raw;
  const k = squash(value);
  const exact = f.options?.find((o) => squash(o) === k);
  if (exact) return exact;
  const alias = f.aliases ? Object.entries(f.aliases).find(([a]) => squash(a) === k)?.[1] : undefined;
  return alias && (!f.options || f.options.includes(alias)) ? alias : null;
}

/**
 * One file row → the fields' values, with a plain message for each problem (missing, not a date, not an amount, not
 * one of the choices). `today` is the Manila date (dates may not be after it).
 */
export function normalizeRow(
  fields: readonly FieldDef[],
  mapping: ImportMapping,
  cells: readonly string[],
  today: string,
): { values: Normalized; errors: string[] } {
  const values: Normalized = {};
  const errors: string[] = [];
  for (const f of fields) {
    const col = mapping.fields[f.key];
    // A leading apostrophe is Excel's mark for text (and the failed-rows CSV puts one before = + - @).
    const raw = (col === null || col === undefined ? '' : (cells[col] ?? '')).trim().replace(/^'/, '').trim().replace(/\s+/g, ' ');
    values[f.key] = null;
    if (raw === '') {
      if (f.required) errors.push(`${f.label} is missing.`);
      continue;
    }
    if (f.kind === 'text') {
      if (f.max && raw.length > f.max) errors.push(`${f.label} is longer than ${f.max} characters.`);
      else values[f.key] = raw;
    } else if (f.kind === 'date') {
      const d = parseDate(raw);
      if (!d) errors.push(`${f.label} “${raw}” is not a date. Write it as YYYY-MM-DD (for example 2023-03-15).`);
      else if (f.past && d > today) errors.push(`${f.label} ${d} is in the future.`);
      else values[f.key] = d;
    } else if (f.kind === 'month') {
      const m = parseMonth(raw);
      // Excel takes "Mar 19", typed for March 2019, as the day 19 March of this year (2 Jan 2027). A cell with only a month has day 1.
      const day = raw.startsWith(`${today.slice(0, 4)}-`) && /^\d{4}-\d{2}-(?!01)\d{2}$/.test(raw);
      if (day) errors.push(`${f.label} “${raw}”: Excel may have read a year as a day. Write 2019-03, or only the year: 2019.`);
      else if (!m) errors.push(`${f.label} “${raw}” is not a month or a year. Write 2019-03, or only the year: 2019.`);
      else if (f.earliest && m < f.earliest.value) errors.push(`${f.label} “${raw}”: ${f.earliest.message}`);
      else if (f.past && m > today.slice(0, m.length))
        errors.push(`${f.label} “${raw}”: this ${m.length === 4 ? 'year' : 'month'} has not come yet.`);
      else values[f.key] = m;
    } else if (f.kind === 'number') {
      const n = parseAmount(raw);
      if (n === null)
        errors.push(
          // 27 Dec 2026: "People affected “many” is not an amount. Write the pesos only": only a money column asks for pesos.
          /₱|amount/i.test(f.label)
            ? `${f.label} “${raw}” is not an amount. Write the pesos only, for example 1500.00.`
            : `${f.label} “${raw}” is not a number. Write it in digits, for example 12.`,
        );
      else values[f.key] = n;
    } else {
      const o = optionOf(f, raw, mapping.values[f.key]);
      if (o === null && !f.required && NO_ANSWER.has(squash(raw))) continue; // read as blank
      if (o === null)
        errors.push(
          f.options && f.options.length <= 12
            ? `${f.label} “${raw}” is not one of: ${f.options.map((x) => f.optionLabels?.[x] ?? x).join(', ')}.`
            : `${f.label} “${raw}” is not recognized. Choose what it means in the column settings.`,
        );
      else values[f.key] = o;
    }
  }
  return { values, errors };
}

// ---------------------------------------------------------------- names

const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v']);
const PARTICLES = new Set([
  'de',
  'dela',
  'del',
  'delos',
  'las',
  'los',
  'la',
  'san',
  'santa',
  'sta',
  'sto',
  'santo',
  'van',
  'von',
  'di',
  'da',
  'dos',
]);
const isInitial = (t: string) => /^[a-z]\.?$/i.test(t);
/**
 * A full name in one cell → its parts: "Dela Cruz, Juan M." (last name first, with a comma) or "Juan M. Dela Cruz"
 * (the last word is the last name, with "de", "dela", "san", … kept with it; a trailing initial is the middle name).
 */
export function splitFullName(full: string): { first: string; middle: string | null; last: string; suffix: string | null } {
  const clean = full.trim().replace(/\s+/g, ' ');
  let suffix: string | null = null;
  const takeSuffix = (tokens: string[]) => {
    const t = tokens.at(-1);
    if (t && tokens.length > 1 && SUFFIXES.has(t.replace(/\./g, '').toLowerCase())) {
      suffix = t;
      tokens.pop();
    }
    return tokens;
  };
  const restOf = (tokens: string[]) => {
    const middle = tokens.length > 1 && isInitial(tokens.at(-1)!) ? tokens.pop()!.replace(/\.$/, '') : null;
    return { first: tokens.join(' '), middle };
  };
  if (clean.includes(',')) {
    const [lastPart, ...rest] = clean.split(',').map((p) => p.trim());
    const tokens = takeSuffix(rest.join(' ').split(' ').filter(Boolean));
    return { ...restOf(tokens), last: lastPart ?? '', suffix };
  }
  const tokens = takeSuffix(clean.split(' ').filter(Boolean));
  if (tokens.length === 1) return { first: '', middle: null, last: tokens[0]!, suffix };
  let start = tokens.length - 1;
  while (start > 1 && PARTICLES.has(tokens[start - 1]!.toLowerCase())) start--;
  const last = tokens.slice(start).join(' ');
  return { ...restOf(tokens.slice(0, start)), last, suffix };
}
/** Name parts from a file as their stored full name, "First Middle Last Suffix" (src/lib/format-name.ts). */
export const partsFullName = (p: { first: string; middle: string | null; last: string; suffix: string | null }) =>
  fullName({ first_name: p.first, middle_name: p.middle, last_name: p.last, suffix: p.suffix });
