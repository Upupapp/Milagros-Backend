import type { FastifyRequest } from 'fastify';
import { C, type PaymentRow, type ReconciliationRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { DAY_MS, manilaDays } from '../../lib/time.ts';
import { canOpenSub, canOpenTab, visibleBarangays, tabByKey, type Person } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { requireStaff, scopeIn } from '../access/service.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { ANALYTICS_LIMIT, available, compareHead, comparedBlock, denied, figures, guarded, previousRange, rangeOf, testData, type Compared, type Range, type SourceBlock } from './envelope.ts';
import { resolveBarangay, trendOf } from './service-analytics.ts';
import { paymentSummary } from './summary.ts';

/**
 * DB-32 (API-DASHBOARDS §3.2): the Payments overview, test payments only (Q-20: the only provider is the local mock).
 * Stored methods (GCash, Maya, Onsite) and states (pending, paid, failed, expired, refunded) only: no bank transfer,
 * deposits or treasury confirmation, because none is in the system. Rows carry the request reference, never a payer name.
 */
const DEFAULT_DAYS = 30;
const METHODS = ['GCash', 'Maya', 'Onsite'] as const;
const STATES = ['pending', 'paid', 'failed', 'expired', 'refunded'] as const;
const tooMany = () => new AppError(409, 'ANALYTICS_LOCAL_LIMIT', 'Too many payments to count here; narrow the range');
interface Scope { person: Person; barangay: string | undefined; method: (typeof METHODS)[number] | undefined }
const paymentIn = (s: Scope, status?: readonly string[]) => ({ ...scopeIn<PaymentRow>(s.person, 'payments'), ...(s.barangay ? { barangay: [s.barangay] } : {}), ...(s.method ? { method: [s.method] } : {}), ...(status ? { status: [...status] } : {}) });
const row = (p: PaymentRow) => ({ ref: p.ref, request_ref: p.request_ref, item: p.item, barangay: p.barangay, method: p.method, amount_centavos: p.amount_centavos, refunded_centavos: p.refunded_centavos, status: p.status, created_at: p.created_at, paid_at: p.paid_at });

/** Paid in range (by paid_at), net of refunds: the money the Transactions page lists as paid or refunded. */
async function collections(tx: RepositoryFactory, s: Scope, range: Range) {
  const paid = await tx.repo(C.payments).find({ in: paymentIn(s, ['paid', 'refunded']) as never, range: { field: 'paid_at', ...manilaDays(range.from, range.to) }, limit: ANALYTICS_LIMIT + 1 });
  if (paid.length > ANALYTICS_LIMIT) throw tooMany();
  const net = (rows: PaymentRow[]) => rows.reduce((t, p) => t + p.amount_centavos - p.refunded_centavos, 0);
  const gross = paid.reduce((t, p) => t + p.amount_centavos, 0), refunded = paid.reduce((t, p) => t + p.refunded_centavos, 0);
  const items = new Map<string, PaymentRow[]>();
  for (const p of paid) items.set(p.item, [...(items.get(p.item) ?? []), p]);
  const wallet = net(paid.filter((p) => p.method === 'GCash' || p.method === 'Maya'));
  return {
    basis: 'paid_at' as const, payments: paid.length, gross_centavos: gross, refunded_centavos: refunded, net_centavos: gross - refunded,
    average_centavos: paid.length ? Math.round((gross - refunded) / paid.length) : null,
    by_method: METHODS.map((m) => { const r = paid.filter((p) => p.method === m); return { method: m, payments: r.length, net_centavos: net(r) }; }),
    e_wallet_share: gross - refunded > 0 ? { e_wallet_net_centavos: wallet, of_net_centavos: gross - refunded } : null,
    by_service: [...items].map(([item, r]) => ({ item, payments: r.length, net_centavos: net(r) })).sort((a, b) => b.net_centavos - a.net_centavos || a.item.localeCompare(b.item)),
    net_by_day: (() => { const t = trendOf(range, paid.map((p) => p.paid_at!), undefined, (i) => paid[i]!.amount_centavos - paid[i]!.refunded_centavos); return { bucket: t.bucket, points: t.points.map((x) => ({ start: x.start, net_centavos: x.count })) }; })(),
    recent: paid.sort((a, b) => b.paid_at!.localeCompare(a.paid_at!)).slice(0, 10).map(row),
  };
}

/** Payments started in range, by stored state: problems are failed, expired and refunded, each named. */
async function states(tx: RepositoryFactory, s: Scope, range: Range) {
  const rows = await tx.repo(C.payments).find({ in: paymentIn(s) as never, range: { field: 'created_at', ...manilaDays(range.from, range.to) }, limit: ANALYTICS_LIMIT + 1 });
  if (rows.length > ANALYTICS_LIMIT) throw tooMany();
  const by = Object.fromEntries(STATES.map((st) => [st, rows.filter((p) => p.status === st).length])) as Record<(typeof STATES)[number], number>;
  return { basis: 'created_at' as const, started: rows.length, by_status: by, problems: { failed: by.failed, expired: by.expired, refunded: by.refunded } };
}

/** Pending now (a checkout open, the resident has not finished paying): nothing waits for the treasury. Oldest first. */
async function pending(tx: RepositoryFactory, s: Scope) {
  const rows = await tx.repo(C.payments).find({ in: paymentIn(s, ['pending']) as never, limit: ANALYTICS_LIMIT + 1 });
  if (rows.length > ANALYTICS_LIMIT) throw tooMany();
  return { meaning: 'started_not_yet_paid' as const, pending: rows.length, oldest: rows.sort((a, b) => a.created_at.localeCompare(b.created_at)).slice(0, 20).map(row) };
}

/** Days reconciled in range against the provider's report, with matched and discrepancies (Reconciliation page). */
async function reconciliation(tx: RepositoryFactory, s: Scope, range: Range) {
  // A day's reconciliation covers every barangay; it is shown only to LGU-wide staff, as the Reconciliation page is.
  if (visibleBarangays(s.person, tabByKey('payments')) !== null || s.barangay) throw new AppError(403, 'LGU_SCOPE_REQUIRED', 'Reconciliation covers every barangay');
  if (s.method) throw new AppError(409, 'NOT_BY_METHOD', 'Reconciliation is by day, not by payment method');
  // QA1-11: the range is in the query (a range is at most 366 days, so at most 366 rows; the bound is still checked).
  const rows = await tx.repo(C.reconciliations).find({ range: { field: 'date', gte: range.from, lt: `${range.to}~` }, limit: 400 });
  if (rows.length > 366) throw new AppError(409, 'ANALYTICS_LOCAL_LIMIT', 'Too many reconciliation days');
  const kinds = (k: ReconciliationRow['discrepancies'][number]['kind']) => rows.reduce((t, r) => t + r.discrepancies.filter((d) => d.kind === k).length, 0);
  return {
    basis: 'reconciled_days' as const, days_in_range: Math.round((Date.parse(range.to) - Date.parse(range.from)) / DAY_MS) + 1, days_reconciled: rows.length,
    matched: rows.reduce((t, r) => t + r.matched, 0), discrepancies: rows.reduce((t, r) => t + r.discrepancies.length, 0),
    by_kind: { missing_at_provider: kinds('missing_at_provider'), missing_here: kinds('missing_here'), amount_mismatch: kinds('amount_mismatch') },
  };
}

export async function paymentAnalytics(req: FastifyRequest, q: { from?: string | undefined; to?: string | undefined; barangay_id?: string | undefined; method?: (typeof METHODS)[number] | undefined; compare?: 'previous' | undefined }) {
  const { person } = await requireStaff(req);
  if (!canOpenTab(person, 'payments')) throw new AppError(403, 'NO_ACCESS', 'No access to Payments');
  const range = rangeOf(req, q, 'paid_at', DEFAULT_DAYS);
  const { store, clock } = req.server.deps;
  const at = clock.now().toISOString();
  const s: Scope = { person, barangay: await resolveBarangay(store, person, 'payments', q.barangay_id), method: q.method };
  const sub = (label: string) => canOpenSub(person, 'payments', subSlug(label));
  const gate = async <T>(allowed: boolean, read: () => Promise<T>): Promise<SourceBlock<T>> => (allowed ? guarded(at, async () => available(at, await read())) : denied<T>(at));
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
      collections: comparedBlock(p.collections, (d) => figures(d, { skip: ['net_by_day', 'recent', 'by_service', 'e_wallet_share'], arrays: { by_method: 'method' } })),
      states: comparedBlock(p.states, (d) => figures(d)),
      reconciliation: comparedBlock(p.reconciliation, (d) => figures(d)),
    });
  }
  const body = {
    contract: 'payment-analytics-v1' as const, generated_at: at, timezone: 'Asia/Manila' as const, range, filters: { barangay_id: q.barangay_id ?? null, method: q.method ?? null },
    // Q-20: every payment is a test payment until a live gateway is approved.
    ...testData(req, ['MOCK_PAYMENTS']), test_payments_only: true as const, compare,
    ...now,
    pending: await gate(sub('Transactions'), () => pending(store, s)),
    not_available: [
      { metric: 'bank_transfer', reason: 'No bank-transfer method exists; the methods are GCash, Maya and Onsite' },
      { metric: 'deposits', reason: 'Deposits are not recorded' },
      { metric: 'treasury_confirmation', reason: 'No treasury confirmation step exists (Q-20); "matched" is against the provider report' },
      { metric: 'payer_name', reason: 'Payment rows carry the request reference, not the payer (Q-17)' },
    ],
  };
  return { ...body, summary: paymentSummary(body, { barangay: s.barangay, method: q.method }) };
}
