// Relief distribution report (owner, 1 Dec 2026): relief releases in a period by barangay and by item, with totals and
// the newest releases, under the gate and scope of the Sakuna overview's relief block; and its .xlsx/.pdf export.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';
import { fileSlug } from '../../src/lib/file-names.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { machineWords, pdfTextOf, workbookText } from '../file-text.ts';

const PATH = '/staff/sakuna-analytics/relief-distribution';

describe('Relief distribution report (owner, 1 Dec 2026)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  beforeEach(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  afterEach(() => app.close());
  const get = async (path: string, h: H = sa, status = 200) => {
    const r = await call('GET', path, h);
    assert.equal(r.statusCode, status, r.body);
    return r.json();
  };
  const grant = async (scope: 'lgu' | string[], tabs: Record<string, unknown>) => {
    const r = await call('PUT', '/staff/users/viewer/grants', sa, { scope, tabs });
    assert.equal(r.statusCode, 200, r.body);
    return bearer(await signIn(app, staff('viewer')));
  };

  /** One real release, then three more from the same warehouse: two to the same barangay (one a second family), one elsewhere. */
  async function releases() {
    const f = await physicalFixture(app);
    const a = await f.approved();
    await f.reserve(a.id);
    await f.release(a.id);
    const store = app.deps.store;
    const movement = (await store.repo(C.reliefStockMovements).find({ where: { kind: 'stock_release' } }))[0]!;
    const command = (await store.repo(C.reliefPhysicalCommands).find({ where: { intake_id: a.id } })).find((c) => c.kind === 'release')!;
    const intake = await store.repo(C.reliefIntakes).require(a.id);
    const operation = (await store.repo(C.reliefOperations).findOne({ intake_id: a.id }))!;
    const cycle = await store.repo(C.reliefCycles).require(operation.mapping.cycle.id);
    const home = await store.repo(C.barangays).require(command.authorization.barangay_id);
    const away = (await store.repo(C.barangays).find({})).find((b) => b.id !== home.id)!;
    const strip = <T extends { id: string; version: number; created_at: string; updated_at: string }>(r: T) => {
      const { id: _i, version: _v, created_at: _c, updated_at: _u, ...rest } = r;
      return rest;
    };
    const plainCycle = await store.repo(C.reliefCycles).insert({ ...strip(cycle), code: `SYN-${randomUUID()}`, event_id: null });
    let copies = 0;
    const copy = async (quantity: string, o: { newFamily?: boolean; barangay?: string; cycleId?: string } = {}) => {
      let intakeId = intake.id;
      if (o.newFamily) {
        const i = await store
          .repo(C.reliefIntakes)
          .insert({ ...strip(intake), family_id: randomUUID(), barangay_id: o.barangay ?? intake.barangay_id });
        intakeId = i.id;
        await store.repo(C.reliefOperations).insert({
          ...strip(operation),
          intake_id: i.id,
          mapping: { ...operation.mapping, cycle: { ...operation.mapping.cycle, id: o.cycleId ?? cycle.id } },
        });
      }
      const uuid = randomUUID();
      await store.repo(C.reliefPhysicalCommands).insert({
        ...strip(command),
        client_uuid: uuid,
        intake_id: intakeId,
        authorization: { ...command.authorization, barangay_id: o.barangay ?? command.authorization.barangay_id },
      });
      await store.repo(C.reliefStockMovements).insert({
        ...strip(movement),
        command_uuid: uuid,
        movement_id: randomUUID(),
        recorded_at: new Date(Date.parse(movement.recorded_at) + 60_000 * ++copies).toISOString(),
        lot_before_version: movement.lot_before_version + 100 + copies,
        lot_after_version: movement.lot_after_version + 100 + copies,
        quantity,
      });
    };
    await copy('2.500', { newFamily: true });
    await copy('0.125');
    await copy('1.000', { newFamily: true, barangay: away.id, cycleId: plainCycle.id });
    const item = await store.repo(C.reliefItems).require(movement.item_id);
    return { movement, home, away, item, cycle };
  }
  const add = (...v: string[]) => (v.reduce((t, x) => t + Math.round(Number(x) * 1000), 0) / 1000).toFixed(3);

  it('by barangay and by item, with totals and the newest releases first; no family is named', async () => {
    const { movement, home, away, item } = await releases();
    const unit = movement.unit.unit_code;
    const body = await get(PATH);
    assert.equal(body.contract, 'sakuna-relief-distribution-v1');
    assert.equal(body.authority, 'test_only');
    assert.deepEqual(body.totals, { releases: 4, families: 3, releases_without_family: 0, barangays: 2 });
    assert.deepEqual(body.by_barangay, [
      {
        barangay_id: home.id,
        barangay: home.name,
        releases: 3,
        families: 2,
        items: [{ item_id: item.id, item: item.name, unit, quantity: add(movement.quantity, '2.500', '0.125'), releases: 3 }],
      },
      {
        barangay_id: away.id,
        barangay: away.name,
        releases: 1,
        families: 1,
        items: [{ item_id: item.id, item: item.name, unit, quantity: '1.000', releases: 1 }],
      },
    ]);
    assert.deepEqual(body.by_item, [
      {
        item_id: item.id,
        item: item.name,
        unit,
        quantity: add(movement.quantity, '2.500', '0.125', '1.000'),
        releases: 4,
        families: 3,
        barangays: 2,
      },
    ]);
    assert.deepEqual(
      body.newest.map((x: { barangay: string; quantity: string }) => [x.barangay, x.quantity]),
      [
        [away.name, '1.000'],
        [home.name, '0.125'],
        [home.name, '2.500'],
        [home.name, movement.quantity],
      ],
    );
    assert.ok(!JSON.stringify(body.newest).includes('family'), 'no family is named');
    assert.deepEqual(body.left_out, { no_barangay_recorded: 0, outside_your_barangays: 0 });
    // The summary's relief block counts the same releases.
    assert.equal((await get('/staff/sakuna-analytics/summary')).relief.data.releases_in_range, body.totals.releases);
  });

  it('the barangay, disaster and date filters; validation', async () => {
    const { home, away, cycle } = await releases();
    const one = await get(`${PATH}?barangay_ids=${away.id}`);
    assert.deepEqual(one.filters, { barangay_ids: [away.id], event_id: null });
    assert.deepEqual([one.totals.releases, one.by_barangay.map((b: { barangay: string }) => b.barangay)], [1, [away.name]]);
    assert.equal(one.by_item[0].quantity, '1.000');
    const both = await get(`${PATH}?barangay_ids=${home.id},${away.id}`);
    assert.equal(both.totals.releases, 4);
    const event = randomUUID();
    await app.deps.store.repo(C.reliefCycles).update(cycle.id, { event_id: event });
    const linked = await get(`${PATH}?event_id=${event}`);
    assert.deepEqual([linked.totals.releases, linked.by_barangay.map((b: { barangay: string }) => b.barangay)], [3, [home.name]]);
    const none = await get(`${PATH}?event_id=none`);
    assert.deepEqual(
      none.by_barangay.map((b: { barangay: string }) => b.barangay),
      [away.name],
    );
    const past = await get(`${PATH}?from=2020-01-01&to=2020-01-31`);
    assert.deepEqual([past.totals.releases, past.by_barangay, past.by_item, past.newest], [0, [], [], []]);
    assert.equal((await call('GET', `${PATH}?barangay_ids=a,,b`, sa)).statusCode, 400);
    const unknown = await call('GET', `${PATH}?barangay_ids=${randomUUID()}`, sa);
    assert.equal(unknown.statusCode, 400, unknown.body);
    assert.equal((await call('GET', `${PATH}?event_id=flood`, sa)).statusCode, 400);
  });

  it('Relief & logistics gate and Sakuna barangay scope', async () => {
    const { home, away } = await releases();
    // No Relief & logistics: refused.
    const noRelief = await grant('lgu', { sakuna: { subs: ['reports-and-executive'], items: { 'Reports & executive': ['View'] } } });
    assert.equal((await call('GET', PATH, noRelief)).statusCode, 403);
    // Scoped to the warehouse's barangay: the other barangay is left out, counted, never named.
    const scoped = await grant([home.name], { sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View'] } } });
    const mine = await get(PATH, scoped);
    assert.deepEqual(
      mine.by_barangay.map((b: { barangay: string }) => b.barangay),
      [home.name],
    );
    assert.deepEqual(mine.left_out, { no_barangay_recorded: 0, outside_your_barangays: 1 });
    assert.ok(!JSON.stringify(mine).includes(away.name));
    assert.equal((await call('GET', `${PATH}?barangay_ids=${away.id}`, scoped)).statusCode, 403);
  });

  it('exports as .xlsx and .pdf with Export reports on Reports & executive, audited', async () => {
    const { home, cycle } = await releases();
    const download = (path: string, h: H) => app.inject({ method: 'GET', url: `/api/v1${path}`, headers: h });
    const x = await download(`/staff/sakuna-exports/relief-distribution?format=xlsx&barangay_ids=${home.id}`, sa);
    assert.equal(x.statusCode, 200, x.body);
    // Standards batch 4: one barangay chosen, so its name is in the file name.
    assert.match(
      String(x.headers['content-disposition']),
      new RegExp(`filename="milagros-sakuna-relief-distribution-${fileSlug(home.name)}-\\d{4}-\\d{2}-\\d{2}\\.xlsx"`),
    );
    // Totals, one barangay, its one item, one item row and three newest releases.
    assert.equal(x.headers['x-export-rows'], '7');
    const p = await download('/staff/sakuna-exports/relief-distribution?format=pdf', sa);
    assert.equal(p.statusCode, 200, p.body);
    assert.equal(p.headers['content-type'], 'application/pdf');
    const audit = await app.deps.store.repo(C.auditLog).find({ where: { action: 'sakuna.export' } });
    assert.deepEqual(
      audit.map((a) => (a.after as { dataset: string }).dataset),
      ['relief-distribution', 'relief-distribution'],
    );
    // Edge check P4 (25 Dec 2026): a file for one disaster says which, by its name and dates, never by its id.
    const made = await call('POST', '/staff/disasters', sa, {
      client_uuid: randomUUID(),
      name: 'Sample typhoon',
      hazard: 'typhoon',
      level: 'signal_1',
      state: 'active',
      started_on: '2026-09-22',
      source: 'Sample bulletin',
    });
    assert.equal(made.statusCode, 201, made.body);
    const event = made.json().id as string;
    await app.deps.store.repo(C.reliefCycles).update(cycle.id, { event_id: event });
    for (const [id, line] of [
      [event, 'Disaster: Sample typhoon (since 22 Sep 2026)'],
      [randomUUID(), 'Disaster: not named here, because you cannot open it'],
      ['none', 'Disaster: reports not linked to a disaster'],
    ] as const) {
      const query = `/staff/sakuna-exports/relief-distribution?event_id=${id}&barangay_ids=${home.id}&format=`;
      const files = [
        workbookText((await download(query + 'xlsx', sa)).rawPayload),
        pdfTextOf((await download(query + 'pdf', sa)).rawPayload),
      ];
      for (const text of files) {
        assert.ok(text.includes(line), line);
        assert.ok(text.includes(`Filters: Barangay: ${home.name}`));
        assert.deepEqual(machineWords(text), []);
      }
    }
    // Relief & logistics View alone does not export the report.
    const reader = await grant('lgu', {
      sakuna: {
        subs: ['relief-and-logistics', 'reports-and-executive'],
        items: { 'Relief & logistics': ['View'], 'Reports & executive': ['View'] },
      },
    });
    const refused = await download('/staff/sakuna-exports/relief-distribution?format=xlsx', reader);
    assert.equal(refused.statusCode, 403);
    assert.equal(JSON.parse(refused.body).error.code, 'EXPORT_NOT_GRANTED');
  });
});
