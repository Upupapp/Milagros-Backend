import assert from 'node:assert/strict';
import { test } from 'node:test';
import { columnWidths } from '../../src/modules/registry/table-pdf.ts';

// Made-up widths: each letter is as wide as the next.
const wide = (s: string) => s.length * 4;
const at = (headers: string[], rows: string[][], wideAt: number, usable = 785) =>
  columnWidths(
    headers.map((header, i) => ({ header, wide: i === wideAt })),
    rows,
    usable,
    3,
    wide,
    wide,
  );

test('the Households file: no word of a short column breaks beside the names', () => {
  const headers = ['Household', 'Who lives there', 'Head', 'Resident no.', 'Barangay', 'Members', 'Families', 'House'];
  const names = Array.from({ length: 9 }, (_, i) => `Person Number${i} Halimbawa (Daughter)`).join('; ');
  const row = ['Quiambao household', names, 'Quiambao, Perlita', 'MM-RES-2024-9002', 'Poblacion East, Purok 2', '9', '1', 'Renting, Mixed'];
  const w = at(headers, [row], 1);
  assert.ok(Math.abs(w.reduce((s, x) => s + x, 0) - 785) < 0.01, 'the table fills the page');
  for (const [i, text] of row.entries())
    if (i !== 1) for (const word of text.split(' ')) assert.ok(w[i]! >= wide(word) + 6 - 0.01, `${headers[i]}: “${word}” fits`);
  assert.ok(w[1]! >= 785 * 0.3, 'the names keep 30% of the page');
  assert.ok(w[0]! >= wide('Quiambao household') + 6 - 0.01, 'there is room for the household on one line');
});

test('many short columns: the names give way before a word breaks', () => {
  const headers = ['Household', 'Who lives there', ...Array.from({ length: 9 }, (_, i) => `Column${i}abcdef`)];
  const row = [
    'Mercado',
    'Gloria Mercado (Head); Aldo Mercado (Spouse); Tina Mercado (Daughter); '.repeat(3),
    ...Array.from({ length: 9 }, () => 'Abcdefghijklmn op'),
  ];
  const w = at(headers, [row], 1);
  for (let i = 2; i < w.length; i++) assert.ok(w[i]! >= wide('Abcdefghijklmn') + 6 - 0.01, `column ${i} keeps its longest word`);
});
