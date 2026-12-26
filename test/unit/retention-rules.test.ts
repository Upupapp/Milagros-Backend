/**
 * What the daily clean-up decides (26 Dec 2026): which rule counts, when a new one starts, and for each kind of record
 * everything that makes it stay. A resident's deletion request and the number on the settings page ask the same `decide`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PaymentRow, RequestRow } from '../../src/data/collections.ts';
import { DONE_STATUSES } from '../../src/modules/requests/dto.ts';
import {
  decide,
  minDays,
  RETENTION_RECORDS,
  ruleState,
  savedAs,
  stopped,
  withStarts,
  type RetentionRule,
  type SavedRule,
  type Subject,
} from '../../src/modules/retention/rules.ts';
import { incidentRow, paymentRow, receiptOf, refunded, requestRow, shift, verificationRow } from '../retention-fixtures.ts';

const NOW = '2027-06-01T08:00:00.000Z';
const now = new Date(NOW);

/** A rule as staff set it: delete after so many days, or keep (null). */
const rule = (record: string, keep_days: number | null, over: Partial<RetentionRule> = {}): RetentionRule => ({
  record,
  label: RETENTION_RECORDS[record]!,
  keep_days,
  action: keep_days === null ? 'keep' : 'delete',
  basis: 'Synthetic basis',
  status: 'Set',
  set_by: 'Synthetic Staff',
  set_at: '2026-01-01T00:00:00.000Z',
  ...over,
});
/** The same rule as it is stored: counting, at version 3. */
const saved = (r: RetentionRule, over: Partial<SavedRule> = {}): SavedRule => ({ ...r, version: 3, next: null, ...over });
const payments = (keep_days: number | null, next?: SavedRule['next']) =>
  ruleState({ payments: saved(rule('payments', keep_days), { next: next ?? null }) }, 'payments', now);

describe('retention: which rule counts', () => {
  it('nothing is deleted under a rule that was never set, that says keep, or that says archive', () => {
    const never = ruleState({}, 'payments', now);
    assert.deepEqual([never.counts.action, never.counts.status, never.next, never.version], ['keep', 'To be set', null, 0]);
    for (const action of ['keep', 'archive'] as const) {
      const s = ruleState({ payments: { ...saved(rule('payments', 365)), action } }, 'payments', now);
      assert.deepEqual([s.counts.action, s.counts.keep_days, s.counts.status, s.next], ['keep', null, 'Set', null], action);
    }
  });

  it('audit entries are never deleted, whatever was stored', () => {
    assert.equal(ruleState({ audit_log: saved(rule('audit_log', 365)) }, 'audit_log', now).counts.action, 'keep');
  });

  it('no period is below its smallest one', () => {
    assert.deepEqual(Object.fromEntries(Object.keys(RETENTION_RECORDS).map((k) => [k, minDays(k)])), {
      resident_profiles: null,
      verification_documents: 30,
      document_requests: 365,
      assistance_applications: 365,
      incident_reports: 365,
      payments: 365,
      audit_log: null,
    });
    for (const [record, days] of [
      ['verification_documents', 30],
      ['payments', 365],
      ['resident_profiles', 1],
    ] as const)
      assert.equal(ruleState({ [record]: saved(rule(record, 1)) }, record, now).counts.keep_days, days, record);
  });

  it('a Delete rule of the server before this one takes nothing until 7 days after the first clean-up here, however old it is', () => {
    const rules = {
      payments: saved(rule('payments', 1), { next: undefined }),
      incident_reports: saved(rule('incident_reports', 365), { next: undefined, action: 'archive' }),
      verification_documents: saved(rule('verification_documents', 90)),
    };
    for (const at of [now, new Date(shift(NOW, 900))]) {
      const s = ruleState(rules, 'payments', at);
      assert.deepEqual([s.counts.action, s.counts.status, s.next?.keep_days], ['keep', 'To be set', 365], 'no clean-up has run yet');
    }
    const dated = withStarts(rules, now)!;
    assert.deepEqual({ ...dated, payments: null }, { ...rules, payments: null }, 'no other rule changes');
    const waits = ruleState(dated, 'payments', new Date(shift(NOW, 7, -1)));
    assert.deepEqual(
      [waits.counts.action, waits.next?.starts_at, waits.next?.set_at, waits.version],
      ['keep', shift(NOW, 7), '2026-01-01T00:00:00.000Z', 3],
    );
    const counts = ruleState(dated, 'payments', new Date(shift(NOW, 7)));
    assert.deepEqual([counts.counts.action, counts.counts.keep_days, counts.next], ['delete', 365, null]);
    assert.equal(withStarts(dated, new Date(shift(NOW, 3))), null, 'a later clean-up does not move the day');
    assert.equal(withStarts({}, now), null);
  });

  it('a waiting rule counts from its day on, and until then the old one does', () => {
    const rules = { payments: saved(rule('payments', 3650), { next: { ...rule('payments', 1095), starts_at: shift(NOW, 7) } }) };
    const early = ruleState(rules, 'payments', new Date(shift(NOW, 7, -1)));
    assert.deepEqual([early.counts.keep_days, early.next?.keep_days, early.version], [3650, 1095, 3]);
    const late = ruleState(rules, 'payments', new Date(shift(NOW, 7)));
    assert.deepEqual([late.counts.keep_days, late.next, late.version], [1095, null, 3]);
    // Since when the counting rule counts: from the day it was saved, or from the day its wait was over.
    assert.deepEqual([early.since, late.since], ['2026-01-01T00:00:00.000Z', shift(NOW, 7)]);
    const later = new Date(shift(NOW, 20));
    const shorter = savedAs(ruleState(rules, 'payments', later), rule('payments', 365), later)!;
    assert.equal(ruleState({ payments: shorter }, 'payments', later).since, shift(NOW, 7), 'also while a shorter one waits');
  });
});

