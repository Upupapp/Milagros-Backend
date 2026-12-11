import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { C } from '../src/data/collections.ts';
import { canonicalFamily } from '../src/modules/evacuees/identity.ts';
import { bearer, PERLITA, signIn } from './helpers.ts';
import { caller } from './request-helpers.ts';

export async function reliefFixture(app: FastifyInstance, email = PERLITA, password = email === PERLITA ? 'demo' : 'Sample-Pass1') {
  const call = caller(app);
  const sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
  const citizen = bearer(await signIn(app, email, password));
  const h = await call('GET', '/citizen/household', citizen);
  assert.equal(h.statusCode, 200, h.body);
  const identity = await canonicalFamily(app.deps.store, h.json().family.familyId);
  const office = (await app.deps.store.repo(C.offices).find({ limit: 1 }))[0]!;
  const provenance = {
    source: 'Synthetic proposed reference; no operational approval',
    checked_at: app.deps.clock.now().toISOString(),
    expires_at: new Date(app.deps.clock.now().getTime() + 3600000).toISOString(),
  };
  const warehouseData = { office_id: office.id, barangay_id: identity.barangay_id, name: 'Synthetic warehouse', active: true, provenance };
  const itemData = {
    office_id: office.id,
    name: 'Synthetic proposed item',
    unit_code: 'synthetic_kg',
    precision: 3,
    low_buffer: '0.125',
    active: true,
    provenance,
  };
  const cycleData = {
    office_id: office.id,
    code: randomUUID(),
    name: 'Synthetic proposed cycle',
    opens_at: app.deps.clock.now().toISOString(),
    closes_at: provenance.expires_at,
    event_id: null,
    active: true,
    provenance,
  };
  const create = async (path: string, data: unknown) => {
    const r = await call('POST', path, sa, { client_uuid: randomUUID(), data });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const w = await create('/staff/relief-warehouses', warehouseData);
  const i = await create('/staff/relief-items', itemData);
  const c = await create('/staff/relief-cycles', cycleData);
  const lotData = { warehouse_id: w.id, item_id: i.id, lot_code: randomUUID(), expiry_kind: 'unknown', expires_on: null };
  const lot = await create('/staff/relief-lots', lotData);
  const fields = {
    warehouse_id: w.id,
    item_id: i.id,
    cycle_id: c.id,
    target: { kind: 'family' as const, family_id: identity.family_id },
    quantity: '1.125',
    need: 'Synthetic requested need',
    source: 'Synthetic local draft',
    citizen_note: 'Synthetic safe citizen note',
  };
  async function draft(private_note = '') {
    const body = { client_uuid: randomUUID(), fields, private_note };
    const r = await call('POST', '/staff/relief-requests', sa, body);
    assert.equal(r.statusCode, 200, r.body);
    return { body, receipt: r.json(), path: '/staff/relief-requests/' + r.json().entity_id };
  }
  const physical = {
    quantity: '1.125',
    damaged: '0',
    occurred_at: app.deps.clock.now().toISOString(),
    source: 'Synthetic',
    provider: 'Synthetic',
    reason: 'Synthetic',
    follow_up: 'Synthetic',
    condition: 'usable' as const,
  };
  return { call, sa, citizen, identity, office, w, i, c, lot, fields, draft, warehouseData, itemData, cycleData, lotData, physical };
}
