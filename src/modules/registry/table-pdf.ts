import { PDFDocument, rgb, StandardFonts, type PDFFont, type PDFPage } from 'pdf-lib';

/**
 * Registry list PDFs in the format of Esperanza's table PDF (Kim, 24 Nov 2026: "follow how esperanza do it ... tailor
 * the report to milagros"): A4 landscape, 10 mm margins, Helvetica; a centred letterhead line, an optional office line,
 * the title and a subtitle "<filters> • Made <Manila date and time> • N rows"; an optional Executive Summary; a table
 * whose header row (Milagros green, white bold) repeats on every page, with shaded alternate rows; an optional totals
 * row; and "<title> • Page n of N" bottom right on every page. Helvetica is WinAnsi: ₱ prints as "PHP ".
 */
export interface ListPdf {
  title: string;
  office?: string | null;
  subtitle: string[];
  summary?: string[];
  /** `wide`: the column of long text (the names of a household) that gets up to 40% of the width before the others share the rest. */
  columns: Array<{ header: string; align?: 'left' | 'right'; wide?: boolean }>;
  rows: string[][];
  totals?: string[];
  empty?: string;
}

export const LETTERHEAD = 'Republic of the Philippines • Province of Masbate • Municipality of Milagros';
export const GREEN = rgb(52 / 255, 120 / 255, 0);
const ZEBRA = rgb(242 / 255, 247 / 255, 236 / 255);
const RULE = rgb(220 / 255, 229 / 255, 211 / 255);
const INK = rgb(0.09, 0.13, 0.06);
const GREY = rgb(0.4, 0.42, 0.38);

/** WinAnsi-safe text (keeps • and Latin-1 letters such as ñ). */
export function pdfText(s: string): string {
  return String(s ?? '')
    .replace(/₱/g, 'PHP ')
    .replace(/[–—]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/…/g, '...')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7E\xA0-\xFF•]/g, '?');
}

export function wrapText(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of pdfText(text).split(' ')) {
    let w = word;
    while (font.widthOfTextAtSize(w, size) > width && w.length > 1) {
      let cut = w.length - 1;
      while (cut > 1 && font.widthOfTextAtSize(w.slice(0, cut), size) > width) cut--;
      if (line) {
        out.push(line);
        line = '';
      }
      out.push(w.slice(0, cut));
      w = w.slice(cut);
    }
    const next = line ? `${line} ${w}` : w;
    if (font.widthOfTextAtSize(next, size) > width && line) {
      out.push(line);
      line = w;
    } else line = next;
  }
  out.push(line);
  return out;
}

/** How wide each column is. `head` and `text` measure a header and a cell in points; `pad` is the room on each side. */
export function columnWidths(
  columns: ListPdf['columns'],
  rows: string[][],
  usable: number,
  pad: number,
  head: (s: string) => number,
  text: (s: string) => number,
): number[] {
  const oneWord = columns.map((c, i) =>
    Math.min(
      usable / 4,
      2 * pad + Math.max(...c.header.split(' ').map(head), ...rows.map((r) => Math.max(0, ...(r[i] ?? '').split(' ').map(text)))),
    ),
  );
  const full = columns.map((c, i) =>
    Math.min(c.wide ? usable / 2 : usable / 3, 2 * pad + Math.max(head(c.header), ...rows.map((r) => text(r[i] ?? '')))),
  );
  // Beside a wide column the others get what they need on one line while the wide one keeps 30%; else each its longest word,
  // and the wide one what is left (up to 40%), so that no word of the others breaks.
  const wideAt = columns.findIndex((c) => c.wide);
  const others = (of: number[]) => of.reduce((s, w, i) => (i === wideAt ? s : s + w), 0);
  const roomy = wideAt >= 0 && others(full) <= usable * 0.7;
  const longest = oneWord.map((w, i) =>
    i === wideAt ? Math.max(w, Math.min(usable * 0.4, full[i]!, usable - others(roomy ? full : oneWord))) : roomy ? full[i]! : w,
  );
  const need = longest.reduce((s, w) => s + w, 0);
  const want = full.reduce((s, w) => s + w, 0);
  // Room for each column's longest word first; the rest shared by how much each column would like.
  // Everything fits on one line: scale up. Else each column first gets its longest word, and the rest of the width is
  // shared by how much more each column would like.
  return want <= usable
    ? full.map((w) => (w / want) * usable)
    : need >= usable
      ? longest.map((w) => (w / need) * usable)
      : longest.map((w, i) => w + ((usable - need) * Math.max(0, full[i]! - w)) / Math.max(1, want - need));
}

