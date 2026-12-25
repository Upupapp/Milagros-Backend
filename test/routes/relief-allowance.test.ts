// Relief plan (owner's decisions D1–D10, 18 Dec 2026): allowances instead of rounds, the waiting list, one open request
// per family, and approvals that are not stranded when the rule is published again. Sample data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { buildDemoApp, bearer, signIn, PERLITA } from '../helpers.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { key } from '../relief-rules-fixtures.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { COVERAGE, DECISION } from '../../src/modules/relief-coverage/schemas.ts';
import { CONTRACT as QR } from '../../src/modules/relief-qr/schemas.ts';
import { ELIGIBILITY } from '../../src/modules/relief-intake/schemas.ts';
import { ASSESS } from '../../src/modules/relief-rules/schemas.ts';

// The sample cycle and item are checked for one day, so the route tests use a 1-day period; the 7-day and calendar
// arithmetic is in test/unit/relief-allowance.test.ts.
const ROLLING_7 = { allowance_period: 'rolling_days', allowance_days_raw: '7', allowance_count_from: 'received', repeat_rule: '' };
const ROLLING_1 = { ...ROLLING_7, allowance_days_raw: '1' };

/** Signs the resident and the reviewer in again after the clock moves on (sessions expire). */
async function fresh(f: Awaited<ReturnType<typeof physicalFixture>>) {
  Object.assign(f.citizen, bearer(await signIn(f.app, PERLITA, 'demo')));
  Object.assign(f.reviewer, bearer(await signIn(f.app, 'viewer@milagros-admin.test')));
  Object.assign(f.sa, bearer(await signIn(f.app, 'sa@milagros-admin.test')));
}
/** Reserve, release and record receipt: the family collected its pack. */
async function collect(f: Awaited<ReturnType<typeof physicalFixture>>, id: string) {
  await f.reserve(id);
  await f.release(id);
  await f.okay('POST', '/staff/relief-operations/' + id + '/receipts', f.reviewer, await f.receiveBody(id));
}

it('rolling period: collected today, the next pack waits until tomorrow on the waiting list, then is approved', async () => {
  const clock = new ManualClock('2026-12-10T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { rule: ROLLING_1, stock: '20.000' });
    const first = await f.approved();
    await collect(f, first.id);

    clock.set('2026-12-10T06:00:00.000Z');
    await fresh(f);
    const eligibility = () => f.okay('GET', '/citizen/relief-eligibility?contract=' + ELIGIBILITY, f.citizen);
    let e = await eligibility();
    assert.equal(e.open_request, null);
    assert.equal(e.programs[0].can_get_now, false);
    assert.equal(e.programs[0].next_pack_date, '2026-12-11');
    assert.equal(e.programs[0].last_pack_date, '2026-12-10');
    assert.match(e.programs[0].allowance_text, /every 1 day$/);

    const second = await f.intake(),
      root = '/staff/relief-operations/' + second;
    const d = await f.reviewed(second);
    assert.equal(d.evaluation.status, 'ineligible');
    assert.equal(d.allowance.reason_code, 'RELIEF_NOT_YET_ELIGIBLE');
    assert.equal(d.allowance.next_pack_date, '2026-12-11');
    assert(d.evaluation.reasons.some((r: { code: string }) => r.code === 'RELIEF_NOT_YET_ELIGIBLE'));
    assert.equal(d.capabilities.approve.allowed, false);

    const waiting = await f.okay('POST', root + '/waiting-list', f.reviewer, {
      ...key(DECISION),
      expected_intake_version: d.intake.version,
      note: null,
    });
    assert.equal(waiting.stage, 'waiting');
    assert.equal(waiting.eligible_from, '2026-12-11');
    const own = await f.okay('GET', '/citizen/relief-intakes/' + second + '?contract=S07-OWN-RELIEF-1', f.citizen);
    assert.equal(own.stage, 'waiting');
    assert.equal(own.eligible_from, '2026-12-11');
    e = await eligibility();
    assert.equal(e.open_request.stage, 'waiting');
    const listed = (stage?: string) =>
      f
        .okay('GET', '/staff/relief-intakes?contract=S07-ASSESSMENT-1' + (stage ? '&stage=' + stage : ''), f.reviewer)
        .then((q) => q.items.map((i: { intake: { id: string } }) => i.intake.id));
    assert.deepEqual(await listed('waiting'), [second]);
    assert(!(await listed()).includes(second));

    // 11 Dec, 00:05 in Manila: back to review by itself, and it can be approved.
    clock.set('2026-12-10T16:05:00.000Z');
    await fresh(f);
    assert.deepEqual(await listed('waiting'), []);
    assert((await listed()).includes(second));
    const again = await f.okay('GET', root + '/decision?contract=' + DECISION, f.reviewer);
    assert.equal(again.intake.stage, 'under_review');
    assert.equal(again.allowance.reason_code, 'OK');
    assert.equal(again.evaluation.status, 'eligible');
    const approved = await f.okay('POST', root + '/decision', f.reviewer, f.decisionBody(again));
    assert.equal(approved.current.intake.stage, 'approved');
  } finally {
    await app.close();
  }
});

