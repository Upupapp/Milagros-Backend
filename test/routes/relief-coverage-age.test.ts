import assert from 'node:assert/strict';
import { it } from 'node:test';
import { buildDemoApp } from '../helpers.ts';
import { ruleFixture, key } from '../relief-rules-fixtures.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { C } from '../../src/data/collections.ts';
import { liveDefinition } from '../../src/modules/catalog/service.ts';
import { COVERAGE, DECISION } from '../../src/modules/relief-coverage/schemas.ts';

async function fixture(birthdate: string | null, minAge: number | null, maxAge: number | null) {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') }),
    f = await ruleFixture(app);
  const own = await f.okay('GET', '/citizen/relief-intake-context?contract=S07-INTAKE-1', f.citizen),
    family = await app.deps.store.repo(C.families).require(own.family.id);
  const setBirthdate = async (value: string | null) => {
    const head = await app.deps.store.repo(C.individuals).require(family.head_individual_id);
    await app.deps.store.repo(C.individuals).update(head.id, { birthdate: value }, head.version);
  };
  const setBounds = async (min: number | null, max: number | null) => {
    assert(f.svc.published_version !== null);
    const published = await app.deps.store.repo(C.serviceVersions).findOne({ service_key: f.svc.key, number: f.svc.published_version });
    assert(published);
    const definition = await liveDefinition(app.deps.store, f.svc);
    assert(definition);
    await app.deps.store
      .repo(C.serviceVersions)
      .update(
        published.id,
        { definition: { ...definition, eligibility: { ...definition.eligibility, minAge: min, maxAge: max } } },
        published.version,
      );
  };
  // Explicit synthetic source boundaries, including corrupt legacy dates that normal profile validation rejects.
  await setBirthdate(birthdate);
  await setBounds(minAge, maxAge);
  await f.save();
  await f.publish();
  const id = await f.intake(),
    root = '/staff/relief-operations/' + id;
  const mapAndReview = async () => {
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
      reference: 'SYNTHETIC complete age-boundary source review',
    });
  };
  await mapAndReview();
  const get = () => f.okay('GET', root + '/decision?contract=' + DECISION, f.reviewer);
  const approve = (d: Awaited<ReturnType<typeof get>>, binding = d.evaluation.binding ?? 'Generated unavailable binding') => ({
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
    supporting_reference: 'SYNTHETIC age boundary',
    decision: 'approve',
    lines: [{ item_id: d.mapping.line.item.id, unit: d.mapping.line.item.unit, quantity: d.mapping.line.quantity }],
    citizen_reason: null,
  });
  const snapshot = async () => ({
    revisions: Object.fromEntries(
      [
        C.reliefIntakes,
        C.reliefOperations,
        C.reliefCoverageClaims,
        C.reliefDecisions,
        C.reliefCoverageCommands,
        C.reliefIntakeHistory,
        C.reliefTrackingRevisions,
        C.auditLog,
        C.reliefStockMovements,
      ].map((spec) => [spec.name, app.deps.store.revision(spec.name)]),
    ),
    intake: await app.deps.store.repo(C.reliefIntakes).require(id),
    operation: await app.deps.store.repo(C.reliefOperations).findOne({ intake_id: id }),
    claims: await app.deps.store.repo(C.reliefCoverageClaims).count(),
    decisions: await app.deps.store.repo(C.reliefDecisions).count(),
    commands: await app.deps.store.repo(C.reliefCoverageCommands).count(),
    history: await app.deps.store.repo(C.reliefIntakeHistory).count(),
    tracking: await app.deps.store.repo(C.reliefTrackingRevisions).findOne({ intake_id: id }),
    audits: await app.deps.store.repo(C.auditLog).count(),
    stock: await app.deps.store.repo(C.reliefStockMovements).count(),
  });
  return { ...f, id, root, get, approve, snapshot, setBirthdate, setBounds, mapAndReview };
}

