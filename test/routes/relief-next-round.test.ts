// Sakuna live test S7.11 (25 Dec 2026): starting the next relief round moved each program in two calls (save the
// allowance with the new operation, then publish it). Leaving between them left the draft unpublished, the program in the
// old round, and closing the old round was still allowed. Now the move is one step, a half-done move is reported, and
// closing waits for it. Sample data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp } from '../helpers.ts';
import { ruleFixture, key } from '../relief-rules-fixtures.ts';
import { C } from '../../src/data/collections.ts';

describe('relief next round: moving a program to the new operation', () => {
  let app: FastifyInstance, f: Awaited<ReturnType<typeof ruleFixture>>, next: { id: string; version: number };
  beforeEach(async () => {
    app = await buildDemoApp();
    f = await ruleFixture(app);
    await f.save();
    await f.publish();
    const now = app.deps.clock.now();
    const expires = new Date(now.getTime() + 86400000).toISOString();
    next = await f.okay('POST', '/staff/relief-cycles', f.sa, {
      client_uuid: randomUUID(),
      data: {
        office_id: f.office.id,
        code: randomUUID(),
        name: 'Sample next round',
        opens_at: now.toISOString(),
        closes_at: expires,
        event_id: null,
        active: true,
        provenance: { source: 'Sample operation', checked_at: now.toISOString(), expires_at: expires },
      },
    });
  });
  afterEach(() => app.close());
  const moveBody = (c: Awaited<ReturnType<typeof f.context>>, cycle_id = next.id) => ({
    ...key(),
    expected_record_version: c.head.version,
    expected_draft_version: c.head.draft.version,
    expected_active_revision: c.head.active.revision,
    cycle_id,
  });
  const close = async (id: string) => {
    const cycle = await f.okay('GET', '/staff/relief-cycles/' + id, f.sa);
    return f.call('POST', '/staff/relief-cycles/' + id + '/close', f.sa, {
      client_uuid: randomUUID(),
      expected_version: cycle.version,
      reason: 'Sample: the round is over',
    });
  };

  it('moves a program in one step: saved and published together, nothing left waiting', async () => {
    const before = await f.context();
    assert.equal(before.draft_pending, null);
    const historyBefore = before.history.length;
    const moved = await f.okay('POST', f.path + '/move', f.reviewer, moveBody(before));
    assert.equal(moved.original.kind, 'publish');
    assert.equal(moved.current.head.active.material.cycle_id, next.id);
    assert.equal(moved.current.head.draft.form.cycle_id, next.id);
    assert.equal(moved.current.draft_pending, null);
    assert.deepEqual(
      moved.current.history.slice(historyBefore).map((h: { action: string }) => h.action),
      ['save_draft', 'publish'],
    );
    // Only the operation changed in what families get.
    const { cycle_id: _a, ...was } = before.head.active.material,
      { cycle_id: _b, ...now } = moved.current.head.active.material;
    assert.deepEqual(now, was);
    // An exact resend answers the same, with no second publish.
    const body = moveBody(before);
    const sent = await f.call('POST', f.path + '/move', f.reviewer, body);
    assert.equal(sent.statusCode, 409, sent.body);
    assert.equal(sent.json().error.code, 'RULE_VERSION_CONFLICT');
    const c = await f.context();
    const once = moveBody(c);
    const first = await f.okay('POST', f.path + '/move', f.reviewer, once);
    const again = await f.okay('POST', f.path + '/move', f.reviewer, once);
    assert.deepEqual(again.original, first.original);
    assert.equal(
      (await app.deps.store.repo(C.reliefRulePublications).find({ where: { program_key: f.svc.key } })).length,
      2,
      'already giving in that operation: no new publication',
    );
    // The old round can close now; the program gives in the new one.
    assert.equal((await close(f.cycle.id)).statusCode, 200);
  });

  it('reports a move left half done, refuses closing the old round until it is finished, and finishes it in one step', async () => {
    // The draft saved with the new operation; the page was left before the publish.
    await f.save({ ...f.form, cycle_id: next.id });
    const c = await f.context();
    assert.deepEqual(
      { cycle_id: c.draft_pending.cycle_id, moves_operation: c.draft_pending.moves_operation, version: c.draft_pending.draft_version },
      { cycle_id: next.id, moves_operation: true, version: c.head.draft.version },
    );
    assert.equal(c.head.active.material.cycle_id, f.cycle.id, 'the program still gives in the old round');
    const old = await f.okay('GET', '/staff/relief-cycles/' + f.cycle.id + '/close-impact', f.sa);
    assert.deepEqual(old.programs, [{ key: f.svc.key, label: old.programs[0].label, draft_pending: true, draft_cycle_id: next.id }]);
    assert.deepEqual(old.incoming, []);
    const incoming = await f.okay('GET', '/staff/relief-cycles/' + next.id + '/close-impact', f.sa);
    assert.deepEqual(incoming.programs, []);
    assert.deepEqual(
      incoming.incoming.map((p: { key: string }) => p.key),
      [f.svc.key],
    );
    const refused = await close(f.cycle.id);
    assert.equal(refused.statusCode, 409, refused.body);
    assert.equal(refused.json().error.code, 'RELIEF_ALLOWANCE_DRAFT_PENDING');
    assert.deepEqual(
      refused.json().error.details.programs.map((p: { key: string; draft_cycle_id: string }) => [p.key, p.draft_cycle_id]),
      [[f.svc.key, next.id]],
    );
    // Finishing the move: one step.
    const moved = await f.okay('POST', f.path + '/move', f.reviewer, moveBody(c));
    assert.equal(moved.current.head.active.material.cycle_id, next.id);
    assert.equal(moved.current.draft_pending, null);
    assert.deepEqual((await f.okay('GET', '/staff/relief-cycles/' + next.id + '/close-impact', f.sa)).incoming, []);
    assert.equal((await close(f.cycle.id)).statusCode, 200);
  });

  it('a move that fails between the save and the publish leaves nothing half done', async () => {
    const before = await f.context();
    const head = (await app.deps.store.repo(C.reliefRuleHeads).findOne({ program_key: f.svc.key }))!;
    // A publication already holding the next revision makes the publish step fail after the save step has run.
    const blocker = await app.deps.store.repo(C.reliefRulePublications).insert({
      program_key: f.svc.key,
      revision: head.publication_sequence + 1,
      material: {},
    } as never);
    const failed = await f.call('POST', f.path + '/move', f.reviewer, moveBody(before));
    assert.equal(failed.statusCode, 409, failed.body);
    const after = await f.context();
    assert.equal(after.head.version, before.head.version, 'the save step was not kept');
    assert.equal(after.head.draft.version, before.head.draft.version);
    assert.equal(after.head.draft.form.cycle_id, f.cycle.id);
    assert.equal(after.head.active.material.cycle_id, f.cycle.id);
    assert.equal(after.history.length, before.history.length);
    assert.equal(after.draft_pending, null, 'nothing waiting');
    // With the way clear, the same move goes through in one step.
    await app.deps.store.repo(C.reliefRulePublications).delete(blocker.id, blocker.version);
    const moved = await f.okay('POST', f.path + '/move', f.reviewer, moveBody(after));
    assert.equal(moved.current.head.active.material.cycle_id, next.id);
  });

  it('a published draft or one saved back to the published settings is not waiting', async () => {
    await f.save({ ...f.form, cycle_id: next.id });
    await f.save(f.form);
    assert.equal((await f.context()).draft_pending, null);
    assert.equal((await close(f.cycle.id)).statusCode, 200);
  });

  it('refuses a move that would also publish other saved changes, and a program that gives no relief yet', async () => {
    await f.save({ ...f.form, quantity_raw: '3.000' });
    const c = await f.context();
    assert.equal(c.draft_pending.moves_operation, false);
    const r = await f.call('POST', f.path + '/move', f.reviewer, moveBody(c));
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.code, 'RELIEF_ALLOWANCE_DRAFT_PENDING');
    assert.equal((await f.context()).head.active.material.cycle_id, f.cycle.id, 'nothing moved');
    // Relief staff without a program or overall relief assignment can not move it, as they can not save or publish.
    const binding = (await app.deps.store.repo(C.reliefIntakeAssignments).findOne({ person_id: 'viewer', scope_key: 'overall' }))!;
    await app.deps.store.repo(C.reliefIntakeAssignments).update(binding.id, { active: false }, binding.version);
    const unassigned = await f.call('POST', f.path + '/move', f.reviewer, moveBody(c));
    assert.equal(unassigned.statusCode, 403, unassigned.body);
    assert.equal(unassigned.json().error.code, 'RULE_ASSIGNMENT_REQUIRED');
    const off = (await app.deps.store.repo(C.reliefIntakeAssignments).get(binding.id))!;
    await app.deps.store.repo(C.reliefIntakeAssignments).update(off.id, { active: true }, off.version);
    // Stopped (revoked), the program gives no relief: publish it first.
    const p = await f.okay('POST', f.path + '/revoke', f.reviewer, {
      ...key(),
      expected_record_version: c.head.version,
      expected_active_revision: c.head.active.revision,
      reason: 'Sample stop',
    });
    const stopped = await f.call('POST', f.path + '/move', f.reviewer, {
      ...key(),
      expected_record_version: p.current.head.version,
      expected_draft_version: p.current.head.draft.version,
      expected_active_revision: null,
      cycle_id: next.id,
    });
    assert.equal(stopped.statusCode, 409, stopped.body);
    assert.equal(stopped.json().error.code, 'RULE_NOT_ACTIVE');
  });
});
