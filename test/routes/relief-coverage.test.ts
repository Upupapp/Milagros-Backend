import assert from 'node:assert/strict';
import { it } from 'node:test';
import { buildDemoApp } from '../helpers.ts';
import { ruleFixture, key } from '../relief-rules-fixtures.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { C } from '../../src/data/collections.ts';
import { COVERAGE, DECISION, MAPPING_RECOVERY } from '../../src/modules/relief-coverage/schemas.ts';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { randomIdGen } from '../../src/ports/idgen.ts';
import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';
import { slotsTaken } from '../../src/modules/tulong/windows.ts';
import { advancePublicTracking } from '../../src/modules/relief-intake/tracking.ts';
import { verifiedCitizen, withRequiredFiles } from '../request-helpers.ts';
import { recipientAliases } from '../../src/modules/residents/identity-aliases.ts';

it('normal account linking and member removal preserve earlier family coverage for the departing recipient', async () => {
  const f = await fixture();
  try {
    const added = await f.call('POST', '/citizen/family-members', f.citizen, {
      full_name: 'Generated Alias Child',
      relationship_to_head: 'Daughter',
      birthdate: '1988-03-15',
    });
    assert.equal(added.statusCode, 201, added.body);
    const member = await f.app.deps.store.repo(C.familyMembers).require(added.json().individualId);
    const parent = await f.mapped();
    await f.review(parent.root);
    await f.okay('POST', parent.root + '/decision', f.reviewer, await f.approveBody(parent.root));
    const child = await verifiedCitizen(f.app, {
      first: 'GeneratedAlias',
      last: 'Child',
      mobile: '09999998871',
      barangay: (await f.app.deps.store.repo(C.households).require(member.household_id)).barangay,
    });
    const path = '/staff/households/' + member.household_id + '/members/' + member.id;
    const aliasesBefore = await f.app.deps.store.repo(C.canonicalMemberAliases).count();
    const unauthorized = await f.call('PATCH', path, child.h, { expected_version: member.version, linked_account_id: child.accountId });
    assert.equal(unauthorized.statusCode, 403, unauthorized.body);
    await assert.rejects(
      f.app.deps.store.run(async (tx) => {
        await tx.repo(C.familyMembers).update(member.id, { linked_account_id: child.accountId }, member.version);
        throw new Error('Generated alias rollback');
      }),
      /Generated alias rollback/,
    );
    assert.equal(await f.app.deps.store.repo(C.canonicalMemberAliases).count(), aliasesBefore);
    assert.equal((await f.app.deps.store.repo(C.familyMembers).require(member.id)).linked_account_id, null);
    const linked = await f.call('PATCH', path, f.sa, { expected_version: member.version, linked_account_id: child.accountId });
    assert.equal(linked.statusCode, 200, linked.body);
    const removed = await f.call('DELETE', path + '?expected_version=' + (member.version + 1), f.sa);
    assert.equal(removed.statusCode, 200, removed.body);
    assert.equal(await f.app.deps.store.repo(C.canonicalMemberAliases).count(), aliasesBefore + 1);
    const unrelated = 'account:' + crypto.randomUUID();
    assert.deepEqual(
      (await recipientAliases(f.app.deps.store, [unrelated])).keys,
      [unrelated],
      'unrelated account must not inherit another family claim',
    );
    await f.okay('GET', '/citizen/household', child.h);
    const created = await f.okay('POST', '/citizen/relief-intakes', child.h, {
        ...key('S07-INTAKE-1'),
        need: 'Generated departing recipient need',
        program_key: null,
        catalogue_choice: null,
      }),
      id = created.current.id,
      root = '/staff/relief-operations/' + id;
    await f.okay('POST', '/citizen/relief-intakes/' + id + '/submit', child.h, { ...key('S07-INTAKE-1'), expected_version: 1 });
    await f.okay('POST', '/staff/relief-intakes/' + id + '/start-assessment', f.reviewer, {
      ...key('S07-ASSESSMENT-1'),
      expected_version: 2,
    });
    await f.okay('POST', root + '/mapping', f.reviewer, f.mapBody(await f.operation(id)));
    const c = await f.coverage(root);
    assert(
      c.sources.items.some((s: { provenance_label: string }) =>
        s.provenance_label.includes('structured normal allocation already counted'),
      ),
      'departing recipient must retain the prior family claim',
    );
    const duplicate = await f.call('POST', '/citizen/requests', child.h, {
      client_uuid: crypto.randomUUID(),
      service_key: f.svc.key,
      form_fields: {},
    });
    assert.equal(duplicate.statusCode, 409, duplicate.body);
    assert.equal(duplicate.json().error.code, 'TULONG_ACTIVE');
    const approved = (await f.app.deps.store.repo(C.reliefCoverageClaims).findOne({ intake_id: parent.id }))!;
    await f.app.deps.store.repo(C.canonicalMemberAliases).insert({ member_id: member.id, account_id: crypto.randomUUID() });
    const ambiguous = await f.coverage(root);
    assert(ambiguous.gaps.some((g: { code: string }) => g.code === 'IDENTITY_ALIAS_AMBIGUOUS'));
    assert.equal(ambiguous.capabilities.review.allowed, false);
    const blocked = await f.okay('GET', root + '/decision?contract=' + DECISION, f.reviewer);
    assert.equal(blocked.evaluation.binding, null);
    assert.deepEqual(
      await f.app.deps.store.repo(C.reliefCoverageClaims).require(approved.id),
      approved,
      'identity reconciliation never rewrites an original claim',
    );
  } finally {
    await f.app.close();
  }
});

