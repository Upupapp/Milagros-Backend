import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasWords } from '../../src/lib/fold-text.ts';

test('a person is found by any of their names, in any order, without accents or commas', () => {
  const name = 'Keith Santiago Rosero Jr';
  for (const typed of ['Keith Rosero', 'rosero keith', 'Rosero, Keith', 'Keith Rosero Jr.', 'santi', '  KEITH  ', 'eith San'])
    assert.equal(hasWords(name, typed), true, typed);
  for (const typed of ['Keith Santos', 'Keith Rosario', 'Keith Rosero Sr']) assert.equal(hasWords(name, typed), false, typed);
  assert.equal(hasWords('Niño Peña', 'nino pena'), true);
  assert.equal(hasWords(null, 'a'), false);
});
