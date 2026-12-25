import type { FastifyRequest } from 'fastify';
import { C, type PaymentRow, type ReconciliationRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { DAY_MS, manilaDate, manilaDays } from '../../lib/time.ts';
import { canOpenSub, canOpenTab, visibleBarangays, tabByKey, type Person } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { requireStaff, scopeIn } from '../access/service.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import {
  ANALYTICS_BOUND,
  ANALYTICS_LIMIT,
  available,
  compareHead,
  comparedBlock,
  denied,
  figures,
  guarded,
  previousRange,
  rangeOf,
  testData,
  type Compared,
  type Range,
  type SourceBlock,
} from './envelope.ts';
import { resolveBarangay, trendOf } from './service-analytics.ts';
import { paymentSummary } from './summary.ts';
import { canExportOverview } from './policy.ts';
import { SERIES_MIN_N, dayOf, daysOf, endOfDay, perDay, sharePerDay, shiftDay, type Spark } from './series.ts';
import { assertWithin, tooManyRecords } from '../../lib/row-limits.ts';

/**
 * DB-32 (API-DASHBOARDS §3.2): the Payments overview, test payments only (Q-20: the only provider is the local mock).
 * Stored methods (GCash, Maya, Onsite) and states (pending, paid, failed, expired, refunded) only: no bank transfer,
 * deposits or treasury confirmation, because none is in the system. Rows carry the request reference, never a payer name.
 */
const DEFAULT_DAYS = 30;
const METHODS = ['GCash', 'Maya', 'Onsite'] as const;
const STATES = ['pending', 'paid', 'failed', 'expired', 'refunded'] as const;
const tooMany = () =>
  tooManyRecords(ANALYTICS_LIMIT, 'payments', { legacy: ANALYTICS_BOUND, message: 'Too many payments to count here; narrow the range' });
interface Scope {
  person: Person;
  barangay: string | undefined;
  method: (typeof METHODS)[number] | undefined;
}
const paymentIn = (s: Scope, status?: readonly string[]) => ({
  ...scopeIn<PaymentRow>(s.person, 'payments'),
  ...(s.barangay ? { barangay: [s.barangay] } : {}),
  ...(s.method ? { method: [s.method] } : {}),
  ...(status ? { status: [...status] } : {}),
});
const row = (p: PaymentRow) => ({
  ref: p.ref,
  request_ref: p.request_ref,
  item: p.item,
  barangay: p.barangay,
  method: p.method,
  amount_centavos: p.amount_centavos,
  refunded_centavos: p.refunded_centavos,
  status: p.status,
  created_at: p.created_at,
  paid_at: p.paid_at,
  or_number: p.or_number ?? null,
});
/** At most this many payments are listed one by one in an export (the newest); the totals always cover them all. */
export const PAID_LIST_MAX = 2000;
export type PaidPayment = ReturnType<typeof row>;
/** Every payment the Collected figures count, newest first, for the overview's export (PAY-14, 25 Dec 2026). */
async function paidList(tx: RepositoryFactory, s: Scope, range: Range): Promise<PaidPayment[]> {
  const paid = await tx.repo(C.payments).find({
    in: paymentIn(s, ['paid', 'refunded']) as never,
    range: { field: 'paid_at', ...manilaDays(range.from, range.to) },
    limit: ANALYTICS_LIMIT + 1,
  });
  return paid
    .sort((a, b) => b.paid_at!.localeCompare(a.paid_at!))
    .slice(0, PAID_LIST_MAX)
    .map(row);
}

