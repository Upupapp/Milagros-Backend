// Mirrors the portal's workflow.spec.ts against the vendored nextSteps, plus the server's level rule.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { nextSteps, stageOf } from '../../src/modules/requests/portal/workflow.ts';
import { wrongLevel } from '../../src/modules/requests/staff.ts';
import type { Person } from '../../src/modules/access/engine.ts';
import { appealDeadline } from '../../src/modules/requests/dto.ts';
import { newClaimCode } from '../../src/modules/requests/appeals.ts';

describe('request workflow (portal workflow.spec.ts)', () => {
  it('walks a request from review to release', () => {
    let status = 'Pending Review';
    const path = [status];
    for (const want of ['Start verification', 'Approve', 'Mark to release', 'Release']) {
      const step = nextSteps('dokyu', status).find((s) => s.label === want)!;
      status = step.to;
      path.push(status);
    }
    assert.deepEqual(path, ['Pending Review', 'Under Verification', 'Approved', 'Mark to Release', 'Released']);
    assert.deepEqual(nextSteps('dokyu', 'Released'), []);
    assert.deepEqual(nextSteps('tulong', 'Rejected'), []);
  });

  it('asks for the right action at each step', () => {
    assert.deepEqual(
      nextSteps('dokyu', 'Mark to Release').map((s) => s.action),
      ['Release', 'Approve'],
    );
    assert.deepEqual(
      nextSteps('dokyu', 'Under Review').map((s) => s.label),
      ['Resident resubmitted', 'Flag a requirement', 'Reject'],
    );
    assert.deepEqual(
      nextSteps('dokyu', 'Under Verification').map((s) => s.action),
      ['Approve', 'Process', 'Approve'],
    );
    assert.equal(nextSteps('dokyu', 'Under Verification').find((s) => s.label === 'Flag a requirement')!.to, 'Under Review');
    assert.deepEqual(nextSteps('dokyu', 'Under Review')[0], { label: 'Resident resubmitted', action: 'Process', to: 'Resubmitted' });
    assert.ok(nextSteps('residents', 'Pending Review').every((s) => s.action === 'Verify'));
    assert.equal(nextSteps('sakuna', 'New')[0]!.to, 'Acknowledged');
  });

  it('places statuses on the timeline', () => {
    assert.equal(stageOf('Under Review'), 1);
    assert.equal(stageOf('Released'), 4);
    assert.equal(stageOf('Rejected'), -1);
  });

  it('barangay roles follow but do not work municipal (lgu) services', () => {
    const p = (roleKey: string, superAdmin = false): Person => ({
      id: 'x',
      name: 'X',
      role: 'R',
      roleKey,
      superAdmin,
      scope: ['Tawad'],
      tabs: {},
    });
    assert.equal(wrongLevel(p('barangay-secretary'), { handled_by: 'lgu' }), true);
    assert.equal(wrongLevel(p('barangay-secretary'), { handled_by: 'barangay' }), false);
    assert.equal(
      wrongLevel(p('mswdo-staff'), { handled_by: 'lgu' }),
      false,
      'office staff assigned barangays still belong to the municipal office',
    );
    assert.equal(wrongLevel(p('barangay-secretary', true), { handled_by: 'lgu' }), false);
  });

  it('the appeal deadline counts Manila days from the rejection; claim codes avoid look-alikes', () => {
    assert.equal(appealDeadline({ rejected_at: '2026-10-04T15:59:00.000Z', status_history: [] }), '2026-11-03');
    assert.equal(
      appealDeadline({ rejected_at: '2026-10-04T16:00:00.000Z', status_history: [] }),
      '2026-11-04',
      'midnight Manila is the next day',
    );
    assert.equal(
      appealDeadline({
        rejected_at: null,
        status_history: [{ status: 'Rejected', at: '2026-01-31T02:00:00.000Z', remarks: null, actor: 'x', by_user_id: null }],
      }),
      '2026-03-02',
    );
    assert.equal(appealDeadline({ rejected_at: null, status_history: [] }), null);
    for (let i = 0; i < 50; i++) assert.match(newClaimCode(), /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  });
});
