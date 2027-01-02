import type { FastifyRequest } from 'fastify';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { docx } from '../../lib/docx.ts';
import { pdfTable } from '../../lib/pdf-table.ts';
import { exportFileName } from '../../lib/file-names.ts';
import { xlsxBook, type Cell } from '../../lib/xlsx.ts';
import { canOpenTab, tabByKey, visibleBarangays } from '../access/engine.ts';
import { requireStaff } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { advisoryAnalytics, centreAnalytics, incidentAnalytics } from '../sakuna-insights/analytics.ts';
import { analyticsTable, samplesMarked } from '../sakuna-insights/exports.ts';
import { sakunaSummary } from '../sakuna-insights/summary.ts';
import { INCIDENT_TYPES } from '../sakuna/service.ts';
import type { RegisterFilters } from '../sakuna-insights/register.ts';
import { filterWords } from '../sakuna-insights/words.ts';
import { paymentAnalytics } from './payment-analytics.ts';
import { OVERVIEW_HEADS, activeDokyuItems, canExportSakuna, exportAllowed, type OverviewPage } from './policy.ts';
import { residentAnalytics } from './resident-analytics.ts';
import { SECTOR_LABELS, type Sector } from '../registry/people.ts';
import { serviceAnalytics } from './service-analytics.ts';
import { NOT_YET_PAID, isPesoFigure, paymentTables, plainData, serviceTables, type ReportTable } from './report-tables.ts';
import { peopleTables, sakunaTables, type SakunaBodies } from './sakuna-people-tables.ts';
import type { SuppressedTable } from './suppress.ts';
import { advisorySummary, centreSummary, incidentSummary, type Filters } from './summary.ts';
import { formatDate, formatDateTime } from '../../lib/format-date.ts';
import { formatCount, formatPesoPlain } from '../../lib/format-money.ts';
import { americanWords, optionLabel } from '../../lib/display-words.ts';
import { COMMAND_PHASE_WORD, PAYMENT_STATUS_WORD, READY_FOR_PICKUP } from '../../lib/status-labels.ts';
import { CLASS_LABELS } from '../residents/options.ts';

type Blocks = Record<string, { status: string; data: unknown }>;
function sakunaSentences(dataset: string, body: Record<string, unknown>, q: Filters): string[] {
  const b = body as Blocks;
  if (dataset === 'incident-analytics') return incidentSummary({ command: b['command'], legacy: b['legacy'] }, q);
  if (dataset === 'centre-analytics') return centreSummary({ roster: b['roster'], listing: b['listing'] }, q);
  if (dataset === 'advisory-analytics') return advisorySummary({ managed: b['managed'], legacy: b['legacy'] }, q);
  return [];
}

/**
 * Q-50 (API-DASHBOARDS §5, OVERVIEW-SPEC §1.6): an overview's figures as .pdf, .xlsx or .docx, from the same reads,
 * filters, gates and scope as the page's own endpoints (QA2-02), so the file equals the page. A block the person cannot
 * read, or cannot export (Sakuna: Export reports on that block's own data, QA1-06), is listed under "Not included".
 * Age × sex and the Tulong age bands keep their suppression. "Prepared for" is free text, printed in the header and kept
 * in the audit.
 */
const EXPORT_MAX_ROWS = 5000;
export type Format = 'pdf' | 'xlsx' | 'docx';
interface ExportQuery {
  from?: string | undefined;
  to?: string | undefined;
  barangay_id?: string | undefined;
  service_key?: string | undefined;
  prepared_for?: string | undefined;
  type?: string | undefined;
  source?: RegisterFilters['source'];
  event_id?: string | undefined;
  office_id?: string | undefined;
  level?: 'info' | 'warning' | 'danger' | undefined;
  method?: 'GCash' | 'Maya' | 'Onsite' | undefined;
  sector?: Sector | undefined;
}

const TAB: Record<OverviewPage, string> = {
  sakuna: 'sakuna',
  dokyu: 'dokyu',
  tulong: 'tulong',
  residents: 'residents',
  payments: 'payments',
};
const SECTION: Record<OverviewPage, string> = {
  sakuna: 'Sakuna',
  dokyu: 'Dokyu',
  tulong: 'Tulong',
  residents: 'Residents',
  payments: 'Payments',
};
/** The one filter of its own each page but Sakuna has: its key and what the file calls it. */
const OWN_FILTER: Partial<Record<OverviewPage, { key: string; label: string }>> = {
  dokyu: { key: 'service_key', label: 'Service' },
  tulong: { key: 'service_key', label: 'Program' },
  residents: { key: 'sector', label: 'Sector' },
  payments: { key: 'method', label: 'Payment method' },
};
const manilaStamp = formatDateTime;
const longDay = formatDate;

/** "Prepared for": control and bidi characters removed, trimmed, at most 120 characters counted as code points (QA1-12). */
export function preparedFor(v: string | undefined) {
  const drop = (ch: string) => {
    const c = ch.codePointAt(0)!;
    return (
      c < 0x20 ||
      (c >= 0x7f && c <= 0x9f) ||
      (c >= 0x202a && c <= 0x202e) ||
      (c >= 0x2066 && c <= 0x2069) ||
      c === 0x200e ||
      c === 0x200f ||
      c === 0xfffe ||
      c === 0xffff
    );
  };
  const s = [...(v ?? '')]
    .map((ch) => (drop(ch) ? ' ' : ch))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  if ([...s].length > 120)
    throw new AppError(400, 'VALIDATION_FAILED', 'Prepared for is at most 120 characters', { field: 'prepared_for' });
  return s || null;
}

