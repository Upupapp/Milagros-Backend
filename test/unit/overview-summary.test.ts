// Q-51 summary sentences: no "0 …" or "₱0", plurals that follow the count, "now" for point-in-time figures, waits under
// a day in hours (UX-18, UX-40), filters named or the sentence left out (QA3-B04), no Draft as the stage (QA3-B05).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  advisorySummary,
  centreSummary,
  dokyuSummary,
  hoursBetween,
  incidentSummary,
  paymentSummary,
  residentSummary,
  tulongSummary,
  waited,
} from '../../src/modules/overview/summary.ts';

const ok = (data: unknown) => ({ status: 'available', data });
const stage = (status: string, open: number, since = '2026-10-01') => ({ status, open, oldest: open ? { since } : null });
const queue = (
  o: Partial<{
    open: number;
    decided: number;
    released: number;
    median: number | null;
    awaiting: number;
    stages: ReturnType<typeof stage>[];
  }>,
) =>
  ok({
    open: o.open ?? 0,
    decided_in_range: { total: o.decided ?? 0 },
    released_in_range: o.released ?? 0,
    turnaround: { median_working_days: o.median ?? null },
    awaiting_release: { total: o.awaiting ?? 0 },
    stages: o.stages ?? [],
  });

describe('overview summary sentences (Q-51)', () => {
  it('waits under a day read in hours', () => {
    assert.equal(waited(0), 'under 1 hour');
    assert.equal(waited(1), '1 hour');
    assert.equal(waited(5), '5 hours');
    assert.equal(waited(23), '23 hours');
    assert.equal(waited(24), '1 day');
    assert.equal(waited(57), '2 days');
    const at = '2026-12-25T07:04:00.000Z';
    assert.equal(waited(hoursBetween(at, '2026-12-25T07:03:00.000Z')), 'under 1 hour', 'a clock a little behind');
    assert.equal(waited(hoursBetween(at, '2026-12-25T08:03:59.000Z')), 'under 1 hour');
    assert.equal(waited(hoursBetween(at, '2026-12-25T10:49:00.000Z')), '3 hours', '3 h 45 min, not 5 hours');
    assert.equal(waited(hoursBetween(at, '2026-12-26T06:50:00.000Z')), '23 hours', 'not yet a day');
  });

  it('residents: "now" for the queue, hours for a short wait, the singular for one, a barangay named', () => {
    const v = (waiting: number, hours: number, verified: number, q = {}) =>
      residentSummary({ verification: ok({ waiting, oldest_waiting_hours: hours, verified_in_range: verified }) }, q);
    assert.deepEqual(v(6, 5, 5), [
      '6 residents are waiting for verification now; the oldest has waited 5 hours.',
      '5 residents were verified in this range.',
    ]);
    assert.deepEqual(v(1, 72, 1), [
      '1 resident is waiting for verification now; it has waited 3 days.',
      '1 resident was verified in this range.',
    ]);
    assert.deepEqual(v(0, 0, 0), ['No residents are waiting for verification now.', 'No residents were verified in this range.']);
    assert.deepEqual(v(2, 0, 0, { barangay: 'Tawad' }), [
      '2 residents in Barangay Tawad are waiting for verification now; the oldest has waited under 1 hour.',
      'No residents in Barangay Tawad were verified in this range.',
    ]);
    assert.deepEqual(residentSummary({ registrations: ok({ registered: 1 }) }, { barangay: 'Tawad' }), [
      '1 resident is registered in Barangay Tawad.',
    ]);
  });

  it('payments: no "₱0", only the non-zero problems, the method and barangay named', () => {
    const p = (failed: number, expired: number, refunded: number, q = {}) =>
      paymentSummary({ states: ok({ problems: { failed, expired, refunded } }) }, q)[0];
    assert.equal(p(0, 0, 0), 'No payments failed, expired or were refunded in this range.');
    assert.equal(p(1, 0, 0), '1 payment failed in this range.');
    assert.equal(p(2, 0, 1), '2 payments failed and 1 was refunded in this range.');
    assert.equal(p(1, 1, 1, { method: 'GCash' }), '1 payment by GCash failed, 1 expired and 1 was refunded in this range.');
    assert.equal(p(0, 0, 0, { method: 'Maya' }), 'No payments by Maya failed, expired or were refunded in this range.');
    const c = (net: number, payments: number, q = {}) => paymentSummary({ collections: ok({ net_centavos: net, payments }) }, q)[0];
    assert.equal(c(0, 0), 'No test payments were collected in this range.');
    assert.equal(
      c(0, 1, { method: 'Maya' }),
      '1 test payment by Maya was collected and refunded in full in this range.',
      'QA3-B04: never "₱0"',
    );
    assert.equal(c(12_345, 1), '₱123.45 was collected from 1 test payment in this range, net of refunds.');
    assert.equal(paymentSummary({ pending: ok({ pending: 1 }) }, { barangay: 'Tawad' })[0], '1 checkout in Barangay Tawad is pending now.');
    for (const s of [c(0, 1), c(0, 0), p(0, 0, 0)].map(String)) assert.ok(!s.includes('₱0') && !/\b0 /.test(s), s);
  });

  it('dokyu and tulong: no "0 …", "now" for open, no Draft as the stage, the service named', () => {
    assert.deepEqual(
      dokyuSummary({
        queue: queue({ open: 1, stages: [stage('Submitted', 1)], released: 1, median: 1 }),
        pickup: ok({ waiting: 1, oldest: [{ hours_waiting: 2 }] }),
      }),
      [
        '1 request is open now; it is at Submitted.',
        '1 request was released in this range, with a median of 1 working day from request to release.',
        '1 document is ready for pickup; it has waited 2 hours.',
      ],
    );
    assert.equal(
      dokyuSummary({ queue: queue({ open: 3, stages: [stage('Submitted', 3)] }) })[0],
      '3 requests are open now; all of them are at Submitted.',
    );
    // QA3-B05: a tie of one each never names Draft; it goes to the stage with the oldest request.
    assert.equal(
      dokyuSummary({
        queue: queue({
          open: 3,
          stages: [stage('Draft', 1, '2026-09-01'), stage('Submitted', 1, '2026-10-02'), stage('Mark to Release', 1, '2026-10-01')],
        }),
      })[0],
      '3 requests are open now; 1 of them is at Ready for pickup.',
    );
    assert.equal(
      dokyuSummary({ queue: queue({ open: 0, released: 2, median: 0 }) })[1],
      '2 requests were released in this range, with a median of less than one working day from request to release.',
    );
    assert.equal(
      dokyuSummary({ queue: queue({ open: 2, stages: [stage('Submitted', 2)] }) }, { service: 'Barangay Clearance', barangay: 'Tawad' })[0],
      '2 requests for Barangay Clearance in Barangay Tawad are open now; all of them are at Submitted.',
    );
    assert.deepEqual(
      tulongSummary({
        queue: queue({ open: 2, decided: 0, awaiting: 1 }),
        cash: ok({ cash_released_centavos: 0, cash_payouts_without_amount: 0 }),
      }),
      [
        '2 applications are open now, and none were decided in this range.',
        '1 approved application is waiting for release now.',
        'No cash was released in this range.',
      ],
    );
    assert.deepEqual(
      tulongSummary({ cash: ok({ cash_released_centavos: 500, cash_payouts_without_amount: 1 }) }),
      [],
      'a peso total missing payouts with no amount is not stated',
    );
    assert.equal(
      tulongSummary({ queue: queue({ open: 1, decided: 1 }) })[0],
      '1 application is open now, and 1 was decided in this range.',
    );
    assert.deepEqual(
      dokyuSummary({ queue: queue({ open: 1, stages: [stage('Submitted', 1)] }) }, { other: true }),
      [],
      'a filter no sentence can name leaves it out',
    );
  });

  it('sakuna: active now (QA3-B02), no "0 in Command & response" or "plus 0", the level named, other filters leave it out', () => {
    const inc = (c: number | null, l: number, q = {}) =>
      incidentSummary({ command: ok({ active_now: c }), legacy: ok({ open_now: l }) }, q)[0];
    assert.equal(inc(0, 0), 'No incidents are active now.');
    assert.equal(inc(2, 0), '2 incidents are active now.');
    assert.equal(inc(0, 1), '1 incident is active now, from the older app.');
    assert.equal(
      inc(2, 2, { barangay: 'Tawad' }),
      '4 incidents are active now in Barangay Tawad: 2 in Command & response and 2 from the older app.',
    );
    assert.equal(inc(null, 2), undefined, 'past the bound: no sentence');
    assert.equal(inc(2, 2, { other: true }), undefined, 'an incident type, source or event filter: no sentence');
    assert.equal(
      centreSummary({ roster: ok({ present_people: 1 }), listing: ok({ manual_occupancy: { items: [] } }) })[0],
      '1 person is checked in at evacuation centers now.',
    );
    assert.equal(
      centreSummary({ roster: ok({ present_people: 0 }), listing: ok({ manual_occupancy: { items: [{ reported_occupancy: 3 }] } }) })[0],
      'No people are checked in at evacuation centers now, plus 3 reported by hand.',
    );
    assert.deepEqual(
      centreSummary({ roster: ok({ present_people: 1 }), listing: ok({ manual_occupancy: { items: [] } }) }, { barangay: 'Tawad' }),
      [],
    );
    assert.equal(
      advisorySummary({ managed: ok({ in_effect_now: 0 }), legacy: ok({ in_effect_now: 0 }) }, { level: 'danger' })[0],
      'No danger advisories are in effect now.',
    );
    assert.equal(
      advisorySummary({ managed: ok({ in_effect_now: 1 }), legacy: ok({ in_effect_now: 0 }) })[0],
      '1 advisory is in effect now.',
    );
    // QA3-B03: a block that isn't available (denied, excluded, not exported) drops its sentence.
    assert.deepEqual(advisorySummary({ managed: { status: 'denied', data: null }, legacy: ok({ in_effect_now: 2 }) }), []);
    // QA-04 M3: older advisories are not on the board or in the library, so the sentence leaves them out.
    assert.equal(
      advisorySummary({ managed: ok({ in_effect_now: 1 }), legacy: ok({ in_effect_now: 1 }) })[0],
      '1 advisory is in effect now.',
    );
    assert.equal(
      advisorySummary({ managed: ok({ in_effect_now: 0 }), legacy: { status: 'denied', data: null } })[0],
      'No advisories are in effect now.',
    );
    assert.deepEqual(centreSummary({ roster: { status: 'denied', data: null }, listing: ok({ manual_occupancy: { items: [] } }) }), []);
  });
});