describe('retention: saving and stopping a rule', () => {
  it('a new Delete rule waits 7 days; keep counts at once', () => {
    const never = ruleState({}, 'payments', now);
    const del = savedAs(never, rule('payments', 365), now)!;
    assert.deepEqual(
      [del.action, del.status, del.version, del.next?.keep_days, del.next?.starts_at],
      ['keep', 'To be set', 1, 365, shift(NOW, 7)],
    );
    const keep = savedAs(never, rule('payments', null), now)!;
    assert.deepEqual([keep.action, keep.status, keep.version, keep.next], ['keep', 'Set', 1, null]);
  });

  it('a shorter period waits while the old one counts; a longer one, another basis or keep counts at once', () => {
    const tenYears = payments(3650);
    const shorter = savedAs(tenYears, rule('payments', 1095), now)!;
    assert.deepEqual([shorter.keep_days, shorter.next?.keep_days, shorter.next?.starts_at], [3650, 1095, shift(NOW, 7)]);
    const longer = savedAs(tenYears, rule('payments', 4380), now)!;
    assert.deepEqual([longer.keep_days, longer.next], [4380, null]);
    const basis = savedAs(tenYears, rule('payments', 3650, { basis: 'Another basis' }), now)!;
    assert.deepEqual([basis.basis, basis.next], ['Another basis', null]);
    const keep = savedAs(tenYears, rule('payments', null), now)!;
    assert.deepEqual([keep.action, keep.keep_days, keep.next], ['keep', null, null]);
  });

  it('a rule that waits keeps its day, unless it gets shorter', () => {
    const waiting = payments(3650, { ...rule('payments', 1095), starts_at: shift(NOW, 2) });
    const startOf = (r: RetentionRule) => savedAs(waiting, r, now)!.next?.starts_at ?? null;
    assert.equal(startOf(rule('payments', 1095, { basis: 'Another basis' })), shift(NOW, 2));
    assert.equal(startOf(rule('payments', 1825)), shift(NOW, 2), 'longer than the one that waits');
    assert.equal(startOf(rule('payments', 365)), shift(NOW, 7), 'shorter: 7 days from now');
    assert.equal(startOf(rule('payments', 3650)), null, 'the period that counts already');
    assert.equal(startOf(rule('payments', null)), null, 'keep');
  });

  it('knows when there is nothing to save', () => {
    const again = { set_by: 'Another Staff', set_at: NOW };
    assert.equal(savedAs(payments(3650), rule('payments', 3650, again), now), null);
    assert.equal(savedAs(payments(null), rule('payments', null, again), now), null);
    const waiting = payments(3650, { ...rule('payments', 1095), starts_at: shift(NOW, 2) });
    assert.equal(savedAs(waiting, rule('payments', 1095, again), now), null);
  });

  it('Stop leaves the rule that counts, with its own name and day', () => {
    const waiting = payments(3650, { ...rule('payments', 1095, { set_by: 'Another Staff', set_at: NOW }), starts_at: shift(NOW, 2) });
    assert.deepEqual(stopped(waiting), { ...rule('payments', 3650), since: '2026-01-01T00:00:00.000Z', version: 4, next: null });
  });
});

