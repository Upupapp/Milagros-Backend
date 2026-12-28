// Relief plan 4.3 (owner's decisions D2, D3, 18 Dec 2026): the next pack date, in Manila days.
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { allowanceText, nextPackDay, type AllowanceRule } from '../../src/modules/relief-coverage/allowance.ts';
import { amountWords } from '../../src/modules/relief/quantity.ts';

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

// 28 Dec 2026: "Each family gets 1 packs of Family food pack every 7 days", to a family in a center, whose next pack is after 3.
const policy = (amount: string, unit_code: string, unit: 'canonical_family' | 'canonical_person' = 'canonical_family') =>
  ({
    items: [{ quantity_rule: { kind: 'exact', amount }, unit: { unit_code, precision: 0, item_version: 1 } }],
    coverage: { unit },
  }) as unknown as Parameters<typeof allowanceText>[1];

it('an amount reads as people say it, however the office wrote the unit', () => {
  for (const [amount, unit, words] of [
    ['1', 'packs', '1 pack'],
    ['1.000', 'pack', '1 pack'],
    ['2', 'pack', '2 packs'],
    ['15', 'packs', '15 packs'],
    ['0', 'packs', '0 packs'],
    ['1', 'boxes', '1 box'],
    ['3', 'food pouch', '3 food pouches'],
    ['2', 'PACK', '2 PACKS'],
    ['1.250', 'kg', '1.25 kg'],
    ['25', 'pc', '25 pc'],
    ['1', 'glass', '1 glass'],
  ] as const)
    assert.equal(amountWords(amount, unit), words);
});
it('the allowance says 1 pack, and in an evacuation center the days that count there', () => {
  const rolling = { ...rule('rolling_days', 7), evacuation_centre_days: 3 },
    say = (stay: Parameters<typeof allowanceText>[3] = null) => allowanceText(rolling, policy('1', 'packs'), 'Family food pack', stay);
  assert.equal(say(), 'Each family gets 1 pack of Family food pack every 7 days');
  assert.equal(
    say({ days: 3, reader: 'resident' }),
    'Your family gets 1 pack of Family food pack every 3 days while you stay in an evacuation center',
  );
  assert.equal(
    say({ days: 3, reader: 'staff' }),
    'This family gets 1 pack of Family food pack every 3 days while it stays in an evacuation center (every 7 days elsewhere)',
  );
  assert.equal(
    allowanceText(rolling, policy('2', 'packs', 'canonical_person'), 'Rice', { days: 1, reader: 'resident' }),
    'Each person gets 2 packs of Rice every 1 day while you stay in an evacuation center',
  );
  assert.equal(
    allowanceText(rule('once_per_operation'), policy('1', 'packs'), 'Family food pack'),
    'Each family gets 1 pack of Family food pack once in this operation',
  );
});
