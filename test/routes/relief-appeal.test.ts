// Relief plan 4.8 (owner's decision D7, 18 Dec 2026): a declined relief request may be appealed once, within 30 days
// (Manila, inclusive), and staff decide it again: "Approve on appeal" or "Keep the decline". Sample data only.
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { buildDemoApp, bearer, signIn, PERLITA } from '../helpers.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { key } from '../relief-rules-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { MAPPING_RECOVERY } from '../../src/modules/relief-coverage/schemas.ts';
import { INTAKE } from '../../src/modules/relief-intake/schemas.ts';
import { reliefAppealLastDay } from '../../src/modules/relief-intake/service.ts';
import { ASSESS } from '../../src/modules/relief-rules/schemas.ts';

const OWN = '?contract=S07-OWN-RELIEF-1';
type Fixture = Awaited<ReturnType<typeof physicalFixture>>;

async function fresh(f: Fixture) {
  Object.assign(f.citizen, bearer(await signIn(f.app, PERLITA, 'demo')));
  Object.assign(f.reviewer, bearer(await signIn(f.app, 'viewer@milagros-admin.test')));
}
/** A request, reviewed and declined by staff with a reason for the family. */
async function declined(f: Fixture) {
  const id = await f.intake(),
    d = await f.reviewed(id);
  await f.okay('POST', '/staff/relief-operations/' + id + '/decision', f.reviewer, {
    ...f.decisionBody(d),
    decision: 'decline',
    evaluation_binding: null,
    lines: [],
    citizen_reason: 'SYNTHETIC: the family was not found on the list',
  });
  return id;
}
const appeal = (f: Fixture, id: string, version: number, reason = 'SYNTHETIC: we are on the barangay list, please check again') =>
  f.call('POST', '/citizen/relief-intakes/' + id + '/appeal', f.citizen, { ...key(INTAKE), expected_version: version, reason });

it('the last day to appeal is 30 days after the decline, in Manila', () => {
  assert.equal(reliefAppealLastDay('2026-12-01T02:00:00.000Z'), '2026-12-31');
  // 11 PM on 1 Dec in Manila is still 1 Dec there.
  assert.equal(reliefAppealLastDay('2026-12-01T15:00:00.000Z'), '2026-12-31');
  assert.equal(reliefAppealLastDay('2026-12-01T16:30:00.000Z'), '2027-01-01');
});

it('a decline can be appealed once; staff approve it on appeal', async () => {
  const clock = new ManualClock('2026-12-01T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { stock: '20.000' });
    // Relief plan 6.2: the app shows the family size above the form.
    const ctx = await f.okay('GET', '/citizen/relief-intake-context?contract=S07-INTAKE-1', f.citizen);
    assert.ok(Number.isInteger(ctx.family.members) && ctx.family.members > 0);
    const id = await declined(f);
    let own = await f.okay('GET', '/citizen/relief-intakes/' + id + OWN, f.citizen);
    assert.equal(own.stage, 'declined');
    assert.deepEqual(own.appeal, { allowed: true, last_day: '2026-12-31', sent_at: null, reason: null, operation_ended: false });

    // The sample cycle and item are checked for one day, so staff decide the same day (day 30 is in the next test).
    const short = await appeal(f, id, own.version, 'too short');
    assert.equal(short.statusCode, 400, short.body);
    const sent = await appeal(f, id, own.version);
    assert.equal(sent.statusCode, 200, sent.body);
    own = sent.json().current;
    assert.equal(own.stage, 'appeal_under_review');
    assert.equal(own.appeal.allowed, false);
    assert.match(own.appeal.reason, /barangay list/);

    // Staff see it in To review, with the appeal and the decline it answers.
    const queue = await f.okay('GET', '/staff/relief-intakes?contract=S07-ASSESSMENT-1', f.reviewer);
    assert(queue.items.some((i: { intake: { id: string } }) => i.intake.id === id));
    const d = await f.okay('GET', '/staff/relief-operations/' + id + '/decision?contract=S07-RELIEF-DECISION-1', f.reviewer);
    assert.equal(d.intake.stage, 'appeal_under_review');
    assert.equal(d.manual_decision.kind, 'decline');
    assert.match(d.appeal.reason, /barangay list/);
    assert.equal(d.capabilities.approve.allowed, true);

    // A second appeal is refused, even after staff decide.
    const again = await appeal(f, id, own.version);
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().error.code, 'RELIEF_APPEAL_ALREADY_USED');

    const approved = await f.okay('POST', '/staff/relief-operations/' + id + '/decision', f.reviewer, f.decisionBody(d));
    assert.equal(approved.current.intake.stage, 'approved');
    assert.equal(approved.current.manual_decision.kind, 'approve');
    const decisions = await app.deps.store.repo(C.reliefDecisions).find({ where: { intake_id: id } });
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0]!.earlier![0]!.kind, 'decline');
    own = await f.okay('GET', '/citizen/relief-intakes/' + id + OWN, f.citizen);
    assert.equal(own.stage, 'approved');
    assert.equal(own.appeal.allowed, false);
    const later = await appeal(f, id, own.version);
    assert.equal(later.statusCode, 409);
    assert.equal(later.json().error.code, 'RELIEF_APPEAL_ALREADY_USED');
  } finally {
    await app.close();
  }
});

