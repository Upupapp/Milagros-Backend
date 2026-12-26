import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { buildDemoApp, bearer, signIn, NICANOR } from '../helpers.ts';
import { caller, verifiedCitizen, withRequiredFiles } from '../request-helpers.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { PHYSICAL } from '../../src/modules/relief-physical/schemas.ts';
import { C } from '../../src/data/collections.ts';
import { roleByKey } from '../../src/modules/access/portal/roles.ts';
import { bodyHash } from '../../src/modules/relief-intake/service.ts';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { randomIdGen } from '../../src/ports/idgen.ts';

/** Adds a member to the family from the app, as a newborn is; answers the member's id. */
async function addMember(f: Awaited<ReturnType<typeof physicalFixture>>, full_name: string): Promise<string> {
  const added = await f.call('POST', '/citizen/family-members', f.citizen, {
    full_name,
    relationship_to_head: 'Daughter',
    birthdate: '2026-10-18',
  });
  assert.equal(added.statusCode, 201, added.body);
  return added.json().individualId;
}

it('normal full physical journey preserves allocation, exact stock ledger, safe receipts and variance-only tracking', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00.250Z') });
  try {
    const f = await physicalFixture(app, { delivery: true }),
      { id, decision } = await f.approved(),
      root = '/staff/relief-operations/' + id;
    const originals = [];
    const rb = await f.reserveBody(id),
      held = await f.okay('POST', root + '/reservations', f.reviewer, rb);
    originals.push(held.original);
    assert.equal(held.original.request_hash, bodyHash(rb));
    assert.equal(held.current.reservation.lot.balance.reserved, '1.250');
    assert.equal(held.current.reservation.lot.balance.on_hand, '5.000');
    const releaseBody = await f.releaseBody(id);
    releaseBody.occurred_at = '2026-10-19T00:00:00.000Z';
    const released = await f.okay('POST', root + '/releases', f.reviewer, releaseBody);
    originals.push(released.original);
    assert.equal(released.current.reservation.lot.balance.on_hand, '3.750');
    assert.equal(released.current.reservation.lot.balance.reserved, '0.000');
    assert.equal(released.current.capabilities.receive.allowed, false);
    let c = await f.context(id);
    const delivery = await f.okay('POST', root + '/deliveries', f.reviewer, {
      ...f.expected(c),
      ...f.attest(),
      expected_release: { id: c.release.id, version: c.release.version },
      unit: c.release.unit,
      quantity: c.release.quantity,
    });
    originals.push(delivery.original);
    const issue = await app.deps.store.repo(C.reliefStockMovements).findOne({ command_uuid: released.original.client_uuid });
    assert(issue);
    assert.equal(issue.occurred_at, releaseBody.occurred_at);
    assert.equal(issue.recorded_at, '2026-10-19T00:00:00.250Z');
    const received = await f.okay('POST', root + '/receipts', f.reviewer, await f.receiveBody(id));
    originals.push(received.original);
    assert.equal(received.current.receipt.missing_quantity, '0.125');
    assert.equal(received.current.variance.state, 'follow_up_pending');
    const ownBefore = await f.okay('GET', '/citizen/relief-tracking/' + id + '?contract=S07-OWN-RELIEF-2', f.citizen);
    assert.equal(ownBefore.received_quantity, '1.125');
    assert.equal(ownBefore.reserved_quantity, '0.000');
    assert.equal(ownBefore.receipt_breakdown.issued_quantity, '1.250');
    c = await f.context(id);
    const resolved = await f.okay('POST', root + '/variance-resolutions', f.reviewer, {
      ...f.expected(c),
      expected_receipt: { id: c.receipt.id, version: c.receipt.version },
      expected_variance: { id: c.variance.id, version: c.variance.version },
      resolution: {
        kind: 'acknowledged_no_stock_change',
        source: 'SYNTHETIC variance evidence',
        citizen_reason: 'SYNTHETIC follow-up acknowledged without stock return',
      },
    });
    originals.push(resolved.original);
    assert.equal(resolved.current.intake.version, c.intake.version);
    assert.equal(resolved.current.current_claim.version, c.current_claim.version);
    assert(resolved.current.operation.version > c.operation.version);
    assert.equal(resolved.original.stock_effect, null);
    const own = await f.okay('GET', '/citizen/relief-tracking/' + id + '?contract=S07-OWN-RELIEF-2', f.citizen);
    assert(own.tracking_version > ownBefore.tracking_version);
    assert.equal(own.variance.state, 'resolved');
    assert.equal(own.history.at(-1).kind, 'variance_resolved');
    assert.equal(own.received_quantity, '1.125');
    for (const bad of ['actor_user_id', 'warehouse_id', 'claim_id', 'SYNTHETIC variance evidence'])
      assert(!JSON.stringify(own).includes(bad));
    const v1 = await f.okay('GET', '/citizen/relief-intakes/' + id + '?contract=S07-OWN-RELIEF-1', f.citizen);
    assert.equal(v1.stage, 'received');
    assert.equal(v1.received_quantity, '1.125');
    assert.equal(v1.variance.follow_up_pending, false);
    assert.deepEqual(resolved.current.manual_decision, decision.current.manual_decision);
    assert.equal(resolved.current.current_claim.recorded_at, decision.current.manual_decision.claim.recorded_at);
    assert.equal(resolved.current.manual_decision.claim.state, 'approved');
    assert.equal(resolved.current.current_claim.state, 'received');
    assert.equal(await app.deps.store.repo(C.reliefStockMovements).count(), 3);
    const ledger = await f.okay('GET', '/staff/relief-items/' + f.item.id + '/ledger?warehouse_id=' + f.warehouse.id, f.reviewer);
    assert.deepEqual(
      new Set(ledger.items.map((r: { kind: string }) => r.kind)),
      new Set(['stock_opening', 'stock_reserve', 'stock_release']),
    );
    for (const original of originals) {
      const recovered = await f.okay(
        'GET',
        '/staff/relief-physical-commands/' + original.client_uuid + '?contract=' + PHYSICAL,
        f.reviewer,
      );
      assert.deepEqual(recovered.original, original);
      assert.equal(recovered.current.intake.stage, 'received');
    }
    const replay = await f.okay('POST', root + '/reservations', f.reviewer, rb);
    assert.deepEqual(replay.original, held.original);
    assert.equal(replay.current.intake.stage, 'received');
  } finally {
    await app.close();
  }
});

