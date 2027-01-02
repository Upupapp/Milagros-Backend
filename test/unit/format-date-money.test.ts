import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  cellDate,
  cellDateTime,
  formatClock,
  formatDate,
  formatDateRange,
  formatDateTime,
  formatLongDate,
  formatLongDateTime,
  formatMonth,
} from '../../src/lib/format-date.ts';
import { formatCount, formatPeso, formatPesoAmount, pesoCell } from '../../src/lib/format-money.ts';

// Standards batch 1 (owner, 6 Dec 2026): dates, times and money in text people read.
describe('format-date', () => {
  it('shows an instant in Manila time, never UTC', () => {
    // 23 Nov 2026 16:30 UTC is 24 Nov 2026 00:30 in Manila.
    assert.equal(formatDate('2026-11-23T16:30:00.000Z'), '24 Nov 2026');
    assert.equal(formatDateTime('2026-11-23T16:30:00.000Z'), '24 Nov 2026, 12:30 AM');
    assert.equal(cellDate('2026-11-23T16:30:00.000Z'), '2026-11-24');
    assert.equal(cellDateTime('2026-11-23T16:30:00.000Z'), '2026-11-24 00:30');
    assert.equal(formatDateTime(new Date('2026-11-24T07:42:00.000Z')), '24 Nov 2026, 3:42 PM');
    assert.equal(formatDateTime('2026-11-24T15:42:00+08:00'), '24 Nov 2026, 3:42 PM');
  });
  it('takes a calendar date as that day, with no zone shift', () => {
    assert.equal(formatDate('2026-11-24'), '24 Nov 2026');
    assert.equal(formatDate('2026-01-05'), '5 Jan 2026');
    assert.equal(cellDate('2026-11-24'), '2026-11-24');
    assert.equal(formatLongDate('2026-11-24'), '24 November 2026');
  });
  it('is day first, never month first', () => {
    for (const s of [formatDate('2026-11-24'), formatDateTime('2026-11-24T07:42:00Z'), formatLongDate('2026-11-24')]) {
      assert.match(s, /^24 Nov/);
      assert.doesNotMatch(s, /Nov(ember)? 24|11\/24/);
    }
  });
  it('uses a 12-hour clock with AM/PM, no leading zero, and no zone label', () => {
    assert.equal(formatDateTime('2026-11-23T16:00:00Z'), '24 Nov 2026, 12:00 AM'); // midnight
    assert.equal(formatDateTime('2026-11-24T04:00:00Z'), '24 Nov 2026, 12:00 PM'); // noon
    assert.equal(formatDateTime('2026-11-24T01:05:00Z'), '24 Nov 2026, 9:05 AM');
    assert.equal(formatDateTime('2026-11-24T15:59:00Z'), '24 Nov 2026, 11:59 PM');
    assert.doesNotMatch(formatDateTime('2026-11-24T07:42:00Z'), /PHT|UTC|\+8/);
    assert.equal(formatClock('08:00'), '8:00 AM');
    assert.equal(formatClock('13:30'), '1:30 PM');
    assert.equal(formatClock('00:15'), '12:15 AM');
    assert.equal(formatClock('12:00'), '12:00 PM');
    assert.equal(formatClock('7:05'), '7:05 AM');
    assert.equal(formatClock('Whole day'), 'Whole day');
  });
  it('writes printed documents and certificates in the long form', () => {
    assert.equal(formatLongDate('2026-11-24T07:42:00Z'), '24 November 2026');
    assert.equal(formatLongDate('2026-09-01'), '1 September 2026');
    assert.equal(formatLongDateTime('2026-11-24T07:42:00Z'), '24 November 2026, 3:42 PM');
  });
  it('writes CSV/XLSX cells as YYYY-MM-DD and YYYY-MM-DD HH:mm (24-hour, Manila)', () => {
    assert.equal(cellDateTime('2026-11-20T10:00:00.000Z'), '2026-11-20 18:00');
    assert.equal(cellDateTime('2026-01-01T00:05:00.000Z'), '2026-01-01 08:05');
    assert.equal(cellDate(new Date('2026-12-31T16:00:00Z')), '2027-01-01');
  });
  it('joins two dates into one label', () => {
    assert.equal(formatDateRange('2026-10-07'), '7 Oct 2026');
    assert.equal(formatDateRange('2026-10-07', null), '7 Oct 2026');
    assert.equal(formatDateRange('2026-10-07', '2026-10-07'), '7 Oct 2026');
    assert.equal(formatDateRange('2026-10-14', '2026-10-15'), '14–15 Oct 2026');
    assert.equal(formatDateRange('2026-11-30', '2026-12-01'), '30 Nov – 1 Dec 2026');
    assert.equal(formatDateRange('2026-12-30', '2027-01-02'), '30 Dec 2026 – 2 Jan 2027');
  });
  it('writes a month in full, and only a year as that year ("4Ps member since")', () => {
    assert.equal(formatMonth('2019-03'), 'March 2019');
    assert.equal(formatMonth('2008-12'), 'December 2008');
    assert.equal(formatMonth('2019'), '2019');
    assert.equal(formatMonth(null), '');
    assert.equal(formatMonth(undefined), '');
  });
  it('gives back a value it cannot read, unchanged', () => {
    assert.equal(formatDate('not a date'), 'not a date');
    assert.equal(formatDateTime(''), '');
    assert.equal(cellDateTime('2026-13-45'), '2026-13-45');
  });
});

describe('format-money', () => {
  it('shows ₱ with thousands commas and always two decimals', () => {
    assert.equal(formatPeso(123_400), '₱1,234.00');
    assert.equal(formatPeso(25_000), '₱250.00');
    assert.equal(formatPeso(0), '₱0.00');
    assert.equal(formatPeso(5), '₱0.05');
    assert.equal(formatPeso(150_050), '₱1,500.50');
    assert.equal(formatPeso(123_456_789_00), '₱123,456,789.00');
    assert.equal(formatPeso(1_000_000_000_000), '₱10,000,000,000.00');
    assert.equal(formatPeso(-123_400), '-₱1,234.00');
  });
  it('takes pesos too, rounded to the centavo', () => {
    assert.equal(formatPesoAmount(1500), '₱1,500.00');
    assert.equal(formatPesoAmount(1500.5), '₱1,500.50');
    assert.equal(formatPesoAmount(0.1 + 0.2), '₱0.30');
    assert.equal(formatPesoAmount(1_000_000), '₱1,000,000.00');
  });
  it('writes a CSV money cell as a plain number', () => {
    assert.equal(pesoCell(123_400), '1234.00');
    assert.equal(pesoCell(5), '0.05');
    assert.equal(pesoCell(-25_050), '-250.50');
  });
  it('writes counts with thousands commas', () => {
    assert.equal(formatCount(12_345), '12,345');
    assert.equal(formatCount(999), '999');
    assert.equal(formatCount(1_000_000), '1,000,000');
    assert.equal(formatCount(-4_321), '-4,321');
    assert.equal(formatCount(0), '0');
  });
});