/** Values in words for the file (QA1-21): codes become words; a null figure says why it has no value. */
const WORDS: Record<string, string> = {
  available: 'Shown',
  partial: 'Partly shown',
  denied: 'Not in your access',
  unavailable: 'Too many records to count here',
  under_1_day: 'Under 1 day',
  '1_to_2_days': '1 to 2 days',
  '3_to_6_days': '3 to 6 days',
  '7_days_or_more': '7 days or more',
  today: 'Today',
  '1_day': '1 day',
  '2_days_or_more': '2 days or more',
  days_since_submission: 'Days since submission',
  test_only: 'Test data only',
  test_payments: 'Test payments only',
  a_person_may_be_in_more_than_one: 'A person may be in more than one class',
  NO_BUDGET_ENTERED: 'No budget entered for this program',
  APPROVED_AMOUNTS_NOT_STORED: 'Approved amounts are not taken off the budget',
  SCOPED_TO_BARANGAYS: 'Only for LGU-wide access',
  NO_ACCESS: 'Not in your access',
  NOT_RECORDED: 'Not recorded',
  ANALYTICS_LOCAL_LIMIT: 'Too many records to count here',
  TOO_MANY_RECORDS: 'Too many records to count here',
  DIGITAL_ID_SCOPE_NARROWER: 'Your Resident ID access covers fewer barangays',
  whole_lgu: 'Whole LGU',
  your_barangays: 'Your barangays',
  weekends_excluded_holidays_not_counted: 'Weekends are left out. Holidays count as working days.',
  // Standards batch 3: the ID is "Resident ID" (the stored codes stay).
  your_digital_id_and_residents_barangays: 'Barangays in both your Resident ID and Residents access',
  first_successful_fetch_of_own_active_digital_id: 'The first time the resident opened their active Resident ID',
};
function word(figure: string, v: Cell): Cell {
  if (v === null || v === undefined) return /median|90th|p90|percentile/i.test(figure) ? 'Too few cases to measure' : 'Not available';
  if (typeof v === 'string')
    return WORDS[v] ?? (/^[a-z0-9]+(_[a-z0-9]+)+$/.test(v) ? americanWords(v.charAt(0).toUpperCase() + v.slice(1).replace(/_/g, ' ')) : v);
  return v;
}
const text = (c: Cell): string =>
  c === null || c === undefined
    ? ''
    : typeof c === 'object'
      ? 'datetime' in c
        ? manilaStamp(c.datetime)
        : 'peso' in c
          ? formatPesoPlain(c.peso)
          : formatDate(c.date)
      : typeof c === 'number'
        ? formatCount(c)
        : String(c);

/** The suppressed age × sex table as figure rows, display values only (a hidden count stays "<5", "hidden" or a range). */
function flatTable(t: SuppressedTable) {
  if (t.hidden_table) return { note: t.sentence ?? 'Hidden', total: t.total };
  const out: Record<string, string> = {};
  t.rows.forEach((r, i) =>
    t.columns.forEach((c, j) => {
      out[`${r} · ${c}`] = t.cells[i]![j]!.display;
    }),
  );
  t.rows.forEach((r, i) => {
    out[`${r} · All`] = t.row_totals[i]!.display;
  });
  t.columns.forEach((c, j) => {
    out[`All · ${c}`] = t.column_totals[j]!.display;
  });
  out['All'] = String(t.total);
  return out;
}

/** The Tulong age bands as figure rows: shown counts, a suppressed band's display as is; hidden whole, the sentence. */
type AgeBands = {
  by_age: Array<{ band: string; count: number | null; display: string }>;
  by_age_hidden_table: boolean;
  by_age_sentence: string | null;
};
function flatAges<T extends AgeBands>(d: T) {
  const { by_age, by_age_hidden_table, by_age_sentence, ...rest } = d;
  return {
    ...rest,
    by_age: by_age_hidden_table
      ? (by_age_sentence ?? 'Hidden')
      : Object.fromEntries(by_age.map((b) => [b.band, b.count ?? b.display] as [string, number | string])),
  };
}

/** How people were registered, by who registered them: the page's groups repeat the counts, so they are left out here. */
interface Channels {
  status: string;
  data: ({ groups: unknown; added_in_range: Array<{ group: string; channel: string; count: number }> } & Record<string, unknown>) | null;
}
function flatChannels(b: Channels): Channels {
  if (!b.data) return b;
  const { groups: _groups, added_in_range, ...rest } = b.data;
  const added: Record<string, Record<string, number>> = {};
  for (const a of added_in_range) (added[a.group] ??= {})[a.channel] = a.count;
  return { ...b, data: { ...rest, added_in_range: added } as unknown as NonNullable<Channels['data']> };
}

interface Part {
  name: string;
  status: string;
  reasons: string[];
  rows: Array<[string, Cell]>;
}
interface Read {
  parts: Part[];
  /** The page's figures as tables (report-tables.ts, sakuna-people-tables.ts); empty when the person may read none of them. */
  tables: ReportTable[];
  summary: string[];
  reasons: string[];
  notStored: string[];
  /** What a reader has to know to read the tables right. */
  notes: string[];
  filters: Record<string, string | null>;
  range: { from: string; to: string };
}
type Body = Record<string, unknown> & {
  summary?: string[];
  test_data_reasons?: string[];
  range?: { from: string; to: string };
  not_available?: Array<{ metric: string; reason: string }>;
};

/**
 * QA3-P10: the human labels the portal shows for enum keys, so the file reads like the page. Incident types are the
 * backend's own INCIDENT_TYPES (plus the two command-only types), as the portal's INCIDENT_TYPE_LABELS; command phases
 * as the portal's PHASE_LABELS (the status module's COMMAND_PHASE_WORD). Stored status words that are already words (New, Approved, …) are left as they are.
 */
