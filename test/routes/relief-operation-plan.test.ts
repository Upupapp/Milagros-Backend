// Relief redesign stage C (owner's decisions, 21 Dec 2026): draft relief operations and the distribution plan (sites),
// checked against stock when saved and read against stock now. A plan reserves nothing. Sample data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { closedButHeld, operationOpen } from '../../src/modules/relief-rules/holds.ts';
import { RULES } from '../../src/modules/relief-rules/schemas.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { reliefFixture } from '../relief-fixtures.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { key } from '../relief-rules-fixtures.ts';

type Json = Record<string, unknown> & { id: string; version: number };
const strip = (row: Record<string, unknown>) => {
  const { id: _i, version: _v, created_at: _c, updated_at: _u, status: _s, ...data } = row;
  return data;
};

describe('relief operations: drafts and the distribution plan', () => {
  let app: FastifyInstance, f: Awaited<ReturnType<typeof reliefFixture>>;
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-16T00:00:00Z') });
    f = await reliefFixture(app);
  });
  afterEach(() => app.close());
  const create = (data: Record<string, unknown>) =>
    f.call('POST', '/staff/relief-cycles', f.sa, { client_uuid: randomUUID(), data: { ...f.cycleData, code: randomUUID(), ...data } });
  const edit = (row: Json, patch: Record<string, unknown>, data = strip(row)) =>
    f.call('PATCH', '/staff/relief-cycles/' + row.id, f.sa, {
      client_uuid: randomUUID(),
      expected_version: row.version,
      data: { ...data, ...patch },
    });
  /** A counted batch of the fixture item in the fixture warehouse (opening `quantity`). */
  async function batch(quantity: string, expiry: { kind: string; on: string | null } = { kind: 'known', on: '2027-06-30' }) {
    const lot = await f.call('POST', '/staff/relief-lots', f.sa, {
      client_uuid: randomUUID(),
      data: { warehouse_id: f.w.id, item_id: f.i.id, lot_code: randomUUID(), expiry_kind: expiry.kind, expires_on: expiry.on },
    });
    assert.equal(lot.statusCode, 200, lot.body);
    const opened = await f.call('POST', `/staff/relief-lots/${lot.json().id}/opening`, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      expected_item_version: f.i.version,
      fields: { quantity, occurred_at: app.deps.clock.now().toISOString(), source: 'Generated count sheet', reason: 'Generated opening' },
    });
    assert.equal(opened.statusCode, 200, opened.body);
    return lot.json().id as string;
  }
  /** Sets stock aside straight in the store (the route is tested in relief-stock-move). */
  async function setAside(lot: string, atoms: string) {
    const row = await app.deps.store.repo(C.reliefLots).require(lot);
    await app.deps.store.repo(C.reliefLots).update(lot, { quarantined_atoms: atoms }, row.version);
  }
  const site = (o: Record<string, unknown> = {}) => ({
    id: randomUUID(),
    barangay_id: f.identity.barangay_id,
    warehouse_id: f.w.id,
    item_id: f.i.id,
    planned_quantity: '4',
    ...o,
  });

  it('a draft reads draft, is not open, takes no requests, starts with draft: false and never goes back', async () => {
    assert.equal(f.c.draft, false);
    assert.deepEqual(f.c.sites, []);
    const made = await create({ draft: true, name: 'Generated planned operation' });
    assert.equal(made.statusCode, 200, made.body);
    const draft = made.json() as Json;
    assert.deepEqual([draft.status, draft.draft, draft.sites], ['draft', true, []]);
    const list = (await f.call('GET', '/staff/relief-cycles?limit=50', f.sa)).json().items as Json[];
    assert.equal(list.find((c) => c.id === draft.id)?.status, 'draft');
    assert.equal(list.find((c) => c.id === f.c.id)?.status, 'open');
    assert.equal((await f.call('GET', `/staff/relief-cycles/${draft.id}/close-impact`, f.sa)).json().open, false);
    const request = await f.call('POST', '/staff/relief-requests', f.sa, {
      client_uuid: randomUUID(),
      fields: { ...f.fields, cycle_id: draft.id },
    });
    assert.equal(request.statusCode, 409, request.body);
    assert.equal(request.json().error.code, 'RELIEF_OPERATION_DRAFT');
    const at = app.deps.clock.now().toISOString(),
      stored = await app.deps.store.repo(C.reliefCycles).require(draft.id);
    assert.equal(operationOpen(stored, at), false);
    assert.equal(operationOpen({ ...stored, draft: false }, at), true);
    const policy = { reservation: { validity: { kind: 'no_auto_expiry' } } } as unknown as Parameters<typeof closedButHeld>[2];
    assert.equal(closedButHeld(stored, at, policy, null), false, 'a draft holds nothing');

    const renamed = await edit(draft, { name: 'Generated planned operation 2' });
    assert.equal(renamed.statusCode, 200, renamed.body);
    assert.equal(renamed.json().status, 'draft');
    const { draft: _d, sites: _s, ...legacy } = strip(renamed.json());
    const kept = await edit(renamed.json(), { name: 'Generated legacy edit' }, legacy);
    assert.equal(kept.json().draft, true, 'left out, it stays a draft');
    const started = await edit(kept.json(), { draft: false });
    assert.equal(started.statusCode, 200, started.body);
    assert.deepEqual([started.json().status, started.json().draft], ['open', false]);
    const back = await edit(started.json(), { draft: true });
    assert.equal(back.statusCode, 409, back.body);
    assert.equal(back.json().error.code, 'RELIEF_OPERATION_NOT_DRAFT');
    assert.equal((await edit(f.c, { draft: true })).json().error.code, 'RELIEF_OPERATION_NOT_DRAFT');
    const same = await edit(f.c, { draft: false });
    assert.equal(same.json().version, f.c.version, 'draft: false on a started operation is no change');

    const put = (await create({ draft: true })).json() as Json;
    const closed = await f.call('POST', `/staff/relief-cycles/${put.id}/close`, f.sa, {
      client_uuid: randomUUID(),
      expected_version: put.version,
      reason: 'Generated: not needed',
    });
    assert.equal(closed.statusCode, 200, closed.body);
    assert.equal(closed.json().status, 'closed', 'a closed draft reads closed');
  });

  it('sites are checked on create and edit, and against stock when they change or the draft starts', async () => {
    const lot = await batch('10');
    await batch('10', { kind: 'known', on: '2026-10-15' }); // expired (Manila day 16 Oct): not giveable
    // The fixture's own batch has an unknown expiry and is not counted either.
    const ok = await create({ sites: [site({ note: '  Covered court  ' })] });
    assert.equal(ok.statusCode, 200, ok.body);
    const plan = ok.json() as Json & { sites: Record<string, unknown>[] };
    assert.deepEqual(
      [plan.sites[0]!.planned_quantity, plan.sites[0]!.note, plan.sites[0]!.starts_at, plan.sites[0]!.ends_at],
      ['4.000', 'Covered court', null, null],
    );
    assert.deepEqual((await f.call('GET', '/staff/relief-cycles/' + plan.id, f.sa)).json(), plan);

    const refused = async (sites: unknown[], status: number, code: string, extra: Record<string, unknown> = {}) => {
      const r = await create({ sites, ...extra });
      assert.equal(r.statusCode, status, r.body);
      assert.equal(r.json().error.code, code);
      return r.json().error.details;
    };
    const one = site();
    assert.equal((await refused([site({ planned_quantity: '0' })], 400, 'VALIDATION_FAILED'))[0].path, '/data/sites/0/planned_quantity');
    assert.equal(
      (await refused([site({ planned_quantity: '1.2345' })], 400, 'VALIDATION_FAILED'))[0].path,
      '/data/sites/0/planned_quantity',
    );
    assert.equal(
      (await refused([one, { ...site(), id: one.id, item_id: randomUUID() }], 400, 'VALIDATION_FAILED'))[0].path,
      '/data/sites/1/id',
    );
    assert.equal((await refused([one, site()], 400, 'VALIDATION_FAILED'))[0].path, '/data/sites/1/item_id');
    const late = { starts_at: '2026-10-20T08:00:00+08:00', ends_at: '2026-10-20T07:00:00+08:00' };
    assert.equal((await refused([site(late)], 400, 'VALIDATION_FAILED'))[0].path, '/data/sites/0/ends_at');
    assert.equal((await refused([site({ note: 'x'.repeat(501) })], 400, 'VALIDATION_FAILED')) !== undefined, true);
    assert.equal((await refused([site({ barangay_id: randomUUID() })], 422, 'RELIEF_SITE_BARANGAY')).reason, 'NOT_FOUND');
    const other = (await app.deps.store.repo(C.barangays).find({ limit: 5 })).find((b) => b.id !== f.identity.barangay_id)!;
    const notServed = await refused([one], 422, 'RELIEF_SITE_BARANGAY', { barangay_ids: [other.id] });
    assert.deepEqual([notServed.reason, notServed.site_id, notServed.field], ['NOT_SERVED', one.id, 'barangay_id']);
    assert.equal((await refused([site({ warehouse_id: randomUUID() })], 422, 'RELIEF_SITE_WAREHOUSE')).reason, 'NOT_FOUND');
    const archived = await f.call('POST', '/staff/relief-warehouses', f.sa, {
      client_uuid: randomUUID(),
      data: { ...f.warehouseData, name: 'Generated archived warehouse', active: false },
    });
    assert.equal((await refused([site({ warehouse_id: archived.json().id })], 422, 'RELIEF_SITE_WAREHOUSE')).reason, 'INACTIVE');
    const oldItem = await f.call('POST', '/staff/relief-items', f.sa, {
      client_uuid: randomUUID(),
      data: { ...f.itemData, active: false },
    });
    assert.equal((await refused([site({ item_id: oldItem.json().id })], 422, 'RELIEF_SITE_ITEM')).reason, 'INACTIVE');
    assert.equal(
      (await refused(
        Array.from({ length: 62 }, () => site()),
        400,
        'VALIDATION_FAILED',
      )) !== undefined,
      true,
    );
    const short = await refused(
      [site({ planned_quantity: '7' }), site({ barangay_id: other.id, planned_quantity: '5' })],
      409,
      'RELIEF_SITE_SHORT',
    );
    assert.deepEqual(
      [short.warehouse_id, short.item_id, short.planned, short.giveable],
      [f.w.id, f.i.id, '12.000', '10.000'],
      'only the counted, unexpired batch with a known expiry counts',
    );

    // Set-aside stock is not giveable; an unrelated edit never fails because stock moved; changing the sites does.
    await setAside(lot, '3000');
    const seven = await edit(plan, { sites: [site({ planned_quantity: '7' })] });
    assert.equal(seven.statusCode, 200, seven.body);
    await setAside(lot, '5000');
    const renamed = await edit(seven.json(), { name: 'Generated renamed operation' });
    assert.equal(renamed.statusCode, 200, renamed.body);
    const resent = await edit(renamed.json(), {});
    assert.equal(resent.json().version, renamed.json().version, 'sending back the sites as read is no change');
    const { sites: _s, draft: _d, ...legacy } = strip(renamed.json());
    const legacyEdit = await edit(renamed.json(), { name: 'Generated legacy edit' }, legacy);
    assert.deepEqual(legacyEdit.json().sites, renamed.json().sites, 'left out, the sites stay');
    const more = await edit(legacyEdit.json(), { sites: [site({ planned_quantity: '6' })] });
    assert.equal(more.statusCode, 409, more.body);
    assert.deepEqual([more.json().error.code, more.json().error.details.giveable], ['RELIEF_SITE_SHORT', '5.000']);

    // A draft's plan is checked again when it starts.
    const draft = await create({ draft: true, sites: [site({ planned_quantity: '5' })] });
    assert.equal(draft.statusCode, 200, draft.body);
    await setAside(lot, '6000');
    const start = await edit(draft.json(), { draft: false });
    assert.equal(start.statusCode, 409, start.body);
    assert.equal(start.json().error.code, 'RELIEF_SITE_SHORT');
    const smaller = await edit(draft.json(), { draft: false, sites: [{ ...draft.json().sites[0], planned_quantity: '4' }] });
    assert.equal(smaller.statusCode, 200, smaller.body);
    assert.equal(smaller.json().status, 'open');
    const read = await f.call('GET', `/staff/relief-cycles/${smaller.json().id}/plan`, f.sa);
    assert.equal(read.statusCode, 200, read.body);
    assert.deepEqual(read.json().sites, [
      {
        id: smaller.json().sites[0].id,
        barangay_id: f.identity.barangay_id,
        warehouse_id: f.w.id,
        item_id: f.i.id,
        planned_quantity: '4.000',
        giveable_now: '4.000',
        approved_waiting: 0,
        held_quantity: '0.000',
        released_waiting: 0,
        released_waiting_quantity: '0.000',
        handed_out: 0,
        handed_out_quantity: '0.000',
        unit_code: 'synthetic_kg',
      },
    ]);
    assert.equal((await f.call('GET', `/staff/relief-cycles/${randomUUID()}/plan`, f.sa)).statusCode, 404);
    assert.equal((await f.call('GET', `/staff/relief-cycles/${smaller.json().id}/plan`, {})).statusCode, 401);
    const g = await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View'] } } },
    });
    assert.equal(g.statusCode, 200, g.body);
    const outside = await f.call(
      'GET',
      `/staff/relief-cycles/${smaller.json().id}/plan`,
      bearer(await signIn(app, 'viewer@milagros-admin.test')),
    );
    assert.equal(outside.statusCode, 403, outside.body);
    assert.equal(outside.json().error.code, 'RELIEF_OFFICE_OUT_OF_SCOPE', 'no relief office assignment');
  });
});