it('due expiry is explicit, returns approved allocation, and whole cancellation retains its own provenance', async () => {
  const clock = new ManualClock('2026-10-19T00:00:00Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { duration: 60 }),
      a = await f.approved();
    await f.reserve(a.id);
    const before = await app.deps.store.repo(C.reliefLots).require(f.lot.id);
    clock.advance(60000);
    let c = await f.context(a.id);
    assert.equal(c.reservation.due, true);
    assert.equal(c.capabilities.release.allowed, false);
    assert.equal(c.reservation.lot.balance.reserved, '1.250');
    assert.deepEqual(await app.deps.store.repo(C.reliefLots).require(f.lot.id), before, 'GET cannot expire stock');
    const expired = await f.okay('POST', a.root + '/reservation-expiries', f.reviewer, {
      ...f.expected(c),
      expected_reservation: { id: c.reservation.id, version: c.reservation.version },
      expected_lot_version: c.reservation.lot.lot_version,
      source: 'SYNTHETIC explicit due cleanup',
    });
    assert.equal(expired.current.intake.stage, 'approved');
    assert.equal(expired.current.current_claim.state, 'approved');
    assert.equal(expired.current.reservation.lot.balance.on_hand, '5.000');
    assert.equal(expired.current.reservation.lot.balance.reserved, '0.000');
    assert.equal(expired.current.current_claim.recorded_at, a.decision.current.manual_decision.claim.recorded_at);
    const own = await f.okay('GET', '/citizen/relief-tracking/' + a.id + '?contract=S07-OWN-RELIEF-2', f.citizen);
    assert.equal(own.history.at(-1).kind, 'reservation_expired');
    assert.equal(own.history.at(-1).quantity, '1.250');
    assert.equal(own.reserved_quantity, '0.000');
    assert.equal(own.history.filter((r: { kind: string }) => r.kind === 'approved').length, 1);
    c = await f.context(a.id);
    const cancelled = await f.okay('POST', a.root + '/pre-release-cancellations', f.reviewer, {
      ...f.expected(c),
      expected_reservation: { id: c.reservation.id, version: c.reservation.version },
      expected_lot_version: c.reservation.lot.lot_version,
      reason: 'SYNTHETIC cancellation evidence',
      citizen_reason: 'SYNTHETIC your approved assistance was cancelled',
    });
    assert.equal(cancelled.original.stock_effect, null);
    assert.equal(cancelled.current.cancellation.reason, 'SYNTHETIC cancellation evidence');
    assert.equal(cancelled.current.current_claim.state, 'cancelled');
    assert.equal(cancelled.current.reservation.state, 'expired');
    const b = await f.approved(),
      bc = await f.context(b.id),
      noHold = await f.okay('POST', b.root + '/pre-release-cancellations', f.reviewer, {
        ...f.expected(bc),
        expected_reservation: null,
        expected_lot_version: null,
        reason: 'SYNTHETIC direct cancellation',
        citizen_reason: 'SYNTHETIC safe direct cancellation',
      });
    assert.equal(noHold.current.reservation, null);
    assert.equal(noHold.original.cancellation.citizen_reason, 'SYNTHETIC safe direct cancellation');
    assert.equal(noHold.original.stock_effect, null);
  } finally {
    await app.close();
  }
});

it('concurrent full holds cannot overdraw a lot and exact retries recover one immutable original', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await physicalFixture(app, { stock: '1.250' }),
      a = await f.approved(),
      b = await f.approved(),
      ba = await f.reserveBody(a.id),
      bb = await f.reserveBody(b.id);
    const replies = await Promise.all([
      f.call('POST', a.root + '/reservations', f.reviewer, ba),
      f.call('POST', b.root + '/reservations', f.reviewer, bb),
    ]);
    assert.deepEqual(replies.map((r) => r.statusCode).sort(), [200, 409]);
    assert.equal(await app.deps.store.repo(C.reliefPhysicalCommands).count(), 1);
    assert.equal((await app.deps.store.repo(C.reliefLots).require(f.lot.id)).reserved_atoms, '1250');
    const win = replies[0]!.statusCode === 200 ? { a, body: ba, response: replies[0]! } : { a: b, body: bb, response: replies[1]! };
    const replay = await f.okay('POST', win.a.root + '/reservations', f.reviewer, win.body);
    assert.deepEqual(replay.original, win.response.json().original);
    const conflict = await f.call('POST', win.a.root + '/reservations', f.reviewer, { ...win.body, source: 'SYNTHETIC different body' });
    assert.equal(conflict.statusCode, 409);
    assert(!conflict.json().error.details?.rejection);
    const collision = await f.call('PUT', f.path + '/draft', f.reviewer, {
      ...f.saveBody(await f.okay('GET', f.path + '?contract=S07-PROGRAM-RULES-2', f.reviewer)),
      client_uuid: win.body.client_uuid,
    });
    assert.equal(collision.statusCode, 409);
    assert(!collision.json().error.details?.rejection);
  } finally {
    await app.close();
  }
});

it('first-dispatch schema/version rejection is exact and unknown GET is never non-commit proof', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await physicalFixture(app),
      a = await f.approved(),
      body = await f.reserveBody(a.id),
      before = await app.deps.store.repo(C.reliefLots).require(f.lot.id);
    for (const invalid of [
      { ...body, expected_operation_version: 0 },
      { ...body, expected_lot_version: 1 },
    ]) {
      const response = await f.call('POST', a.root + '/reservations', f.reviewer, invalid);
      assert([400, 409].includes(response.statusCode), response.body);
      const proof = response.json().error.details.rejection;
      assert.equal(proof.request_hash, bodyHash(invalid));
      assert.equal(proof.client_uuid, body.client_uuid);
      assert.deepEqual(proof.target, { intake_id: a.id, claim_id: body.expected_claim_id });
    }
    assert.deepEqual(await app.deps.store.repo(C.reliefLots).require(f.lot.id), before);
    assert.equal(await app.deps.store.repo(C.reliefPhysicalCommands).count(), 0);
    const missing = await f.call('GET', '/staff/relief-physical-commands/' + body.client_uuid + '?contract=' + PHYSICAL, f.reviewer);
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error.code, 'PHYSICAL_COMMAND_UNRESOLVED');
    assert(!missing.json().error.details?.rejection);
    assert.equal((await f.call('POST', a.root + '/reservations', f.citizen, body)).statusCode, 403);
    const viewing = await f.call(
      'POST',
      a.root + '/reservations',
      { ...f.sa, 'x-view-as': 'viewer' },
      { ...body, expected_operation_version: 0 },
    );
    assert(!viewing.json().error.details?.rejection, 'view-as is never actual-actor noncommit proof');
  } finally {
    await app.close();
  }
});