for (const [min, max] of [
  [18, null],
  [null, 60],
] as const) {
  for (const birthdate of [null, 'not-a-date', '2008-02-30', '2027-01-01']) {
    it(`age-constrained B1 min=${min}/max=${max} requires valid current DOB ${birthdate}`, async () => {
      const f = await fixture(birthdate, min, max);
      try {
        const before = await f.snapshot(),
          d = await f.get();
        assert.equal(d.evaluation.status, 'needs_verification');
        assert.equal(d.evaluation.binding, null);
        assert.equal(d.evaluation.valid_until, null);
        assert.equal(d.capabilities.approve.allowed, false);
        assert.equal(d.capabilities.decline.allowed, true);
        assert(d.evaluation.reasons.some((r: { code: string }) => r.code === 'APPLICANT_AGE_VERIFICATION_REQUIRED'));
        assert.deepEqual(await f.snapshot(), before, 'evaluation must not mutate any state');
        const body = f.approve(d),
          rejected = await f.call('POST', f.root + '/decision', f.reviewer, body);
        assert.equal(rejected.statusCode, 409, rejected.body);
        assert.equal(rejected.json().error.code, 'DECISION_BINDING_CHANGED');
        assert.deepEqual(await f.snapshot(), before, 'rejection must not commit claim/decision/original/audit/history/tracking/stock');
      } finally {
        await f.app.close();
      }
    });
  }
}
for (const test of [
  { dob: '2008-10-19', min: 18, max: null, eligible: true }, // exact minimum birthday
  { dob: '2008-10-20', min: 18, max: null, eligible: false },
  { dob: '1966-10-19', min: null, max: 60, eligible: true }, // exact maximum birthday
  { dob: '1965-10-19', min: null, max: 60, eligible: false },
  { dob: null, min: null, max: null, eligible: true },
  { dob: 'not-a-date', min: null, max: null, eligible: true },
  { dob: '2027-01-01', min: null, max: null, eligible: true },
]) {
  it(`known-boundary/unconstrained B1 DOB ${test.dob}, min=${test.min}/max=${test.max}`, async () => {
    const f = await fixture(test.dob, test.min, test.max);
    try {
      const before = await f.snapshot(),
        d = await f.get();
      assert.equal(d.evaluation.status, test.eligible ? 'eligible' : 'ineligible');
      assert.equal(d.capabilities.approve.allowed, test.eligible);
      assert.equal(d.evaluation.binding !== null, test.eligible);
      assert(!d.evaluation.reasons.some((r: { code: string }) => r.code === 'APPLICANT_AGE_VERIFICATION_REQUIRED'));
      assert.deepEqual(await f.snapshot(), before);
      const response = await f.call('POST', f.root + '/decision', f.reviewer, f.approve(d));
      assert.equal(response.statusCode, test.eligible ? 200 : 409, response.body);
      if (test.eligible) {
        assert.equal(response.json().current.intake.stage, 'approved');
        assert.equal(await f.app.deps.store.repo(C.reliefCoverageClaims).count(), 1);
      } else assert.deepEqual(await f.snapshot(), before);
    } finally {
      await f.app.close();
    }
  });
}
for (const change of ['birthdate', 'programme'] as const) {
  it(`old B1 binding cannot approve after current ${change} now requires unknown age`, async () => {
    const f = await fixture(change === 'birthdate' ? '1988-03-15' : null, change === 'birthdate' ? 18 : null, null);
    try {
      const old = await f.get();
      assert.equal(old.evaluation.status, 'eligible');
      assert(old.evaluation.binding);
      if (change === 'birthdate') await f.setBirthdate(null);
      else await f.setBounds(18, null);
      const stale = await f.call('POST', f.root + '/decision', f.reviewer, f.approve(old));
      assert.equal(stale.statusCode, 409, stale.body);
      assert.equal(await f.app.deps.store.repo(C.reliefCoverageClaims).count(), 0);
      // Fresh source/mapping/review and exact expected versions cannot make the OLD positive binding valid.
      await f.save();
      await f.publish();
      await f.mapAndReview();
      const current = await f.get();
      assert.equal(current.evaluation.status, 'needs_verification');
      assert.equal(current.evaluation.binding, null);
      const before = await f.snapshot(),
        rejected = await f.call('POST', f.root + '/decision', f.reviewer, f.approve(current, old.evaluation.binding));
      assert.equal(rejected.statusCode, 409, rejected.body);
      assert.equal(rejected.json().error.code, 'DECISION_BINDING_CHANGED');
      assert.deepEqual(await f.snapshot(), before);
    } finally {
      await f.app.close();
    }
  });
}