it('day 30 is allowed and day 31 refused; staff may keep the decline on appeal, with a reason', async () => {
  const clock = new ManualClock('2026-12-01T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { stock: '20.000' });
    // An operation still running on day 30: once it has ended no appeal is taken (live test 24 Dec 2026, next test).
    for (const c of await app.deps.store.repo(C.reliefCycles).find({})) {
      const later = await app.deps.store.repo(C.reliefCycles).update(c.id, { closes_at: '2027-01-31T00:00:00.000Z' }, c.version);
      // The mapping names the cycle's version: keep the fixture's copy current.
      if (c.id === f.cycle.id) f.cycle.version = later.version;
    }
    const late = await declined(f),
      lateOwn = await f.okay('GET', '/citizen/relief-intakes/' + late + OWN, f.citizen);
    const onTime = await declined(f),
      onTimeOwn = await f.okay('GET', '/citizen/relief-intakes/' + onTime + OWN, f.citizen);
    const notDeclined = await f.intake(),
      notDeclinedOwn = await f.okay('GET', '/citizen/relief-intakes/' + notDeclined + OWN, f.citizen);
    // Relief plan 4.10: the Sakuna summary's requests waiting are the families' requests to review (here, one).
    const summary = await f.okay('GET', '/staff/sakuna-analytics/summary', f.sa);
    assert.equal(summary.relief.data.pending_review, 1);
    // With a barangay chosen: the requests of its own families (30 Dec 2026).
    const home = (await app.deps.store.repo(C.reliefIntakes).require(notDeclined)).barangay_id,
      other = (await app.deps.store.repo(C.barangays).find({})).find((b) => b.id !== home)!.id;
    for (const [id, n] of [
      [home, 1],
      [other, 0],
    ] as const) {
      const one = (await f.okay('GET', '/staff/sakuna-analytics/summary?barangay_id=' + id, f.sa)).relief.data;
      assert.deepEqual([one.pending_review, one.pending_review_reason], [n, null]);
    }
    const early = await appeal(f, notDeclined, notDeclinedOwn.version);
    assert.equal(early.statusCode, 409);
    assert.equal(early.json().error.code, 'DECISION_STAGE_REQUIRED');

    // Day 30: 31 Dec, 11 PM in Manila.
    clock.set('2026-12-31T15:00:00.000Z');
    await fresh(f);
    assert.equal((await appeal(f, onTime, onTimeOwn.version)).statusCode, 200);
    // Day 31: 1 Jan, 12:30 AM in Manila.
    clock.set('2026-12-31T16:30:00.000Z');
    await fresh(f);
    assert.equal((await f.okay('GET', '/citizen/relief-intakes/' + late + OWN, f.citizen)).appeal.allowed, false);
    const closed = await appeal(f, late, lateOwn.version);
    assert.equal(closed.statusCode, 409);
    assert.equal(closed.json().error.code, 'RELIEF_APPEAL_WINDOW_CLOSED');
    assert.equal(closed.json().error.details.reason.last_day, '2026-12-31');
  } finally {
    await app.close();
  }
  const clock2 = new ManualClock('2026-12-01T02:00:00.000Z'),
    app2 = await buildDemoApp({}, { clock: clock2 });
  try {
    const f = await physicalFixture(app2, { stock: '20.000' });
    const id = await declined(f),
      own = await f.okay('GET', '/citizen/relief-intakes/' + id + OWN, f.citizen);
    assert.equal((await appeal(f, id, own.version)).statusCode, 200);
    const d = await f.okay('GET', '/staff/relief-operations/' + id + '/decision?contract=S07-RELIEF-DECISION-1', f.reviewer);
    const kept = await f.okay('POST', '/staff/relief-operations/' + id + '/decision', f.reviewer, {
      ...f.decisionBody(d),
      decision: 'decline',
      evaluation_binding: null,
      lines: [],
      citizen_reason: 'SYNTHETIC: checked again; the family received a pack this week',
    });
    assert.equal(kept.current.intake.stage, 'declined');
    const now = await f.okay('GET', '/citizen/relief-intakes/' + id + OWN, f.citizen);
    assert.equal(now.stage, 'declined');
    assert.equal(now.decision.citizen_reason, 'SYNTHETIC: checked again; the family received a pack this week');
    assert.equal(now.appeal.allowed, false);
  } finally {
    await app2.close();
  }
});

