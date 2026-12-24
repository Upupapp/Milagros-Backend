// 25 Dec 2026: after a typhoon thousands of relief requests are open at once. The previews of who closing an operation or
// stopping a program affects, and the dashboard's count of requests to review, gave up past 500. Sample data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { buildDemoApp } from '../helpers.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';

it('counts every open request: closing an operation, stopping a program, and the dashboard', async () => {
  const app = await buildDemoApp({}, { clock: new ManualClock('2026-12-25T02:00:00.000Z') }),
    { store } = app.deps;
  try {
    const f = await physicalFixture(app, { stock: '20.000' });
    const reviewing = await f.intake();
    await f.okay('POST', '/staff/relief-operations/' + reviewing + '/mapping', f.reviewer, f.mapBody(await f.operation(reviewing)));
    const { id: _id, version: _v, created_at: _c, updated_at: _u, ...intake } = await store.repo(C.reliefIntakes).require(reviewing);
    const { mapping } = (await store.repo(C.reliefOperations).findOne({ intake_id: reviewing }))!;
    const elsewhere = {
      ...mapping,
      cycle: { ...mapping.cycle, id: randomUUID() },
      program: { ...mapping.program, key: 'another-program' },
    };
    /** `n` more requests like the first one, for its operation unless `chosen` says otherwise (null: none chosen yet). */
    const more = (n: number, patch: Partial<typeof intake>, chosen: typeof mapping | null = mapping) =>
      store.run(async (tx) => {
        const rows = await tx.repo(C.reliefIntakes).insertMany(Array.from({ length: n }, () => ({ ...intake, ...patch })));
        if (chosen) await tx.repo(C.reliefOperations).insertMany(rows.map((r) => ({ intake_id: r.id, mapping: chosen })));
      });
    const counts = async () => {
      const close = await f.okay('GET', '/staff/relief-cycles/' + f.cycle.id + '/close-impact', f.reviewer);
      const stop = await f.okay('GET', f.path + '/revoke-impact?contract=S07-PROGRAM-RULES-2', f.reviewer);
      const summary = await f.okay('GET', '/staff/sakuna-analytics/summary', f.sa);
      return {
        close: [close.approved, close.released, close.under_review, close.waiting],
        stop: [stop.under_review, stop.waiting],
        dashboard: [summary.relief.data.pending_review, summary.relief.data.pending_review_reason],
      };
    };
    assert.deepEqual(await counts(), { close: [0, 0, 1, 0], stop: [1, 0], dashboard: [1, null] });
    await more(501, {});
    await more(40, { stage: 'appeal_under_review' });
    await more(3, { stage: 'make_up_pending' });
    await more(20, { stage: 'approved' });
    await more(10, { stage: 'reserved' });
    // Out of the warehouse and not recorded as received: still approved, and named once more as released.
    await more(5, { stage: 'released' });
    await more(2, { stage: 'delivery_recorded' });
    // The family has it: in neither figure.
    await more(8, { stage: 'received' });
    await more(20, { stage: 'waiting', eligible_from: '2027-01-02' });
    await more(10, { stage: 'waiting', eligible_from: '2026-12-24' });
    // Another operation's, ones with none chosen yet, and closed ones.
    await more(7, {}, elsewhere);
    await more(5, { program_key: null }, null);
    await more(9, { stage: 'declined' });
    assert.deepEqual(await counts(), {
      close: [37, 7, 545, 30],
      stop: [545, 30],
      dashboard: [1 + 501 + 40 + 3 + 10 + 7 + 5, null],
    });
  } finally {
    await app.close();
  }
});