const ENUM_LABELS: Record<string, string> = {
  sos: 'SOS',
  rescue: 'Rescue',
  ...INCIDENT_TYPES,
  // Command phases and payment states as the status module words them (standards batch 4).
  ...COMMAND_PHASE_WORD,
  critical: 'Critical',
  high: 'High',
  moderate: 'Moderate',
  low: 'Low',
  unknown: 'Unknown',
  not_triaged: 'Not triaged yet',
  info: 'Info',
  warning: 'Warning',
  danger: 'Danger',
  communities: 'Communities',
  municipality_public: 'Whole municipality',
  resident_app: 'Resident (app)',
  staff_intake: 'Staff intake',
  legacy_adopted: 'Older app report, adopted',
  legacy_resident: 'Resident (older app)',
  imported: 'Imported',
  hotline: 'Hotline',
  walk_in: 'Walk-in',
  responder: 'Responder',
  barangay: 'Barangay',
  outreach: 'Outreach',
  app: 'App',
  not_recorded: 'Not recorded',
  resident: 'Residents',
  staff: 'Staff',
  legacy: 'Older app',
  ...PAYMENT_STATUS_WORD,
  In_review: 'In review',
  // QA9-03: reconciliation discrepancy kinds and other keys that reach the files.
  missing_at_provider: 'Not found at the payment provider',
  missing_here: 'Not found in our records',
  amount_mismatch: 'Amount differs',
  today: 'Today',
  '1_day': '1 day',
  '2_days_or_more': '2 days or more',
  // Standards batch 3: the sector classes (stored values, kept as keys) read in sentence case, as the app shows them.
  ...Object.fromEntries(CLASS_LABELS.map((c) => [c, optionLabel(c)])),
};
const enumLabel = (k: string) => ENUM_LABELS[k] ?? k;
/** A figure name's parts ("By type · flood") with each enum key read as its label ("By type · Flooding"). */
const labelFigure = (figure: string) =>
  figure
    .split(' · ')
    .map((part) => part.split(': ').map(enumLabel).join(': '))
    .join(' · ');

/** The overviews whose files are read as reports: pesos, Manila dates and names in every row (E2E 25 Dec 2026). */
const PLAIN = new Set(['dokyu', 'tulong', 'payments']);

/** What those files call a figure, by the name its key gives it. */
const READABLE: Record<string, string> = {
  Open: 'Open now',
  'Filed in range': 'Filed in these dates',
  'Filed trend': 'Filed over time',
  Bucket: 'Grouped',
  'Decided in range': 'Decided in these dates',
  'Time to decide': 'Filing to decision',
  'Median days': 'Usual days (median)',
  'P90 days': 'Days within which 9 in 10 were done',
  'Median working days': 'Usual working days (median)',
  'P90 working days': 'Working days within which 9 in 10 were done',
  'Released in range': 'Released in these dates',
  Turnaround: 'Filing to release',
  'Distribution working days': 'Working days taken',
  Within: 'Within the published time',
  Over: 'Past the published time',
  'No target': 'No published time',
  'Ready in range': 'Ready in these dates',
  'To ready': `Filing to ${READY_FOR_PICKUP}`,
  'Overdue open': 'Open past the published time',
  'Awaiting release': 'Approved, waiting for release',
  Stages: 'Step',
  'Days in stage': 'Days in this step',
  Oldest: 'Longest waiting',
  'Oldest open': 'Open the longest',
  'Reference no': 'Reference',
  'Type name': 'Service',
  Since: 'Waiting since',
  Services: 'Service',
  'Open with flags': 'Open with a flagged requirement',
  'Median working days to ready': `Usual working days to ${READY_FOR_PICKUP} (median)`,
  'Target working days': 'Published working days',
  'Within target': 'Within the published time',
  'Working days note': 'How working days are counted',
  Waiting: 'Waiting now',
  'Cash payouts': 'Cash releases',
  'Cash payouts without amount': 'Cash releases with no amount recorded',
  'Goods payouts': 'Goods releases',
  'Service payouts': 'Service releases',
  'With none of these': 'In none of these groups',
  'Profile not found': 'Resident record not found',
  Incomplete: 'Some programs could not be counted',
  Programs: 'Program',
  'Cash released scope': 'Cash released covers',
  'Set aside reason': 'Set aside, why not shown',
  'Remaining (pesos)': 'Left (pesos)',
  'Remaining reason': 'Left, why not shown',
  'Gross (pesos)': 'Paid (pesos)',
  'Net (pesos)': 'Collected, less refunds (pesos)',
  'Average (pesos)': 'Average payment (pesos)',
  'E wallet share': 'GCash and Maya',
  'E wallet net (pesos)': 'Collected, less refunds (pesos)',
  'Of net (pesos)': 'Out of all collected (pesos)',
  'Net by day': 'Collected over time',
  'Days in range': 'Days in these dates',
  Matched: 'Matched payments',
  Discrepancies: 'Differences found',
  'Matched share': 'Matched payments (percent)',
  'By kind': 'Differences by kind',
};
const readable = (figure: string, words: Record<string, string>) =>
  figure
    .split(' · ')
    .map((part) =>
      part
        .split(': ')
        .map((w) => (Object.hasOwn(words, w) ? words[w]! : w))
        .join(': '),
    )
    .join(' · ');

/**
 * The Sakuna and People files are read the same way (30 Dec 2026): no id or code, dates and reasons in words, and only
 * the days on which something happened. How a figure was counted is left out; the file's header says its scope.
 */