class FaultStore extends MemoryEngine {
  protected override readonly persistsRows = true;
  fail = false;
  protected override async persist() {
    if (this.fail) throw Error('SYNTHETIC physical persist failure');
  }
}
it('active whole cancellation frees its hold exactly once and preserves original approval', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await physicalFixture(app),
      a = await f.approved();
    await f.reserve(a.id);
    const c = await f.context(a.id),
      body = {
        ...f.expected(c),
        expected_reservation: { id: c.reservation.id, version: c.reservation.version },
        expected_lot_version: c.reservation.lot.lot_version,
        reason: 'SYNTHETIC held cancellation evidence',
        citizen_reason: 'SYNTHETIC your assistance was cancelled',
      };
    const done = await f.okay('POST', a.root + '/pre-release-cancellations', f.reviewer, body);
    assert.equal(done.current.intake.stage, 'cancelled');
    assert.equal(done.current.reservation.state, 'cancelled');
    assert.equal(done.current.reservation.lot.balance.on_hand, '5.000');
    assert.equal(done.current.reservation.lot.balance.reserved, '0.000');
    assert.deepEqual(done.current.manual_decision, a.decision.current.manual_decision);
    const replay = await f.okay('POST', a.root + '/pre-release-cancellations', f.reviewer, body);
    assert.deepEqual(replay.original, done.original);
    assert.equal(await app.deps.store.repo(C.reliefStockMovements).count(), 3);
    const own = await f.okay('GET', '/citizen/relief-tracking/' + a.id + '?contract=S07-OWN-RELIEF-2', f.citizen);
    assert.equal(own.history.at(-1).citizen_reason, body.citizen_reason);
    assert.equal(own.reserved_quantity, '0.000');
  } finally {
    await app.close();
  }
});
it('failed persistence rolls back full lot/claim/intake/event/original/audit transaction without false proof', async () => {
  const clock = new ManualClock('2026-10-19T00:00:00Z'),
    store = new FaultStore(clock, randomIdGen),
    app = await buildDemoApp({}, { clock, store });
  try {
    const f = await physicalFixture(app),
      a = await f.approved(),
      body = await f.reserveBody(a.id),
      lot = await store.repo(C.reliefLots).require(f.lot.id),
      claim = await store.repo(C.reliefCoverageClaims).findOne({ intake_id: a.id }),
      before = {
        intake: await store.repo(C.reliefIntakes).require(a.id),
        op: await store.repo(C.reliefOperations).findOne({ intake_id: a.id }),
        audits: await store.repo(C.auditLog).count(),
        history: await store.repo(C.reliefIntakeHistory).count(),
        stock: await store.repo(C.reliefStockMovements).count(),
        tracking: await store.repo(C.reliefTrackingRevisions).findOne({ intake_id: a.id }),
      };
    store.fail = true;
    const response = await f.call('POST', a.root + '/reservations', f.reviewer, body);
    store.fail = false;
    assert.equal(response.statusCode, 500);
    assert(!response.json().error.details?.rejection);
    assert.deepEqual(await store.repo(C.reliefLots).require(f.lot.id), lot);
    assert.deepEqual(await store.repo(C.reliefCoverageClaims).findOne({ intake_id: a.id }), claim);
    assert.equal(await store.repo(C.reliefPhysicalStates).count(), 0);
    assert.equal(await store.repo(C.reliefPhysicalCommands).count(), 0);
    assert.deepEqual(
      {
        intake: await store.repo(C.reliefIntakes).require(a.id),
        op: await store.repo(C.reliefOperations).findOne({ intake_id: a.id }),
        audits: await store.repo(C.auditLog).count(),
        history: await store.repo(C.reliefIntakeHistory).count(),
        stock: await store.repo(C.reliefStockMovements).count(),
        tracking: await store.repo(C.reliefTrackingRevisions).findOne({ intake_id: a.id }),
      },
      before,
    );
  } finally {
    store.fail = false;
    await app.close();
  }
});

it('receipt recipient, quantity conservation, actor separation and post-release cancellation fail closed', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await physicalFixture(app),
      a = await f.approved();
    await f.reserve(a.id);
    await f.release(a.id);
    const body = await f.receiveBody(a.id),
      before = await app.deps.store.repo(C.reliefPhysicalCommands).count();
    for (const bad of [
      { ...body, recipient: { ...body.recipient, member_id: crypto.randomUUID() } },
      { ...body, missing_quantity: '0.000' },
      { ...body, occurred_at: '2030-01-01T00:00:00Z' },
    ]) {
      const r = await f.call('POST', a.root + '/receipts', f.reviewer, bad);
      assert.equal(r.statusCode, 422, r.body);
    }
    const c = await f.context(a.id);
    assert.equal(c.capabilities.cancel.allowed, false);
    const cancelled = await f.call('POST', a.root + '/pre-release-cancellations', f.reviewer, {
      ...f.expected(c),
      expected_reservation: { id: c.reservation.id, version: c.reservation.version },
      expected_lot_version: c.reservation.lot.lot_version,
      reason: 'SYNTHETIC forbidden return',
      citizen_reason: 'SYNTHETIC',
    });
    assert.equal(cancelled.statusCode, 403);
    assert.equal(await app.deps.store.repo(C.reliefPhysicalCommands).count(), before);
  } finally {
    await app.close();
  }
  const separate = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await physicalFixture(separate, { separate: true }),
      a = await f.approved();
    await f.reserve(a.id);
    const c = await f.context(a.id);
    assert.equal(c.capabilities.release.allowed, false);
    assert.equal((await f.call('POST', a.root + '/releases', f.reviewer, await f.releaseBody(a.id))).statusCode, 403);
  } finally {
    await separate.close();
  }
});