it('live test G2.8 (24 Dec 2026): once the operation has ended, an appeal is still taken within 30 days and staff can answer it', async () => {
  const clock = new ManualClock('2026-12-01T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { stock: '20.000' });
    const appealed = await declined(f),
      unappealed = await declined(f),
      waiting = await f.intake();
    await f.reviewed(waiting);
    const own = await f.okay('GET', '/citizen/relief-intakes/' + appealed + OWN, f.citizen);
    assert.equal((await appeal(f, appealed, own.version)).statusCode, 200);
    // The operation closes a day after it opened (the fixture): two days on, it has ended.
    clock.advance(2 * 86400000);
    await fresh(f);
    const before = await f.okay('GET', '/citizen/relief-intakes/' + unappealed + OWN, f.citizen);
    // The owner's 30 days hold after the operation ends; the app and portal are told it has ended.
    assert.equal(before.appeal.allowed, true);
    assert.equal(before.appeal.operation_ended, true);
    assert.equal((await appeal(f, unappealed, before.version)).statusCode, 200);

    const decision = (id: string) =>
      f.okay('GET', '/staff/relief-operations/' + id + '/decision?contract=S07-RELIEF-DECISION-1', f.reviewer);
    const decline = (d: Awaited<ReturnType<typeof decision>>, reason: string) =>
      f.call('POST', '/staff/relief-operations/' + d.intake.id + '/decision', f.reviewer, {
        ...f.decisionBody(d),
        decision: 'decline',
        evaluation_binding: null,
        lines: [],
        citizen_reason: reason,
      });
    for (const [id, stage] of [
      [appealed, 'appeal_under_review'],
      [unappealed, 'appeal_under_review'],
      [waiting, 'under_review'],
    ] as const) {
      const d = await decision(id);
      assert.equal(d.intake.stage, stage);
      assert.equal(d.operation.ended, true);
      assert.equal(d.evaluation.status, 'needs_configuration');
      assert.equal(d.capabilities.approve.allowed, false);
      assert.equal(d.capabilities.decline.allowed, true);
      // No current evaluation to bind to (needs_configuration): an approve naming the last binding seen is refused.
      const approve = await f.call('POST', '/staff/relief-operations/' + id + '/decision', f.reviewer, {
        ...f.decisionBody(d),
        evaluation_binding: d.evaluation.binding ?? 'SYNTHETIC-earlier-binding',
      });
      assert.equal(approve.statusCode, 409, approve.body);
      assert.equal(approve.json().error.code, 'DECISION_CONFIGURATION_CHANGED');
      const kept = await decline(d, 'SYNTHETIC: this relief operation has ended; send a new request for the next one');
      assert.equal(kept.statusCode, 200, kept.body);
      assert.equal(kept.json().current.intake.stage, 'declined');
    }
    // The appeal is answered: the family's request reads declined, with the reason, and is no longer open.
    const now = await f.okay('GET', '/citizen/relief-intakes/' + appealed + OWN, f.citizen);
    assert.equal(now.stage, 'declined');
    assert.match(now.decision.citizen_reason, /operation has ended/);
    assert.equal(now.appeal.allowed, false);
  } finally {
    await app.close();
  }
});

it('a request nobody had matched before its operation ended still goes into it, to be declined (26 Dec 2026)', async () => {
  const clock = new ManualClock('2026-12-01T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { stock: '20.000' }),
      id = await f.intake(),
      root = '/staff/relief-operations/' + id;
    // The operation closes a day after it opened, and its dates were checked until then (the fixture): two days on.
    clock.advance(2 * 86400000);
    await fresh(f);
    const matched = await f.okay('POST', root + '/mapping', f.reviewer, f.mapBody(await f.operation(id)));
    assert.equal(matched.current.mapping.cycle.id, f.cycle.id);
    const d = await f.okay('GET', root + '/decision?contract=S07-RELIEF-DECISION-1', f.reviewer);
    assert.equal(d.operation.ended, true);
    assert.equal(d.capabilities.approve.allowed, false, 'nothing can be given from it');
    const declined = await f.call('POST', root + '/decision', f.reviewer, {
      ...f.decisionBody(d),
      decision: 'decline',
      evaluation_binding: null,
      lines: [],
      citizen_reason: 'SYNTHETIC: this relief operation has ended; send a new request for the next one',
    });
    assert.equal(declined.statusCode, 200, declined.body);
    assert.equal(declined.json().current.intake.stage, 'declined');
  } finally {
    await app.close();
  }
});