it('a pack not yet collected blocks a second approval, and a family has one open request', async () => {
  const clock = new ManualClock('2026-12-10T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { rule: ROLLING_7, stock: '20.000' });
    const first = await f.approved();
    // The family can't send another request while the first is open.
    const draft = await f.okay('POST', '/citizen/relief-intakes', f.citizen, {
      ...key('S07-INTAKE-1'),
      need: 'Sample second need',
      program_key: null,
      catalogue_choice: null,
    });
    const sent = await f.call('POST', '/citizen/relief-intakes/' + draft.current.id + '/submit', f.citizen, {
      ...key('S07-INTAKE-1'),
      expected_version: 1,
    });
    assert.equal(sent.statusCode, 409);
    assert.equal(sent.json().error.code, 'RELIEF_REQUEST_ALREADY_OPEN');
    assert.equal(sent.json().error.details.reason.existing_intake_id, first.id);
    // A request sent before that rule still can't get a second pack while the first waits to be collected.
    const second = await f.intake(),
      d = await f.reviewed(second);
    assert.equal(d.allowance.reason_code, 'RELIEF_PENDING_PACK');
    assert.equal(d.allowance.pending.intake_id, first.id);
    assert.equal(d.evaluation.status, 'ineligible');
    const wait = await f.call('POST', '/staff/relief-operations/' + second + '/waiting-list', f.reviewer, {
      ...key(DECISION),
      expected_intake_version: d.intake.version,
      note: null,
    });
    assert.equal(wait.statusCode, 409);
    assert.equal(wait.json().error.code, 'RELIEF_WAITING_NOT_NEEDED');
  } finally {
    await app.close();
  }
});