it('stock pages keep a stable complete generation and changed stock invalidates an earlier cursor', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await physicalFixture(app),
      a = await f.approved();
    await f.okay('POST', '/staff/relief-lots', f.sa, {
      client_uuid: crypto.randomUUID(),
      data: {
        warehouse_id: f.warehouse.id,
        item_id: f.item.id,
        lot_code: 'SYNTHETIC unknown opening',
        expiry_kind: 'unknown',
        expires_on: null,
      },
    });
    const path =
        a.root + '/stock-options?contract=S07-RELIEF-STOCK-OPTIONS-1&program_key=' + f.svc.key + '&item_id=' + f.item.id + '&limit=1',
      first = await f.okay('GET', path, f.reviewer);
    assert(first.next_cursor);
    const next = await f.okay('GET', path + '&cursor=' + encodeURIComponent(first.next_cursor), f.reviewer);
    assert.equal(next.binding, first.binding);
    assert.equal(next.valid_until, first.valid_until);
    assert.equal(next.next_cursor, null);
    const unknown = [...first.items, ...next.items].find((r: { opening: string }) => r.opening === 'unknown');
    assert(unknown);
    assert.equal(unknown.recorded_available, null);
    assert.equal(unknown.physical_operation.allowed, false);
    await f.reserve(a.id);
    const stale = await f.call('GET', path + '&cursor=' + encodeURIComponent(first.next_cursor), f.reviewer);
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().error.code, 'PHYSICAL_CURSOR_CHANGED');
    assert(!stale.json().error.details?.rejection);
  } finally {
    await app.close();
  }
});

it('server items (25 Dec 2026): stock received with no known expiry, or expired by the Manila day, is never offered for hand-out', async () => {
  // 1 AM on 19 Oct in Milagros, still 18 Oct in UTC.
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-18T17:00:00Z') });
  try {
    const f = await physicalFixture(app),
      a = await f.approved();
    const made = await f.okay('POST', '/staff/relief-lots', f.sa, {
      client_uuid: crypto.randomUUID(),
      data: {
        warehouse_id: f.warehouse.id,
        item_id: f.item.id,
        lot_code: 'SYNTHETIC expiry not known yet',
        expiry_kind: 'unknown',
        expires_on: null,
      },
    });
    const stock = { source: 'SYNTHETIC donor truck', reason: 'SYNTHETIC delivery', occurred_at: app.deps.clock.now().toISOString() };
    await f.okay('POST', `/staff/relief-lots/${made.id}/opening`, f.sa, {
      client_uuid: crypto.randomUUID(),
      expected_version: 1,
      expected_item_version: f.item.version,
      fields: { ...stock, quantity: '0' },
    });
    const received = await f.okay('POST', `/staff/relief-lots/${made.id}/receive`, f.sa, {
      client_uuid: crypto.randomUUID(),
      expected_version: 2,
      expected_item_version: f.item.version,
      fields: { ...stock, quantity: '5.000', damaged: '0', provider: 'SYNTHETIC donor', follow_up: '', condition: 'usable' },
    });
    assert.equal(received.current.balance.on_hand, '5.000');
    const path = a.root + '/stock-options?contract=S07-RELIEF-STOCK-OPTIONS-1&program_key=' + f.svc.key + '&item_id=' + f.item.id;
    const offered = async (id: string) =>
      (await f.okay('GET', path, f.reviewer)).items.find((i: { lot_id: string }) => i.lot_id === id).physical_operation;
    assert.equal((await offered(f.lot.id)).allowed, true, 'the batch with no expiry is offered');
    assert.equal((await offered(made.id)).allowed, false);
    const lots = app.deps.store.repo(C.reliefLots);
    for (const [expires_on, allowed] of [
      ['2026-10-18', false],
      ['2026-10-19', true],
    ] as const) {
      const row = await lots.require(made.id);
      await lots.update(made.id, { expiry_kind: 'known', expires_on }, row.version);
      assert.equal((await offered(made.id)).allowed, allowed, expires_on);
    }
  } finally {
    await app.close();
  }
});

it('a pack held on the last good day of its batch can no longer be released once Manila midnight has passed', async () => {
  // 11:30 PM on 19 Oct in Milagros, then 12:10 AM on the 20th: the same day in UTC. A batch good one day longer still goes out.
  for (const [expires_on, allowed] of [
    ['2026-10-19', false],
    ['2026-10-20', true],
  ] as const) {
    const clock = new ManualClock('2026-10-19T15:30:00Z'),
      app = await buildDemoApp({}, { clock });
    try {
      const f = await physicalFixture(app),
        lots = app.deps.store.repo(C.reliefLots);
      await lots.update(f.lot.id, { expiry_kind: 'known', expires_on }, (await lots.require(f.lot.id)).version);
      const a = await f.approved();
      const held = await f.reserve(a.id);
      assert.equal(held.current.capabilities.release.allowed, true, 'before midnight it can go out');
      clock.advance(40 * 60_000);
      const c = await f.context(a.id);
      assert.equal(c.approved.source_status, 'current');
      assert.equal(c.reservation.state, 'active');
      assert.equal(c.capabilities.release.allowed, allowed, expires_on);
      const r = await f.call('POST', a.root + '/releases', f.reviewer, await f.releaseBody(a.id));
      const lot = await lots.require(f.lot.id);
      if (allowed) {
        assert.equal(r.statusCode, 200, r.body);
        assert.equal(lot.reserved_atoms, '0');
      } else {
        assert.equal(r.statusCode, 403, r.body);
        assert.equal(r.json().error.code, 'PHYSICAL_ACTION_UNAVAILABLE');
        assert.notEqual(lot.reserved_atoms, '0', 'nothing left the warehouse');
      }
    } finally {
      await app.close();
    }
  }
});