it('normal explicit coverage review enables a stock-free manual decision and full-stage original recovery', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await ruleFixture(app);
    await f.okay('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: 'lgu',
      tabs: {
        sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View', 'Approve relief', 'View relief notes'] } },
        tulong: { subs: ['programs', 'applications'], items: { [f.svc.item]: ['View', 'Approve'] } },
      },
    });
    await f.save();
    await f.publish();
    const id = await f.intake(),
      root = '/staff/relief-operations/' + id;
    const mapped = await f.okay('POST', root + '/mapping', f.reviewer, f.mapBody(await f.operation(id)));
    const beforeStock = await app.deps.store.repo(C.reliefStockMovements).count(),
      beforeIntake = await app.deps.store.repo(C.reliefIntakes).require(id);
    const coverage = await f.okay('GET', root + '/coverage-context?contract=' + COVERAGE, f.reviewer);
    assert.equal(coverage.status, 'needs_verification');
    assert(coverage.gaps.some((g: { code: string }) => g.code === 'COVERAGE_REVIEW_REQUIRED'));
    assert.equal(await app.deps.store.repo(C.reliefCoverageScopes).count(), 0, 'GET must not materialize scope');
    assert.deepEqual(await app.deps.store.repo(C.reliefIntakes).require(id), beforeIntake);
    const reviewed = await f.okay('POST', root + '/coverage-reviews', f.reviewer, {
      ...key(COVERAGE),
      expected_intake_version: coverage.intake_version,
      expected_operation_version: coverage.operation_version,
      scope_id: coverage.scope.id,
      expected_scope_version: coverage.scope.version,
      expected_identity_fingerprint: coverage.scope.target.identity_fingerprint,
      expected_generation: coverage.generation,
      expected_source_inventory_hash: coverage.source_inventory_hash,
      reviewed_sources: coverage.sources.items.map((s: { source_id: string; source_version: number }) => ({
        source_id: s.source_id,
        source_version: s.source_version,
      })),
      result: 'confirmed_no_records',
      reference: 'Generated reviewed family register: no prior assistance in this cycle',
    });
    assert.equal(reviewed.current.status, 'current');
    assert.notEqual(reviewed.original.generation, reviewed.original.before_generation);
    assert.equal(reviewed.current.review.generation, reviewed.original.generation);
    assert.equal(reviewed.current.generation, reviewed.original.generation);
    const decision = await f.okay('GET', root + '/decision?contract=' + DECISION, f.reviewer);
    assert.equal(decision.evaluation.status, 'eligible');
    assert(decision.evaluation.binding);
    const body = {
      ...key(DECISION),
      expected_intake_version: decision.intake.version,
      expected_operation_version: decision.operation.version,
      expected_mapping_version: decision.mapping.version,
      expected_publication_id: decision.mapping.publication.id,
      expected_rule_revision: decision.mapping.publication.revision,
      expected_material_hash: decision.mapping.publication.material_hash,
      expected_identity_fingerprint: decision.identity.fingerprint,
      expected_coverage_generation: decision.coverage.generation,
      expected_scope_version: decision.coverage.scope.version,
      evaluation_binding: decision.evaluation.binding,
      note: 'Generated private decision note',
      supporting_reference: 'Generated reviewed intake',
      decision: 'approve',
      lines: [{ item_id: decision.mapping.line.item.id, unit: decision.mapping.line.item.unit, quantity: decision.mapping.line.quantity }],
      citizen_reason: 'Generated approved assistance',
    };
    const result = await f.okay('POST', root + '/decision', f.reviewer, body);
    assert.equal(result.current.intake.stage, 'approved');
    assert.equal(result.current.evaluation, null);
    assert.equal(result.current.manual_decision.claim.state, 'approved');
    assert.equal(result.current.capabilities.approve.allowed, false);
    const recovered = await f.okay('GET', '/staff/relief-decision-commands/' + body.client_uuid + '?contract=' + DECISION, f.reviewer);
    assert.deepEqual(recovered.original, result.original);
    for (const headers of [f.sa, f.citizen]) {
      const denied = await f.call('GET', '/staff/relief-decision-commands/' + body.client_uuid + '?contract=' + DECISION, headers);
      assert.equal(denied.statusCode, headers === f.sa ? 404 : 403);
      if (headers === f.sa) assert.equal(denied.json().error.code, 'DECISION_COMMAND_UNRESOLVED');
      assert(!denied.json().error.details?.rejection);
      assert(!('original' in denied.json()));
    }
    const mappingRecovery = await f.okay(
      'GET',
      '/staff/relief-mapping-command-tracking/' + mapped.original.client_uuid + '?contract=' + MAPPING_RECOVERY,
      f.reviewer,
    );
    assert.deepEqual(mappingRecovery.original, mapped.original);
    assert.equal(mappingRecovery.current.intake.stage, 'approved');
    assert.equal(mappingRecovery.current.capabilities.map.allowed, false);
    assert(!('evaluation' in mappingRecovery.current));
    const reviewRecovery = await f.okay(
      'GET',
      '/staff/relief-coverage-commands/' + reviewed.original.client_uuid + '?contract=' + COVERAGE,
      f.reviewer,
    );
    assert.deepEqual(reviewRecovery.original, reviewed.original);
    assert.equal(reviewRecovery.current.intake_stage, 'approved');
    assert.equal(reviewRecovery.current.capabilities.review.allowed, false);
    assert.equal(await app.deps.store.repo(C.reliefStockMovements).count(), beforeStock);
    const replay = await f.okay('POST', root + '/decision', f.reviewer, body);
    assert.deepEqual(replay.original, result.original);
    assert.equal(await app.deps.store.repo(C.reliefCoverageClaims).count(), 1);
    for (const contract of ['S07-OWN-RELIEF-1', 'S07-OWN-RELIEF-2']) {
      const own = await f.okay(
        'GET',
        (contract.endsWith('-2') ? '/citizen/relief-tracking/' : '/citizen/relief-intakes/') + id + '?contract=' + contract,
        f.citizen,
      );
      assert.equal(own.stage, 'approved');
      assert.equal(own.approved_quantity, '1.250');
      assert.equal(own.received_quantity, null);
      assert.equal(own.decision.kind, 'approve');
      const wire = JSON.stringify(own);
      for (const forbidden of [
        'Generated private decision note',
        'assignment_id',
        'scope_id',
        'coverage_generation',
        'actor_user_id',
        'publication',
        'warehouse_id',
      ])
        assert(!wire.includes(forbidden), forbidden);
    }
    const created = (await app.deps.store.repo(C.reliefIntakeCommands).findOne({ resource_id: id, kind: 'create' }))!,
      intakeRecovery = await f.okay('GET', '/citizen/relief-intake-commands/' + created.client_uuid + '?contract=S07-INTAKE-1', f.citizen);
    assert.deepEqual(intakeRecovery.original, created.result);
    assert.equal(intakeRecovery.current.stage, 'approved');
    assert.equal(intakeRecovery.current.program, null);
    assert.equal(await slotsTaken(app.deps.store, f.svc.key), 1);
    const duplicate = await f.call('POST', '/citizen/requests', f.citizen, {
      client_uuid: crypto.randomUUID(),
      service_key: f.svc.key,
      form_fields: {},
    });
    assert.equal(duplicate.statusCode, 409);
    assert.equal(duplicate.json().error.code, 'TULONG_ACTIVE');
    const live = (await app.deps.store.repo(C.reliefCoverageClaims).findOne({ intake_id: id }))!;
    await app.deps.store.repo(C.reliefCoverageClaims).update(live.id, { claim: { ...live.claim, state: 'reserved' } }, live.version);
    const historical = await f.okay('GET', root + '/decision?contract=' + DECISION, f.reviewer);
    assert.equal(
      historical.manual_decision.claim.state,
      'approved',
      'later current claim state must not replace the immutable decision snapshot',
    );
  } finally {
    await app.close();
  }
});

