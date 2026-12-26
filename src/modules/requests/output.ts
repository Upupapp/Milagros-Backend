import { degrees, PDFDocument, rgb, StandardFonts, type PDFFont, type PDFPage } from 'pdf-lib';
import type { RequestRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { ServiceDefinition } from '../catalog/portal/service-def.ts';
import { formatLongDate } from '../../lib/format-date.ts';
import { upperName } from '../../lib/format-name.ts';
import { NOT_RECORDED } from '../../lib/display-words.ts';
import { residentStatusLabel } from '../../lib/status-labels.ts';

/**
 * Output document for a released Dokyu request (Sprint 16): a local PDF built with pdf-lib, watermarked SAMPLE until
 * the LGU approves its seal and signatory (config OUTPUT_SEAL_APPROVED, default false: a Paul / LGU decision).
 * Deterministic: the same request always yields the same bytes (dates come from the release, not the clock).
 * An `OutputRenderer` port lets the infrastructure phase swap in the LGU's real templates.
 */
export interface OutputInput {
  request: RequestRow;
  definition: ServiceDefinition;
  resident: { name: string; purok: string | null; barangay: string };
  sealApproved: boolean;
}
export interface OutputRenderer {
  render(input: OutputInput): Promise<Uint8Array>;
}

/** Helvetica (WinAnsi) cannot draw ₱ or some punctuation: map them so the PDF always renders. */
export function winAnsi(s: string): string {
  return s
    .replace(/₱/g, 'PHP ')
    .replace(/[–—]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/…/g, '...')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
}

/** Certificates are printed documents: "24 November 2026" in Manila (standards batch 1). */
const manilaLongDate = formatLongDate;

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) > width && line) {
      out.push(line);
      line = word;
    } else line = next;
  }
  if (line) out.push(line);
  return out;
}

export const pdfLibRenderer: OutputRenderer = {
  async render({ request: r, definition: def, resident, sealApproved }) {
    const released = r.release?.released_at ?? r.updated_at;
    const doc = await PDFDocument.create();
    doc.setTitle(winAnsi(`${r.type_name} ${r.reference_no}`));
    doc.setAuthor('Municipality of Milagros, Masbate');
    doc.setProducer('Milagros Backend');
    doc.setCreator('Milagros Backend');
    doc.setCreationDate(new Date(released));
    doc.setModificationDate(new Date(released));
    const page: PDFPage = doc.addPage([595.28, 841.89]); // A4
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const { width, height } = page.getSize();
    const margin = 60;
    const ink = rgb(0.1, 0.1, 0.1);
    let y = height - 70;
    const center = (text: string, size: number, f = font) => {
      const t = winAnsi(text);
      page.drawText(t, { x: (width - f.widthOfTextAtSize(t, size)) / 2, y, size, font: f, color: ink });
      y -= size + 6;
    };
    const para = (text: string, size = 11, f = font) => {
      for (const l of wrap(winAnsi(text), f, size, width - margin * 2)) {
        page.drawText(l, { x: margin, y, size, font: f, color: ink });
        y -= size + 5;
      }
      y -= 6;
    };

    if (!sealApproved) {
      page.drawText('SAMPLE', { x: 120, y: 260, size: 130, font: bold, color: rgb(0.85, 0.2, 0.2), opacity: 0.15, rotate: degrees(40) });
      page.drawRectangle({ x: 0, y: height - 28, width, height: 28, color: rgb(0.98, 0.9, 0.9) });
      const banner = 'SAMPLE - not an official document until the LGU approves its seal and signatory.';
      page.drawText(banner, {
        x: (width - font.widthOfTextAtSize(banner, 9)) / 2,
        y: height - 18,
        size: 9,
        font,
        color: rgb(0.6, 0.1, 0.1),
      });
    }

    center('Republic of the Philippines', 10);
    center('Province of Masbate', 10);
    center('Municipality of Milagros', 11, bold);
    const issuer = r.handled_by === 'barangay' ? `Barangay ${r.barangay}` : r.office;
    center(issuer, 11, bold);
    y -= 4;
    if (def.office !== issuer) center(def.office, 9);
    y -= 18;
    center((def.output?.what || r.type_name).toUpperCase(), 16, bold);
    y -= 18;
    para('TO WHOM IT MAY CONCERN:', 11, bold);
    const where = [resident.purok, `Barangay ${resident.barangay}`].filter(Boolean).join(', ');
    para(
      `This is to certify that ${upperName(resident.name)}, a resident of ${where}, Milagros, Masbate, requested this ${r.type_name} through the Milagros Masbate app (reference ${r.reference_no}).`,
    );
    if (r.purpose)
      para(
        `This document is issued upon the request of the above-named person for the purpose of: ${r.purpose.trim().replace(/[.\s]+$/, '')}.`,
      );
    // A barangay-handled document is issued at that barangay's hall, named in full (standards batch 2).
    const issuedAt = r.release?.pickup ?? (r.handled_by === 'barangay' ? `Barangay ${r.barangay} Hall` : (def.output?.pickup ?? r.office));
    para(`Issued on ${manilaLongDate(released)} at ${issuedAt}.`);
    y -= 10;
    const rows: [string, string][] = [
      ['Reference number', r.reference_no],
      ['Released to', r.release?.released_to ?? NOT_RECORDED],
      ['Released on', manilaLongDate(released)],
      ['Fee', r.requires_payment ? r.fee : 'Free'],
      ['Receipt', r.receipt?.reference_number ?? (r.requires_payment ? NOT_RECORDED : 'No fee')],
      ['Valid', def.output?.validity || 'As stated by the issuing office'],
    ];
    for (const [k, v] of rows) {
      page.drawText(winAnsi(k), { x: margin, y, size: 10, font: bold, color: ink });
      page.drawText(winAnsi(v), { x: margin + 140, y, size: 10, font, color: ink });
      y -= 16;
    }
    y -= 40;
    page.drawLine({ start: { x: width - margin - 200, y }, end: { x: width - margin, y }, thickness: 0.8, color: ink });
    y -= 14;
    const sig = sealApproved ? 'Authorized signatory' : 'Signatory and seal pending LGU approval';
    page.drawText(winAnsi(sig), { x: width - margin - 200, y, size: 9, font, color: ink });
    page.drawText(winAnsi(`Verify this document with reference ${r.reference_no} at the issuing office.`), {
      x: margin,
      y: 50,
      size: 8,
      font,
      color: rgb(0.4, 0.4, 0.4),
    });
    return doc.save({ useObjectStreams: false });
  },
};

/** Why a request has no output yet ('' when it has one). */
function outputBlock(r: RequestRow): string {
  if (r.kind !== 'dokyu') return 'A Tulong application has no output document.';
  if (r.status !== 'Released') return `The document is available once it is released (now ${residentStatusLabel(r.status)}).`;
  return '';
}

export function assertOutput(r: RequestRow) {
  const why = outputBlock(r);
  if (why) throw new AppError(409, r.kind !== 'dokyu' ? 'NO_OUTPUT' : 'OUTPUT_NOT_READY', why, { status: r.status });
}
