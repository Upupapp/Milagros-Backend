import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  CASE_EVENTS,
  CASE_NOTICES,
  COMMAND_NOTICE_BODY,
  COMMAND_PHASE_LABEL,
  COMMAND_PHASE_STEP,
  caseNotice,
  caseNoticeKey,
} from '../../src/modules/notifications/case-notices.ts';
import { Phase } from '../../src/modules/command/schemas.ts';
import { DecisionOriginal } from '../../src/modules/relief-coverage/schemas.ts';
import { Kind as PhysicalKind } from '../../src/modules/relief-physical/schemas.ts';
import { Original as ArrivalOriginal } from '../../src/modules/normal-arrival/schemas.ts';
import { Kind as TransferKind } from '../../src/modules/normal-transfer/schemas.ts';
import { Original as CheckoutOriginal } from '../../src/modules/normal-checkout/schemas.ts';

/** P1-PRE-04: the registry's shape and its wording rules (app_status.dart labels only; none for relief/evacuation, Q-05). */
const fixture = JSON.parse(readFileSync(new URL('../fixtures/app-status-labels.json', import.meta.url), 'utf8')) as {
  canonical: { label: string }[];
  mobile_only_pending_decision: { label: string }[];
};
const LABELS = [...fixture.canonical, ...fixture.mobile_only_pending_decision].map((l) => l.label);
const event = (type: string, payload: Record<string, unknown>, entity_id: string | null = 'case-1') => ({
  id: 'ev-1',
  type,
  entity_id,
  payload,
});
const render = (key: string) => {
  const p = { ref: 'IR-2026-000001', reference: 'DOK-2026-000001', type_name: 'Sample service', intake_id: 'intake-1' };
  const d = CASE_NOTICES[key]!;
  return `${d.title(p)} ${d.body(p)}`;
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
    // E2E 10 Dec 2026: a review that finds a report not actionable or a duplicate has its own event and key.
    assert.equal(CASE_EVENTS.commandReview, 'command.review_recorded');
    for (const outcome of ['not_actionable', 'duplicate'])
      assert.equal(caseNoticeKey(CASE_EVENTS.commandReview, { outcome }), 'command.review_outcome', outcome);
    assert.equal(caseNoticeKey(CASE_EVENTS.commandReview, { outcome: 'validate' }), null);
    assert.equal(caseNoticeKey(CASE_EVENTS.commandReview, {}), null);
  });

  it('E2E 10 Dec 2026: a not-actionable or duplicate review reads Under Review and says what staff found', () => {
    const notice = (outcome: string) =>
      caseNotice(
        event(CASE_EVENTS.commandReview, { user_id: 'u-1', ref: 'IR-2026-0001', phase: 'received', previous_phase: 'received', outcome }),
      )!;
    const na = notice('not_actionable');
    assert.deepEqual(na, {
      key: 'command.review_outcome',
      notice: {
        user_id: 'u-1',
        category: 'requests',
        kind: 'case.command.review_outcome',
        level: 'info',
        event_id: 'ev-1',
        title: 'Incident report IR-2026-0001 · Under Review',
        body: 'Staff reviewed your report and found nothing a response team can act on, so no team will be sent.',
        deep_link: 'milagros://command-reports/case-1',
        data: {
          notice: 'command.review_outcome',
          case_id: 'case-1',
          ref: 'IR-2026-0001',
          phase: 'received',
          status: 'Under Review',
          outcome: 'not_actionable',
        },
      },
    });
    assert.equal(
      notice('duplicate').notice.body,
      'Staff reviewed your report and found it is about an incident already reported. It is followed up with that report.',
    );
    assert.equal(notice('duplicate').notice.data?.['outcome'], 'duplicate');
    assert.ok(LABELS.includes(na.notice.data['status']!), 'a canonical app_status.dart label');
    for (const n of [na, notice('duplicate')]) {
      assert.ok(!LABELS.includes(n.notice.body), 'the body is never a status label');
      assert.ok(n.notice.title.length <= 120);
    }
  });

  it('E2E 10 Dec 2026: Under Verification straight from Submitted does not say a response finished', () => {
    const body = (previous_phase: string) => CASE_NOTICES['command.closure_review']!.body({ ref: 'IR-2026-0001', previous_phase });
    assert.equal(body('received'), 'Staff reviewed your report and are closing it without sending a response team.');
    assert.equal(body('responding'), 'The response is finished. A second MDRRMO officer checks the proof before your report is closed.');
    assert.equal(
      CASE_NOTICES['command.closure_review']!.title({ ref: 'IR-2026-0001' }),
      'Incident report IR-2026-0001 · Under Verification',
    );
  });

  it("11 Dec 2026 (the team, on the owner's behalf): Under Verification carries the message staff wrote for the resident", () => {
    const body = (p: Record<string, unknown>) => CASE_NOTICES['command.closure_review']!.body({ ref: 'IR-2026-0001', ...p });
    assert.equal(
      body({ previous_phase: 'responding', message: '  The road is clear again.  ' }),
      'The response is finished. A second MDRRMO officer checks the proof before your report is closed.\nThe road is clear again.',
    );
    assert.equal(
      body({ previous_phase: 'received', message: 'Nothing to send a team for.' }),
      'Staff reviewed your report and are closing it without sending a response team.\nNothing to send a team for.',
    );
    assert.equal(
      body({ previous_phase: 'responding', message: '   ' }),
      'The response is finished. A second MDRRMO officer checks the proof before your report is closed.',
    );
    // 14 Dec 2026 (live Flow 2): every phase carries the staff message, Completed included (the closing message).
    assert.equal(
      CASE_NOTICES['command.closed']!.body({ message: 'Your report is closed. Stay safe.' }),
      'Your report is closed. Thank you for reporting.\nYour report is closed. Stay safe.',
    );
    assert.equal(CASE_NOTICES['command.closed']!.body({}), 'Your report is closed. Thank you for reporting.');
  });

  it("11 Dec 2026 (the team, on the owner's behalf): a report closed after a not-actionable or duplicate review says so", () => {
    const closed = (outcome?: string) =>
      caseNotice(
        event(CASE_EVENTS.command, {
          user_id: 'u-1',
          ref: 'IR-2026-0001',
          phase: 'closed',
          previous_phase: 'closure_review',
          ...(outcome ? { outcome } : {}),
        }),
      )!.notice;
    assert.equal(
      closed('not_actionable').body,
      'Your report is closed. Staff found nothing a response team could act on, so no team was sent. Thank you for reporting.',
    );
    assert.equal(
      closed('duplicate').body,
      'Your report is closed. Staff found it is about an incident already reported, and it is followed up with that report. ' +
        'Thank you for reporting.',
    );
    assert.equal(closed().body, 'Your report is closed. Thank you for reporting.');
    assert.equal(closed('validate').body, 'Your report is closed. Thank you for reporting.', 'only the two review findings');
    for (const outcome of ['not_actionable', 'duplicate']) {
      assert.equal(closed(outcome).title, 'Incident report IR-2026-0001 · Completed');
      assert.equal(closed(outcome).kind, 'case.command.closed');
      assert.ok(!LABELS.includes(closed(outcome).body));
    }
  });

  it("11 Dec 2026 (the team, on the owner's behalf): responders arriving is its own notice, Processing, with the staff message", () => {
    assert.equal(CASE_EVENTS.commandArrival, 'command.responders_arrived');
    assert.equal(caseNoticeKey(CASE_EVENTS.commandArrival, {}), 'command.responders_arrived');
    const payload = { user_id: 'u-1', ref: 'IR-2026-0001', phase: 'responding', previous_phase: 'dispatched' };
    assert.deepEqual(caseNotice(event(CASE_EVENTS.commandArrival, payload)), {
      key: 'command.responders_arrived',
      notice: {
        user_id: 'u-1',
        category: 'requests',
        kind: 'case.command.responders_arrived',
        level: 'info',
        event_id: 'ev-1',
        title: 'Incident report IR-2026-0001 · Processing',
        body: 'Responders have arrived at the reported location.',
        deep_link: 'milagros://command-reports/case-1',
        data: {
          notice: 'command.responders_arrived',
          case_id: 'case-1',
          ref: 'IR-2026-0001',
          phase: 'responding',
          status: 'Processing',
          kind: 'arrived',
        },
      },
    });
    assert.equal(
      caseNotice(event(CASE_EVENTS.commandArrival, { ...payload, message: 'The team is at the bridge.' }))!.notice.body,
      'Responders have arrived at the reported location.\nThe team is at the bridge.',
    );
    assert.ok(LABELS.includes('Processing'));
  });

  it('builds a requests-channel notice with a deep link, and none without a resident or a record', () => {
    const n = caseNotice(event(CASE_EVENTS.command, { user_id: 'u-1', ref: 'IR-2026-0001', phase: 'dispatched' }));
    assert.deepEqual(n, {
      key: 'command.dispatched',
      notice: {
        user_id: 'u-1',
        category: 'requests',
        kind: 'case.command.dispatched',
        level: 'info',
        event_id: 'ev-1',
        title: 'Incident report IR-2026-0001 · Assigned',
        body: 'A response team has been assigned to your report.',
        deep_link: 'milagros://command-reports/case-1',
        data: { notice: 'command.dispatched', case_id: 'case-1', ref: 'IR-2026-0001', phase: 'dispatched', status: 'Assigned' },
      },
    });
    assert.equal(caseNotice(event(CASE_EVENTS.command, { phase: 'dispatched' })), null);
    assert.equal(caseNotice(event(CASE_EVENTS.command, { user_id: 'u-1', phase: 'dispatched' }, null)), null);
    assert.equal(
      caseNotice(event(CASE_EVENTS.relief, { user_id: 'u-1', intake_id: 'i-9', change: 'approve' }))!.notice.deep_link,
      'milagros://relief/i-9',
    );
    assert.equal(
      caseNotice(event(CASE_EVENTS.evacuation, { user_id: 'u-1', change: 'checkout' }))!.notice.deep_link,
      'milagros://family-evacuation',
    );
    assert.equal(
      caseNotice(event(CASE_EVENTS.fee, { user_id: 'u-1', reference: 'DOK-2026-0001', type_name: 'Sample' }, 'req-1'))!.notice.deep_link,
      'milagros://requests/req-1',
    );
  });

  it('command notices use only app_status.dart labels (the shipped commandPhaseStatus mapping)', () => {
    for (const label of Object.values(COMMAND_PHASE_LABEL)) assert.ok(LABELS.includes(label), label);
    // Owner, 18 Nov 2026: closure review is Under Verification, so Under Review shows only after validation.
    assert.deepEqual(COMMAND_PHASE_LABEL, {
      received: 'Submitted',
      validated: 'Under Review',
      dispatched: 'Assigned',
      responding: 'Processing',
      closure_review: 'Under Verification',
      closed: 'Completed',
    });
    // The stage line the app shows under the chip adds detail and is never a status label itself.
    for (const [phase, step] of Object.entries(COMMAND_PHASE_STEP)) assert.ok(!LABELS.includes(step), phase);
    // BE-22 (owner wording, 18 Nov 2026): title "Incident report <ref> · <label>", body one plain line.
    const said = (phase: string, p: Record<string, unknown> = { ref: 'IR-2026-0001' }): [string, string] => {
      const d = CASE_NOTICES[`command.${phase}`]!;
      return [d.title(p), d.body(p)];
    };
    assert.deepEqual(
      Object.keys(COMMAND_PHASE_LABEL).map((phase) => said(phase)),
      [
        ['Incident report IR-2026-0001 · Submitted', 'Your report is back in the MDRRMO queue for another look.'],
        ['Incident report IR-2026-0001 · Under Review', 'The MDRRMO has checked your report and is reviewing it.'],
        ['Incident report IR-2026-0001 · Assigned', 'A response team has been assigned to your report.'],
        ['Incident report IR-2026-0001 · Processing', 'Responders are working on your report.'],
        [
          'Incident report IR-2026-0001 · Under Verification',
          'The response is finished. A second MDRRMO officer checks the proof before your report is closed.',
        ],
        ['Incident report IR-2026-0001 · Completed', 'Your report is closed. Thank you for reporting.'],
      ],
    );
    // The body is the app's own line under the chip (commandPhaseStep), so the notice and the screen agree; Submitted is
    // the one exception, since its notice is only sent when a report goes back to it.
    for (const phase of Object.keys(COMMAND_PHASE_LABEL))
      if (phase !== 'received')
        assert.equal(
          COMMAND_NOTICE_BODY[phase as keyof typeof COMMAND_NOTICE_BODY],
          COMMAND_PHASE_STEP[phase as keyof typeof COMMAND_PHASE_STEP],
        );
    // Every phase adds the message the staff wrote for the resident on its own line (14 Dec 2026; before, Processing only).
    assert.equal(
      said('responding', { ref: 'IR-2026-0001', message: '  Team is at the bridge.  ' })[1],
      'Responders are working on your report.\nTeam is at the bridge.',
    );
    assert.equal(
      said('dispatched', { ref: 'IR-2026-0001', message: 'Team is at the bridge.' })[1],
      'A response team has been assigned to your report.\nTeam is at the bridge.',
    );
    assert.equal(
      said('responding', { ref: 'IR-2026-0001', message: 'x'.repeat(900) })[1].length,
      'Responders are working on your report.\n'.length + 500,
    );
    // Within the limits: a title fits a notification template's 120 characters, a full body a push (1,500 bytes).
    for (const phase of Object.keys(COMMAND_PHASE_LABEL)) {
      const [title, body] = said(phase, { ref: 'IR-2026-000001', message: 'é'.repeat(500) });
      assert.ok(title.length <= 120, title);
      assert.ok(Buffer.byteLength(body, 'utf8') <= 1500, phase);
    }
  });

  it('25 Dec 2026: a cancelled dispatch tells the resident that no team is on the way now', () => {
    const body = (p: Record<string, unknown>) => {
      const made = caseNotice(event(CASE_EVENTS.command, { user_id: 'u-1', ref: 'IR-2026-0005', phase: 'validated', ...p }))!;
      assert.equal(made.key, 'command.validated');
      assert.equal(made.notice.title, 'Incident report IR-2026-0005 · Under Review');
      return made.notice.body;
    };
    assert.equal(
      body({ previous_phase: 'dispatched', action: 'cancel' }),
      'The team assigned to your report was called back, so no team is on the way now. The MDRRMO is looking at your report again.',
    );
    // A report that is validated the first time keeps the owner's line of 18 Nov 2026.
    assert.equal(body({ previous_phase: 'received', action: 'verify' }), 'The MDRRMO has checked your report and is reviewing it.');
  });

  it('BE-22: fee and relief notices name the request and what changed, and say what to do next', () => {
    const fee = CASE_NOTICES['request.fee_assessed']!;
    const p = { reference: 'DOK-2026-000001', type_name: 'Community Tax Certificate (Cedula)', fee: '₱1,250', corrected: false };
    assert.deepEqual(
      [fee.title(p), fee.body(p)],
      ['Fee to pay · DOK-2026-000001', 'Community Tax Certificate (Cedula): the fee is ₱1,250. Open the request to see how to pay.'],
    );
    assert.deepEqual(
      [fee.title({ ...p, corrected: true }), fee.body({ ...p, corrected: true })],
      ['Fee changed · DOK-2026-000001', 'Community Tax Certificate (Cedula): the fee is now ₱1,250. Open the request to see how to pay.'],
    );
    const approve = CASE_NOTICES['relief.approve']!;
    assert.equal(approve.title({ program: 'Sample food packs' }), 'Relief request, Sample food packs: accepted');
    assert.equal(approve.title({}), 'Relief request: accepted');
    // One plain sentence or two per change, each different: the resident can tell what changed without opening it.
    const relief = Object.keys(CASE_NOTICES).filter((k) => k.startsWith('relief.'));
    for (const key of relief) assert.ok(/^[A-Z].*\.$/.test(CASE_NOTICES[key]!.body({})) && CASE_NOTICES[key]!.body({}).length <= 200, key);
    assert.equal(new Set(relief.map((k) => CASE_NOTICES[k]!.title({}))).size, relief.length);
    assert.equal(new Set(relief.map((k) => CASE_NOTICES[k]!.body({}))).size, relief.length);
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
    for (const change of emitted.evacuation)
      assert.equal(caseNoticeKey(CASE_EVENTS.evacuation, { change }), `evacuation.${change}`, change);
    assert.ok(emitted.relief.includes('resolve_variance'), 'the physical schema names it resolve_variance');
  });

  it('every registered key is something a service emits (no dead keys)', () => {
    const live = new Set([
      ...emitted.command.map((p) => `command.${p}`),
      'command.review_outcome', // emitted by command/cases.ts mutate (verify: not actionable or duplicate), E2E 10 Dec 2026
      'command.responders_arrived', // emitted by command/cases.ts mutate (response: arrived), 11 Dec 2026
      'command.responders_en_route', // emitted by command/cases.ts mutate (response: en_route), 14 Dec 2026
      'command.update_posted', // emitted by command/cases.ts mutate (a staff message with no other notice), 14 Dec 2026
      ...emitted.relief.map((c) => `relief.${c}`),
      'relief.waiting', // emitted by relief-coverage/decision.ts waitingList (relief plan 4.5, 18 Dec 2026)
      ...emitted.evacuation.map((c) => `evacuation.${c}`),
      'request.fee_assessed', // emitted by requests/staff.ts assessFee (E2E2-07)
    ]);
    assert.deepEqual(
      Object.keys(CASE_NOTICES).filter((k) => !live.has(k)),
      [],
    );
  });

  it('14 Dec 2026 (live Flow 2): "help is on the way" and a staff message with no status change are notices', () => {
    const own = (type: string, p: Record<string, unknown>) => caseNotice(event(type, { user_id: 'u-1', ref: 'IR-2026-0004', ...p }));
    const enRoute = own(CASE_EVENTS.commandEnRoute, { phase: 'responding', previous_phase: 'dispatched' })!;
    assert.equal(enRoute.key, 'command.responders_en_route');
    assert.deepEqual(
      [enRoute.notice.title, enRoute.notice.body, enRoute.notice.data?.['kind'], enRoute.notice.deep_link],
      ['Incident report IR-2026-0004 · Processing', 'Responders are on the way.', 'en_route', 'milagros://command-reports/case-1'],
    );
    assert.equal(
      own(CASE_EVENTS.commandEnRoute, { phase: 'responding', message: 'Help is on the way.' })!.notice.body,
      'Responders are on the way.\nHelp is on the way.',
    );
    const update = own(CASE_EVENTS.commandUpdate, { phase: 'responding', action: 'response', message: ' The road is clear. ' })!;
    assert.equal(update.key, 'command.update_posted');
    assert.deepEqual(
      [update.notice.title, update.notice.body, update.notice.data?.['kind']],
      ['Incident report IR-2026-0004 · Processing', 'Staff posted an update on your report.\nThe road is clear.', 'update'],
    );
    // 25 Dec 2026: a check that asks for more details says so instead, at Submitted.
    const details = own(CASE_EVENTS.commandUpdate, { phase: 'received', action: 'verify', needs_details: true })!;
    assert.deepEqual(
      [details.key, details.notice.title, details.notice.body],
      [
        'command.update_posted',
        'Incident report IR-2026-0004 · Submitted',
        'Staff need more details about your report. Open the report and tell them in the chat.',
      ],
    );
  });
});
