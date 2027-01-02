// Historical imports (Kim, 20 Nov 2026): reading uploaded .xlsx and CSV files, and turning cells into values.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readCsv, readTable, readXlsx, SheetError, serialToDate } from '../../src/lib/xlsx-read.ts';
import { xlsxBook } from '../../src/lib/xlsx.ts';
import { zip } from '../../src/lib/zip.ts';
import {
  guessHeaderRow,
  isBlankFormLine,
  isBlankRow,
  normalizeRow,
  parseAmount,
  parseDate,
  parseMonth,
  splitFullName,
  suggestMapping,
  type FieldDef,
} from '../../src/modules/imports/fields.ts';

/** A workbook the way Excel writes one: shared strings, a date style, a merged cell, a formula result, a boolean. */
function excelLike(): Buffer {
  const sheet = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="1"><c r="A1" t="s"><v>0</v></c></row>
<row r="3"><c r="A3" t="s"><v>1</v></c><c r="B3" t="s"><v>2</v></c><c r="C3" t="s"><v>3</v></c><c r="D3" t="s"><v>4</v></c><c r="E3" t="s"><v>5</v></c></row>
<row r="4"><c r="A4" t="s"><v>6</v></c><c r="B4" s="1"><v>32217</v></c><c r="C4"><v>1500.0000000000002</v></c><c r="D4" t="str"><f>A4</f><v>HH &amp; 1</v></c><c r="E4" t="b"><v>1</v></c></row>
<row r="5"><c r="A5" t="inlineStr"><is><t xml:space="preserve"> Ana _x0026_ Co </t></is></c><c r="B5" s="1"><v>45000</v></c></row>
</sheetData><mergeCells count="1"><mergeCell ref="D4:D5"/></mergeCells></worksheet>`;
  const strings = ['Barangay census 2024', 'Name', 'Birthdate', 'Amount', 'Household', 'Senior', 'Rosa <b>&amp;</b> Lim'];
  const sst = `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${strings.map((s, i) => (i === 6 ? '<si><r><t>Rosa </t></r><r><t>&amp; Lim</t></r><rPh><t>x</t></rPh></si>' : `<si><t>${s}</t></si>`)).join('')}</sst>`;
  const styles =
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="170" formatCode="dd\\-mmm\\-yyyy"/></numFmts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="170" applyNumberFormat="1"/></cellXfs></styleSheet>';
  return zip([
    {
      name: 'xl/workbook.xml',
      data: '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Census" sheetId="1" r:id="rId7"/></sheets></workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: '<Relationships><Relationship Id="rId7" Type="worksheet" Target="worksheets/sheet9.xml"/></Relationships>',
    },
    { name: 'xl/worksheets/sheet9.xml', data: sheet },
    { name: 'xl/sharedStrings.xml', data: sst },
    { name: 'xl/styles.xml', data: styles },
  ]);
}

describe('historical imports: reading files', () => {
  it('reads an Excel sheet: shared and inline strings, date-formatted numbers, float noise, formula results, booleans, merged cells, blank rows', () => {
    const rows = readXlsx(excelLike());
    assert.deepEqual(rows, [
      ['Barangay census 2024'],
      [],
      ['Name', 'Birthdate', 'Amount', 'Household', 'Senior'],
      ['Rosa & Lim', '1988-03-15', '1500', 'HH & 1', 'TRUE'],
      ['Ana & Co', '2023-03-15', '', 'HH & 1'],
    ]);
  });

  it('an empty formula result is empty, not 0 (a form saved by a program that does not work formulas out)', () => {
    const sheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c><c r="B1" t="inlineStr"><is><t>Age</t></is></c><c r="C1" t="inlineStr"><is><t>Count</t></is></c></row>
<row r="2"><c r="A2" s="0"></c><c r="B2" s="0"><f>IF(ISBLANK(A2),"",1)</f><v></v></c><c r="C2"><f>0+0</f><v>0</v></c><c r="D2"><v> </v></c></row>
</sheetData></worksheet>`;
    const book = zip([
      {
        name: 'xl/workbook.xml',
        data: '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: '<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      },
      { name: 'xl/worksheets/sheet1.xml', data: sheet },
    ]);
    assert.deepEqual(
      readXlsx(book),
      [
        ['Name', 'Age', 'Count'],
        ['', '', '0'],
      ],
      'an empty <v> is empty; a real 0 stays 0',
    );
  });

  it('blank lines: fillers anywhere; on a numbered form also row numbers and formula zeros, never a value', () => {
    assert.ok(isBlankRow(['', '-', 'Please choose…', ' ']));
    assert.ok(!isBlankRow(['', '0', 'Please choose']), 'outside a numbered form a 0 is a value');
    assert.ok(isBlankFormLine(['', '13', '', '0', '0', '-', 'Please choose', '13.']));
    assert.ok(isBlankFormLine([]));
    for (const real of [
      ['', '13', 'Sampleton'],
      ['', '', '', '', '', '', 'Son'],
      ['', '', '', '', '', '', '', '2015-06-07'],
      ['09170000000'],
      ['', 'No'],
      ['12345'],
    ]) {
      assert.ok(!isBlankFormLine(real), `${JSON.stringify(real)} has real data`);
    }
  });

  it('reads back a workbook our own writer made (the template), header on row 1', () => {
    const book = xlsxBook([
      {
        sheet: 'Records',
        title: 'x',
        meta: [],
        plain: true,
        columns: [
          { header: 'Last name', width: 10 },
          { header: 'Birthdate', width: 10 },
        ],
        rows: [
          ['Sample', { date: '1990-01-31' }],
          ['Dela Cruz', 'n/a'],
        ],
      },
    ]);
    assert.deepEqual(readTable(book), [
      ['Last name', 'Birthdate'],
      ['Sample', '1990-01-31'],
      ['Dela Cruz', 'n/a'],
    ]);
  });

  it('reads CSV: quotes, doubled quotes, CRLF, a byte order mark, semicolons or tabs, Latin-1', () => {
    assert.deepEqual(readCsv('﻿Name,Remarks\r\n"Dela Cruz, Juan","Said ""ok""\nthen left"\r\nAna,\r\n'), [
      ['Name', 'Remarks'],
      ['Dela Cruz, Juan', 'Said "ok"\nthen left'],
      ['Ana'],
    ]);
    assert.deepEqual(readCsv('a;b;c\n1;2;3'), [
      ['a', 'b', 'c'],
      ['1', '2', '3'],
    ]);
    assert.deepEqual(readCsv('a\tb\n1\t2\n'), [
      ['a', 'b'],
      ['1', '2'],
    ]);
    assert.deepEqual(readTable(Buffer.from([0x4e, 0x69, 0xf1, 0x6f, 0x2c, 0x78])), [['Niño', 'x']]);
  });

  it('refuses what is not a table, plainly', () => {
    assert.throws(
      () => readTable(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])),
      (e: unknown) => e instanceof SheetError && /\.xls/.test(e.message),
    );
    assert.throws(() => readTable(Buffer.alloc(0)), SheetError);
    assert.throws(() => readTable(Buffer.from('PK\u0003\u0004 broken')), SheetError);
    assert.throws(
      () => readTable(Buffer.alloc(5 * 1024 * 1024 + 1, 0x41)),
      (e: unknown) => e instanceof SheetError && /larger than 5 MB/.test(e.message),
    );
  });

  it('turns cells into values: dates as people write them, Excel serials, pesos, names', () => {
    for (const [s, d] of [
      ['2023-03-15', '2023-03-15'],
      ['03/15/2023', '2023-03-15'],
      ['15/03/2023', '2023-03-15'],
      ['3/5/23', '2023-03-05'],
      ['March 15, 2023', '2023-03-15'],
      ['15 Mar 2023', '2023-03-15'],
      ['15-Mar-23', '2023-03-15'],
      ['Marso 15, 2023', '2023-03-15'],
      ['45000', '2023-03-15'],
      ['2023-02-30', null],
      ['soon', null],
    ] as const) {
      assert.equal(parseDate(s), d, s);
    }
    assert.equal(serialToDate(45000), '2023-03-15');
    assert.deepEqual(['₱1,500.00', 'PHP 2500', '1 000', '12.5', 'abc', '-5'].map(parseAmount), [1500, 2500, 1000, 12.5, null, null]);
    assert.deepEqual(splitFullName('Dela Cruz, Juan M.'), { first: 'Juan', middle: 'M', last: 'Dela Cruz', suffix: null });
    assert.deepEqual(splitFullName('Juan Miguel R. dela Cruz Jr.'), {
      first: 'Juan Miguel',
      middle: 'R',
      last: 'dela Cruz',
      suffix: 'Jr.',
    });
    assert.deepEqual(splitFullName('Maria Santos'), { first: 'Maria', middle: null, last: 'Santos', suffix: null });
  });

  it('matches differently named columns, finds the header under a title, and checks each cell', () => {
    const fields: FieldDef[] = [
      { key: 'last_name', label: 'Last name', required: true, kind: 'text', headers: ['surname', 'apelyido'], hint: '' },
      { key: 'date', label: 'Date released', required: true, kind: 'date', past: true, headers: ['date', 'petsa'], hint: '' },
      { key: 'date_applied', label: 'Date applied', required: false, kind: 'date', headers: ['date filed'], hint: '' },
      {
        key: 'barangay',
        label: 'Barangay',
        required: true,
        kind: 'enum',
        options: ['Tawad', 'Matanglad'],
        aliases: { 'brgy tawad': 'Tawad' },
        headers: ['brgy'],
        hint: '',
      },
      { key: 'amount', label: 'Amount', required: false, kind: 'number', headers: ['halaga'], hint: '' },
    ];
    const table = [['MSWDO logbook'], [], ['APELYIDO', 'Petsa ng aplikasyon (date filed)', 'Date', 'Brgy.', 'Halaga (PHP)']];
    assert.equal(guessHeaderRow(table, fields), 2);
    const fieldsMap = suggestMapping(fields, table[2]!);
    assert.deepEqual(fieldsMap, { last_name: 0, date: 2, date_applied: 1, barangay: 3, amount: 4 });
    const mapping = { fields: fieldsMap, values: { barangay: { Poblacion: 'Matanglad' } } };
    assert.deepEqual(normalizeRow(fields, mapping, ['Sample', '', '2024-01-05', 'Brgy. Tawad', '1,000'], '2026-11-20'), {
      values: { last_name: 'Sample', date: '2024-01-05', date_applied: null, barangay: 'Tawad', amount: 1000 },
      errors: [],
    });
    assert.equal(
      normalizeRow(fields, mapping, ['Sample', '', '2024-01-05', 'poblacion', ''], '2026-11-20').values['barangay'],
      'Matanglad',
      'staff remap',
    );
    const bad = normalizeRow(fields, mapping, ['', '', '2027-01-01', 'Elsewhere', 'lots'], '2026-11-20');
    assert.deepEqual(bad.errors, [
      'Last name is missing.',
      'Date released 2027-01-01 is in the future.',
      'Barangay “Elsewhere” is not one of: Tawad, Matanglad.',
      'Amount “lots” is not an amount. Write the pesos only, for example 1500.00.',
    ]);
    // A number that isn't money asks for digits, not for pesos (27 Dec 2026).
    const people: FieldDef[] = [{ key: 'people', label: 'People affected', required: false, kind: 'number', headers: [], hint: '' }];
    assert.deepEqual(normalizeRow(people, { fields: { people: 0 }, values: {} }, ['many'], '2026-12-27').errors, [
      'People affected “many” is not a number. Write it in digits, for example 12.',
    ]);
  });

  it('reads "NOT RECORDED" and "Please Choose" in an optional choice as no answer: our own family profiling export comes back in', () => {
    const sex = (required: boolean): FieldDef[] => [
      { key: 'sex', label: 'Sex', required, kind: 'enum', options: ['Male', 'Female'], headers: [], hint: '' },
    ];
    const read = (raw: string, required = false) => normalizeRow(sex(required), { fields: { sex: 0 }, values: {} }, [raw], '2026-12-25');
    assert.deepEqual(read('NOT RECORDED'), { values: { sex: null }, errors: [] });
    assert.deepEqual(read('Please Choose'), { values: { sex: null }, errors: [] });
    assert.deepEqual(read('MALE'), { values: { sex: 'Male' }, errors: [] });
    assert.deepEqual(read('PREFER NOT TO SAY'), { values: { sex: null }, errors: [] }, 'blank where only Male and Female are choices');
    assert.equal(read('unknown').errors.length, 1);
    assert.equal(read('NOT RECORDED', true).errors.length, 1, 'a required answer is still asked for');
  });

  it('reads a month or only a year, as people write it ("4Ps member since", 2 Jan 2027)', () => {
    for (const [s, m] of [
      ['2019', '2019'],
      ['2019.0', '2019'],
      ['2019-03', '2019-03'],
      ['2019/3', '2019-03'],
      ['03/2019', '2019-03'],
      ['3-2019', '2019-03'],
      ['Mar 2019', '2019-03'],
      ['March, 2019', '2019-03'],
      ['Marso 2019', '2019-03'],
      ['Mar-19', '2019-03'],
      ['2019 March', '2019-03'],
      ['2019-03-01', '2019-03'],
      ['March 15, 2019', '2019-03'],
      ['43525', '2019-03'],
      ['2019-13', null],
      ['Marzo 2019', null],
      ['soon', null],
    ] as const) {
      assert.equal(parseMonth(s), m, s);
    }
    const fields: FieldDef[] = [
      {
        key: 'since',
        label: 'Member since',
        required: false,
        kind: 'month',
        past: true,
        earliest: { value: '2008', message: '4Ps started in 2008. Check the year.' },
        headers: [],
        hint: '',
      },
    ];
    const read = (raw: string) => normalizeRow(fields, { fields: { since: 0 }, values: {} }, [raw], '2027-01-02');
    assert.deepEqual(read('03/2019'), { values: { since: '2019-03' }, errors: [] });
    assert.deepEqual(read('2008'), { values: { since: '2008' }, errors: [] });
    assert.deepEqual(read('2027-01'), { values: { since: '2027-01' }, errors: [] }, 'the present month is fine');
    assert.deepEqual(read(''), { values: { since: null }, errors: [] });
    assert.deepEqual(read('Dec 2007'), {
      values: { since: null },
      errors: ['Member since “Dec 2007”: 4Ps started in 2008. Check the year.'],
    });
    assert.deepEqual(read('2027-02'), { values: { since: null }, errors: ['Member since “2027-02”: this month has not come yet.'] });
    assert.deepEqual(read('2028'), { values: { since: null }, errors: ['Member since “2028”: this year has not come yet.'] });
    assert.deepEqual(read('soon'), {
      values: { since: null },
      errors: ['Member since “soon” is not a month or a year. Write 2019-03, or only the year: 2019.'],
    });
    // "Mar 19", typed for March 2019: Excel saves 19 March of the year in which it was typed.
    for (const s of ['2027-01-02', '2027-03-19', '2027-12-08'])
      assert.deepEqual(read(s), {
        values: { since: null },
        errors: [`Member since “${s}”: Excel may have read a year as a day. Write 2019-03, or only the year: 2019.`],
      });
    assert.deepEqual(read('2027-01-01'), { values: { since: '2027-01' }, errors: [] }, 'a cell that holds only the month');
    assert.deepEqual(read('2019-03-19'), { values: { since: '2019-03' }, errors: [] }, 'a whole date of an earlier year');
  });

  it('takes a header named exactly "Incident" as the type, never inside a longer header (QA, 1 Dec 2026)', () => {
    const fields: FieldDef[] = [
      { key: 'date', label: 'Date', required: true, kind: 'date', headers: [], hint: '' },
      { key: 'type', label: 'Type', required: true, kind: 'text', headers: ['type of incident'], exactHeaders: ['incident'], hint: '' },
      { key: 'title', label: 'What happened', required: true, kind: 'text', headers: ['description', 'details'], hint: '' },
    ];
    assert.deepEqual(suggestMapping(fields, ['Date', 'Incident', 'Details']), { date: 0, type: 1, title: 2 });
    assert.deepEqual(suggestMapping(fields, ['Incident date', 'Details']), { date: 0, type: null, title: 1 });
  });
});