// R3 (25 Dec 2026): a change in the family's record since the decline asks for the program to be chosen again (step 2), which
// was closed during an appeal: staff could neither approve the appeal nor keep the decline, for good.
it('after the family corrects its address, its appeal can be answered: the decline kept, or the program chosen again', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-12-01T02:00:00.000Z') });
  try {
    const f = await physicalFixture(app, { stock: '20.000' }),
      keep = await declined(f),
      give = await declined(f),
      root = '/staff/relief-operations/',
      decision = (id: string) => f.okay('GET', root + id + '/decision?contract=S07-RELIEF-DECISION-1', f.reviewer),
      own = (id: string) => f.okay('GET', '/citizen/relief-intakes/' + id + OWN, f.citizen);
    // Declined and not appealed: nothing is chosen again.
    const early = await f.call('GET', root + give + '?contract=' + ASSESS, f.reviewer);
    assert.equal(early.statusCode, 409, early.body);
    assert.equal(early.json().error.code, 'ASSESSMENT_STAGE_REQUIRED');
    for (const id of [keep, give]) assert.equal((await appeal(f, id, (await own(id)).version)).statusCode, 200);
    await f.okay('PUT', '/citizen/household', f.citizen, { household: { complete_address: 'SYNTHETIC corrected address' } });

    // "Keep the decline" gives nothing, so nothing that changed stops it. An approval still needs the program chosen again.
    const d = await decision(keep);
    assert.equal(d.evaluation.status, 'needs_configuration');
    assert.equal(d.operation.ended, false);
    assert.equal(d.capabilities.approve.allowed, false);
    assert.equal(d.capabilities.decline.allowed, true);
    const approve = await f.call('POST', root + keep + '/decision', f.reviewer, {
      ...f.decisionBody(d),
      evaluation_binding: 'SYNTHETIC-earlier-binding',
    });
    assert.equal(approve.statusCode, 409, approve.body);
    assert.equal(approve.json().error.code, 'DECISION_CONFIGURATION_CHANGED');
    const kept = await f.okay('POST', root + keep + '/decision', f.reviewer, {
      ...f.decisionBody(d),
      decision: 'decline',
      evaluation_binding: null,
      lines: [],
      citizen_reason: 'SYNTHETIC: checked again; the family lives outside the area of this relief',
    });
    assert.equal(kept.current.intake.stage, 'declined');

    // Step 2 again. A lost answer can still be looked up, and the family goes on reading its appeal.
    const mapping = f.mapBody(await f.operation(give));
    await f.okay('POST', root + give + '/mapping', f.reviewer, mapping);
    const recovered = await f.okay(
      'GET',
      '/staff/relief-mapping-command-tracking/' + mapping.client_uuid + '?contract=' + MAPPING_RECOVERY,
      f.reviewer,
    );
    assert.equal(recovered.current.intake.stage, 'appeal_under_review');
    assert.equal(recovered.current.manual_decision.kind, 'decline');
    // The portal takes "allowed" with Under review only, and shows nothing from it.
    assert.equal(recovered.current.capabilities.map.allowed, false);
    assert.equal((await own(give)).stage, 'appeal_under_review');
    const listed = await f.okay('GET', '/staff/relief-intakes?contract=S07-ASSESSMENT-1', f.reviewer);
    assert(listed.items.some((i: { intake: { id: string } }) => i.intake.id === give));

    // Chosen and checked again: approved as any other.
    const again = await f.reviewed(give);
    assert.equal(again.intake.stage, 'appeal_under_review');
    assert.equal(again.capabilities.approve.allowed, true);
    const approved = await f.okay('POST', root + give + '/decision', f.reviewer, f.decisionBody(again));
    assert.equal(approved.current.intake.stage, 'approved');
    assert.equal((await own(give)).stage, 'approved');
    assert.equal((await f.context(give)).capabilities.reserve.allowed, true);
  } finally {
    await app.close();
  }
});