const NOT_FOR_READERS = new Set([
  'authority',
  'basis',
  'claimed_basis',
  'note',
  'not_summable',
  'scope',
  'step_timings_min_n',
  'waiting_by_day_basis',
]);
function forReaders(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (!Array.isArray(v))
    return Object.fromEntries(
      Object.entries(v)
        .filter(([k]) => !NOT_FOR_READERS.has(k))
        .map(([k, x]) => [k, forReaders(x)]),
    );
  const list = v as unknown[];
  const items = list.filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object');
  if (items.length && items.every((x) => typeof x['band'] === 'string' && typeof x['count'] === 'number'))
    return Object.fromEntries(items.map((x) => [x['band'], x['count']]));
  const quiet = (x: unknown) =>
    x !== null && typeof x === 'object' && 'start' in x && Object.values(x).every((n) => typeof n === 'string' || n === 0);
  return list.filter((x) => !quiet(x)).map(forReaders);
}
const READABLE_FIGURES: Record<string, string> = {
  Bucket: 'Grouped',
  'Created in range': 'Made in these dates',
  'Published in range': 'Published in these dates',
  'Published but expired': 'Published, no longer in effect',
  'Registered in range': 'Registered in these dates',
  'Added in range': 'Registered in these dates',
  'Verified in range': 'Verified in these dates',
  'Rejected in range': 'Rejected in these dates',
  'Time to verify': 'From sending the ID to the decision',
  'Median days': 'Usual days (median)',
  'P90 days': 'Days within which 9 in 10 were done',
  'Median (minutes)': 'Usual minutes (median)',
  '90th percentile (minutes)': 'Minutes within which 9 in 10 were done',
  'By week': 'Registered over time',
  'Id issued': 'Resident ID issued',
  'Id claimed': 'Resident ID claimed',
  'Id claimed recorded since': 'Resident ID claimed, recorded since',
  'Submitted verification': 'Sent an ID for verification',
  'Active events': 'Disasters with active incidents',
  'Active cases': 'Active incidents',
  'Barangays assessed': 'Barangays with a damage report',
  'Assessments submitted': 'Damage reports submitted',
  Submitted: 'Damage reports submitted',
  Lots: 'Batches',
  'Low stock lots': 'Batches running low',
  'Unknown lots': 'Batches with no opening count yet',
  'Items low': 'Running low',
  'Lot code': 'Batch',
  Available: 'Free to give',
  Line: 'Low level',
  'Unit code': 'Unit',
  'Releases in range': 'Hand-outs in these dates',
  Releases: 'Hand-outs',
  'Pending review': 'Relief requests waiting for review',
};

/** One block's figure rows (Figure, Value), through the Sakuna v2 table builder. `samples`: say which rows are samples. */
export function blockRows(dataset: string, body: Body, key: string, label: string, samples = true): Part {
  const b = body[key] as { status: string; reasons: string[]; data?: unknown } | undefined;
  if (!b) return { name: label, status: 'denied', reasons: ['NO_ACCESS'], rows: [] };
  const service = PLAIN.has(dataset);
  const plain = { ...body, [key]: { ...b, data: service ? plainData(b.data) : forReaders(b.data) } };
  const figureName = (f: string) => labelFigure(readable(f, service ? READABLE : READABLE_FIGURES));
  const built = analyticsTable(dataset, '', plain, [key], { [key]: label }, { own: !service, samples });
  return {
    name: label,
    status: b.status,
    reasons: b.reasons,
    rows: built.rows
      .slice(1)
      .filter((r) => r[0] !== 'Not available' && !(/reason$/i.test(String(r[1] ?? '')) && (r[2] === null || r[2] === undefined)))
      .map((r) => {
        if (PLAIN.has(dataset) && typeof r[2] === 'number' && isPesoFigure(String(r[1]))) return [figureName(String(r[1])), { peso: r[2] }];
        const v = word(String(r[1] ?? ''), r[2]);
        return [figureName(String(r[1] ?? '')), typeof v === 'string' ? enumLabel(v) : v] as [string, Cell];
      }),
  };
}
/** QA1-06: a Sakuna block is written only with Export reports on its own data; else it is listed as not included. */
const notExported = (body: Body, key: string): Body => ({
  ...body,
  [key]: { status: 'denied', reasons: ['EXPORT_NOT_GRANTED'], complete: false, checked_at: '', data: null },
});

type Gate = { status: string; reasons: string[]; data: unknown };
/**
 * Sakuna dashboard additions (owner, 30 Nov 2026): the fields read beside the blocks, as parts of their own under the
 * gate of the block they come with. Map coordinates are not written to the file (the register export has none either).
 */
