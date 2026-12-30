import { formatDate, formatDateTime } from '../../lib/format-date.ts';
import { americanWords, optionLabel } from '../../lib/display-words.ts';
import { PAYMENT_STATUS_WORD, READY_FOR_PICKUP, residentStatusLabel } from '../../lib/status-labels.ts';
import type { Cell } from '../../lib/xlsx.ts';
import type { PaidPayment } from './payment-analytics.ts';

/**
 * The Dokyu, Tulong and Payments overview files as people read them (E2E 25 Dec 2026, PAY-14, D09, T28): short tables of
 * the page's own figures, with pesos, Manila dates, names and the status words staff see. The PDF and the Word file print
 * these tables; the spreadsheet has them too, and keeps every figure row (one per day and so on) on sheets after them. Lists of
 * requests or payments are tables only: as figure rows, one record took ten lines.
 */
export interface ReportTable {
  name: string;
  columns: Array<{ header: string; width: number }>;
  rows: Cell[][];
}
type Body = Record<string, unknown>;
type Rows = Array<Record<string, unknown>>;

const PESOS = '(pesos)';
export const isPesoFigure = (figure: string) => figure.endsWith(PESOS);
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
/** How a figure was counted, for a program and not a reader; and ids and keys beside a name. */
const LEFT_OUT = new Set(['id', 'basis', 'authority', 'meaning', 'service_key', 'version']);

/** Requests or payments one by one. */
const isRecordList = (v: unknown) =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every((x) => typeof (x as Body | null)?.['ref'] === 'string' || typeof (x as Body | null)?.['reference_no'] === 'string');

/** A block's data with names, pesos, Manila dates and staff status words, before it is laid out as figure rows. */
export function plainData(v: unknown): unknown {
  if (typeof v === 'string') return ISO_TIME.test(v) ? formatDateTime(v) : ISO_DAY.test(v) ? formatDate(v) : residentStatusLabel(v);
  if (Array.isArray(v)) return v.map((x) => plainEntry(plainData(x)));
  if (v === null || typeof v !== 'object') return v;
  return Object.fromEntries(
    Object.entries(v)
      .filter(([k, x]) => !LEFT_OUT.has(k) && !isRecordList(x))
      .map(([k, x]) => [/(^|_)centavos$/.test(k) ? k.replace(/_?centavos$/, `_${PESOS}`) : residentStatusLabel(k), plainData(x)]),
  );
}
/** A list entry is called by its service, method, status or month; its barangay stays a figure of its own. */
function plainEntry(x: unknown): unknown {
  if (x === null || typeof x !== 'object' || Array.isArray(x)) return x;
  const { barangay, ...o } = x as Record<string, unknown>;
  const by = ['item', 'method', 'status', 'working_days', 'month'].find((k) => typeof o[k] === 'string');
  if (!by || o['name'] || o['label'] || o['start']) return x;
  const { [by]: name, ...rest } = o;
  return { name, ...rest, ...(barangay === undefined ? {} : { Barangay: barangay }) };
}

const peso = (centavos: unknown): Cell => (typeof centavos === 'number' ? { peso: centavos } : 'Not recorded');
const when = (iso: unknown): Cell => (typeof iso === 'string' ? formatDateTime(iso) : '');
export const figure = (v: unknown): Cell => (v === null || v === undefined ? 'Not available' : (v as Cell));
export const measured = (v: unknown): Cell => (v === null || v === undefined ? 'Too few cases to measure' : (v as Cell));
export const cols = (...c: Array<[string, number]>) => c.map(([header, width]) => ({ header, width }));
export const summaryTable = (name: string, rows: Cell[][]): ReportTable => ({
  name,
  columns: cols(['Figure', 60], ['Value', 40]),
  rows,
});
export const dataOf = (body: Body, key: string) => (body[key] as { data: Record<string, unknown> | null } | undefined)?.data ?? null;
/** "Waiting for release (first 50 of 82)": a list that stops short says so. */
export const listName = (name: string, shown: number, total: number) => (shown < total ? `${name} (first ${shown} of ${total})` : name);