describe('retention: what goes and what stays', () => {
  const FILED = '2019-01-01T00:00:00.000Z';
  const END = '2026-02-10T03:00:00.000Z';
  const GOES = { erase: true, finished_at: END };
  const stays = (held: boolean, reason: string) => ({ erase: false, held, reason });
  const decided = (s: Subject, days: number, at: string) => decide(s, rule(s.record, days), new Date(at));
  /** With its payments, and for how many days those are kept (null: for good). */
  const request = (row: RequestRow, paid: PaymentRow[] = [], payment_days: number | null = 365): Subject => ({
    record: 'document_requests',
    row,
    payments: paid,
    payment_rule: rule('payments', payment_days),
  });
  const application = (row: RequestRow): Subject => ({
    record: 'assistance_applications',
    row,
    payments: [],
    payment_rule: rule('payments', null),
  });
  const payment = (row: PaymentRow, of: RequestRow | null): Subject => ({ record: 'payments', row, request: of });

  it('the period runs from the day a record was finished, to the millisecond, never from the day it was filed', () => {
    const paid = paymentRow('paid', FILED);
    const finished: Subject[] = [
      request(requestRow('Released', FILED, END)),
      application(requestRow('Released', FILED, END, { kind: 'tulong' })),
      // Paid years before its request ended: it counts from the end of the request.
      payment(paid, requestRow('Released', FILED, END, { receipt: receiptOf(paid) })),
      payment(paymentRow('paid', END, { created_at: FILED }), null),
      { record: 'verification_documents', row: verificationRow('Approved', FILED, END) },
      { record: 'verification_documents', row: verificationRow('Revoked', FILED, FILED, { revoked_at: END }) },
      { record: 'incident_reports', row: incidentRow('Closed', FILED, END) },
    ];
    for (const s of finished) {
      assert.deepEqual(decided(s, 365, shift(END, 365, -1)), stays(false, 'Kept until 10 Feb 2027 under the retention rule'), s.record);
      assert.deepEqual(decided(s, 365, shift(END, 365)), GOES, s.record);
    }
  });

  it('every status that ends a record counts as finished', () => {
    for (const status of DONE_STATUSES) {
      assert.deepEqual(decided(request(requestRow(status, FILED, END)), 365, shift(END, 365)), GOES, status);
      // Without its closing day (older rows) the last line of its history says when it ended.
      const old = requestRow(status, FILED, END, { closed_at: null, rejected_at: null });
      assert.deepEqual(decided(request(old), 365, shift(END, 365)), GOES, status);
    }
    for (const status of ['paid', 'failed', 'expired', 'refunded'] as const)
      assert.deepEqual(decided(payment(paymentRow(status, END), null), 365, shift(END, 365)), GOES, status);
    for (const status of ['Approved', 'Rejected', 'Revoked'] as const) {
      const s: Subject = { record: 'verification_documents', row: verificationRow(status, FILED, END) };
      assert.deepEqual(decided(s, 30, shift(END, 30)), GOES, status);
    }
  });

  it('an open record stays, however old it is', () => {
    const open: Subject[] = [
      request(requestRow('Processing', FILED, null)),
      request(requestRow('Under Review', FILED, null)), // an appeal that waits
      payment(paymentRow('pending', FILED), null),
      { record: 'verification_documents', row: verificationRow('Pending Review', FILED, null) },
      { record: 'verification_documents', row: verificationRow('Resubmitted', FILED, null) },
      { record: 'incident_reports', row: incidentRow('New', FILED, null) },
      { record: 'incident_reports', row: incidentRow('Acknowledged', FILED, FILED) },
      // Part of the emergency response record, which has no rule.
      { record: 'incident_reports', row: incidentRow('Closed', FILED, FILED, { command_managed: true }) },
    ];
    for (const s of open)
      assert.deepEqual(decided(s, 1, NOW), stays(false, 'Still open: the time to keep it starts when it is finished'), s.row.id);
  });

  it('without a Delete rule everything stays', () => {
    const s = request(requestRow('Released', FILED, END));
    assert.deepEqual(decide(s, rule(s.record, null), now), stays(false, 'Kept by the retention rule (Synthetic basis)'));
    assert.deepEqual(
      decide(s, ruleState({}, s.record, now).counts, now),
      stays(false, 'Retention period not set yet: nothing is deleted until the LGU sets it'),
    );
  });

  it('a rejected request stays until its last day to appeal is over, midnight in Manila', () => {
    const rejected = '2026-11-08T02:00:00.000Z'; // + 30 days: 8 Dec 2026
    const row = requestRow('Rejected', FILED, rejected);
    for (const s of [request(row), application(row)]) {
      assert.deepEqual(decided(s, 1, '2026-12-08T15:59:59.999Z'), stays(true, 'The resident can still appeal until 8 Dec 2026'), s.record);
      assert.deepEqual(decided(s, 1, '2026-12-08T16:00:00.000Z'), { erase: true, finished_at: rejected }, s.record);
    }
    // Rejected again after the one appeal it gets: nothing to wait for but the period.
    const appeal = {
      grounds: 'Synthetic grounds',
      filed_at: FILED,
      state: 'denied' as const,
      decision: null,
      decided_at: rejected,
      decided_by: null,
      filed_by: 'Citizen',
      rejected_by: 'Synthetic Staff',
      rejected_by_user_id: null,
    };
    assert.equal(decided(request({ ...row, appeal }), 1, shift(rejected, 1)).erase, true);
  });

  it('money that is owed back keeps the payment and its request, until all of it was given back', () => {
    for (const status of ['Rejected', 'Cancelled']) {
      const p = paymentRow('paid', FILED);
      const r = requestRow(status, FILED, END, { receipt: receiptOf(p) });
      for (const owed of [p, { ...p, refunded_centavos: 2500 }]) {
        const why = stays(true, 'Money is still owed back to the resident');
        assert.deepEqual(decided(request(r, [owed]), 365, NOW), why, status);
        assert.deepEqual(decided(payment(owed, r), 365, NOW), why, status);
      }
      const back = { ...p, ...refunded(p, shift(NOW, -30)) };
      // The payment stays for its own period, counted from the refund, and the request stays with it.
      assert.deepEqual(decided(payment(back, r), 365, NOW), stays(false, 'Kept until 1 May 2028 under the retention rule'), status);
      assert.deepEqual(decided(request(r, [back]), 365, NOW), stays(true, 'Its payment is still kept'), status);
      for (const s of [payment(back, r), payment(back, null), request(r, [back])]) {
        assert.equal(decided(s, 365, shift(NOW, 335, -1)).erase, false, status);
        assert.equal(decided(s, 365, shift(NOW, 335)).erase, true, status);
      }
    }
  });

  it('a request stays as long as a payment for it is kept: only the request says who paid, and for what', () => {
    const p = paymentRow('paid', FILED);
    const r = requestRow('Released', FILED, END, { receipt: receiptOf(p) });
    const why = stays(true, 'Its payment is still kept');
    assert.deepEqual(decided(request(r, [p], null), 365, shift(END, 9000)), why, 'payments are kept for good');
    assert.deepEqual(decided(request(r, [p], 3650), 365, shift(END, 3650, -1)), why, 'or for 10 years');
    // Then both may go at the same moment: the payment counts from the end of its request.
    assert.deepEqual(decided(request(r, [p], 3650), 365, shift(END, 3650)), GOES);
    assert.deepEqual(decided(payment(p, r), 3650, shift(END, 3650)), GOES);
    assert.deepEqual(decided(request(r, [], null), 365, NOW), GOES, 'nothing was ever paid');
  });

  it('a past record that staff imported counts from the day it came in, however long ago it ended', () => {
    const came = shift(NOW, -10);
    const past = application({ ...requestRow('Released', FILED, END, { kind: 'tulong', source: 'Imported' }), created_at: came });
    assert.equal(decided(past, 365, shift(came, 365, -1)).erase, false);
    assert.deepEqual(decided(past, 365, shift(came, 365)), { erase: true, finished_at: came });
  });

  it('a record whose day can’t be read stays, however old everything else in it is', () => {
    const bad = 'not a day';
    const unreadable: Subject[] = [
      request(requestRow('Released', FILED, bad)),
      request(requestRow('Cancelled', bad, END)),
      payment(paymentRow('paid', bad), null),
      { record: 'verification_documents', row: verificationRow('Approved', FILED, bad) },
      { record: 'incident_reports', row: incidentRow('Closed', bad, END) },
    ];
    for (const s of unreadable)
      assert.deepEqual(decided(s, 365, shift(NOW, 9999)), stays(false, 'The day it was finished can’t be read, so it stays'), s.record);
  });

  it('paid twice: the payment that the receipt does not name is owed back', () => {
    const [first, second] = [paymentRow('paid', FILED), paymentRow('paid', FILED)];
    const r = requestRow('Released', FILED, END, { receipt: receiptOf(first) });
    assert.deepEqual(decided(payment(first, r), 365, NOW), GOES);
    const why = stays(true, 'Money is still owed back to the resident');
    assert.deepEqual(decided(payment(second, r), 365, NOW), why);
    assert.deepEqual(decided(request(r, [first, second]), 365, NOW), why);
  });

  it('a receipt from before payments were kept is owed back as well', () => {
    const r = requestRow('Cancelled', FILED, END, { receipt: receiptOf(paymentRow('paid', FILED)) });
    assert.deepEqual(decided(request(r), 365, NOW), stays(true, 'Money is still owed back to the resident'));
  });

  it('an online payment and its request stay until it is matched with the bank; cash has no bank to match', () => {
    const online = paymentRow('paid', FILED, { method: 'GCash', provider: 'mock', provider_ref: 'TST-GATEWAY-1' });
    const r = requestRow('Released', FILED, END, { receipt: receiptOf(online) });
    const why = stays(true, 'The payment is not matched with the bank yet');
    assert.deepEqual(decided(payment(online, r), 365, NOW), why);
    assert.deepEqual(decided(payment(online, null), 365, NOW), why, 'also when its request is gone');
    assert.deepEqual(decided(request(r, [online]), 365, NOW), why);
    const matched = { ...online, reconciliation_id: 'synthetic-reconciliation' };
    assert.deepEqual(decided(payment(matched, r), 365, NOW), GOES);
    assert.deepEqual(decided(request(r, [matched]), 365, NOW), GOES);
    // One that was never paid has nothing to match.
    const expired = paymentRow('expired', FILED, { method: 'GCash', provider: 'mock', provider_ref: 'TST-GATEWAY-2' });
    assert.equal(decided(payment(expired, null), 365, NOW).erase, true);
  });

  it('a request waits for its open payment, and a payment for its open request', () => {
    const s = request(requestRow('Cancelled', FILED, END), [paymentRow('pending', FILED)]);
    assert.deepEqual(decided(s, 365, NOW), stays(true, 'A payment for it is still open'));
    const paid = paymentRow('paid', FILED);
    const open = requestRow('Processing', FILED, null, { receipt: receiptOf(paid) });
    assert.deepEqual(decided(payment(paid, open), 365, NOW), stays(true, 'The request it pays is still open'));
  });
});
