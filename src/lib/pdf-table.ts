import { PDFDocument, rgb, StandardFonts, type PDFFont } from 'pdf-lib';

/**
 * A readable landscape table PDF for report exports, with pdf-lib's standard Helvetica only (no new dependency):
 * a header block on the first page, the column header repeated on every page, wrapped cells, and "Page x of y".
 * Helvetica is WinAnsi: characters outside it print as "?" (ñ and other Latin-1 letters are fine).
 */
interface PdfColumn {
  header: string;
  width: number;
}
interface PdfSection {
  heading: string;
  columns: PdfColumn[];
  rows: string[][];
}
interface PdfTable {
  title: string;
  meta: string[];
  columns?: PdfColumn[];
  rows?: string[][];
  /** Several tables, each under its heading, instead of the one table. */
  sections?: PdfSection[];
  footer: string;
}

export function winAnsiText(s: string): string {
  return s
    .replace(/₱/g, 'PHP ')
    .replace(/[–—]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/…/g, '...')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
}

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  {
    let line = '';
    for (const word of winAnsiText(text).split(' ')) {
      let w = word;
      // Break words wider than the column.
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
  }
  return out;
}

export async function pdfTable(t: PdfTable, at: Date): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(winAnsiText(t.title));
  doc.setAuthor('Municipality of Milagros, Masbate');
  doc.setProducer('Milagros Backend');
  doc.setCreator('Milagros Backend');
  doc.setCreationDate(at);
  doc.setModificationDate(at);
  const font = await doc.embedFont(StandardFonts.Helvetica),
    bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const W = 841.89,
    H = 595.28,
    M = 32,
    size = 7.5,
    lh = 9.5,
    pad = 3;
  const usable = W - 2 * M;
  const layout = (t: Pick<PdfSection, 'columns' | 'rows'>) => {
    // Each column first gets room for its longest word (header bold, cells regular; capped at a quarter of the page), so
    // refs, dates and words are not broken; the rest of the width is shared by the columns' relative widths.
    const longest = t.columns.map((c, i) =>
      Math.min(
        usable / 4,
        2 * pad +
          Math.max(
            ...winAnsiText(c.header)
              .split(' ')
              .map((w) => bold.widthOfTextAtSize(w, size)),
            ...t.rows.map((r) =>
              Math.max(
                0,
                ...winAnsiText(r[i] ?? '')
                  .split(' ')
                  .map((w) => font.widthOfTextAtSize(w, size)),
              ),
            ),
          ),
      ),
    );
    const need = longest.reduce((s, w) => s + w, 0);
    const total = t.columns.reduce((s, c) => s + c.width, 0) || 1;
    return need >= usable
      ? longest.map((w) => (w / need) * usable)
      : longest.map((w, i) => w + ((usable - need) * t.columns[i]!.width) / total);
  };
  const ink = rgb(0.1, 0.1, 0.12),
    line = rgb(0.75, 0.78, 0.82),
    fill = rgb(0.91, 0.93, 0.95);
  let page = doc.addPage([W, H]);
  let y = H - M;
  const drawHeaderBlock = () => {
    page.drawText(winAnsiText(t.title), { x: M, y: y - 12, size: 13, font: bold, color: ink });
    y -= 20;
    for (const m of t.meta) {
      for (const l of wrap(m, font, 8, usable)) {
        page.drawText(l, { x: M, y: y - 8, size: 8, font, color: rgb(0.33, 0.33, 0.36) });
        y -= 10.5;
      }
    }
    y -= 6;
  };
  let widths: number[] = [];
  const drawRow = (cells: string[], f: PDFFont, shade: boolean) => {
    const lines = cells.map((c, i) => wrap(c ?? '', f, size, widths[i]! - 2 * pad));
    const h = Math.max(1, ...lines.map((l) => l.length)) * lh + 2 * pad;
    if (shade) page.drawRectangle({ x: M, y: y - h, width: usable, height: h, color: fill });
    let x = M;
    lines.forEach((ls, i) => {
      ls.forEach((l, k) => page.drawText(l, { x: x + pad, y: y - pad - (k + 1) * lh + 2, size, font: f, color: ink }));
      page.drawRectangle({ x, y: y - h, width: widths[i]!, height: h, borderColor: line, borderWidth: 0.5 });
      x += widths[i]!;
    });
    y -= h;
    return h;
  };
  const nextPage = () => {
    page = doc.addPage([W, H]);
    y = H - M;
  };
  drawHeaderBlock();
  for (const s of t.sections ?? [{ heading: '', columns: t.columns ?? [], rows: t.rows ?? [] }]) {
    const header = s.columns.map((c) => c.header);
    widths = layout(s);
    if (s.heading) {
      // A heading keeps its header row and first rows with it.
      if (y - 60 < M + 16) nextPage();
      page.drawText(winAnsiText(s.heading), { x: M, y: y - 12, size: 10, font: bold, color: ink });
      y -= 17;
    }
    drawRow(header, bold, true);
    if (!s.rows.length) {
      page.drawText(t.sections ? 'None.' : 'No records match these filters.', { x: M, y: y - 14, size: 9, font, color: ink });
      y -= 18;
    }
    for (const row of s.rows) {
      const need = Math.max(1, ...row.map((c, i) => wrap(c ?? '', font, size, widths[i]! - 2 * pad).length)) * lh + 2 * pad;
      if (y - need < M + 16) {
        nextPage();
        drawRow(header, bold, true);
      }
      drawRow(row, font, false);
    }
    y -= 12;
  }
  const pages = doc.getPages();
  pages.forEach((p, i) => {
    const text = winAnsiText(`${t.footer} · Page ${i + 1} of ${pages.length}`);
    p.drawText(text, { x: M, y: M - 18, size: 7, font, color: rgb(0.4, 0.4, 0.44) });
  });
  return doc.save({ useObjectStreams: false });
}