it('current stock differs from immutable original and revoked warehouse/foreign actor/other citizen cannot recover private state', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await physicalFixture(app),
      a = await f.approved(),
      held = await f.reserve(a.id),
      uuid = held.original.client_uuid;
    await f.okay('POST', '/staff/relief-lots/' + f.lot.id + '/receive', f.sa, {
      client_uuid: crypto.randomUUID(),
      expected_version: held.current.reservation.lot.lot_version,
      expected_item_version: f.item.version,
      fields: {
        quantity: '1.000',
        damaged: '0',
        occurred_at: app.deps.clock.now().toISOString(),
        source: 'SYNTHETIC subsequent stock receive',
        provider: 'SYNTHETIC staff',
        reason: 'SYNTHETIC additional normal stock',
        follow_up: '',
        condition: 'usable',
      },
    });
    const recovered = await f.okay('GET', '/staff/relief-physical-commands/' + uuid + '?contract=' + PHYSICAL, f.reviewer);
    assert.deepEqual(recovered.original, held.original);
    assert(recovered.current.reservation.lot.lot_version > held.original.reservation.lot.lot_version);
    assert.equal(recovered.current.reservation.lot.balance.on_hand, '6.000');
    assert.equal((await f.call('GET', '/staff/relief-physical-commands/' + uuid + '?contract=' + PHYSICAL, f.sa)).statusCode, 404);
    const other = bearer(await signIn(app, NICANOR, 'demo'));
    const hidden = await f.call('GET', '/citizen/relief-tracking/' + a.id + '?contract=S07-OWN-RELIEF-2', other);
    assert.equal(hidden.statusCode, 404, hidden.body);
    const access = await f.okay('GET', '/staff/relief-access-targets/viewer', f.sa);
    await f.okay('PUT', '/staff/relief-access/' + access.target.profile_id, f.sa, {
      expected_version: access.access.version,
      office_ids: access.access.office_ids,
      warehouse_ids: [],
    });
    const denied = await f.call('GET', '/staff/relief-physical-commands/' + uuid + '?contract=' + PHYSICAL, f.reviewer);
    assert.equal(denied.statusCode, 403);
    assert(!('original' in denied.json()));
    assert(!denied.json().error.details?.rejection);
  } finally {
    await app.close();
  }
});

it('source changes prevent issue but cannot silently strand an authorized due hold', async () => {
  const clock = new ManualClock('2026-10-19T00:00:00Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { duration: 60 }),
      a = await f.approved();
    await f.reserve(a.id);
    // The item is closed: it is given to no one any more. Allocation units and lot atoms remain immutable.
    await f.editItem({ active: false });
    clock.advance(60000);
    const c = await f.context(a.id);
    assert.equal(c.approved.source_status, 'changed');
    assert.equal(c.capabilities.release.allowed, false);
    assert.equal(c.capabilities.expire.allowed, true);
    const expired = await f.okay('POST', a.root + '/reservation-expiries', f.reviewer, {
      ...f.expected(c),
      expected_reservation: { id: c.reservation.id, version: c.reservation.version },
      expected_lot_version: c.reservation.lot.lot_version,
      source: 'SYNTHETIC due hold release although the item is closed',
    });
    assert.equal(expired.current.current_claim.state, 'approved');
    assert.equal(expired.current.capabilities.reserve.allowed, false);
    assert.equal(expired.current.reservation.lot.balance.reserved, '0.000');
    assert.deepEqual(expired.original.stock_effect.unit, expired.current.approved.unit);
    assert.deepEqual(expired.current.reservation.lot.unit, expired.current.approved.unit);
  } finally {
    await app.close();
  }
});

// R2 (25 Dec 2026): an approval compared the item's version, so any edit of the item, even its low-stock level, stopped every
// pack already approved. What is compared is the item, its unit and its decimal places; a closed item still stops the pack.
it('an edit of the item, its low-stock level or its name, never stops an approved pack; closing the item does', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await physicalFixture(app),
      a = await f.approved();
    await f.editItem({ low_buffer: '2.000' });
    const c = await f.context(a.id),
      batch = (await f.options(a.id)).items[0];
    assert.equal(c.approved.source_status, 'current');
    assert.equal(c.capabilities.reserve.allowed, true);
    assert.equal(batch.physical_operation.allowed, true);
    // The hand-out page compares these with the approved unit, version included, and sends that version back.
    assert.deepEqual(batch.unit, c.approved.unit);
    assert.deepEqual(batch.item.unit, c.approved.unit);

    // An edit between opening the page and saving still asks for a fresh look.
    const early = await f.reserveBody(a.id);
    await f.editItem({ name: 'SYNTHETIC renamed item' });
    const changed = await f.call('POST', a.root + '/reservations', f.reviewer, early);
    assert.equal(changed.statusCode, 409, changed.body);
    assert.equal(changed.json().error.code, 'PHYSICAL_CHANGED');

    await f.editItem({ active: false });
    const closed = await f.context(a.id);
    assert.equal(closed.approved.source_status, 'changed');
    assert.equal(closed.capabilities.reserve.allowed, false);
    await f.editItem({ active: true });

    const hold = await f.reserveBody(a.id);
    assert.equal(hold.expected_item_version, c.approved.unit.item_version);
    const held = await f.okay('POST', a.root + '/reservations', f.reviewer, hold);
    assert.deepEqual(held.current.reservation, held.original.reservation, 'the page checks what it reads against what it saved');
    await f.editItem({ low_buffer: '3.000' });
    const ready = await f.context(a.id);
    assert.equal(ready.capabilities.release.allowed, true);
    assert.deepEqual(ready.reservation.lot.unit, ready.approved.unit);
    await f.release(a.id);
    await f.editItem({ low_buffer: '4.000' });
    const received = await f.okay('POST', a.root + '/receipts', f.reviewer, await f.receiveBody(a.id));
    assert.equal(received.current.intake.stage, 'received');
  } finally {
    await app.close();
  }
});

it('only the name of the item changes after the approval: the pack is held, released and received as approved', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await physicalFixture(app),
      packs = [await f.approved(), await f.approved()],
      unit = packs[0]!.decision.current.manual_decision.line.unit;
    await f.editItem({ name: 'SYNTHETIC item with a clearer name' });
    const version = (await app.deps.store.repo(C.reliefItems).require(f.item.id)).version;
    assert.notEqual(version, unit.item_version);
    // A page names the item as it was approved, or as it is now: the same item, in the same unit, so the same pack.
    for (const [i, pack] of packs.entries()) {
      const named = i ? { ...unit, item_version: version } : unit,
        send = (path: string, body: object) => f.okay('POST', pack.root + path, f.reviewer, { ...body, unit: named });
      await send('/reservations', { ...(await f.reserveBody(pack.id)), expected_item_version: named.item_version });
      await send('/releases', await f.releaseBody(pack.id));
      const done = (await send('/receipts', await f.receiveBody(pack.id))).current;
      assert.equal(done.intake.stage, 'received');
      for (const saved of [done.approved.unit, done.reservation.lot.unit, done.release.unit, done.receipt.unit])
        assert.deepEqual(saved, unit);
    }
  } finally {
    await app.close();
  }
});

