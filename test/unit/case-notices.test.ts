import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { CASE_EVENTS, CASE_NOTICES, COMMAND_PHASE_LABEL, COMMAND_PHASE_STEP, caseNotice, caseNoticeKey } from '../../src/modules/notifications/case-notices.ts';
import { Phase } from '../../src/modules/command/schemas.ts';
import { DecisionOriginal } from '../../src/modules/relief-coverage/schemas.ts';
import { Kind as PhysicalKind } from '../../src/modules/relief-physical/schemas.ts';
import { Original as ArrivalOriginal } from '../../src/modules/normal-arrival/schemas.ts';
import { Kind as TransferKind } from '../../src/modules/normal-transfer/schemas.ts';
import { Original as CheckoutOriginal } from '../../src/modules/normal-checkout/schemas.ts';

/** P1-PRE-04: the registry's shape and its wording rules (app_status.dart labels only; none for relief/evacuation, Q-05). */
const fixture = JSON.parse(readFileSync(new URL('../fixtures/app-status-labels.json', import.meta.url), 'utf8')) as { canonical: { label: string }[]; mobile_only_pending_decision: { label: string }[] };
const LABELS = [...fixture.canonical, ...fixture.mobile_only_pending_decision].map((l) => l.label);
const event = (type: string, payload: Record<string, unknown>, entity_id: string | null = 'case-1') => ({ id: 'ev-1', type, entity_id, payload });
const render = (key: string) => {
  const p = { ref: 'IR-2026-000001', reference: 'DR-2026-000001', type_name: 'Sample service', intake_id: 'intake-1' };
  const d = CASE_NOTICES[key]!;
  return `${d.title} ${d.body(p)}`;
};

describe('resident case notices registry', () => {
  it('maps each emitted event to exactly one registry key, and anything else to none', () => {
    assert.equal(caseNoticeKey(CASE_EVENTS.command, { phase: 'validated' }), 'command.validated');
    assert.equal(caseNoticeKey(CASE_EVENTS.command, { phase: 'legacy_closed' }), null);
    assert.equal(caseNoticeKey(CASE_EVENTS.relief, { change: 'release' }), 'relief.release');
    assert.equal(caseNoticeKey(CASE_EVENTS.evacuation, { change: 'transfer_depart' }), 'evacuation.transfer_depart');
    assert.equal(caseNoticeKey(CASE_EVENTS.fee, {}), 'request.fee_assessed');
    assert.equal(caseNoticeKey(CASE_EVENTS.relief, { change: 'toString' }), null, 'no prototype keys');
    assert.equal(caseNoticeKey('incident.status_changed', { phase: 'validated' }), null);
    for (const phase of Object.keys(COMMAND_PHASE_LABEL)) assert.ok(CASE_NOTICES[`command.${phase}`], phase);
  });

  it('builds a requests-channel notice with a deep link, and none without a resident or a record', () => {
    const n = caseNotice(event(CASE_EVENTS.command, { user_id: 'u-1', ref: 'IR-1', phase: 'dispatched' }));
    assert.deepEqual(n, {
      key: 'command.dispatched',
      notice: {
        user_id: 'u-1', category: 'requests', kind: 'case.command.dispatched', level: 'info', event_id: 'ev-1', title: 'Incident report update',
        body: 'IR-1: your report is now Assigned. Responders have been assigned.', deep_link: 'milagros://command-reports/case-1',
        data: { notice: 'command.dispatched', case_id: 'case-1', ref: 'IR-1', phase: 'dispatched', status: 'Assigned' },
      },
    });
    assert.equal(caseNotice(event(CASE_EVENTS.command, { phase: 'dispatched' })), null);
    assert.equal(caseNotice(event(CASE_EVENTS.command, { user_id: 'u-1', phase: 'dispatched' }, null)), null);
    assert.equal(caseNotice(event(CASE_EVENTS.relief, { user_id: 'u-1', intake_id: 'i-9', change: 'approve' }))!.notice.deep_link, 'milagros://relief/i-9');
    assert.equal(caseNotice(event(CASE_EVENTS.evacuation, { user_id: 'u-1', change: 'checkout' }))!.notice.deep_link, 'milagros://family-evacuation');
    assert.equal(caseNotice(event(CASE_EVENTS.fee, { user_id: 'u-1', reference: 'DR-1', type_name: 'Sample' }, 'req-1'))!.notice.deep_link, 'milagros://requests/req-1');
  });

  it('command notices use only app_status.dart labels (the shipped commandPhaseStatus mapping)', () => {
    for (const label of Object.values(COMMAND_PHASE_LABEL)) assert.ok(LABELS.includes(label), label);
    // Owner, 18 Nov 2026: closure review is Under Verification, so Under Review shows only after validation.
    assert.deepEqual(COMMAND_PHASE_LABEL, { received: 'Submitted', validated: 'Under Review', dispatched: 'Assigned', responding: 'Processing', closure_review: 'Under Verification', closed: 'Completed' });
    // The stage line the app shows under the chip adds detail and is never a status label itself.
    for (const [phase, step] of Object.entries(COMMAND_PHASE_STEP)) {
      assert.ok(!LABELS.includes(step), phase);
      assert.ok(CASE_NOTICES[`command.${phase}`]!.body({ ref: 'IR-1' }).endsWith(` ${step}`), phase);
    }
    assert.equal(CASE_NOTICES['command.closure_review']!.body({ ref: 'IR-1' }), 'IR-1: your report is now Under Verification. The response is being verified before the report is closed.');
  });

  it('relief, evacuation and fee notices carry no status word at all (Q-05)', () => {
    for (const key of Object.keys(CASE_NOTICES).filter((k) => !k.startsWith('command.'))) {
      const text = render(key);
      for (const label of LABELS) assert.ok(!new RegExp(`\\b${label}\\b`, 'i').test(text), `${key} says "${label}": ${text}`);
    }
  });

  it('describes when every notice would fire, for the owner (Q-06)', () => {
    for (const [key, def] of Object.entries(CASE_NOTICES)) assert.ok(def.when.length > 10, key);
  });
});

