// 25 Dec 2026: an operation's site plan was refused once its barangays had more than 2,000 approved or given-out relief
// requests, which one typhoon passes. Sample data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { buildDemoApp } from '../helpers.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';

it('counts every request of an operation on its site plan, past 2,000', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-12-25T02:00:00.000Z') }),
    { store } = app.deps;
  try {
    const f = await physicalFixture(app, { stock: '20.000' });
    const given = await f.approved();
    await f.reserve(given.id);
    await f.release(given.id);
    const { id: _id, version, created_at: _c, updated_at: _u, ...intake } = await store.repo(C.reliefIntakes).require(given.id);
    const { mapping } = (await store.repo(C.reliefOperations).findOne({ intake_id: given.id }))!;
    const { data } = (await store.repo(C.reliefPhysicalStates).findOne({ intake_id: given.id }))!;
    await store.repo(C.reliefIntakes).update(given.id, { stage: 'received' }, version);

    const {
      id: _i,
      version: cycleVersion,
      created_at: _a,
      updated_at: _b,
      status: _s,
      ...cycle
    } = await f.okay('GET', '/staff/relief-cycles/' + f.cycle.id, f.sa);
    const planned = await f.call('PATCH', '/staff/relief-cycles/' + f.cycle.id, f.sa, {
      client_uuid: randomUUID(),
      expected_version: cycleVersion,
      data: {
        ...cycle,
        sites: [
          {
            id: randomUUID(),
            barangay_id: intake.barangay_id,
            warehouse_id: f.warehouse.id,
            item_id: f.item.id,
            planned_quantity: '15',
          },
        ],
      },
    });
    assert.equal(planned.statusCode, 200, planned.body);
    const counts = async () => {
      const [site] = (await f.okay('GET', `/staff/relief-cycles/${f.cycle.id}/plan`, f.sa)).sites;
      return [site.approved_waiting, site.handed_out, site.handed_out_quantity];
    };
    assert.deepEqual(await counts(), [0, 1, '1.250']);

    /** `n` more requests like the first one, at this stage, for its operation unless `chosen` is another. */
    const more = (n: number, stage: 'approved' | 'received', chosen: typeof mapping = mapping) =>
      store.run(async (tx) => {
        const rows = await tx.repo(C.reliefIntakes).insertMany(Array.from({ length: n }, () => ({ ...intake, stage })));
        await tx.repo(C.reliefOperations).insertMany(rows.map((r) => ({ intake_id: r.id, mapping: chosen })));
        if (stage === 'received') await tx.repo(C.reliefPhysicalStates).insertMany(rows.map((r) => ({ intake_id: r.id, data })));
      });
    await more(2001, 'approved');
    await more(3, 'received');
    await more(5, 'approved', { ...mapping, cycle: { ...mapping.cycle, id: randomUUID() } });
    assert.deepEqual(await counts(), [2001, 4, '5.000']);
  } finally {
    await app.close();
  }
});