it('a passed "Check again by" of the item and the warehouse stops nothing; goods past their own expiry date still do', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await physicalFixture(app),
      before = await f.approved(),
      past = { expires_at: '2026-10-18T00:00:00Z' };
    const item = await app.deps.store.repo(C.reliefItems).require(f.item.id),
      place = await app.deps.store.repo(C.reliefWarehouses).require(f.warehouse.id);
    await app.deps.store.repo(C.reliefItems).update(item.id, { provenance: { ...item.provenance, ...past } }, item.version);
    await app.deps.store.repo(C.reliefWarehouses).update(place.id, { provenance: { ...place.provenance, ...past } }, place.version);
    // The one approved earlier, and one that is approved now.
    for (const pack of [before, await f.approved()]) {
      await f.reserve(pack.id);
      await f.release(pack.id);
      const done = await f.okay('POST', pack.root + '/receipts', f.reviewer, await f.receiveBody(pack.id));
      assert.equal(done.current.intake.stage, 'received');
    }
    const last = await f.approved();
    await app.deps.store.repo(C.reliefLots).update(f.lot.id, { expiry_kind: 'known', expires_on: '2026-10-18' });
    const choice = (await f.options(last.id)).items.find((r: { lot_id: string }) => r.lot_id === f.lot.id);
    assert.equal(choice.physical_operation.allowed, false, JSON.stringify(choice.physical_operation));
  } finally {
    await app.close();
  }
});

it('a pack approved before an edit of the item still counts: the rule, not published again, gives no second one', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await physicalFixture(app, { rule: { repeat_rule: 'once_per_cycle' } });
    await f.approved();
    await f.editItem({ low_buffer: '2.000' });
    const second = await f.reviewed(await f.intake());
    assert.notEqual(second.mapping.line.item.unit.item_version, f.item.version, 'step 2 took the item as it is now');
    assert.equal(second.evaluation.status, 'ineligible');
    assert(second.evaluation.reasons.some((r: { code: string }) => r.code === 'COVERAGE_ALREADY_ALLOCATED'));
    assert.equal(second.capabilities.approve.allowed, false);
  } finally {
    await app.close();
  }
});

// R3 (25 Dec 2026): an approval compared every row of the household record, so a newborn added or an address corrected
// stopped a pack already approved, and the family at the desk was sent away.
it('a newborn or a corrected address never stops an approved pack, and the newborn is not offered as its recipient', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await physicalFixture(app, { delivery: true }),
      { id, root } = await f.approved(),
      people = (c: { recipients: { label: string }[] }) => c.recipients.map((r) => r.label),
      before = people(await f.context(id));
    await addMember(f, 'SYNTHETIC Newborn');
    const c = await f.context(id);
    assert.equal(c.approved.source_status, 'current');
    assert.equal(c.capabilities.reserve.allowed, true);
    assert.deepEqual(people(c), before);
    await f.reserve(id);
    await f.okay('PUT', '/citizen/household', f.citizen, { household: { complete_address: 'SYNTHETIC corrected address' } });
    await f.release(id);
    const out = await f.context(id);
    await f.okay('POST', root + '/deliveries', f.reviewer, {
      ...f.expected(out),
      ...f.attest(),
      expected_release: { id: out.release.id, version: out.release.version },
      unit: out.release.unit,
      quantity: out.release.quantity,
    });
    const received = await f.okay('POST', root + '/receipts', f.reviewer, await f.receiveBody(id));
    assert.equal(received.current.intake.stage, 'received');
  } finally {
    await app.close();
  }
});

it('an approved pack stops when its head has another name, someone counted is gone, or someone added had a pack', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await physicalFixture(app),
      { store } = app.deps,
      counted = await addMember(f, 'SYNTHETIC Counted member'),
      { id } = await f.approved(),
      claim = (await store.repo(C.reliefCoverageClaims).findOne({ intake_id: id }))!,
      status = async () => {
        const c = await f.context(id);
        assert.equal(c.capabilities.reserve.allowed, c.approved.source_status === 'current');
        return c.approved.source_status;
      };
    const { head_individual_id } = await store.repo(C.families).require((await store.repo(C.reliefIntakes).require(id)).family_id),
      { first_name } = await store.repo(C.individuals).require(head_individual_id);
    await store.repo(C.individuals).update(head_individual_id, { first_name: 'SYNTHETIC other person' });
    assert.equal(await status(), 'changed');
    await store.repo(C.individuals).update(head_individual_id, { first_name });
    assert.equal(await status(), 'current');

    // Someone who joins the family with a pack of their own from this program: together they would get two.
    const joined = 'member:' + (await addMember(f, 'SYNTHETIC Joined member')),
      link = { member_key: joined, program_key: f.svc.key, cycle_id: f.cycle.id, item_id: f.item.id };
    assert.equal(await status(), 'current');
    const theirs = await store.repo(C.reliefCoverageClaims).insert({
      scope_id: randomUUID(),
      intake_id: randomUUID(),
      program_key: f.svc.key,
      claim: { ...claim.claim, id: randomUUID(), state: 'received' },
    });
    await store.repo(C.reliefCoverageClaimMembers).insert({ claim_id: theirs.id, ...link });
    assert.equal(await status(), 'changed');
    await store.repo(C.reliefCoverageClaims).update(theirs.id, { claim: { ...theirs.claim, state: 'cancelled' } });
    assert.equal(await status(), 'current');
    const paper = await store.repo(C.reliefCoverageEntryMembers).insert({ entry_id: randomUUID(), ...link });
    assert.equal(await status(), 'changed');
    await store.repo(C.reliefCoverageEntryMembers).delete(paper.id);
    assert.equal(await status(), 'current');

    const removed = await f.call('DELETE', '/citizen/family-members/' + counted, f.citizen);
    assert.equal(removed.statusCode, 200, removed.body);
    assert.equal(await status(), 'changed');
  } finally {
    await app.close();
  }
});

it("a second pack of the same family, approved after its newborn came, doesn't stop the first one", async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await physicalFixture(app),
      first = await f.approved();
    await addMember(f, 'SYNTHETIC Newborn');
    const second = await f.approved();
    for (const { id } of [first, second]) {
      assert.equal((await f.context(id)).approved.source_status, 'current');
      await f.reserve(id);
      await f.release(id);
    }
  } finally {
    await app.close();
  }
});

