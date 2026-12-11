import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { displayName, fullName, sortedName, upperName } from '../../src/lib/format-name.ts';

// Standards batch 2 (owner, 6 Dec 2026): people's names in text people read. Sample names only.
const juan = { first_name: 'Juan', middle_name: 'Pedro', last_name: 'Dela Cruz', suffix: 'Jr.' };

describe('format-name', () => {
  it('builds the three forms from the parts', () => {
    assert.equal(displayName(juan), 'Juan P. Dela Cruz Jr.');
    assert.equal(fullName(juan), 'Juan Pedro Dela Cruz Jr.');
    assert.equal(sortedName(juan), 'Dela Cruz, Juan Pedro Jr.');
    assert.equal(upperName(juan), 'JUAN PEDRO DELA CRUZ JR.');
  });
  it('skips missing parts, with no double spaces and no stray comma', () => {
    const plain = { first_name: 'Ana', middle_name: null, last_name: 'Reyes', suffix: null };
    assert.equal(displayName(plain), 'Ana Reyes');
    assert.equal(fullName(plain), 'Ana Reyes');
    assert.equal(sortedName(plain), 'Reyes, Ana');
    assert.equal(displayName({ first_name: ' Ana ', middle_name: '  ', last_name: 'Reyes', suffix: '' }), 'Ana Reyes');
    assert.equal(sortedName({ first_name: '', last_name: 'Reyes' }), 'Reyes');
    assert.equal(sortedName({ first_name: 'Ana', last_name: '' }), 'Ana');
    assert.equal(sortedName({ last_name: 'Reyes', suffix: 'III' }), 'Reyes, III');
    assert.equal(fullName({}), '');
  });
  it('shortens the middle name to its initial, written as a capital with one dot', () => {
    assert.equal(displayName({ first_name: 'Ana', middle_name: 'M.', last_name: 'Reyes' }), 'Ana M. Reyes');
    assert.equal(displayName({ first_name: 'Ana', middle_name: 'm', last_name: 'Reyes' }), 'Ana M. Reyes');
    assert.equal(displayName({ first_name: 'Ana', middle_name: 'dela Paz', last_name: 'Reyes' }), 'Ana D. Reyes');
    assert.equal(displayName({ first_name: 'Ana', middle_name: 'Ñoño', last_name: 'Reyes' }), 'Ana Ñ. Reyes');
  });
  it('keeps the case it was given', () => {
    const lower = { first_name: 'Juan', middle_name: null, last_name: 'dela Cruz', suffix: null };
    assert.equal(fullName(lower), 'Juan dela Cruz');
    assert.equal(sortedName(lower), 'dela Cruz, Juan');
  });
  it('shows a name with no parts as it is', () => {
    for (const f of [displayName, fullName, sortedName]) {
      assert.equal(f('Sample Resident 04'), 'Sample Resident 04');
      assert.equal(f('Brgy. Tawad Staff 1'), 'Brgy. Tawad Staff 1');
      assert.equal(f(null), '');
      assert.equal(f(undefined), '');
    }
    assert.equal(upperName('Sample Resident 04'), 'SAMPLE RESIDENT 04');
  });
});
