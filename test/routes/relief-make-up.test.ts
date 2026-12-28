// Relief plan 4.6 (owner's decision D6, 18 Dec 2026): a make-up pack is given outside a family's allowance, with a
// reason, and a second person approves it (Approve make-up packs) before it is handed out; one per period. Sample data.
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { buildDemoApp, bearer, signIn, PERLITA } from '../helpers.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { key } from '../relief-rules-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { DECISION } from '../../src/modules/relief-coverage/schemas.ts';
import { ELIGIBILITY, INTAKE } from '../../src/modules/relief-intake/schemas.ts';
import { CONTRACT as QR } from '../../src/modules/relief-qr/schemas.ts';

const ROLLING_1 = { allowance_period: 'rolling_days', allowance_days_raw: '1', allowance_count_from: 'received', repeat_rule: '' };
type Fixture = Awaited<ReturnType<typeof physicalFixture>>;

async function collect(f: Fixture, id: string) {
  await f.reserve(id);
  await f.release(id);
  await f.okay('POST', '/staff/relief-operations/' + id + '/receipts', f.reviewer, await f.receiveBody(id));
}
async function grantMakeUp(f: Fixture) {
  await f.okay('PUT', '/staff/users/viewer/grants', f.sa, {
    scope: 'lgu',
    tabs: {
      sakuna: {
        subs: ['relief-and-logistics'],
        items: {
          'Relief & logistics': [
            'View',
            'Approve relief',
            'Approve make-up packs',
            'Release relief',
            'Distribute relief',
            'Receive relief',
          ],
        },
      },
      tulong: { subs: ['programs', 'applications'], items: { [f.svc.item]: ['View', 'Approve'] } },
    },
  });
  Object.assign(f.reviewer, bearer(await signIn(f.app, 'viewer@milagros-admin.test')));
}
/** The Super Admin as the second person: it reviews relief requests too. */
async function secondPerson(f: Fixture) {
  const discovered = await f.okay('GET', '/staff/relief-access-targets/sa', f.sa);
  await f.okay('PUT', '/staff/relief-access/' + discovered.target.profile_id, f.sa, {
    expected_version: discovered.access.version,
    office_ids: [...new Set([...discovered.access.office_ids, f.office.id])],
    warehouse_ids: [...new Set([...discovered.access.warehouse_ids, f.warehouse.id])],
  });
  const binding = await f.app.deps.store.repo(C.reliefIntakeAssignments).findOne({ person_id: 'sa', scope_key: 'overall' });
  if (!binding?.active)
    await f.okay('PUT', '/staff/relief-intake-assignments/sa', f.sa, {
      ...key('S07-INTAKE-ASSIGNMENTS-1'),
      expected_version: binding?.version ?? 0,
      scope: { kind: 'tulong_overall' },
      active: true,
    });
}
const approval = (version: number, approve: boolean, reason: string | null = null) => ({
  ...key(DECISION),
  expected_intake_version: version,
  approve,
  reason,
});

