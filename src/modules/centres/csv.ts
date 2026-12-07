import { AppError } from '../../lib/errors.ts';
export const columns = [
  'centre_id',
  'expected_version',
  'name',
  'barangay',
  'address',
  'manager',
  'contact',
  'capacity',
  'status',
  'latitude',
  'longitude',
  'location_source',
] as const;
export type CsvFields = Record<(typeof columns)[number], string>;
/** Strict template/quoted CSV; lines starting with # are notes, not rows. Parsing does not write a centre or an import job. */
export function parseCsv(text: string): Array<{ key: string; line: number; fields: CsvFields }> {
  if (Buffer.byteLength(text, 'utf8') > 1048576)
    throw new AppError(400, 'CENTRE_CSV_LIMIT', 'The file is over 1 MB. Split it into smaller files.');
  const records: Array<{ values: string[]; line: number }> = [];
  let values: string[] = [],
    field = '',
    quoted = false,
    closed = false,
    line = 1,
    start = 1;
  const end = () => {
    values.push(field.trim());
    field = '';
    closed = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
        closed = true;
      } else {
        field += c;
        if (c === '\n') line++;
      }
      continue;
    }
    if (c === '"') {
      if (field || closed)
        throw new AppError(
          400,
          'CENTRE_CSV_SYNTAX',
          'The file has a quote mark in the wrong place. Check the row and save it again as CSV.',
        );
      quoted = true;
    } else if (c === ',') end();
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      end();
      if (values.some(Boolean)) records.push({ values, line: start });
      values = [];
      line++;
      start = line;
    } else {
      if (closed && !/\s/.test(c))
        throw new AppError(
          400,
          'CENTRE_CSV_SYNTAX',
          'The file has text after a closing quote mark. Check the row and save it again as CSV.',
        );
      field += c;
    }
  }
  if (quoted)
    throw new AppError(400, 'CENTRE_CSV_SYNTAX', 'The file has a quote mark that is never closed. Check the row and save it again as CSV.');
  end();
  if (values.some(Boolean)) records.push({ values, line: start });
  // Imports QA (24 Nov 2026): a line whose first cell starts with # is a note (the template's instructions and examples).
  const notes = (r: { values: string[] }) => /^\uFEFF?#/.test(r.values[0] ?? '');
  records.splice(0, records.length, ...records.filter((r) => !notes(r)));
  const header = records.shift()?.values.map((v, i) => (i === 0 ? v.replace(/^\uFEFF/, '') : v));
  if (!header || header.join(',') !== columns.join(','))
    throw new AppError(400, 'CENTRE_CSV_HEADER', 'Use the template’s columns, in the same order. Download the template again if needed.');
  if (records.length > 200 || !records.length) throw new AppError(400, 'CENTRE_CSV_ROWS', 'The file must have between 1 and 200 centers.');
  return records.map((r, index) => {
    if (r.values.length !== columns.length)
      throw new AppError(400, 'CENTRE_CSV_COLUMNS', 'A row has more or fewer columns than the template.', { line: r.line });
    return { key: String(index + 1), line: r.line, fields: Object.fromEntries(columns.map((k, i) => [k, r.values[i]!])) as CsvFields };
  });
}