function sakunaExtras(dataset: string, body: Body): Array<{ item: string; part: Part }> {
  // The block's own status; a readable block whose field is null was past the local bound.
  const gate = (b: unknown, value: unknown) => {
    const g = b as Gate;
    return g.data !== null && value === null
      ? { status: 'unavailable', reasons: ['ANALYTICS_LOCAL_LIMIT'] }
      : { status: g.status, reasons: g.reasons };
  };
  if (dataset === 'incident-analytics') {
    const a = body['active'] as {
      total: number;
      with_location: number;
      items: Array<{ reference_no: string; type: string; barangay: string; phase: string; updated_at: string }>;
    } | null;
    const g = gate(body['command'], a);
    const rows: Array<[string, Cell]> = a
      ? [
          ['Active now', a.total],
          ['With a map location', a.with_location],
          ['Listed below (most recently updated first)', a.items.length],
          ...a.items.map((i): [string, Cell] => [
            i.reference_no,
            `${enumLabel(i.type)} · ${i.barangay} · ${enumLabel(i.phase)} · updated ${manilaStamp(i.updated_at)}`,
          ]),
        ]
      : [];
    return [{ item: 'Command & response', part: { name: 'Active incidents now', ...g, rows } }];
  }
  if (dataset === 'centre-analytics') {
    const roster = body['roster'] as Gate;
    const open = body['open_centres'] as number | null;
    const needs = body['support_needs'] as {
      families_with_record: number;
      needs: Array<{ key: string; label: string; families: number }>;
      by_centre: Array<{ centre_id: string; needs: Record<string, number> }>;
    } | null;
    const names = new Map(
      ((roster.data as { by_centre: Array<{ centre_id: string; name: string | null }> } | null)?.by_centre ?? []).map((c) => [
        c.centre_id,
        c.name ?? 'Unnamed center',
      ]),
    );
    const rows: Array<[string, Cell]> =
      open === null
        ? []
        : [
            ['Open centers (anyone checked in)', open],
            ['Families sheltered', body['families_sheltered'] as number],
            ...(needs
              ? [
                  ['Families with a needs record', needs.families_with_record] as [string, Cell],
                  ...needs.needs.map((n): [string, Cell] => [`Families with a need · ${n.label}`, n.families]),
                  ...needs.by_centre.flatMap((c) =>
                    needs.needs.map((n): [string, Cell] => [
                      `${names.get(c.centre_id) ?? 'Unnamed center'} · ${n.label}`,
                      c.needs[n.key] ?? 0,
                    ]),
                  ),
                ]
              : [['Recorded needs', 'Not in your access'] as [string, Cell]]),
          ];
    return [{ item: 'Evacuee monitoring', part: { name: 'Families sheltered and their needs', ...gate(roster, open), rows } }];
  }
  if (dataset === 'advisory-analytics') {
    const list = body['in_effect_items'] as Array<{ title: string; level: string; area_label: string; published_at: string | null }> | null;
    const rows: Array<[string, Cell]> = (list ?? []).map((a) => [
      a.title,
      `${enumLabel(a.level)} · ${a.area_label}${a.published_at ? ` · published ${manilaStamp(a.published_at)}` : ''}`,
    ]);
    return [{ item: 'Advisories & alerts', part: { name: 'Advisories in effect now', ...gate(body['managed'], list), rows } }];
  }
  return [];
}
/** The summary's relief items named by item in the file ("Relief by item: Rice · Quantity"). */
function fileShape(dataset: string, body: Body): Body {
  const relief = body['relief'] as Gate | undefined;
  const data = relief?.data as { relief_by_item?: Array<{ item: string; quantity: string; unit: string }> } | null | undefined;
  if (dataset !== 'summary' || !data?.relief_by_item) return body;
  return {
    ...body,
    relief: {
      ...relief,
      data: { ...data, relief_by_item: data.relief_by_item.map((i) => ({ label: i.item, quantity: i.quantity, unit: i.unit })) },
    },
  };
}

/** What a page does not have that changes how its tables are read. */
const NOTED = new Set(['stock_authority']);
/**
 * What each filter of the Sakuna overview counts for (30 Dec 2026): no filter reaches every figure, and a paper with
 * "Barangay: Tawad" on top read as if all of them were Tawad's.
 */