it('a make-up pack waits for a second person, then can be handed out; one per period', async () => {
  const clock = new ManualClock('2026-12-10T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { rule: ROLLING_1, stock: '20.000' });
    const first = await f.approved();
    await collect(f, first.id);

    const second = await f.intake(),
      root = '/staff/relief-operations/' + second;
    const d = await f.reviewed(second);
    assert.equal(d.allowance.reason_code, 'RELIEF_NOT_YET_ELIGIBLE');
    assert.equal(d.make_up_evaluation.status, 'eligible');
    assert.notEqual(d.make_up_evaluation.binding, d.evaluation.binding);

    // "other" needs a note; the normal binding is not a make-up's.
    const noNote = await f.call('POST', root + '/decision', f.reviewer, {
      ...f.decisionBody(d),
      evaluation_binding: d.make_up_evaluation.binding,
      make_up: { reason_code: 'other', note: null },
    });
    assert.equal(noNote.statusCode, 400);
    const sent = await f.okay('POST', root + '/decision', f.reviewer, {
      ...f.decisionBody(d),
      evaluation_binding: d.make_up_evaluation.binding,
      make_up: { reason_code: 'missed_handout', note: null },
    });
    assert.equal(sent.current.intake.stage, 'make_up_pending');
    assert.equal(sent.current.manual_decision.make_up.reason_code, 'missed_handout');
    assert.equal(sent.current.manual_decision.make_up.approval, null);
    const own = await f.okay('GET', '/citizen/relief-intakes/' + second + '?contract=S07-OWN-RELIEF-1', f.citizen);
    assert.equal(own.stage, 'under_review');
    // The app knows no make-up stage, so its history never carries one (24 Dec 2026).
    assert.ok(!own.history.some((h: { kind: string }) => h.kind === 'make_up_pending'));
    // Nor what the first person asked for: it can still be refused (NS-2, 25 Dec 2026).
    const told = async () => {
      const track = await f.okay('GET', '/citizen/relief-tracking/' + second + '?contract=S07-OWN-RELIEF-2', f.citizen),
        code = await f.okay('GET', '/citizen/own-relief-intakes/' + second + '/distribution-reference?contract=' + QR, f.citizen),
        e = await f.okay('GET', '/citizen/relief-eligibility?contract=' + ELIGIBILITY, f.citizen);
      return {
        decision: track.decision?.kind ?? null,
        amount: track.approved_quantity,
        item: track.item?.label ?? null,
        assessment: track.assessment?.status ?? null,
        code: code.capabilities.generate,
        why: e.programs[0].reason_code,
      };
    };
    assert.deepEqual([own.decision, own.approved_quantity, own.item], [null, null, null]);
    assert.deepEqual(await told(), {
      decision: null,
      amount: null,
      item: null,
      assessment: null,
      code: false,
      why: 'RELIEF_NOT_YET_ELIGIBLE',
    });

    // Not handed out before the second approval.
    const early = await f.call('POST', root + '/reservations', f.reviewer, await f.reserveBody(second).catch(() => ({})));
    assert.notEqual(early.statusCode, 200);

    // Until then it is in review, once, for whoever closes the operation or stops the program (25 Dec 2026).
    const affected = async () => {
      const close = await f.okay('GET', '/staff/relief-cycles/' + f.cycle.id + '/close-impact', f.reviewer),
        stop = await f.okay('GET', f.path + '/revoke-impact?contract=S07-PROGRAM-RULES-2', f.reviewer);
      return [close.approved, close.under_review, stop.approved, stop.under_review];
    };
    assert.deepEqual(await affected(), [0, 1, 0, 1]);

    // The action is needed, and the person who asked can't approve it.
    const noAction = await f.call('POST', root + '/make-up-approval', f.reviewer, approval(sent.current.intake.version, true));
    assert.equal(noAction.statusCode, 403);
    assert.equal(noAction.json().error.code, 'MISSING_ACTION');
    await grantMakeUp(f);
    await secondPerson(f);
    const self = await f.call('POST', root + '/make-up-approval', f.reviewer, approval(sent.current.intake.version, true));
    assert.equal(self.statusCode, 403);
    assert.equal(self.json().error.code, 'RELIEF_MAKEUP_SELF_APPROVAL');
    // The page names who can, and never the one who asked for it (28 Dec 2026).
    const next = await f.okay('GET', '/staff/who-can/relief-request/' + second, f.reviewer),
      asked = (await f.okay('GET', '/staff/me', f.reviewer)).person.name;
    assert.deepEqual([next.waiting, next.mine, next.needs.action], [true, true, 'Approve make-up packs']);
    assert.ok(next.total > 0 && !next.people.some((p: { name: string }) => p.name === asked));
    assert.ok(next.people.some((p: { super_admin: boolean }) => p.super_admin));
    const ok = await f.okay('POST', root + '/make-up-approval', f.sa, approval(sent.current.intake.version, true));
    assert.equal(ok.intake.stage, 'approved');
    assert.ok(ok.manual_decision.make_up.approval);
    assert.deepEqual(await affected(), [1, 0, 1, 0]);
    assert.deepEqual(await told(), {
      decision: 'approve',
      amount: d.mapping.line.quantity,
      item: d.mapping.line.item.label,
      assessment: 'eligible',
      code: true,
      why: 'RELIEF_PENDING_PACK',
    });
    await collect(f, second);

    // A make-up pack never moves the family's clock, and a second one in the period is refused.
    const third = await f.intake();
    const t = await f.reviewed(third);
    assert.equal(t.allowance.last_pack.intake_id, first.id);
    assert.equal(t.allowance.make_up_this_period, 1);
    assert.equal(t.make_up_evaluation.status, 'ineligible');
    assert(t.make_up_evaluation.reasons.some((r: { code: string }) => r.code === 'RELIEF_MAKEUP_LIMIT'));
  } finally {
    await app.close();
  }
});

