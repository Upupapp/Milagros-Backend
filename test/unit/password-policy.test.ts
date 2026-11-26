import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NewPassword, passwordProblem } from '../../src/lib/password-policy.ts';

describe('citizen password rule (src/lib/password-policy.ts)', () => {
  it('passes a password with all five, and names each one missing', () => {
    assert.equal(passwordProblem('Sample-Pass1'), null);
    assert.equal(passwordProblem('Sa-Pas1'), 'Password needs at least 8 characters');
    assert.equal(passwordProblem('sample-pass1'), 'Password needs an uppercase letter');
    assert.equal(passwordProblem('SAMPLE-PASS1'), 'Password needs a lowercase letter');
    assert.equal(passwordProblem('Sample-Passx'), 'Password needs a number');
    assert.equal(passwordProblem('SamplePass12'), 'Password needs a special character such as ! or - (a space does not count)');
    assert.equal(
      passwordProblem('ab'),
      'Password needs at least 8 characters, an uppercase letter, a number and a special character such as ! or - (a space does not count)',
    );
  });

  it('white space, combining marks and invisible characters are not special', () => {
    for (const pw of ['Sample Pass1', 'Sample\u00a0Pass1', 'Sample\nPass1', 'Sample\u200dPass1', 'Sample\u0000Pass1', 'Sample\u0301Pass1'])
      assert.equal(passwordProblem(pw), 'Password needs a special character such as ! or - (a space does not count)', JSON.stringify(pw));
  });

  it('counts characters, not UTF-16 units: an emoji is one character and is special', () => {
    assert.equal(passwordProblem('Ab1😀😀😀😀😀'), null);
    assert.equal('Ab1😀😀😀😀'.length, 11, 'eleven UTF-16 units');
    assert.equal(passwordProblem('Ab1😀😀😀😀'), 'Password needs at least 8 characters', 'but seven characters');
  });

  it('the schema reports one issue at the field itself and keeps the 128 maximum', () => {
    const bad = NewPassword.safeParse('sample-pass1');
    assert.equal(bad.success, false);
    assert.deepEqual(
      bad.error!.issues.map((i) => [i.path, i.message]),
      [[[], 'Password needs an uppercase letter']],
    );
    assert.equal(NewPassword.safeParse(`Aa1-${'x'.repeat(124)}`).success, true);
    assert.equal(NewPassword.safeParse(`Aa1-${'x'.repeat(125)}`).success, false);
  });
});
