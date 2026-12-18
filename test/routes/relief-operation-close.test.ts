// Relief plan 4.1 (owner's decisions, 18 Dec 2026): relief operations are regular or for a disaster, and are closed with
// a reason. A closed operation takes no new requests; packs approved in it can still be handed out. Sample data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { buildDemoApp } from '../helpers.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';

it('creates regular and disaster operations, counts who closing affects, and closes one with a reason', async () => {
  const app = await buildDemoApp();
  try {
    const f = await physicalFixture(app, { stock: '20.000' });
    const now = app.deps.clock.now();
    const provenance = {
      source: 'SYNTHETIC operation',
      checked_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 86400000).toISOString(),
    };
    const data = (kind: 'regular' | 'disaster', event_id: string | null) => ({
      office_id: f.office.id,
      code: randomUUID(),
      name: 'SYNTHETIC ' + kind + ' relief',
      opens_at: now.toISOString(),
      closes_at: provenance.expires_at,
      event_id,
      active: true,
      provenance,
      kind,
    });
    const regular = await f.okay('POST', '/staff/relief-cycles', f.sa, { client_uuid: randomUUID(), data: data('regular', null) });
    assert.equal(regular.kind, 'regular');
    const noEvent = await f.call('POST', '/staff/relief-cycles', f.sa, { client_uuid: randomUUID(), data: data('disaster', null) });
    assert.equal(noEvent.statusCode, 422);
    assert.equal(noEvent.json().error.code, 'RELIEF_OPERATION_EVENT_REQUIRED');

    // One approved and one in review in the fixture's operation.
    const approved = await f.approved();
    const reviewing = await f.intake();
    await f.okay('POST', '/staff/relief-operations/' + reviewing + '/mapping', f.reviewer, f.mapBody(await f.operation(reviewing)));
    const impact = await f.okay('GET', '/staff/relief-cycles/' + f.cycle.id + '/close-impact', f.reviewer);
    assert.deepEqual([impact.open, impact.approved, impact.under_review, impact.waiting], [true, 1, 1, 0]);
    assert.deepEqual(
      impact.programs.map((p: { key: string }) => p.key),
      [f.svc.key],
    );

    // Closing needs Manage relief catalogue and a reason.
    const cycle = await f.okay('GET', '/staff/relief-cycles/' + f.cycle.id, f.sa);
    const viewer = await f.call('POST', '/staff/relief-cycles/' + f.cycle.id + '/close', f.reviewer, {
      client_uuid: randomUUID(),
      expected_version: cycle.version,
      reason: 'SYNTHETIC: the flood response ended',
    });
    assert.equal(viewer.statusCode, 403);
    const blank = await f.call('POST', '/staff/relief-cycles/' + f.cycle.id + '/close', f.sa, {
      client_uuid: randomUUID(),
      expected_version: cycle.version,
      reason: ' ',
    });
    assert.equal(blank.statusCode, 400);
    const body = { client_uuid: randomUUID(), expected_version: cycle.version, reason: 'SYNTHETIC: the flood response ended' };
    const closed = await f.okay('POST', '/staff/relief-cycles/' + f.cycle.id + '/close', f.sa, body);
    assert.equal(closed.active, false);
    assert.equal(closed.close_reason, 'SYNTHETIC: the flood response ended');
    assert.ok(closed.closed_at);
    // An exact retry answers with the record; closing again is refused.
    assert.equal((await f.okay('POST', '/staff/relief-cycles/' + f.cycle.id + '/close', f.sa, body)).version, closed.version);
    const again = await f.call('POST', '/staff/relief-cycles/' + f.cycle.id + '/close', f.sa, {
      ...body,
      client_uuid: randomUUID(),
      expected_version: closed.version,
    });
    assert.equal(again.statusCode, 409);
    assert.equal(again.json().error.code, 'RELIEF_OPERATION_CLOSED');
    assert.equal((await f.okay('GET', '/staff/relief-cycles/' + f.cycle.id + '/close-impact', f.reviewer)).open, false);

    // No new request can be put into it; the approved pack can still be handed out.
    const later = await f.operation(await f.intake());
    assert.equal(
      later.programs.some((p: { program: { key: string } }) => p.program.key === f.svc.key),
      false,
    );
    await f.reserve(approved.id);
    await f.release(approved.id);
  } finally {
    await app.close();
  }
});
