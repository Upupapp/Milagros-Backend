import { readFileSync } from 'node:fs';
import { PDFDocument, rgb, StandardFonts, type PDFFont, type PDFPage } from 'pdf-lib';
import type { PrintableReport, ReportSection } from './reports.ts';
import { pdfText, wrapText } from './table-pdf.ts';

/**
 * A printable registry report on paper, laid out as Esperanza's report sheet (Kim, 24 Nov 2026), tailored to Milagros:
 * A4 portrait; the letterhead with the official Milagros seal on the left and the centred lines "Republic of the
 * Philippines / Province of Masbate / Municipality of Milagros" (+ the office line and its italic sub-line), a rule;
 * the title in capitals, "As of …"; the Executive Summary; each section's heading, table (header shaded, numbers right,
 * totals bold) and italic note; the signature block (label, name in capitals over a line, position); then the
 * "Generated from … by …" line, and "Page n of N" bottom right on every page. Sections and the signatures never split.
 */
const SEAL = new URL('./seal.png', import.meta.url);
let seal: Uint8Array | undefined;

const INK = rgb(0, 0, 0);
const GREY = rgb(0.35, 0.35, 0.35);
const HEAD = rgb(229 / 255, 239 / 255, 220 / 255);
const TOTAL = rgb(242 / 255, 247 / 255, 236 / 255);
const GREEN = rgb(52 / 255, 120 / 255, 0);
const W = 595.28,
  H = 841.89,
  M = 39.7; // 14 mm

