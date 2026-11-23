import { xmlText } from './xlsx.ts';
import { zip } from './zip.ts';

/**
 * A minimal Word document (.docx, WordprocessingML) written with the repo's own zip: a title, header lines, then one or
 * more tables (each with an optional heading and a repeating header row), landscape A4, and a footer line on every page.
 * Text only and escaped, so no field, macro or link can be injected.
 */
interface DocxSection {
  heading?: string;
  columns: Array<{ header: string; width: number }>;
  rows: string[][];
}
interface DocxTable {
  title: string;
  meta: string[];
  columns?: Array<{ header: string; width: number }>;
  rows?: string[][];
  sections?: DocxSection[];
  footer: string;
}

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const run = (text: string, o: { bold?: boolean; size?: number } = {}) =>
  `<w:r><w:rPr>${o.bold ? '<w:b/>' : ''}${o.size ? `<w:sz w:val="${o.size}"/>` : ''}</w:rPr><w:t xml:space="preserve">${xmlText(text)}</w:t></w:r>`;
const para = (text: string, o: { bold?: boolean; size?: number } = {}) => `<w:p>${run(text, o)}</w:p>`;
const cell = (text: string, width: number, header: boolean) =>
  `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/></w:tcPr>${text
    .split('\n')
    .map((l) => `<w:p>${run(l, { bold: header, size: 18 })}</w:p>`)
    .join('')}</w:tc>`;
const border = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
  .map((b) => `<w:${b} w:val="single" w:sz="4" w:space="0" w:color="999999"/>`)
  .join('');

function table(s: DocxSection) {
  // Landscape A4 is 16838 × 11906 twips; 1 cm margins leave about 15700 for the table.
  const total = s.columns.reduce((a, c) => a + c.width, 0) || 1;
  const widths = s.columns.map((c) => Math.floor((c.width / total) * 15700));
  const header = `<w:tr><w:trPr><w:tblHeader/></w:trPr>${s.columns.map((c, i) => cell(c.header, widths[i]!, true)).join('')}</w:tr>`;
  const body = s.rows.map((r) => `<w:tr>${s.columns.map((_, i) => cell(r[i] ?? '', widths[i]!, false)).join('')}</w:tr>`).join('');
  return `${s.heading ? para(s.heading, { bold: true, size: 22 }) : ''}<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>${border}</w:tblBorders><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>${widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>${header}${body}</w:tbl>${para('')}`;
}

export function docx(t: DocxTable, at: Date = new Date()): Buffer {
  const sections = t.sections ?? [{ columns: t.columns ?? [], rows: t.rows ?? [] }];
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>
${para(t.title, { bold: true, size: 28 })}
${t.meta.map((m) => para(m, { size: 18 })).join('')}
${sections.map(table).join('')}
<w:sectPr><w:footerReference w:type="default" r:id="rIdFooter"/><w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/><w:pgMar w:top="567" w:right="567" w:bottom="567" w:left="567" w:header="0" w:footer="300" w:gutter="0"/></w:sectPr>
</w:body></w:document>`;
  // The footer repeats on every page (the data flag must be on every page, OVERVIEW-SPEC §1.6).
  const footer = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="${W}">${para(t.footer, { size: 16 })}</w:ftr>`;
  const types = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`;
  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/></Relationships>`;
  const core = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xmlText(t.title)}</dc:title><dc:creator>Milagros LGU IDS</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${at.toISOString().slice(0, 19)}Z</dcterms:created></cp:coreProperties>`;
  return zip(
    [
      { name: '[Content_Types].xml', data: types },
      { name: '_rels/.rels', data: rels },
      { name: 'docProps/core.xml', data: core },
      { name: 'word/document.xml', data: document },
      { name: 'word/_rels/document.xml.rels', data: docRels },
      { name: 'word/footer1.xml', data: footer },
    ],
    at,
  );
}