/** Paid in range (by paid_at), net of refunds: the money the Transactions page lists as paid or refunded. */
async function collections(tx: RepositoryFactory, s: Scope, range: Range) {
  const paid = await tx.repo(C.payments).find({
    in: paymentIn(s, ['paid', 'refunded']) as never,
    range: { field: 'paid_at', ...manilaDays(range.from, range.to) },
    limit: ANALYTICS_LIMIT + 1,
  });
  if (paid.length > ANALYTICS_LIMIT) throw tooMany();
  const net = (rows: PaymentRow[]) => rows.reduce((t, p) => t + p.amount_centavos - p.refunded_centavos, 0);
  const gross = paid.reduce((t, p) => t + p.amount_centavos, 0),
    refunded = paid.reduce((t, p) => t + p.refunded_centavos, 0);
  const items = new Map<string, PaymentRow[]>();
  for (const p of paid) items.set(p.item, [...(items.get(p.item) ?? []), p]);
  const wallet = net(paid.filter((p) => p.method === 'GCash' || p.method === 'Maya'));
  return {
    basis: 'paid_at' as const,
    payments: paid.length,
    gross_centavos: gross,
    refunded_centavos: refunded,
    net_centavos: gross - refunded,
    average_centavos: paid.length ? Math.round((gross - refunded) / paid.length) : null,
    by_method: METHODS.map((m) => {
      const r = paid.filter((p) => p.method === m);
      return { method: m, payments: r.length, net_centavos: net(r) };
    }),
    e_wallet_share: gross - refunded > 0 ? { e_wallet_net_centavos: wallet, of_net_centavos: gross - refunded } : null,
    by_service: [...items]
      .map(([item, r]) => ({ item, payments: r.length, net_centavos: net(r) }))
      .sort((a, b) => b.net_centavos - a.net_centavos || a.item.localeCompare(b.item)),
    net_by_day: (() => {
      const t = trendOf(
        range,
        paid.map((p) => p.paid_at!),
        undefined,
        (i) => paid[i]!.amount_centavos - paid[i]!.refunded_centavos,
      );
      return { bucket: t.bucket, points: t.points.map((x) => ({ start: x.start, net_centavos: x.count })) };
    })(),
    recent: paid
      .sort((a, b) => b.paid_at!.localeCompare(a.paid_at!))
      .slice(0, 10)
      .map(row),
  };
}

/** Payments started in range, by stored state: problems are failed, expired and refunded, each named. */
async function states(tx: RepositoryFactory, s: Scope, range: Range) {
  const rows = await tx
    .repo(C.payments)
    .find({ in: paymentIn(s) as never, range: { field: 'created_at', ...manilaDays(range.from, range.to) }, limit: ANALYTICS_LIMIT + 1 });
  if (rows.length > ANALYTICS_LIMIT) throw tooMany();
  const by = Object.fromEntries(STATES.map((st) => [st, rows.filter((p) => p.status === st).length])) as Record<
    (typeof STATES)[number],
    number
  >;
  return {
    basis: 'created_at' as const,
    started: rows.length,
    by_status: by,
    problems: { failed: by.failed, expired: by.expired, refunded: by.refunded },
  };
}

/** Pending now (a checkout open, the resident has not finished paying): nothing waits for the treasury. Oldest first. */
async function pending(tx: RepositoryFactory, s: Scope) {
  const rows = await tx.repo(C.payments).find({ in: paymentIn(s, ['pending']) as never, limit: ANALYTICS_LIMIT + 1 });
  if (rows.length > ANALYTICS_LIMIT) throw tooMany();
  return {
    meaning: 'started_not_yet_paid' as const,
    pending: rows.length,
    oldest: rows
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .slice(0, 20)
      .map(row),
  };
}

/**
 * P-k6 (QA-7): the reconciled days of a range, read once for the card and its daily series alike. The upper bound is
 * the day after `to` and the dates are checked again, so the last day is never lost to a string comparison
 * (a Postgres collation can order "2026-11-11~" before "2026-11-11").
 */
