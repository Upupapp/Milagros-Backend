import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp, bearer, signIn, PERLITA } from '../helpers.ts';
import { commandFixture } from '../command-fixtures.ts';
import { reliefFixture } from '../relief-fixtures.ts';
import { readinessFixture } from '../readiness-fixtures.ts';
import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';
import { alertFixture } from '../alert-fixtures.ts';
import { actions } from '../../src/modules/centre-readiness/basis.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';

describe('independently authorized command operational overview', () => {
  let app: FastifyInstance, clock: ManualClock, sa: Record<string, string>;
  const call = (method: 'GET' | 'POST' | 'PUT', path: string, h = sa, body?: object) =>
    app.inject({ method, url: '/api/v1' + path, headers: h, ...(body ? { payload: body } : {}) });
  const read = async (h = sa) => {
    const r = await call('GET', '/staff/command-overview', h);
    assert.equal(r.statusCode, 200, r.body);
    assert.match(String(r.headers['cache-control']), /no-store/);
    return r.json();
  };
  beforeEach(async () => {
    clock = new ManualClock('2026-10-22T00:00:00Z');
    app = await buildDemoApp({}, { clock });
    sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
  });
  afterEach(() => app.close());
  async function commandGrant(person: string, extra = false) {
    const r = await call('PUT', '/staff/users/' + person + '/grants', sa, {
      scope: 'lgu',
      tabs: {
        sakuna: {
          subs: ['command-and-response', ...(extra ? ['centre-readiness', 'evacuee-monitoring'] : [])],
          items: {
            'Command & response': ['View'],
            ...(extra ? { 'Centre readiness': actions, 'Evacuee monitoring': ['View', 'View evacuee needs'] } : {}),
          },
        },
      },
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  it('preserves phase/resource contracts and counts actual active scoped cases, not assignment barangays', async () => {
    const f = await commandFixture(app, sa);
    let x = await read();
    assert.equal(x.contract, 'command-operational-overview-v1');
    assert.equal(x.active_incidents, 1);
    assert.equal(x.affected_barangays, 1);
    assert.equal(x.phases.received, 1);
    assert.equal(x.command_counts_complete, true);
    const row = await app.deps.store.repo(C.commandCases).require(f.own.id);
    await app.deps.store.repo(C.commandCases).update(row.id, { phase: 'legacy_closed' }, row.version);
    x = await read();
    assert.equal(x.active_incidents, 0);
    assert.equal(x.affected_barangays, 0);
    assert.equal(x.phases.legacy_closed, 1);
  });
  it('Command View never grants source access; denial has no scope/counts/IDs and citizen is forbidden', async () => {
    await commandGrant('viewer');
    const h = bearer(await signIn(app, 'viewer@milagros-admin.test')),
      x = await read(h);
    for (const key of ['centres', 'stock', 'advisory_coverage']) {
      assert.equal(x[key].status, 'denied');
      assert.equal(x[key].data, null);
      assert.equal(x[key].scope, null);
      assert.equal(x[key].complete, false);
      assert.equal(x[key].can_drilldown, false);
    }
    const citizen = bearer(await signIn(app, PERLITA));
    const r = await call('GET', '/staff/command-overview', citizen);
    assert.equal(r.statusCode, 403);
  });
  it('complete empty denominators are zero while no comparable centre capacity stays null', async () => {
    const x = await read();
    assert.equal(x.centres.status, 'available');
    assert.equal(x.centres.data.assigned_centres, 0);
    assert.equal(x.centres.data.approved_capacity_people, null);
    assert.equal(x.stock.data.scoped_warehouses, 0);
    assert.deepEqual(x.stock.data.groups, []);
    assert.equal(x.advisory_coverage.data.current_published_advisories, 0);
    for (const key of ['centres', 'stock', 'advisory_coverage']) {
      assert.equal(x[key].checked_at, x.checked_at);
      assert.equal(x[key].scope.event_association, 'not_available');
    }
  });
  it('uses assigned approved comparable centres; source expiry removes capacity without historical approval claims', async () => {
    const f = await readinessFixture(app);
    await f.save();
    await f.submit();
    await f.decide();
    await commandGrant('editor1', true);
    const h = f.both;
    let x = (await read(h)).centres;
    assert.equal(x.data.assigned_centres, 1);
    assert.equal(x.data.comparable_centres, 1);
    assert.equal(x.data.approved_capacity_people, 10);
    assert.equal(x.data.recorded_present_people, 0);
    assert.equal(x.data.recorded_reserved_people, 0);
    assert.equal(x.data.capacity_residual_people, 10);
    // Live test F4.4: the Super Admin has no assignment here, and still reads the same places as on the centers page.
    const all = (await read()).centres.data;
    assert.equal(all.assigned_centres, 1);
    assert.equal(all.approved_capacity_people, 10);
    const d = (await app.deps.store.repo(C.readinessDeclarations).findOne({ centre_id: f.id }))!;
    await app.deps.store
      .repo(C.readinessDeclarations)
      .update(d.id, { material: { ...d.material, expires: clock.now().toISOString() } }, d.version);
    x = (await read(h)).centres;
    assert.equal(x.status, 'partial');
    assert.equal(x.data.comparable_centres, 0);
    assert.equal(x.data.approved_capacity_people, null);
    assert.equal(x.data.unknown_centres, 1);
    assert.equal(x.data.excluded[0].centre_id, f.id);
    assert.equal(JSON.stringify(x).includes('member_id'), false);
  });
  it('normal physical arrival reflects recorded presence without rewriting counters or exposing identities', async () => {
    const f = await normalArrivalFixture(app);
    await f.arrive();
    await commandGrant('viewer', true);
    const before = await app.deps.store.repo(C.readinessCounters).find({}),
      x = (await read(f.operator)).centres;
    assert.equal(x.data.recorded_present_people, 1, JSON.stringify(x));
    assert.equal(x.data.recorded_reserved_people, 0);
    assert.equal(x.data.capacity_residual_people, 9);
    assert.deepEqual(await app.deps.store.repo(C.readinessCounters).find({}), before);
    assert.equal(JSON.stringify(x).includes(f.memberIds[0]!), false);
  });
  it('keeps unknown opening null; groups compatible exact quantities and flags expiry without inventing issuable stock', async () => {
    const f = await reliefFixture(app);
    let x = (await read()).stock;
    const unknown = x.data.groups.find((g: { item_id: string }) => g.item_id === f.i.id);
    assert.equal(unknown.ledger_unheld, null);
    assert.equal(unknown.unknown_opening_lots, 1);
    assert.equal(x.status, 'partial');
    async function lot(q: string, code: string) {
      const r = await f.call('POST', '/staff/relief-lots', sa, {
        client_uuid: randomUUID(),
        data: { ...f.lotData, lot_code: code, expiry_kind: 'not_applicable' },
      });
      assert.equal(r.statusCode, 200, r.body);
      const id = r.json().id;
      const o = await f.call('POST', `/staff/relief-lots/${id}/opening`, sa, {
        client_uuid: randomUUID(),
        expected_version: 1,
        expected_item_version: f.i.version,
        fields: { quantity: q, occurred_at: clock.now().toISOString(), source: 'SYNTHETIC exact stock', reason: 'SYNTHETIC opening' },
      });
      assert.equal(o.statusCode, 200, o.body);
      return id;
    }
    const id = await lot('0.125', 'A');
    await lot('0.250', 'B');
    const row = await app.deps.store.repo(C.reliefLots).require(id);
    await app.deps.store
      .repo(C.reliefLots)
      .update(id, { expiry_kind: 'known', expires_on: '2026-10-21', reserved_atoms: '25', quarantined_atoms: '25' }, row.version);
    x = (await read()).stock;
    const g = x.data.groups.find((g: { item_id: string }) => g.item_id === f.i.id);
    assert.equal(g.on_hand, '0.375');
    assert.equal(g.reserved, '0.025');
    assert.equal(g.quarantined, '0.025');
    assert.equal(g.ledger_unheld, '0.325');
    assert.equal(g.known_opening_lots, 2);
    const a = g.lots.find((l: { lot_id: string }) => l.lot_id === id);
    assert.equal(a.expired, true);
    assert.equal(a.ledger_unheld, '0.075');
    assert.equal(a.low_stock, true);
    assert.equal(a.low_buffer, '0.125');
    assert.equal(JSON.stringify(x).includes('actor_user_id'), false);
    const validItem = await app.deps.store.repo(C.reliefItems).require(f.i.id);
    await app.deps.store.repo(C.reliefItems).update(validItem.id, { low_buffer: '0' }, validItem.version);
    const zero = (await read()).stock.data.groups.find((g: { item_id: string }) => g.item_id === f.i.id);
    assert.equal(zero.lots.find((l: { lot_id: string }) => l.lot_id === id).low_stock, false);
    assert.equal(zero.lots[0].low_buffer, '0');
    const item = await app.deps.store.repo(C.reliefItems).require(f.i.id);
    await app.deps.store.repo(C.reliefItems).update(item.id, { unit_code: 'synthetic_packs', precision: 0 }, item.version);
    const changed = (await read()).stock.data.groups.find((g: { item_id: string }) => g.item_id === f.i.id);
    assert.equal(changed.unit_code, 'synthetic_kg');
    assert.equal(changed.precision, 3);
    assert.equal(changed.lots[0].unit_matches_current_item, false);
    assert.equal(changed.lots[0].low_buffer, null);
    const currentItem = await app.deps.store.repo(C.reliefItems).require(f.i.id);
    const newLot = await f.call('POST', '/staff/relief-lots', sa, {
      client_uuid: randomUUID(),
      data: { ...f.lotData, lot_code: 'NEW-UNIT', expiry_kind: 'not_applicable' },
    });
    assert.equal(newLot.statusCode, 200, newLot.body);
    const newId = newLot.json().id;
    assert.equal(
      (
        await f.call('POST', `/staff/relief-lots/${newId}/opening`, sa, {
          client_uuid: randomUUID(),
          expected_version: 1,
          expected_item_version: currentItem.version,
          fields: {
            quantity: '7',
            occurred_at: clock.now().toISOString(),
            source: 'SYNTHETIC changed unit opening',
            reason: 'SYNTHETIC unit separation',
          },
        })
      ).statusCode,
      200,
    );
    const groups = (await read()).stock.data.groups.filter((g: { item_id: string }) => g.item_id === f.i.id);
    assert.equal(groups.length, 2);
    assert.equal(groups.find((g: { unit_code: string }) => g.unit_code === 'synthetic_packs').ledger_unheld, '7');
  });
  it('deduplicates current canonical targets; municipality-public stays separate and expiry is not delivery', async () => {
    await alertFixture(app, sa, 'Published', true);
    const a = await alertFixture(app, sa, 'Published');
    let duplicate = await a.request('POST', '/staff/alert-advisories', { client_uuid: randomUUID(), content: a.content }, a.author, 201);
    const path = '/staff/alert-advisories/' + duplicate.advisory.id;
    for (const action of ['review', 'approve'])
      duplicate = await a.request('POST', path + '/' + action, {
        client_uuid: randomUUID(),
        expected_version: duplicate.advisory.version,
        checks: { audience: true, action: true, equivalence: true },
        source: 'SYNTHETIC duplicate target review',
      });
    duplicate = await a.request('POST', path + '/followup', {
      client_uuid: randomUUID(),
      expected_version: duplicate.advisory.version,
      community_id: a.community.id,
      owner_person_id: 'sa',
      finding: 'SYNTHETIC unknown outreach',
      action: 'SYNTHETIC followup',
      due_on: '2026-10-22',
    });
    await a.request('POST', path + '/publish', {
      client_uuid: randomUUID(),
      expected_version: duplicate.advisory.version,
      reason: 'SYNTHETIC duplicate target publication',
    });
    let x = (await read()).advisory_coverage;
    assert.equal(x.data.current_published_advisories, 3);
    assert.equal(x.data.current_municipality_public_advisories, 1);
    assert.equal(x.data.targeted_current_communities, 1);
    assert.equal(x.data.untargeted_current_communities, 1);
    assert.equal(JSON.stringify(x).includes('user_id'), false);
    assert.equal(JSON.stringify(x).includes('provider_delivered'), false);
    clock.advance(86400001);
    sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
    x = (await read()).advisory_coverage;
    assert.equal(x.data.current_published_advisories, 0);
    assert.equal(x.data.targeted_current_communities, 0);
    assert.equal(x.data.untargeted_current_communities, 2);
  });
  it('counts every stock batch past the old limit of 500, while other sources remain valid', async () => {
    const f = await reliefFixture(app);
    // Deliberately seeded past the old limit (edge check, 25 Dec 2026); no operational authority claim.
    await app.deps.store.run(async (tx) => {
      for (let k = 0; k < 500; k++)
        await tx.repo(C.reliefLots).insert({
          ...f.lotData,
          expiry_kind: 'unknown',
          lot_code: 'SYNTHETIC-BOUND-' + k,
          unit_code: f.i.unit_code,
          precision: f.i.precision,
          on_hand_atoms: '0',
          reserved_atoms: '0',
          quarantined_atoms: '0',
        });
    });
    const before = await app.deps.store.repo(C.reliefStockMovements).count(),
      x = await read();
    const lots = await app.deps.store.repo(C.reliefLots).count();
    assert.ok(lots > 500);
    assert.equal(x.stock.status, 'partial', 'their openings are unknown');
    assert.equal(x.stock.data.evaluated_lots, lots);
    const group = x.stock.data.groups.find((g: { item_id: string }) => g.item_id === f.i.id);
    assert.equal(group.lots.length, group.lot_count);
    assert.ok(group.unknown_opening_lots >= 500);
    assert.equal(x.centres.status, 'available');
    assert.equal(x.advisory_coverage.status, 'available');
    assert.equal(await app.deps.store.repo(C.reliefStockMovements).count(), before);
  });
  it('round 2 item 8: active and affected totals count every active case in the database, past the old 5,000 bound', async () => {
    const f = await commandFixture(app, sa),
      row = await app.deps.store.repo(C.commandCases).require(f.own.id);
    const { id: _id, version: _version, created_at: _created, updated_at: _updated, ...data } = row;
    void _id;
    void _version;
    void _created;
    void _updated;
    await app.deps.store.run(async (tx) => {
      for (let k = 0; k < 5000; k++) await tx.repo(C.commandCases).insert({ ...data, incident_id: randomUUID() });
    });
    const x = await read();
    assert.equal(x.command_counts_complete, true);
    assert.equal(
      x.active_incidents,
      ['received', 'validated', 'dispatched', 'responding', 'closure_review'].reduce((n: number, k: string) => n + (x.phases[k] ?? 0), 0),
    );
    assert.ok(x.active_incidents > 5000);
    assert.equal(x.affected_barangays, 1);
    assert.deepEqual(x.command_counts_reasons, []);
    assert.equal(x.phases.received, 5001);
    assert.equal(x.stock.status, 'available');
  });
  it('normal source refresh sees receive and current grant revocation without granting unrelated modules', async () => {
    const f = await reliefFixture(app);
    const created = await f.call('POST', '/staff/relief-lots', sa, {
      client_uuid: randomUUID(),
      data: { ...f.lotData, lot_code: randomUUID(), expiry_kind: 'not_applicable' },
    });
    assert.equal(created.statusCode, 200, created.body);
    const id = created.json().id;
    await commandGrant('viewer');
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
    const grant = {
      scope: 'lgu',
      tabs: {
        sakuna: {
          subs: ['command-and-response', 'relief-and-logistics'],
          items: { 'Command & response': ['View'], 'Relief & logistics': ['View'] },
        },
      },
    };
    assert.equal((await call('PUT', '/staff/users/viewer/grants', sa, grant)).statusCode, 200);
    const old = await app.deps.store.repo(C.reliefAccess).findOne({ person_id: 'viewer' });
    assert.equal(
      (
        await call('PUT', '/staff/relief-access/' + profile.id, sa, {
          expected_version: old?.version ?? 0,
          office_ids: [f.office.id],
          warehouse_ids: [f.w.id],
        })
      ).statusCode,
      200,
    );
    const h = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    let x = await read(h);
    assert.equal(x.stock.data.evaluated_lots, 2);
    assert.equal(x.centres.status, 'denied');
    assert.equal(x.advisory_coverage.status, 'denied');
    const opening = {
      client_uuid: randomUUID(),
      expected_version: 1,
      expected_item_version: f.i.version,
      fields: {
        quantity: '0',
        occurred_at: clock.now().toISOString(),
        source: 'SYNTHETIC normal opening',
        reason: 'SYNTHETIC approved test',
      },
    };
    assert.equal((await call('POST', `/staff/relief-lots/${id}/opening`, sa, opening)).statusCode, 200);
    assert.equal(
      (
        await call('POST', `/staff/relief-lots/${id}/receive`, sa, {
          client_uuid: randomUUID(),
          expected_version: 2,
          expected_item_version: f.i.version,
          fields: { ...f.physical, quantity: '0.125', occurred_at: clock.now().toISOString() },
        })
      ).statusCode,
      200,
    );
    x = await read(h);
    assert.equal(x.stock.data.groups[0].ledger_unheld, '0.125');
    assert.equal(x.stock.data.groups[0].lots.find((l: { lot_id: string }) => l.lot_id === id).reasons.includes('ACTION_REQUIRED'), false);
    await commandGrant('viewer');
    x = await read(h);
    assert.equal(x.stock.status, 'denied');
    assert.equal(x.stock.data, null);
    assert.equal(x.stock.scope, null);
  });
  it('legacy invalid threshold is explicitly partial without defaulting zero or losing other source cards', async () => {
    const f = await reliefFixture(app),
      item = await app.deps.store.repo(C.reliefItems).require(f.i.id);
    // Corrupt historical configuration fault, never an approved LGU rule.
    await app.deps.store.repo(C.reliefItems).update(item.id, { low_buffer: '' }, item.version);
    const x = await read();
    assert.equal(x.stock.status, 'partial');
    assert.equal(x.stock.complete, false);
    assert(x.stock.reasons.includes('RELIEF_THRESHOLD_UNAVAILABLE'));
    assert.equal(x.stock.data.evaluated_lots, 0);
    assert.equal(x.stock.data.evaluated_warehouses, 0);
    assert.deepEqual(x.stock.data.groups, []);
    assert.equal(x.centres.status, 'available');
    assert.equal(x.advisory_coverage.status, 'available');
  });
});
