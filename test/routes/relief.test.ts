import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { safeReliefExport } from '../../src/modules/relief/service.ts';
import { atoms, decimal } from '../../src/modules/relief/quantity.ts';
import { bearer, buildDemoApp, NICANOR, signIn } from '../helpers.ts';
import { reliefFixture } from '../relief-fixtures.ts';

describe('BE-S07 independent reference and durable-draft contracts; no operational relief authority', () => {
  let app: FastifyInstance;
  let f: Awaited<ReturnType<typeof reliefFixture>>;
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-16T00:00:00Z') });
    f = await reliefFixture(app);
  });
  afterEach(() => app.close());
  it('exact decimals preserve fractions and large quantities without float conversion or rounding', () => {
    assert.equal(decimal(atoms('999999999999999999.123456', 6), 6), '999999999999999999.123456');
    assert.equal(decimal(atoms('0.125', 3) + atoms('0.250', 3), 3), '0.375');
    for (const value of ['1e3', '1.0001', '-1', '01', 'NaN']) assert.throws(() => atoms(value, 3));
    assert.equal(atoms('-0.125', 3, true), -125n);
  });
  it('context, metadata reads and null balance never assert actual stock or approved policy', async () => {
    assert.equal(f.lot.authority, 'unavailable');
    assert.equal('on_hand_atoms' in f.lot, false);
    assert.equal('reserved_atoms' in f.lot, false);
    assert.equal('quarantined_atoms' in f.lot, false);
    const context = await f.call('GET', '/staff/relief-context', f.sa);
    assert.equal(context.statusCode, 200, context.body);
    assert.equal(context.json().policy, 'unavailable');
    for (const [path, id] of [
      ['warehouses', f.w.id],
      ['items', f.i.id],
      ['cycles', f.c.id],
      ['lots', f.lot.id],
    ]) {
      const url = `/staff/relief-${path}/${id}`;
      const r = await f.call('GET', url, f.sa);
      assert.equal(r.statusCode, 200, r.body);
      assert.match(r.headers['cache-control'] as string, /no-store/);
      assert.equal((await f.call('GET', url)).statusCode, 401);
      assert.equal((await f.call('GET', url, f.citizen)).statusCode, 403);
      assert.equal((await f.call('GET', `/staff/relief-${path}/invalid`, f.sa)).statusCode, 400);
    }
    const balance = await f.call('GET', `/staff/relief-lots/${f.lot.id}/balance`, f.sa);
    assert.equal(balance.statusCode, 200, balance.body);
    for (const key of ['on_hand', 'reserved', 'quarantined', 'available', 'low_stock']) assert.equal(balance.json()[key], null);
    assert.equal(balance.json().availability, 'unavailable');
  });
  it('actual assigned catalogue staff creates empty metadata; view-as and duplicate attempts add no stock or audits', async () => {
    const grants = await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View', 'Manage relief catalogue'] } } },
    });
    assert.equal(grants.statusCode, 200, grants.body);
    const target = await f.call('GET', '/staff/relief-access-targets/viewer', f.sa);
    assert.equal(target.statusCode, 200);
    assert.equal(
      (
        await f.call('PUT', '/staff/relief-access/' + target.json().target.profile_id, f.sa, {
          expected_version: target.json().access.version,
          office_ids: [f.office.id],
          warehouse_ids: [f.w.id],
        })
      ).statusCode,
      200,
    );
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test')),
      body = { client_uuid: randomUUID(), data: { ...f.lotData, lot_code: randomUUID() } },
      counts = () =>
        Promise.all([
          app.deps.store.repo(C.reliefLots).count(),
          app.deps.store.repo(C.reliefStockMovements).count(),
          app.deps.store.repo(C.reliefCommands).count(),
          app.deps.store.repo(C.auditLog).count(),
        ]);
    const before = await counts(),
      viewed = await f.call('POST', '/staff/relief-lots', { ...f.sa, 'x-view-as': 'viewer' }, body);
    assert.equal(viewed.statusCode, 403, viewed.body);
    assert.equal(viewed.json().error.code, 'RELIEF_ACTUAL_ACTOR_REQUIRED');
    assert.deepEqual(await counts(), before);
    const created = await f.call('POST', '/staff/relief-lots', viewer, body);
    assert.equal(created.statusCode, 200, created.body);
    assert.equal(created.json().id, body.client_uuid);
    assert.equal(created.json().version, 1);
    assert.equal(created.json().unit_code, f.i.unit_code);
    assert.equal(created.json().precision, f.i.precision);
    assert.equal('on_hand_atoms' in created.json(), false);
    assert.deepEqual(await counts(), [before[0]! + 1, before[1], before[2], before[3]! + 1]);
    const path = '/staff/relief-lots/' + body.client_uuid,
      current = await f.call('GET', path, viewer);
    assert.deepEqual(current.json(), created.json());
    const balance = await f.call('GET', path + '/balance', viewer);
    assert.equal(balance.statusCode, 200);
    assert.equal(balance.json().inventory.opening.state, 'unknown');
    for (const field of ['on_hand', 'reserved', 'quarantined', 'available']) assert.equal(balance.json().inventory.balance[field], null);
    const stable = await counts();
    for (const duplicate of [body, { ...body, client_uuid: randomUUID() }]) {
      const r = await f.call('POST', '/staff/relief-lots', viewer, duplicate);
      assert.equal(r.statusCode, 409, r.body);
      assert.equal(r.json().error.code, 'DUPLICATE');
    }
    assert.deepEqual(await counts(), stable);
    const audit = await app.deps.store.repo(C.auditLog).findOne({ action: 'relief.lot_reference', entity_id: body.client_uuid });
    assert(audit);
    assert.equal(audit.actor_person_id, 'viewer');
    assert.equal(audit.actor_user_id, grants.json().id);
  });
  it('batch metadata retains existing inactive/past-expiry and server-current unit semantics without creating stock', async () => {
    await app.deps.store.repo(C.reliefItems).update(f.i.id, { active: false, unit_code: 'generated_new_unit', precision: 2 }, f.i.version);
    const commands = await app.deps.store.repo(C.reliefCommands).count();
    const body = {
        client_uuid: randomUUID(),
        data: { ...f.lotData, lot_code: randomUUID(), expiry_kind: 'known', expires_on: '2020-01-01' },
      },
      r = await f.call('POST', '/staff/relief-lots', f.sa, body);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().unit_code, 'generated_new_unit');
    assert.equal(r.json().precision, 2);
    assert.equal(r.json().expires_on, '2020-01-01');
    assert.equal(await app.deps.store.repo(C.reliefStockMovements).count(), 0);
    assert.equal(await app.deps.store.repo(C.reliefCommands).count(), commands, 'making a batch is no stock command');
    const invalid = await f.call('POST', '/staff/relief-lots', f.sa, {
      ...body,
      client_uuid: randomUUID(),
      data: { ...body.data, lot_code: randomUUID(), expiry_kind: 'unknown' },
    });
    assert.equal(invalid.statusCode, 422, invalid.body);
    assert.equal(invalid.json().error.code, 'RELIEF_EXPIRY_REQUIRED');
  });
  it('all exposed staff writes and citizen routes reject anonymous, wrong-role and malformed calls', async () => {
    const d = await f.draft();
    const routes: [string, string, unknown][] = [
      ['POST', '/staff/relief-warehouses', { client_uuid: randomUUID(), data: f.warehouseData }],
      ['POST', '/staff/relief-items', { client_uuid: randomUUID(), data: f.itemData }],
      ['POST', '/staff/relief-cycles', { client_uuid: randomUUID(), data: { ...f.cycleData, code: randomUUID() } }],
      ['POST', '/staff/relief-lots', { client_uuid: randomUUID(), data: { ...f.lotData, lot_code: randomUUID() } }],
      ['POST', '/staff/relief-requests', d.body],
      ['PATCH', d.path, { client_uuid: randomUUID(), expected_version: 1, fields: f.fields, private_note: '' }],
      ['POST', d.path + '/submit', { client_uuid: randomUUID(), expected_version: 1 }],
      [
        'POST',
        `/staff/relief-lots/${f.lot.id}/receive`,
        { client_uuid: randomUUID(), expected_version: 1, expected_item_version: f.i.version, fields: f.physical },
      ],
      [
        'POST',
        `/staff/relief-lots/${f.lot.id}/adjust`,
        {
          client_uuid: randomUUID(),
          expected_version: 1,
          expected_item_version: f.i.version,
          fields: { counted_on_hand: '0', occurred_at: app.deps.clock.now().toISOString(), source: 'Generated', reason: 'Generated' },
        },
      ],
    ];
    for (const [method, path, body] of routes) {
      assert.equal((await f.call(method, path, {}, body)).statusCode, 401, path);
      assert.equal((await f.call(method, path, f.citizen, body)).statusCode, 403, path);
      assert.equal((await f.call(method, path, f.sa, {})).statusCode, 400, path);
    }
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    assert.equal((await f.call('GET', '/staff/relief-context', viewer)).statusCode, 403);
    assert.equal((await f.call('GET', '/citizen/own-relief-drafts', f.sa)).statusCode, 403);
    assert.equal((await f.call('POST', '/citizen/own-relief-drafts', f.citizen, {})).statusCode, 400);
  });
  it('UUID receipts remain original after edits; changed payload conflicts and concurrent retries commit once', async () => {
    const body = { client_uuid: randomUUID(), fields: f.fields, private_note: '' };
    const count = await app.deps.store.repo(C.reliefRequests).count();
    const results = await Promise.all([
      f.call('POST', '/staff/relief-requests', f.sa, body),
      f.call('POST', '/staff/relief-requests', f.sa, body),
    ]);
    results.forEach((r) => assert.equal(r.statusCode, 200, r.body));
    assert.deepEqual(results[0]!.json(), results[1]!.json());
    assert.equal(await app.deps.store.repo(C.reliefRequests).count(), count + 1);
    const id = results[0]!.json().entity_id;
    const path = '/staff/relief-requests/' + id;
    const changed = await f.call('PATCH', path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      fields: { ...f.fields, quantity: '2.125' },
      private_note: '',
    });
    assert.equal(changed.statusCode, 200, changed.body);
    const audit = await app.deps.store.repo(C.auditLog).count();
    const retry = await f.call('POST', '/staff/relief-requests', f.sa, body);
    assert.deepEqual(retry.json(), results[0]!.json());
    assert.equal(await app.deps.store.repo(C.auditLog).count(), audit);
    assert.equal(
      (await f.call('POST', '/staff/relief-requests', f.sa, { ...body, fields: { ...f.fields, quantity: '3' } })).statusCode,
      409,
    );
    assert.equal(
      (await f.call('PATCH', path, f.sa, { client_uuid: randomUUID(), expected_version: 1, fields: f.fields, private_note: '' }))
        .statusCode,
      409,
    );
    assert.equal((await f.call('GET', path, f.sa)).json().version, 2);
  });
  it('submission remains unavailable; undeclared receive and legacy correction shape fail without effects', async () => {
    const d = await f.draft();
    const counts = async () =>
      Promise.all([
        app.deps.store.repo(C.reliefCommands).count(),
        app.deps.store.repo(C.reliefHistory).count(),
        app.deps.store.repo(C.auditLog).count(),
      ]);
    const before = await counts();
    for (const path of [d.path + '/submit', `/staff/relief-lots/${f.lot.id}/receive`, `/staff/relief-lots/${f.lot.id}/adjust`]) {
      const r = await f.call('POST', path, f.sa, {
        client_uuid: randomUUID(),
        expected_version: 1,
        ...(path.endsWith('/submit') ? {} : { fields: f.physical }),
        ...(path.endsWith('/receive') ? { expected_item_version: f.i.version } : {}),
      });
      assert.equal(r.statusCode, path.endsWith('/receive') ? 409 : path.endsWith('/adjust') ? 400 : 503, r.body);
      assert.equal(
        r.json().error.code,
        path.endsWith('/receive') ? 'RELIEF_OPENING_UNKNOWN' : path.endsWith('/adjust') ? 'VALIDATION_FAILED' : 'RELIEF_POLICY_UNAVAILABLE',
      );
    }
    assert.deepEqual(await counts(), before);
    assert.equal((await app.deps.store.repo(C.reliefLots).require(f.lot.id)).on_hand_atoms, '0');
    assert.equal((await f.call('GET', d.path, f.sa)).json().phase, 'draft');
  });
  it('centre recipients fail closed; no invented centre identity, capacity, eligibility or family overlap', async () => {
    const before = await app.deps.store.repo(C.reliefRequests).count();
    const r = await f.call('POST', '/staff/relief-requests', f.sa, {
      client_uuid: randomUUID(),
      fields: { ...f.fields, target: { kind: 'centre', centre_id: randomUUID() } },
      private_note: '',
    });
    assert.equal(r.statusCode, 503, r.body);
    assert.equal(r.json().error.code, 'RELIEF_CENTRE_DEPENDENCY_UNAVAILABLE');
    assert.equal(await app.deps.store.repo(C.reliefRequests).count(), before);
  });
  it('current office/warehouse/history scope and private field revocation gate reads, paging and UUID replay', async () => {
    const privateText = 'Synthetic private warehouse note';
    const d = await f.draft(privateText);
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const grant = async (actions: string[]) => {
      const r = await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
        scope: 'lgu',
        tabs: { sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': actions } } },
      });
      assert.equal(r.statusCode, 200, r.body);
    };
    await grant(['View', 'Request relief']);
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
    assert.equal((await f.call('GET', d.path, viewer)).statusCode, 403);
    const acl = await f.call('PUT', '/staff/relief-access/' + profile.id, f.sa, {
      expected_version: 0,
      office_ids: [f.office.id],
      warehouse_ids: [f.w.id],
    });
    assert.equal(acl.statusCode, 200, acl.body);
    for (const path of [d.path, d.path + '/history?limit=1']) {
      const r = await f.call('GET', path, viewer);
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(r.body.includes(privateText), false);
    }
    const body = { client_uuid: randomUUID(), fields: f.fields, private_note: '' };
    const created = await f.call('POST', '/staff/relief-requests', viewer, body);
    assert.equal(created.statusCode, 200, created.body);
    const other = await app.deps.store.repo(C.reliefWarehouses).insert({ ...f.warehouseData, name: 'Synthetic historical source' });
    const current = await app.deps.store.repo(C.reliefRequests).require(created.json().entity_id);
    await app.deps.store.repo(C.reliefHistory).insert({
      request_id: current.id,
      actor_user_id: current.owner_user_id!,
      action: 'test_history',
      recorded_at: app.deps.clock.now().toISOString(),
      snapshot: { ...current, warehouse_id: other.id },
    });
    assert.equal((await f.call('GET', '/staff/relief-requests/' + current.id, viewer)).statusCode, 403);
    assert.equal((await f.call('POST', '/staff/relief-requests', viewer, body)).statusCode, 403);
    const revoked = await f.call('PUT', '/staff/users/viewer/grants', f.sa, { scope: 'lgu', tabs: {} });
    assert.equal(revoked.statusCode, 200, revoked.body);
    assert.equal((await f.call('GET', d.path, viewer)).statusCode, 403);
  });
  it('citizen server draft, edit and current read synchronize with staff; allowlists exclude private and other accounts', async () => {
    const body = { client_uuid: randomUUID(), fields: f.fields };
    const saved = await f.call('POST', '/citizen/own-relief-drafts', f.citizen, body);
    assert.equal(saved.statusCode, 200, saved.body);
    const id = saved.json().entity_id;
    const path = '/citizen/own-relief-drafts/' + id;
    const read = await f.call('GET', path, f.citizen);
    assert.equal(read.statusCode, 200, read.body);
    assert.equal(read.json().submitted, false);
    assert.equal(read.json().entitlement, 'not_inferred');
    const edited = await f.call('PATCH', path, f.citizen, {
      client_uuid: randomUUID(),
      expected_version: 1,
      fields: { ...f.fields, quantity: '0.125' },
    });
    assert.equal(edited.statusCode, 200, edited.body);
    const staff = await f.call('GET', '/staff/relief-requests/' + id, f.sa);
    assert.equal(staff.json().quantity, '0.125');
    assert.equal(staff.json().version, 2);
    assert.equal((await f.call('POST', path + '/submit', f.citizen, { client_uuid: randomUUID(), expected_version: 2 })).statusCode, 503);
    assert.equal((await f.call('GET', path, bearer(await signIn(app, NICANOR)))).statusCode, 404);
    const d = await f.draft('Synthetic hidden private note');
    const own = await f.call('GET', '/citizen/own-relief-drafts/' + d.receipt.entity_id, f.citizen);
    assert.equal(own.body.includes('Synthetic hidden private note'), false);
    assert.equal('warehouse_id' in own.json(), false);
    assert.equal('actor_user_id' in own.json(), false);
    assert.equal(
      JSON.stringify(await safeReliefExport(app.deps.store, f.identity.owner_user_id)).includes('Synthetic hidden private note'),
      false,
    );
    const list = await f.call('GET', '/citizen/own-relief-drafts?limit=1', f.citizen);
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(list.json().items.length, 1);
    const account = await app.deps.store.repo(C.residentAccounts).require(f.identity.owner_account_id);
    await app.deps.store.repo(C.residentAccounts).update(account.id, { blocked: true });
    assert.equal((await f.call('GET', path, f.citizen)).statusCode, 403);
  });
  it('safe own GET reconstructs minimal PATCH after reload without exposing or changing protected staff references', async () => {
    const d = await f.draft('Synthetic private note retained');
    const path = '/citizen/own-relief-drafts/' + d.receipt.entity_id;
    const read = await f.call('GET', path, f.citizen);
    assert.equal(read.statusCode, 200, read.body);
    const dto = read.json();
    for (const key of ['warehouse_id', 'item_id', 'target', 'source', 'private_note']) assert.equal(key in dto, false);
    assert.equal(dto.unit_code, null);
    assert.equal(dto.precision, null);
    const original = await app.deps.store.repo(C.reliefRequests).require(dto.id);
    const body = {
      client_uuid: randomUUID(),
      expected_version: dto.version,
      fields: { quantity: '0.250', need: dto.need, citizen_note: 'Synthetic edited from own DTO' },
    };
    const edit = await f.call('PATCH', path, f.citizen, body);
    assert.equal(edit.statusCode, 200, edit.body);
    assert.deepEqual((await f.call('PATCH', path, f.citizen, body)).json(), edit.json());
    const current = await app.deps.store.repo(C.reliefRequests).require(dto.id);
    for (const key of ['warehouse_id', 'item_id', 'cycle_id', 'target', 'source', 'private_note'] as const)
      assert.deepEqual(current[key], original[key]);
    assert.equal(current.quantity, '0.250');
    assert.equal(current.version, 2);
    assert.equal(current.phase, 'draft');
    for (const field of ['warehouse_id', 'item_id', 'cycle_id', 'source']) {
      const r = await f.call('PATCH', path, f.citizen, {
        ...body,
        client_uuid: randomUUID(),
        expected_version: 2,
        fields: { ...body.fields, [field]: field === 'source' ? 'Synthetic attempted source replacement' : randomUUID() },
      });
      assert.equal(r.statusCode, 409, r.body);
    }
    const unknown = await f.call('PATCH', path, f.citizen, {
      ...body,
      client_uuid: randomUUID(),
      expected_version: 2,
      fields: { ...body.fields, private_note: 'Attempted escalation' },
    });
    assert.equal(unknown.statusCode, 400, unknown.body);
    assert.equal((await app.deps.store.repo(C.reliefRequests).require(dto.id)).version, 2);
  });
  it('invalid provenance, unit precision, expiry and cross-office references do not persist', async () => {
    const bad = await f.call('POST', '/staff/relief-warehouses', f.sa, {
      client_uuid: randomUUID(),
      data: { ...f.warehouseData, provenance: { ...f.warehouseData.provenance, expires_at: '2020-01-01T00:00:00Z' } },
    });
    assert.equal(bad.statusCode, 422, bad.body);
    assert.equal(
      (await f.call('POST', '/staff/relief-items', f.sa, { client_uuid: randomUUID(), data: { ...f.itemData, precision: 0 } })).statusCode,
      400,
    );
    assert.equal(
      (
        await f.call('POST', '/staff/relief-lots', f.sa, {
          client_uuid: randomUUID(),
          data: { ...f.lotData, lot_code: randomUUID(), expiry_kind: 'known' },
        })
      ).statusCode,
      422,
    );
    assert.equal(
      (
        await f.call('POST', '/staff/relief-cycles', f.sa, {
          client_uuid: randomUUID(),
          data: { ...f.cycleData, code: randomUUID(), closes_at: f.cycleData.opens_at },
        })
      ).statusCode,
      422,
    );
    assert.equal(
      (
        await f.call('POST', '/staff/relief-requests', f.sa, {
          client_uuid: randomUUID(),
          fields: { ...f.fields, quantity: '0' },
          private_note: '',
        })
      ).statusCode,
      400,
    );
  });
});
