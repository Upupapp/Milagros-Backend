// Dashboards DB-12: damage assessments submitted, low-stock lots (test_only) and relief releases, each under its own sub.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';
import { damageFixture } from '../damage-fixtures.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { manilaDate } from '../../src/lib/time.ts';

describe('Dashboards: Sakuna summary counts (DB-12)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  beforeEach(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  afterEach(() => app.close());
  const get = async (path: string, h: H, status = 200) => {
    const r = await call('GET', path, h);
    assert.equal(r.statusCode, status, r.body);
    return r.json();
  };

  it('damage: only submitted or validated assessments, by the barangay of the submission in range', async () => {
    const draft = await damageFixture(app, sa, 'draft');
    const sub = await damageFixture(app, sa, 'submitted');
    const today = manilaDate(app.deps.clock.now());
    const body = await get(`/staff/sakuna-analytics/summary?from=${today}&to=${today}&compare=previous`, sa);
    assert.equal(body.contract, 'sakuna-analytics-summary-v1');
    assert.equal(body.damage.status, 'available', JSON.stringify(body.damage));
    assert.equal(body.damage.data.assessments_submitted, 1, 'the draft is not counted');
    assert.equal(body.damage.data.barangays_assessed, 1);
    assert.deepEqual(
      body.damage.data.by_barangay.map((b: { barangay: string }) => b.barangay),
      [sub.barangay.name],
    );
    assert.equal(body.damage.data.barangays_in_scope, await app.deps.store.repo(C.barangays).count({}));
    void draft;
    // Equals the assessment list in the submitted states.
    const list = await get('/staff/damage-assessments?limit=100', sa);
    assert.equal(
      list.items.filter((a: { status: string }) => ['submitted', 'validated'].includes(a.status)).length,
      body.damage.data.assessments_submitted,
    );
    assert.equal(body.compare.blocks.damage.data.assessments_submitted, 0, 'nothing was submitted the day before');
    // Out of range: none.
    const old = await get('/staff/sakuna-analytics/summary?from=2020-01-01&to=2020-01-31', sa);
    assert.equal(old.damage.data.assessments_submitted, 0);
  });

  it('stock and relief: low-stock lots equal the inventory list, releases are counted, both test_only; per-sub denial', async () => {
    const f = await physicalFixture(app);
    const a = await f.approved();
    await f.reserve(a.id);
    await f.release(a.id);
    // Raise the item's low-stock line above what is left (3.750 of 5.000) so the lot reads low.
    await app.deps.store.repo(C.reliefItems).update(f.item.id, { low_buffer: '4.000' });
    const body = await get('/staff/sakuna-analytics/summary', sa);
    assert.equal(body.stock.data.authority, 'test_only');
    assert.ok(body.test_data_reasons.includes('TEST_STOCK'));
    const inventory = await get(`/staff/relief-inventory?warehouse_id=${f.warehouse.id}&limit=50`, sa);
    const mine = body.stock.data.items_low.filter((l: { warehouse_id: string }) => l.warehouse_id === f.warehouse.id);
    assert.equal(
      mine.length,
      inventory.items.filter((l: { balance: { low_stock: boolean | null } }) => l.balance.low_stock === true).length,
    );
    assert.equal(mine[0].lot_id, f.lot.id);
    assert.equal(mine[0].available, '3.750');
    assert.equal(mine[0].line, '4.000');
    assert.equal(body.relief.data.releases_in_range, await app.deps.store.repo(C.reliefStockMovements).count({ kind: 'stock_release' }));
    assert.ok(body.relief.data.releases_in_range >= 1);
    assert.equal(body.relief.data.by_warehouse.find((w: { warehouse_id: string }) => w.warehouse_id === f.warehouse.id).releases, 1);
    // The relief reviewer (viewer) holds Relief & logistics only: damage is denied, never 0.
    const reviewer = await get('/staff/sakuna-analytics/summary', f.reviewer);
    assert.equal(reviewer.damage.status, 'denied');
    assert.equal(reviewer.damage.data, null);
    assert.equal(reviewer.relief.status, 'available');
    assert.equal(reviewer.relief.data.releases_in_range, 1);
  });

  it('gates: no sub is 403; View without an office is denied with the reason', async () => {
    assert.equal((await call('GET', '/staff/sakuna-analytics/summary', bearer(await signIn(app, staff('editor1'))))).statusCode, 403);
    await call('PUT', '/staff/users/viewer/grants', sa, {
      scope: 'lgu',
      tabs: {
        sakuna: {
          subs: ['damage-and-needs', 'relief-and-logistics'],
          items: { 'Damage & needs': ['View'], 'Relief & logistics': ['View'] },
        },
      },
    });
    const v = await get('/staff/sakuna-analytics/summary', bearer(await signIn(app, staff('viewer'))));
    assert.deepEqual(v.damage.reasons, ['DAMAGE_OFFICE_UNASSIGNED']);
    assert.deepEqual(v.relief.reasons, ['RELIEF_OFFICE_UNASSIGNED']);
    assert.deepEqual(v.stock.reasons, ['RELIEF_OFFICE_UNASSIGNED']);
    assert.equal((await call('GET', '/staff/sakuna-analytics/summary?from=2026-02-31', sa)).statusCode, 400);
  });

  it('BE-27: the MDRRMO head (Reports & executive and, since 21 Nov 2026, Damage & needs; no Relief) is answered; relief and stock read as denied', async () => {
    const head = bearer(await signIn(app, staff('mdrrmo-head')));
    const body = await get('/staff/sakuna-analytics/summary', head);
    // Owner, 21 Nov 2026: the head opens Damage & needs with every office for damage assessments.
    assert.equal(body.damage.status, 'available', JSON.stringify(body.damage));
    assert.equal(body.relief.status, 'denied');
    assert.equal(body.stock.status, 'denied');
    assert.equal(body.preparedness.status, 'denied');
    assert.equal(body.situation_reports.status, 'available', JSON.stringify(body.situation_reports));
    // Since 17 Dec 2026 MDRRMO staff open Damage & needs, so they get that block only.
    const worker = await get('/staff/sakuna-analytics/summary', bearer(await signIn(app, staff('mdrrmo1'))));
    assert.equal(worker.damage.status, 'available', JSON.stringify(worker.damage));
    for (const block of ['relief', 'stock', 'preparedness', 'situation_reports']) assert.equal(worker[block].status, 'denied', block);
  });
});