// 25 Dec 2026: a family can have two requests open, one for each program it named. The newer one hid that the pack of the
// other still waits for its second approval, so the app said "Collect it first" about a pack that could still be refused.
it('a newer request for another program does not turn a make-up pack still waiting for approval into one to collect', async () => {
  const clock = new ManualClock('2026-12-10T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { rule: ROLLING_1, stock: '20.000' });
    await collect(f, (await f.approved()).id);
    /** A request that names its program, sent as the app sends it. */
    const ask = async (program_key: string) => {
      const made = await f.okay('POST', '/citizen/relief-intakes', f.citizen, {
          ...key(INTAKE),
          need: 'SYNTHETIC family need',
          program_key,
          catalogue_choice: null,
        }),
        id = made.current.id as string;
      await f.okay('POST', '/citizen/relief-intakes/' + id + '/submit', f.citizen, { ...key(INTAKE), expected_version: 1 });
      return id;
    };
    const told = async () => {
      const e = await f.okay('GET', '/citizen/relief-eligibility?contract=' + ELIGIBILITY, f.citizen);
      return [e.open_request.id, e.programs.map((p: { program: { key: string }; reason_code: string }) => [p.program.key, p.reason_code])];
    };
    const id = await ask(f.svc.key),
      root = '/staff/relief-operations/' + id;
    await f.okay('POST', '/staff/relief-intakes/' + id + '/start-assessment', f.reviewer, {
      ...key('S07-ASSESSMENT-1'),
      expected_version: 2,
    });
    const d = await f.reviewed(id);
    const sent = await f.okay('POST', root + '/decision', f.reviewer, {
      ...f.decisionBody(d),
      evaluation_binding: d.make_up_evaluation.binding,
      make_up: { reason_code: 'missed_handout', note: null },
    });
    assert.equal(sent.current.intake.stage, 'make_up_pending');
    assert.deepEqual(await told(), [id, [[f.svc.key, 'RELIEF_NOT_YET_ELIGIBLE']]]);

    clock.advance(60_000);
    const newer = await ask('tulong_food');
    assert.deepEqual(await told(), [newer, [[f.svc.key, 'RELIEF_NOT_YET_ELIGIBLE']]]);

    // Approved by the second person: now there is a pack to collect.
    await secondPerson(f);
    await f.okay('POST', root + '/make-up-approval', f.sa, approval(sent.current.intake.version, true));
    assert.equal((await told())[1][0][1], 'RELIEF_PENDING_PACK');
  } finally {
    await app.close();
  }
});

// 25 Dec 2026: a request opens again when its program was archived, but nothing may be promised from that program.
it('a make-up pack of a program archived meanwhile can only be refused, and nobody waits for its next pack', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-12-10T02:00:00.000Z') });
  try {
    const f = await physicalFixture(app, { rule: ROLLING_1, stock: '20.000' }),
      root = '/staff/relief-operations/';
    await collect(f, (await f.approved()).id);
    const id = await f.intake(),
      d = await f.reviewed(id);
    const sent = await f.okay('POST', root + id + '/decision', f.reviewer, {
      ...f.decisionBody(d),
      evaluation_binding: d.make_up_evaluation.binding,
      make_up: { reason_code: 'missed_handout', note: null },
    });
    const other = await f.intake(),
      before = await f.reviewed(other);
    assert.ok(before.allowance);
    await secondPerson(f);
    await f.okay('POST', '/staff/services/' + f.svc.key + '/archive', f.sa);

    const wait = await f.call('POST', root + other + '/waiting-list', f.reviewer, {
      ...key(DECISION),
      expected_intake_version: before.intake.version,
      note: null,
    });
    assert.deepEqual([wait.statusCode, wait.json().error?.code], [404, 'RULE_PROGRAM_UNAVAILABLE'], wait.body);
    const page = await f.okay('GET', root + other + '/decision?contract=' + DECISION, f.reviewer);
    assert.deepEqual([page.allowance, page.capabilities.decline.allowed], [null, true], 'the page offers no waiting list');

    const version = sent.current.intake.version,
      approve = await f.call('POST', root + id + '/make-up-approval', f.sa, approval(version, true));
    assert.deepEqual([approve.statusCode, approve.json().error?.code], [409, 'RELIEF_PROGRAM_ARCHIVED'], approve.body);
    assert.equal(
      approve.json().error.message,
      "This program was archived, so the pack can't be handed out. Refuse it with a reason, or restore the program first.",
    );
    const refused = await f.okay(
      'POST',
      root + id + '/make-up-approval',
      f.sa,
      approval(version, false, 'SYNTHETIC: this relief has ended'),
    );
    assert.equal(refused.intake.stage, 'declined');
  } finally {
    await app.close();
  }
});