export async function reportPdf(r: PrintableReport, at: Date): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(pdfText(r.title));
  doc.setAuthor('Municipality of Milagros, Masbate');
  doc.setProducer('Milagros Backend');
  doc.setCreator('Milagros Backend');
  doc.setCreationDate(at);
  doc.setModificationDate(at);
  const font = await doc.embedFont(StandardFonts.Helvetica),
    bold = await doc.embedFont(StandardFonts.HelveticaBold),
    italic = await doc.embedFont(StandardFonts.HelveticaOblique);
  seal ??= readFileSync(SEAL);
  const img = await doc.embedPng(seal);
  const usable = W - 2 * M;
  let page: PDFPage = doc.addPage([W, H]);
  let y = H - M;
  const newPage = () => {
    page = doc.addPage([W, H]);
    y = H - M;
  };
  const centre = (text: string, f: PDFFont, s: number, color = INK) => {
    const t = pdfText(text);
    page.drawText(t, { x: (W - f.widthOfTextAtSize(t, s)) / 2, y: y - s, size: s, font: f, color });
    y -= s + 3.5;
  };

  // Letterhead.
  const top = y;
  page.drawImage(img, { x: M, y: top - 62, width: 62, height: 62 });
  centre('Republic of the Philippines', font, 10);
  centre('Province of Masbate', font, 10);
  centre('Municipality of Milagros', bold, 11);
  if (r.office) centre(r.office.toUpperCase(), bold, 11);
  if (r.subOffice) centre(r.subOffice, italic, 10);
  y = Math.min(y, top - 66);
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1.5, color: INK });
  y -= 16;
  centre(r.title.toUpperCase(), bold, 13);
  {
    const [label, value] = r.period.startsWith('As of ') ? ['As of ', r.period.slice(6)] : ['Period Covered: ', r.period];
    const a = pdfText(label),
      b = pdfText(value);
    const w = font.widthOfTextAtSize(a, 10) + bold.widthOfTextAtSize(b, 10);
    page.drawText(a, { x: (W - w) / 2, y: y - 10, size: 10, font, color: INK });
    page.drawText(b, { x: (W - w) / 2 + font.widthOfTextAtSize(a, 10), y: y - 10, size: 10, font: bold, color: INK });
    y -= 22;
  }

  const h2 = (t: string) => {
    page.drawText(pdfText(t), { x: M, y: y - 10.5, size: 10.5, font: bold, color: INK });
    y -= 16;
  };
  const para = (t: string, f = font, s = 10, color = INK) => {
    for (const l of wrapText(t, f, s, usable)) {
      if (y - s < M + 12) newPage();
      page.drawText(l, { x: M, y: y - s, size: s, font: f, color });
      y -= s + 3;
    }
    y -= 3;
  };
  if (r.summary.length) {
    h2('Executive Summary');
    for (const p of r.summary) para(p);
    y -= 4;
  }

  const size = 9,
    pad = 3,
    lh = 11;
  const widthsOf = (s: ReportSection) => {
    const first = s.columns.length > 2 ? usable * 0.34 : usable * 0.6;
    const rest = (usable - first) / Math.max(1, s.columns.length - 1);
    return s.columns.map((_, i) => (i === 0 ? first : rest));
  };
  const heightOf = (cells: Array<string | number>, widths: number[], f: PDFFont) =>
    Math.max(1, ...cells.map((c, i) => wrapText(String(c), f, size, widths[i]! - 2 * pad).length)) * lh + 2 * pad;
  const sectionHeight = (s: ReportSection) => {
    const w = widthsOf(s);
    return (
      16 +
      heightOf(s.columns, w, bold) +
      (s.rows.length ? s.rows.reduce((a, r) => a + heightOf(r, w, font), 0) : lh + 2 * pad) +
      (s.total ? heightOf(s.total, w, bold) : 0) +
      (s.note ? wrapText(s.note, italic, 8.5, usable).length * 11 + 4 : 0) +
      14
    );
  };
  const drawCells = (cells: Array<string | number>, widths: number[], kind: 'head' | 'body' | 'total') => {
    const f = kind === 'body' ? font : bold;
    const h = heightOf(cells, widths, f);
    let x = M;
    cells.forEach((c, i) => {
      if (kind === 'head') page.drawRectangle({ x, y: y - h, width: widths[i]!, height: h, color: HEAD });
      if (kind === 'total') page.drawRectangle({ x, y: y - h, width: widths[i]!, height: h, color: TOTAL });
      page.drawRectangle({ x, y: y - h, width: widths[i]!, height: h, borderColor: INK, borderWidth: 0.75 });
      const num = typeof c === 'number';
      const lines = wrapText(num ? c.toLocaleString('en-PH') : String(c), f, size, widths[i]! - 2 * pad);
      lines.forEach((l, k) => {
        const tx = num && i > 0 ? x + widths[i]! - pad - f.widthOfTextAtSize(l, size) : x + pad;
        page.drawText(l, { x: tx, y: y - pad - (k + 1) * lh + 3, size, font: f, color: INK });
      });
      x += widths[i]!;
    });
    y -= h;
  };
  for (const s of r.sections) {
    if (y - sectionHeight(s) < M + 30) newPage();
    h2(s.title);
    const w = widthsOf(s);
    drawCells(s.columns, w, 'head');
    if (!s.rows.length) {
      page.drawRectangle({ x: M, y: y - lh - 2 * pad, width: usable, height: lh + 2 * pad, borderColor: INK, borderWidth: 0.75 });
      page.drawText('None in this period.', { x: M + pad, y: y - pad - lh + 3, size, font: italic, color: GREY });
      y -= lh + 2 * pad;
    }
    for (const row of s.rows) drawCells(row, w, 'body');
    if (s.total) drawCells(s.total, w, 'total');
    y -= 5;
    if (s.note) para(s.note, italic, 8.5, GREY);
    y -= 5;
  }

  // Signatures: never split from each other.
  const sigH = 84;
  if (y - sigH < M + 30) newPage();
  y -= 6;
  const colW = usable / r.signatures.length;
  r.signatures.forEach((sg, i) => {
    const x = M + i * colW;
    page.drawText(pdfText(sg.label), { x, y: y - 10, size: 10, font, color: INK });
    const lineY = y - 46;
    const name = pdfText(sg.name.trim().toUpperCase());
    if (name)
      page.drawText(name, { x: x + (colW - 16 - bold.widthOfTextAtSize(name, 10)) / 2, y: lineY + 4, size: 10, font: bold, color: INK });
    page.drawLine({ start: { x, y: lineY }, end: { x: x + colW - 16, y: lineY }, thickness: 0.75, color: INK });
    const pos = pdfText(sg.position);
    page.drawText(pos, { x: x + (colW - 16 - font.widthOfTextAtSize(pos, 9.5)) / 2, y: lineY - 13, size: 9.5, font, color: INK });
  });
  y -= sigH;
  para(r.generated, italic, 8, GREY);

  const pages = doc.getPages();
  pages.forEach((p, i) => {
    const t = `Page ${i + 1} of ${pages.length}`;
    p.drawText(t, { x: W - M - font.widthOfTextAtSize(t, 8), y: 22, size: 8, font, color: GREY });
    p.drawLine({ start: { x: M, y: H - 14 }, end: { x: W - M, y: H - 14 }, thickness: 3, color: GREEN });
  });
  return doc.save({ useObjectStreams: false });
}