it('a pack approved before this server holds after a newborn, while the record of its head is not changed', async () => {
  const clock = new ManualClock('2026-10-19T00:00:00Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app),
      { store } = app.deps;
    clock.advance(1000);
    const { id } = await f.approved(),
      claim = (await store.repo(C.reliefCoverageClaims).findOne({ intake_id: id }))!;
    await store.repo(C.reliefCoverageClaims).update(claim.id, { approved_head: undefined });
    clock.advance(1000);
    await addMember(f, 'SYNTHETIC Newborn');
    assert.equal((await f.context(id)).approved.source_status, 'current');
    const { head_individual_id } = await store.repo(C.families).require((await store.repo(C.reliefIntakes).require(id)).family_id);
    await store.repo(C.individuals).update(head_individual_id, { first_name: 'SYNTHETIC other person' });
    assert.equal((await f.context(id)).approved.source_status, 'changed');
  } finally {
    await app.close();
  }
});

it('full usable receipt policy rejects variance and accepts an exact complete receipt without invented follow-up', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await physicalFixture(app, { full: true }),
      a = await f.approved();
    await f.reserve(a.id);
    await f.release(a.id);
    assert.equal((await f.call('POST', a.root + '/receipts', f.reviewer, await f.receiveBody(a.id))).statusCode, 422);
    const done = await f.okay(
      'POST',
      a.root + '/receipts',
      f.reviewer,
      await f.receiveBody(a.id, { usable: '1.250', damaged: '0.000', missing: '0.000' }),
    );
    assert.equal(done.current.variance, null);
    assert.equal(done.current.capabilities.resolve_variance.allowed, false);
    const own = await f.okay('GET', '/citizen/relief-tracking/' + a.id + '?contract=S07-OWN-RELIEF-2', f.citizen);
    assert.equal(own.received_quantity, '1.250');
    assert.equal(own.variance, null);
    assert.equal(own.delivery, null);
  } finally {
    await app.close();
  }
});

// Portal batch (25 Dec 2026): a family has its pack only when it is recorded as received. Until then the request stays
// in the approved list, at every step of the hand-out; the citizen's own reads keep naming each step.
it('a released or delivered pack is still listed as approved; given out is only the received ones', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await physicalFixture(app, { delivery: true }),
      a = await f.approved();
    const list = (stage: string) =>
      f.okay('GET', '/staff/relief-intakes?contract=S07-ASSESSMENT-1&stage=' + stage, f.reviewer) as Promise<{
        items: { intake: { id: string; stage: string } }[];
        stages: string[];
      }>;
    // The reply names the stages it covers, with or without rows.
    assert.deepEqual((await list('approved')).stages, ['approved', 'reserved', 'released', 'delivery_recorded']);
    assert.deepEqual((await list('given_out')).stages, ['received']);
    assert.deepEqual((await list('closed')).stages, ['declined', 'cancelled']);
    const open = ['requested', 'under_review', 'waiting', 'make_up_pending', 'appeal_under_review'];
    assert.deepEqual((await list('open')).stages, open);
    assert.deepEqual((await f.okay('GET', '/staff/relief-intakes?contract=S07-ASSESSMENT-1', f.reviewer)).stages, open, 'the default');
    const where = async () => {
      const seen: Record<string, string | undefined> = {};
      for (const g of ['open', 'approved', 'given_out', 'closed'])
        seen[g] = (await list(g)).items.find((i) => i.intake.id === a.id)?.intake.stage;
      const own = await f.okay('GET', '/citizen/relief-intakes/' + a.id + '?contract=S07-OWN-RELIEF-1', f.citizen);
      return { ...seen, own: own.stage };
    };
    const none = { open: undefined, approved: undefined, given_out: undefined, closed: undefined };
    assert.deepEqual(await where(), { ...none, approved: 'approved', own: 'approved' });
    await f.reserve(a.id);
    assert.deepEqual(await where(), { ...none, approved: 'reserved', own: 'reserved' });
    await f.release(a.id);
    assert.deepEqual(await where(), { ...none, approved: 'released', own: 'released' });
    const c = await f.context(a.id);
    await f.okay('POST', a.root + '/deliveries', f.reviewer, {
      ...f.expected(c),
      ...f.attest(),
      expected_release: { id: c.release.id, version: c.release.version },
      unit: c.release.unit,
      quantity: c.release.quantity,
    });
    assert.deepEqual(await where(), { ...none, approved: 'delivery_recorded', own: 'delivery_recorded' });
    await f.okay('POST', a.root + '/receipts', f.reviewer, await f.receiveBody(a.id));
    assert.deepEqual(await where(), { ...none, given_out: 'received', own: 'received' });
  } finally {
    await app.close();
  }
});

// Decided 26 Dec 2026: no ready-made role could give relief from start to end. The MDRRMO head has every relief action and no
// Tulong program; the assignment to the program and its office are enough now, for all but the program's allowance.
it('the MDRRMO head role approves, releases and hands out without a Tulong program, and does not set the allowance', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await physicalFixture(app),
      sakuna = roleByKey('mdrrmo')!.grant['sakuna']!;
    assert.equal(roleByKey('mdrrmo')!.grant['tulong'], undefined);
    await f.okay('PUT', '/staff/users/viewer/grants', f.sa, { scope: 'lgu', tabs: { sakuna } });
    const a = await f.approved();
    await f.reserve(a.id);
    await f.okay('POST', a.root + '/releases', f.reviewer, await f.releaseBody(a.id));
    const received = await f.okay('POST', a.root + '/receipts', f.reviewer, await f.receiveBody(a.id));
    assert.equal(received.current.intake.stage, 'received');
    // They see what the program gives, and can't change it.
    const list = await f.okay('GET', '/staff/relief-program-rule-context?contract=S07-PROGRAM-RULES-2', f.reviewer);
    assert.ok(list.items.some((r: { program: { key: string } }) => r.program.key === f.svc.key));
    const rule = await f.okay('GET', f.path + '?contract=S07-PROGRAM-RULES-2', f.reviewer);
    for (const c of ['save_draft', 'publish', 'revoke']) assert.equal(rule.capabilities[c].allowed, false, c);
    const stop = await f.call('POST', f.path + '/revoke', f.reviewer, {
      contract: 'S07-PROGRAM-RULES-2',
      client_uuid: crypto.randomUUID(),
      attempt_id: crypto.randomUUID(),
      expected_record_version: rule.head.version,
      expected_active_revision: rule.head.active.revision,
      reason: 'Synthetic stop',
    });
    assert.equal(stop.statusCode, 403, stop.body);
    // Without the assignment the actions alone give nothing.
    const one = (await app.deps.store.repo(C.reliefIntakeAssignments).findOne({ person_id: 'viewer', scope_key: 'overall' }))!;
    await f.okay('PUT', '/staff/relief-intake-assignments/viewer', f.sa, {
      contract: 'S07-INTAKE-ASSIGNMENTS-1',
      client_uuid: crypto.randomUUID(),
      attempt_id: crypto.randomUUID(),
      expected_version: one.version,
      scope: { kind: 'tulong_overall' },
      active: false,
    });
    assert.equal((await f.call('GET', a.root + '/physical?contract=' + PHYSICAL, f.reviewer)).statusCode, 403);
  } finally {
    await app.close();
  }
});