/** `window` changes the program's window or rules before its relief rule is published, so the rule holds under it. */
async function fixture(store?: MemoryEngine, window?: Record<string, unknown>) {
  const clock = new ManualClock('2026-10-19T00:00:00Z'),
    app = await buildDemoApp({}, { clock, ...(store ? { store } : {}) }),
    f = await ruleFixture(app);
  if (window) await f.okay('PUT', '/staff/programs/' + f.svc.key + '/window', f.sa, window);
  await f.save();
  await f.publish();
  const mapped = async () => {
    const id = await f.intake(),
      root = '/staff/relief-operations/' + id;
    await f.okay('POST', root + '/mapping', f.reviewer, f.mapBody(await f.operation(id)));
    return { id, root };
  };
  const coverage = (root: string) => f.okay('GET', root + '/coverage-context?contract=' + COVERAGE, f.reviewer);
  const expected = (c: Awaited<ReturnType<typeof coverage>>) => ({
    expected_intake_version: c.intake_version,
    expected_operation_version: c.operation_version,
    scope_id: c.scope.id,
    expected_scope_version: c.scope.version,
    expected_identity_fingerprint: c.scope.target.identity_fingerprint,
    expected_generation: c.generation,
  });
  const review = async (root: string, result: 'confirmed_no_records' | 'reconciled_records' = 'confirmed_no_records') => {
    const c = await coverage(root);
    return f.okay('POST', root + '/coverage-reviews', f.reviewer, {
      ...key(COVERAGE),
      ...expected(c),
      expected_source_inventory_hash: c.source_inventory_hash,
      reviewed_sources: c.sources.items.map((s: { source_id: string; source_version: number }) => ({
        source_id: s.source_id,
        source_version: s.source_version,
      })),
      result,
      reference: 'Generated complete source review',
    });
  };
  const approveBody = async (root: string) => {
    const d = await f.okay('GET', root + '/decision?contract=' + DECISION, f.reviewer);
    assert.equal(d.evaluation.status, 'eligible');
    return {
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
      evaluation_binding: d.evaluation.binding,
      note: null,
      supporting_reference: null,
      decision: 'approve',
      lines: [{ item_id: d.mapping.line.item.id, unit: d.mapping.line.item.unit, quantity: d.mapping.line.quantity }],
      citizen_reason: null,
    };
  };
  /** Another family of the town, with its own request reviewed and ready for a decision. */
  const family = async (name: string, mobile: string) => {
    const who = await verifiedCitizen(app, { first: name, last: 'Generated', mobile, barangay: 'Tawad' });
    await f.okay('GET', '/citizen/household', who.h);
    const made = await f.okay('POST', '/citizen/relief-intakes', who.h, {
      ...key('S07-INTAKE-1'),
      need: 'Generated family need',
      program_key: null,
      catalogue_choice: null,
    });
    const id = made.current.id as string,
      root = '/staff/relief-operations/' + id;
    await f.okay('POST', '/citizen/relief-intakes/' + id + '/submit', who.h, { ...key('S07-INTAKE-1'), expected_version: 1 });
    await f.okay('POST', '/staff/relief-intakes/' + id + '/start-assessment', f.reviewer, {
      ...key('S07-ASSESSMENT-1'),
      expected_version: 2,
    });
    await f.okay('POST', root + '/mapping', f.reviewer, f.mapBody(await f.operation(id)));
    await review(root);
    return { ...who, root };
  };
  return { ...f, mapped, coverage, expected, review, approveBody, family };
}
it('two canonical-family intakes cannot atomically claim the same once-per-cycle coverage', async () => {
  const f = await fixture();
  try {
    const a = await f.mapped(),
      b = await f.mapped();
    await f.review(a.root);
    const [ba, bb] = await Promise.all([f.approveBody(a.root), f.approveBody(b.root)]);
    const results = await Promise.all([
      f.call('POST', a.root + '/decision', f.reviewer, ba),
      f.call('POST', b.root + '/decision', f.reviewer, bb),
    ]);
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
    assert.equal(await f.app.deps.store.repo(C.reliefCoverageClaims).count(), 1);
    assert.equal(await f.app.deps.store.repo(C.reliefDecisions).count(), 1);
    assert.equal(await f.app.deps.store.repo(C.reliefStockMovements).count(), 0);
    const loser = results[0]!.statusCode === 409 ? a : b,
      c = await f.coverage(loser.root),
      claim = (await f.app.deps.store.repo(C.reliefCoverageClaims).find({ limit: 1 }))[0]!,
      source = c.sources.items.find((s: { kind: string }) => s.kind === 'reviewed_family_register');
    assert(c.sources.items.some((s: { kind: string; reference: string }) => s.kind === 'authoritative_system' && s.reference === claim.id));
    const duplicated = await f.call('POST', loser.root + '/coverage-entries', f.reviewer, {
      ...key(COVERAGE),
      ...f.expected(c),
      fact: {
        source: { source_id: source.source_id, source_version: source.source_version },
        external_record_key: claim.id,
        assistance_key: null,
        reference: 'Generated invalid copy of already counted claim',
        quantity: '0.125',
        unit: c.scope.item.unit,
        stage: 'issued',
        occurred_at: c.server_time,
        effective_at: c.server_time,
      },
    });
    assert.equal(duplicated.statusCode, 409);
    assert.equal(duplicated.json().error.code, 'COVERAGE_EXISTING_CLAIM');
    assert.equal(await f.app.deps.store.repo(C.reliefCoverageEntries).count(), 0);
  } finally {
    await f.app.close();
  }
});
it('referenced facts require explicit evidence dates; correction creates immutable tombstone and exact targeted recovery', async () => {
  const f = await fixture();
  try {
    const { root } = await f.mapped(),
      c = await f.coverage(root),
      source = c.sources.items.find((s: { kind: string }) => s.kind === 'reviewed_family_register');
    const fact = {
      source: { source_id: source.source_id, source_version: source.source_version },
      external_record_key: 'Generated record 1',
      assistance_key: null,
      reference: 'Generated family register folio 1',
      quantity: '1.000',
      unit: c.scope.item.unit,
      stage: 'issued',
      occurred_at: c.server_time,
      effective_at: c.server_time,
    };
    const add = await f.okay('POST', root + '/coverage-entries', f.reviewer, { ...key(COVERAGE), ...f.expected(c), fact });
    assert.equal(add.current.entry_count, 1);
    const old = await f.app.deps.store.repo(C.reliefCoverageEntries).require(add.original.entry_id);
    const wrong = await f.call('POST', root + '/coverage-entries', f.reviewer, {
      ...key(COVERAGE),
      ...f.expected(add.current),
      fact: { ...fact, external_record_key: 'Generated wrong date', effective_at: '2026-10-18T00:00:00Z' },
    });
    assert.equal(wrong.statusCode, 422);
    assert.equal(wrong.json().error.details.rejection.kind, 'add_entry');
    const body = {
      ...key(COVERAGE),
      ...f.expected(add.current),
      expected_entry_version: 1,
      reason: 'Generated duplicate record withdrawn',
      correction: {
        kind: 'void',
        provenance: { source: fact.source, reference: 'Generated correction folio 2', effective_at: c.server_time },
      },
    };
    const corrected = await f.okay('POST', root + '/coverage-entries/' + old.id + '/corrections', f.reviewer, body);
    assert.equal(corrected.original.target_entry_id, old.id);
    assert.notEqual(corrected.original.entry_id, old.id);
    assert.deepEqual(await f.app.deps.store.repo(C.reliefCoverageEntries).require(old.id), old);
    assert.equal(corrected.current.entries.items.find((e: { id: string }) => e.id === old.id).state, 'superseded');
    const recovered = await f.okay('GET', '/staff/relief-coverage-commands/' + body.client_uuid + '?contract=' + COVERAGE, f.reviewer);
    assert.deepEqual(recovered.original, corrected.original);
    const replayOtherTarget = await f.call(
      'POST',
      root + '/coverage-entries/' + corrected.original.entry_id + '/corrections',
      f.reviewer,
      body,
    );
    assert.equal(replayOtherTarget.statusCode, 409);
    assert(!replayOtherTarget.json().error.details?.rejection);
  } finally {
    await f.app.close();
  }
});
// R2 (25 Dec 2026): a paper record keeps the item's version of its day. After an edit of the item it is still the same unit.
it('a paper record written before an edit of the item still counts when the program is chosen again', async () => {
  const f = await fixture();
  try {
    const { id, root } = await f.mapped(),
      c = await f.coverage(root),
      source = c.sources.items.find((s: { kind: string }) => s.kind === 'reviewed_family_register');
    await f.okay('POST', root + '/coverage-entries', f.reviewer, {
      ...key(COVERAGE),
      ...f.expected(c),
      fact: {
        source: { source_id: source.source_id, source_version: source.source_version },
        external_record_key: 'Generated record 1',
        assistance_key: null,
        reference: 'Generated family register folio 1',
        quantity: '1.000',
        unit: c.scope.item.unit,
        stage: 'issued',
        occurred_at: c.server_time,
        effective_at: c.server_time,
      },
    });
    await f.editItem({ low_buffer: '2.000' });
    await f.okay('POST', root + '/mapping', f.reviewer, f.mapBody(await f.operation(id)));
    const after = await f.coverage(root);
    assert.notEqual(after.scope.item.unit.item_version, after.entries.items[0].unit.item_version);
    assert(!after.gaps.some((g: { code: string }) => g.code === 'COVERAGE_UNIT_CHANGED'));
    await f.review(root, 'reconciled_records');
    const d = await f.okay('GET', root + '/decision?contract=' + DECISION, f.reviewer);
    assert.equal(d.evaluation.status, 'ineligible');
    assert(d.evaluation.reasons.some((r: { code: string }) => r.code === 'COVERAGE_ALREADY_ALLOCATED'));
  } finally {
    await f.app.close();
  }
});
class FaultStore extends MemoryEngine {
  protected override readonly persistsRows = true;
  fail = false;
  protected override async persist() {
    if (this.fail) throw Error('Generated B1 persistence failure');
  }
}
it('failed decision persistence rolls back intake, history, claim, membership and original without a rejection proof', async () => {
  const store = new FaultStore(new ManualClock('2026-10-19T00:00:00Z'), randomIdGen),
    f = await fixture(store);
  try {
    const { id, root } = await f.mapped();
    await f.review(root);
    const body = await f.approveBody(root),
      before = await store.repo(C.reliefIntakes).require(id),
      history = await store.repo(C.reliefIntakeHistory).count({ intake_id: id });
    store.fail = true;
    const failed = await f.call('POST', root + '/decision', f.reviewer, body);
    store.fail = false;
    assert.equal(failed.statusCode, 500);
    assert(!failed.json().error.details?.rejection);
    assert.deepEqual(await store.repo(C.reliefIntakes).require(id), before);
    assert.equal(await store.repo(C.reliefIntakeHistory).count({ intake_id: id }), history);
    assert.equal(await store.repo(C.reliefCoverageClaims).count(), 0);
    assert.equal(await store.repo(C.reliefCoverageClaimMembers).count(), 0);
    assert.equal(await store.repo(C.reliefDecisions).count(), 0);
    assert.equal(
      (await f.call('GET', '/staff/relief-decision-commands/' + body.client_uuid + '?contract=' + DECISION, f.reviewer)).statusCode,
      404,
    );
  } finally {
    store.fail = false;
    await f.app.close();
  }
});
it('normal S05/S06 arrival and recorded assistance become required sources that a no-records review cannot waive', async () => {
  const clock = new ManualClock('2026-10-19T00:00:00.250Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const normal = await normalArrivalFixture(app);
    await normal.arrive();
    await normal.grantOps(['View', 'Register evacuees', 'Manage evacuation', 'View evacuee needs', 'Record evacuee assistance']);
    const aggregate = await normal.current(),
      recorded = await normal.call('POST', '/staff/evacuation-families/' + normal.aggregateId + '/assistance', normal.operator, {
        client_uuid: crypto.randomUUID(),
        expected_version: aggregate.aggregate.version,
        fields: {
          kind: 'Generated provided assistance',
          provider: 'Generated provider',
          occurred_at: app.deps.clock.now().toISOString(),
          follow_up: 'Generated pending follow-up',
          citizen_summary: 'Generated recorded support',
          private_note: '',
        },
      });
    assert.equal(recorded.statusCode, 200, recorded.body);
    const f = await ruleFixture(app);
    await f.save();
    await f.publish();
    const id = await f.intake(),
      root = '/staff/relief-operations/' + id;
    await f.okay('POST', root + '/mapping', f.reviewer, f.mapBody(await f.operation(id)));
    clock.advance(2000);
    const c = await f.okay('GET', root + '/coverage-context?contract=' + COVERAGE, f.reviewer);
    assert(c.sources.items.some((s: { centre: unknown }) => s.centre));
    assert(c.sources.items.some((s: { reference: string }) => s.reference === recorded.json().id));
    assert(!c.gaps.some((g: { code: string }) => g.code === 'MEMBERSHIP_HISTORY_UNAVAILABLE'));
    assert.equal(c.capabilities.review.allowed, false);
    assert.equal(c.capabilities.review.reasons[0].code, 'ASSISTANCE_RECONCILIATION_REQUIRED');
    assert.equal(c.capabilities.add_entry.allowed, true);
    assert.equal(c.capabilities.correct_entry.allowed, true);
    const review = {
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
      reference: 'Generated invalid no-records assertion',
    };
    const denied = await f.call('POST', root + '/coverage-reviews', f.reviewer, review);
    assert.equal(denied.statusCode, 409);
    assert.equal(denied.json().error.code, 'COVERAGE_RECORDS_EXIST');
    assert.equal(await app.deps.store.repo(C.reliefCoverageReviews).count(), 0);
    const register = c.sources.items.find((s: { kind: string }) => s.kind === 'reviewed_family_register'),
      beforeRecord = await app.deps.store.repo(C.evacuationAssistance).require(recorded.json().id);
    const occurred = new Date(Math.floor(Date.parse(recorded.json().occurred_at) / 1000) * 1000).toISOString(),
      effective = new Date(Math.floor(Date.parse(c.server_time) / 1000) * 1000).toISOString();
    for (const bad of [
      { external_record_key: recorded.json().id, occurred_at: '2026-10-19T00:00:00.500Z', code: 'COVERAGE_OPERATIONAL_OCCURRENCE' },
      { external_record_key: 'Generated unlinked evidence', occurred_at: occurred, code: 'COVERAGE_EVIDENCE_INTERVAL' },
    ]) {
      const denied = await f.call('POST', root + '/coverage-entries', f.reviewer, {
        ...key(COVERAGE),
        expected_intake_version: c.intake_version,
        expected_operation_version: c.operation_version,
        scope_id: c.scope.id,
        expected_scope_version: c.scope.version,
        expected_identity_fingerprint: c.scope.target.identity_fingerprint,
        expected_generation: c.generation,
        fact: {
          source: { source_id: register.source_id, source_version: register.source_version },
          external_record_key: bad.external_record_key,
          assistance_key: null,
          reference: 'Generated wrong/unlinked time',
          quantity: '0.500',
          unit: c.scope.item.unit,
          stage: 'issued',
          occurred_at: bad.occurred_at,
          effective_at: effective,
        },
      });
      assert.equal(denied.statusCode, 422);
      assert.equal(denied.json().error.code, bad.code);
    }
    const reconciled = await f.okay('POST', root + '/coverage-entries', f.reviewer, {
      ...key(COVERAGE),
      expected_intake_version: c.intake_version,
      expected_operation_version: c.operation_version,
      scope_id: c.scope.id,
      expected_scope_version: c.scope.version,
      expected_identity_fingerprint: c.scope.target.identity_fingerprint,
      expected_generation: c.generation,
      fact: {
        source: { source_id: register.source_id, source_version: register.source_version },
        external_record_key: recorded.json().id,
        assistance_key: null,
        reference: 'Generated reviewed family register explicitly records 0.500 kg for this assistance',
        quantity: '0.500',
        unit: c.scope.item.unit,
        stage: 'issued',
        occurred_at: occurred,
        effective_at: effective,
      },
    });
    assert(!reconciled.current.gaps.some((g: { code: string }) => g.code === 'ASSISTANCE_RECONCILIATION_REQUIRED'));
    assert.deepEqual(
      await app.deps.store.repo(C.evacuationAssistance).require(beforeRecord.id),
      beforeRecord,
      'register reconciliation must not modify the authoritative S06 record',
    );
    assert.equal(reconciled.current.capabilities.review.allowed, true);
    assert.equal(
      reconciled.current.entries.items[0].occurred_at,
      occurred,
      'preserve the exact whole-second body for client receipt verification',
    );
    const reviewed = await f.okay('POST', root + '/coverage-reviews', f.reviewer, {
      ...review,
      ...key(COVERAGE),
      expected_operation_version: reconciled.current.operation_version,
      expected_generation: reconciled.current.generation,
      expected_source_inventory_hash: reconciled.current.source_inventory_hash,
      result: 'reconciled_records',
      reference: 'Generated recorded S06 assistance and matching typed register reconciled',
    });
    assert.equal(reviewed.current.status, 'current');
    const decision = await f.okay('GET', root + '/decision?contract=' + DECISION, f.reviewer);
    assert.equal(decision.evaluation.status, 'ineligible');
    assert(decision.evaluation.reasons.some((r: { code: string }) => r.code === 'COVERAGE_ALREADY_ALLOCATED'));
    const current = reviewed.current,
      voided = await f.okay('POST', root + '/coverage-entries/' + reconciled.original.entry_id + '/corrections', f.reviewer, {
        ...key(COVERAGE),
        expected_intake_version: current.intake_version,
        expected_operation_version: current.operation_version,
        scope_id: current.scope.id,
        expected_scope_version: current.scope.version,
        expected_identity_fingerprint: current.scope.target.identity_fingerprint,
        expected_generation: current.generation,
        expected_entry_version: 1,
        reason: 'Generated mistaken register amount withdrawn',
        correction: {
          kind: 'void',
          provenance: {
            source: { source_id: register.source_id, source_version: register.source_version },
            reference: 'Generated correction evidence',
            effective_at: effective,
          },
        },
      });
    assert.equal(voided.current.capabilities.review.allowed, false);
    assert(voided.current.gaps.some((g: { code: string }) => g.code === 'ASSISTANCE_RECONCILIATION_REQUIRED'));
    assert.deepEqual(await app.deps.store.repo(C.evacuationAssistance).require(beforeRecord.id), beforeRecord);
  } finally {
    await app.close();
  }
});
// R1 (25 Dec 2026): a center's record of clothes or medicine could only be matched with more than 0 packs. Step 3 stayed shut,
// and the family's request could be neither approved nor declined.
it('center help that was no pack is matched with 0: it counts for nothing, and the family can get its pack', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00.250Z') });
  try {
    const normal = await normalArrivalFixture(app);
    await normal.arrive();
    await normal.grantOps(['View', 'Register evacuees', 'Manage evacuation', 'View evacuee needs', 'Record evacuee assistance']);
    const given = await normal.call('POST', '/staff/evacuation-families/' + normal.aggregateId + '/assistance', normal.operator, {
      client_uuid: crypto.randomUUID(),
      expected_version: (await normal.current()).aggregate.version,
      fields: {
        kind: 'Dry clothes',
        provider: 'Generated provider',
        occurred_at: app.deps.clock.now().toISOString(),
        follow_up: 'Generated follow-up',
        citizen_summary: '',
        private_note: '',
      },
    });
    assert.equal(given.statusCode, 200, given.body);
    const f = await physicalFixture(app, { rule: { repeat_rule: 'once_per_cycle' } }),
      id = await f.intake(),
      root = '/staff/relief-operations/' + id;
    await f.okay('POST', root + '/mapping', f.reviewer, f.mapBody(await f.operation(id)));
    const c = await f.okay('GET', root + '/coverage-context?contract=' + COVERAGE, f.reviewer),
      register = c.sources.items.find((s: { kind: string }) => s.kind === 'reviewed_family_register'),
      expected = (x: typeof c) => ({
        ...key(COVERAGE),
        expected_intake_version: x.intake_version,
        expected_operation_version: x.operation_version,
        scope_id: x.scope.id,
        expected_scope_version: x.scope.version,
        expected_identity_fingerprint: x.scope.target.identity_fingerprint,
        expected_generation: x.generation,
      }),
      match = (external_record_key: string) =>
        f.call('POST', root + '/coverage-entries', f.reviewer, {
          ...expected(c),
          fact: {
            source: { source_id: register.source_id, source_version: register.source_version },
            external_record_key,
            assistance_key: null,
            reference: 'Generated center record: clothes, no pack',
            quantity: '0',
            unit: c.scope.item.unit,
            stage: 'received',
            occurred_at: given.json().occurred_at,
            effective_at: c.server_time,
          },
        });
    assert.equal(c.capabilities.review.allowed, false);
    const loose = await match('Generated barangay list, line 4');
    assert.equal(loose.statusCode, 400, loose.body);
    assert.equal(loose.json().error.code, 'RELIEF_QUANTITY');
    const matched = await match(given.json().id);
    assert.equal(matched.statusCode, 200, matched.body);
    const now = matched.json().current;
    assert.equal(now.entries.items[0].quantity, '0');
    assert.deepEqual(
      now.gaps.map((g: { code: string }) => g.code),
      ['COVERAGE_REVIEW_REQUIRED'],
    );
    await f.okay('POST', root + '/coverage-reviews', f.reviewer, {
      ...expected(now),
      expected_source_inventory_hash: now.source_inventory_hash,
      reviewed_sources: now.sources.items.map((s: { source_id: string; source_version: number }) => ({
        source_id: s.source_id,
        source_version: s.source_version,
      })),
      result: 'reconciled_records',
      reference: 'Generated: the center record is matched',
    });
    const d = await f.okay('GET', root + '/decision?contract=' + DECISION, f.reviewer);
    assert.equal(d.evaluation.status, 'eligible');
    const approved = await f.okay('POST', root + '/decision', f.reviewer, f.decisionBody(d));
    assert.equal(approved.current.intake.stage, 'approved');
  } finally {
    await app.close();
  }
});
// 25 Dec 2026: the check is only who may see the family's stay. The Super Admin sees every office's families in Evacuee
// monitoring, but was asked for an evacuation office of their own here, so they could approve relief for no family in a center.
it('the relief of a family in a center: the Super Admin decides it with no evacuation office of their own; other staff need one', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00.250Z') });
  try {
    const normal = await normalArrivalFixture(app);
    await normal.arrive();
    const f = await physicalFixture(app),
      store = app.deps.store,
      id = await f.intake(),
      root = '/staff/relief-operations/' + id;
    assert.equal((await f.reviewed(id)).evaluation.status, 'eligible');
    // The page names who can decide it by the same rule (28 Dec 2026).
    const me = (await f.okay('GET', '/staff/me', f.reviewer)).person.name,
      named = async () =>
        ((await f.okay('GET', '/staff/who-can/relief-request/' + id, f.reviewer)).people as { name: string }[]).map((p) => p.name);
    assert.ok((await named()).includes(me));
    const held = (await store.repo(C.evacuationAccess).findOne({ person_id: 'viewer' }))!;
    await store.repo(C.evacuationAccess).update(held.id, { office_ids: [] }, held.version);
    assert.ok(!(await named()).includes(me), 'refused by the decision, so not named');
    const refused = await f.call('GET', root + '/decision?contract=' + DECISION, f.reviewer);
    assert.equal(refused.statusCode, 403, refused.body);
    assert.equal(refused.json().error.code, 'COVERAGE_EVAC_OFFICE_SCOPE');

    // The Super Admin reviews relief as anyone does: with the program's office and a review assignment.
    const target = await f.okay('GET', '/staff/relief-access-targets/sa', f.sa),
      binding = await store.repo(C.reliefIntakeAssignments).findOne({ person_id: 'sa', scope_key: 'overall' });
    await f.okay('PUT', '/staff/relief-access/' + target.target.profile_id, f.sa, {
      expected_version: target.access.version,
      office_ids: [...new Set([...target.access.office_ids, f.office.id])],
      warehouse_ids: target.access.warehouse_ids,
    });
    if (!binding?.active)
      await f.okay('PUT', '/staff/relief-intake-assignments/sa', f.sa, {
        ...key('S07-INTAKE-ASSIGNMENTS-1'),
        expected_version: binding?.version ?? 0,
        scope: { kind: 'tulong_overall' },
        active: true,
      });
    const own = await store.repo(C.evacuationAccess).findOne({ person_id: 'sa' });
    assert(!own?.office_ids.includes(normal.office.id));
    const d = await f.okay('GET', root + '/decision?contract=' + DECISION, f.sa);
    const approved = await f.okay('POST', root + '/decision', f.sa, f.decisionBody(d));
    assert.equal(approved.current.intake.stage, 'approved');
  } finally {
    await app.close();
  }
});
it('manual decline requires a safe reason without pretending coverage is eligible, and remains private on V1/V2', async () => {
  const f = await fixture();
  try {
    const { id, root } = await f.mapped(),
      d = await f.okay('GET', root + '/decision?contract=' + DECISION, f.reviewer);
    assert.equal(d.evaluation.status, 'needs_verification');
    const body = {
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
      evaluation_binding: null,
      note: null,
      supporting_reference: null,
      decision: 'decline',
      lines: [],
      citizen_reason: 'Generated safe reason',
    };
    const result = await f.okay('POST', root + '/decision', f.reviewer, body);
    assert.equal(result.current.intake.stage, 'declined');
    assert.equal(result.current.manual_decision.claim, null);
    assert.equal(await f.app.deps.store.repo(C.reliefCoverageClaims).count(), 0);
    const own = await f.okay('GET', '/citizen/relief-tracking/' + id + '?contract=S07-OWN-RELIEF-2', f.citizen);
    assert.equal(own.stage, 'declined');
    assert.equal(own.program, null);
    assert.equal(own.item, null);
    assert.equal(own.approved_quantity, null);
    assert.equal(own.assessment, null);
    assert.equal(own.decision.citizen_reason, body.citizen_reason);
    const denied = await f.call('GET', root + '/decision?contract=' + DECISION, f.citizen);
    assert.equal(denied.statusCode, 403);
    assert(!denied.json().error.details?.rejection);
    const absent = await f.call('GET', '/staff/relief-decision-commands/' + crypto.randomUUID() + '?contract=' + DECISION, f.reviewer);
    assert.equal(absent.statusCode, 404);
    assert.equal(absent.json().error.code, 'DECISION_COMMAND_UNRESOLVED');
    assert(!absent.json().error.details?.rejection);
  } finally {
    await f.app.close();
  }
});
it('a family claim also blocks a later person-scoped rule for the same canonical owner', async () => {
  const f = await fixture();
  try {
    const first = await f.mapped();
    await f.review(first.root);
    await f.okay('POST', first.root + '/decision', f.reviewer, await f.approveBody(first.root));
    await f.save({ ...f.form, coverage_unit: 'canonical_person' });
    await f.publish();
    const next = await f.mapped(),
      c = await f.coverage(next.root);
    assert.equal(c.scope.target.kind, 'canonical_person');
    await f.okay('POST', next.root + '/coverage-reviews', f.reviewer, {
      ...key(COVERAGE),
      ...f.expected(c),
      expected_source_inventory_hash: c.source_inventory_hash,
      reviewed_sources: c.sources.items.map((s: { source_id: string; source_version: number }) => ({
        source_id: s.source_id,
        source_version: s.source_version,
      })),
      result: 'reconciled_records',
      reference: 'Generated shared family claim reconciled',
    });
    const d = await f.okay('GET', next.root + '/decision?contract=' + DECISION, f.reviewer);
    assert.equal(d.evaluation.status, 'ineligible');
    assert.equal(d.evaluation.binding, null);
    assert(d.evaluation.reasons.some((r: { code: string }) => r.code === 'COVERAGE_ALREADY_ALLOCATED'));
    assert.equal(await f.app.deps.store.repo(C.reliefCoverageClaims).count(), 1);
  } finally {
    await f.app.close();
  }
});
it('source cursors are generation-scoped and schema rejection proves only the exact first invocation', async () => {
  const f = await fixture();
  try {
    const { root } = await f.mapped(),
      c = await f.coverage(root),
      first = await f.okay('GET', root + '/coverage-sources?contract=' + COVERAGE + '&limit=1', f.reviewer);
    assert(first.next_cursor);
    const source = c.sources.items.find((s: { kind: string }) => s.kind === 'reviewed_family_register'),
      body = {
        ...key(COVERAGE),
        ...f.expected(c),
        fact: {
          source: { source_id: source.source_id, source_version: source.source_version },
          external_record_key: 'Generated paged fact',
          assistance_key: null,
          reference: 'Generated folio',
          quantity: '0.125',
          unit: c.scope.item.unit,
          stage: 'received',
          occurred_at: c.server_time,
          effective_at: c.server_time,
        },
      };
    const invalid = { ...body, expected_operation_version: 0 },
      rejected = await f.call('POST', root + '/coverage-entries', f.reviewer, invalid);
    assert.equal(rejected.statusCode, 400);
    assert.equal(rejected.json().error.details.rejection.client_uuid, invalid.client_uuid);
    assert.deepEqual(rejected.json().error.details.rejection.target, { intake_id: c.intake_id, scope_id: c.scope.id });
    await f.okay('POST', root + '/coverage-entries', f.reviewer, body);
    const stale = await f.call(
      'GET',
      root + '/coverage-sources?contract=' + COVERAGE + '&limit=1&cursor=' + encodeURIComponent(first.next_cursor),
      f.reviewer,
    );
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, 'COVERAGE_CURSOR_CHANGED');
    assert(!stale.json().error.details?.rejection);
    const collision = await f.call('PUT', f.path + '/draft', f.reviewer, {
      ...f.saveBody(await f.context()),
      client_uuid: body.client_uuid,
    });
    assert.equal(collision.statusCode, 409);
    assert(!collision.json().error.details?.rejection);
  } finally {
    await f.app.close();
  }
});
it('a durable public projection counter starts at one and advances independently without invented physical history', async () => {
  const f = await fixture();
  try {
    const created = await f.okay('POST', '/citizen/relief-intakes', f.citizen, {
        ...key('S07-INTAKE-1'),
        need: 'Generated new draft',
        program_key: null,
        catalogue_choice: null,
      }),
      id = created.current.id;
    const get = () => f.okay('GET', '/citizen/relief-tracking/' + id + '?contract=S07-OWN-RELIEF-2', f.citizen),
      first = await get();
    assert.equal(first.version, 1);
    assert.equal(first.tracking_version, 1);
    assert.equal(first.history.length, 1);
    assert.equal(first.receipt_breakdown, null);
    await f.app.deps.store.run((tx) => advancePublicTracking(tx, id, first.version));
    await f.app.deps.store.run((tx) => advancePublicTracking(tx, id, first.version));
    const next = await get();
    assert.equal(next.version, 1);
    assert.equal(next.tracking_version, 3);
    assert.deepEqual(next.history, first.history);
    assert.equal(next.released_quantity, null);
    assert.equal(next.received_quantity, null);
    const row = await f.app.deps.store.repo(C.reliefTrackingRevisions).findOne({ intake_id: id });
    await get();
    assert.deepEqual(await f.app.deps.store.repo(C.reliefTrackingRevisions).findOne({ intake_id: id }), row);
  } finally {
    await f.app.close();
  }
});
it('full-stage recovery remains truthful on synthetic later-stage fixtures without claiming physical endpoints or quantities', async () => {
  const f = await fixture();
  try {
    const { id, root } = await f.mapped(),
      review = await f.review(root),
      body = await f.approveBody(root),
      approved = await f.okay('POST', root + '/decision', f.reviewer, body);
    for (const stage of ['reserved', 'released', 'delivery_recorded', 'received', 'cancelled'] as const) {
      // Test-only persisted boundary fixture. No S07 physical command or stock movement is being implemented here.
      await f.app.deps.store.run(async (tx) => {
        const old = await tx.repo(C.reliefIntakes).require(id),
          row = await tx.repo(C.reliefIntakes).update(id, { stage }, old.version);
        await tx.repo(C.reliefIntakeHistory).insert({
          intake_id: id,
          intake_version: row.version,
          stage,
          recorded_at: f.app.deps.clock.now().toISOString(),
          actor_user_id: approved.original.actor_user_id,
          acting_person_id: approved.original.acting_person_id,
        });
        await advancePublicTracking(tx, id, old.version);
      });
      const decision = await f.okay('GET', '/staff/relief-decision-commands/' + body.client_uuid + '?contract=' + DECISION, f.reviewer);
      assert.deepEqual(decision.original, approved.original);
      assert.equal(decision.current.intake.stage, stage);
      assert.equal(decision.current.evaluation, null);
      assert.equal(decision.current.capabilities.approve.allowed, false);
      assert.equal(decision.current.manual_decision.claim.state, 'approved');
      const coverage = await f.okay(
        'GET',
        '/staff/relief-coverage-commands/' + review.original.client_uuid + '?contract=' + COVERAGE,
        f.reviewer,
      );
      assert.deepEqual(coverage.original, review.original);
      assert.equal(coverage.current.intake_stage, stage);
      assert.equal(coverage.current.capabilities.review.allowed, false);
      const own = await f.okay('GET', '/citizen/relief-tracking/' + id + '?contract=S07-OWN-RELIEF-2', f.citizen);
      assert.equal(own.stage, stage);
      assert.equal(own.released_quantity, null);
      assert.equal(own.received_quantity, null);
      assert.equal(own.receipt_breakdown, null);
    }
    assert.equal(await f.app.deps.store.repo(C.reliefStockMovements).count(), 0);
  } finally {
    await f.app.close();
  }
});

