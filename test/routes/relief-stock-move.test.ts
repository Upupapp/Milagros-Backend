import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp, bearer, signIn } from '../helpers.ts';
import { reliefFixture } from '../relief-fixtures.ts';
import { staff } from '../request-helpers.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';

// 21 Dec 2026: receipt references, setting stock aside (quarantine) and releasing it, and transfers between warehouses
// of one office. All data is synthetic.
describe('relief stock: receipt reference, set aside and transfer', () => {
  let app: FastifyInstance, f: Awaited<ReturnType<typeof reliefFixture>>;
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-24T00:00:00Z') });
    f = await reliefFixture(app);
  });
  afterEach(() => app.close());
  const at = () => app.deps.clock.now().toISOString();
  const counts = () =>
    Promise.all([
      app.deps.store.repo(C.reliefStockMovements).count(),
      app.deps.store.repo(C.reliefCommands).count(),
      app.deps.store.repo(C.auditLog).count(),
      app.deps.store.repo(C.reliefLots).count(),
    ]);
  /** A counted batch (opening `quantity`) in the warehouse; version 2 after the opening. */
  async function batch(o: { warehouse?: string; code?: string; expiry?: 'known' | 'unknown' | 'not_applicable'; on?: string | null } = {}) {
    const expiry = o.expiry ?? 'known';
    const lot = await f.call('POST', '/staff/relief-lots', f.sa, {
      client_uuid: randomUUID(),
      data: {
        warehouse_id: o.warehouse ?? f.w.id,
        item_id: f.i.id,
        lot_code: o.code ?? randomUUID(),
        expiry_kind: expiry,
        expires_on: expiry === 'known' ? (o.on === undefined ? '2027-06-30' : o.on) : null,
      },
    });
    assert.equal(lot.statusCode, 200, lot.body);
    const id = lot.json().id as string;
    const opened = await f.call('POST', `/staff/relief-lots/${id}/opening`, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      expected_item_version: f.i.version,
      fields: { quantity: '10', occurred_at: at(), source: 'Generated count sheet', reason: 'Generated opening' },
    });
    assert.equal(opened.statusCode, 200, opened.body);
    return id;
  }
  async function assign(person = 'sa') {
    const d = await f.call('GET', '/staff/relief-access-targets/' + person, f.sa);
    assert.equal(d.statusCode, 200, d.body);
    const r = await f.call('PUT', '/staff/relief-access/' + d.json().target.profile_id, f.sa, {
      expected_version: d.json().access.version,
      office_ids: [f.office.id],
      warehouse_ids: [f.w.id],
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  async function warehouse(data: Record<string, unknown> = {}) {
    const r = await f.call('POST', '/staff/relief-warehouses', f.sa, {
      client_uuid: randomUUID(),
      data: { ...f.warehouseData, name: 'Synthetic second warehouse', ...data },
    });
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as { id: string; version: number };
  }
  const set = (lot: string, quantity: string, direction = 'set_aside', version = 2, h: Record<string, string> = f.sa) =>
    f.call('POST', `/staff/relief-lots/${lot}/quarantine`, h, {
      client_uuid: randomUUID(),
      expected_version: version,
      quantity,
      reason: 'Generated wet sacks',
      direction,
    });
  const move = (
    lot: string,
    to: string,
    quantity: string,
    version = 2,
    extra: Record<string, unknown> = {},
    h: Record<string, string> = f.sa,
  ) =>
    f.call('POST', `/staff/relief-lots/${lot}/transfer`, h, {
      client_uuid: randomUUID(),
      expected_version: version,
      to_warehouse_id: to,
      quantity,
      ...extra,
    });
  const ledger = (warehouseId: string, lot?: string) =>
    f.call('GET', `/staff/relief-items/${f.i.id}/ledger?warehouse_id=${warehouseId}${lot ? '&lot_id=' + lot : ''}&limit=50`, f.sa);

  it('a receipt keeps its reference on the movement and the ledger; nothing is received into an archived warehouse', async () => {
    const lot = await batch({ expiry: 'not_applicable' });
    const receive = (reference?: string | null, version = 2) =>
      f.call('POST', `/staff/relief-lots/${lot}/receive`, f.sa, {
        client_uuid: randomUUID(),
        expected_version: version,
        expected_item_version: f.i.version,
        fields: { ...f.physical, occurred_at: at(), ...(reference === undefined ? {} : { reference }) },
      });
    const r = await receive('DR-2026-0042');
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().original.reference, 'DR-2026-0042');
    assert.equal((await receive(undefined, 3)).statusCode, 200, 'reference stays optional');
    assert.equal((await receive('x'.repeat(121), 4)).statusCode, 400);
    const rows = (await ledger(f.w.id, lot)).json().items as { kind: string; reference: string | null }[];
    assert.deepEqual(rows.map((m) => [m.kind, m.reference]).sort(), [
      ['stock_opening', null],
      ['stock_receive', null],
      ['stock_receive', 'DR-2026-0042'],
    ]);
    const unopened = await f.call('POST', '/staff/relief-lots', f.sa, {
      client_uuid: randomUUID(),
      data: { ...f.lotData, lot_code: randomUUID(), expiry_kind: 'not_applicable' },
    });
    const archived = await f.call('PATCH', '/staff/relief-warehouses/' + f.w.id, f.sa, {
      client_uuid: randomUUID(),
      expected_version: f.w.version,
      data: { ...f.warehouseData, active: false },
    });
    assert.equal(archived.statusCode, 200, archived.body);
    const before = await counts();
    const refused = await receive('DR-2026-0043', 4);
    assert.equal(refused.statusCode, 422);
    assert.equal(refused.json().error.code, 'RELIEF_STOCK_RECEIVE_UNSUPPORTED');
    assert.deepEqual(refused.json().error.details, { reason: 'REFERENCE_INACTIVE', inactive: 'warehouse' });
    const opening = await f.call('POST', `/staff/relief-lots/${unopened.json().id}/opening`, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      expected_item_version: f.i.version,
      fields: { quantity: '1', occurred_at: at(), source: 'Generated', reason: 'Generated' },
    });
    assert.equal(opening.json().error.code, 'RELIEF_STOCK_RECEIVE_UNSUPPORTED');
    assert.equal(opening.json().error.details.inactive, 'warehouse');
    assert.deepEqual(await counts(), before);
  });

  it('set aside and release move stock between available and quarantined; on hand stays; replay, ledger, audit and recovery', async () => {
    const lot = await batch();
    await assign();
    const before = await counts();
    const body = { client_uuid: randomUUID(), expected_version: 2, quantity: '3', reason: 'Generated wet sacks', direction: 'set_aside' };
    const r = await f.call('POST', `/staff/relief-lots/${lot}/quarantine`, f.sa, body);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().original.kind, 'stock_quarantine');
    assert.deepEqual(r.json().original.before, { on_hand: '10.000', reserved: '0.000', quarantined: '0.000' });
    assert.deepEqual(r.json().original.after, { on_hand: '10.000', reserved: '0.000', quarantined: '3.000' });
    assert.equal(r.json().current.balance.available, '7.000');
    assert.deepEqual(
      await counts(),
      [before[0]! + 1, before[1]! + 1, before[2]! + 1, before[3]!],
      'one movement, one command, one audit row',
    );
    const again = await f.call('POST', `/staff/relief-lots/${lot}/quarantine`, f.sa, body);
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual(again.json().original, r.json().original);
    const changed = await f.call('POST', `/staff/relief-lots/${lot}/quarantine`, f.sa, { ...body, quantity: '2' });
    assert.equal(changed.json().error.code, 'IDEMPOTENCY_CONFLICT');
    const tooMuch = await set(lot, '7.001', 'set_aside', 3);
    assert.equal(tooMuch.statusCode, 409);
    assert.equal(tooMuch.json().error.code, 'RELIEF_QUANTITY');
    assert.equal(tooMuch.json().error.details.available, '7.000');
    const overRelease = await set(lot, '3.5', 'release', 3);
    assert.equal(overRelease.json().error.code, 'RELIEF_QUANTITY');
    assert.equal(overRelease.json().error.details.quarantined, '3.000');
    const release = await set(lot, '1', 'release', 3);
    assert.equal(release.statusCode, 200, release.body);
    assert.equal(release.json().original.kind, 'stock_unquarantine');
    assert.equal(release.json().current.balance.quarantined, '2.000');
    assert.equal(release.json().current.balance.on_hand, '10.000');
    const rows = (await ledger(f.w.id, lot)).json().items as { kind: string; reason: string; quantity: string }[];
    assert.deepEqual(rows.map((m) => m.kind).sort(), ['stock_opening', 'stock_quarantine', 'stock_unquarantine']);
    assert(rows.filter((m) => m.kind !== 'stock_opening').every((m) => m.reason === 'Generated wet sacks'));
    const audit = await app.deps.store.repo(C.auditLog).find({ where: { action: 'relief.stock_quarantine', entity_id: lot }, limit: 5 });
    assert.equal(audit.length, 1);
    assert.deepEqual(audit[0]!.after, r.json().original);
    const recovered = await f.call('GET', '/staff/relief-stock-commands/' + body.client_uuid, f.sa);
    assert.equal(recovered.statusCode, 200, recovered.body);
    assert.deepEqual(recovered.json().original, r.json().original);
    const stale = await set(lot, '1', 'set_aside', 2);
    assert.equal(stale.statusCode, 409);
  });

  it('set aside checks its input and the batch, and needs Adjust stock with an explicit assignment', async () => {
    const lot = await batch();
    assert.equal((await set(lot, '1')).statusCode, 403, 'Super Admin too needs the explicit assignment');
    await assign();
    const uncounted = await f.call('POST', '/staff/relief-lots', f.sa, {
      client_uuid: randomUUID(),
      data: { ...f.lotData, lot_code: randomUUID() },
    });
    await assign('viewer');
    const tabs = (actions: string[]) => ({
      scope: 'lgu',
      tabs: { sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': actions } } },
    });
    await f.call('PUT', '/staff/users/viewer/grants', f.sa, tabs(['View', 'Receive stock']));
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const before = await counts();
    for (const b of [
      { quantity: '0', reason: 'x', direction: 'set_aside' },
      { quantity: '-1', reason: 'x', direction: 'set_aside' },
      { quantity: '1.0001', reason: 'x', direction: 'set_aside' },
      { quantity: '1', reason: '', direction: 'set_aside' },
      { quantity: '1', reason: 'x'.repeat(501), direction: 'set_aside' },
      { quantity: '1', reason: 'x', direction: 'throw_away' },
      { quantity: '1', direction: 'set_aside' },
    ]) {
      const r = await f.call('POST', `/staff/relief-lots/${lot}/quarantine`, f.sa, {
        client_uuid: randomUUID(),
        expected_version: 2,
        ...b,
      });
      assert.equal(r.statusCode, 400, JSON.stringify(b));
    }
    assert.equal((await set(uncounted.json().id, '1', 'set_aside', 1)).json().error.code, 'RELIEF_OPENING_UNKNOWN');
    assert.equal((await set(lot, '1', 'set_aside', 2, { ...f.sa, 'x-view-as': 'viewer' })).statusCode, 403);
    assert.equal((await set(lot, '1', 'set_aside', 2, f.citizen)).statusCode, 403);
    assert.equal((await set(lot, '1', 'set_aside', 2, viewer)).statusCode, 403);
    assert.deepEqual(await counts(), before);
    await f.call('PUT', '/staff/users/viewer/grants', f.sa, tabs(['View', 'Adjust stock']));
    const ok = await set(lot, '1', 'set_aside', 2, viewer);
    assert.equal(ok.statusCode, 200, ok.body);
    await app.deps.store.repo(C.reliefItems).update(f.i.id, { active: false }, f.i.version);
    const inactive = await set(lot, '1', 'release', 3);
    assert.equal(inactive.json().error.code, 'RELIEF_STOCK_QUARANTINE_UNSUPPORTED');
  });

  it('a transfer moves available stock into a new counted batch in another warehouse of the office, in one write', async () => {
    const lot = await batch({ code: 'SYN-LOT-1' });
    await assign();
    const other = await warehouse();
    const before = await counts();
    const body = {
      client_uuid: randomUUID(),
      expected_version: 2,
      to_warehouse_id: other.id,
      quantity: '4',
      reference: 'DR-7',
      reason: 'Generated nearer the evacuation centre',
    };
    const r = await f.call('POST', `/staff/relief-lots/${lot}/transfer`, f.sa, body);
    assert.equal(r.statusCode, 200, r.body);
    const { original, current, destination } = r.json();
    assert.equal(original.kind, 'stock_transfer');
    assert.equal(original.to.lot_created, true);
    assert.equal(current.balance.on_hand, '6.000');
    assert.equal(destination.balance.on_hand, '4.000');
    assert.equal(destination.warehouse.id, other.id);
    assert.equal(destination.lot_code, 'SYN-LOT-1');
    assert.equal(destination.expires_on, '2027-06-30');
    assert.equal(destination.opening.state, 'declared');
    assert.deepEqual(
      await counts(),
      [before[0]! + 3, before[1]! + 1, before[2]! + 1, before[3]! + 1],
      'zero opening and two movements, one command, one audit row, one new batch',
    );
    const out = (await ledger(f.w.id, lot)).json().items.find((m: { kind: string }) => m.kind === 'stock_transfer_out');
    assert.equal(out.transfer_id, original.transfer_id);
    assert.equal(out.reference, 'DR-7');
    assert.equal(out.counterpart_warehouse_id, other.id);
    assert.equal(out.counterpart_lot_id, destination.lot_id);
    const there = (await ledger(other.id)).json().items as {
      kind: string;
      transfer_id?: string;
      reference: string | null;
      quantity: string;
    }[];
    assert.deepEqual(there.map((m) => m.kind).sort(), ['stock_opening', 'stock_transfer_in']);
    assert.equal(there.find((m) => m.kind === 'stock_opening')!.quantity, '0.000');
    const into = there.find((m) => m.kind === 'stock_transfer_in')!;
    assert.equal(into.transfer_id, original.transfer_id);
    assert.equal(into.reference, 'DR-7');
    const audit = await app.deps.store.repo(C.auditLog).find({ where: { action: 'relief.stock_transfer', entity_id: lot }, limit: 5 });
    assert.equal(audit.length, 1);
    const settled = await counts();
    const again = await f.call('POST', `/staff/relief-lots/${lot}/transfer`, f.sa, body);
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual(again.json().original, original);
    assert.deepEqual(await counts(), settled);
    const recovered = await f.call('GET', '/staff/relief-stock-commands/' + body.client_uuid, f.sa);
    assert.equal(recovered.statusCode, 200, recovered.body);
    assert.equal(recovered.json().destination.lot_id, destination.lot_id);
    const second = await move(lot, other.id, '1', 3);
    assert.equal(second.statusCode, 200, second.body);
    assert.equal(second.json().original.to.lot_created, false);
    assert.equal(second.json().destination.balance.on_hand, '5.000');
    assert.equal(second.json().original.reference, null);
  });

  it('live test I35 (24 Dec 2026): a move from a page opened before another move is refused with VERSION_CONFLICT', async () => {
    const lot = await batch();
    await assign();
    const other = await warehouse();
    const first = await move(lot, other.id, '1', 2);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().current.lot_version, 3);
    const settled = await counts();
    // The second tab still holds version 2: nothing moves, and the answer names the versions.
    const stale = await move(lot, other.id, '1', 2);
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().error.code, 'VERSION_CONFLICT');
    assert.deepEqual(stale.json().error.details, { expected: 2, actual: 3, record: { type: 'stock_batch', id: lot.id } });
    assert.deepEqual(await counts(), settled, 'no movement, command, audit row or batch');
    const again = await move(lot, other.id, '1', 3);
    assert.equal(again.statusCode, 200, again.body);
    assert.equal(again.json().current.balance.on_hand, '8.000');
  });

  it('a transfer is refused, with nothing written, when the stock or the destination cannot take it', async () => {
    const lot = await batch();
    await assign();
    const other = await warehouse();
    const code = async (r: Promise<{ json(): { error: { code: string } }; statusCode: number }>) => {
      const res = await r;
      return [res.statusCode, res.json().error.code];
    };
    assert.deepEqual(await code(move(lot, f.w.id, '1')), [422, 'RELIEF_TRANSFER_SAME_WAREHOUSE']);
    assert.deepEqual(await code(move(lot, other.id, '10.001')), [409, 'RELIEF_QUANTITY']);
    assert.deepEqual(await code(move(lot, other.id, '0')), [400, 'RELIEF_QUANTITY']);
    assert.deepEqual(await code(move(lot, randomUUID(), '1')), [404, 'NOT_FOUND']);
    const offices = await app.deps.store.repo(C.offices).find({ limit: 10 });
    const elsewhere = await warehouse({ office_id: offices.find((o) => o.id !== f.office.id)!.id });
    assert.deepEqual(await code(move(lot, elsewhere.id, '1')), [409, 'RELIEF_TRANSFER_OTHER_OFFICE']);
    const closed = await warehouse({ active: false });
    assert.deepEqual(await code(move(lot, closed.id, '1')), [422, 'RELIEF_WAREHOUSE_INACTIVE']);
    for (const [o, expected] of [
      [{ expiry: 'unknown' as const }, 'RELIEF_TRANSFER_EXPIRY_UNKNOWN'],
      [{ on: '2026-10-23' }, 'RELIEF_TRANSFER_EXPIRED'],
    ] as const) {
      const id = await batch(o);
      assert.deepEqual(await code(move(id, other.id, '1')), [422, expected]);
    }
    const mismatch = await batch({ code: 'SYN-LOT-2' });
    await batch({ code: 'SYN-LOT-2', warehouse: other.id, on: '2027-01-31' });
    const uncountedCode = 'SYN-LOT-3',
      uncounted = await batch({ code: uncountedCode });
    const empty = await f.call('POST', '/staff/relief-lots', f.sa, {
      client_uuid: randomUUID(),
      data: { warehouse_id: other.id, item_id: f.i.id, lot_code: uncountedCode, expiry_kind: 'known', expires_on: '2027-06-30' },
    });
    const settled = await counts();
    assert.deepEqual(await code(move(mismatch, other.id, '1')), [409, 'RELIEF_TRANSFER_LOT_MISMATCH']);
    const r = await move(uncounted, other.id, '1');
    assert.equal(r.json().error.code, 'RELIEF_OPENING_UNKNOWN');
    assert.equal(r.json().error.details.lot_id, empty.json().id);
    assert.deepEqual(await counts(), settled);
    assert.equal((await move(lot, other.id, '1', 2, {}, { ...f.sa, 'x-view-as': 'viewer' })).statusCode, 403);
    assert.equal((await move(lot, other.id, '1', 2, { reference: 'x'.repeat(121) })).statusCode, 400);
    assert.equal((await move(lot, other.id, '1', 2, { reason: 'x'.repeat(501) })).statusCode, 400);
    assert.equal((await move(lot, other.id, '1', 2, { to_warehouse_id: 'nope' })).statusCode, 400);
    assert.equal((await counts())[0], settled[0]);
  });

  it('stock may leave an archived warehouse; the batch reports whether it can be moved', async () => {
    const lot = await batch();
    const unknown = await batch({ expiry: 'unknown' });
    await assign();
    const other = await warehouse();
    const view = async () =>
      (await f.call('GET', `/staff/relief-inventory?warehouse_id=${f.w.id}`, f.sa))
        .json()
        .items.find((l: { lot_id: string }) => l.lot_id === lot);
    assert.deepEqual((await view()).transfer, { allowed: true, reasons: [] });
    await app.deps.store.repo(C.reliefWarehouses).update(f.w.id, { active: false }, f.w.version);
    assert.deepEqual((await view()).transfer, { allowed: true, reasons: [] });
    assert.equal((await view()).adjust.allowed, false);
    const r = await move(lot, other.id, '10');
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json().current.transfer, { allowed: false, reasons: ['NOTHING_AVAILABLE'] });
    const lots = (await f.call('GET', `/staff/relief-inventory?warehouse_id=${f.w.id}`, f.sa)).json().items;
    assert.deepEqual(lots.find((l: { lot_id: string }) => l.lot_id === unknown).transfer.reasons, ['EXPIRY_UNKNOWN']);
    const context = (await f.call('GET', '/staff/relief-context', f.sa)).json().inventory;
    assert.equal(context.capabilities.transfer_stock, true);
    assert.equal(context.capabilities.quarantine_stock, true);
  });

  // Server items (25 Dec 2026): a batch made as "Expiry not known yet" refused the delivery it was made for.
  const receive = (lot: string, quantity: string, version = 2) =>
    f.call('POST', `/staff/relief-lots/${lot}/receive`, f.sa, {
      client_uuid: randomUUID(),
      expected_version: version,
      expected_item_version: f.i.version,
      fields: { ...f.physical, quantity, occurred_at: at() },
    });
  const expiry = (lot: string, version: number, extra: object = {}, h: Record<string, string> = f.sa) =>
    f.call('POST', `/staff/relief-lots/${lot}/expiry`, h, {
      client_uuid: randomUUID(),
      expected_version: version,
      expiry_kind: 'known',
      expires_on: '2027-06-30',
      reason: 'Generated check of the packs',
      ...extra,
    });

  it('stock is received into a batch whose expiry is not known yet, and none of it moves until the expiry is recorded', async () => {
    const lot = await batch({ expiry: 'unknown' });
    await assign();
    const other = await warehouse();
    const r = await receive(lot, '4.500');
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().current.balance.on_hand, '14.500');
    assert.equal(r.json().current.expiry_kind, 'unknown');
    assert.deepEqual(r.json().current.receive, { allowed: true, reasons: [] });
    assert.deepEqual(r.json().current.transfer.reasons, ['EXPIRY_UNKNOWN']);
    assert.deepEqual(r.json().current.record_expiry, { allowed: true, reasons: [] });
    assert.equal((await move(lot, other.id, '1', 3)).json().error.code, 'RELIEF_TRANSFER_EXPIRY_UNKNOWN');

    const before = await counts();
    const body = { client_uuid: randomUUID() };
    const saved = await expiry(lot, 3, body);
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().original.kind, 'stock_expiry');
    assert.equal(saved.json().current.expires_on, '2027-06-30');
    assert.equal(saved.json().current.balance.on_hand, '14.500', 'no quantity moves');
    assert.deepEqual(saved.json().current.transfer, { allowed: true, reasons: [] });
    assert.deepEqual(saved.json().current.record_expiry.reasons, ['EXPIRY_ALREADY_RECORDED']);
    assert.deepEqual(await counts(), [before[0], before[1] + 1, before[2] + 1, before[3]], 'one command and one audit row, no movement');
    const [audit] = await app.deps.store.repo(C.auditLog).find({ where: { action: 'relief.stock_expiry', entity_id: lot } });
    assert.deepEqual(audit!.before, { expiry_kind: 'unknown', expires_on: null });
    assert.equal((audit!.after as { reason: string }).reason, 'Generated check of the packs');

    // The same request again answers the first result; a recorded expiry is never changed.
    const again = await expiry(lot, 3, body);
    assert.deepEqual(again.json().original, saved.json().original);
    const own = await f.call('GET', '/staff/relief-stock-commands/' + body.client_uuid, f.sa);
    assert.deepEqual(own.json().original, saved.json().original);
    const changed = await expiry(lot, 4, { expires_on: '2028-06-30' });
    assert.equal(changed.statusCode, 409);
    assert.equal(changed.json().error.code, 'RELIEF_EXPIRY_ALREADY_RECORDED');
    assert.equal((await move(lot, other.id, '1', 4)).statusCode, 200);
  });

  it('recording an expiry needs the right details, version, action and warehouse; a past date leaves the batch expired', async () => {
    const lot = await batch({ expiry: 'unknown' });
    assert.equal((await expiry(lot, 2)).json().error.code, 'RELIEF_WAREHOUSE_OUT_OF_SCOPE', 'needs its own warehouse assignment');
    await assign();
    assert.equal((await expiry(lot, 2, { expires_on: null })).json().error.code, 'RELIEF_EXPIRY_REQUIRED');
    assert.equal((await expiry(lot, 2, { expiry_kind: 'not_applicable' })).json().error.code, 'RELIEF_EXPIRY_REQUIRED');
    assert.equal((await expiry(lot, 2, { expiry_kind: 'unknown', expires_on: null })).statusCode, 400);
    assert.equal((await expiry(lot, 2, { reason: ' ' })).statusCode, 400);
    assert.equal((await expiry(lot, 1)).json().error.code, 'VERSION_CONFLICT');
    assert.equal((await expiry(lot, 2, {}, { ...f.sa, 'x-view-as': 'viewer' })).statusCode, 403);
    assert.equal((await expiry(lot, 2, {}, bearer(await signIn(app, 'viewer@milagros-admin.test')))).statusCode, 403);
    const past = await expiry(lot, 2, { expires_on: '2026-10-23' });
    assert.equal(past.statusCode, 200, past.body);
    assert.deepEqual(past.json().current.transfer.reasons, ['EXPIRED']);
    const refused = await receive(lot, '1', 3);
    assert.equal(refused.statusCode, 422);
    assert.deepEqual(refused.json().error.details, { reason: 'EXPIRED' });
  });

  it('a batch is expired from midnight in Milagros, not from 8 AM', async () => {
    const lot = await batch({ on: '2026-10-24' });
    await assign();
    const reasonsAt = async (time: string) => {
      (app.deps.clock as ManualClock).set(time);
      const sa = bearer(await signIn(app, staff('sa')));
      return (await f.call('GET', `/staff/relief-lots/${lot}/balance`, sa)).json().inventory.transfer.reasons;
    };
    assert.deepEqual(await reasonsAt('2026-10-24T15:59:00Z'), []);
    assert.deepEqual(await reasonsAt('2026-10-24T16:01:00Z'), ['EXPIRED']);
  });
});
