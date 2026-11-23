// QA9-01: every message a person can read is plain, and the instruction-bearing ones keep their meaning.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BANNED, plainMessage } from '../../src/lib/plain-copy.ts';

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
/** Every literal AppError message in src, with its status: `${…}` parts become "X". */
function messages() {
  const out: Array<{ where: string; status: number; text: string }> = [];
  for (const f of files(new URL('../../src', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
    const src = readFileSync(f, 'utf8');
    const re = /AppError\(\s*(\d{3})\s*,\s*'[A-Z0-9_]+'\s*,\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`)/g;
    for (const m of src.matchAll(re)) {
      const text = (m[2] ?? m[3] ?? m[4] ?? '').replace(/\$\{[^}]*\}/g, 'X');
      out.push({ where: `${f.split(/[\\/]src[\\/]/)[1]}:${src.slice(0, m.index).split('\n').length}`, status: Number(m[1]), text });
    }
  }
  return out;
}

describe('plain messages (QA9-01)', () => {
  it('no message a person reads has developer words, raw keys or a (CODE)', () => {
    const all = messages();
    assert.ok(all.length > 1000, `found ${all.length} messages`);
    const bad = all.map((m) => ({ ...m, read: plainMessage(m.status, m.text) })).filter((m) => BANNED.test(m.read));
    assert.deepEqual(
      bad.map((m) => `${m.where} ${m.read}`),
      [],
    );
  });

  it('the filter never replaces a message; it only drops internal tags', () => {
    assert.equal(
      plainMessage(403, 'Exporting advisories needs Export reports on Advisories & alerts (Q-17)'),
      'Exporting advisories needs Export reports on Advisories & alerts',
    );
    assert.equal(plainMessage(403, 'Finish registration first (POST /api/v1/citizen/register)'), 'Finish registration first');
    assert.equal(plainMessage(400, 'Choose how to pay: GCash, Maya, Onsite'), 'Choose how to pay: GCash, Maya, Onsite');
    // A file extension keeps the space before it (imports QA, 23 Nov 2026: “save it as.xlsx or.csv”).
    assert.equal(
      plainMessage(400, 'Open it in Excel, save it as .xlsx or .csv, and try again.'),
      'Open it in Excel, save it as .xlsx or .csv, and try again.',
    );
    assert.equal(plainMessage(400, 'Finish registration first (POST /api/v1/citizen/register) .'), 'Finish registration first.');
  });

  it("QA's instruction-bearing messages keep their instruction", () => {
    const read = (needle: RegExp) =>
      messages()
        .filter((m) => needle.test(m.text))
        .map((m) => plainMessage(m.status, m.text));
    assert.ok(
      read(/different reviewer with Close permission must approve/).some((t) => /You can't approve your own/.test(t)),
      'INDEPENDENT_CLOSURE_REVIEW_REQUIRED',
    );
    assert.ok(read(/QR code belongs to a different family/).length, 'EVAC_QR_WRONG_FAMILY');
    assert.ok(
      read(/capacity would be counted twice/).some((t) => /Choose teams that do not share members/.test(t)),
      'OVERLAPPING_TEAM_ROSTER',
    );
    assert.ok(
      read(/The end time is in the past/).some((t) => /Choose a later time/.test(t)),
      'expires_at in the past',
    );
    assert.ok(read(/stock figures do not add up/).length, 'RELIEF_EXECUTION_NOT_AVAILABLE');
    for (const t of messages().map((m) => plainMessage(m.status, m.text))) assert.notEqual(t, 'Your access does not include this.');
  });
});
