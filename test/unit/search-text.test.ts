import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type Entry,
  alternatives,
  didYouMean,
  distance,
  highlight,
  index,
  normalize,
  search,
  tokens,
  wordScore,
} from '../../src/modules/reports/search-text.ts';

// Ported from the Admin Portal's src/app/core/search.spec.ts (Jasmine expect → node:assert).

const e = (type: Entry['type'], title: string, text = '', subtitle = ''): Entry => ({
  type,
  title,
  subtitle,
  text,
  icon: 'doc',
  link: ['/'],
});
const IDX = index([
  e('page', 'Request queue', 'Every document request from the app', 'Services › Dokyu'),
  e('page', 'Fees', 'What each service costs', 'Services › Dokyu'),
  e('record', 'Barangay Clearance', 'DOK-2026-1188 Sample Resident 04 Bacolod Under Review', 'Dokyu › Request queue'),
  e('record', 'Medical AICS', 'TUL-2026-0231 Sample Resident 04 Poblacion East Under Review', 'Tulong › Applications'),
  e('record', 'Burial AICS', 'TUL-2026-0236 Sample Resident 08 Tawad Pending Review', 'Tulong › Applications'),
  e('barangay', 'Brgy. Moises R. Espinosa', '1,049 people'),
  e('person', 'MSWDO Staff 2', 'Office staff Tawad Bacolod'),
  e('service', 'Senior Citizen ID', 'Dokyu IDs'),
]);
const titles = (q: string) => search(IDX, q).map((h) => h.title);

describe('search text matching', () => {
  it('ignores case, accents and punctuation', () => {
    assert.equal(normalize('Brgy. Peñafrancia — DOK-2026-1188'), 'brgy penafrancia dok 2026 1188');
    assert.deepEqual(tokens('  Tawad,  bacolod '), ['tawad', 'bacolod']);
  });

  it('finds a reference however it is typed', () => {
    for (const q of ['DOK-2026-1188', 'dok 2026 1188', 'dok 1188', '1188']) assert.equal(titles(q)[0], 'Barangay Clearance', q);
  });

  it('needs every word to match', () => {
    assert.deepEqual(titles('aics tawad'), ['Burial AICS']);
    assert.deepEqual(titles('aics nowhere'), []);
  });

  it('forgives a slip in longer words, but not in short ones or numbers', () => {
    assert.ok(titles('clearnace').includes('Barangay Clearance')); // two letters swapped
    assert.ok(titles('medcal').includes('Medical AICS')); // a letter missing
    assert.ok(titles('espinoza').includes('Brgy. Moises R. Espinosa'));
    assert.equal(distance('tawad', 'tawid', 1), 1);
    assert.equal(wordScore('1189', ['1188']), 0);
    assert.equal(wordScore('fes', ['fees']), 0);
  });

  it('understands Filipino and English words for the same thing', () => {
    assert.ok(alternatives('ayuda').includes('tulong'));
    assert.ok(titles('documents').includes('Request queue')); // dokyu
    assert.ok(titles('funeral').includes('Burial AICS'));
    assert.ok(titles('elderly').includes('Senior Citizen ID'));
    assert.ok(titles('staff').includes('MSWDO Staff 2'));
  });

  it('ranks a title match above a match in the details, and pages first', () => {
    assert.equal(titles('fees')[0], 'Fees');
    assert.equal(titles('request')[0], 'Request queue');
    assert.deepEqual(titles('tawad').sort(), ['Burial AICS', 'MSWDO Staff 2']);
  });

  it('suggests a close spelling when nothing matches', () => {
    assert.ok(titles('clearense').includes('Barangay Clearance')); // close enough to match outright
    assert.deepEqual(titles('boreal'), []); // two slips in a six-letter word is too far
    assert.equal(didYouMean(IDX, 'boreal'), 'burial');
    assert.equal(didYouMean(IDX, 'fees'), '');
  });

  it('marks the matching parts for highlighting', () => {
    assert.deepEqual(highlight('Barangay Clearance', 'clear'), [
      { text: 'Barangay ', hit: false },
      { text: 'Clear', hit: true },
      { text: 'ance', hit: false },
    ]);
    assert.deepEqual(highlight('No match', ''), [{ text: 'No match', hit: false }]);
  });
});
