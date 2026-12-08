import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import fixture from '../fixtures/app-status-labels.json' with { type: 'json' };
import {
  COMMAND_PHASES,
  COMMAND_PHASE_STATUS,
  COMMAND_PHASE_TONE,
  COMMAND_PHASE_WORD,
  PRIVACY_STATUS_RESIDENT,
  READY_FOR_PICKUP,
  STATUS,
  STATUS_DEFS,
  residentStatusLabel,
  statusTone,
} from '../../src/lib/status-labels.ts';
import { COMMAND_PHASE_LABEL } from '../../src/modules/notifications/case-notices.ts';
import { MOBILE_REPO as MOBILE } from '../clients.ts';

/** The app's StatusStyle colour for each label (app_status.dart, standards batch 4): what the backend's tones must say. */
const APP_TONE: Record<string, string> = {
  Draft: 'slate',
  Submitted: 'sky',
  'Pending Review': 'amber',
  'Under Verification': 'indigo',
  Assigned: 'purple',
  Processing: 'blue',
  Approved: 'emerald',
  Rejected: 'rose',
  'Mark to Release': 'teal',
  Released: 'cyan',
  Completed: 'brand',
  Cancelled: 'slate',
  Archived: 'slate',
  'Under Review': 'orange',
  Resubmitted: 'sky',
  Verified: 'emerald',
  Unverified: 'amber',
};

describe('status labels (standards batch 4)', () => {
  it('the one table holds the 17 app labels, in the app order', () => {
    assert.deepEqual(
      STATUS_DEFS.map(({ key, label }) => ({ key, label })),
      fixture.canonical,
    );
    assert.equal(STATUS.readyForRelease, 'Mark to Release');
    assert.equal(STATUS.cancelled, 'Cancelled', 'Cancelled keeps its spelling (lead, batch 4)');
  });

  it('each status has the app colour and one tone family per colour', () => {
    assert.deepEqual(Object.fromEntries(STATUS_DEFS.map((s) => [s.label, s.tone.app])), APP_TONE);
    const family = new Map<string, string>();
    for (const s of STATUS_DEFS) {
      if (family.has(s.tone.app)) assert.equal(family.get(s.tone.app), s.tone.family, s.label);
      family.set(s.tone.app, s.tone.family);
    }
    assert.equal(statusTone('Approved')!.family, 'success');
    assert.equal(statusTone('Rejected')!.family, 'danger');
    assert.equal(statusTone('Cancelled')!.family, 'neutral');
    assert.equal(statusTone('New'), null, 'not a status label');
  });

  it(
    'the colours still match the app (when the read-only clone is present)',
    { skip: !existsSync(MOBILE) && 'mobile clone not present' },
    () => {
      const src = readFileSync(`${MOBILE}/Milagros-Mobile-App/lib/theme/app_status.dart`, 'utf8');
      const styles = src.slice(src.indexOf('StatusStyle get style'));
      const label = Object.fromEntries(STATUS_DEFS.map((s) => [s.key, s.label]));
      const app = Object.fromEntries(
        [...styles.matchAll(/AppStatus\.(\w+) => const StatusStyle\(\s*\w+\.(\w+?)(?:50|100|Wash),/g)]
          .filter((m) => label[m[1]!])
          .map((m) => [label[m[1]!]!, m[2]!]),
      );
      assert.deepEqual(app, APP_TONE);
    },
  );

  it('a privacy request reads a canonical label, and a declined one never reads Rejected (no appeal)', () => {
    const labels = STATUS_DEFS.map((s) => s.label);
    for (const word of Object.values(PRIVACY_STATUS_RESIDENT)) assert.ok(labels.includes(word), word);
    assert.deepEqual(PRIVACY_STATUS_RESIDENT, {
      'Pending Review': 'Submitted',
      'Under Verification': 'Under Verification',
      Released: 'Completed',
      Rejected: 'Cancelled',
    });
  });

  it('residents read "Ready for pickup" for Mark to Release; every other label as it is', () => {
    assert.equal(residentStatusLabel('Mark to Release'), READY_FOR_PICKUP);
    assert.equal(residentStatusLabel('Ready for Release'), READY_FOR_PICKUP);
    for (const s of STATUS_DEFS.filter((d) => d.key !== 'readyForRelease')) assert.equal(residentStatusLabel(s.label), s.label);
  });

  it('incident phases: the app status for each, the portal word, and one tone per phase', () => {
    assert.deepEqual(COMMAND_PHASE_STATUS, {
      received: 'Submitted',
      validated: 'Under Review',
      dispatched: 'Assigned',
      responding: 'Processing',
      closure_review: 'Under Verification',
      closed: 'Completed',
      legacy_closed: 'Archived',
    });
    const labels = STATUS_DEFS.map((s) => s.label);
    for (const p of COMMAND_PHASES) {
      assert.ok(labels.includes(COMMAND_PHASE_STATUS[p]), p);
      assert.ok(!labels.includes(COMMAND_PHASE_WORD[p]), `${p}: the staff word is not a status label`);
    }
    const tones = COMMAND_PHASES.map((p) => COMMAND_PHASE_TONE[p].app);
    assert.equal(new Set(tones).size, COMMAND_PHASES.length, 'one colour per phase');
    const { legacy_closed: _l, ...notices } = COMMAND_PHASE_STATUS;
    assert.deepEqual(COMMAND_PHASE_LABEL, notices, 'the case notices say the same words');
  });

  it('no other source file words a resident status or a phase (they use the module)', () => {
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((n) => {
        const p = join(dir, n);
        return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
      });
    const offenders = files('src')
      .filter((f) => !f.endsWith('status-labels.ts') && !f.includes('access/portal'))
      .filter((f) => /'Ready for pickup'|'Closure review'|'Closed before this system/.test(readFileSync(f, 'utf8')));
    assert.deepEqual(offenders, []);
  });
});
