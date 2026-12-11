import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp, bearer, signIn } from '../helpers.ts';
import { reliefFixture } from '../relief-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { randomIdGen } from '../../src/ports/idgen.ts';
import { ManualClock } from '../../src/ports/clock.ts';
class FaultStore extends MemoryEngine {
  protected override readonly persistsRows = true;
  fail = false;
  protected override async persist() {
    if (this.fail) throw Error('Generated commit failure');
  }
}
describe('normal S07 opening/receive/inventory/ledger', () => {
  let fault: FaultStore;
  let app: FastifyInstance, f: Awaited<ReturnType<typeof reliefFixture>>, lot: string;
  beforeEach(async () => {
    const clock = new ManualClock('2026-10-17T00:00:00Z');
    fault = new FaultStore(clock, randomIdGen);
    app = await buildDemoApp({}, { clock, store: fault });
    f = await reliefFixture(app);
    const response = await f.call('POST', '/staff/relief-lots', f.sa, {
      client_uuid: randomUUID(),
      data: { ...f.lotData, lot_code: randomUUID(), expiry_kind: 'not_applicable' },
    });
    assert.equal(response.statusCode, 200, response.body);
    lot = response.json().id;
  });
  afterEach(() => app.close());
  const body = (quantity = '0', version = 1) => ({
    client_uuid: randomUUID(),
    expected_version: version,
    expected_item_version: f.i.version,
    fields: { quantity, occurred_at: app.deps.clock.now().toISOString(), source: 'Generated receipt/count', reason: 'Generated count' },
  });
  const receive = (quantity = '1.25', version = 2) => ({
    ...body(quantity, version),
    fields: { ...f.physical, occurred_at: app.deps.clock.now().toISOString(), quantity, damaged: '0', condition: 'usable' },
  });
  const write = (suffix: string, value: unknown) => f.call('POST', `/staff/relief-lots/${lot}/${suffix}`, f.sa, value);
  async function open(quantity = '0') {
    const r = await write('opening', body(quantity));
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  }
  const counts = () =>
    Promise.all([
      app.deps.store.repo(C.reliefStockMovements).count(),
      app.deps.store.repo(C.reliefCommands).count(),
      app.deps.store.repo(C.auditLog).count(),
    ]);
  it('unknown is null, explicit zero is known, exact receive and ledger reconcile without entitlement', async () => {
    const before = await f.call('GET', `/staff/relief-lots/${lot}/balance`, f.sa);
    assert.equal(before.json().inventory.opening.state, 'unknown');
    assert.equal(before.json().inventory.balance.on_hand, null);
    const rejected = await write('receive', receive('1', 1));
    assert.equal(rejected.statusCode, 409);
    assert.equal(rejected.json().error.code, 'RELIEF_OPENING_UNKNOWN');
    const opened = await open();
    assert.equal(opened.current.balance.on_hand, '0.000');
    const r = await write('receive', receive());
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().original.quantity, '1.250');
    assert.equal(r.json().original.unit.item_version, f.i.version);
    assert.equal(r.json().original.lot_before_version, 2);
    assert.equal(r.json().original.lot_after_version, 3);
    const stock = await f.call('GET', `/staff/relief-inventory?warehouse_id=${f.w.id}&item_id=${f.i.id}`, f.sa);
    assert.equal(stock.statusCode, 200, stock.body);
    assert.equal(stock.headers['cache-control'], 'private, no-store');
    assert.equal(stock.json().items.find((x: { lot_id: string }) => x.lot_id === lot).balance.available, '1.250');
    const page = await f.call('GET', `/staff/relief-items/${f.i.id}/ledger?warehouse_id=${f.w.id}&lot_id=${lot}&limit=1`, f.sa);
    assert.equal(page.json().items.length, 1);
    assert(page.json().next_cursor);
    const next = await f.call(
      'GET',
      `/staff/relief-items/${f.i.id}/ledger?warehouse_id=${f.w.id}&lot_id=${lot}&limit=1&cursor=${encodeURIComponent(page.json().next_cursor)}`,
      f.sa,
    );
    assert.deepEqual(new Set([page.json().items[0].kind, next.json().items[0].kind]), new Set(['stock_opening', 'stock_receive']));
    assert.equal(next.json().next_cursor, null);
    const context = await f.call('GET', '/staff/relief-context', f.sa);
    assert.equal(context.json().policy, 'unavailable');
    assert.equal(context.json().inventory.contract, 'S07-STOCK-1');
  });
  it('concurrent exact retries commit once; original stays unchanged as current advances', async () => {
    await open();
    const b = receive(),
      before = await counts(),
      responses = await Promise.all([write('receive', b), write('receive', b)]);
    for (const r of responses) assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(responses[0].json().original, responses[1].json().original);
    const after = await counts();
    assert.deepEqual(
      after,
      before.map((n) => n + 1),
    );
    assert.equal((await write('receive', receive('2', 3))).statusCode, 200);
    const recover = await f.call('GET', '/staff/relief-stock-commands/' + b.client_uuid, f.sa);
    assert.equal(recover.statusCode, 200, recover.body);
    assert.deepEqual(recover.json().original, responses[0].json().original);
    assert.equal(recover.json().current.balance.on_hand, '3.250');
    assert.equal((await write('receive', { ...b, fields: { ...b.fields, quantity: '1.250' } })).json().error.code, 'IDEMPOTENCY_CONFLICT');
    const replay = await write('receive', b);
    assert.deepEqual(replay.json().original, responses[0].json().original);
  });
  it('new stale UUID, duplicate opening, excessive precision, zero receive and future time make no changes', async () => {
    await open();
    const before = await counts();
    for (const value of [
      receive('1', 1),
      receive('1.0001'),
      receive('0'),
      { ...receive(), fields: { ...receive().fields, occurred_at: '2030-01-01T00:00:00Z' } },
    ])
      assert((await write('receive', value)).statusCode >= 400);
    assert.equal((await write('opening', body('1', 2))).json().error.code, 'RELIEF_OPENING_ALREADY_DECLARED');
    assert.deepEqual(await counts(), before);
  });
  it('item revision change and unsupported stock inputs fail without a movement', async () => {
    await open();
    const before = await counts();
    await app.deps.store.repo(C.reliefItems).update(f.i.id, { name: 'Generated changed reference' }, f.i.version);
    assert.equal((await write('receive', receive())).json().error.code, 'RELIEF_STOCK_UNIT_CHANGED');
    const b = receive();
    b.expected_item_version = 2;
    b.fields.damaged = '0.125';
    assert.equal((await write('receive', b)).json().error.code, 'RELIEF_STOCK_RECEIVE_UNSUPPORTED');
    assert.deepEqual(await counts(), before);
  });
  it('ordinary grants/scope control command/recovery; no view-as, citizen or other actor receipt access', async () => {
    const profile = await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' });
    assert(profile);
    const grant = {
      scope: 'lgu' as const,
      barangays: [],
      tabs: {
        sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View', 'Receive stock', 'Declare opening stock'] } },
      },
    };
    await f.call('PUT', '/staff/users/viewer/grants', f.sa, grant);
    await f.call('PUT', `/staff/relief-access/${profile.id}`, f.sa, {
      expected_version: 0,
      office_ids: [f.office.id],
      warehouse_ids: [f.w.id],
    });
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const opening = await f.call('POST', `/staff/relief-lots/${lot}/opening`, viewer, body());
    assert.equal(opening.statusCode, 200, opening.body);
    assert.equal((await f.call('GET', '/staff/relief-stock-commands/' + opening.json().original.command_uuid, f.sa)).statusCode, 404);
    assert.equal((await f.call('POST', `/staff/relief-lots/${lot}/receive`, f.citizen, receive())).statusCode, 403);
    assert.equal(
      (await f.call('POST', `/staff/relief-lots/${lot}/receive`, { ...f.sa, 'x-view-as': 'viewer' }, receive())).statusCode,
      403,
    );
    await f.call('PUT', '/staff/users/viewer/grants', f.sa, { scope: 'lgu', barangays: [], tabs: {} });
    assert.equal((await f.call('GET', '/staff/relief-stock-commands/' + opening.json().original.command_uuid, viewer)).statusCode, 403);
  });
  it('commit failure rolls back actual receive balance/movement/receipt/audit together', async () => {
    await open();
    const before = await counts(),
      b = receive();
    fault.fail = true;
    const failed = await write('receive', b);
    assert.equal(failed.statusCode, 500);
    fault.fail = false;
    assert.deepEqual(await counts(), before);
    assert.equal((await app.deps.store.repo(C.reliefLots).require(lot)).on_hand_atoms, '0');
    assert.equal((await write('receive', b)).statusCode, 200);
  });
});
