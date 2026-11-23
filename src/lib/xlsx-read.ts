import { readZip } from './zip.ts';

/**
 * Historical imports (Kim, 20 Nov 2026): reads the table in a file staff upload, an Excel workbook (.xlsx) or a CSV, as
 * rows of text cells. No dependency: the workbook is read through `readZip` and its XML parts.
 *
 * - .xlsx: the first sheet (or the one named), shared and inline strings, numbers, booleans, formula results; a number
 *   in a cell formatted as a date comes out as YYYY-MM-DD. A merged area repeats its top-left value in every cell (a
 *   household number merged down its members' rows, say).
 * - CSV: quoted cells (with "" inside), CRLF/LF/CR line ends, a UTF-8 byte order mark, and comma, semicolon or tab as
 *   the separator (whichever the first line uses most). Not UTF-8 → read as Windows-1252/Latin-1 (older Excel saves).
 * - An old binary .xls is refused with a plain message.
 */
export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 5000;
/** A sheet part may inflate to this much at most (a small zip can hold a huge entry). */
const MAX_PART_BYTES = 80 * 1024 * 1024;

/** A file that cannot be read as a table (the message is for staff). */
export class SheetError extends Error {}

const ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function xmlDecode(s: string): string {
  return (
    s
      .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_m, e: string) => {
        if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
        return ENTITY[e.toLowerCase()] ?? _m;
      })
      // OOXML escapes characters XML cannot hold as _xHHHH_.
      .replace(/_x([0-9a-f]{4})_/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16)))
  );
}
const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? null;
/** The text of every <t> in a string item, without phonetic runs. */
const textOf = (xml: string) =>
  [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t(?:\s[^>]*)?\/>/g)]
    .map((m) => xmlDecode(m[1] ?? ''))
    .join('');

/** "AB" → 27 (0-based column index). */
function columnIndex(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}
function cellRef(ref: string): { col: number; row: number } | null {
  const m = /^([A-Z]+)(\d+)$/i.exec(ref);
  return m ? { col: columnIndex(m[1]!), row: Number(m[2]) - 1 } : null;
}

