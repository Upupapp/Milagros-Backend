// Relief plan 4.3 (owner's decisions D2, D3, 18 Dec 2026): the next pack date, in Manila days.
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { nextPackDay, type AllowanceRule } from '../../src/modules/relief-coverage/allowance.ts';

const rule = (period: AllowanceRule['period'], days: number | null = null): AllowanceRule => ({
  period,
  days,
  evacuation_centre_days: null,
  count_from: 'received',
  operation_cap: null,
  large_family: null,
});

it('rolling 7 days: a pack on 10 Dec opens the next on 17 Dec; the evacuation centre period is shorter', () => {
  assert.equal(nextPackDay(rule('rolling_days', 7), '2026-12-10', null), '2026-12-17');
  assert.equal(nextPackDay(rule('rolling_days', 7), '2026-12-10', 3), '2026-12-13');
  assert.equal(nextPackDay(rule('rolling_days', 7), '2026-12-28', null), '2027-01-04');
});
it('calendar week runs Monday to Sunday; calendar month opens on the 1st', () => {
  // 2026-12-13 is a Sunday, 2026-12-14 a Monday.
  assert.equal(nextPackDay(rule('calendar_week'), '2026-12-13', null), '2026-12-14');
  assert.equal(nextPackDay(rule('calendar_week'), '2026-12-14', null), '2026-12-21');
  assert.equal(nextPackDay(rule('calendar_month'), '2026-12-31', null), '2027-01-01');
  assert.equal(nextPackDay(rule('calendar_month'), '2026-02-01', null), '2026-03-01');
});
it('once per operation has no next date', () => {
  assert.equal(nextPackDay(rule('once_per_operation'), '2026-12-10', null), null);
});
