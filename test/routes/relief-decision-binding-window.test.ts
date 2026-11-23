import assert from 'node:assert/strict';
import { it } from 'node:test';
import { buildDemoApp } from '../helpers.ts';
import { ruleFixture, key } from '../relief-rules-fixtures.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { C } from '../../src/data/collections.ts';
import { COVERAGE, DECISION } from '../../src/modules/relief-coverage/schemas.ts';

/**
 * Final-QA F-3 (backend side, no change): an eligible evaluation binding is valid until the end of the server minute it
 * was read in (`valid_until`, also capped by cycle close and source expiry). Pinned here for the portal lane:
 * - two reads in the same minute give the same binding, so a portal may re-read evidence just before sending;
 * - a binding from an earlier minute is refused with 409 DECISION_BINDING_CHANGED, a rejection proof, and nothing saved;
 * - the same request with the fresh binding approves; a later send of the same decision answers
 *   DECISION_STAGE_REQUIRED, never DECISION_BINDING_CHANGED, so a saved approval is never answered with that error.
 */
it('relief decision binding: valid to the end of the server minute, a stale one saves nothing', async () => {
  const clock = new ManualClock('2026-10-19T00:00:05Z');
  const app = await buildDemoApp({}, { clock }),
    f = await ruleFixture(app);
  try {
    await f.save();
    await f.publish();
    const id = await f.intake(),
      root = '/staff/relief-operations/' + id;
    await f.okay('POST', root + '/mapping', f.reviewer, f.mapBody(await f.operation(id)));
    const c = await f.okay('GET', root + '/coverage-context?contract=' + COVERAGE, f.reviewer);
    await f.okay('POST', root + '/coverage-reviews', f.reviewer, {
      ...key(COVERAGE),
      expected_intake_version: c.intake_version,
      expected_operation_version: c.operation_version,
      scope_id: c.scope.id,
      expected_scope_version: c.scope.version,
      expected_identity_fingerprint: c.scope.target.identity_fingerprint,
      expected_generation: c.generation,
      expected_source_inventory_hash: c.source_inventory_hash,
      reviewed_sources: c.sources.items.map((s: { source_id: string; source_version: number }) => ({
        source_id: s.source_id,
        source_version: s.source_version,
      })),
      result: 'confirmed_no_records',
      reference: 'SYNTHETIC binding window review',
    });
    const get = () => f.okay('GET', root + '/decision?contract=' + DECISION, f.reviewer);
    const approve = (d: Awaited<ReturnType<typeof get>>, binding: string) => ({
      ...key(DECISION),
      expected_intake_version: d.intake.version,
      expected_operation_version: d.operation.version,
      expected_mapping_version: d.mapping.version,
      expected_publication_id: d.mapping.publication.id,
      expected_rule_revision: d.mapping.publication.revision,
      expected_material_hash: d.mapping.publication.material_hash,
      expected_identity_fingerprint: d.identity.fingerprint,
      expected_coverage_generation: d.coverage.generation,
      expected_scope_version: d.coverage.scope.version,
      evaluation_binding: binding,
      note: null,
      supporting_reference: 'SYNTHETIC binding window',
      decision: 'approve',
      lines: [{ item_id: d.mapping.line.item.id, unit: d.mapping.line.item.unit, quantity: d.mapping.line.quantity }],
      citizen_reason: null,
    });
    const saved = async () => ({
      claims: await app.deps.store.repo(C.reliefCoverageClaims).count(),
      decisions: await app.deps.store.repo(C.reliefDecisions).count(),
      commands: await app.deps.store.repo(C.reliefCoverageCommands).count(),
    });

    clock.set('2026-10-19T01:00:10Z');
    const read = await get();
    assert.equal(read.evaluation.status, 'eligible');
    assert.equal(read.evaluation.valid_until, '2026-10-19T01:01:00.000Z');
    clock.set('2026-10-19T01:00:59.900Z');
    assert.equal((await get()).evaluation.binding, read.evaluation.binding, 'same minute, same binding');

    clock.set('2026-10-19T01:01:02Z');
    const before = await saved();
    const stale = await f.call('POST', root + '/decision', f.reviewer, approve(read, read.evaluation.binding));
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().error.code, 'DECISION_BINDING_CHANGED');
    assert.equal(stale.json().error.details.rejection.invocation, 'rejected_no_commit');
    assert.deepEqual(await saved(), before);
    assert.equal((await get()).intake.stage, 'under_review');

    const fresh = await get();
    assert.notEqual(fresh.evaluation.binding, read.evaluation.binding);
    assert.equal(fresh.evaluation.valid_until, '2026-10-19T01:02:00.000Z');
    const ok = await f.call('POST', root + '/decision', f.reviewer, approve(fresh, fresh.evaluation.binding));
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().current.intake.stage, 'approved');
    assert.equal(ok.json().current.manual_decision.kind, 'approve');
    const again = await f.call('POST', root + '/decision', f.reviewer, approve(fresh, fresh.evaluation.binding));
    assert.equal(again.statusCode, 409, again.body);
    assert.equal(again.json().error.code, 'DECISION_STAGE_REQUIRED');
    assert.deepEqual(await saved(), { claims: before.claims + 1, decisions: before.decisions + 1, commands: before.commands + 1 });
  } finally {
    await app.close();
  }
});
