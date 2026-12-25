import assert from 'node:assert/strict';
import { it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { buildDemoApp } from '../helpers.ts';
import { ruleFixture, key } from '../relief-rules-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { RULES, ASSESS } from '../../src/modules/relief-rules/schemas.ts';
import { bodyHash } from '../../src/modules/relief-intake/service.ts';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { randomIdGen } from '../../src/ports/idgen.ts';
class FaultStore extends MemoryEngine {
  protected override readonly persistsRows = true;
  fail = false;
  protected override async persist() {
    if (this.fail) throw Error('Generated rules commit failure');
  }
}
async function setup() {
  const clock = new ManualClock('2026-10-19T00:00:00Z'),
    store = new FaultStore(clock, randomIdGen),
    app = await buildDemoApp({}, { clock, store });
  return { ...(await ruleFixture(app)), store, clock };
}
it('raw draft roundtrip, immutable publication, active save, explicit replacement/revoke and historical recovery', async () => {
  const f = await setup();
  try {
    const ctx = await f.context();
    assert.equal(ctx.head, null);
    assert.equal(ctx.options.eligibility[0].window_version, 0);
    const raw = { ...f.form, quantity_raw: ' 1. ', supporting_reference_raw: '  ñ\n ', citizen_quantities_raw: ' 1,unfinished,' },
      saved = await f.save(raw);
    assert.deepEqual(saved.current.head.draft.form, raw);
    assert.equal(saved.current.head.draft.preview.material, null);
    const invalid = await f.call('POST', f.path + '/publish', f.reviewer, {
      ...key(),
      expected_record_version: 1,
      expected_draft_version: 1,
      expected_active_revision: null,
      reviewed_form_hash: saved.current.head.draft.form_hash,
      reviewed_material_hash: 'a'.repeat(64),
    });
    assert.equal(invalid.statusCode, 422, invalid.body);
    assert.equal(invalid.json().error.details.rejection.first_dispatch_only, true);
    await f.save();
    const published = await f.publish(),
      active = published.current.head.active;
    assert.equal(active.revision, 1);
    assert.equal(await f.app.deps.store.repo(C.reliefRulePublications).count(), 1);
    const changed = await f.save(raw);
    assert.deepEqual(changed.current.head.active, active);
    assert.equal(changed.current.head.publication_sequence, 1);
    const original = await f.okay(
      'GET',
      '/staff/relief-rule-commands/' + published.original.client_uuid + '?contract=' + RULES,
      f.reviewer,
    );
    assert.deepEqual(original.original, published.original);
    assert.equal(original.current.head.version, 4);
    await f.save();
    const replaced = await f.publish();
    assert.equal(replaced.current.head.active.revision, 2);
    assert.equal(await f.app.deps.store.repo(C.reliefRulePublications).count(), 2);
    const revoked = await f.okay('POST', f.path + '/revoke', f.reviewer, {
      ...key(),
      expected_record_version: 6,
      expected_active_revision: 2,
      reason: 'Generated explicit revoke',
    });
    assert.equal(revoked.current.head.active, null);
    assert.equal(revoked.current.head.publication_sequence, 2);
    assert(revoked.current.head.draft);
    assert.deepEqual((await f.app.deps.store.repo(C.reliefRulePublications).require(active.id)).material, active);
  } finally {
    await f.app.close();
  }
});
it('mapping and pure evaluation preserve citizen/stock state; raw draft save keeps mapping current, publication switch invalidates', async () => {
  const f = await setup();
  try {
    await f.save();
    await f.publish();
    const id = await f.intake(),
      before = await f.app.deps.store.repo(C.reliefIntakes).require(id),
      hist = await f.app.deps.store.repo(C.reliefIntakeHistory).find({ where: { intake_id: id } }),
      stock = await f.app.deps.store.repo(C.reliefStockMovements).count();
    const context = await f.operation(id),
      body = f.mapBody(context),
      mapped = await f.okay('POST', '/staff/relief-operations/' + id + '/mapping', f.reviewer, body);
    assert.equal(mapped.current.operation.version, 1);
    assert.equal(mapped.current.evaluation.status, 'needs_verification');
    assert.equal(mapped.current.evaluation.binding, null);
    assert.deepEqual(await f.app.deps.store.repo(C.reliefIntakes).require(id), before);
    assert.deepEqual(await f.app.deps.store.repo(C.reliefIntakeHistory).find({ where: { intake_id: id } }), hist);
    assert.equal(await f.app.deps.store.repo(C.reliefStockMovements).count(), stock);
    const count = await f.app.deps.store.repo(C.reliefRuleCommands).count(),
      audits = await f.app.deps.store.repo(C.auditLog).count();
    for (let i = 0; i < 2; i++) {
      const ev = await f.okay('GET', '/staff/relief-operations/' + id + '/evaluation?contract=' + ASSESS, f.reviewer);
      assert.equal(ev.status, 'needs_verification');
      assert.equal(ev.manual_approval_recorded, false);
    }
    assert.equal(await f.app.deps.store.repo(C.reliefRuleCommands).count(), count);
    assert.equal(await f.app.deps.store.repo(C.auditLog).count(), audits);
    await f.save({ ...f.form, quantity_raw: 'unfinished' });
    assert.equal((await f.operation(id)).evaluation.status, 'needs_verification');
    await f.save();
    await f.publish();
    assert.equal((await f.operation(id)).evaluation.status, 'needs_configuration');
    const recovered = await f.okay('GET', '/staff/relief-mapping-commands/' + body.client_uuid + '?contract=' + ASSESS, f.reviewer);
    assert.deepEqual(recovered.original, mapped.original);
    assert.equal(recovered.current.evaluation.status, 'needs_configuration');
  } finally {
    await f.app.close();
  }
});
it('exact replay, target-bound first proof, stale/concurrent versions and unknown GET uncertainty', async () => {
  const f = await setup();
  try {
    const b = f.saveBody(await f.context()),
      first = await f.okay('PUT', f.path + '/draft', f.reviewer, b),
      replay = await f.okay('PUT', f.path + '/draft', f.reviewer, b);
    assert.deepEqual(first.original, replay.original);
    const collision = await f.call('PUT', f.path + '/draft', f.reviewer, { ...b, draft_form: { ...f.form, quantity_raw: '3' } });
    assert.equal(collision.statusCode, 409);
    assert(!collision.json().error.details?.rejection);
    const stale = { ...b, ...key() },
      r = await f.call('PUT', f.path + '/draft', f.reviewer, stale);
    assert.equal(r.statusCode, 409);
    assert.equal(r.json().error.details.rejection.request_hash, bodyHash(stale));
    assert.deepEqual(r.json().error.details.rejection.target, { program_key: f.svc.key });
    const unresolved = await f.call('GET', '/staff/relief-rule-commands/' + stale.client_uuid + '?contract=' + RULES, f.reviewer);
    assert.equal(unresolved.statusCode, 404);
    assert(!unresolved.json().error.details?.rejection);
    const context = await f.context(),
      results = await Promise.all([
        f.call('PUT', f.path + '/draft', f.reviewer, f.saveBody(context)),
        f.call('PUT', f.path + '/draft', f.reviewer, f.saveBody(context)),
      ]);
    assert.deepEqual(results.map((x) => x.statusCode).sort(), [200, 409]);
  } finally {
    await f.app.close();
  }
});
it('actual assignment, fine rights, explicit office, current recovery and citizen privacy gate all normal routes', async () => {
  const f = await setup();
  try {
    const saved = await f.save();
    assert.equal((await f.call('GET', f.path + '?contract=' + RULES, f.citizen)).statusCode, 403);
    assert.equal((await f.call('GET', f.path + '?contract=' + RULES, f.sa)).statusCode, 403);
    const binding = (await f.app.deps.store.repo(C.reliefIntakeAssignments).findOne({ person_id: 'viewer', scope_key: 'overall' }))!;
    await f.okay('PUT', '/staff/relief-intake-assignments/viewer', f.sa, {
      ...key('S07-INTAKE-ASSIGNMENTS-1'),
      expected_version: binding.version,
      scope: { kind: 'tulong_overall' },
      active: false,
    });
    assert.equal(
      (await f.call('GET', '/staff/relief-rule-commands/' + saved.original.client_uuid + '?contract=' + RULES, f.reviewer)).statusCode,
      403,
    );
    const denied = await f.call('PUT', f.path + '/draft', f.reviewer, f.saveBody(saved.current));
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.json().error.details.rejection.kind, 'save_draft');
    const unauth = await f.call('PUT', f.path + '/draft', {}, f.saveBody(saved.current));
    assert.equal(unauth.statusCode, 401);
    assert(!unauth.json().error.details?.rejection);
  } finally {
    await f.app.close();
  }
});
it('failed persistence rolls back head/publication/history/command/audit without rejection proof', async () => {
  const f = await setup();
  try {
    const body = f.saveBody(await f.context()),
      audit = await f.app.deps.store.repo(C.auditLog).count();
    f.store.fail = true;
    const failed = await f.call('PUT', f.path + '/draft', f.reviewer, body);
    f.store.fail = false;
    assert.equal(failed.statusCode, 500);
    assert(!failed.json().error.details?.rejection);
    assert.deepEqual(
      await Promise.all([
        f.app.deps.store.repo(C.reliefRuleHeads).count(),
        f.app.deps.store.repo(C.reliefRuleHistory).count(),
        f.app.deps.store.repo(C.reliefRuleCommands).count(),
        f.app.deps.store.repo(C.reliefRulePublications).count(),
      ]),
      [0, 0, 0, 0],
    );
    assert.equal(await f.app.deps.store.repo(C.auditLog).count(), audit);
    assert.equal((await f.context()).head, null);
    assert.equal((await f.call('GET', '/staff/relief-rule-commands/' + randomUUID() + '?contract=' + RULES, f.reviewer)).statusCode, 404);
  } finally {
    await f.app.close();
  }
});
it('mapping rejects stale identity/unit/quantity and source changes without mutating intake or issuing eligibility', async () => {
  const f = await setup();
  try {
    await f.save();
    await f.publish();
    const id = await f.intake(),
      c = await f.operation(id),
      b = f.mapBody(c),
      path = '/staff/relief-operations/' + id + '/mapping';
    for (const body of [
      { ...b, ...key(ASSESS), expected_identity_fingerprint: 'stale' },
      { ...b, ...key(ASSESS), line: { ...b.line, quantity: '3.000' } },
      { ...b, ...key(ASSESS), line: { ...b.line, unit: { ...b.line.unit, item_version: 99 } } },
    ]) {
      const r = await f.call('POST', path, f.reviewer, body);
      assert([409, 422].includes(r.statusCode), r.body);
      assert.equal(r.json().error.details.rejection.request_hash, bodyHash(body));
    }
    const mapped = await f.okay('POST', path, f.reviewer, b);
    assert.equal(mapped.current.mapping.version, 1);
    // R2 (25 Dec 2026): an edit of the item keeps the choice; a closed item needs another one.
    await f.editItem({ name: 'Generated revised item' });
    assert.equal((await f.operation(id)).evaluation.status, 'needs_verification');
    await f.editItem({ active: false });
    assert.equal((await f.operation(id)).evaluation.status, 'needs_configuration');
    assert.equal((await f.app.deps.store.repo(C.reliefIntakes).require(id)).version, 3);
    assert.equal(await f.app.deps.store.repo(C.reliefOperations).count(), 1);
  } finally {
    await f.app.close();
  }
});
it('explicit fine and office access are separate from assignment; both rule and mapping reads reject removed scope', async () => {
  const f = await setup();
  try {
    await f.save();
    await f.publish();
    const id = await f.intake();
    const profile = (await f.app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!,
      acl = (await f.app.deps.store.repo(C.reliefAccess).findOne({ person_id: 'viewer' }))!;
    await f.okay('PUT', '/staff/relief-access/' + profile.id, f.sa, { expected_version: acl.version, office_ids: [], warehouse_ids: [] });
    assert.equal((await f.call('GET', f.path + '?contract=' + RULES, f.reviewer)).statusCode, 403);
    const list = await f.okay('GET', '/staff/relief-program-rule-context?contract=' + RULES, f.reviewer);
    assert.deepEqual(list.items, []);
    const op = await f.operation(id);
    assert.equal(op.capabilities.map.allowed, false);
    assert.equal(op.evaluation.status, 'needs_configuration');
    assert.equal(
      (await f.call('GET', '/staff/relief-mapping-commands/' + randomUUID() + '?contract=' + ASSESS, f.reviewer)).statusCode,
      404,
    );
    const malformed = await f.call('PUT', f.path + '/draft', f.reviewer, { ...key(), draft_form: {} });
    assert.equal(malformed.statusCode, 400);
    assert(!malformed.json().error.details?.rejection);
  } finally {
    await f.app.close();
  }
});
it('new UUID namespace cannot be reused by accepted intake writes and known collisions never obtain no-commit proof', async () => {
  const f = await setup();
  try {
    const saved = await f.save(),
      id = await f.intake();
    const collision = await f.call('POST', '/staff/relief-intakes/' + id + '/start-assessment', f.reviewer, {
      ...key('S07-ASSESSMENT-1'),
      client_uuid: saved.original.client_uuid,
      expected_version: 3,
    });
    assert.equal(collision.statusCode, 409);
    assert(!collision.json().error.details?.rejection);
  } finally {
    await f.app.close();
  }
});
it('Tulong rule owner can configure with Relief View, while mapping independently requires Approve relief', async () => {
  const f = await setup();
  try {
    await f.save();
    await f.publish();
    const id = await f.intake();
    await f.okay('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: 'lgu',
      tabs: {
        sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View'] } },
        tulong: { subs: ['programs', 'applications'], items: { [f.svc.item]: ['View', 'Approve'] } },
      },
    });
    assert.equal((await f.context()).capabilities.save_draft.allowed, true);
    await f.save();
    assert.equal((await f.call('GET', '/staff/relief-operations/' + id + '?contract=' + ASSESS, f.reviewer)).statusCode, 403);
    assert.equal((await f.call('GET', '/staff/relief-operations/' + id + '/evaluation?contract=' + ASSESS, f.reviewer)).statusCode, 403);
  } finally {
    await f.app.close();
  }
});
it('WEB-A-INTEGRATION-001: mapped programme-only authority reads/evaluates/remaps/recovers without widening legacy unassigned intake', async () => {
  const f = await setup();
  try {
    await f.save();
    await f.publish();
    const id = await f.intake(),
      unmapped = await f.intake(),
      before = await f.app.deps.store.repo(C.reliefIntakes).require(id),
      initial = f.mapBody(await f.operation(id));
    const mapped = await f.okay('POST', '/staff/relief-operations/' + id + '/mapping', f.reviewer, initial);
    const overall = (await f.app.deps.store.repo(C.reliefIntakeAssignments).findOne({ person_id: 'viewer', scope_key: 'overall' }))!;
    await f.okay('PUT', '/staff/relief-intake-assignments/viewer', f.sa, {
      ...key('S07-INTAKE-ASSIGNMENTS-1'),
      expected_version: 0,
      scope: { kind: 'program', program_key: f.svc.key },
      active: true,
    });
    await f.okay('PUT', '/staff/relief-intake-assignments/viewer', f.sa, {
      ...key('S07-INTAKE-ASSIGNMENTS-1'),
      expected_version: overall.version,
      scope: { kind: 'tulong_overall' },
      active: false,
    });
    const current = await f.operation(id);
    assert.equal(current.applicable_assignment.scope.kind, 'program');
    assert.equal(current.applicable_assignment.scope.program.key, f.svc.key);
    assert.equal(current.intake.original_program, null);
    assert.equal(
      (await f.okay('GET', '/staff/relief-operations/' + id + '/evaluation?contract=' + ASSESS, f.reviewer)).status,
      'needs_verification',
    );
    const recovery = '/staff/relief-mapping-commands/' + initial.client_uuid + '?contract=' + ASSESS;
    assert.deepEqual((await f.okay('GET', recovery, f.reviewer)).original, mapped.original);
    await f.okay('POST', '/staff/relief-operations/' + id + '/mapping', f.reviewer, f.mapBody(current));
    assert.equal((await f.call('GET', '/staff/relief-operations/' + unmapped + '?contract=' + ASSESS, f.reviewer)).statusCode, 403);
    assert.equal((await f.call('GET', '/staff/relief-intakes/' + id + '?contract=S07-ASSESSMENT-1', f.reviewer)).statusCode, 403);
    assert.deepEqual((await f.okay('GET', '/staff/relief-intakes?contract=S07-ASSESSMENT-1', f.reviewer)).items, []);
    assert.deepEqual(await f.app.deps.store.repo(C.reliefIntakes).require(id), before);
    const profile = (await f.app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!,
      acl = (await f.app.deps.store.repo(C.reliefAccess).findOne({ person_id: 'viewer' }))!;
    await f.okay('PUT', '/staff/relief-access/' + profile.id, f.sa, { expected_version: acl.version, office_ids: [], warehouse_ids: [] });
    assert.equal((await f.call('GET', '/staff/relief-operations/' + id + '?contract=' + ASSESS, f.reviewer)).statusCode, 403);
    assert.equal((await f.call('GET', recovery, f.reviewer)).statusCode, 403);
    await f.okay('PUT', '/staff/relief-access/' + profile.id, f.sa, {
      expected_version: acl.version + 1,
      office_ids: [f.office.id],
      warehouse_ids: [],
    });
    const fine = {
      sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View', 'Approve relief'] } },
      tulong: { subs: ['programs', 'applications'], items: { [f.svc.item]: ['View', 'Approve'] } },
    };
    await f.okay('PUT', '/staff/users/viewer/grants', f.sa, { scope: [], tabs: fine });
    assert.equal((await f.call('GET', '/staff/relief-operations/' + id + '?contract=' + ASSESS, f.reviewer)).statusCode, 403);
    assert.equal((await f.call('GET', recovery, f.reviewer)).statusCode, 403);
    await f.okay('PUT', '/staff/users/viewer/grants', f.sa, { scope: 'lgu', tabs: fine });
    const medical = (await f.app.deps.store
      .repo(C.reliefIntakeAssignments)
      .findOne({ person_id: 'viewer', scope_key: 'program:' + f.svc.key }))!;
    await f.okay('PUT', '/staff/relief-intake-assignments/viewer', f.sa, {
      ...key('S07-INTAKE-ASSIGNMENTS-1'),
      expected_version: 0,
      scope: { kind: 'program', program_key: 'tulong_burial' },
      active: true,
    });
    await f.okay('PUT', '/staff/relief-intake-assignments/viewer', f.sa, {
      ...key('S07-INTAKE-ASSIGNMENTS-1'),
      expected_version: medical.version,
      scope: { kind: 'program', program_key: f.svc.key },
      active: false,
    });
    assert.equal((await f.call('GET', '/staff/relief-operations/' + id + '?contract=' + ASSESS, f.reviewer)).statusCode, 403);
    assert.equal((await f.call('GET', recovery, f.reviewer)).statusCode, 403);
  } finally {
    await f.app.close();
  }
});