it('explicit separate issuer and receiver complete through their own current grants and assignment', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00Z') });
  try {
    const f = await physicalFixture(app, { separate: true }),
      a = await f.approved();
    await f.reserve(a.id);
    await f.okay('PUT', '/staff/users/editor1/grants', f.sa, {
      scope: 'lgu',
      tabs: {
        sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View', 'Release relief', 'Receive relief'] } },
        tulong: { subs: ['programs', 'applications'], items: { [f.svc.item]: ['View', 'Approve'] } },
      },
    });
    const acl = await f.okay('GET', '/staff/relief-access-targets/editor1', f.sa);
    await f.okay('PUT', '/staff/relief-access/' + acl.target.profile_id, f.sa, {
      expected_version: acl.access.version,
      office_ids: [f.office.id],
      warehouse_ids: [f.warehouse.id],
    });
    await f.okay('PUT', '/staff/relief-intake-assignments/editor1', f.sa, {
      contract: 'S07-INTAKE-ASSIGNMENTS-1',
      client_uuid: crypto.randomUUID(),
      attempt_id: crypto.randomUUID(),
      expected_version: 0,
      scope: { kind: 'tulong_overall' },
      active: true,
    });
    const issuer = bearer(await signIn(app, 'editor1@milagros-admin.test')),
      c = await f.context(a.id, issuer);
    assert.equal(c.capabilities.release.allowed, true);
    const released = await f.okay('POST', a.root + '/releases', issuer, { ...(await f.releaseBody(a.id)), ...f.expected(c) });
    assert.equal(released.current.capabilities.receive.allowed, false);
    assert.equal((await f.context(a.id)).capabilities.receive.allowed, true);
    const forbidden = await f.call('POST', a.root + '/receipts', issuer, {
      ...(await f.receiveBody(a.id)),
      ...f.expected(released.current),
    });
    assert.equal(forbidden.statusCode, 403);
    const received = await f.okay('POST', a.root + '/receipts', f.reviewer, await f.receiveBody(a.id));
    assert.equal(received.current.intake.stage, 'received');
    assert.equal(
      (await f.call('GET', '/staff/relief-physical-commands/' + released.original.client_uuid + '?contract=' + PHYSICAL, f.reviewer))
        .statusCode,
      404,
    );
    const recovered = await f.okay(
      'GET',
      '/staff/relief-physical-commands/' + released.original.client_uuid + '?contract=' + PHYSICAL,
      issuer,
    );
    assert.deepEqual(recovered.original, released.original);
    assert.equal(recovered.current.intake.stage, 'received');
  } finally {
    await app.close();
  }
});

// 25 Dec 2026: applications no longer put a program's relief rule out of date. Stopping the program must still do so.
it('"Stop giving relief now" stops hand-outs in a program with slots, and an application moves no count of the stop or the close', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-23T00:00:00.250Z') });
  try {
    const call = caller(app),
      sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
    const set = await call('PUT', '/staff/programs/tulong_medical/window', sa, { window: { mode: 'always', from: '', to: '', slots: 5 } });
    assert.equal(set.statusCode, 200, set.body);
    const f = await physicalFixture(app),
      { id } = await f.approved(),
      releases = '/staff/relief-operations/' + id + '/releases';
    await f.reserve(id);
    const counts = async () => {
      const stop = await f.okay('GET', f.path + '/revoke-impact?contract=S07-PROGRAM-RULES-2', f.reviewer);
      const close = await f.okay('GET', '/staff/relief-cycles/' + f.cycle.id + '/close-impact', f.reviewer);
      return [stop, close].map((x) => [x.approved, x.released, x.under_review, x.waiting]);
    };
    const one = [
      [1, 0, 0, 0],
      [1, 0, 0, 0],
    ];
    assert.deepEqual(await counts(), one);

    const who = await verifiedCitizen(app, { first: 'Applicant', last: 'Generated', mobile: '09999998861', barangay: 'Tawad' });
    const body = await withRequiredFiles(app, who.h, { client_uuid: randomUUID(), service_key: f.svc.key });
    const filed = await call('POST', '/citizen/requests', who.h, body);
    assert.equal(filed.statusCode, 201, filed.body);
    assert.deepEqual(await counts(), one, 'an application is no relief pack');
    assert.equal((await f.context(id)).capabilities.release.allowed, true);

    const { head } = await f.okay('GET', f.path + '?contract=S07-PROGRAM-RULES-2', f.reviewer);
    await f.okay('POST', f.path + '/revoke', f.reviewer, {
      contract: 'S07-PROGRAM-RULES-2',
      client_uuid: randomUUID(),
      attempt_id: randomUUID(),
      expected_record_version: head.version,
      expected_active_revision: head.active.revision,
      reason: 'Sample: stop giving relief now',
    });
    const stopped = await f.context(id);
    assert.deepEqual([stopped.approved.source_status, stopped.capabilities.release.allowed], ['changed', false]);
    const refused = await call('POST', releases, f.reviewer, await f.releaseBody(id));
    assert.deepEqual([refused.statusCode, refused.json().error.code], [403, 'PHYSICAL_ACTION_UNAVAILABLE'], refused.body);
    assert.equal((await f.context(id)).reservation.lot.balance.on_hand, '5.000', 'nothing left the warehouse');
    assert.deepEqual(await counts(), one, 'the approved pack is still there to cancel or to go on with');
  } finally {
    await app.close();
  }
});
