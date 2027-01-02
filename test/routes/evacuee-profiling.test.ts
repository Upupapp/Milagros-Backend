// Sakuna v2 §5: the LGU Pre-DisasterProfile template, filled without changing its structure. Verified by XML diff
// against the committed template asset, not just "it downloads". Synthetic people only.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { readZip, unzip } from '../../src/lib/zip.ts';
import {
  ageCell,
  datedif,
  fillParts,
  headerClass,
  PREFER_NOT,
  templateBands,
  templateDifferences,
  type PersonRow,
} from '../../src/modules/evacuee-profiling/workbook.ts';
import {
  addressCell,
  familyAddressOf,
  permanentAddress,
  TEMPLATE_FILE,
  TEMPLATE_SHA256,
  templateBytes,
} from '../../src/modules/evacuee-profiling/service.ts';
import { buildDemoApp } from '../helpers.ts';
import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';

const TODAY = '2026-11-09';
const sheetOf = (parts: Map<string, Buffer>) => parts.get('xl/worksheets/sheet1.xml')!.toString('utf8');
const rowsOf = (sheet: string) =>
  new Map([...sheet.matchAll(/<row r="(\d+)"[^>]*?(?:\/>|>[\s\S]*?<\/row>)/g)].map((m) => [Number(m[1]), m[0]]));
const head = (sheet: string) => sheet.slice(0, sheet.indexOf('<sheetData>'));
const tail = (sheet: string) => sheet.slice(sheet.indexOf('</sheetData>'));
const styles = (row: string) => [...row.matchAll(/<c r="([A-Z]+)\d+"[^>]*?\ss="(\d+)"/g)].map((m) => `${m[1]}:${m[2]}`).join(' ');
const formulas = (row: string) =>
  [...row.matchAll(/<c r="([A-Z]+)\d+"[^>]*>(<f[^>]*?(?:\/>|>[\s\S]*?<\/f>))/g)].map((m) => `${m[1]}:${m[2]}`).join(' ');
const cell = (row: string, ref: string) => new RegExp(`<c r="${ref}"[^>]*?(?:/>|>[\\s\\S]*?</c>)`).exec(row)?.[0] ?? '';
const blank = (): PersonRow => ({
  A: null,
  C: null,
  D: null,
  E: null,
  F: null,
  G: null,
  H: null,
  J: null,
  K: null,
  L: null,
  O: null,
  P: null,
  T: null,
  V: null,
  pwd: false,
  solo_parent: false,
  four_ps: false,
});
const synthetic = (i: number): PersonRow => ({
  ...blank(),
  A: 'SAMPLE Centre / Room 1',
  C: `Sample${i}`,
  D: 'Synthetic',
  G: i % 4 ? 'Son' : 'Head',
  H: `20${String(10 + (i % 15)).padStart(2, '0')}-03-15`,
  K: i % 2 ? 'MALE' : 'FEMALE',
  pwd: i === 3,
  four_ps: i % 5 === 0,
});