/** Built-in number formats that show a date or time. */
const DATE_FORMAT_IDS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58,
]);
function isDateCode(code: string): boolean {
  const bare = code
    .replace(/"[^"]*"/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\\./g, '')
    .toLowerCase();
  return /[dy]/.test(bare) || (/m/.test(bare) && !/[#0]/.test(bare));
}
/** Style index → shows a date. */
function dateStyles(stylesXml: string | undefined): boolean[] {
  if (!stylesXml) return [];
  const custom = new Map<number, string>();
  for (const m of stylesXml.matchAll(/<numFmt\b[^>]*>/g)) {
    const id = Number(attr(m[0], 'numFmtId'));
    const code = attr(m[0], 'formatCode');
    if (Number.isFinite(id) && code !== null) custom.set(id, xmlDecode(code));
  }
  const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(stylesXml)?.[1] ?? '';
  return [...xfs.matchAll(/<xf\b[^>]*>/g)].map((m) => {
    const id = Number(attr(m[0], 'numFmtId') ?? 0);
    return DATE_FORMAT_IDS.has(id) || (custom.has(id) && isDateCode(custom.get(id)!));
  });
}

/** Excel 1900-system serial → YYYY-MM-DD (the time of day is dropped). */
export function serialToDate(serial: number): string | null {
  if (!Number.isFinite(serial) || serial < 1 || serial > 2958465) return null;
  // 25569 = 1970-01-01; serials before 1 Mar 1900 carry Excel's leap-year bug, which a registry never needs.
  return new Date(Math.round((Math.floor(serial) - 25569) * 86_400_000)).toISOString().slice(0, 10);
}
/** A stored number as people would read it (no float noise such as 1500.0000000000002). */
const numberText = (v: string) => {
  const n = Number(v);
  return Number.isFinite(n) ? String(Number(n.toPrecision(15))) : v;
};

function sheetPath(parts: Map<string, Buffer>, sheetName?: string): string {
  const workbook = parts.get('xl/workbook.xml')?.toString('utf8');
  if (!workbook) throw new SheetError('This file is not an Excel workbook. Save it as .xlsx or .csv and try again.');
  const sheets = [...workbook.matchAll(/<sheet\b[^>]*>/g)].map((m) => ({
    name: xmlDecode(attr(m[0], 'name') ?? ''),
    rid: attr(m[0], 'r:id'),
  }));
  const sheet = sheetName ? sheets.find((s) => s.name.toLowerCase() === sheetName.toLowerCase()) : sheets[0];
  if (!sheet) throw new SheetError(sheetName ? `The workbook has no sheet named “${sheetName}”.` : 'The workbook has no sheets.');
  const rels = parts.get('xl/_rels/workbook.xml.rels')?.toString('utf8') ?? '';
  const rel = [...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => m[0]).find((r) => attr(r, 'Id') === sheet.rid);
  const target = rel ? attr(rel, 'Target') : null;
  if (!target) throw new SheetError('The workbook’s first sheet cannot be found.');
  return target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
}

/** The rows of one sheet of an .xlsx, as text. Empty cells are ''; trailing empty cells are left off. */
export function readXlsx(bytes: Buffer, sheetName?: string): string[][] {
  let parts: Map<string, Buffer>;
  try {
    parts = readZip(bytes, MAX_PART_BYTES);
  } catch {
    throw new SheetError('This file cannot be opened as an Excel workbook. Save it again as .xlsx or .csv and try again.');
  }
  const shared = [...(parts.get('xl/sharedStrings.xml')?.toString('utf8') ?? '').matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)].map((m) =>
    textOf(m[1] ?? ''),
  );
  const dates = dateStyles(parts.get('xl/styles.xml')?.toString('utf8'));
  const xml = parts.get(sheetPath(parts, sheetName))?.toString('utf8');
  if (xml === undefined) throw new SheetError('The workbook’s sheet cannot be read.');
  const grid: string[][] = [];
  let nextRow = 0;
  for (const rm of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rAttr = attr(`<row${rm[1]}>`, 'r');
    const r = rAttr ? Number(rAttr) - 1 : nextRow;
    nextRow = r + 1;
    if (r >= MAX_IMPORT_ROWS + 50) throw new SheetError(`The sheet has more than ${MAX_IMPORT_ROWS} rows. Split it into smaller files.`);
    const row: string[] = [];
    let nextCol = 0;
    for (const cm of (rm[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const tag = `<c${cm[1]}>`;
      const at = attr(tag, 'r');
      const col = at ? (cellRef(at)?.col ?? nextCol) : nextCol;
      nextCol = col + 1;
      const body = cm[2] ?? '';
      const type = attr(tag, 't') ?? 'n';
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let text = '';
      if (type === 's') text = v !== undefined ? (shared[Number(v)] ?? '') : '';
      else if (type === 'inlineStr') text = textOf(/<is>([\s\S]*?)<\/is>/.exec(body)?.[1] ?? '');
      else if (type === 'b') text = v === '1' ? 'TRUE' : v === '0' ? 'FALSE' : '';
      else if (type === 'str' || type === 'e') text = v !== undefined ? xmlDecode(v) : '';
      else if (type === 'd') text = v !== undefined ? xmlDecode(v).slice(0, 10) : '';
      // An empty cached result (a formula a program saved without working it out, e.g. a form's Age column) is empty,
      // not 0: otherwise a form's unused rows read as rows of zeros (evacuee imports QA).
      else if (v !== undefined && v.trim() !== '') {
        const style = Number(attr(tag, 's') ?? 0);
        text = dates[style] ? (serialToDate(Number(v)) ?? numberText(v)) : numberText(v);
      }
      row[col] = text.trim();
    }
    grid[r] = Array.from(row, (c) => c ?? '');
  }
  // Merged areas: every cell shows the top-left value.
  for (const mm of xml.matchAll(/<mergeCell\b[^>]*ref="([A-Z]+\d+):([A-Z]+\d+)"/gi)) {
    const a = cellRef(mm[1]!),
      b = cellRef(mm[2]!);
    if (!a || !b || (b.row - a.row + 1) * (b.col - a.col + 1) > 100_000) continue;
    const value = grid[a.row]?.[a.col] ?? '';
    if (!value) continue;
    for (let r = a.row; r <= b.row; r++) {
      const row = (grid[r] ??= []);
      for (let c = a.col; c <= b.col; c++) if (!row[c]) row[c] = value;
    }
  }
  return Array.from(grid, (row) => trimRow(Array.from(row ?? [], (c) => c ?? '')));
}

function trimRow(row: string[]): string[] {
  let n = row.length;
  while (n > 0 && row[n - 1] === '') n--;
  return row.slice(0, n);
}

/** The separator the first line uses most (outside quotes): comma, semicolon or tab. */
function separatorOf(text: string): string {
  const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0 };
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === '\n' || ch === '\r')) break;
    else if (!quoted && ch in counts) counts[ch]!++;
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0]![1] > 0 ? Object.entries(counts).sort((a, b) => b[1] - a[1])[0]![0] : ',';
}

/** The rows of a CSV text. */
export function readCsv(input: string): string[][] {
  const text = input.replace(/^\ufeff/, '');
  const sep = separatorOf(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let i = 0;
  const endCell = () => {
    row.push(cell.trim());
    cell = '';
  };
  const endRow = () => {
    endCell();
    rows.push(trimRow(row));
    row = [];
    if (rows.length > MAX_IMPORT_ROWS + 50)
      throw new SheetError(`The file has more than ${MAX_IMPORT_ROWS} rows. Split it into smaller files.`);
  };
  while (i < text.length) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 2;
        continue;
      }
      if (ch === '"') {
        quoted = false;
        i++;
        continue;
      }
      cell += ch;
      i++;
      continue;
    }
    if (ch === '"' && cell.trim() === '') {
      cell = '';
      quoted = true;
      i++;
      continue;
    }
    if (ch === sep) {
      endCell();
      i++;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      endRow();
      i += ch === '\r' && text[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    cell += ch;
    i++;
  }
  if (cell !== '' || row.length) endRow();
  return rows;
}

/** The rows of an uploaded file, by its content (an .xlsx is a zip), whatever its name says. */
export function readTable(bytes: Buffer, sheetName?: string): string[][] {
  if (bytes.length > MAX_IMPORT_BYTES)
    throw new SheetError(`The file is larger than ${MAX_IMPORT_BYTES / 1024 / 1024} MB. Split it into smaller files.`);
  if (bytes.length === 0) throw new SheetError('The file is empty.');
  if (bytes.readUInt32LE(0) === 0x04034b50) return readXlsx(bytes, sheetName);
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0xd0cf11e0)
    throw new SheetError('This is an older Excel file (.xls). Open it in Excel, save it as .xlsx or .csv, and try again.');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    text = bytes.toString('latin1');
  }
  if (text.includes('\u0000')) throw new SheetError('This file is not a spreadsheet or CSV file.');
  return readCsv(text);
}
