import { pesoCell } from './format-money.ts';
import { zip } from './zip.ts';

/**
 * A minimal SpreadsheetML (.xlsx) writer for report tables, so exports need no extra dependency. One sheet: a title
 * block, a bold header row (frozen, auto-filtered, repeated on printed pages) and the data. Every text cell is an inline
 * string, so a value such as "=HYPERLINK(...)" is shown as text and never evaluated. Landscape, fit to one page wide.
 */
/** `{ peso }` holds centavos and is written as a number of pesos shown "4,500.00"; the column or figure says it is pesos. */
export type Cell = string | number | boolean | null | undefined | { datetime: string } | { date: string } | { peso: number };
/** A cell drawn in a status colour (section 32, Kim 18 Dec 2026): good is bold dark green, soft is green, muted is grey italic. */
export type Toned = { value: Cell; tone: 'good' | 'soft' | 'muted' };
export interface Column {
  header: string;
  width: number;
  /** What is typed here stays as typed: without this, Excel turns “Mar 19” into a day of this year. */
  text?: boolean;
}
/** `plain`: the header row is row 1 (no title block), as a template people fill in and upload again. */
export interface Table {
  sheet: string;
  title: string;
  meta: string[];
  columns: Column[];
  rows: Array<Array<Cell | Toned>>;
  footer?: string;
  plain?: boolean;
  /** Which data rows get the light green band; by default every other row. */
  band?: boolean[];
}

/** Characters XML 1.0 forbids (C0 controls other than tab, LF and CR; lone surrogates; U+FFFE/FFFF) are dropped. */
const xmlAllowed = (ch: string) => {
  const c = ch.codePointAt(0)!;
  return c === 0x09 || c === 0x0a || c === 0x0d || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd) || c >= 0x10000;
};
export const xmlText = (s: string) =>
  [...s].filter(xmlAllowed).join('').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const colName = (i: number) => {
  let s = '',
    n = i + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
};

const MANILA_MS = 8 * 3600_000;
/** Excel 1900-system serial of an instant, in Asia/Manila wall time. */
const serialOf = (iso: string) => (Date.parse(iso) + MANILA_MS) / 86_400_000 + 25569;
/** Excel serial of a calendar date (YYYY-MM-DD). */
export const dateSerial = (day: string) => Date.parse(`${day}T00:00:00Z`) / 86_400_000 + 25569;

// Styles: 0 default · 1 title · 2 meta · 3 header · 4 text · 5 number · 6 date-time · 7 date · 8 good · 9 soft · 10 muted; 11–17 are 4–10 on the light green band · 18 pesos · 19 pesos on the band · 20 kept as typed · 21 the same on the band.
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd hh:mm"/><numFmt numFmtId="165" formatCode="yyyy\\-mm\\-dd"/></numFmts><fonts count="7"><font><sz val="10"/><color rgb="FF1A2336"/><name val="Arial"/><family val="2"/></font><font><b/><sz val="14"/><color rgb="FF245500"/><name val="Arial"/><family val="2"/></font><font><i/><sz val="9"/><color rgb="FF475569"/><name val="Arial"/><family val="2"/></font><font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Arial"/><family val="2"/></font><font><b/><sz val="10"/><color rgb="FF245500"/><name val="Arial"/><family val="2"/></font><font><sz val="10"/><color rgb="FF347800"/><name val="Arial"/><family val="2"/></font><font><i/><sz val="10"/><color rgb="FF475569"/><name val="Arial"/><family val="2"/></font></fonts><fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF347800"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFEFF5E9"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFC2DDA8"/></left><right style="thin"><color rgb="FFC2DDA8"/></right><top style="thin"><color rgb="FFC2DDA8"/></top><bottom style="thin"><color rgb="FFC2DDA8"/></bottom><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="22"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="0" fontId="3" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="top"/></xf><xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="top"/></xf><xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="top"/></xf><xf numFmtId="0" fontId="4" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="5" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="6" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top"/></xf><xf numFmtId="164" fontId="0" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top"/></xf><xf numFmtId="165" fontId="0" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top"/></xf><xf numFmtId="0" fontId="4" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="5" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="6" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="4" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="top"/></xf><xf numFmtId="4" fontId="0" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top"/></xf><xf numFmtId="49" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="top"/></xf><xf numFmtId="49" fontId="0" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