// 25 Dec 2026: a program's approvals were read to be counted, and past 500 in its life approving, its page and applying
// to it were all refused. They are counted now, and every rule still answers the same.
it('a program goes on past 500 approvals: approving, its slots, one help per family, its page and applying to it', async () => {
  const SLOTS = 503,
    window = { mode: 'always', from: '', to: '', slots: SLOTS };
  const f = await fixture(undefined, { window, eligibility: { barangays: [], minAge: null, maxAge: null, oncePer: 'ever' } }),
    { store } = f.app.deps;
  try {
    const first = await f.mapped();
    await f.review(first.root);
    await f.okay('POST', first.root + '/decision', f.reviewer, await f.approveBody(first.root));
    const claim = (await store.repo(C.reliefCoverageClaims).findOne({ intake_id: first.id }))!;
    await store.run(async (tx) => {
      for (let i = 0; i < 506; i++)
        await tx.repo(C.reliefCoverageClaims).insert({
          scope_id: crypto.randomUUID(),
          intake_id: crypto.randomUUID(),
          program_key: claim.program_key,
          claim: { ...claim.claim, id: crypto.randomUUID(), state: i < 501 ? 'received' : 'cancelled' },
        });
    });
    const program = async () =>
      (await f.okay('GET', '/staff/programs', f.sa)).items.find((p: { key: string }) => p.key === f.svc.key) as {
        slots_taken: number;
        slots_remaining: number;
        window_status: string;
      };
    assert.equal(await slotsTaken(store, f.svc.key), 502, 'the five cancelled hold no slot');
    assert.deepEqual([(await program()).slots_taken, (await program()).slots_remaining], [502, 1]);
    const impact = await f.okay('GET', f.path + '/revoke-impact?contract=S07-PROGRAM-RULES-2', f.reviewer);
    assert.deepEqual([impact.approved, impact.released], [1, 0]);

    const reasons = async (root: string) =>
      (await f.okay('GET', root + '/decision?contract=' + DECISION, f.reviewer)).evaluation.reasons.map((r: { code: string }) => r.code);
    // The family helped first can not be helped again; two others ask for the one slot left at the same moment.
    const again = await f.mapped();
    // Its first approval is on record, so the review can't say there are none.
    await f.review(again.root, 'reconciled_records');
    assert((await reasons(again.root)).includes('PROGRAMME_RECIPIENT_LIMIT'));
    const two = [await f.family('SlotOne', '09999998861'), await f.family('SlotTwo', '09999998862')];
    const bodies = await Promise.all(two.map((x) => f.approveBody(x.root)));
    const results = await Promise.all(two.map((x, i) => f.call('POST', x.root + '/decision', f.reviewer, bodies[i])));
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409], results.map((r) => r.body).join(' | '));
    const loser = two[results.findIndex((r) => r.statusCode === 409)]!;
    assert.deepEqual(await reasons(loser.root), ['PROGRAMME_WINDOW_CLOSED']);
    assert.deepEqual([(await program()).slots_remaining, (await program()).window_status], [0, 'Full']);

    const apply = async () =>
      f.call(
        'POST',
        '/citizen/requests',
        loser.h,
        await withRequiredFiles(f.app, loser.h, { client_uuid: crypto.randomUUID(), service_key: f.svc.key }),
      );
    const full = await apply();
    assert.deepEqual([full.statusCode, full.json().error.code], [409, 'SERVICE_CLOSED'], full.body);
    await f.okay('PUT', '/staff/programs/' + f.svc.key + '/window', f.sa, { window: { ...window, slots: SLOTS + 1 } });
    const filed = await apply();
    assert.equal(filed.statusCode, 201, filed.body);
    assert.equal((await program()).slots_taken, SLOTS + 1);
  } finally {
    await f.app.close();
  }
});

