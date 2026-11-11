// Q-51 summary sentences: no "0 …" wording, plurals that follow the count, and waits under a day in hours (UX-18).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { advisorySummary, centreSummary, dokyuSummary, incidentSummary, paymentSummary, residentSummary, tulongSummary, waited } from '../../src/modules/overview/summary.ts';

const ok = (data: unknown) => ({ status: 'available', data });
const queue = (o: Partial<{ open: number; decided: number; released: number; median: number | null; awaiting: number; stages: Array<{ status: string; open: number }> }>) => ok({
  open: o.open ?? 0, decided_in_range: { total: o.decided ?? 0 }, released_in_range: o.released ?? 0, turnaround: { median_working_days: o.median ?? null },
  awaiting_release: { total: o.awaiting ?? 0 }, stages: o.stages ?? [],
});

describe('overview summary sentences (Q-51)', () => {
  it('waits under a day read in hours', () => {
    assert.equal(waited(0), 'less than an hour');
    assert.equal(waited(0.01), 'less than an hour');
    assert.equal(waited(1 / 24), '1 hour');
    assert.equal(waited(5 / 24), '5 hours');
    assert.equal(waited(1), '1 day');
    assert.equal(waited(2.4), '2 days');
  });

  it('residents: hours for a short wait, the singular for one', () => {
    const v = (waiting: number, days: number, verified: number) => residentSummary({ verification: ok({ waiting, oldest_waiting_days: days, verified_in_range: verified }) });
    assert.deepEqual(v(6, 0.2, 5), ['6 residents are waiting for verification; the oldest has waited 5 hours.', '5 residents were verified in this range.']);
    assert.deepEqual(v(1, 3, 1), ['1 resident is waiting for verification; it has waited 3 days.', '1 resident was verified in this range.']);
    assert.deepEqual(v(0, 0, 0), ['No residents are waiting for verification.', 'No residents were verified in this range.']);
    assert.deepEqual(residentSummary({ registrations: ok({ registered: 1 }) }), ['1 resident is registered.']);
  });

  it('payments: only the non-zero problems, or one "No …" sentence', () => {
    const p = (failed: number, expired: number, refunded: number) => paymentSummary({ states: ok({ problems: { failed, expired, refunded } }) })[0];
    assert.equal(p(0, 0, 0), 'No payments failed, expired or were refunded.');
    assert.equal(p(1, 0, 0), '1 payment failed.');
    assert.equal(p(2, 0, 1), '2 payments failed and 1 was refunded.');
    assert.equal(p(0, 3, 2), '3 payments expired and 2 were refunded.');
    assert.equal(p(1, 1, 1), '1 payment failed, 1 expired and 1 was refunded.');
    assert.equal(p(0, 0, 1), '1 payment was refunded.');
    assert.deepEqual(paymentSummary({ collections: ok({ net_centavos: 0, payments: 0 }), pending: ok({ pending: 1 }) }), ['No test payments were collected in this range.', '1 checkout is pending.']);
    assert.equal(paymentSummary({ collections: ok({ net_centavos: 12_345, payments: 1 }) })[0], '₱123.45 was collected from 1 test payment in this range, net of refunds.');
  });

  it('dokyu and tulong: no "0 …", the singular for one, all-in-one-stage said plainly', () => {
    assert.deepEqual(dokyuSummary({ queue: queue({ open: 1, stages: [{ status: 'Submitted', open: 1 }], released: 1, median: 1 }), pickup: ok({ waiting: 1, oldest: [{ days_waiting: 0.1 }] }) }),
      ['1 request is open; it is at Submitted.', '1 request was released in this range, with a median of 1 working day from request to release.', '1 document is marked to release and waiting for pickup; it has waited 2 hours.']);
    assert.equal(dokyuSummary({ queue: queue({ open: 3, stages: [{ status: 'Submitted', open: 3 }] }) })[0], '3 requests are open; all of them are at Submitted.');
    assert.equal(dokyuSummary({ queue: queue({ open: 5, stages: [{ status: 'Submitted', open: 1 }, { status: 'Approved', open: 4 }] }) })[0], '5 requests are open; 4 of them are at Approved.');
    assert.equal(dokyuSummary({ queue: queue({ open: 0, released: 2, median: 0 }) })[1], '2 requests were released in this range, with a median of less than one working day from request to release.');
    assert.deepEqual(tulongSummary({ queue: queue({ open: 2, decided: 0, awaiting: 1 }), cash: ok({ cash_released_centavos: 0 }) }),
      ['2 applications are open, and none were decided in this range.', '1 approved application is waiting for release.', 'No cash was released in this range.']);
    assert.equal(tulongSummary({ queue: queue({ open: 1, decided: 1 }) })[0], '1 application is open, and 1 was decided in this range.');
  });

  it('sakuna: no "0 in command" or "plus 0"', () => {
    const inc = (c: number, n: number, a: number) => incidentSummary({ command: ok({ resolution: { active: c } }), legacy: ok({ by_status: { New: n, Acknowledged: a } }) })[0];
    assert.equal(inc(0, 0, 0), 'No incidents are active.');
    assert.equal(inc(2, 0, 0), '2 incidents are active, all in command.');
    assert.equal(inc(0, 1, 0), '1 incident is active, from the older app.');
    assert.equal(inc(2, 1, 1), '4 incidents are active: 2 in command and 2 from the older app.');
    assert.equal(centreSummary({ roster: ok({ present_people: 1 }), listing: ok({ manual_occupancy: { items: [] } }) })[0], '1 person is checked in at evacuation centres.');
    assert.equal(centreSummary({ roster: ok({ present_people: 0 }), listing: ok({ manual_occupancy: { items: [{ reported_occupancy: 3 }] } }) })[0], 'No people are checked in at evacuation centres, plus 3 reported by hand.');
    assert.equal(advisorySummary({ managed: ok({ in_effect_now: 1 }), legacy: ok({ in_effect_now: 0 }) })[0], '1 advisory is in effect.');
    // A block that isn't available drops its sentence.
    assert.deepEqual(advisorySummary({ managed: { status: 'denied', data: null }, legacy: ok({ in_effect_now: 2 }) }), []);
  });
});