export async function listPdf(input: ListPdf, at: Date): Promise<Uint8Array> {
  const keep = input.columns.map((_, i) => !input.rows.length || input.rows.some((r) => (r[i] ?? '').trim() !== ''));
  const t: ListPdf = {
    ...input,
    columns: input.columns.filter((_, i) => keep[i]),
    rows: input.rows.map((r) => r.filter((_, i) => keep[i])),
    ...(input.totals ? { totals: input.totals.filter((_, i) => keep[i]) } : {}),
  };
  const doc = await PDFDocument.create();
  doc.setTitle(pdfText(t.title));
  doc.setAuthor('Municipality of Milagros, Masbate');
  doc.setProducer('Milagros Backend');
  doc.setCreator('Milagros Backend');
  doc.setCreationDate(at);
  doc.setModificationDate(at);
  const font = await doc.embedFont(StandardFonts.Helvetica),
    bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const W = 841.89,
    H = 595.28,
    M = 28.35;
  const usable = W - 2 * M;
  const n = t.columns.length;
  const size = n >= 14 ? 6.5 : n >= 9 ? 7.5 : 8.5;
  const lh = size + 2.5,
    pad = 3;
  const all = [...t.rows, ...(t.totals ? [t.totals] : [])];
  const widths = columnWidths(
    t.columns,
    all,
    usable,
    pad,
    (s) => bold.widthOfTextAtSize(pdfText(s), size),
    (s) => font.widthOfTextAtSize(pdfText(s), size),
  );

  let page: PDFPage = doc.addPage([W, H]);
  let y = H - M;
  const centre = (text: string, f: PDFFont, s: number, color = INK) => {
    const tx = pdfText(text);
    page.drawText(tx, { x: (W - f.widthOfTextAtSize(tx, s)) / 2, y: y - s, size: s, font: f, color });
    y -= s + 4;
  };
  centre(LETTERHEAD, font, 8, GREY);
  if (t.office) centre(t.office, bold, 9);
  y -= 2;
  centre(t.title, bold, 13);
  for (const s of t.subtitle) for (const l of wrapText(s, font, 8, usable)) centre(l, font, 8, GREY);
  y -= 4;
  if (t.summary?.length) {
    page.drawText('Executive Summary', { x: M, y: y - 10, size: 10, font: bold, color: INK });
    y -= 15;
    for (const p of t.summary) {
      for (const l of wrapText(p, font, 9, usable)) {
        page.drawText(l, { x: M, y: y - 9, size: 9, font, color: INK });
        y -= 11.5;
      }
      y -= 3;
    }
    y -= 4;
  }
  const rowHeight = (cells: string[], f: PDFFont) =>
    Math.max(1, ...cells.map((c, i) => wrapText(c ?? '', f, size, widths[i]! - 2 * pad).length)) * lh + 2 * pad;
  const drawRow = (cells: string[], kind: 'header' | 'body' | 'total', shade: boolean) => {
    const f = kind === 'body' ? font : bold;
    const h = rowHeight(cells, f);
    if (kind === 'header') page.drawRectangle({ x: M, y: y - h, width: usable, height: h, color: GREEN });
    else if (kind === 'total') page.drawRectangle({ x: M, y: y - h, width: usable, height: h, color: ZEBRA });
    else if (shade) page.drawRectangle({ x: M, y: y - h, width: usable, height: h, color: ZEBRA });
    let x = M;
    cells.forEach((c, i) => {
      const lines = wrapText(c ?? '', f, size, widths[i]! - 2 * pad);
      const right = t.columns[i]?.align === 'right';
      lines.forEach((l, k) => {
        const tx = right ? x + widths[i]! - pad - f.widthOfTextAtSize(l, size) : x + pad;
        page.drawText(l, { x: tx, y: y - pad - (k + 1) * lh + 2.5, size, font: f, color: kind === 'header' ? rgb(1, 1, 1) : INK });
      });
      x += widths[i]!;
    });
    page.drawLine({ start: { x: M, y: y - h }, end: { x: M + usable, y: y - h }, thickness: 0.5, color: RULE });
    y -= h;
  };
  const header = t.columns.map((c) => c.header);
  drawRow(header, 'header', false);
  if (!t.rows.length) {
    page.drawText(pdfText(t.empty ?? 'No records match these filters.'), { x: M, y: y - 14, size: 9, font, color: INK });
    y -= 20;
  }
  // A row that is taller than a whole page (a very large household) goes on over the next pages, so that no line is lost.
  const linesPerPage = Math.floor((H - 2 * M - 14 - rowHeight(header, bold) - 2 * pad) / lh);
  const pageParts = (row: string[]): string[][] => {
    const lines = row.map((c, i) => wrapText(c ?? '', font, size, widths[i]! - 2 * pad));
    const tallest = Math.max(1, ...lines.map((l) => l.length));
    if (tallest <= linesPerPage) return [row];
    return Array.from({ length: Math.ceil(tallest / linesPerPage) }, (_, k) =>
      lines.map((l) => l.slice(k * linesPerPage, (k + 1) * linesPerPage).join(' ')),
    );
  };
  t.rows.forEach((row, idx) => {
    for (const part of pageParts(row)) {
      if (y - rowHeight(part, font) < M + 14) {
        page = doc.addPage([W, H]);
        y = H - M;
        drawRow(header, 'header', false);
      }
      drawRow(part, 'body', idx % 2 === 1);
    }
  });
  if (t.totals) {
    if (y - rowHeight(t.totals, bold) < M + 14) {
      page = doc.addPage([W, H]);
      y = H - M;
      drawRow(header, 'header', false);
    }
    drawRow(t.totals, 'total', false);
  }
  const pages = doc.getPages();
  pages.forEach((p, i) => {
    const text = pdfText(`${t.title} • Page ${i + 1} of ${pages.length}`);
    p.drawText(text, { x: W - M - font.widthOfTextAtSize(text, 7), y: M - 16, size: 7, font, color: GREY });
  });
  return doc.save({ useObjectStreams: false });
}

/** Esperanza's CSV: UTF-8 with BOM, CRLF, spreadsheet quoting, formula characters escaped with a leading '. */
export function csvText(header: string[], rows: string[][], tail: string[][] = []): string {
  const cell = (v: string) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [header, ...rows].map((r) => r.map(cell).join(','));
  if (tail.length) lines.push('', ...tail.map((r) => r.map(cell).join(',')));
  return '﻿' + lines.join('\r\n') + '\r\n';
}