it('a refused make-up pack declines the request with the reason', async () => {
  const clock = new ManualClock('2026-12-10T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { rule: ROLLING_1, stock: '20.000' });
    await collect(f, (await f.approved()).id);
    const id = await f.intake(),
      d = await f.reviewed(id);
    const sent = await f.okay('POST', '/staff/relief-operations/' + id + '/decision', f.reviewer, {
      ...f.decisionBody(d),
      evaluation_binding: d.make_up_evaluation.binding,
      make_up: { reason_code: 'lost_or_damaged', note: 'SYNTHETIC: the pack got wet' },
    });
    await secondPerson(f);
    const blank = await f.call(
      'POST',
      '/staff/relief-operations/' + id + '/make-up-approval',
      f.sa,
      approval(sent.current.intake.version, false),
    );
    assert.equal(blank.statusCode, 400);
    const refused = await f.okay(
      'POST',
      '/staff/relief-operations/' + id + '/make-up-approval',
      f.sa,
      approval(sent.current.intake.version, false, 'SYNTHETIC: a pack was given at the evacuation centre'),
    );
    assert.equal(refused.intake.stage, 'declined');
    assert.equal(refused.manual_decision.kind, 'decline');
    Object.assign(f.citizen, bearer(await signIn(f.app, PERLITA, 'demo')));
    const own = await f.okay('GET', '/citizen/relief-intakes/' + id + '?contract=S07-OWN-RELIEF-1', f.citizen);
    assert.equal(own.stage, 'declined');
    assert.equal(own.decision.citizen_reason, 'SYNTHETIC: a pack was given at the evacuation centre');
    assert.equal(own.appeal.allowed, true);
  } finally {
    await app.close();
  }
});

// R3 (25 Dec 2026): a request has one record of what was approved for it. The refused make-up pack had left its own, so the
// approval of the family's appeal could not be saved.
it('a refused make-up pack that is appealed can be approved once the family may get its next pack, and is handed out', async () => {
  const clock = new ManualClock('2026-12-10T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { rule: ROLLING_1, stock: '20.000' });
    const first = await f.approved();
    await collect(f, first.id);
    const id = await f.intake(),
      root = '/staff/relief-operations/' + id,
      d = await f.reviewed(id);
    const sent = await f.okay('POST', root + '/decision', f.reviewer, {
      ...f.decisionBody(d),
      evaluation_binding: d.make_up_evaluation.binding,
      make_up: { reason_code: 'missed_handout', note: null },
    });
    await secondPerson(f);
    const refused = await f.okay(
      'POST',
      root + '/make-up-approval',
      f.sa,
      approval(sent.current.intake.version, false, 'SYNTHETIC: a pack was given today'),
    );
    const appealed = await f.call('POST', '/citizen/relief-intakes/' + id + '/appeal', f.citizen, {
      ...key(INTAKE),
      expected_version: refused.intake.version,
      reason: 'SYNTHETIC: we did not get a pack today, please check again',
    });
    assert.equal(appealed.statusCode, 200, appealed.body);

    // 11 Dec, 00:05 in Manila: the family may get its next pack.
    clock.set('2026-12-10T16:05:00.000Z');
    Object.assign(f.citizen, bearer(await signIn(app, PERLITA, 'demo')));
    Object.assign(f.reviewer, bearer(await signIn(app, 'viewer@milagros-admin.test')));
    const again = await f.reviewed(id);
    assert.equal(again.evaluation.status, 'eligible');
    const approved = await f.okay('POST', root + '/decision', f.reviewer, f.decisionBody(again));
    assert.equal(approved.current.intake.stage, 'approved');
    assert.equal(approved.current.manual_decision.make_up ?? null, null);
    const claims = await app.deps.store.repo(C.reliefCoverageClaims).find({ where: { intake_id: id } });
    assert.equal(claims.length, 1);
    assert.equal(claims[0]!.claim.state, 'approved');
    assert.equal(claims[0]!.claim.decision_id, approved.current.manual_decision.id);
    await collect(f, id);

    // It counts from now on: the family's next request reads this pack, and finds its approval.
    const next = await f.reviewed(await f.intake());
    assert.deepEqual(next.coverage.gaps, []);
    assert.equal(next.allowance.last_pack.intake_id, id);
    assert.equal(next.allowance.make_up_this_period, 0);
    assert.equal(next.allowance.reason_code, 'RELIEF_NOT_YET_ELIGIBLE');
  } finally {
    await app.close();
  }
});