it('an approval is not stranded when the rule is published again for a new operation; stopping the rule does strand it', async () => {
  const clock = new ManualClock('2026-12-10T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { stock: '20.000' });
    const { id } = await f.approved();
    const qr = '/citizen/own-relief-intakes/' + id + '/distribution-reference',
      own = await f.okay('GET', qr + '?contract=' + QR, f.citizen),
      minted = await f.okay('POST', qr, f.citizen, {
        contract: QR,
        client_uuid: randomUUID(),
        expected_intake_version: own.intake.version,
        replace_reference: null,
      });
    const provenance = {
      source: 'Sample operation',
      checked_at: clock.now().toISOString(),
      expires_at: new Date(clock.now().getTime() + 86400000).toISOString(),
    };
    const next = await f.okay('POST', '/staff/relief-cycles', f.sa, {
      client_uuid: randomUUID(),
      data: {
        office_id: f.office.id,
        code: randomUUID(),
        name: 'Sample flood relief',
        opens_at: clock.now().toISOString(),
        closes_at: provenance.expires_at,
        event_id: null,
        active: true,
        provenance,
      },
    });
    await f.save({ ...f.form, cycle_id: next.id });
    await f.publish();

    const impact = await f.okay('GET', f.path + '/revoke-impact?contract=S07-PROGRAM-RULES-2', f.reviewer);
    assert.equal(impact.approved, 1);
    assert.equal(impact.under_review, 0);

    // Still the same item and unit: the pack can be reserved and handed out, and the code still resolves.
    const c = await f.context(id);
    assert.equal(c.approved.source_status, 'current');
    await f.reserve(id);
    const resolved = await f.okay('POST', '/staff/relief-distribution-references/resolve', f.reviewer, {
      contract: QR,
      reference: minted.current.reference.code,
      expected_program_key: f.svc.key,
    });
    assert.equal(resolved.result, 'matched');

    const head = await f.okay('GET', f.path + '?contract=S07-PROGRAM-RULES-2', f.reviewer);
    await f.okay('POST', f.path + '/revoke', f.reviewer, {
      ...key(),
      expected_record_version: head.head.version,
      expected_active_revision: head.head.active.revision,
      reason: 'Sample: stop giving relief now',
    });
    const after = await f.context(id);
    assert.equal(after.approved.source_status, 'changed');
    assert.equal(after.capabilities.release.allowed, false);
  } finally {
    await app.close();
  }
});

it('live test G1.7 (24 Dec 2026): staff take a request off the waiting list; it is back to review now and decided as any other', async () => {
  const clock = new ManualClock('2026-12-10T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { rule: ROLLING_1, stock: '20.000' });
    const first = await f.approved();
    await collect(f, first.id);
    const second = await f.intake(),
      root = '/staff/relief-operations/' + second;
    const d = await f.reviewed(second);
    const back = (headers: Record<string, string>, version: number) =>
      f.call('POST', root + '/waiting-list/back-to-review', headers, { ...key(DECISION), expected_intake_version: version, note: null });
    // Not on the list yet: refused.
    const early = await back(f.reviewer, d.intake.version);
    assert.equal(early.statusCode, 409, early.body);
    assert.equal(early.json().error.code, 'DECISION_STAGE_REQUIRED');
    const waiting = await f.okay('POST', root + '/waiting-list', f.reviewer, {
      ...key(DECISION),
      expected_intake_version: d.intake.version,
      note: null,
    });
    assert.equal(waiting.stage, 'waiting');
    const stale = await back(f.reviewer, d.intake.version);
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().error.code, 'DECISION_CHANGED');
    const taken = await back(f.reviewer, waiting.intake_version);
    assert.equal(taken.statusCode, 200, taken.body);
    assert.equal(taken.json().stage, 'under_review');
    assert.equal(taken.json().intake_version, waiting.intake_version + 1);
    // Back in To review before 11 Dec: the family reads Under review, and staff decide it (here, a decline).
    const own = await f.okay('GET', '/citizen/relief-intakes/' + second + '?contract=S07-OWN-RELIEF-1', f.citizen);
    assert.equal(own.stage, 'under_review');
    assert.equal(own.eligible_from, null);
    const again = await f.okay('GET', root + '/decision?contract=' + DECISION, f.reviewer);
    assert.equal(again.intake.stage, 'under_review');
    assert.equal(again.capabilities.decline.allowed, true);
    const declined = await f.okay('POST', root + '/decision', f.reviewer, {
      ...f.decisionBody(again),
      decision: 'decline',
      evaluation_binding: null,
      lines: [],
      citizen_reason: 'SYNTHETIC: the family already has its pack for this period',
    });
    assert.equal(declined.current.intake.stage, 'declined');
    assert.equal((await back(f.reviewer, declined.current.intake.version)).json().error.code, 'DECISION_STAGE_REQUIRED');
  } finally {
    await app.close();
  }
});