it('rules are not published for a draft operation; the plan counts its requests and names the hand-out warehouse', async () => {
  const clock = new ManualClock('2026-12-10T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { stock: '20.000' });
    const provenance = {
      source: 'Sample operation',
      checked_at: clock.now().toISOString(),
      expires_at: new Date(clock.now().getTime() + 86400000).toISOString(),
    };
    const draft = await f.okay('POST', '/staff/relief-cycles', f.sa, {
      client_uuid: randomUUID(),
      data: {
        office_id: f.office.id,
        code: randomUUID(),
        name: 'Sample planned operation',
        opens_at: clock.now().toISOString(),
        closes_at: provenance.expires_at,
        event_id: null,
        active: true,
        provenance,
        draft: true,
      },
    });
    const offered = async () =>
      ((await f.okay('GET', f.path + '?contract=' + RULES, f.reviewer)).options.cycles as { id: string }[]).map((c) => c.id);
    assert(!(await offered()).includes(draft.id), 'the rule form does not offer a draft');

    // One request whose pack left the warehouse, one approved and waiting, in the fixture's operation.
    const given = await f.approved();
    await f.reserve(given.id);
    await f.release(given.id);
    const waiting = await f.approved();
    const step2 = await f.operation(await f.intake());
    assert(
      step2.programs.every((p: { operations: { cycle: { id: string } }[] }) => p.operations.every((o) => o.cycle.id !== draft.id)),
      'step 2 never lists a draft',
    );
    assert.equal((await f.options(waiting.id)).site_warehouse_id, null, 'no plan, no suggestion');

    const cycle = await f.okay('GET', '/staff/relief-cycles/' + f.cycle.id, f.sa);
    const family = (await app.deps.store.repo(C.reliefIntakes).require(waiting.id)).barangay_id;
    const patched = await f.call('PATCH', '/staff/relief-cycles/' + f.cycle.id, f.sa, {
      client_uuid: randomUUID(),
      expected_version: cycle.version,
      data: {
        ...strip(cycle),
        sites: [{ id: randomUUID(), barangay_id: family, warehouse_id: f.warehouse.id, item_id: f.item.id, planned_quantity: '15' }],
      },
    });
    assert.equal(patched.statusCode, 200, patched.body);
    const planned = patched.json();
    const counted = async () =>
      (await f.okay('GET', `/staff/relief-cycles/${f.cycle.id}/plan`, f.sa)).sites.map((s: Record<string, unknown>) => [
        s.id,
        s.planned_quantity,
        s.giveable_now,
        s.approved_waiting,
        s.released_waiting,
        s.released_waiting_quantity,
        s.handed_out,
        s.handed_out_quantity,
      ]);
    // Portal batch (25 Dec 2026): a released pack is approved until it is received, as in the request list.
    const site = planned.sites[0].id;
    assert.deepEqual(await counted(), [[site, '15.000', '18.750', 2, 1, '1.250', 0, '0.000']]);
    await f.okay('POST', `/staff/relief-operations/${given.id}/receipts`, f.reviewer, await f.receiveBody(given.id));
    assert.deepEqual(await counted(), [[site, '15.000', '18.750', 1, 0, '0.000', 1, '1.250']]);
    assert.equal((await f.options(waiting.id)).site_warehouse_id, f.warehouse.id);

    // A rule naming a draft operation is shown as such and refused.
    await f.save({ ...f.form, cycle_id: draft.id });
    const context = await f.okay('GET', f.path + '?contract=' + RULES, f.reviewer);
    assert.deepEqual(
      context.head.draft.preview.issues.filter((i: { field: string }) => i.field === 'cycle_id').map((i: { code: string }) => i.code),
      ['RELIEF_OPERATION_DRAFT'],
    );
    const publish = await f.call('POST', f.path + '/publish', f.reviewer, {
      ...key(),
      expected_record_version: context.head.version,
      expected_draft_version: context.head.draft.version,
      expected_active_revision: context.head.active?.revision ?? null,
      reviewed_form_hash: context.head.draft.form_hash,
      reviewed_material_hash: 'a'.repeat(64),
    });
    assert.equal(publish.statusCode, 409, publish.body);
    assert.equal(publish.json().error.code, 'RELIEF_OPERATION_DRAFT');

    // Started, it is offered.
    const started = await f.call('PATCH', '/staff/relief-cycles/' + draft.id, f.sa, {
      client_uuid: randomUUID(),
      expected_version: draft.version,
      data: { ...strip(draft), draft: false },
    });
    assert.equal(started.statusCode, 200, started.body);
    assert((await offered()).includes(draft.id));
  } finally {
    await app.close();
  }
});

