import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp, bearer, signIn } from '../helpers.ts';
import { reliefFixture } from '../relief-fixtures.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { randomIdGen } from '../../src/ports/idgen.ts';
import { ManualClock } from '../../src/ports/clock.ts';
class FaultStore extends MemoryEngine {
  protected override readonly persistsRows = true;
  fail = false;
  protected override async persist() {
    if (this.fail) throw Error('Generated correction commit failure');
  }
}

describe('assigned exact physical stock corrections', () => {
  let app: FastifyInstance, f: Awaited<ReturnType<typeof reliefFixture>>, lot: string, fault: FaultStore;
  beforeEach(async () => {
    const clock = new ManualClock('2026-10-24T00:00:00Z');
    fault = new FaultStore(clock, randomIdGen);
    app = await buildDemoApp({}, { clock, store: fault });
    f = await reliefFixture(app);
    lot = f.lot.id;
  });
  afterEach(() => app.close());
  const body = (count = '8.25', version = 2) => ({
    client_uuid: randomUUID(),
    expected_version: version,
    expected_item_version: f.i.version,
    fields: {
      counted_on_hand: count,
      occurred_at: app.deps.clock.now().toISOString(),
      source: 'Generated count sheet',
      reason: 'Generated physical count',
    },
  });
  const adjust = (b: unknown, h: Record<string, string> = f.sa) => f.call('POST', `/staff/relief-lots/${lot}/adjust`, h, b);
  const counts = () =>
    Promise.all([
      app.deps.store.repo(C.reliefStockMovements).count(),
      app.deps.store.repo(C.reliefCommands).count(),
      app.deps.store.repo(C.auditLog).count(),
    ]);
  async function assign(person = 'sa', office = true, warehouse = true) {
    const d = await f.call('GET', '/staff/relief-access-targets/' + person, f.sa);
    assert.equal(d.statusCode, 200, d.body);
    const r = await f.call('PUT', '/staff/relief-access/' + d.json().target.profile_id, f.sa, {
      expected_version: d.json().access.version,
      office_ids: office ? [f.office.id] : [],
      warehouse_ids: warehouse ? [f.w.id] : [],
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  async function open() {
    const r = await f.call('POST', `/staff/relief-lots/${lot}/opening`, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      expected_item_version: f.i.version,
      fields: {
        quantity: '10',
        occurred_at: app.deps.clock.now().toISOString(),
        source: 'Generated opening',
        reason: 'Generated sourced opening',
      },
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  it('requires explicit office AND warehouse even for SuperAdmin, while opening remains unchanged', async () => {
    await open();
    assert.equal((await adjust(body())).statusCode, 403);
    await assign('sa', true, false);
    assert.equal((await adjust(body())).statusCode, 403);
    await assign();
    const r = await adjust(body());
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().original.quantity, '-1.750');
    assert.equal(r.json().original.kind, 'stock_adjustment');
    assert.equal(r.json().current.adjust.allowed, true);
  });
  it('counts exact decreases/increases on unknown-expiry stock without granting usable stock; ledger and audit reconcile', async () => {
    await open();
    await assign();
    const b = body(),
      before = await counts(),
      r = await adjust(b);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(
      await counts(),
      before.map((n) => n + 1),
    );
    assert.equal(r.json().current.expiry_kind, 'unknown');
    // Server items (25 Dec 2026): stock can be received into it, but none of it can go out yet.
    assert.equal(r.json().current.receive.allowed, true);
    assert(r.json().current.transfer.reasons.includes('EXPIRY_UNKNOWN'));
    assert.equal(r.json().original.after.on_hand, '8.250');
    const up = await adjust(body('12.125', 3));
    assert.equal(up.statusCode, 200, up.body);
    assert.equal(up.json().original.quantity, '3.875');
    const ledger = await f.call('GET', `/staff/relief-items/${f.i.id}/ledger?warehouse_id=${f.w.id}&lot_id=${lot}`, f.sa);
    assert.equal(ledger.statusCode, 200);
    assert.equal(ledger.json().items.length, 3);
    assert(
      ledger
        .json()
        .items.filter((v: { kind: string }) => v.kind === 'stock_adjustment')
        .every((v: { movement_id: string; source: string }) => v.movement_id && v.source === 'Generated count sheet'),
    );
    const audits = await app.deps.store.repo(C.auditLog).find({ where: { action: 'relief.stock_adjustment', entity_id: lot }, limit: 3 });
    assert.equal(audits.length, 2);
    for (const expected of [r.json().original, up.json().original]) {
      const matches = audits.filter((a) => (a.after as { command_uuid: string }).command_uuid === expected.command_uuid);
      assert.equal(matches.length, 1, 'Exactly one audit must bind this correction command');
      const audit = matches[0]!;
      assert.equal(audit.actor_person_id, 'sa');
      assert.equal(audit.actor_user_id, expected.actor_user_id);
      assert.deepEqual(audit.before, expected.before);
      assert.deepEqual(audit.after, expected);
    }
  });
  it('zero match persists original and audit without movement or lot changes; retries after a later correction never reapply', async () => {
    const newLot = await f.call('POST', '/staff/relief-lots', f.sa, {
      client_uuid: randomUUID(),
      data: { ...f.lotData, lot_code: randomUUID(), expiry_kind: 'not_applicable' },
    });
    assert.equal(newLot.statusCode, 200);
    lot = newLot.json().id;
    await open();
    await assign();
    const row = await app.deps.store.repo(C.reliefLots).require(lot),
      before = await counts(),
      b = body('10');
    const replies = await Promise.all([adjust(b), adjust(b)]);
    assert(replies.every((r) => r.statusCode === 200));
    const original = replies[0]!.json().original;
    assert.equal(original.changed, false);
    assert.equal(original.movement_id, null);
    assert.equal(original.quantity, '0.000');
    assert.deepEqual(await app.deps.store.repo(C.reliefLots).require(lot), row);
    assert.deepEqual(await counts(), [before[0]!, before[1]! + 1, before[2]! + 1]);
    const receive = await f.call('POST', `/staff/relief-lots/${lot}/receive`, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 2,
      expected_item_version: f.i.version,
      fields: { ...f.physical, quantity: '1', damaged: '0', occurred_at: app.deps.clock.now().toISOString() },
    });
    assert.equal(receive.statusCode, 200, receive.body);
    const stable = await counts(),
      replay = await adjust(b);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json().original, original);
    assert.equal(replay.json().current.balance.on_hand, '11.000');
    assert.deepEqual(await counts(), stable);
    const recovery = await f.call('GET', '/staff/relief-stock-commands/' + b.client_uuid, f.sa);
    assert.deepEqual(recovery.json().original, original);
    assert.equal((await adjust({ ...b, fields: { ...b.fields, counted_on_hand: '10.000' } })).json().error.code, 'IDEMPOTENCY_CONFLICT');
  });
  it('preserves held/quarantine, rejects below floor, stale/unit/invalid count inputs without movement', async () => {
    await open();
    await assign();
    await app.deps.store.repo(C.reliefLots).update(lot, { reserved_atoms: '2000', quarantined_atoms: '1000' }, 2);
    const before = await counts();
    for (const b of [body('2.999', 3), body('8', 2), body('-1', 3), body('1.0001', 3), { ...body('8', 3), expected_item_version: 99 }])
      assert((await adjust(b)).statusCode >= 400);
    assert.deepEqual(await counts(), before);
    const r = await adjust(body('3', 3));
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().current.balance.available, '0.000');
    assert.equal(r.json().current.balance.reserved, '2.000');
    assert.equal(r.json().current.balance.quarantined, '1.000');
  });
  it('rejects unknown opening, inactive reference, future count and changed unit without commits', async () => {
    await assign();
    assert.equal((await adjust(body('8', 1))).json().error.code, 'RELIEF_OPENING_UNKNOWN');
    await open();
    const before = await counts();
    assert.equal((await adjust({ ...body(), fields: { ...body().fields, occurred_at: '2030-01-01T00:00:00Z' } })).statusCode, 422);
    await app.deps.store.repo(C.reliefItems).update(f.i.id, { active: false }, 1);
    assert.equal((await adjust({ ...body(), expected_item_version: 2 })).statusCode, 422);
    await app.deps.store.repo(C.reliefItems).update(f.i.id, { active: true, unit_code: 'changed' }, 2);
    assert.equal((await adjust({ ...body(), expected_item_version: 3 })).json().error.code, 'RELIEF_STOCK_UNIT_CHANGED');
    assert.deepEqual(await counts(), before);
  });
  it('Receive-only cannot adjust; current grant/assignment revocation blocks replay and recovery, never other-actor lookup', async () => {
    await open();
    await assign('viewer');
    const tabs = (actions: string[]) => ({
      scope: 'lgu',
      tabs: { sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': actions } } },
    });
    await f.call('PUT', '/staff/users/viewer/grants', f.sa, tabs(['View', 'Receive stock']));
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    assert.equal((await adjust(body(), viewer)).statusCode, 403);
    await f.call('PUT', '/staff/users/viewer/grants', f.sa, tabs(['View', 'Adjust stock']));
    const b = body(),
      r = await adjust(b, viewer);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal((await f.call('GET', '/staff/relief-stock-commands/' + b.client_uuid, f.sa)).statusCode, 404);
    assert.equal((await adjust(body('7', 3), { ...f.sa, 'x-view-as': 'viewer' })).statusCode, 403);
    assert.equal((await adjust(body('7', 3), f.citizen)).statusCode, 403);
    await f.call('PUT', '/staff/users/viewer/grants', f.sa, tabs(['View']));
    assert.equal((await adjust(b, viewer)).statusCode, 403);
    assert.equal((await f.call('GET', '/staff/relief-stock-commands/' + b.client_uuid, viewer)).statusCode, 403);
    await f.call('PUT', '/staff/users/viewer/grants', f.sa, tabs(['View', 'Adjust stock']));
    await assign('viewer', true, false);
    assert.equal((await adjust(b, viewer)).statusCode, 403);
    assert.equal((await f.call('GET', '/staff/relief-stock-commands/' + b.client_uuid, viewer)).statusCode, 403);
  });
  it('rolls back balance, movement, command and audit on commit failure and rejects another stock UUID namespace', async () => {
    await open();
    await assign();
    const before = await counts(),
      row = await app.deps.store.repo(C.reliefLots).require(lot),
      b = body();
    fault.fail = true;
    assert.equal((await adjust(b)).statusCode, 500);
    fault.fail = false;
    assert.deepEqual(await counts(), before);
    assert.deepEqual(await app.deps.store.repo(C.reliefLots).require(lot), row);
    assert.equal((await adjust(b)).statusCode, 200);
    const opening = await app.deps.store.repo(C.reliefStockMovements).findOne({ lot_id: lot, kind: 'stock_opening' });
    assert(opening);
    assert.equal((await adjust({ ...body('7', 3), client_uuid: opening.command_uuid })).json().error.code, 'IDEMPOTENCY_CONFLICT');
  });
});

it('a normal physical reservation stales a count; floor correction preserves its obligation and later citizen receipt', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-10-24T00:00:00Z') });
  try {
    const f = await physicalFixture(app),
      { id } = await f.approved(),
      target = await f.okay('GET', '/staff/relief-access-targets/sa', f.sa);
    await f.okay('PUT', '/staff/relief-access/' + target.target.profile_id, f.sa, {
      expected_version: target.access.version,
      office_ids: [f.office.id],
      warehouse_ids: [f.warehouse.id],
    });
    const count = (quantity: string, version: number) => ({
        client_uuid: randomUUID(),
        expected_version: version,
        expected_item_version: f.item.version,
        fields: {
          counted_on_hand: quantity,
          source: 'Generated physical reconciliation',
          reason: 'Generated count',
          occurred_at: app.deps.clock.now().toISOString(),
        },
      }),
      path = '/staff/relief-lots/' + f.lot.id + '/adjust';
    const stale = count('4', 2);
    await f.reserve(id);
    assert.equal((await f.call('POST', path, f.sa, stale)).statusCode, 409);
    const floor = await f.okay('POST', path, f.sa, count('1.250', 3));
    assert.equal(floor.current.balance.reserved, '1.250');
    assert.equal(floor.current.balance.available, '0.000');
    await f.release(id);
    await f.okay('POST', '/staff/relief-operations/' + id + '/receipts', f.reviewer, await f.receiveBody(id));
    const own = '/citizen/relief-tracking/' + id + '?contract=S07-OWN-RELIEF-2',
      before = await f.okay('GET', own, f.citizen),
      row = await app.deps.store.repo(C.reliefLots).require(f.lot.id);
    await f.okay('POST', path, f.sa, count('2', row.version));
    assert.deepEqual(await f.okay('GET', own, f.citizen), before);
  } finally {
    await app.close();
  }
});
