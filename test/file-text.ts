import { inflateSync } from 'node:zlib';
import { unzip } from '../src/lib/zip.ts';

const unescape = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
/** What a person reads in a made workbook: the text of every sheet, one cell a line. */
export const workbookText = (bytes: Buffer): string =>
  [...unzip(bytes)]
    .filter(([name]) => name.startsWith('xl/worksheets/'))
    .map(([, xml]) => unescape(xml.toString('utf8').replace(/<[^>]+>/g, '\n')))
    .join('\n');
/** What a person reads in a made PDF (pdf-lib writes each line as a hex string in a deflated stream). */
export function pdfTextOf(bytes: Buffer): string {
  const lines: string[] = [];
  for (const m of bytes.toString('latin1').matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let body: string;
    try {
      body = inflateSync(Buffer.from(m[1]!, 'latin1')).toString('latin1');
    } catch {
      continue; // not a deflated stream
    }
    for (const t of body.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) lines.push(Buffer.from(t[1]!, 'hex').toString('latin1'));
  }
  return lines.join('\n');
}
/** Ids and codes left in a text people read: "3f2a…", "closure_review", "NO_ACCESS", "phase=closed". */
export function machineWords(text: string): string[] {
  const clean = text.replace(/milagros-[a-z0-9-]+\.(xlsx|pdf)/g, '');
  // A PDF cell breaks a long id over several lines, so ids are looked for with the line breaks taken out too.
  const ids = [clean, clean.replace(/\s+/g, '')].flatMap((t) => t.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}/g) ?? []);
  return [...new Set([...ids, ...(clean.match(/\b[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+\b|\b[a-z]+=\S+/g) ?? [])])];
}