// 25 Dec 2026: once the typhoon is over its program is archived. That closed every page of the requests matched to it, so an
// appeal stayed under review for good, and the family could not send a new request.
it('after its program is archived, an appeal or a request can be declined or matched to another program, never approved', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-12-01T02:00:00.000Z') });
  try {
    const f = await physicalFixture(app, { stock: '20.000' }),
      root = '/staff/relief-operations/',
      appealed = await declined(f),
      open = await f.intake();
    await f.reviewed(open);
    const own = await f.okay('GET', '/citizen/relief-intakes/' + appealed + OWN, f.citizen);
    assert.equal((await appeal(f, appealed, own.version)).statusCode, 200);
    // Paused, then resumed: the reason says so while it lasts (26 Dec 2026).
    const why = async (id: string) =>
      (await f.okay('GET', root + id + '/decision?contract=S07-RELIEF-DECISION-1', f.reviewer)).evaluation.reasons.map(
        (r: { code: string }) => r.code,
      ) as string[];
    await f.okay('POST', '/staff/services/' + f.svc.key + '/pause', f.sa);
    assert.ok((await why(open)).includes('RELIEF_PROGRAM_PAUSED'));
    await f.okay('POST', '/staff/services/' + f.svc.key + '/resume', f.sa);
    assert.ok(!(await why(open)).some((code) => code.startsWith('RELIEF_PROGRAM_')));
    await f.okay('POST', '/staff/services/' + f.svc.key + '/archive', f.sa);

    for (const [id, stage] of [
      [appealed, 'appeal_under_review'],
      [open, 'under_review'],
    ] as const) {
      const d = await f.okay('GET', root + id + '/decision?contract=S07-RELIEF-DECISION-1', f.reviewer);
      assert.deepEqual([d.intake.stage, d.operation.ended, d.evaluation.status], [stage, false, 'needs_configuration']);
      assert.deepEqual([d.capabilities.approve.allowed, d.capabilities.decline.allowed], [false, true]);
      assert.ok((await why(id)).includes('RELIEF_PROGRAM_ARCHIVED'));
      const approve = await f.call('POST', root + id + '/decision', f.reviewer, {
        ...f.decisionBody(d),
        evaluation_binding: 'SYNTHETIC-earlier-binding',
      });
      assert.deepEqual([approve.statusCode, approve.json().error?.code], [409, 'DECISION_CONFIGURATION_CHANGED'], approve.body);
      // Step 2 opens, to choose another program: the archived one is not offered.
      const step2 = await f.operation(id);
      assert.equal(step2.mapping.program.key, f.svc.key);
      assert.ok(!step2.programs.some((p: { program: { key: string } }) => p.program.key === f.svc.key));
      const body = {
        ...f.decisionBody(d),
        decision: 'decline',
        evaluation_binding: null,
        lines: [],
        citizen_reason: 'SYNTHETIC: this relief has ended; please send a new request',
      };
      assert.equal((await f.okay('POST', root + id + '/decision', f.reviewer, body)).current.intake.stage, 'declined');
      // Its answer got lost: it can still be looked up.
      const lost = await f.okay(
        'GET',
        '/staff/relief-decision-commands/' + body.client_uuid + '?contract=S07-RELIEF-DECISION-1',
        f.reviewer,
      );
      assert.equal(lost.current.intake.stage, 'declined');
    }
  } finally {
    await app.close();
  }
});

// 26 Dec 2026: the desk read "changed after approval" for a program that was only paused, and nobody knew where to look.
it('a pack approved before its program was paused or archived says so at the hand-out, and can be cancelled', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-12-01T02:00:00.000Z') });
  try {
    const f = await physicalFixture(app, { stock: '20.000' }),
      { id } = await f.approved(),
      move = (to: string) => f.okay('POST', '/staff/services/' + f.svc.key + '/' + to, f.sa),
      desk = async () => {
        const c = await f.context(id);
        return [c.approved.reasons.map((r: { code: string }) => r.code), c.capabilities.reserve.allowed, c.capabilities.cancel.allowed];
      };
    assert.deepEqual(await desk(), [[], true, true]);
    await move('pause');
    assert.deepEqual(await desk(), [['APPROVED_PROGRAM_PAUSED'], false, true]);
    await move('resume');
    assert.deepEqual(await desk(), [[], true, true]);
    await move('archive');
    assert.deepEqual(await desk(), [['APPROVED_PROGRAM_ARCHIVED'], false, true]);
  } finally {
    await app.close();
  }
});
