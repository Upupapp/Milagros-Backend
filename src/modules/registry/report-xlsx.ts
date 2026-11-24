import { xmlText } from '../../lib/xlsx.ts';
import { zip } from '../../lib/zip.ts';
import type { PrintableReport } from './reports.ts';

/**
 * A printable registry report as Excel, laid out as Esperanza's (Kim, 24 Nov 2026): one sheet "Report", top to bottom:
 * the letterhead rows, a blank row, the TITLE, "As of …", a blank row, "Executive Summary" with each paragraph merged
 * across the table, then per section its title, header row, data rows (numbers as numbers, #,##0), totals row and
 * note, and the signatures (label, blank, NAME IN CAPITALS, position). Column A is 34 wide, the rest 18. Calibri 11;
 * the header cells white bold on Milagros green; A4 portrait, fit to width.
 */
type V = string | number | null;
interface Cell {
  v: V;
  s: number;
}
// Styles: 0 default · 1 centred · 2 centred bold · 3 title · 4 section · 5 header · 6 text cell · 7 number cell ·
// 8 total text · 9 total number · 10 note · 11 paragraph · 12 centred italic · 13 bold · 14 plain left.
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0"/></numFmts><fonts count="7"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="16"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="12"/><color rgb="FF347800"/><name val="Calibri"/><family val="2"/></font><font><i/><sz val="9"/><color rgb="FF555555"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font><font><i/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts><fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF347800"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF2F7EC"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FF000000"/></left><right style="thin"><color rgb="FF000000"/></right><top style="thin"><color rgb="FF000000"/></top><bottom style="thin"><color rgb="FF000000"/></bottom><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="15"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="center"/></xf><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center"/></xf><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center"/></xf><xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="0" fontId="5" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/><xf numFmtId="0" fontId="1" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/><xf numFmtId="164" fontId="1" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/><xf numFmtId="0" fontId="4" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="6" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center"/></xf><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

const col = (i: number) => {
  let s = '',
    k = i + 1;
  while (k > 0) {
    const r = (k - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    k = Math.floor((k - 1) / 26);
  }
  return s;
};
const cellXml = (ref: string, c: Cell) =>
  c.v === null || c.v === ''
    ? `<c r="${ref}" s="${c.s}"/>`
    : typeof c.v === 'number'
      ? `<c r="${ref}" s="${c.s}"><v>${c.v}</v></c>`
      : `<c r="${ref}" s="${c.s}" t="inlineStr"><is><t xml:space="preserve">${xmlText(c.v)}</t></is></c>`;

export function reportXlsx(r: PrintableReport, at: Date): Buffer {
  const width = Math.max(2, ...r.sections.map((s) => s.columns.length), r.signatures.length);
  const last = col(width - 1);
  const charsAcross = 34 + 18 * (width - 1);
  const rows: Array<{ cells: Cell[]; height?: number }> = [];
  const merges: string[] = [];
  const line = (v: V, s: number, merge = true, height?: number) => {
    rows.push({ cells: [{ v, s }], height });
    if (merge) merges.push(`A${rows.length}:${last}${rows.length}`);
  };
  const blank = () => rows.push({ cells: [] });
  line('Republic of the Philippines', 1);
  line('Province of Masbate', 1);
  line('Municipality of Milagros', 2);
  if (r.office) line(r.office.toUpperCase(), 2);
  if (r.subOffice) line(r.subOffice, 12);
  blank();
  line(r.title.toUpperCase(), 3, true, 22);
  line(r.period.startsWith('As of ') ? r.period : `Period Covered: ${r.period}`, 1);
  blank();
  if (r.summary.length) {
    line('Executive Summary', 4, false);
    for (const p of r.summary) line(p, 11, true, Math.max(15, Math.ceil((p.length * 1.1) / charsAcross) * 15));
    blank();
  }
  for (const s of r.sections) {
    line(s.title, 4, false);
    rows.push({ cells: s.columns.map((h) => ({ v: h, s: 5 })), height: 30 });
    for (const row of s.rows) rows.push({ cells: row.map((v) => ({ v, s: typeof v === 'number' ? 7 : 6 })) });
    if (s.total) rows.push({ cells: s.total.map((v) => ({ v, s: typeof v === 'number' ? 9 : 8 })) });
    if (s.note) line(s.note, 10, true, Math.max(15, Math.ceil((s.note.length * 1.1) / charsAcross) * 13));
    blank();
  }
  blank();
  rows.push({ cells: r.signatures.map((sg) => ({ v: sg.label, s: 14 })) });
  blank();
  rows.push({ cells: r.signatures.map((sg) => ({ v: sg.name.trim().toUpperCase() || '______________________', s: 13 })) });
  rows.push({ cells: r.signatures.map((sg) => ({ v: sg.position, s: 14 })) });
  blank();
  line(r.generated, 10);

  const sheetRows = rows
    .map((row, i) => {
      const n = i + 1;
      const h = row.height ? ` ht="${row.height}" customHeight="1"` : '';
      return `<row r="${n}"${h}>${row.cells.map((c, k) => cellXml(`${col(k)}${n}`, c)).join('')}</row>`;
    })
    .join('');
  const cols = Array.from(
    { length: width },
    (_, i) => `<col min="${i + 1}" max="${i + 1}" width="${i === 0 ? 34 : 18}" customWidth="1"/>`,
  ).join('');
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><dimension ref="A1:${last}${rows.length}"/><sheetViews><sheetView workbookViewId="0" tabSelected="1" showGridLines="0"/></sheetViews><sheetFormatPr defaultRowHeight="15"/><cols>${cols}</cols><sheetData>${sheetRows}</sheetData><mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells><pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/><pageSetup paperSize="9" orientation="portrait" fitToWidth="1" fitToHeight="0"/><headerFooter><oddFooter>&amp;R${xmlText('Page ')}&amp;P of &amp;N</oddFooter></headerFooter></worksheet>`;
  const iso = at.toISOString().replace(/\.\d{3}Z$/, 'Z');
  return zip(
    [
      {
        name: '[Content_Types].xml',
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`,
      },
      {
        name: '_rels/.rels',
        data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>',
      },
      {
        name: 'docProps/core.xml',
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xmlText(r.title)}</dc:title><dc:creator>Milagros Backend</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${iso}</dcterms:created></cp:coreProperties>`,
      },
      {
        name: 'xl/workbook.xml',
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Report" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
      },
      { name: 'xl/styles.xml', data: STYLES },
      { name: 'xl/worksheets/sheet1.xml', data: sheet },
    ],
    at,
  );
}