function cell(ref: string, v0: Cell | Toned, style = 4, band = false): string {
  const tone = v0 && typeof v0 === 'object' && 'tone' in v0 ? v0.tone : null;
  const v: Cell = v0 && typeof v0 === 'object' && 'tone' in v0 ? v0.value : v0;
  const k = (base: number) => (style < 4 ? style : base + (band ? 7 : 0));
  const t = k(tone === 'good' ? 8 : tone === 'soft' ? 9 : tone === 'muted' ? 10 : 4);
  if (v === null || v === undefined || v === '') return `<c r="${ref}" s="${k(4)}"/>`;
  if (typeof v === 'number')
    return Number.isFinite(v) ? `<c r="${ref}" s="${tone ? t : k(5)}"><v>${v}</v></c>` : `<c r="${ref}" s="${k(4)}"/>`;
  if (typeof v === 'boolean') return `<c r="${ref}" s="${k(5)}" t="b"><v>${v ? 1 : 0}</v></c>`;
  if (typeof v === 'object' && 'peso' in v) return `<c r="${ref}" s="${band ? 19 : 18}"><v>${pesoCell(v.peso)}</v></c>`;
  if (typeof v === 'object' && 'datetime' in v)
    return Number.isFinite(Date.parse(v.datetime))
      ? `<c r="${ref}" s="${k(6)}"><v>${serialOf(v.datetime)}</v></c>`
      : `<c r="${ref}" s="${k(4)}"/>`;
  if (typeof v === 'object' && 'date' in v)
    return /^\d{4}-\d{2}-\d{2}$/.test(v.date)
      ? `<c r="${ref}" s="${k(7)}"><v>${dateSerial(v.date)}</v></c>`
      : `<c r="${ref}" s="${k(4)}"/>`;
  return `<c r="${ref}" s="${t}" t="inlineStr"><is><t xml:space="preserve">${xmlText(String(v))}</t></is></c>`;
}

/** One worksheet part and its defined names (the header row is frozen, filtered and printed on every page). */
function sheetPart(t: Table, index: number) {
  const last = colName(Math.max(0, t.columns.length - 1));
  const rows: string[] = [];
  let r = 1;
  if (!t.plain) {
    rows.push(`<row r="${r}" ht="20" customHeight="1">${cell(`A${r}`, t.title, 1)}</row>`);
    r++;
    for (const m of t.meta) {
      rows.push(`<row r="${r}">${cell(`A${r}`, m, 2)}</row>`);
      r++;
    }
    r++; // one blank row
  }
  const headerRow = r;
  rows.push(`<row r="${r}" ht="28" customHeight="1">${t.columns.map((c, i) => cell(`${colName(i)}${r}`, c.header, 3)).join('')}</row>`);
  r++;
  for (const [n, row] of t.rows.entries()) {
    rows.push(
      `<row r="${r}">${t.columns
        .map((c, i) => {
          const band = t.band ? !!t.band[n] : n % 2 === 1;
          const made = cell(`${colName(i)}${r}`, row[i], 4, band);
          return c.text ? made.replace(/ s="\d+"/, ` s="${band ? 21 : 20}"`) : made;
        })
        .join('')}</row>`,
    );
    r++;
  }
  const lastRow = Math.max(headerRow, r - 1);
  const name = xmlText(t.sheet.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31) || `Sheet${index + 1}`);
  const footer = xmlText(t.footer ?? t.title).replace(/&amp;/g, '&amp;&amp;');
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><dimension ref="A1:${last}${lastRow}"/><sheetViews><sheetView workbookViewId="0"${index === 0 ? ' tabSelected="1"' : ''}><pane ySplit="${headerRow}" topLeftCell="A${headerRow + 1}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A${headerRow + 1}" sqref="A${headerRow + 1}"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="13"/><cols>${t.columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width}" customWidth="1"${c.text ? ' style="20"' : ''}/>`).join('')}</cols><sheetData>${rows.join('')}</sheetData>${t.columns.length ? `<autoFilter ref="A${headerRow}:${last}${lastRow}"/>` : ''}<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/><pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="0"/><headerFooter><oddFooter>&amp;L${footer}&amp;RPage &amp;P of &amp;N</oddFooter></headerFooter></worksheet>`;
  const quoted = `'${name.replace(/'/g, "''")}'`;
  const names =
    (t.columns.length
      ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${index}" hidden="1">${quoted}!$A$${headerRow}:$${last}$${lastRow}</definedName>`
      : '') + `<definedName name="_xlnm.Print_Titles" localSheetId="${index}">${quoted}!$${headerRow}:$${headerRow}</definedName>`;
  return { name, xml, names };
}

export function xlsx(t: Table, at: Date = new Date()): Buffer {
  return xlsxBook([t], at);
}

/** A workbook of several sheets (names must differ; they are cut to 31 characters). */
export function xlsxBook(tables: Table[], at: Date = new Date()): Buffer {
  const used = new Set<string>();
  const parts = tables.map((t, i) => {
    let base = t.sheet.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31) || `Sheet${i + 1}`,
      name = base,
      k = 2;
    while (used.has(name.toLowerCase())) {
      const s = ` (${k++})`;
      name = base.slice(0, 31 - s.length) + s;
    }
    used.add(name.toLowerCase());
    base = name;
    return sheetPart({ ...t, sheet: base }, i);
  });
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${parts.map((p, i) => `<sheet name="${p.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets><definedNames>${parts.map((p) => p.names).join('')}</definedNames></workbook>`;
  const iso = at.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const title = tables[0]?.title ?? '';
  return zip(
    [
      {
        name: '[Content_Types].xml',
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${parts.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`,
      },
      {
        name: '_rels/.rels',
        data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>',
      },
      {
        name: 'docProps/core.xml',
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xmlText(title)}</dc:title><dc:creator>Milagros Backend</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${iso}</dcterms:created></cp:coreProperties>`,
      },
      { name: 'xl/workbook.xml', data: workbook },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${parts.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${parts.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
      },
      { name: 'xl/styles.xml', data: STYLES },
      ...parts.map((p, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: p.xml })),
    ],
    at,
  );
}