const sakunaReach = (q: ExportQuery): string[] => [
  ...(q.barangay_id
    ? [
        'The reports, people, families, damage and relief are those of the chosen barangay. Centers, places and stock are the ones in it, with everyone inside. Advisories are not narrowed to it',
      ]
    : []),
  ...(q.event_id
    ? ['The disaster counts for the incident, damage and relief figures. Centers, advisories and stock are shown for all disasters']
    : []),
  ...(q.type || q.source ? [`The ${q.type ? 'incident type' : 'source'} counts for the incident figures only`] : []),
  ...(q.office_id || q.level ? [`The ${q.office_id ? 'office' : 'level'} counts for the advisories only`] : []),
];
const SAKUNA_BODY: Record<string, keyof SakunaBodies> = {
  'incident-analytics': 'incidents',
  'centre-analytics': 'centres',
  'advisory-analytics': 'advisories',
  summary: 'summary',
};
/** The figures an export writes, block by block (exported for the QA2-02 test that they equal the page's endpoints). */
export async function exportParts(req: FastifyRequest, page: OverviewPage, q: ExportQuery): Promise<Read> {
  const person = req.staffCtx!.person;
  const base = { from: q.from, to: q.to, barangay_id: q.barangay_id };
  const reset = <T>(v: T) => {
    req.staffCtx = undefined;
    return v;
  };
  const tables: ReportTable[] = [];
  const parts: Part[] = [],
    summary: string[] = [],
    reasons = new Set<string>(),
    notStored = new Set<string>(),
    notes = new Map<string, string>();
  const take = (body: Body) => {
    for (const r of body.test_data_reasons ?? []) reasons.add(r);
    for (const n of body.not_available ?? []) {
      notStored.add(n.reason);
      if (NOTED.has(n.metric)) notes.set(n.metric, n.reason);
    }
    if (page !== 'sakuna') summary.push(...(body.summary ?? []));
    return body;
  };
  let range = { from: q.from ?? '', to: q.to ?? '' };
  const filters: Record<string, string | null> = { barangay_id: q.barangay_id ?? null };
  const tryRead = async (label: string, fn: () => Promise<Body>): Promise<Body | null> => {
    try {
      const b = take(reset(await fn()));
      if (b.range) range = { from: b.range.from, to: b.range.to };
      return b;
    } catch (e) {
      if (e instanceof AppError && e.statusCode === 403) {
        reset(null);
        parts.push({ name: label, status: 'denied', reasons: [e.code], rows: [] });
        return null;
      }
      throw e;
    }
  };
  switch (page) {
    case 'sakuna': {
      const barangayName = q.barangay_id ? ((await req.server.deps.store.repo(C.barangays).get(q.barangay_id))?.name ?? null) : null;
      // Exactly the page's filters per endpoint (QA2-02): type, source and event apply to the incident figures, office and
      // level to advisories, and the event to the relief releases too (owner, 30 Nov 2026; advisories have no disaster link).
      Object.assign(filters, {
        type: q.type ?? null,
        source: q.source ?? null,
        event_id: q.event_id ?? null,
        office_id: q.office_id ?? null,
        level: q.level ?? null,
      });
      const sources: Array<[string, () => Promise<unknown>, string, Array<[string, string, string]>]> = [
        [
          'incident-analytics',
          () => incidentAnalytics(req, { ...base, type: q.type, source: q.source, event_id: q.event_id }),
          'Incidents',
          [
            ['command', 'Command & response', 'App and staff reports (Command & response)'],
            ['legacy', 'Incident reports', 'Older app reports'],
          ],
        ],
        [
          'centre-analytics',
          () => centreAnalytics(req, base),
          'Evacuation centers',
          [
            ['listing', 'Evacuation centres', 'Older center list'],
            ['profiles', 'Centre profiles', 'Center profiles (as reported)'],
            ['roster', 'Evacuee monitoring', 'People present (your scope)'],
            ['managed', 'Centre readiness', 'Approved centers (readiness)'],
            ['flows', 'Evacuee monitoring', 'Evacuee flows'],
          ],
        ],
        [
          'advisory-analytics',
          () => advisoryAnalytics(req, { from: q.from, to: q.to, office_id: q.office_id, level: q.level, event_id: q.event_id }),
          'Advisories',
          [
            ['managed', 'Advisories & alerts', 'Advisories'],
            ['legacy', 'Advisories & alerts', 'Older advisories'],
          ],
        ],
        [
          'summary',
          () => sakunaSummary(req, { ...base, event_id: q.event_id }),
          'Damage, stock and relief',
          [
            ['damage', 'Damage & needs', 'Damage assessments'],
            ['stock', 'Relief & logistics', 'Relief stock'],
            ['relief', 'Relief & logistics', 'Relief handed out'],
          ],
        ],
      ];
      const bodies: SakunaBodies = {};
      for (const [dataset, fn, label, blocks] of sources) {
        const read = await tryRead(label, async () => (await fn()) as Body);
        if (!read) continue;
        let body = fileShape(dataset, read);
        for (const [key, item] of blocks) if (!canExportSakuna(person, item)) body = notExported(body, key);
        bodies[SAKUNA_BODY[dataset]!] = body;
        for (const [key, , name] of blocks) parts.push(blockRows(dataset, body, key, name, samplesMarked(req)));
        for (const { item, part } of sakunaExtras(dataset, read))
          parts.push(
            canExportSakuna(person, item) ? part : { name: part.name, status: 'denied', reasons: ['EXPORT_NOT_GRANTED'], rows: [] },
          );
        // QA3-B03: the sentences are rebuilt from the blocks as written, so a block left out never lends one.
        summary.push(
          ...sakunaSentences(dataset, body, {
            barangay: barangayName,
            level: q.level ?? null,
            other:
              dataset === 'incident-analytics'
                ? !!(q.type || q.source || q.event_id)
                : dataset === 'advisory-analytics'
                  ? !!q.office_id
                  : false,
          }),
        );
      }
      tables.push(...sakunaTables(bodies, !!q.barangay_id));
      // A note is for the figures it explains: without them in the file it says nothing.
      const has = (b: Body | undefined, ...keys: string[]) => !!b && keys.some((k) => (b[k] as Gate | undefined)?.data);
      if (!has(bodies.summary as Body | undefined, 'stock', 'relief')) notes.delete('stock_authority');
      sakunaReach(q).forEach((sentence, i) => notes.set(`filter ${i}`, sentence));
      break;
    }
    case 'dokyu':
    case 'tulong': {
      Object.assign(filters, { service_key: q.service_key ?? null });
      const body = await tryRead(
        SECTION[page],
        async () => (await serviceAnalytics(req, { kind: page, ...base, service_key: q.service_key })) as unknown as Body,
      );
      const blocks: Array<[string, string]> =
        page === 'dokyu'
          ? [
              ['queue', 'Requests'],
              ['pickup', READY_FOR_PICKUP],
              ['fees', 'Fees (test payments)'],
            ]
          : [
              ['queue', 'Applications'],
              ['pickup', 'Waiting for payout'],
              ['cash', 'Cash released'],
              ['classes', 'Approved applicants by class'],
              ['budgets', 'Program budgets'],
            ];
      const classes = body?.['classes'] as { data: AgeBands | null } | undefined;
      const flat = body && classes?.data ? { ...body, classes: { ...classes, data: flatAges(classes.data) } } : body;
      if (flat) {
        for (const [k, l] of blocks) parts.push(blockRows(page, flat, k, l));
        tables.push(...serviceTables(page, flat));
      }
      break;
    }
    case 'residents': {
      Object.assign(filters, { sector: q.sector ?? null });
      const body = await tryRead('Residents', async () => (await residentAnalytics(req, { ...base, sector: q.sector })) as unknown as Body);
      if (body) {
        const demo = body['demographics'] as { status: string; data: ({ age_by_sex: SuppressedTable } & Record<string, unknown>) | null };
        const { unit: _unit, not_stated: notStated, ...people } = (demo.data ?? {}) as Record<string, unknown>;
        // Who is in the "Not stated" column: the page's own line under that table (2 Jan 2027).
        if (typeof notStated === 'string') notes.set('not_stated', `Residents by age and sex. ${notStated.replace(/\.$/, '')}`);
        const flat = {
          ...body,
          demographics: demo.data ? { ...demo, data: { ...people, age_by_sex: flatTable(demo.data.age_by_sex) } } : demo,
          channels: flatChannels(body['channels'] as Channels),
        } as Body;
        tables.push(...peopleTables(body, demo.data?.age_by_sex ?? null));
        for (const [k, l] of [
          ['registrations', 'Registered residents'],
          ['verification', 'Verification'],
          ['funnel', 'From sign-up to Resident ID'],
          ['digital_id', 'Resident IDs'],
          ['channels', 'How people were registered'],
          ['households', 'Households'],
          ['demographics', 'Age by sex (counts 1–4 shown as <5)'],
        ] as const)
          parts.push(blockRows('residents', flat, k, l));
      }
      break;
    }
    case 'payments': {
      Object.assign(filters, { method: q.method ?? null });
      const body = await tryRead(
        'Payments',
        async () => (await paymentAnalytics(req, { ...base, method: q.method }, { list: true })) as unknown as Body,
      );
      if (body) {
        tables.push(...paymentTables(body));
        for (const [k, l] of [
          ['collections', 'Collected'],
          ['states', 'Payments by state'],
          ['pending', NOT_YET_PAID],
          ['reconciliation', 'Reconciliation'],
        ] as const)
          parts.push(blockRows('payments', body, k, l));
      }
      break;
    }
  }
  return { parts, tables, summary, reasons: [...reasons], notStored: [...notStored], notes: [...notes.values()], filters, range };
}

