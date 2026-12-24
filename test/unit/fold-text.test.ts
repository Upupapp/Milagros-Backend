import assert from 'node:assert/strict';
import { it } from 'node:test';
import { foldText } from '../../src/lib/fold-text.ts';

it('compares text without accents, capitals or extra spaces', () => {
  assert.equal(foldText('  Sitio   Santo NIÑO '), 'sitio santo nino');
  // The same letter typed as one character or as a letter and a separate mark.
  assert.equal(foldText('Peña'), foldText('Pen\u0303a'));
  assert.equal(foldText('MM-IR-2026-0004'), 'mm-ir-2026-0004');
  assert.equal(foldText(''), '');
});
