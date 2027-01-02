// Section 32 (Kim, 18 Dec 2026): every Excel download in the portal's greens.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { xlsxBook } from '../../src/lib/xlsx.ts';
import { unzip } from '../../src/lib/zip.ts';

const book = (band?: boolean[]) =>
  unzip(
    xlsxBook([
      {
        sheet: 'One',
        title: 'Green test',
        meta: ['Synthetic rows'],
        columns: [
          { header: 'Name', width: 20 },
          { header: 'Count', width: 10 },
          { header: 'Status', width: 12 },
        ],
        rows: [
          ['Sample A', 4.625, { value: 'Validated', tone: 'good' }],
          ['Sample B', 2026, { value: 'Preliminary', tone: 'soft' }],
          ['Sample C', { value: 'No data', tone: 'muted' }, { value: 'None', tone: 'muted' }],
        ],
        ...(band ? { band } : {}),
      },
    ]),
  );
const sheet = (b: Map<string, Buffer>) => b.get('xl/worksheets/sheet1.xml')!.toString('utf8');
const style = (xml: string, ref: string) => xml.match(new RegExp(`<c r="${ref}" s="(\\d+)"`))?.[1];

describe('green Excel writer', () => {
  it('draws a green header, light green borders and a band on every other row', () => {
    const b = book();
    const styles = b.get('xl/styles.xml')!.toString('utf8');
    assert.match(styles, /<fgColor rgb="FF347800"\/>/, 'header fill');
    assert.match(styles, /<fgColor rgb="FFEFF5E9"\/>/, 'band fill');
    assert.match(styles, /FFC2DDA8/, 'border');
    assert.doesNotMatch(styles, /#,##0/, 'numbers keep the General format');
    const xml = sheet(b);
    const first = xml.match(/<row r="(\d+)"><c r="A\d+" s="\d+" t="inlineStr"><is><t xml:space="preserve">Sample A/)![1]!;
    const r = Number(first);
    assert.equal(style(xml, `A${r}`), '4');
    assert.equal(style(xml, `B${r}`), '5');
    assert.equal(style(xml, `A${r + 1}`), '11', 'second row is banded');
    assert.equal(style(xml, `B${r + 1}`), '12');
    assert.equal(style(xml, `A${r + 2}`), '4');
    assert.ok(xml.includes('<v>4.625</v>'));
  });
  it('colours status words and follows a given band', () => {
    const xml = sheet(book([true, true, false]));
    const r = Number(xml.match(/<row r="(\d+)"><c r="A\d+" s="\d+" t="inlineStr"><is><t xml:space="preserve">Sample A/)![1]);
    assert.equal(style(xml, `C${r}`), '15', 'good on the band');
    assert.equal(style(xml, `C${r + 1}`), '16', 'soft on the band');
    assert.equal(style(xml, `C${r + 2}`), '10', 'muted');
    assert.equal(style(xml, `B${r + 2}`), '10', 'a muted word in a number column');
    assert.equal(style(xml, `A${r}`), '11');
  });

  // 2 Jan 2027: "Mar 19", typed for March 2019, became a day of this year.
  it('a column kept as typed is Text for Excel, in its rows and below them', () => {
    const b = unzip(
      xlsxBook([
        {
          sheet: 'One',
          title: 'Kept as typed',
          meta: [],
          columns: [
            { header: 'Name', width: 20 },
            { header: 'Since', width: 10, text: true },
          ],
          rows: [
            ['Sample A', '2019-03'],
            ['Sample B', ''],
          ],
        },
      ]),
    );
    const xml = sheet(b);
    const r = Number(xml.match(/<row r="(\d+)"><c r="A\d+" s="\d+" t="inlineStr"><is><t xml:space="preserve">Sample A/)![1]!);
    const formats = [
      ...b
        .get('xl/styles.xml')!
        .toString('utf8')
        .match(/<cellXfs.*<\/cellXfs>/s)![0]
        .matchAll(/<xf numFmtId="(\d+)"/g),
    ].map((m) => m[1]);
    for (const ref of [`B${r}`, `B${r + 1}`]) assert.equal(formats[Number(style(xml, ref))], '49', ref);
    assert.equal(formats[Number(xml.match(/<col min="2"[^>]* style="(\d+)"/)![1])], '49', 'the empty rows below');
    assert.doesNotMatch(xml.match(/<col min="1"[^>]*>/)![0], /style=/);
  });
});