/** The Dokyu or Tulong overview's figures as tables. A block the person cannot read has none. */
export function serviceTables(kind: 'dokyu' | 'tulong', body: Body): ReportTable[] {
  const out: ReportTable[] = [];
  const dokyu = kind === 'dokyu';
  const what = dokyu ? 'Requests' : 'Applications';
  const one = dokyu ? 'Document' : 'Program';
  const q = dataOf(body, 'queue');
  if (q) {
    const decided = q['decided_in_range'] as { approved: number; rejected: number };
    const within = q['within_published_time'] as { n: number; count: number } | null;
    out.push(
      summaryTable('Summary', [
        ['Open now', figure(q['open'])],
        ['Filed in these dates', figure(q['filed_in_range'])],
        ['Approved in these dates', decided.approved],
        ['Rejected in these dates', decided.rejected],
        ['Released in these dates', figure(q['released_in_range'])],
        ['Usual days from filing to the decision (median)', measured((q['time_to_decide'] as Body)['median_days'])],
        ['Usual working days from filing to release (median)', measured((q['turnaround'] as Body)['median_working_days'])],
        ...(within ? ([['Ready within the published time', `${within.count} of ${within.n}`]] as Cell[][]) : []),
        ...(q['overdue_open'] === null ? [] : ([['Open past the published time', figure(q['overdue_open'])]] as Cell[][])),
      ]),
    );
    const by = q['by_status'] as Record<string, number>;
    out.push({
      name: 'By status',
      columns: cols(['Status', 60], [what, 40]),
      rows: Object.entries(by)
        .filter(([, n]) => n > 0)
        .map(([s, n]) => [residentStatusLabel(s), n]),
    });
    out.push({
      name: 'Time in each step',
      columns: cols(
        ['Status', 30],
        ['Open now', 12],
        ['Usual days in this step (median)', 25],
        ['Longest waiting', 25],
        ['Days waiting', 12],
      ),
      rows: (q['stages'] as Rows).map((s) => {
        const oldest = s['oldest'] as Body | null;
        return [
          residentStatusLabel(s['status'] as string),
          figure(s['open']),
          measured((s['days_in_stage'] as Body)['median_days']),
          oldest ? (oldest['reference_no'] as string) : '',
          oldest ? (oldest['days_waiting'] as number) : '',
        ];
      }),
    });
    out.push({
      name: dokyu ? 'By document' : 'By program',
      columns: cols(
        [one, 40],
        ['Open now', 12],
        ['Released', 12],
        ['Usual working days to release (median)', 22],
        ['Published working days', 14],
      ),
      rows: (q['services'] as Rows).map((s) => [
        `${s['item'] as string}${s['switched_off'] ? ' (switched off)' : ''}`,
        figure(s['open']),
        figure(s['released_in_range']),
        measured(s['median_working_days']),
        s['target_working_days'] === null ? 'Not set' : (s['target_working_days'] as number),
      ]),
    });
    const waiting = q['awaiting_release'] as { total: number; items: Rows };
    out.push({
      name: listName('Approved, waiting for release', waiting.items.length, waiting.total),
      columns: cols(
        ['Reference', 18],
        [one, 34],
        ['Barangay', 18],
        ['Status', 18],
        ['Approved on', 22],
        ['Days waiting', 12],
        ...(dokyu ? [] : ([[`Amount approved ${PESOS}`, 18]] as Array<[string, number]>)),
      ),
      rows: waiting.items.map((r) => [
        r['reference_no'] as string,
        r['type_name'] as string,
        r['barangay'] as string,
        residentStatusLabel(r['status'] as string),
        when(r['since']),
        r['days_waiting'] as number,
        ...(dokyu ? [] : [peso(r['amount_approved_centavos'])]),
      ]),
    });
  }
  const pickup = dataOf(body, 'pickup');
  if (pickup) {
    const items = pickup['oldest'] as Rows;
    out.push({
      name: listName(READY_FOR_PICKUP, items.length, pickup['waiting'] as number),
      columns: cols(['Reference', 18], [one, 40], ['Barangay', 20], ['Ready since', 22], ['Days waiting', 12]),
      rows: items.map((r) => [
        r['reference_no'] as string,
        r['type_name'] as string,
        r['barangay'] as string,
        when(r['since']),
        r['days_waiting'] as number,
      ]),
    });
  }
  const fees = dataOf(body, 'fees');
  if (fees)
    out.push(
      summaryTable('Fees (test payments)', [
        ['Payments', figure(fees['payments'])],
        [`Paid ${PESOS}`, peso(fees['gross_centavos'])],
        [`Refunded ${PESOS}`, peso(fees['refunded_centavos'])],
        [`Collected, less refunds ${PESOS}`, peso(fees['net_centavos'])],
      ]),
    );
  const cash = dataOf(body, 'cash');
  if (cash)
    out.push(
      summaryTable('Released', [
        [`Cash released ${PESOS}`, peso(cash['cash_released_centavos'])],
        ['Cash releases', figure(cash['cash_payouts'])],
        ['Cash releases with no amount recorded', figure(cash['cash_payouts_without_amount'])],
        ['Goods releases', figure(cash['goods_payouts'])],
        ['Service releases', figure(cash['service_payouts'])],
      ]),
    );
  const classes = dataOf(body, 'classes');
  if (classes) {
    const age = classes['by_age'];
    out.push(
      summaryTable('Approved applicants', [
        ['People approved in these dates', figure(classes['approved_applicants'])],
        ...Object.entries(classes['by_class'] as Record<string, number>).map(([c, n]): Cell[] => [optionLabel(c), n]),
        ['In none of these groups', figure(classes['with_none_of_these'])],
        // The age bands as the page shows them: a small count stays hidden.
        ...(typeof age === 'string'
          ? [['By age', age] as Cell[]]
          : Object.entries(age as Record<string, Cell>).map(([b, n]): Cell[] => [
              b === 'not_recorded' ? 'Age not recorded' : `Age ${b}`,
              n,
            ])),
      ]),
    );
  }
  const budgets = dataOf(body, 'budgets');
  if (budgets)
    out.push({
      name: 'Program budgets',
      columns: cols(['Program', 34], ['Budget period', 30], [`Budget ${PESOS}`, 18], [`Cash released ${PESOS}`, 18], [`Left ${PESOS}`, 18]),
      rows: (budgets['programmes'] as Rows).map((p) => {
        const b = p['budget'] as (Body & { period: { from: string; to: string } }) | null;
        if (!b)
          return [p['item'] as string, p['reason'] === 'NO_BUDGET_ENTERED' ? 'No budget entered' : 'Too many records to count', '', '', ''];
        return [
          p['item'] as string,
          `${formatDate(b.period.from)} to ${formatDate(b.period.to)}`,
          peso(b['amount_centavos']),
          peso(b['cash_released_centavos']),
          b['remaining_centavos'] === null ? 'Only for LGU-wide access' : peso(b['remaining_centavos']),
        ];
      }),
    });
  return out;
}

