// Standards batch 3 (owner, 6 Dec 2026): wording in text people read.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { NOT_RECORDED, aRecord, americanWords, optionLabel, recordNoun } from '../../src/lib/display-words.ts';
import { ACTION_LABELS, SUB_DISPLAY, itemLabel, tabLabel } from '../../src/modules/access/section-permissions.ts';

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
/** Every literal AppError message in src (as test/unit/plain-copy.test.ts reads them), backticked keys and paths left out. */
function messages() {
  const out: Array<{ where: string; text: string }> = [];
  for (const f of files(new URL('../../src', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
    const src = readFileSync(f, 'utf8');
    const re = /AppError\(\s*(\d{3})\s*,\s*'[A-Z0-9_]+'\s*,\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`)/g;
    for (const m of src.matchAll(re)) {
      const text = (m[2] ?? m[3] ?? m[4] ?? '')
        .replace(/\$\{[^}]*\}/g, 'X')
        .replace(/\\`[^`]*\\`/g, 'X')
        .replace(/`[^`]*`/g, 'X')
        .replace(/\/[\w/{}:.-]+/g, 'X');
      out.push({ where: `${f.split(/[\\/]src[\\/]/)[1]}:${src.slice(0, m.index).split('\n').length}`, text });
    }
  }
  return out;
}

describe('wording (standards batch 3)', () => {
  it('no error message says "citizen" (senior citizen aside) or uses British spelling', () => {
    const all = messages();
    assert.ok(all.length > 1000, `found ${all.length} messages`);
    const british =
      /\b(centres?|programmes?|catalogues?|acknowledgements?|labelled|organis\w*|colours?|behaviours?|enrolment|licence|authoris\w*|recognis\w*|normalis\w*)\b/i;
    const citizen = /(?<!senior )\bcitizens?\b/i;
    const bad = all.filter((m) => british.test(m.text) || citizen.test(m.text));
    assert.deepEqual(
      bad.map((m) => `${m.where} ${m.text}`),
      [],
    );
  });

  it('option labels read in sentence case, keeping acronyms and proper nouns', () => {
    assert.equal(optionLabel('Solo Parent'), 'Solo parent');
    assert.equal(optionLabel('High School'), 'High school');
    assert.equal(optionLabel('Person with Disability (PWD)'), 'Person with disability (PWD)');
    assert.equal(optionLabel('4Ps Beneficiary'), '4Ps beneficiary');
    assert.equal(optionLabel('Registered Voter'), 'Registered voter');
    assert.equal(optionLabel('Senior Citizen'), 'Senior citizen');
    assert.equal(optionLabel('Rent-Free with Consent'), 'Rent-free with consent');
    assert.equal(optionLabel('Water-Sealed (Own Use)'), 'Water-sealed (own use)');
    assert.equal(optionLabel('Grid-Connected (Meralco/Coop)'), 'Grid-connected (Meralco/coop)');
    assert.equal(optionLabel('RSBSA Farmer'), 'RSBSA farmer');
    // A real option "None" is a value, not a missing one; an empty value stays empty.
    assert.equal(optionLabel('None'), 'None');
    assert.equal(optionLabel(null), '');
    assert.equal(NOT_RECORDED, 'Not recorded');
  });

  it('labels made from keys use American spelling', () => {
    assert.equal(americanWords('Open centres'), 'Open centers');
    assert.equal(americanWords('Centre profiles'), 'Center profiles');
    assert.equal(americanWords('no programme budget'), 'no program budget');
    assert.equal(americanWords('Payments'), 'Payments');
  });

  it('a Tulong record is an application, a Dokyu record a request', () => {
    assert.equal(recordNoun('tulong'), 'application');
    assert.equal(recordNoun('dokyu'), 'request');
    assert.equal(aRecord('tulong'), 'An application');
    assert.equal(aRecord('dokyu'), 'A request');
  });

  it('access keys stay; staff see display names', () => {
    assert.equal(tabLabel('digital-id'), 'Resident ID');
    assert.equal(tabLabel('dokyu'), 'Dokyu');
    assert.equal(itemLabel('Milagros Resident ID'), 'Resident ID');
    assert.equal(itemLabel('Evacuation centres'), 'Evacuation centers');
    assert.equal(itemLabel('Centre configuration'), 'Center configuration');
    assert.equal(SUB_DISPLAY['services-catalogue'], 'Services catalog');
    assert.equal(ACTION_LABELS['Manage relief catalogue'], 'Manage relief catalog');
    for (const label of [...Object.values(SUB_DISPLAY), ...Object.values(ACTION_LABELS)])
      assert.doesNotMatch(label, /centre|catalogue|programme/i);
  });
});