// 26 Dec 2026: the resident read "Staff are looking at your appeal", and then an ordinary review again as soon as staff
// answered the appeal with a make-up pack, which still waits for its second person.
it('an appeal answered with a make-up pack still reads as an appeal to the resident until the second person approves', async () => {
  const clock = new ManualClock('2026-12-10T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { rule: ROLLING_1, stock: '20.000' });
    const first = await f.approved();
    await collect(f, first.id);
    const id = await f.intake(),
      root = '/staff/relief-operations/' + id;
    const makeUp = async () => {
      const d = await f.reviewed(id);
      return f.okay('POST', root + '/decision', f.reviewer, {
        ...f.decisionBody(d),
        evaluation_binding: d.make_up_evaluation.binding,
        make_up: { reason_code: 'missed_handout', note: null },
      });
    };
    const told = async () => {
      const own = await f.okay('GET', '/citizen/relief-intakes/' + id + '?contract=S07-OWN-RELIEF-1', f.citizen),
        track = await f.okay('GET', '/citizen/relief-tracking/' + id + '?contract=S07-OWN-RELIEF-2', f.citizen),
        can = await f.okay('GET', '/citizen/relief-eligibility?contract=' + ELIGIBILITY, f.citizen);
      const kinds = track.history.map((h: { kind: string }) => h.kind) as string[];
      return {
        stages: [own.stage, track.stage, can.open_request.stage],
        decision: own.decision,
        sent: own.appeal?.sent_at ? 'sent' : null,
        started: kinds.filter((k) => k === 'assessment_started').length,
        appeals: kinds.filter((k) => k === 'appeal_sent').length,
        last: kinds.at(-1),
      };
    };
    const sent = await makeUp();
    const waiting = { decision: null, started: 1, last: 'review_updated' };
    assert.deepEqual(await told(), { ...waiting, stages: ['under_review', 'under_review', 'under_review'], sent: null, appeals: 0 });
    await secondPerson(f);
    const refused = await f.okay(
      'POST',
      root + '/make-up-approval',
      f.sa,
      approval(sent.current.intake.version, false, 'SYNTHETIC: a pack was given today'),
    );
    const appealed = await f.call('POST', '/citizen/relief-intakes/' + id + '/appeal', f.citizen, {
      ...key(INTAKE),
      expected_version: refused.intake.version,
      reason: 'SYNTHETIC: we did not get a pack today, please check again',
    });
    assert.equal(appealed.statusCode, 200, appealed.body);

    const answered = await makeUp();
    assert.equal(answered.current.intake.stage, 'make_up_pending');
    const appeal = 'appeal_under_review';
    assert.deepEqual(await told(), { ...waiting, stages: [appeal, appeal, appeal], sent: 'sent', appeals: 1 });
    const ok = await f.okay('POST', root + '/make-up-approval', f.sa, approval(answered.current.intake.version, true));
    assert.equal(ok.intake.stage, 'approved');
    assert.equal((await told()).stages[0], 'approved');
  } finally {
    await app.close();
  }
});