// Second reader, 25 Dec 2026: approving counted imported past records against the program's slots, while its page, filing and
// the app's catalog did not (or the other way round), and one family's approval must not send back a decision open for another.
it("one family's approval leaves another's open decision standing, and imported past records take no slot anywhere", async () => {
  const f = await fixture(undefined, { window: { mode: 'always', from: '', to: '', slots: 2 } }),
    { store } = f.app.deps;
  try {
    const [a, b, late] = [
      await f.family('StandOne', '09999998871'),
      await f.family('StandTwo', '09999998872'),
      await f.family('StandLate', '09999998873'),
    ];
    // Past records of this program, as an import leaves them (copied from a request for another service).
    const filed = await f.call(
      'POST',
      '/citizen/requests',
      late.h,
      await withRequiredFiles(f.app, late.h, { client_uuid: crypto.randomUUID(), service_key: 'tulong_burial' }),
    );
    assert.equal(filed.statusCode, 201, filed.body);
    const {
      id: _id,
      version: _version,
      created_at: _created,
      updated_at: _updated,
      ...row
    } = (await store.repo(C.requests).findOne({ service_key: 'tulong_burial', applicant_account_id: late.accountId }))!;
    for (let i = 0; i < 3; i++)
      await store.repo(C.requests).insert({
        ...row,
        client_uuid: crypto.randomUUID(),
        reference_no: `PAST-${i}`,
        service_key: f.svc.key,
        applicant_user_id: null,
        applicant_account_id: null,
        status: 'Released',
        source: 'Imported',
      });
    const catalog = async () =>
      (await f.okay('GET', '/catalog', {})).tulong.find((x: { key: string }) => x.key === f.svc.key) as {
        accepting_requests: boolean;
        closed_reason: string | null;
      };
    const program = async () => (await f.okay('GET', '/staff/programs', f.sa)).items.find((p: { key: string }) => p.key === f.svc.key);
    assert.equal((await program()).slots_taken, 0, 'past records are history');
    assert.equal((await catalog()).accepting_requests, true);

    // Both decisions are open; approving the first changes nothing the second one rests on.
    const [forA, forB, forLate] = [await f.approveBody(a.root), await f.approveBody(b.root), await f.approveBody(late.root)];
    await f.okay('POST', a.root + '/decision', f.reviewer, forA);
    assert.equal((await program()).slots_taken, 1);
    await f.okay('POST', b.root + '/decision', f.reviewer, forB);
    // The two slots are taken: the third decision is refused, and the program page and the app's catalog say so too.
    const third = await f.call('POST', late.root + '/decision', f.reviewer, forLate);
    assert.deepEqual([third.statusCode, third.json().error.code], [409, 'DECISION_BINDING_CHANGED'], third.body);
    assert.deepEqual([(await program()).slots_remaining, (await program()).window_status], [0, 'Full']);
    assert.deepEqual([(await catalog()).accepting_requests, (await catalog()).closed_reason], [false, 'All 2 slots are taken.']);
  } finally {
    await f.app.close();
  }
});