const REASON: Record<string, string> = {
  EXPORT_NOT_GRANTED: 'Export reports is not granted',
  NO_ACCESS: 'not in your access',
  ANALYTICS_LOCAL_LIMIT: 'too many records to count here',
  TOO_MANY_RECORDS: 'too many records to count here',
};
const reasonWords = (codes: string[]) => codes.map((c) => REASON[c] ?? americanWords(c.toLowerCase().replace(/_/g, ' '))).join('; ');

async function refuse(
  req: FastifyRequest,
  page: OverviewPage,
  format: Format,
  code: string,
  forWhom: string | null,
  message: string,
): Promise<never> {
  // Every refused attempt leaves its own audit row (its own unit), then the refusal is returned (QA1-09).
  await req.server.deps.store.run((tx) =>
    appendAudit(tx, req, {
      action: 'overview.export_refused',
      entity: 'overview_export',
      entity_id: page,
      after: { page, format, reason: code, prepared_for: forWhom },
    }),
  );
  throw new AppError(403, code, message);
}

export async function overviewExport(req: FastifyRequest, page: OverviewPage, format: Format, q: ExportQuery) {
  const ctx = await requireStaff(req);
  const forWhom = preparedFor(q.prepared_for);
  if (ctx.viewingAs)
    await refuse(req, page, format, 'ACTUAL_ACTOR_REQUIRED', forWhom, 'Export as yourself, not while viewing as someone else');
  if (!canOpenTab(ctx.person, TAB[page]))
    await refuse(req, page, format, 'NO_ACCESS', forWhom, `No access to the ${SECTION[page]} overview`);
  // The Dokyu heads are those of the offices running a service residents can request now (Published or Paused).
  const activeDokyu = page === 'dokyu' ? await activeDokyuItems(req.server.deps.store) : [];
  const rule = exportAllowed(ctx.person, page, activeDokyu);
  const who =
    page === 'dokyu' || page === 'tulong' || page === 'payments'
      ? `the Super Admin and ${OVERVIEW_HEADS[page].replace(/ \([^)]*\)$/, '')}`
      : null;
  if (!rule.allowed)
    await refuse(
      req,
      page,
      format,
      rule.code!,
      forWhom,
      who
        ? `Exporting the ${SECTION[page]} overview is for ${who}`
        : `Exporting the ${SECTION[page]} overview needs an Export permission in that section`,
    );
  const { store, clock } = req.server.deps;
  const got = await exportParts(req, page, q);
  // The spreadsheet has every figure row; where the page has report tables, the PDF and the Word file print those alone.
  const report = got.tables.length > 0;
  // Sakuna and People have many small blocks: their figure rows share one last sheet, not a sheet each.
  const together = report && (page === 'sakuna' || page === 'residents');
  const rowsIn = (list: Array<{ rows: unknown[] }>) => list.reduce((s, p) => s + p.rows.length, 0);
  const rowCount = rowsIn(got.tables) + (report && format !== 'xlsx' ? 0 : rowsIn(got.parts));
  // The tables are short or stop at a limit of their own, so they never make a file too large that was not before.
  if ((report ? rowsIn(format === 'xlsx' ? got.parts : got.tables) : rowCount) > EXPORT_MAX_ROWS)
    throw new AppError(409, 'EXPORT_TOO_LARGE', `More than ${EXPORT_MAX_ROWS} rows; narrow the range`, {
      rows: rowCount,
      max: EXPORT_MAX_ROWS,
    });
  req.staffCtx = undefined;
  const me = await requireStaff(req);
  const now = clock.now();
  const scope = visibleBarangays(me.person, tabByKey(TAB[page]));
  const barangay = q.barangay_id ? ((await store.repo(C.barangays).get(q.barangay_id))?.name ?? 'Barangay not found') : 'All barangays';
  const section =
    page === 'sakuna'
      ? q.type
        ? `Incident type ${enumLabel(q.type)}`
        : 'All incident types'
      : page === 'payments'
        ? (q.method ?? 'All methods')
        : page === 'residents'
          ? q.sector
            ? SECTOR_LABELS[q.sector]
            : null
          : q.service_key
            ? ((await store.repo(C.services).findOne({ key: q.service_key }))?.item ?? 'Service not found')
            : page === 'dokyu'
              ? 'All services'
              : 'All programs';
  const rangeLabel = got.range.from ? `${longDay(got.range.from)} to ${longDay(got.range.to)}` : 'Default range';
  // The data flag comes from the replies (§0.4), never hard-coded, and is printed on every page (QA1-08).
  const flag = page === 'payments' ? 'Test payments only' : got.reasons.length ? 'Test data' : null;
  const title = [`${SECTION[page]} overview`, rangeLabel, barangay, section].filter(Boolean).join(' · ');
  const notIncluded = got.parts
    .filter((p) => p.status === 'denied' || p.status === 'unavailable')
    .map((p) => `${p.name} (${reasonWords(p.reasons)})`);
  // The filters by name, never an id or a code, as the Sakuna report files print them (25 Dec 2026). A disaster has a line
  // of its own; one the person may not open is not named. Every format says them: a paper of one disaster read as all.
  const chosen = await filterWords(store, me.person, got.filters),
    own = OWN_FILTER[page],
    others = [...chosen.others, ...(own && got.filters[own.key] ? [`${own.label}: ${section}`] : [])];
  const meta = [
    ...(forWhom ? [`Prepared for: ${forWhom}`] : []),
    ...(chosen.disaster ? [`Disaster: ${chosen.disaster}`] : []),
    ...(others.length ? [`Filters: ${others.join('; ')}`] : []),
    `Exported by ${me.actor.name} on ${manilaStamp(now)} (Manila)`,
    // The person's own area, unless a barangay was chosen: "all barangays" under "Barangay: Tawad" said two things.
    (q.barangay_id
      ? ''
      : `Covers ${scope === null ? 'all barangays' : scope.length === 1 ? scope[0] : `your ${scope.length} barangays`}. `) +
      'Figures from stored records only.',
    ...(notIncluded.length ? [`Not included: ${notIncluded.join('; ')}.`] : []),
    ...(flag ? [flag] : []),
    ...got.summary,
    // What a page leaves out is explained to its reader only where the file has no report tables of its own.
    ...(report ? got.notes.map((n) => `Please note: ${n}.`) : got.notStored.map((r) => `Not stored: ${r}`)),
  ];
  const footer = `${SECTION[page]} overview · ${rangeLabel}${flag ? ` · ${flag}` : ''}`;
  const shown = got.parts.filter((p) => p.status !== 'denied' && p.status !== 'unavailable');
  const sheets = shown.filter((p) => !(report && p.name === NOT_YET_PAID));
  const columns = [
    { header: 'Figure', width: 60 },
    { header: 'Value', width: 40 },
  ];
  let bytes: Buffer;
  if (format === 'xlsx') {
    // An "About" sheet with the header and filters, then one sheet per block (OVERVIEW-SPEC §1.6).
    const about = {
      sheet: 'About',
      title,
      meta: [],
      columns: [{ header: 'About this file', width: 120 }],
      rows: meta.map((m) => [m] as Cell[]),
      footer,
    };
    bytes = xlsxBook(
      [
        about,
        // A sheet name has 31 characters: "(first 50 of 82)" stays in the title.
        ...got.tables.map((t) => ({
          sheet: t.name.replace(/ \(first .*$/, ''),
          title: t.name,
          meta: [title],
          columns: t.columns,
          rows: t.rows,
          footer,
        })),
        ...(together
          ? [
              {
                sheet: 'Every figure',
                title: 'Every figure behind the tables before this one',
                meta: [title],
                columns: [{ header: 'Part', width: 40 }, ...columns],
                rows: sheets.flatMap((p) => p.rows.map(([f, v]) => [p.name, f, v] as Cell[])),
                footer,
              },
            ]
          : []),
        ...(together ? [] : sheets).map((p) => ({
          sheet: p.name,
          title: `${p.name}${report ? ': every figure' : ''}${p.status === 'partial' ? ` (partly shown: ${reasonWords(p.reasons)})` : ''}`,
          meta: [title],
          columns,
          rows: p.rows.map(([f, v]) => [f, v] as Cell[]),
          footer,
        })),
      ],
      now,
    );
  } else if (format === 'docx') {
    bytes = docx(
      {
        title,
        meta,
        sections: report
          ? got.tables.map((t) => ({ heading: t.name, columns: t.columns, rows: t.rows.map((r) => r.map(text)) }))
          : shown.map((p) => ({
              heading: `${p.name}${p.status === 'partial' ? ` (partly shown: ${reasonWords(p.reasons)})` : ''}`,
              columns,
              rows: p.rows.map(([f, v]) => [f, text(v)]),
            })),
        footer,
      },
      now,
    );
  } else {
    const pdfText = (s: string) => s.replace(/₱/g, 'PHP ');
    bytes = Buffer.from(
      await pdfTable(
        {
          title,
          meta: meta.map(pdfText),
          ...(report
            ? {
                sections: got.tables.map((t) => ({
                  heading: t.name,
                  columns: t.columns,
                  rows: t.rows.map((r) => r.map((c) => pdfText(text(c)))),
                })),
              }
            : {
                columns: [{ header: 'Block', width: 30 }, ...columns],
                rows: shown.flatMap((p) => p.rows.map(([f, v]) => [p.name, f, pdfText(text(v))])),
              }),
          footer,
        },
        now,
      ),
    );
  }
  await store.run((tx) =>
    appendAudit(tx, req, {
      action: 'overview.export',
      entity: 'overview_export',
      entity_id: page,
      after: {
        page,
        format,
        filters: { from: q.from ?? null, to: q.to ?? null, ...got.filters },
        prepared_for: forWhom,
        rows: rowCount,
        sources_included: shown.map((p) => p.name),
        sources_excluded: notIncluded,
      },
    }),
  );
  // Standards batch 4: milagros-<page>-overview[-<barangay>]-<Manila day>; the date range is in the title.
  const oneBarangay = q.barangay_id ? barangay : scope?.length === 1 ? scope[0] : null;
  return { bytes, rows: rowCount, filename: exportFileName(`${page}-overview`, format, { barangay: oneBarangay, date: now }) };
}