const DISCREPANCY: Record<string, string> = {
  missing_at_provider: 'Not found at the payment provider',
  missing_here: 'Not found in our records',
  amount_mismatch: 'Amount differs',
};
const paymentWord = (s: unknown) => PAYMENT_STATUS_WORD[s as keyof typeof PAYMENT_STATUS_WORD] ?? americanWords(String(s));

/** The payments started and not yet paid: one table, which takes the place of the block's figure rows in the spreadsheet. */
export const NOT_YET_PAID = 'Started, not yet paid';

/** The Payments overview's figures as tables, and one row per payment with its Official Receipt number. */
export function paymentTables(body: Body): ReportTable[] {
  const out: ReportTable[] = [];
  const c = dataOf(body, 'collections');
  if (c) {
    out.push(
      summaryTable('Collected', [
        ['Payments', figure(c['payments'])],
        [`Paid ${PESOS}`, peso(c['gross_centavos'])],
        [`Refunded ${PESOS}`, peso(c['refunded_centavos'])],
        [`Collected, less refunds ${PESOS}`, peso(c['net_centavos'])],
        [`Average payment ${PESOS}`, c['average_centavos'] === null ? 'Not available' : peso(c['average_centavos'])],
      ]),
      {
        name: 'By payment method',
        columns: cols(['Method', 40], ['Payments', 20], [`Collected ${PESOS}`, 30]),
        rows: (c['by_method'] as Rows).map((m) => [m['method'] as string, m['payments'] as number, peso(m['net_centavos'])]),
      },
      {
        name: 'By service',
        columns: cols(['Service', 50], ['Payments', 20], [`Collected ${PESOS}`, 30]),
        rows: (c['by_service'] as Rows).map((m) => [m['item'] as string, m['payments'] as number, peso(m['net_centavos'])]),
      },
    );
    const list = (body['paid_list'] as PaidPayment[] | undefined) ?? [];
    out.push({
      name: listName('Payments', list.length, c['payments'] as number),
      columns: cols(
        ['Payment', 20],
        ['Official Receipt no.', 18],
        ['Request', 18],
        ['Service', 28],
        ['Barangay', 18],
        ['Method', 12],
        ['Status', 12],
        ['Paid on', 24],
        [`Amount ${PESOS}`, 16],
        [`Refunded ${PESOS}`, 16],
      ),
      rows: list.map((p) => [
        p.ref,
        p.or_number ?? '',
        p.request_ref,
        p.item,
        p.barangay,
        p.method,
        paymentWord(p.status),
        when(p.paid_at),
        peso(p.amount_centavos),
        peso(p.refunded_centavos),
      ]),
    });
  }
  const states = dataOf(body, 'states');
  if (states)
    out.push({
      name: 'Payments started, by state',
      columns: cols(['State', 60], ['Payments', 40]),
      rows: Object.entries(states['by_status'] as Record<string, number>).map(([s, n]) => [paymentWord(s), n]),
    });
  const pending = dataOf(body, 'pending');
  if (pending) {
    const items = pending['oldest'] as Rows;
    out.push({
      name: listName(NOT_YET_PAID, items.length, pending['pending'] as number),
      columns: cols(
        ['Payment', 20],
        ['Official Receipt no.', 18],
        ['Request', 18],
        ['Service', 30],
        ['Barangay', 18],
        ['Method', 12],
        ['Started on', 24],
        [`Amount ${PESOS}`, 16],
      ),
      rows: items.map((p) => [
        p['ref'] as string,
        (p['or_number'] as string | null) ?? '',
        p['request_ref'] as string,
        p['item'] as string,
        p['barangay'] as string,
        p['method'] as string,
        when(p['created_at']),
        peso(p['amount_centavos']),
      ]),
    });
  }
  const recon = dataOf(body, 'reconciliation');
  if (recon)
    out.push(
      summaryTable('Reconciliation', [
        ['Days reconciled', `${recon['days_reconciled'] as number} of ${recon['days_in_range'] as number}`],
        ['Matched payments', figure(recon['matched'])],
        ['Differences found', figure(recon['discrepancies'])],
        ...Object.entries(recon['by_kind'] as Record<string, number>).map(([k, n]): Cell[] => [DISCREPANCY[k] ?? k, n]),
      ]),
    );
  return out;
}