// 25 Dec 2026: every application to a program with slots gave its window another version, and the published relief rule was
// compared with that version. So one application stopped mapping, approving and declining until the rule was published again.
it('ten applications between publishing and approving leave the rule standing, and two approvals at once share no last slot', async () => {
  const window = { mode: 'always', from: '', to: '', slots: 12 };
  const f = await fixture(undefined, { window }),
    { store } = f.app.deps;
  try {
    const apply = async (h: Record<string, string>) =>
      f.call(
        'POST',
        '/citizen/requests',
        h,
        await withRequiredFiles(f.app, h, { client_uuid: crypto.randomUUID(), service_key: f.svc.key }),
      );
    const evaluation = async (root: string) => (await f.okay('GET', root + '/decision?contract=' + DECISION, f.reviewer)).evaluation;
    const codes = (ev: { reasons: { code: string }[] }) => ev.reasons.map((r) => r.code);
    const a = await f.family('RuleOne', '09999998881'),
      b = await f.family('RuleTwo', '09999998882');
    const rule = (await f.context()).options.eligibility,
      openBefore = await f.approveBody(a.root);

    for (const [i, letter] of [...'ABCDEFGHIJ'].entries()) {
      const who = await verifiedCitizen(f.app, {
        first: 'Applicant' + letter,
        last: 'Generated',
        mobile: `0999999889${i}`,
        barangay: 'Tawad',
      });
      const filed = await apply(who.h);
      assert.equal(filed.statusCode, 201, filed.body);
    }
    assert.equal((await store.repo(C.programWindows).findOne({ service_key: f.svc.key }))!.claims, 10);
    assert.deepEqual((await f.context()).options.eligibility, rule, 'a rule reviewed before them can still be published');
    // A decision opened before they came is saved as it is, and a request mapped after them uses the same published rule.
    await f.okay('POST', a.root + '/decision', f.reviewer, openBefore);
    const c = await f.family('RuleThree', '09999998883');

    // One slot is left: two families are approved for it at the same moment.
    const two = [b, c];
    const bodies = [await f.approveBody(b.root), await f.approveBody(c.root)];
    const results = await Promise.all(two.map((x, i) => f.call('POST', x.root + '/decision', f.reviewer, bodies[i])));
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409], results.map((r) => r.body).join(' | '));
    assert.equal(await slotsTaken(store, f.svc.key), 12, 'ten applications and two approvals');
    const loser = two[results.findIndex((r) => r.statusCode === 409)]!;
    const full = await evaluation(loser.root);
    assert.deepEqual([full.status, codes(full)], ['ineligible', ['PROGRAMME_WINDOW_CLOSED']]);
    const late = await apply(loser.h);
    assert.deepEqual([late.statusCode, late.json().error.code], [409, 'SERVICE_CLOSED'], late.body);

    // Slots offered are the program's own terms: changing them still needs the rule published again.
    await f.okay('PUT', '/staff/programs/' + f.svc.key + '/window', f.sa, { window: { ...window, slots: 13 } });
    const changed = await evaluation(loser.root);
    assert.equal(changed.status, 'needs_configuration');
    assert(codes(changed).includes('MAPPING_OR_PUBLICATION_CHANGED'));
    await f.save();
    await f.publish();
    await f.okay('POST', loser.root + '/mapping', f.reviewer, f.mapBody(await f.operation(loser.root.split('/').at(-1)!)));
    assert(!codes(await evaluation(loser.root)).includes('MAPPING_OR_PUBLICATION_CHANGED'));
  } finally {
    await f.app.close();
  }
});