describe('family profiling workbook (Sakuna v2 §5)', () => {
  const template = readZip(templateBytes());
  const original = sheetOf(template);

  it('the committed asset is the LGU template with only author, last-modified-by and the local path blanked', () => {
    const lgu = 'C:/Users/Kim/milagros-local-test/implementation/sakuna-v2/Data-Template.xlsx';
    let source: Map<string, Buffer> | null = null;
    try {
      source = readZip(readFileSync(lgu));
    } catch {
      /* the original lives outside the repo; checked when present */
    }
    const core = template.get('docProps/core.xml')!.toString('utf8');
    assert.match(core, /<dc:creator><\/dc:creator>/);
    assert.match(core, /<cp:lastModifiedBy><\/cp:lastModifiedBy>/);
    assert.match(template.get('xl/workbook.xml')!.toString('utf8'), /<x15ac:absPath url=""/);
    // Pinned: the committed asset's SHA-256 (QA milestone 1 item 4). Changing the asset must be deliberate.
    assert.equal(TEMPLATE_SHA256, 'a323370bb82fdff4206970505f7f87f0a1dd04c65b3a87bf41e969ab5fd1860a');
    assert.equal(createHash('sha256').update(readFileSync(TEMPLATE_FILE)).digest('hex'), TEMPLATE_SHA256);
    assert.ok(String(TEMPLATE_FILE).endsWith('Pre-DisasterProfile-template.xlsx'));
    if (source) {
      assert.deepEqual([...source.keys()], [...template.keys()], 'same parts, same order');
      for (const [name, data] of source)
        if (!['docProps/core.xml', 'xl/workbook.xml'].includes(name)) assert.ok(data.equals(template.get(name)!), `${name} byte-identical`);
    }
  });

  it('pins the template structure: sheet, rows, merges, widths, drop-downs, formats, print setup', () => {
    assert.match(template.get('xl/workbook.xml')!.toString('utf8'), /<sheet name="Pre-DisasterProfile" sheetId="1"/);
    assert.match(original, /<dimension ref="A1:BH984"\/>/);
    assert.equal([...original.matchAll(/<col /g)].length, 41, '41 <col> elements');
    const merges = [...original.matchAll(/<mergeCell ref="([^"]+)"/g)].map((m) => m[1]!);
    assert.equal(merges.length, 107);
    assert.equal(merges.filter((m) => /^(AK|AQ)(\d+):/.test(m) && Number(/\d+/.exec(m)![0]) >= 7).length, 62, '62 data-row merges');
    assert.equal(merges.length - 62, 45, '45 header merges');
    assert.equal([...original.matchAll(/<dataValidation /g)].length, 5);
    assert.match(original, /<conditionalFormatting sqref="J7:J36 L7:M36 O7:AJ36">/);
    assert.match(original, /<pageSetup paperSize="14" orientation="landscape"\/>/);
    assert.equal([...template.get('xl/calcChain.xml')!.toString('utf8').matchAll(/<c /g)].length, 478);
  });

  it('writes the permanent address with every part once: the full address as entered, plus only what it lacks (QA m4)', () => {
    // QA's example: house and street are kept; nothing is repeated.
    assert.equal(
      permanentAddress('Purok 2', 'Bacolod', '123 Rizal St., Purok 2, Barangay Bacolod, Milagros, Masbate'),
      '123 Rizal St., Purok 2, Barangay Bacolod, Milagros, Masbate',
    );
    // A full address with nothing missing is written as entered (case and "Barangay X" vs "X" do not matter).
    assert.equal(
      permanentAddress('purok 4', 'BACOLOD', 'Blk 2 Lot 5, Purok 4, Bacolod, MILAGROS, Masbate'),
      'Blk 2 Lot 5, Purok 4, Bacolod, MILAGROS, Masbate',
    );
    // A full address missing the barangay (and the municipality) gets only those parts appended.
    assert.equal(permanentAddress('Purok 4', 'Bacolod', '45 Mabini St., Purok 4'), '45 Mabini St., Purok 4, Bacolod, Milagros, Masbate');
    assert.equal(permanentAddress(null, 'Tawad', '7 Luna St., Milagros, Masbate'), '7 Luna St., Milagros, Masbate, Tawad');
    // Parts only.
    assert.equal(permanentAddress('Purok 2', 'Matanglad', null), 'Purok 2, Matanglad, Milagros, Masbate');
    assert.equal(permanentAddress('  ', 'Bacolod', '  '), 'Bacolod, Milagros, Masbate');
    assert.equal(permanentAddress(null, null, null), null);
    // A street named after the barangay does not hide it; "Brgy." / "Brgy" / "Barangay" forms and bare segments count.
    assert.equal(permanentAddress('Purok 1', 'Bacolod', '12 Bacolod St., Purok 1'), '12 Bacolod St., Purok 1, Bacolod, Milagros, Masbate');
    assert.equal(
      permanentAddress('Purok 1', 'Bacolod', '12 Bacolod St., Purok 1, Brgy. Bacolod, Milagros, Masbate'),
      '12 Bacolod St., Purok 1, Brgy. Bacolod, Milagros, Masbate',
    );
    assert.equal(permanentAddress(null, 'Bacolod', 'Brgy Bacolod, Milagros, Masbate'), 'Brgy Bacolod, Milagros, Masbate');
    // The municipality and province count only as whole segments.
    assert.equal(permanentAddress(null, 'Tawad', '3 Milagros St., Tawad'), '3 Milagros St., Tawad, Milagros, Masbate');
    assert.equal(permanentAddress(null, 'Tawad', 'Tawad, Milagros, Masbate'), 'Tawad, Milagros, Masbate');
    // "Purok 2" is not taken as contained in "Purok 21".
    assert.equal(
      permanentAddress('Purok 2', 'Bacolod', 'Purok 21, Bacolod, Milagros, Masbate'),
      'Purok 21, Bacolod, Milagros, Masbate, Purok 2',
    );
  });

  it('E2E1-20: a person without their own address takes the family address unless their record names another barangay', () => {
    const fam = 'Purok 2, Matanglad, Milagros, Masbate';
    const rec = (barangay: string | null, complete_address: string | null = null, sitio_purok: string | null = null) => ({
      barangay: barangay as string,
      complete_address,
      sitio_purok,
    });
    assert.equal(addressCell(true, rec('Matanglad'), fam, 'Matanglad'), fam, 'head without own address');
    assert.equal(addressCell(false, null, fam, 'Matanglad'), fam, 'unlinked member');
    assert.equal(addressCell(false, rec('matanglad'), fam, 'Matanglad'), fam, 'linked member, same barangay');
    assert.equal(addressCell(false, rec(''), fam, 'Matanglad'), fam, 'linked member, no barangay');
    assert.equal(addressCell(false, rec('Tawad'), fam, 'Matanglad'), null, 'linked member, different barangay: blank (QA note 1)');
    assert.equal(
      addressCell(false, rec('Tawad', '9 Luna St.'), fam, 'Matanglad'),
      '9 Luna St., Tawad, Milagros, Masbate',
      'own address wins',
    );
    assert.equal(
      addressCell(false, null, 'Matanglad, Milagros, Masbate', 'Matanglad'),
      'Matanglad, Milagros, Masbate',
      'barangay-only family value is shared (QA note 2)',
    );
    // QA on fe14a4a: members are compared against the barangay the family address was built from.
    const head = { barangay: 'Tawad', complete_address: null, sitio_purok: null };
    const fromHousehold = familyAddressOf(head, { complete_address: '5 Mabini St.', sitio_purok: 'Purok 3' }, 'Matanglad');
    assert.deepEqual(fromHousehold, { address: '5 Mabini St., Purok 3, Matanglad, Milagros, Masbate', barangay: 'Matanglad' });
    assert.equal(
      addressCell(false, rec('Matanglad'), fromHousehold.address, fromHousehold.barangay),
      fromHousehold.address,
      'same barangay as the address: shared',
    );
    assert.equal(
      addressCell(false, rec('Tawad'), fromHousehold.address, fromHousehold.barangay),
      null,
      'the barangay of the head is not what the address was built from',
    );
    assert.deepEqual(familyAddressOf({ barangay: 'Tawad', complete_address: '1 Rizal St.', sitio_purok: null }, null, 'Matanglad'), {
      address: '1 Rizal St., Tawad, Milagros, Masbate',
      barangay: 'Tawad',
    });
    assert.deepEqual(familyAddressOf(null, null, 'Matanglad'), { address: 'Matanglad, Milagros, Masbate', barangay: 'Matanglad' });
  });

  it('the template formula semantics match Excel, defects included (Q-25)', () => {
    assert.equal(datedif('2026-03-01', TODAY, 'm'), 8);
    assert.equal(datedif('2023-11-10', TODAY, 'y'), 2, 'one day short of 3');
    assert.equal(ageCell(null, TODAY), '');
    assert.equal(ageCell('2026-03-01', TODAY), '8 month(s)');
    assert.equal(ageCell('2020-01-01', TODAY), 6);
    // D-1a: a boy of 8 months is counted nowhere.
    assert.ok(Object.values(templateBands('2026-03-01', 'MALE', TODAY)).every((v) => v === '-'));
    // D-1b: a boy of 3 is counted twice.
    const three = templateBands('2023-06-01', 'MALE', TODAY);
    assert.equal(three.Y, 1);
    assert.equal(three.AA, 1);
    // D-1c: a girl of 2 is counted nowhere.
    assert.ok(Object.values(templateBands('2024-05-01', 'FEMALE', TODAY)).every((v) => v === '-'));
    // D-2: sex without a birth date counts as a senior.
    assert.equal(templateBands(null, 'FEMALE', TODAY).AJ, 1);
    assert.equal(templateBands(null, null, TODAY).AJ, '-');
    // 2 Jan 2027: somebody who prefers not to say is in no male or female column, with or without a birth date.
    for (const born of [null, '1990-01-01', '2024-05-01'])
      assert.ok(Object.values(templateBands(born, PREFER_NOT, TODAY)).every((v) => v === '-'));
    assert.equal(headerClass('2026-03-01', TODAY), 'toddler_7m_2y');
    assert.equal(headerClass('2024-05-01', TODAY), 'toddler_7m_2y');
    assert.equal(headerClass('2023-06-01', TODAY), 'preschool_3_5');
    assert.deepEqual(
      templateDifferences(
        [
          { H: '2026-03-01', K: 'MALE' },
          { H: '2023-06-01', K: 'MALE' },
          { H: '2024-05-01', K: 'FEMALE' },
          { H: null, K: 'FEMALE' },
          { H: null, K: null },
          { H: null, K: PREFER_NOT },
          { H: '2024-05-01', K: PREFER_NOT },
        ],
        TODAY,
      ),
      [
        { code: 'MALE_7_11_MONTHS_UNCOUNTED', people: 1 },
        { code: 'MALE_AGE_3_COUNTED_TWICE', people: 1 },
        { code: 'FEMALE_AGE_2_UNCOUNTED', people: 1 },
        { code: 'SEX_WITHOUT_BIRTHDATE_COUNTED_SENIOR', people: 1 },
      ],
    );
  });

  it('fills up to 30 people in place: every other part, header, tail and unused row is byte-identical', () => {
    const people = [synthetic(1), synthetic(2), { ...blank(), G: 'Daughter', K: 'FEMALE' as const }];
    const out = fillParts(template, people, { today: TODAY, partial: null });
    for (const [name, data] of template)
      if (name !== 'xl/worksheets/sheet1.xml') assert.ok(data.equals(out.get(name)!), `${name} unchanged`);
    const sheet = sheetOf(out);
    assert.equal(head(sheet), head(original));
    assert.equal(tail(sheet), tail(original));
    const a = rowsOf(original),
      b = rowsOf(sheet);
    assert.equal(b.size, a.size);
    for (const [r, xml] of a) {
      if (r >= 7 && r <= 9) {
        assert.equal(styles(b.get(r)!), styles(xml), `row ${r} styles`);
        assert.equal(formulas(b.get(r)!), formulas(xml), `row ${r} formulas`);
      } else if (r === 37) assert.equal(formulas(b.get(r)!), formulas(xml));
      else assert.equal(b.get(r), xml, `row ${r} untouched`);
    }
    const r7 = b.get(7)!;
    assert.match(cell(r7, 'C7'), /t="inlineStr"><is><t xml:space="preserve">Sample1<\/t>/);
    assert.match(cell(r7, 'H7'), /s="24"><v>\d+<\/v>/, 'date as a serial with the template date style');
    assert.match(cell(r7, 'K7'), /MALE/);
    assert.match(cell(r7, 'I7'), /<f t="shared" ref="I7:I36" ca="1" si="0">/, 'shared master kept with its range');
    assert.match(cell(r7, 'BD7'), /<v>52<\/v>/, 'template default "Please choose" kept');
    assert.match(cell(b.get(9)!, 'C9'), /^<c r="C9" s="14"\/>$/, 'unstructured member name stays blank');
    assert.match(
      cell(b.get(9)!, 'AJ9'),
      /t="str"><f t="shared" ca="1" si="14"\/><v>1<\/v>|><f t="shared" ca="1" si="14"\/><v>1<\/v>/,
      'D-2 cached as Excel computes it',
    );
  });

  it('extends past 30 rows by copying row 36 and moving the TOTAL row, merges, formats and drop-downs', () => {
    const people = Array.from({ length: 35 }, (_, i) => synthetic(i + 1));
    const out = fillParts(template, people, { today: TODAY, partial: null });
    const sheet = sheetOf(out),
      rows = rowsOf(sheet),
      orig = rowsOf(original);
    assert.match(sheet, /<dimension ref="A1:BH989"\/>/);
    for (let r = 37; r <= 41; r++) {
      assert.equal(styles(rows.get(r)!), styles(orig.get(36)!), `row ${r} copies row 36 styles`);
      assert.equal(formulas(rows.get(r)!), formulas(orig.get(36)!), `row ${r} copies row 36 formulas`);
    }
    const total = rows.get(42)!;
    assert.match(total, /<f ca="1">SUM\(W7:W41\)<\/f>/);
    assert.match(total, /<f>SUM\(B7:B41\)<\/f>/);
    assert.match(total, /<f>COUNTIF\(BB7:BB41,TRUE\)<\/f>/);
    assert.match(cell(total, 'I42'), /<v>53<\/v>/, 'TOTAL: label kept');
    assert.match(sheet, /<f t="shared" ref="I7:I41" ca="1" si="0">/);
    assert.equal(rows.get(989), orig.get(984)!.replace('r="984"', 'r="989"'), 'filler rows renumbered');
    const merges = [...sheet.matchAll(/<mergeCell ref="([^"]+)"/g)].map((m) => m[1]!);
    assert.equal(merges.length, 117);
    assert.match(sheet, /<mergeCells count="117">/);
    for (const r of [41, 42]) {
      assert.ok(merges.includes(`AK${r}:AL${r}`));
      assert.ok(merges.includes(`AQ${r}:AR${r}`));
    }
    assert.match(sheet, /<conditionalFormatting sqref="J7:J41 L7:M41 O7:AJ41">/);
    assert.match(sheet, /<conditionalFormatting sqref="J42 L42:M42 O42:AJ42">/);
    assert.match(sheet, /sqref="AQ7:AQ41"/);
    assert.match(sheet, /sqref="K7:K41"/);
    assert.equal(
      tail(sheet)
        .replace(/<mergeCells[\s\S]*?<\/mergeCells>/, '')
        .replace(/41/g, '36')
        .replace(/42/g, '37'),
      tail(original).replace(/<mergeCells[\s\S]*?<\/mergeCells>/, ''),
      'nothing else in the tail changes',
    );
    const chain = out.get('xl/calcChain.xml')!.toString('utf8');
    assert.equal([...chain.matchAll(/<c /g)].length, 478 + 5 * 15, '15 formula cells per data row: I and W-AJ');
    assert.match(chain, /<c r="BB42" i="1" l="1"\/>/);
    assert.match(chain, /<c r="Y41" i="1" s="1"\/>/);
  });

  it('marks a partial export only in the file properties, never in the sheet', () => {
    const out = fillParts(template, [synthetic(1)], { today: TODAY, partial: { withheld_families: 2 } });
    const custom = out.get('docProps/custom.xml')!.toString('utf8');
    assert.match(custom, /name="SakunaExportPartial"><vt:lpwstr>true<\/vt:lpwstr>/);
    assert.match(custom, /name="SakunaExportWithheldFamilies"><vt:i4>2<\/vt:i4>/);
    assert.ok(!sheetOf(out).includes('PARTIAL'));
    assert.equal(sheetOf(out), sheetOf(fillParts(template, [synthetic(1)], { today: TODAY, partial: null })));
  });

  describe('routes', () => {
    let app: FastifyInstance;
    beforeEach(async () => {
      app = await buildDemoApp();
    });
    afterEach(() => app.close());

    it('E2E1-20: members without an address of their own share the family address; none stored means blank', async () => {
      const f = await normalArrivalFixture(app);
      await f.arrive(f.memberIds);
      await f.grantOps(['View', 'Register evacuees', 'Manage evacuation', 'View evacuee needs', 'Export reports']);
      const exporter = await f.login('viewer@milagros-admin.test');
      const family = await app.deps.store.repo(C.families).require(f.familyId);
      const heads = app.deps.store.repo(C.individuals);
      const columnV = async () => {
        const r = await app.inject({ method: 'GET', url: `/api/v1/staff/evacuee-profiling/centres/${f.id}/export`, headers: exporter });
        assert.equal(r.statusCode, 200, r.body);
        const rows = rowsOf(unzip(r.rawPayload).get('xl/worksheets/sheet1.xml')!.toString('utf8'));
        return [7, 8, 9].map((n) => /<t xml:space="preserve">([^<]*)<\/t>/.exec(cell(rows.get(n)!, `V${n}`))?.[1] ?? null);
      };
      let head = await heads.require(family.head_individual_id);
      await heads.update(
        head.id,
        { sitio_purok: 'Purok 2', complete_address: '123 Rizal St. (SYNTHETIC), Purok 2, Barangay Matanglad, Milagros, Masbate' },
        head.version,
      );
      const shared = await columnV();
      assert.equal(shared[0], '123 Rizal St. (SYNTHETIC), Purok 2, Barangay Matanglad, Milagros, Masbate');
      assert.deepEqual(shared.slice(1), [shared[0], shared[0]], 'one family reads one way');
      // No stored address anywhere (head or household form): members are blank, never built from the barangay alone.
      head = await heads.require(family.head_individual_id);
      await heads.update(head.id, { sitio_purok: null, complete_address: null }, head.version);
      const hh = await app.deps.store.repo(C.households).require(family.household_id);
      await app.deps.store
        .repo(C.households)
        .update(hh.id, { info: { ...hh.info, complete_address: null, sitio_purok: null } }, hh.version);
      // Nothing stored but the household's barangay: head and members show the same barangay-only value (QA note 2).
      const bare = await columnV();
      assert.equal(bare[0], 'Matanglad, Milagros, Masbate');
      assert.deepEqual(bare.slice(1), [bare[0], bare[0]]);
    });

    it('live tests FI-25 and D10.5: people added at the desk have their names, and a person with no sex on record says so', async () => {
      const f = await normalArrivalFixture(app);
      await f.arrive(f.memberIds);
      await f.grantOps(['View', 'Register evacuees', 'Manage evacuation', 'View evacuee needs', 'Export reports']);
      const exporter = await f.login('viewer@milagros-admin.test');
      const members = app.deps.store.repo(C.familyMembers);
      const [first, second] = (await members.find({ where: { family_id: f.familyId } })).sort((a, b) => a.position - b.position);
      await members.update(first!.id, { full_name: 'Juan Miguel R. dela Cruz Jr.', birthdate: '2010-05-01', sex: null }, first!.version);
      await members.update(second!.id, { full_name: 'Marites', sex: 'Female' }, second!.version);
      const file = await app.inject({ method: 'GET', url: `/api/v1/staff/evacuee-profiling/centres/${f.id}/export`, headers: exporter });
      assert.equal(file.statusCode, 200, file.body);
      const rows = rowsOf(unzip(file.rawPayload).get('xl/worksheets/sheet1.xml')!.toString('utf8'));
      const read = (n: number) =>
        ['C', 'D', 'E', 'F', 'K'].map((col) => /<t xml:space="preserve">([^<]*)<\/t>/.exec(cell(rows.get(n)!, col + n))?.[1] ?? null);
      assert.ok(read(7)[0] && read(7)[1], 'the head is named, as before');
      assert.deepEqual(read(8), ['dela Cruz', 'Juan Miguel', 'R', 'Jr.', 'NOT RECORDED']);
      assert.deepEqual(read(9), [null, 'Marites', null, null, 'FEMALE'], 'one word is the first name');
      const summary = (await f.call('GET', `/staff/evacuee-profiling/centres/${f.id}/summary`, exporter)).json();
      assert.equal(summary.names_split, 1);
      assert.equal(summary.data_gaps.member_name_unplaced, 1);
      // Their birthday is known, so only the missing sex keeps them out of the age and sex groups.
      assert.equal(summary.distribution.not_classified.unknown_sex, 1);
      assert.equal(summary.data_gaps.missing_sex, 1);
      const { not_classified, ...groups } = summary.distribution as Record<string, Record<string, number>>;
      const counted = Object.values(groups).reduce((n, g) => n + g.male! + g.female!, 0);
      assert.equal(counted + not_classified!.unknown_birthdate! + 1, summary.people, 'everyone is in one place only');
      assert.equal(not_classified!.prefer_not_to_say, 0);

      // 2 Jan 2027: "Prefer not to say" is an answer. The file says it, no male or female column counts the person, and nothing is missing.
      await members.update(first!.id, { sex: 'Prefer not', is_pwd: true });
      const again = await app.inject({ method: 'GET', url: `/api/v1/staff/evacuee-profiling/centres/${f.id}/export`, headers: exporter });
      const row8 = rowsOf(unzip(again.rawPayload).get('xl/worksheets/sheet1.xml')!.toString('utf8')).get(8)!;
      assert.match(cell(row8, 'K8'), />PREFER NOT TO SAY</);
      for (const col of ['AE', 'AF', 'AO', 'AP']) assert.doesNotMatch(cell(row8, `${col}8`), /<v>1<\/v>/, col);
      const then = (await f.call('GET', `/staff/evacuee-profiling/centres/${f.id}/summary`, exporter)).json();
      assert.deepEqual(then.distribution, {
        ...summary.distribution,
        not_classified: { ...not_classified, unknown_sex: 1, prefer_not_to_say: 1 },
      });
      assert.deepEqual([then.data_gaps.missing_sex, then.data_gaps.flags_without_sex], [0, 1]);
    });

    it('exports the people present, gated, audited, and refused attempts are audited too', async () => {
      const f = await normalArrivalFixture(app);
      await f.arrive();
      const url = `/staff/evacuee-profiling/centres/${f.id}`;
      // The fixture operator has View evacuee needs but no Export reports: the summary works, the export is refused.
      let r = await f.call('GET', `${url}/summary`, f.operator);
      assert.equal(r.statusCode, 200, r.body);
      const s = r.json();
      assert.equal(s.people, 1);
      assert.deepEqual(s.export.reasons, ['EXPORT_NOT_GRANTED']);
      const stay0 = (await app.deps.store.repo(C.evacuationMembers).find({ where: { aggregate_id: f.aggregateId, state: 'present' } }))[0]!;
      assert.deepEqual(
        s.rooms.map((x: { room_id: string; people: number }) => [x.room_id, x.people]),
        [[stay0.room_id, 1]],
        'rooms carry room_id for the room choice',
      );
      const byRoom = await f.call('GET', `${url}/summary?room_id=${stay0.room_id}`, f.operator);
      assert.equal(byRoom.json().people, 1);
      assert.ok(Array.isArray(s.template_differences) && s.template_differences.length === 4);
      r = await f.call('GET', `${url}/export`, f.operator);
      assert.equal(r.statusCode, 403);
      assert.equal(r.json().error.code, 'EXPORT_NOT_GRANTED');
      const refused = await app.deps.store
        .repo(C.auditLog)
        .find({ where: { action: 'evacuee_profiling.export_refused', entity_id: f.id } });
      assert.deepEqual(
        refused.map((a) => a.after),
        [{ code: 'EXPORT_NOT_GRANTED' }],
      );
      // Synthetic grant in this throwaway backend only (Q-17 / Q-01): Export reports on Evacuee monitoring.
      await f.grantOps(['View', 'Register evacuees', 'Manage evacuation', 'View evacuee needs', 'Export reports']);
      const exporter = await f.login('viewer@milagros-admin.test');
      r = await f.call('GET', `/staff/evacuee-profiling/centres`, exporter);
      assert.equal(r.statusCode, 200, r.body);
      assert.ok(r.json().items.some((c: { centre_id: string; can_export: boolean }) => c.centre_id === f.id && c.can_export));
      r = await app.inject({ method: 'GET', url: `/api/v1${url}/export`, headers: exporter });
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(r.headers['x-export-rows'], '1');
      assert.equal(r.headers['x-export-families'], '1');
      assert.equal(r.headers['x-export-partial'], 'false');
      assert.match(String(r.headers['content-disposition']), /filename="milagros-pre-disaster-profile-[a-z0-9-]+-\d{4}-\d{2}-\d{2}\.xlsx"/);
      const parts = unzip(r.rawPayload);
      const sheet = parts.get('xl/worksheets/sheet1.xml')!.toString('utf8');
      assert.equal(head(sheet), head(original));
      assert.equal(tail(sheet), tail(original));
      const row7 = rowsOf(sheet).get(7)!;
      assert.match(cell(row7, 'G7'), /Head/);
      assert.match(cell(row7, 'A7'), /SYNTHETIC|Sample|sample|Synthetic|\//);
      for (const [name, data] of template)
        if (name !== 'xl/worksheets/sheet1.xml') assert.ok(data.equals(parts.get(name)!), `${name} unchanged`);
      const audit = await app.deps.store.repo(C.auditLog).find({ where: { action: 'evacuee_profiling.export', entity_id: f.id } });
      assert.equal(audit.length, 1);
      assert.equal((audit[0]!.after as { people: number }).people, 1);
      assert.equal((audit[0]!.after as { template_sha256: string }).template_sha256, TEMPLATE_SHA256);
      assert.ok(!JSON.stringify(audit[0]!.after).includes('Perlita'), 'no personal values in the audit');
      // A family present here but outside the exporter's evacuation office: refused unless a partial export is
      // confirmed, and then marked in the filename and the file properties only. (Synthetic index rows only.)
      const otherOffice = (await app.deps.store.repo(C.offices).find({})).find((o) => o.id !== f.office.id)!;
      const own = await app.deps.store.repo(C.evacuationFamilies).require(f.aggregateId);
      const ghost = await app.deps.store.repo(C.evacuationFamilies).insert({
        ...structuredClone(own),
        id: undefined,
        family_id: randomUUID(),
        office_id: otherOffice.id,
        state: { stays: [], transfers: [] },
      } as never);
      const stay = (await app.deps.store.repo(C.evacuationMembers).find({ where: { aggregate_id: f.aggregateId } }))[0]!;
      await app.deps.store.repo(C.evacuationMembers).insert({
        member_id: randomUUID(),
        identity_key: `member:${randomUUID()}`,
        aggregate_id: ghost.id,
        family_id: ghost.family_id,
        state: 'present',
        centre_id: f.id,
        room_id: stay.room_id,
      });
      // The picker counts only the families in the caller's scope (QA m4): the other office's family is not counted.
      const picker = (await f.call('GET', '/staff/evacuee-profiling/centres', exporter))
        .json()
        .items.find((c: { centre_id: string }) => c.centre_id === f.id);
      assert.equal(picker.present_families, 1);
      assert.equal(
        picker.present_people,
        (await app.deps.store.repo(C.evacuationMembers).find({ where: { aggregate_id: f.aggregateId, state: 'present' } })).length,
      );
      const superAdmin = await f.call('GET', '/staff/evacuee-profiling/centres', f.sa);
      assert.equal(
        superAdmin.json().items.find((c: { centre_id: string }) => c.centre_id === f.id).present_families,
        2,
        'an unrestricted caller sees both',
      );
      r = await f.call('GET', `${url}/export`, exporter);
      assert.equal(r.statusCode, 409, r.body);
      assert.equal(r.json().error.code, 'PROFILING_SCOPE_INCOMPLETE');
      assert.deepEqual(r.json().error.details, { withheld_families: 1, withheld_people: 1 });
      const s2 = (await f.call('GET', `${url}/summary`, exporter)).json();
      assert.equal(s2.withheld_families, 1);
      assert.equal(s2.export.needs_partial_confirmation, true);
      r = await app.inject({ method: 'GET', url: `/api/v1${url}/export?accept_partial=true`, headers: exporter });
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(r.headers['x-export-partial'], 'true');
      assert.equal(r.headers['x-export-rows'], '1');
      assert.match(String(r.headers['content-disposition']), /-partial-\d{4}-\d{2}-\d{2}\.xlsx"/);
      const pparts = unzip(r.rawPayload);
      assert.match(pparts.get('docProps/custom.xml')!.toString('utf8'), /SakunaExportPartial/);
      assert.ok(!pparts.get('xl/worksheets/sheet1.xml')!.toString('utf8').includes('PARTIAL'), 'the sheet is never marked');
      const refusedPartial = await app.deps.store
        .repo(C.auditLog)
        .find({ where: { action: 'evacuee_profiling.export_refused', entity_id: f.id } });
      assert.ok(refusedPartial.some((a) => (a.after as { code: string }).code === 'PROFILING_SCOPE_INCOMPLETE'));
      const partialAudit = (
        await app.deps.store.repo(C.auditLog).find({ where: { action: 'evacuee_profiling.export', entity_id: f.id } })
      ).at(-1)!;
      assert.equal((partialAudit.after as { partial: boolean }).partial, true);
      // A staff member without the needs field: refused.
      await f.grantOps(['View', 'Register evacuees', 'Manage evacuation', 'Export reports']);
      const noNeeds = await f.login('viewer@milagros-admin.test');
      r = await f.call('GET', `${url}/export`, noNeeds);
      assert.equal(r.json().error.code, 'NEEDS_FIELD_REQUIRED');
    });

    // Edge check X2 (25 Dec 2026): a family that moved to a barangay the person doesn't cover was still named in the file.
    it('leaves out a family that now lives in a barangay the person does not cover', async () => {
      const f = await normalArrivalFixture(app);
      await f.arrive();
      const { store } = app.deps;
      const url = `/staff/evacuee-profiling/centres/${f.id}`;
      const aggregate = await store.repo(C.evacuationFamilies).require(f.aggregateId);
      const centre = await store.repo(C.evacuationCentres).require(f.id);
      const barangays = await store.repo(C.barangays).find({});
      const registeredIn = barangays.find((b) => b.id === aggregate.barangay_id)!.name;
      const mine = [...new Set([centre.barangay, registeredIn])];
      const elsewhere = barangays.find((b) => !mine.includes(b.name))!;
      await f.grantOps(['View', 'Register evacuees', 'Manage evacuation', 'View evacuee needs', 'Export reports'], mine);
      const exporter = await f.login('viewer@milagros-admin.test');
      const listed = async () =>
        (await f.call('GET', '/staff/evacuee-profiling/centres', exporter))
          .json()
          .items.some((c: { centre_id: string }) => c.centre_id === f.id);
      const file = (query = '') => app.inject({ method: 'GET', url: `/api/v1${url}/export${query}`, headers: exporter });
      let r = await file();
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(r.headers['x-export-families'], '1', 'while the family lives in a barangay they cover, it is in the file');
      assert.equal(await listed(), true);
      await store.repo(C.families).update(aggregate.family_id, { barangay: elsewhere.name, barangay_id: elsewhere.id });
      const summary = (await f.call('GET', `${url}/summary`, exporter)).json();
      assert.deepEqual([summary.people, summary.withheld_families, summary.withheld_people], [0, 1, 1]);
      for (const query of ['', '?accept_partial=true']) {
        r = await file(query);
        assert.equal(r.statusCode, 409, r.body);
        assert.equal(r.json().error.code, 'PROFILING_EMPTY');
      }
      assert.equal(await listed(), false, 'and the center is not offered for a family they may not see');
      const whole = (await f.call('GET', `${url}/summary`, f.sa)).json();
      assert.deepEqual([whole.people, whole.withheld_families], [1, 0], 'staff who cover the whole municipality still see it');
    });
  });
});
