import assert from 'node:assert/strict';
import { it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { buildDemoApp } from '../helpers.ts';
import { ruleFixture, key } from '../relief-rules-fixtures.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { C } from '../../src/data/collections.ts';
import { liveDefinition } from '../../src/modules/catalog/service.ts';
import { COVERAGE, DECISION } from '../../src/modules/relief-coverage/schemas.ts';

for (const test of [
  { first: '2026-12-31T16:30:00Z', second: '2026-12-31T16:31:00Z', sameManilaYear: true },
  { first: '2026-12-31T15:59:00Z', second: '2026-12-31T16:00:00Z', sameManilaYear: false },
  { first: '2026-06-20T10:00:00Z', second: '2026-06-20T10:01:00Z', sameManilaYear: true },
]) {
  it(`annual shared claims use Manila years across cycles: ${test.first} -> ${test.second}`, async () => {
    const clock = new ManualClock(test.first),
      app = await buildDemoApp({}, { clock });
    try {
      const f = await ruleFixture(app);
      assert(f.svc.published_version !== null);
      const version = await app.deps.store.repo(C.serviceVersions).findOne({ service_key: f.svc.key, number: f.svc.published_version }),
        definition = await liveDefinition(app.deps.store, f.svc);
      assert(version && definition);
      await app.deps.store
        .repo(C.serviceVersions)
        .update(
          version.id,
          { definition: { ...definition, eligibility: { ...definition.eligibility, oncePer: 'year' } } },
          version.version,
        );
      await f.save();
      await f.publish();
      let cycle = f.cycle;
      const get = (id: string) => f.okay('GET', '/staff/relief-operations/' + id + '/decision?contract=' + DECISION, f.reviewer);
      const mapReview = async (id: string) => {
        const root = '/staff/relief-operations/' + id,
          m = f.mapBody(await f.operation(id));
        m.cycle_id = cycle.id;
        m.expected_cycle_version = cycle.version;
        await f.okay('POST', root + '/mapping', f.reviewer, m);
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
          reference: 'SYNTHETIC complete annual-policy source review',
        });
      };
      const body = (d: Awaited<ReturnType<typeof get>>, binding = d.evaluation.binding) => ({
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
        supporting_reference: null,
        decision: 'approve',
        lines: [{ item_id: d.mapping.line.item.id, unit: d.mapping.line.item.unit, quantity: d.mapping.line.quantity }],
        citizen_reason: null,
      });
      const first = await f.intake(),
        second = await f.intake();
      await mapReview(first);
      await mapReview(second);
      const old = await get(second);
      assert.equal(old.evaluation.status, 'eligible');
      assert(old.evaluation.binding);
      const approved = await f.okay('POST', '/staff/relief-operations/' + first + '/decision', f.reviewer, body(await get(first))),
        claim = (await app.deps.store.repo(C.reliefCoverageClaims).findOne({ intake_id: first }))!;
      assert.equal(approved.original.recorded_at, new Date(test.first).toISOString());
      assert.equal(claim.claim.recorded_at, new Date(test.first).toISOString());
      clock.advance(Date.parse(test.second) - clock.now().getTime());
      const at = clock.now().toISOString(),
        expires = new Date(clock.now().getTime() + 86400000).toISOString();
      cycle = await f.okay('POST', '/staff/relief-cycles', f.sa, {
        client_uuid: randomUUID(),
        data: {
          office_id: f.office.id,
          code: randomUUID(),
          name: 'SYNTHETIC distinct annual boundary cycle',
          opens_at: at,
          closes_at: expires,
          event_id: null,
          active: true,
          provenance: { source: 'SYNTHETIC annual boundary reference', checked_at: at, expires_at: expires },
        },
      });
      await f.save({ ...f.form, cycle_id: cycle.id });
      await f.publish();
      await mapReview(second);
      const snapshot = async () => ({
        intake: await app.deps.store.repo(C.reliefIntakes).require(second),
        operation: await app.deps.store.repo(C.reliefOperations).findOne({ intake_id: second }),
        claims: await app.deps.store.repo(C.reliefCoverageClaims).count(),
        commands: await app.deps.store.repo(C.reliefCoverageCommands).count(),
        audits: await app.deps.store.repo(C.auditLog).count(),
        history: await app.deps.store.repo(C.reliefIntakeHistory).count(),
        tracking: await app.deps.store.repo(C.reliefTrackingRevisions).findOne({ intake_id: second }),
        stock: await app.deps.store.repo(C.reliefStockMovements).count(),
      });
      const before = await snapshot(),
        d = await get(second);
      assert.deepEqual(await snapshot(), before);
      assert.equal(d.evaluation.status, test.sameManilaYear ? 'ineligible' : 'eligible');
      assert.equal(d.evaluation.binding === null, test.sameManilaYear);
      assert.equal(d.capabilities.approve.allowed, !test.sameManilaYear);
      assert.equal(
        d.evaluation.reasons.some((r: { code: string }) => r.code === 'PROGRAMME_RECIPIENT_LIMIT'),
        test.sameManilaYear,
      );
      const rejected = await f.call(
        'POST',
        '/staff/relief-operations/' + second + '/decision',
        f.reviewer,
        body(d, old.evaluation.binding),
      );
      assert.equal(rejected.statusCode, 409, rejected.body);
      assert.equal(rejected.json().error.code, 'DECISION_BINDING_CHANGED');
      assert.deepEqual(await snapshot(), before, 'old binding must not duplicate allocation or create audit/history/stock effects');
      if (!test.sameManilaYear) {
        await f.okay('POST', '/staff/relief-operations/' + second + '/decision', f.reviewer, body(await get(second)));
        assert.equal(await app.deps.store.repo(C.reliefCoverageClaims).count(), 2);
      }
      assert.deepEqual(
        await app.deps.store.repo(C.reliefCoverageClaims).require(claim.id),
        claim,
        'annual check never rewrites the first immutable claim',
      );
    } finally {
      await app.close();
    }
  });
}
