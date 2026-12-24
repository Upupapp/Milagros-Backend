import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { reliefFixture } from '../relief-fixtures.ts';

// Catalogue reference edits: same action and office scope as create, exact version, one audit row per change and the
// conservative in-use rule (pending an owner/LGU decision, Q-26/Q-13). All data is synthetic.
describe('relief catalogue edits, scoped office names and cycle list', () => {
  let app: FastifyInstance;
  let f: Awaited<ReturnType<typeof reliefFixture>>;
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-16T00:00:00Z') });
    f = await reliefFixture(app);
  });
  afterEach(() => app.close());
  const strip = (row: Record<string, unknown>) => {
    const { id: _i, version: _v, created_at: _c, updated_at: _u, ...data } = row;
    return data;
  };
  const edit = (
    path: string,
    row: Record<string, unknown>,
    patch: Record<string, unknown>,
    headers: Record<string, string> = f.sa,
    expected = row.version as number,
  ) => f.call('PATCH', path, headers, { client_uuid: randomUUID(), expected_version: expected, data: { ...strip(row), ...patch } });
  async function staff(actions: string[], offices: string[], warehouses: string[] = []) {
    const g = await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': actions } } },
    });
    assert.equal(g.statusCode, 200, g.body);
    const t = await f.call('GET', '/staff/relief-access-targets/viewer', f.sa);
    assert.equal(t.statusCode, 200, t.body);
    const a = await f.call('PUT', '/staff/relief-access/' + t.json().target.profile_id, f.sa, {
      expected_version: t.json().access.version,
      office_ids: offices,
      warehouse_ids: warehouses,
    });
    assert.equal(a.statusCode, 200, a.body);
    return bearer(await signIn(app, 'viewer@milagros-admin.test'));
  }
  const otherOffice = async () => {
    const o = (await app.deps.store.repo(C.offices).find({ limit: 10 })).find((x) => x.id !== f.office.id);
    assert(o, 'needs a second seeded office');
    return o;
  };

  it('assigned catalogue staff edit each reference; version bumps, one audit row, exact retry is a no-op', async () => {
    const viewer = await staff(['View', 'Manage relief catalogue'], [f.office.id], [f.w.id]);
    for (const [kind, row, patch] of [
      ['warehouses', f.w, { name: 'Synthetic renamed warehouse', active: false }],
      ['items', f.i, { name: 'Synthetic renamed item', low_buffer: '0.250' }],
      ['cycles', f.c, { name: 'Synthetic renamed cycle', closes_at: new Date(Date.parse(f.cycleData.closes_at) - 60000).toISOString() }],
    ] as const) {
      const path = `/staff/relief-${kind}/${row.id}`,
        audits = await app.deps.store.repo(C.auditLog).count();
      const body = { client_uuid: randomUUID(), expected_version: row.version, data: { ...strip(row), ...patch } };
      const r = await f.call('PATCH', path, viewer, body);
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(r.json().version, row.version + 1);
      for (const [k, v] of Object.entries(patch)) assert.equal(r.json()[k], v);
      assert.deepEqual((await f.call('GET', path, viewer)).json(), r.json());
      assert.equal(await app.deps.store.repo(C.auditLog).count(), audits + 1);
      const audit = await app.deps.store
        .repo(C.auditLog)
        .findOne({ action: `relief.${kind.slice(0, -1)}_reference_edit`, entity_id: row.id });
      assert(audit);
      assert.equal(audit.actor_person_id, 'viewer');
      assert.deepEqual(audit.after, { version: row.version + 1, fields: Object.keys(patch).sort() });
      const retry = await f.call('PATCH', path, viewer, body);
      assert.equal(retry.statusCode, 200, retry.body);
      assert.equal(retry.json().version, row.version + 1);
      assert.equal(await app.deps.store.repo(C.auditLog).count(), audits + 1, 'exact retry leaves no audit row');
      const reused = await f.call('PATCH', path, viewer, { ...body, data: { ...body.data, name: 'Synthetic other' } });
      assert.equal(reused.statusCode, 409);
      assert.equal(reused.json().error.code, 'IDEMPOTENCY_CONFLICT');
      const same = await f.call('PATCH', path, viewer, { client_uuid: randomUUID(), expected_version: row.version + 1, data: body.data });
      assert.equal(same.statusCode, 200);
      assert.equal(same.json().version, row.version + 1);
      assert.equal(await app.deps.store.repo(C.auditLog).count(), audits + 1, 'unchanged data leaves no audit row');
    }
  });
  it('a stale version is 409 VERSION_CONFLICT and changes nothing', async () => {
    for (const [kind, row] of [
      ['warehouses', f.w],
      ['items', f.i],
      ['cycles', f.c],
    ] as const) {
      const path = `/staff/relief-${kind}/${row.id}`;
      assert.equal((await edit(path, row, { name: 'Synthetic first' })).statusCode, 200);
      const stale = await edit(path, row, { name: 'Synthetic second' });
      assert.equal(stale.statusCode, 409, stale.body);
      assert.equal(stale.json().error.code, 'VERSION_CONFLICT');
      assert.equal((await f.call('GET', path, f.sa)).json().name, 'Synthetic first');
    }
  });
  it('out-of-scope office and missing action are refused before any write', async () => {
    const other = await otherOffice();
    const foreign = await app.deps.store.repo(C.reliefItems).insert({ ...f.itemData, office_id: other.id, name: 'Synthetic foreign item' });
    const scoped = await staff(['View', 'Manage relief catalogue'], [f.office.id], [f.w.id]);
    const moved = await edit('/staff/relief-items/' + f.i.id, f.i, { office_id: other.id }, scoped);
    assert.equal(moved.statusCode, 403, moved.body);
    assert.equal(moved.json().error.code, 'RELIEF_OFFICE_OUT_OF_SCOPE');
    const outside = await edit('/staff/relief-items/' + foreign.id, foreign, { name: 'Synthetic attempt' }, scoped);
    assert.equal(outside.statusCode, 403);
    assert.equal(outside.json().error.code, 'RELIEF_OFFICE_OUT_OF_SCOPE');
    const cycle = await edit('/staff/relief-cycles/' + f.c.id, f.c, { office_id: other.id }, scoped);
    assert.equal(cycle.statusCode, 403);
    const viewOnly = await staff(['View'], [f.office.id], [f.w.id]),
      audited = await app.deps.store.repo(C.auditLog).count();
    for (const [kind, row] of [
      ['warehouses', f.w],
      ['items', f.i],
      ['cycles', f.c],
    ] as const) {
      const r = await edit(`/staff/relief-${kind}/${row.id}`, row, { name: 'Synthetic attempt' }, viewOnly);
      assert.equal(r.statusCode, 403, r.body);
      assert.equal(r.json().error.code, 'MISSING_ACTION');
    }
    assert.equal(await app.deps.store.repo(C.auditLog).count(), audited, 'refused edits leave no audit row');
    assert.equal((await app.deps.store.repo(C.reliefWarehouses).require(f.w.id)).version, f.w.version);
    assert.equal((await app.deps.store.repo(C.reliefItems).require(f.i.id)).version, f.i.version);
    assert.equal((await app.deps.store.repo(C.reliefCycles).require(f.c.id)).version, f.c.version);
    assert.equal((await edit('/staff/relief-items/' + f.i.id, f.i, { name: 'x' }, {})).statusCode, 401);
    assert.equal((await edit('/staff/relief-items/' + f.i.id, f.i, { name: 'x' }, f.citizen)).statusCode, 403);
  });
  it('in-use references keep unit, decimal places and office (item), office (warehouse), office and code (cycle)', async () => {
    // The fixture item already has a stock batch (lot) in the fixture warehouse.
    for (const patch of [{ unit_code: 'synthetic_box' }, { precision: 2, low_buffer: '0.12' }, { office_id: (await otherOffice()).id }]) {
      const r = await edit('/staff/relief-items/' + f.i.id, f.i, patch);
      assert.equal(r.statusCode, 409, r.body);
      assert.equal(r.json().error.code, 'RELIEF_ITEM_IN_USE');
      assert.deepEqual(
        r.json().error.details.fields,
        Object.keys(patch).filter((k) => k !== 'low_buffer'),
      );
      assert.ok(r.json().error.details.referenced_by.includes('stock_batches'));
    }
    const renamed = await edit('/staff/relief-items/' + f.i.id, f.i, { name: 'Synthetic in-use rename', active: false });
    assert.equal(renamed.statusCode, 200, renamed.body);
    const fresh = await f.call('POST', '/staff/relief-items', f.sa, { client_uuid: randomUUID(), data: f.itemData });
    assert.equal(fresh.statusCode, 200);
    const unit = await edit('/staff/relief-items/' + fresh.json().id, fresh.json(), {
      unit_code: 'synthetic_box',
      precision: 0,
      low_buffer: '1',
    });
    assert.equal(unit.statusCode, 200, unit.body);
    assert.equal(unit.json().unit_code, 'synthetic_box');
    const other = await otherOffice();
    const w = await edit('/staff/relief-warehouses/' + f.w.id, f.w, { office_id: other.id });
    assert.equal(w.statusCode, 409, w.body);
    assert.equal(w.json().error.code, 'RELIEF_WAREHOUSE_IN_USE');
    assert.equal((await edit('/staff/relief-warehouses/' + f.w.id, f.w, { name: 'Synthetic renamed warehouse' })).statusCode, 200);
    const unusedCycle = await edit('/staff/relief-cycles/' + f.c.id, f.c, { code: 'SYNTHETIC-' + randomUUID() });
    assert.equal(unusedCycle.statusCode, 200, unusedCycle.body);
    await f.draft();
    const c = unusedCycle.json();
    for (const patch of [{ code: 'SYNTHETIC-' + randomUUID() }, { office_id: other.id }]) {
      const r = await edit('/staff/relief-cycles/' + c.id, c, patch);
      assert.equal(r.statusCode, 409, r.body);
      assert.equal(r.json().error.code, 'RELIEF_CYCLE_IN_USE');
      assert.deepEqual(r.json().error.details.referenced_by, ['relief_requests']);
    }
    assert.equal((await edit('/staff/relief-cycles/' + c.id, c, { name: 'Synthetic in-use cycle rename' })).statusCode, 200);
    const second = await f.call('POST', '/staff/relief-cycles', f.sa, {
      client_uuid: randomUUID(),
      data: { ...f.cycleData, code: 'SYNTHETIC-SECOND' },
    });
    assert.equal(second.statusCode, 200);
    const clash = await edit('/staff/relief-cycles/' + second.json().id, second.json(), { code: c.code });
    assert.equal(clash.statusCode, 409);
    assert.equal(clash.json().error.code, 'RELIEF_CYCLE_CODE_EXISTS');
  });
  it('edge test X3 (25 Dec 2026): starting an operation again after a lost answer gets the one it made, not a second one', async () => {
    const body = { client_uuid: randomUUID(), data: { ...f.cycleData, code: 'SYNTHETIC-RETRY' } };
    const post = (b: object) => f.call('POST', '/staff/relief-cycles', f.sa, b);
    const made = await post(body);
    assert.equal(made.statusCode, 200, made.body);
    assert.equal(made.json().id, body.client_uuid);
    const rows = await app.deps.store.repo(C.reliefCycles).count(),
      audits = await app.deps.store.repo(C.auditLog).count();
    const again = await post(body);
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual(again.json(), made.json());
    // Changed since: the retry answers with the operation as it is now, so its version can be used for the next step.
    const renamed = await edit('/staff/relief-cycles/' + body.client_uuid, made.json(), { name: 'Synthetic renamed operation' });
    assert.equal(renamed.statusCode, 200, renamed.body);
    assert.deepEqual((await post(body)).json(), renamed.json());
    const other = await post({ ...body, data: { ...body.data, name: 'Synthetic other operation' } });
    assert.equal(other.statusCode, 409, other.body);
    assert.equal(other.json().error.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(await app.deps.store.repo(C.reliefCycles).count(), rows, 'no second operation');
    assert.equal(await app.deps.store.repo(C.auditLog).count(), audits + 1, 'only the rename is logged');
  });
  it('edits apply the create validation', async () => {
    assert.equal(
      (await edit('/staff/relief-cycles/' + f.c.id, f.c, { closes_at: f.cycleData.opens_at })).json().error.code,
      'RELIEF_CYCLE_WINDOW',
    );
    assert.equal(
      (
        await edit('/staff/relief-items/' + f.i.id, f.i, { provenance: { ...f.itemData.provenance, expires_at: '2020-01-01T00:00:00Z' } })
      ).json().error.code,
      'RELIEF_SOURCE_NOT_CURRENT',
    );
    assert.equal((await edit('/staff/relief-items/' + f.i.id, f.i, { unknown: true })).statusCode, 400);
    assert.equal(
      (await f.call('PATCH', '/staff/relief-items/' + f.i.id, f.sa, { client_uuid: randomUUID(), data: f.itemData })).statusCode,
      400,
      'expected_version is required',
    );
    assert.equal((await edit('/staff/relief-items/' + randomUUID(), f.i, {})).statusCode, 404);
  });
  it('relief context names only the caller relief offices; Super Admin sees every office', async () => {
    const all = await app.deps.store.repo(C.offices).count();
    const sa = await f.call('GET', '/staff/relief-context', f.sa);
    assert.equal(sa.statusCode, 200, sa.body);
    assert.equal(sa.json().offices.length, all);
    assert.equal(sa.json().office_ids, null);
    const viewer = await staff(['View'], [f.office.id], [f.w.id]);
    const r = await f.call('GET', '/staff/relief-context', viewer);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json().offices, [{ id: f.office.id, name: f.office.name }]);
    const none = await staff(['View'], []);
    assert.deepEqual((await f.call('GET', '/staff/relief-context', none)).json().offices, []);
  });
  it('cycle list is paged and limited to the caller relief offices', async () => {
    const other = await otherOffice();
    await app.deps.store.repo(C.reliefCycles).insert({ ...f.cycleData, code: 'SYNTHETIC-FOREIGN', office_id: other.id });
    await f.call('POST', '/staff/relief-cycles', f.sa, { client_uuid: randomUUID(), data: { ...f.cycleData, code: 'SYNTHETIC-TWO' } });
    const viewer = await staff(['View'], [f.office.id]);
    const first = await f.call('GET', '/staff/relief-cycles?limit=1', viewer);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().items.length, 1);
    assert.ok(first.json().next_cursor);
    const rest = await f.call('GET', '/staff/relief-cycles?limit=1&cursor=' + encodeURIComponent(first.json().next_cursor), viewer);
    assert.equal(rest.statusCode, 200, rest.body);
    const seen = [...first.json().items, ...rest.json().items];
    assert.equal(rest.json().next_cursor, null);
    assert.equal(seen.length, 2);
    for (const c of seen) assert.equal(c.office_id, f.office.id);
    assert.equal((await f.call('GET', '/staff/relief-cycles?office_id=' + f.office.id, viewer)).json().items.length, 2);
    const denied = await f.call('GET', '/staff/relief-cycles?office_id=' + other.id, viewer);
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.json().error.code, 'RELIEF_OFFICE_OUT_OF_SCOPE');
    const sa = await f.call('GET', '/staff/relief-cycles?office_id=' + other.id, f.sa);
    assert.equal(sa.json().items.length, 1);
    assert.equal((await f.call('GET', '/staff/relief-cycles', f.citizen)).statusCode, 403);
  });
  it('a warehouse create whose reply was lost is confirmed by read-back and resend; other offices and stock use stay refused', async () => {
    const staffToken = await staff(['View', 'Manage relief catalogue'], [f.office.id]);
    const body = { client_uuid: randomUUID(), data: { ...f.warehouseData, name: 'Synthetic lost-reply warehouse' } };
    const created = await f.call('POST', '/staff/relief-warehouses', staffToken, body);
    assert.equal(created.statusCode, 200, created.body); // reply dropped by the client
    const path = '/staff/relief-warehouses/' + body.client_uuid,
      read = await f.call('GET', path, staffToken);
    assert.equal(read.statusCode, 200, read.body);
    assert.deepEqual(read.json(), created.json());
    const rows = await app.deps.store.repo(C.reliefWarehouses).count(),
      audits = await app.deps.store.repo(C.auditLog).count();
    const resend = await f.call('POST', '/staff/relief-warehouses', staffToken, body);
    assert.equal(resend.statusCode, 200, resend.body);
    assert.deepEqual(resend.json(), created.json());
    assert.equal(await app.deps.store.repo(C.reliefWarehouses).count(), rows, 'resend creates no duplicate');
    assert.equal(await app.deps.store.repo(C.auditLog).count(), audits, 'resend leaves no audit row');
    const changed = await f.call('POST', '/staff/relief-warehouses', staffToken, {
      ...body,
      data: { ...body.data, name: 'Synthetic different name' },
    });
    assert.equal(changed.statusCode, 409, changed.body);
    assert.equal(changed.json().error.code, 'RELIEF_REFERENCE_EXISTS');
    assert.deepEqual(changed.json().error.details.current, created.json());
    const renamed = await edit(path, created.json(), { name: 'Synthetic confirmed and renamed' }, staffToken);
    assert.equal(renamed.statusCode, 200, renamed.body);
    const later = await f.call('POST', '/staff/relief-warehouses', staffToken, body);
    assert.equal(later.statusCode, 409, 'a resend after an edit is a conflict to compare');
    assert.equal(later.json().error.details.current.version, 2);
    const lot = await f.call('POST', '/staff/relief-lots', staffToken, {
      client_uuid: randomUUID(),
      data: { ...f.lotData, warehouse_id: body.client_uuid, lot_code: randomUUID() },
    });
    assert.equal(lot.statusCode, 403, lot.body);
    assert.equal(lot.json().error.code, 'RELIEF_WAREHOUSE_OUT_OF_SCOPE', 'stock use still needs the warehouse assignment');
    const other = await otherOffice(),
      foreign = await app.deps.store
        .repo(C.reliefWarehouses)
        .insert({ ...f.warehouseData, office_id: other.id, name: 'Synthetic other-office warehouse' });
    const denied = await f.call('GET', '/staff/relief-warehouses/' + foreign.id, staffToken);
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.json().error.code, 'RELIEF_OFFICE_OUT_OF_SCOPE');
    const probe = await f.call('POST', '/staff/relief-warehouses', staffToken, { client_uuid: foreign.id, data: f.warehouseData });
    assert.equal(probe.statusCode, 403, 'a resend cannot read another office');
    assert.equal(probe.body.includes('other-office'), false);
    const viewOnly = await staff(['View'], [f.office.id]);
    const noAction = await f.call('GET', path, viewOnly);
    assert.equal(noAction.statusCode, 403);
    assert.equal(noAction.json().error.code, 'RELIEF_WAREHOUSE_OUT_OF_SCOPE');
  });
  // 21 Dec 2026 (relief redesign, stage B): optional warehouse address and description, item category.
  it('warehouse address and description and item category: null when not set, set, kept when left out, cleared with null', async () => {
    assert.deepEqual([f.w.address, f.w.description, f.i.category], [null, null, null]);
    const made = await f.call('POST', '/staff/relief-warehouses', f.sa, {
      client_uuid: randomUUID(),
      data: { ...f.warehouseData, name: 'Synthetic store room', address: '  Synthetic Purok 3  ', description: 'Two rooms, raised floor' },
    });
    assert.equal(made.statusCode, 200, made.body);
    assert.equal(made.json().address, 'Synthetic Purok 3');
    const path = '/staff/relief-warehouses/' + made.json().id;
    assert.deepEqual((await f.call('GET', path, f.sa)).json(), made.json());
    const { address: _a, description: _d, ...legacy } = strip(made.json());
    const renamed = await f.call('PATCH', path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      data: { ...legacy, name: 'Synthetic store room A' },
    });
    assert.equal(renamed.statusCode, 200, renamed.body);
    assert.deepEqual([renamed.json().address, renamed.json().description], ['Synthetic Purok 3', 'Two rooms, raised floor']);
    const cleared = await edit(path, renamed.json(), { address: null });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.equal(cleared.json().address, null);
    assert.equal(cleared.json().description, 'Two rooms, raised floor');
    const audits = await app.deps.store.repo(C.auditLog).count();
    const unset = await edit('/staff/relief-warehouses/' + f.w.id, f.w, { address: null, description: null });
    assert.equal(unset.json().version, f.w.version, 'null on a warehouse without them is no change');
    assert.equal(await app.deps.store.repo(C.auditLog).count(), audits);
    for (const bad of [{ address: 'x'.repeat(301) }, { description: 'x'.repeat(1001) }, { address: '   ' }])
      assert.equal((await edit(path, cleared.json(), bad)).statusCode, 400, JSON.stringify(bad).slice(0, 40));
    const item = await f.call('POST', '/staff/relief-items', f.sa, {
      client_uuid: randomUUID(),
      data: { ...f.itemData, name: 'Synthetic rice', category: 'food' },
    });
    assert.equal(item.statusCode, 200, item.body);
    assert.equal(item.json().category, 'food');
    const water = await edit('/staff/relief-items/' + item.json().id, item.json(), { category: 'water' });
    assert.equal(water.json().category, 'water');
    assert.equal((await edit('/staff/relief-items/' + item.json().id, water.json(), { category: 'toys' })).statusCode, 400);
    const context = (await f.call('GET', '/staff/relief-context', f.sa)).json().inventory;
    const listed = context.warehouses.find((w: { id: string }) => w.id === made.json().id);
    assert.deepEqual([listed.active, listed.address, listed.description], [true, null, 'Two rooms, raised floor']);
    assert.equal(context.items.find((i: { id: string }) => i.id === item.json().id).category, 'water');
  });
  it('relief operations read a status worked out on read, and take the barangays they serve', async () => {
    const clock = app.deps.clock as ManualClock;
    assert.equal(f.c.status, 'open');
    assert.deepEqual(f.c.barangay_ids, []);
    const barangays = (await app.deps.store.repo(C.barangays).find({ limit: 3 })).map((b) => b.id);
    const create = (data: Record<string, unknown>) =>
      f.call('POST', '/staff/relief-cycles', f.sa, { client_uuid: randomUUID(), data: { ...f.cycleData, code: randomUUID(), ...data } });
    const later = await create({
      opens_at: new Date(clock.now().getTime() + 600000).toISOString(),
      barangay_ids: [barangays[0], barangays[1]],
    });
    assert.equal(later.statusCode, 200, later.body);
    assert.equal(later.json().status, 'scheduled');
    assert.deepEqual(later.json().barangay_ids, [barangays[0], barangays[1]]);
    const stored = await app.deps.store.repo(C.reliefCycles).require(later.json().id);
    assert.equal('status' in stored, false, 'status is never stored');
    for (const ids of [[barangays[0], barangays[0]], [randomUUID()], Array.from({ length: 62 }, () => randomUUID()), ['nope']]) {
      const r = await create({ barangay_ids: ids });
      assert.equal(r.statusCode, 400, r.body);
      assert.equal(r.json().error.code, 'VALIDATION_FAILED');
    }
    const path = '/staff/relief-cycles/' + later.json().id;
    const renamed = await edit(path, later.json(), { name: 'Synthetic renamed operation' });
    assert.equal(renamed.statusCode, 200, renamed.body);
    assert.deepEqual(renamed.json().barangay_ids, [barangays[0], barangays[1]], 'sending back what was read keeps it');
    const { barangay_ids: _b, status: _s, ...legacy } = strip(renamed.json());
    const kept = await f.call('PATCH', path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: renamed.json().version,
      data: { ...legacy, name: 'Synthetic legacy edit' },
    });
    assert.deepEqual(kept.json().barangay_ids, [barangays[0], barangays[1]], 'left out, it stays');
    const narrowed = await edit(path, kept.json(), { barangay_ids: [barangays[2]] });
    assert.deepEqual(narrowed.json().barangay_ids, [barangays[2]]);
    assert.equal((await edit(path, narrowed.json(), { barangay_ids: [barangays[2], barangays[2]] })).statusCode, 400);
    const closed = await f.call('POST', `/staff/relief-cycles/${f.c.id}/close`, f.sa, {
      client_uuid: randomUUID(),
      expected_version: f.c.version,
      reason: 'Synthetic operation finished',
    });
    assert.equal(closed.statusCode, 200, closed.body);
    assert.equal(closed.json().status, 'closed');
    clock.advance(3600000 + 1000);
    const list = (await f.call('GET', '/staff/relief-cycles?limit=50', f.sa)).json().items as { status: string; barangay_ids: string[] }[];
    assert(list.length && list.every((c) => ['scheduled', 'open', 'closed'].includes(c.status) && Array.isArray(c.barangay_ids)));
    assert.equal((await f.call('GET', path, f.sa)).json().status, 'closed', 'past its closing time');
    assert.equal((await f.call('GET', '/staff/relief-cycles/' + f.c.id, f.sa)).json().status, 'closed');
  });
});