// Portal's "Change the plan" (25 Dec 2026): packs that left the warehouse still counted in the plan, so moving a hand-out day
// was refused once an operation was half done.
it('a started operation is checked only for what is still to be handed out; a draft being started for its whole plan', async () => {
  const clock = new ManualClock('2026-12-10T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { stock: '5.000' }),
      store = app.deps.store;
    const given = await f.approved();
    const barangay_id = (await store.repo(C.reliefIntakes).require(given.id)).barangay_id,
      other = (await store.repo(C.barangays).find({})).find((b) => b.id !== barangay_id)!;
    const site = (barangay: string, planned_quantity: string) => ({
      id: randomUUID(),
      barangay_id: barangay,
      warehouse_id: f.warehouse.id,
      item_id: f.item.id,
      planned_quantity,
    });
    const patch = async (id: string, data: Record<string, unknown>) => {
      const row = await f.okay('GET', '/staff/relief-cycles/' + id, f.sa);
      return f.call('PATCH', '/staff/relief-cycles/' + id, f.sa, {
        client_uuid: randomUUID(),
        expected_version: row.version,
        data: { ...strip(row), ...data },
      });
    };
    // The whole stock is planned: 1.250 for the family's barangay and 3.750 for the next one.
    const mine = site(barangay_id, '1.250'),
      next = site(other.id, '3.750');
    const saved = await patch(f.cycle.id, { sites: [mine, next] });
    assert.equal(saved.statusCode, 200, saved.body);

    // The first barangay is served: 3.750 is left. Only the other one's day changes, while the pack is on hold for the
    // family, once it left, and after the receipt.
    const day = (hours: number) => new Date(clock.now().getTime() + hours * 3600000).toISOString(),
      stock = async () => {
        const { sites } = await f.okay('GET', `/staff/relief-cycles/${f.cycle.id}/plan`, f.sa),
          s = sites.find((v: { id: string }) => v.id === mine.id);
        return [s.approved_waiting, s.held_quantity, s.released_waiting_quantity, s.handed_out_quantity, s.giveable_now];
      };
    assert.deepEqual(await stock(), [1, '0.000', '0.000', '0.000', '5.000']);
    await f.reserve(given.id);
    assert.deepEqual(await stock(), [1, '1.250', '0.000', '0.000', '3.750'], 'a held pack is off the free stock already');
    const held = await patch(f.cycle.id, { sites: [mine, { ...next, starts_at: day(1) }] });
    assert.equal(held.statusCode, 200, held.body);
    const tooMuch = await patch(f.cycle.id, { sites: [mine, { ...next, planned_quantity: '3.751' }] });
    assert.deepEqual([tooMuch.statusCode, tooMuch.json().error.code], [409, 'RELIEF_SITE_SHORT'], tooMuch.body);
    assert.deepEqual([tooMuch.json().error.details.planned, tooMuch.json().error.details.giveable], ['3.751', '3.750']);
    await f.release(given.id);
    assert.deepEqual(await stock(), [1, '0.000', '1.250', '0.000', '3.750']);
    const released = await patch(f.cycle.id, { sites: [mine, { ...next, starts_at: day(2) }] });
    assert.equal(released.statusCode, 200, released.body);
    await f.okay('POST', `/staff/relief-operations/${given.id}/receipts`, f.reviewer, await f.receiveBody(given.id));
    assert.deepEqual(await stock(), [0, '0.000', '0.000', '1.250', '3.750']);
    const received = await patch(f.cycle.id, { sites: [mine, { ...next, starts_at: day(3) }] });
    assert.equal(received.statusCode, 200, received.body);

    // More than is there is still refused, and a barangay that got more than its plan gives nothing to the others.
    for (const sites of [
      [mine, { ...next, planned_quantity: '3.751' }],
      [
        { ...mine, planned_quantity: '1.000' },
        { ...next, planned_quantity: '3.751' },
      ],
    ]) {
      const short = await patch(f.cycle.id, { sites });
      assert.equal(short.statusCode, 409, short.body);
      assert.deepEqual([short.json().error.code, short.json().error.details.giveable], ['RELIEF_SITE_SHORT', '3.750']);
      assert.equal(short.json().error.details.planned, '3.751');
    }

    // A draft is checked as before, for all of it, when its sites change and when it starts.
    const { sites: _s, ...cycle } = strip(await f.okay('GET', '/staff/relief-cycles/' + f.cycle.id, f.sa)),
      draft = await f.okay('POST', '/staff/relief-cycles', f.sa, {
        client_uuid: randomUUID(),
        data: { ...cycle, code: randomUUID(), draft: true, sites: [site(barangay_id, '3.750')] },
      });
    const more = await patch(draft.id, { sites: [site(barangay_id, '3.751')] });
    assert.equal(more.json().error.code, 'RELIEF_SITE_SHORT', more.body);
    const lot = await store.repo(C.reliefLots).require(f.lot.id);
    await store.repo(C.reliefLots).update(lot.id, { quarantined_atoms: '1' }, lot.version);
    const start = await patch(draft.id, { draft: false });
    assert.equal(start.statusCode, 409, start.body);
    assert.equal(start.json().error.details.planned, '3.750');
  } finally {
    await app.close();
  }
});
