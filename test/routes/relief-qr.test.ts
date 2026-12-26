import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it, beforeEach, afterEach } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp, bearer, signIn, NICANOR } from '../helpers.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { C } from '../../src/data/collections.ts';
import { CONTRACT } from '../../src/modules/relief-qr/schemas.ts';
import { PHYSICAL } from '../../src/modules/relief-physical/schemas.ts';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { randomIdGen } from '../../src/ports/idgen.ts';
import { caller, verifiedCitizen, withRequiredFiles } from '../request-helpers.ts';
import { bodyHash } from '../../src/modules/relief-intake/service.ts';
import { canonicalFamily } from '../../src/modules/evacuees/identity.ts';
import { ManualDecision } from '../../src/modules/relief-coverage/schemas.ts';
import { liveDefinition } from '../../src/modules/catalog/service.ts';

describe('normal opaque relief request reference', () => {
  let app: FastifyInstance, clock: ManualClock, f: Awaited<ReturnType<typeof physicalFixture>>, id: string, root: string;
  const call = (method: 'GET' | 'POST', path: string, h: Record<string, string>, body?: object) =>
    app.inject({ method, url: '/api/v1' + path, headers: h, ...(body ? { payload: body } : {}) });
  const okay = async (method: 'GET' | 'POST', path: string, h: Record<string, string>, body?: object) => {
    const r = await call(method, path, h, body);
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const own = () => okay('GET', root + '?contract=' + CONTRACT, f.citizen);
  const genBody = async (replace = false) => {
    const x = await own();
    return {
      contract: CONTRACT,
      client_uuid: randomUUID(),
      expected_intake_version: x.intake.version,
      replace_reference: replace ? { id: x.reference.id, version: x.reference.version } : null,
    };
  };
  const mint = async () => okay('POST', root, f.citizen, await genBody());
  const resolve = (code: string, patch = {}) =>
    okay('POST', '/staff/relief-distribution-references/resolve', f.reviewer, {
      contract: CONTRACT,
      reference: code,
      expected_program_key: f.svc.key,
      expected_cycle_id: f.cycle.id,
      ...patch,
    });
  const domains = async () =>
    Promise.all([
      app.deps.store.repo(C.reliefLots).find({}),
      app.deps.store.repo(C.reliefIntakes).find({}),
      app.deps.store.repo(C.reliefOperations).find({}),
      app.deps.store.repo(C.reliefCoverageClaims).find({}),
      app.deps.store.repo(C.reliefStockMovements).find({}),
      app.deps.store.repo(C.reliefPhysicalCommands).find({}),
    ]);
  beforeEach(async () => {
    clock = new ManualClock('2026-10-23T00:00:00.250Z');
    app = await buildDemoApp({}, { clock });
    f = await physicalFixture(app);
    id = (await f.approved()).id;
    root = '/citizen/own-relief-intakes/' + id + '/distribution-reference';
  });
  afterEach(() => app.close());
  it('GET never mints; explicit opaque own generation and exact UUID recovery leave source domains unchanged', async () => {
    const before = await domains(),
      x = await own();
    assert.equal(x.state, 'unavailable');
    assert.equal(x.reference, null);
    assert.equal(x.capabilities.generate, true);
    assert.equal(await app.deps.store.repo(C.reliefDistributionReferences).count(), 0);
    const b = await genBody(),
      m = await okay('POST', root, f.citizen, b),
      ref = m.current.reference;
    assert.equal(m.current.state, 'available');
    assert.match(ref.code, /^MLG-RD1\./);
    assert.notEqual(ref.code, 'MLG-RD1.' + ref.id);
    assert.notEqual(ref.id, id);
    assert.equal(m.current.requires_staff_recipient_verification, true);
    assert.equal(m.current.account_binding, 'verified_account_owner');
    const replay = await okay('POST', root, f.citizen, b);
    assert.deepEqual(replay, m);
    const recovered = await okay(
      'GET',
      '/citizen/relief-distribution-reference-commands/' + b.client_uuid + '?contract=' + CONTRACT,
      f.citizen,
    );
    assert.deepEqual(recovered, m);
    assert.equal(await app.deps.store.repo(C.reliefDistributionReferences).count(), 1);
    assert.deepEqual(await domains(), before);
    const serialized = JSON.stringify(await app.deps.store.repo(C.auditLog).find({}));
    assert.equal(serialized.includes(ref.code), false);
    assert.equal(serialized.includes(ref.code.slice(8)), false);
    for (const key of ['family_id', 'member_id', 'claim_id', 'warehouse_id', 'identity_fingerprint'])
      assert.equal(JSON.stringify(m.current).includes(key), false);
  });
  it('resolves canonical account owner, not a name/bearer authorization, without stock/claim changes', async () => {
    const m = await mint(),
      before = await domains(),
      r = await resolve(m.current.reference.code),
      family = await app.deps.store.repo(C.families).require((await app.deps.store.repo(C.reliefIntakes).require(id)).family_id);
    assert.equal(r.result, 'matched');
    assert.equal(r.recipient.member_id, family.head_individual_id);
    assert.equal(r.capabilities.release, false);
    assert.equal(r.stock_effect, 'none_on_lookup');
    assert.equal(r.approval_source, 'current');
    assert.deepEqual(await domains(), before);
  });
  it('denies guest/foreign citizen and scoped foreign staff without private target disclosure; validates format and program', async () => {
    const m = await mint(),
      foreign = bearer(await signIn(app, NICANOR));
    assert.equal((await call('GET', root + '?contract=' + CONTRACT, {})).statusCode, 401);
    assert.equal((await call('GET', root + '?contract=' + CONTRACT, foreign)).statusCode, 404);
    const b = { contract: CONTRACT, reference: m.current.reference.code, expected_program_key: f.svc.key, expected_cycle_id: f.cycle.id };
    assert.equal((await call('POST', '/staff/relief-distribution-references/resolve', f.citizen, b)).statusCode, 403);
    const viewer = bearer(await signIn(app, 'tawad1@milagros-admin.test'));
    assert.equal((await call('POST', '/staff/relief-distribution-references/resolve', viewer, b)).statusCode, 403);
    const noScope = await call('POST', '/staff/relief-distribution-references/resolve', f.sa, b);
    assert.equal(noScope.statusCode, 404);
    assert.equal(noScope.json().error.code, 'RELIEF_QR_NOT_AVAILABLE');
    for (const [reference, status] of [
      ['wrong QR', 422],
      ['MLG-RD1.' + randomUUID(), 404],
    ] as const)
      assert.equal(
        (await call('POST', '/staff/relief-distribution-references/resolve', f.reviewer, { ...b, reference })).statusCode,
        status,
      );
    const wrong = await call('POST', '/staff/relief-distribution-references/resolve', f.reviewer, { ...b, expected_program_key: 'wrong' });
    assert.equal(wrong.statusCode, 409);
    assert.equal(wrong.json().error.code, 'RELIEF_QR_PROGRAM_CYCLE_MISMATCH');
  });
  it('rotation revokes old code, preserves original recovery and never rolls current generation backward', async () => {
    const firstBody = await genBody(),
      first = await okay('POST', root, f.citizen, firstBody),
      replacement = await genBody(true),
      next = await okay('POST', root, f.citizen, replacement);
    assert.notEqual(first.current.reference.code, next.current.reference.code);
    const b = {
      contract: CONTRACT,
      reference: first.current.reference.code,
      expected_program_key: f.svc.key,
      expected_cycle_id: f.cycle.id,
    };
    const old = await call('POST', '/staff/relief-distribution-references/resolve', f.reviewer, b);
    assert.equal(old.json().error.code, 'RELIEF_QR_REVOKED');
    const recovery = await okay(
      'GET',
      '/citizen/relief-distribution-reference-commands/' + firstBody.client_uuid + '?contract=' + CONTRACT,
      f.citizen,
    );
    assert.deepEqual(recovery.original, first.original);
    assert.deepEqual(recovery.current.reference, next.current.reference);
    const replay = await okay('POST', root, f.citizen, replacement);
    assert.deepEqual(replay.original, next.original);
    assert.equal(await app.deps.store.repo(C.reliefDistributionReferences).count(), 2);
  });
  it('concurrent generation/replacement and changed UUID body cannot create competing current tokens', async () => {
    const b = await genBody(),
      responses = await Promise.all([call('POST', root, f.citizen, b), call('POST', root, f.citizen, b)]);
    assert(
      responses.every((r) => r.statusCode === 200),
      JSON.stringify(responses.map((r) => ({ status: r.statusCode, error: r.json().error?.code }))),
    );
    assert.deepEqual(responses[0]!.json(), responses[1]!.json());
    assert.equal(await app.deps.store.repo(C.reliefDistributionReferences).count(), 1);
    assert.equal(
      (await call('POST', root, f.citizen, { ...b, expected_intake_version: b.expected_intake_version + 1 })).json().error.code,
      'IDEMPOTENCY_CONFLICT',
    );
    const replace = await genBody(true),
      other = { ...replace, client_uuid: randomUUID() },
      both = await Promise.all([call('POST', root, f.citizen, replace), call('POST', root, f.citizen, other)]);
    assert.deepEqual(both.map((r) => r.statusCode).sort(), [200, 409]);
    assert.equal(await app.deps.store.repo(C.reliefDistributionReferences).count(), 2);
  });
  it('normal QR-assisted release/receipt is explicit and conserved; duplicate and lost-success exact recovery never repeat stock', async () => {
    const m = await mint(),
      ref = m.current.reference,
      guard = { reference: ref.code, reference_version: ref.version };
    await f.reserve(id);
    assert.equal((await own()).state, 'available');
    assert.equal((await resolve(ref.code)).capabilities.release, true);
    const b = { ...(await f.releaseBody(id)), distribution_reference: guard },
      responses = await Promise.all([
        call('POST', '/staff/relief-operations/' + id + '/releases', f.reviewer, b),
        call('POST', '/staff/relief-operations/' + id + '/releases', f.reviewer, b),
      ]);
    assert(
      responses.every((r) => r.statusCode === 200),
      JSON.stringify(responses.map((r) => ({ status: r.statusCode, error: r.json().error?.code }))),
    );
    assert.deepEqual(responses[0]!.json().original, responses[1]!.json().original);
    let r = await resolve(ref.code);
    assert.equal(r.result, 'already_released');
    assert.equal(r.capabilities.release, false);
    assert.equal(r.capabilities.receive, true);
    const releaseBefore = await domains();
    await okay('POST', root, f.citizen, await genBody(true));
    const replay = await okay('POST', '/staff/relief-operations/' + id + '/releases', f.reviewer, b);
    assert.deepEqual(replay.original, responses[0]!.json().original);
    assert.deepEqual(await domains(), releaseBefore);
    const current = (await own()).reference,
      receive = { ...(await f.receiveBody(id)), distribution_reference: { reference: current.code, reference_version: current.version } };
    await okay('POST', '/staff/relief-operations/' + id + '/receipts', f.reviewer, receive);
    r = await resolve(current.code);
    assert.equal(r.result, 'already_received');
    assert.equal(r.capabilities.receive, false);
    const before = await domains(),
      recovered = await okay('GET', '/staff/relief-physical-commands/' + receive.client_uuid + '?contract=' + PHYSICAL, f.reviewer);
    assert.equal(recovered.current.intake.stage, 'received');
    await okay('POST', '/staff/relief-operations/' + id + '/receipts', f.reviewer, receive);
    assert.deepEqual(await domains(), before);
  });
  it('revoked reference on NEW release leaves held stock, claim, versions and physical originals unchanged', async () => {
    const first = await mint();
    await f.reserve(id);
    const b = {
      ...(await f.releaseBody(id)),
      distribution_reference: { reference: first.current.reference.code, reference_version: first.current.reference.version },
    };
    await okay('POST', root, f.citizen, await genBody(true));
    const before = await domains(),
      r = await call('POST', '/staff/relief-operations/' + id + '/releases', f.reviewer, b);
    assert.equal(r.statusCode, 409);
    assert.equal(r.json().error.code, 'RELIEF_QR_REVOKED');
    assert.deepEqual(await domains(), before);
  });
  it('identity change hides own QR and blocks new guard without changing physical domains', async () => {
    const m = await mint();
    await f.reserve(id);
    const b = {
        ...(await f.releaseBody(id)),
        distribution_reference: { reference: m.current.reference.code, reference_version: m.current.reference.version },
      },
      intake = await app.deps.store.repo(C.reliefIntakes).require(id),
      family = await app.deps.store.repo(C.families).require(intake.family_id),
      head = await app.deps.store.repo(C.individuals).require(family.head_individual_id);
    await app.deps.store.repo(C.individuals).update(head.id, { first_name: 'SYNTHETIC changed identity' }, head.version);
    const x = await own();
    assert.equal(x.state, 'stale');
    assert.equal(x.reference.code, null);
    const before = await domains();
    assert.equal((await call('POST', '/staff/relief-operations/' + id + '/releases', f.reviewer, b)).json().error.code, 'RELIEF_QR_STALE');
    assert.deepEqual(await domains(), before);
  });
  it('an edit of the item (R2, 25 Dec 2026) keeps the code working; a closed item stops it until the item is open again', async () => {
    const { code } = (await mint()).current.reference;
    await f.reserve(id);
    await f.editItem({ low_buffer: '2.000' });
    const x = await own();
    assert.equal(x.state, 'available');
    assert.equal(x.reference.code, code);
    assert.equal((await resolve(code)).capabilities.release, true);
    await f.editItem({ active: false });
    assert.equal((await own()).state, 'stale');
    const closed = await call('POST', '/staff/relief-distribution-references/resolve', f.reviewer, {
      contract: CONTRACT,
      reference: code,
      expected_program_key: f.svc.key,
    });
    assert.equal(closed.statusCode, 409, closed.body);
    assert.equal(closed.json().error.code, 'RELIEF_QR_STALE');
    await f.editItem({ active: true });
    assert.equal((await own()).state, 'available');
    assert.equal((await resolve(code)).capabilities.release, true);
  });
  it('a newborn in the family (R3, 25 Dec 2026) keeps the code working through the hand-out and the receipt', async () => {
    const born = async (full_name: string) => {
      const added = await f.call('POST', '/citizen/family-members', f.citizen, {
        full_name,
        relationship_to_head: 'Daughter',
        birthdate: '2026-10-22',
      });
      assert.equal(added.statusCode, 201, added.body);
    };
    const { code } = (await mint()).current.reference;
    await f.reserve(id);
    await born('SYNTHETIC Newborn');
    const x = await own();
    assert.equal(x.state, 'available');
    assert.equal(x.reference.code, code);
    assert.equal((await resolve(code)).capabilities.release, true);
    // A code made after the newborn came goes on working as well, when another one comes.
    const made = (await okay('POST', root, f.citizen, await genBody(true))).current.reference;
    assert.notEqual(made.code, code);
    await born('SYNTHETIC Newborn twin');
    assert.equal((await own()).reference.code, made.code);
    const staff = '/staff/relief-operations/' + id,
      guard = { distribution_reference: { reference: made.code, reference_version: made.version } };
    await okay('POST', staff + '/releases', f.reviewer, { ...(await f.releaseBody(id)), ...guard });
    const given = await okay('POST', staff + '/receipts', f.reviewer, { ...(await f.receiveBody(id)), ...guard });
    assert.equal(given.current.intake.stage, 'received');
  });
  it('generation refuses stale version, unapproved intake and foreign original recovery without mutation', async () => {
    const b = await genBody();
    assert.equal(
      (await call('POST', root, f.citizen, { ...b, expected_intake_version: b.expected_intake_version + 1 })).json().error.code,
      'RELIEF_QR_VERSION_CONFLICT',
    );
    const pending = await f.intake();
    const p = '/citizen/own-relief-intakes/' + pending + '/distribution-reference',
      x = await okay('GET', p + '?contract=' + CONTRACT, f.citizen);
    assert.equal(x.capabilities.generate, false);
    assert.equal(
      (await call('POST', p, f.citizen, { ...b, client_uuid: randomUUID(), expected_intake_version: x.intake.version })).statusCode,
      409,
    );
    assert.equal(await app.deps.store.repo(C.reliefDistributionReferences).count(), 0);
    const m = await mint(),
      foreign = bearer(await signIn(app, NICANOR));
    assert.equal(
      (await call('GET', '/citizen/relief-distribution-reference-commands/' + m.original.client_uuid + '?contract=' + CONTRACT, foreign))
        .statusCode,
      404,
    );
  });
  it('live assignment removal blocks lookup and a previously prepared NEW release without stock changes', async () => {
    const m = await mint();
    await f.reserve(id);
    const b = {
        ...(await f.releaseBody(id)),
        distribution_reference: { reference: m.current.reference.code, reference_version: m.current.reference.version },
      },
      assignment = (await app.deps.store.repo(C.reliefIntakeAssignments).findOne({ person_id: 'viewer', scope_key: 'overall' }))!;
    await f.okay('PUT', '/staff/relief-intake-assignments/viewer', f.sa, {
      contract: 'S07-INTAKE-ASSIGNMENTS-1',
      client_uuid: randomUUID(),
      attempt_id: randomUUID(),
      expected_version: assignment.version,
      scope: { kind: 'tulong_overall' },
      active: false,
    });
    const before = await domains();
    assert.equal(
      (
        await call('POST', '/staff/relief-distribution-references/resolve', f.reviewer, {
          contract: CONTRACT,
          reference: m.current.reference.code,
          expected_program_key: f.svc.key,
          expected_cycle_id: f.cycle.id,
        })
      ).statusCode,
      404,
    );
    assert.equal((await call('POST', '/staff/relief-operations/' + id + '/releases', f.reviewer, b)).statusCode, 403);
    assert.deepEqual(await domains(), before);
  });
  it('current policy revocation invalidates reference presentation and prepared execution without a fabricated reapproval', async () => {
    const m = await mint();
    await f.reserve(id);
    const b = {
        ...(await f.releaseBody(id)),
        distribution_reference: { reference: m.current.reference.code, reference_version: m.current.reference.version },
      },
      c = await f.okay('GET', f.path + '?contract=S07-PROGRAM-RULES-2', f.reviewer);
    await f.okay('POST', f.path + '/revoke', f.reviewer, {
      contract: 'S07-PROGRAM-RULES-2',
      client_uuid: randomUUID(),
      attempt_id: randomUUID(),
      expected_record_version: c.head.version,
      expected_active_revision: c.head.active.revision,
      reason: 'SYNTHETIC explicit source revocation',
    });
    const x = await own();
    assert.equal(x.state, 'stale');
    assert.equal(x.reference.code, null);
    const before = await domains();
    assert.equal((await call('POST', '/staff/relief-operations/' + id + '/releases', f.reviewer, b)).json().error.code, 'RELIEF_QR_STALE');
    assert.deepEqual(await domains(), before);
  });
  it('QR receipt cannot substitute another canonical member or a wrong reference version', async () => {
    const m = await mint(),
      ref = m.current.reference;
    await f.reserve(id);
    const release = { ...(await f.releaseBody(id)), distribution_reference: { reference: ref.code, reference_version: ref.version + 1 } },
      before = await domains();
    assert.equal(
      (await call('POST', '/staff/relief-operations/' + id + '/releases', f.reviewer, release)).json().error.code,
      'RELIEF_QR_VERSION_CONFLICT',
    );
    assert.deepEqual(await domains(), before);
    await f.release(id);
    const body = await f.receiveBody(id),
      wrong = {
        ...body,
        recipient: { ...body.recipient, member_id: randomUUID() },
        distribution_reference: { reference: ref.code, reference_version: ref.version },
      },
      released = await domains();
    assert.equal(
      (await call('POST', '/staff/relief-operations/' + id + '/receipts', f.reviewer, wrong)).json().error.code,
      'RELIEF_QR_RECIPIENT_UNRESOLVED',
    );
    assert.deepEqual(await domains(), released);
  });
  it('generation UUID is fenced in both directions against existing citizen intake commands', async () => {
    const m = await mint(),
      collision = {
        contract: 'S07-INTAKE-1',
        client_uuid: m.original.client_uuid,
        attempt_id: randomUUID(),
        need: 'SYNTHETIC collision',
        program_key: null,
        catalogue_choice: null,
      };
    assert.equal((await call('POST', '/citizen/relief-intakes', f.citizen, collision)).json().error.code, 'IDEMPOTENCY_CONFLICT');
    const fresh = { ...collision, client_uuid: randomUUID() },
      created = await okay('POST', '/citizen/relief-intakes', f.citizen, fresh);
    assert(created.original);
    assert.equal(
      (await call('POST', root, f.citizen, { ...(await genBody()), client_uuid: fresh.client_uuid })).json().error.code,
      'IDEMPOTENCY_CONFLICT',
    );
  });
});

class FaultStore extends MemoryEngine {
  protected override readonly persistsRows = true;
  fail = false;
  protected override async persist() {
    if (this.fail) throw Error('SYNTHETIC QR persistence failure');
  }
}
it('generation commit failure rolls back reference/head/command/audit together; unknown original remains unknown', async () => {
  const clock = new ManualClock('2026-10-23T00:00:00Z'),
    store = new FaultStore(clock, randomIdGen),
    app = await buildDemoApp({}, { clock, store });
  try {
    const f = await physicalFixture(app),
      { id } = await f.approved(),
      body = {
        contract: CONTRACT,
        client_uuid: randomUUID(),
        expected_intake_version: (await f.context(id)).intake.version,
        replace_reference: null,
      },
      path = '/citizen/own-relief-intakes/' + id + '/distribution-reference',
      counts = async () =>
        Promise.all([
          store.repo(C.reliefDistributionReferences).count(),
          store.repo(C.reliefDistributionHeads).count(),
          store.repo(C.reliefCommands).count(),
          store.repo(C.auditLog).count(),
        ]),
      before = await counts();
    store.fail = true;
    const r = await f.call('POST', path, f.citizen, body);
    assert.equal(r.statusCode, 500);
    store.fail = false;
    assert.deepEqual(await counts(), before);
    const recovery = await f.call(
      'GET',
      '/citizen/relief-distribution-reference-commands/' + body.client_uuid + '?contract=' + CONTRACT,
      f.citizen,
    );
    assert.equal(recovery.statusCode, 404);
    assert.equal(recovery.json().error.details, undefined);
  } finally {
    await app.close();
  }
});

// 25 Dec 2026: one application to the program made every approved pack in it impossible to hold or release for good, and its
// code out of date. Publishing the rule again did not help a pack approved before.
it('applications to the program, even to its last slot, and closing it leave an approved pack and its code usable; new terms too', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-23T00:00:00.250Z') });
  try {
    const { store } = app.deps,
      call = caller(app),
      program = '/staff/programs/tulong_medical/window',
      window = { mode: 'always', from: '', to: '', slots: 3 };
    const set = await call('PUT', program, bearer(await signIn(app, 'sa@milagros-admin.test')), { window });
    assert.equal(set.statusCode, 200, set.body);
    const f = await physicalFixture(app),
      { id } = await f.approved(),
      path = '/citizen/own-relief-intakes/' + id + '/distribution-reference',
      staffPath = '/staff/relief-operations/' + id;
    const own = () => f.okay('GET', path + '?contract=' + CONTRACT, f.citizen);
    const apply = async (first: string, mobile: string) => {
      const who = await verifiedCitizen(app, { first, last: 'Generated', mobile, barangay: 'Tawad' });
      const body = await withRequiredFiles(app, who.h, { client_uuid: randomUUID(), service_key: f.svc.key });
      const filed = await call('POST', '/citizen/requests', who.h, body);
      assert.equal(filed.statusCode, 201, filed.body);
    };
    const made = await f.okay('POST', path, f.citizen, {
      contract: CONTRACT,
      client_uuid: randomUUID(),
      expected_intake_version: (await own()).intake.version,
      replace_reference: null,
    });
    const { id: refId, code, version } = made.current.reference;

    // A code made before this change was bound to the whole window row: it still works.
    const references = store.repo(C.reliefDistributionReferences),
      { binding } = await references.require(refId),
      intake = await store.repo(C.reliefIntakes).require(id),
      identity = await canonicalFamily(store, intake.family_id),
      { mapping } = (await store.repo(C.reliefOperations).findOne({ intake_id: id }))!,
      decision = ManualDecision.parse((await store.repo(C.reliefDecisions).findOne({ intake_id: id }))!.decision),
      svc = (await store.repo(C.services).findOne({ kind: 'tulong', key: f.svc.key }))!;
    const oldBinding = bodyHash({
      owner: intake.owner_user_id,
      account: intake.owner_account_id,
      intake_id: id,
      identity: identity.fingerprint,
      member: (await store.repo(C.families).require(intake.family_id)).head_individual_id,
      decision,
      op: mapping,
      sourceFacts: {
        active: (await store.repo(C.reliefRulePublications).require(decision.publication.id)).material,
        service: svc.published_version,
        definition: await liveDefinition(store, svc),
        window: await store.repo(C.programWindows).findOne({ service_key: f.svc.key }),
        item_version: (await store.repo(C.reliefItems).require(f.item.id)).version,
        cycle_version: mapping.cycle.version,
      },
    });
    assert.notEqual(oldBinding, binding);
    for (const bound of [oldBinding, '0'.repeat(64), binding]) {
      await store.repo(C.reliefDistributionReferences).update(refId, { binding: bound });
      assert.equal((await own()).state, bound === '0'.repeat(64) ? 'stale' : 'available');
    }

    // Holding and releasing are both prepared before an application comes in, and saved after it.
    const hold = await f.reserveBody(id);
    await apply('AfterApproval', '09999998851');
    assert.equal((await own()).state, 'available');
    await f.okay('POST', staffPath + '/reservations', f.reviewer, hold);
    const current = (await own()).reference;
    assert.equal(current.code, code);
    const release = { ...(await f.releaseBody(id)), distribution_reference: { reference: code, reference_version: current.version } };
    assert(current.version > version);
    await apply('AfterHold', '09999998852');
    const closed = await f.okay('PUT', program, f.sa, { open: false, reason: 'Every slot is taken' });
    assert.deepEqual([closed.slots_remaining, closed.closed_by_staff], [0, true]);
    await f.okay('POST', staffPath + '/releases', f.reviewer, release);
    assert.equal((await f.context(id)).approved.source_status, 'current');

    // Decided 26 Dec 2026: other slots or dates are for the next families; what was approved stays as it is.
    await f.okay('PUT', program, f.sa, { window: { ...window, slots: 4 } });
    assert.equal((await f.context(id)).approved.source_status, 'current');
    assert.notEqual((await own()).state, 'stale');
  } finally {
    await app.close();
  }
});
