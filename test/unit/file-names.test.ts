import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { exportFileName, fileSlug, templateFileName } from '../../src/lib/file-names.ts';

describe('export file names (standards batch 4)', () => {
  it('milagros-<what>[-<barangay>]-<YYYY-MM-DD>.<ext>, lowercase with hyphens, the Manila day', () => {
    // 7 Dec 2026, 4:30 PM UTC is 8 Dec in Manila.
    const now = new Date('2026-12-07T16:30:00.000Z');
    assert.equal(exportFileName('residents', 'csv', { barangay: 'Tawad', date: now }), 'milagros-residents-tawad-2026-12-08.csv');
    assert.equal(exportFileName('residents', 'csv', { date: now }), 'milagros-residents-2026-12-08.csv');
    assert.equal(
      exportFileName('problem_reports', 'csv', { barangay: null, date: '2026-11-20' }),
      'milagros-problem-reports-2026-11-20.csv',
    );
    assert.equal(
      exportFileName('sitrep-3-Typhoon Kristine (2026)', 'pdf', { date: '2026-11-20T10:00:00.000Z' }),
      'milagros-sitrep-3-typhoon-kristine-2026-2026-11-20.pdf',
    );
    assert.equal(
      exportFileName('DOK-2026-0014', 'pdf', { date: '2026-12-05' }),
      'milagros-dok-2026-0014-2026-12-05.pdf',
      'the whole number',
    );
  });

  it('barangay slugs keep every word and drop accents', () => {
    assert.equal(fileSlug('Moises R. Espinosa'), 'moises-r-espinosa');
    assert.equal(fileSlug('Peñafrancia'), 'penafrancia');
    assert.equal(fileSlug('  --  '), '');
  });

  it('templates have no date', () => {
    assert.equal(templateFileName('centers', 'csv'), 'milagros-centers-template.csv');
    assert.equal(templateFileName('tulong_history', 'xlsx'), 'milagros-tulong-history-template.xlsx');
  });
});