it('live test G1.7 (24 Dec 2026): the decision context says when "Take it off the waiting list" is open', async () => {
  const clock = new ManualClock('2026-12-10T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { rule: ROLLING_1, stock: '20.000' });
    const first = await f.approved();
    await collect(f, first.id);
    const second = await f.intake(),
      root = '/staff/relief-operations/' + second;
    const context = () => f.okay('GET', root + '/decision?contract=' + DECISION, f.reviewer);
    // Under review: not on the list, so the action is closed and says why.
    const d = await f.reviewed(second);
    assert.equal(d.capabilities.back_to_review.allowed, false);
    assert.deepEqual(
      d.capabilities.back_to_review.reasons.map((r: { code: string }) => r.code),
      ['DECISION_STAGE_REQUIRED'],
    );
    // On the waiting list, with Approve relief: open, and the server takes it.
    const waiting = await f.okay('POST', root + '/waiting-list', f.reviewer, {
      ...key(DECISION),
      expected_intake_version: d.intake.version,
      note: null,
    });
    const listed = await context();
    assert.equal(listed.intake.stage, 'waiting');
    assert.deepEqual(listed.capabilities.back_to_review, { allowed: true, reasons: [] });
    assert.equal(listed.capabilities.approve.allowed, false);
    assert.equal(listed.capabilities.decline.allowed, false);
    await f.okay('POST', root + '/waiting-list/back-to-review', f.reviewer, {
      ...key(DECISION),
      expected_intake_version: waiting.intake_version,
      note: null,
    });
    // Back in To review: closed again.
    const again = await context();
    assert.equal(again.intake.stage, 'under_review');
    assert.equal(again.capabilities.back_to_review.allowed, false);
    assert.equal(again.capabilities.back_to_review.reasons[0].code, 'DECISION_STAGE_REQUIRED');
  } finally {
    await app.close();
  }
});

// R3 (25 Dec 2026): a waiting request goes back to review by itself on its date, but its program couldn't be chosen again then,
// nor its past relief checked. A family whose record had changed while it waited could not be decided at all.
it('once its date has come, a waiting request can be matched and checked again as any other under review', async () => {
  const clock = new ManualClock('2026-12-10T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { rule: ROLLING_1, stock: '20.000' });
    await collect(f, (await f.approved()).id);
    const id = await f.intake(),
      root = '/staff/relief-operations/' + id,
      d = await f.reviewed(id),
      coverage = () => f.okay('GET', root + '/coverage-context?contract=' + COVERAGE, f.reviewer);
    await f.okay('POST', root + '/waiting-list', f.reviewer, {
      ...key(DECISION),
      expected_intake_version: d.intake.version,
      note: null,
    });
    // While it waits there is nothing to choose or to check.
    const early = await f.call('GET', root + '?contract=' + ASSESS, f.reviewer);
    assert.equal(early.statusCode, 409, early.body);
    assert.equal(early.json().error.code, 'ASSESSMENT_STAGE_REQUIRED');
    const listed = await coverage();
    assert.equal(listed.intake_stage, 'waiting');
    assert.equal(listed.capabilities.review.allowed, false);
    await f.okay('PUT', '/citizen/household', f.citizen, { household: { complete_address: 'SYNTHETIC corrected address' } });

    // 11 Dec, 00:05 in Manila.
    clock.set('2026-12-10T16:05:00.000Z');
    await fresh(f);
    assert.equal((await coverage()).intake_stage, 'under_review');
    const again = await f.reviewed(id);
    assert.equal(again.intake.stage, 'under_review');
    assert.equal(again.evaluation.status, 'eligible');
    const approved = await f.okay('POST', root + '/decision', f.reviewer, f.decisionBody(again));
    assert.equal(approved.current.intake.stage, 'approved');
  } finally {
    await app.close();
  }
});