async function reconciledDays(tx: RepositoryFactory, range: Pick<Range, 'from' | 'to'>) {
  const next = new Date(Date.parse(`${range.to}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
  const rows = (await tx.repo(C.reconciliations).find({ range: { field: 'date', gte: range.from, lt: next }, limit: 400 })).filter(
    (r) => r.date >= range.from && r.date <= range.to,
  );
  assertWithin(rows.length, 366, 'records', {
    message: 'Too many reconciliation days',
    legacy: { code: 'ANALYTICS_LOCAL_LIMIT', status: 409 },
  });
  return rows;
}
/** matched ÷ (matched + discrepancies), percent with one decimal; null when nothing was checked. */
const matchedShare = (matched: number, discrepancies: number) =>
  matched + discrepancies > 0 ? Math.round((matched / (matched + discrepancies)) * 1000) / 10 : null;

/** Days reconciled in range against the provider's report, with matched and discrepancies (Reconciliation page). */
async function reconciliation(tx: RepositoryFactory, s: Scope, range: Range) {
  // A day's reconciliation covers every barangay; it is shown only to LGU-wide staff, as the Reconciliation page is.
  if (visibleBarangays(s.person, tabByKey('payments')) !== null || s.barangay)
    throw new AppError(403, 'LGU_SCOPE_REQUIRED', 'Reconciliation covers every barangay');
  if (s.method) throw new AppError(409, 'NOT_BY_METHOD', 'Reconciliation is by day, not by payment method');
  // QA1-11: the range is in the query (a range is at most 366 days, so at most 366 rows; the bound is still checked).
  const rows = await reconciledDays(tx, range);
  const kinds = (k: ReconciliationRow['discrepancies'][number]['kind']) =>
    rows.reduce((t, r) => t + r.discrepancies.filter((d) => d.kind === k).length, 0);
  return {
    basis: 'reconciled_days' as const,
    days_in_range: Math.round((Date.parse(range.to) - Date.parse(range.from)) / DAY_MS) + 1,
    days_reconciled: rows.length,
    matched: rows.reduce((t, r) => t + r.matched, 0),
    discrepancies: rows.reduce((t, r) => t + r.discrepancies.length, 0),
    // P-k6: the card's figure, on the same days and basis as series.cards.matched_share.
    matched_share: matchedShare(
      rows.reduce((t, r) => t + r.matched, 0),
      rows.reduce((t, r) => t + r.discrepancies.length, 0),
    ),
    by_kind: {
      missing_at_provider: kinds('missing_at_provider'),
      missing_here: kinds('missing_here'),
      amount_mismatch: kinds('amount_mismatch'),
    },
  };
}

// ---------------------------------------------------------------- GF-20, GF-26: series for the Payments figure cards and P-1

const TERMINAL = new Set(['paid', 'failed', 'expired', 'superseded']);
/** When a payment stopped being pending: its first terminal event, else paid_at, else (failed or expired with no event) updated_at. */
function settledAt(p: PaymentRow): string | null {
  const e = (p.events ?? [])
    .filter((x) => TERMINAL.has(x.type))
    .map((x) => x.at)
    .sort()[0];
  if (e) return e;
  if (p.paid_at) return p.paid_at;
  return p.status === 'pending' ? null : p.updated_at;
}
const failedAt = (p: PaymentRow) => (p.events ?? []).find((x) => x.type === p.status)?.at ?? p.updated_at;
type G = { status: SourceBlock<unknown>['status']; reasons: string[]; data: Spark | null };
const off = (b: SourceBlock<unknown>): G => ({ status: b.status, reasons: b.reasons, data: null });
const on = (b: SourceBlock<unknown>, data: Spark): G => ({ status: b.status, reasons: b.reasons, data });
const limited = (): G => ({ status: 'unavailable', reasons: ['ANALYTICS_LOCAL_LIMIT'], data: null });

async function paymentSeries(
  req: FastifyRequest,
  tx: RepositoryFactory,
  s: Scope,
  range: Range,
  blocks: {
    collections: SourceBlock<unknown>;
    states: SourceBlock<unknown>;
    pending: SourceBlock<unknown>;
    reconciliation: SourceBlock<unknown>;
  },
) {
  const today = manilaDate(req.server.deps.clock.now());
  const w = { today, firstDay: null };
  const earliest = [range.from, shiftDay(today, -30)].sort()[0]!;
  const cards: Record<string, G> = {};
  type ByMethod = {
    basis: 'paid_at';
    bucket: 'day';
    methods: string[];
    points: Array<{ date: string; GCash: number; Maya: number; Onsite: number }>;
  };
  let byMethod: { status: SourceBlock<unknown>['status']; reasons: string[]; data: ByMethod | null } = {
    ...off(blocks.collections),
    data: null,
  };
  if (blocks.collections.data !== null) {
    const b = blocks.collections;
    const paid = await tx.repo(C.payments).find({
      in: paymentIn(s, ['paid', 'refunded']) as never,
      range: { field: 'paid_at', ...manilaDays(range.from, range.to) },
      limit: ANALYTICS_LIMIT + 1,
    });
    if (paid.length > ANALYTICS_LIMIT) {
      for (const k of ['collected', 'payments', 'e_wallet_share']) cards[k] = limited();
      byMethod = { ...limited(), data: null };
    } else {
      const net = (p: PaymentRow) => p.amount_centavos - p.refunded_centavos;
      cards['collected'] = on(
        b,
        perDay(
          'P-k1',
          'centavos',
          'paid_at_net_of_refunds',
          range,
          w,
          paid.map((p) => ({ at: p.paid_at!, weight: net(p) })),
        ),
      );
      cards['payments'] = on(
        b,
        perDay(
          'P-k2',
          'payments',
          'paid_at',
          range,
          w,
          paid.map((p) => ({ at: p.paid_at! })),
        ),
      );
      cards['e_wallet_share'] = on(
        b,
        sharePerDay(
          'P-k5',
          'net_e_wallet_over_net_by_paid_at',
          range,
          w,
          paid.map((p) => ({ at: p.paid_at!, part: p.method === 'GCash' || p.method === 'Maya' ? net(p) : 0, whole: net(p) })),
        ),
      );
      // GF-26: net per method per day; the days add up to collections.by_method.
      const days = new Map(daysOf(range).map((d) => [d, { date: d, GCash: 0, Maya: 0, Onsite: 0 }]));
      for (const p of paid) {
        const d = days.get(dayOf(p.paid_at!));
        if (d && (p.method === 'GCash' || p.method === 'Maya' || p.method === 'Onsite')) d[p.method] += net(p);
      }
      byMethod = {
        status: b.status,
        reasons: b.reasons,
        data: { basis: 'paid_at', bucket: 'day', methods: [...METHODS], points: [...days.values()] },
      };
    }
    // The Refunded figure (the earlier P-k6 substitute): refunds by the day they were made.
    const withRefunds = await tx.repo(C.payments).find({
      in: paymentIn(s, ['paid', 'refunded']) as never,
      range: { field: 'updated_at', ...manilaDays(range.from, null) },
      limit: ANALYTICS_LIMIT + 1,
    });
    cards['refunded'] =
      withRefunds.length > ANALYTICS_LIMIT
        ? limited()
        : on(
            b,
            perDay(
              'refunded',
              'centavos',
              'refund_at',
              range,
              w,
              withRefunds.flatMap((p) => (p.refunds ?? []).map((r) => ({ at: r.at, weight: r.amount_centavos }))),
            ),
          );
  } else for (const k of ['collected', 'payments', 'e_wallet_share', 'refunded']) cards[k] = off(blocks.collections);
  // P-k3: pending at the end of each day.
  if (blocks.pending.data === null) cards['pending'] = off(blocks.pending);
  else {
    const open = await tx.repo(C.payments).find({ in: paymentIn(s, ['pending']) as never, limit: ANALYTICS_LIMIT + 1 });
    const since = await tx.repo(C.payments).find({
      in: paymentIn(s, ['paid', 'refunded', 'failed', 'expired']) as never,
      range: { field: 'updated_at', ...manilaDays(earliest, null) },
      limit: ANALYTICS_LIMIT + 1,
    });
    if (open.length > ANALYTICS_LIMIT || since.length > ANALYTICS_LIMIT) cards['pending'] = limited();
    else {
      const rows = [...open, ...since].map((p) => ({ created: Date.parse(p.created_at), settled: settledAt(p) }));
      cards['pending'] = on(
        blocks.pending,
        endOfDay(
          'P-k3',
          'payments',
          'created_at_to_first_settling_event',
          range,
          w,
          (end) => rows.filter((r) => r.created < end && (r.settled === null || Date.parse(r.settled) >= end)).length,
        ),
      );
    }
  }
  // P-k4: failed or expired per day, by when it happened.
  if (blocks.states.data === null) cards['failed_or_expired'] = off(blocks.states);
  else {
    const bad = await tx.repo(C.payments).find({
      in: paymentIn(s, ['failed', 'expired']) as never,
      range: { field: 'updated_at', ...manilaDays(range.from, null) },
      limit: ANALYTICS_LIMIT + 1,
    });
    cards['failed_or_expired'] =
      bad.length > ANALYTICS_LIMIT
        ? limited()
        : on(
            blocks.states,
            perDay(
              'P-k4',
              'payments',
              'failed_or_expired_event_at',
              range,
              w,
              bad.map((p) => ({ at: failedAt(p) })),
            ),
          );
  }
  // P-k6: matched ÷ (matched + discrepancies) per reconciled day, the reconciliation gauge's basis, from the stored
  // reconciliation (its own counts when it was run). A day not reconciled is a null point (NOT_RECONCILED).
  if (blocks.reconciliation.data === null) cards['matched_share'] = off(blocks.reconciliation);
  else {
    const recs = new Map((await reconciledDays(tx, range)).map((r) => [r.date, r]));
    const days = daysOf(range);
    const points = days.map((date) => {
      const r = recs.get(date);
      if (!r || date > today) return { date, value: null, matched: null, discrepancies: null, share: null };
      const share = matchedShare(r.matched, r.discrepancies.length);
      return { date, value: share, matched: r.matched, discrepancies: r.discrepancies.length, share };
    });
    const reasons = [
      ...(days.some((d) => d <= today && !recs.has(d)) ? ['NOT_RECONCILED'] : []),
      ...(points.some((p) => p.matched === 0 && p.discrepancies === 0) ? ['NOTHING_ON_THE_DAY'] : []),
      ...(days.some((d) => d > today) ? ['AFTER_TODAY'] : []),
    ];
    cards['matched_share'] = on(blocks.reconciliation, {
      card: 'P-k6',
      kind: 'share_per_day',
      unit: 'percent',
      basis: 'reconciliation_matched_over_matched_plus_discrepancies',
      points,
      value_7d_ago: null,
      value_30d_ago: null,
      null_reasons: reasons,
    });
  }
  return { bucket: 'day' as const, today, min_n: SERIES_MIN_N, cards, net_by_method_by_day: byMethod };
}

export async function paymentAnalytics(
  req: FastifyRequest,
  q: {
    from?: string | undefined;
    to?: string | undefined;
    barangay_id?: string | undefined;
    method?: (typeof METHODS)[number] | undefined;
    compare?: 'previous' | undefined;
  },
  opts: { list?: boolean } = {},
) {
  const { person } = await requireStaff(req);
  if (!canOpenTab(person, 'payments')) throw new AppError(403, 'NO_ACCESS', 'No access to Payments');
  const range = rangeOf(req, q, 'paid_at', DEFAULT_DAYS);
  const { store, clock } = req.server.deps;
  const at = clock.now().toISOString();
  const s: Scope = { person, barangay: await resolveBarangay(store, person, 'payments', q.barangay_id), method: q.method };
  const sub = (label: string) => canOpenSub(person, 'payments', subSlug(label));
  const gate = async <T>(allowed: boolean, read: () => Promise<T>): Promise<SourceBlock<T>> =>
    allowed ? guarded(at, async () => available(at, await read())) : denied<T>(at);
  const ranged = async (r: Range) => ({
    collections: await gate(sub('Transactions'), () => collections(store, s, r)),
    states: await gate(sub('Transactions'), () => states(store, s, r)),
    reconciliation: await gate(sub('Reconciliation'), () => reconciliation(store, s, r)),
  });
  const now = await ranged(range);
  let compare: Compared | null = null;
  if (q.compare === 'previous') {
    const prev = previousRange(range);
    const p = await ranged(prev);
    compare = compareHead(prev, {
      collections: comparedBlock(p.collections, (d) =>
        figures(d, { skip: ['net_by_day', 'recent', 'by_service', 'e_wallet_share'], arrays: { by_method: 'method' } }),
      ),
      states: comparedBlock(p.states, (d) => figures(d)),
      reconciliation: comparedBlock(p.reconciliation, (d) => figures(d)),
    });
  }
  const pendingBlock = await gate(sub('Transactions'), () => pending(store, s));
  const body = {
    contract: 'payment-analytics-v1' as const,
    generated_at: at,
    timezone: 'Asia/Manila' as const,
    range,
    filters: { barangay_id: q.barangay_id ?? null, method: q.method ?? null },
    can_export: await canExportOverview(store, person, 'payments'),
    // Q-20: every payment is a test payment until a live gateway is approved.
    ...testData(req, ['MOCK_PAYMENTS']),
    test_payments_only: true as const,
    compare,
    ...now,
    pending: pendingBlock,
    // GF-20, GF-26: the daily series for the figure cards and the per-method chart, each under its block gate (API-DASHBOARDS §6).
    series: await paymentSeries(req, store, s, range, {
      collections: now.collections,
      states: now.states,
      pending: pendingBlock,
      reconciliation: now.reconciliation,
    }),
    not_available: [
      { metric: 'bank_transfer', reason: 'No bank-transfer method exists; the methods are GCash, Maya and Onsite' },
      { metric: 'deposits', reason: 'Deposits are not recorded' },
      {
        metric: 'treasury_confirmation',
        reason: 'There is no treasury confirmation step; "matched" is checked against the payment provider\'s report',
      },
      { metric: 'payer_name', reason: "Payments show the request reference, not the payer's name" },
    ],
  };
  return {
    ...body,
    summary: paymentSummary(body, { barangay: s.barangay, method: q.method }),
    ...(opts.list && now.collections.data ? { paid_list: await paidList(store, s, range) } : {}),
  };
}