describe('resident case notices cannot drift from what the services emit', () => {
  const staffOnly = (k: string) => k !== 'draft' && k !== 'confirm';
  const emitted = {
    command: Phase.options.filter((p) => p !== 'legacy_closed'),
    relief: [...DecisionOriginal.shape.kind.options, ...PhysicalKind.options],
    evacuation: [
      ...ArrivalOriginal.shape.kind.options.filter(staffOnly),
      ...TransferKind.options.filter(staffOnly).map((k) => `transfer_${k}`),
      ...CheckoutOriginal.shape.kind.options.filter(staffOnly),
    ],
  };

  it('every change a service can emit maps to a registered key', () => {
    for (const phase of emitted.command) assert.equal(caseNoticeKey(CASE_EVENTS.command, { phase }), `command.${phase}`, phase);
    for (const change of emitted.relief) assert.equal(caseNoticeKey(CASE_EVENTS.relief, { change }), `relief.${change}`, change);
    for (const change of emitted.evacuation) assert.equal(caseNoticeKey(CASE_EVENTS.evacuation, { change }), `evacuation.${change}`, change);
    assert.ok(emitted.relief.includes('resolve_variance'), 'the physical schema names it resolve_variance');
  });

  it('every registered key is something a service emits (no dead keys)', () => {
    const live = new Set([
      ...emitted.command.map((p) => `command.${p}`), ...emitted.relief.map((c) => `relief.${c}`), ...emitted.evacuation.map((c) => `evacuation.${c}`),
      'request.fee_assessed', // emitted by requests/staff.ts assessFee (E2E2-07)
    ]);
    assert.deepEqual(Object.keys(CASE_NOTICES).filter((k) => !live.has(k)), []);
  });
});
