import type { FastifyRequest } from 'fastify';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { manilaDate } from '../../lib/time.ts';
import { xlsx, type Cell, type Column } from '../../lib/xlsx.ts';
import { pdfTable } from '../../lib/pdf-table.ts';
import { can, visibleBarangays } from '../access/engine.ts';
import { tabByKey } from '../access/portal/nav.ts';
import { requireStaff } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { advisoryAnalytics, centreAnalytics, incidentAnalytics, centreListing, centreProfiles, managedCentres } from './analytics.ts';
import { registerRows, type RegisterFilters, type RegisterItem } from './register.ts';
import { reliefDistribution } from './relief-distribution.ts';
import { visibleAdvisories } from '../alerts/access.ts';
import { inScope } from '../access/engine.ts';
import { findWithin } from '../../lib/row-limits.ts';
import { ANALYTICS_BOUND } from '../overview/envelope.ts';
import { formatDate, formatDateTime } from '../../lib/format-date.ts';
import { formatPesoPlain } from '../../lib/format-money.ts';
import { americanWords } from '../../lib/display-words.ts';
import { COMMAND_PHASE_WORD } from '../../lib/status-labels.ts';
import {
  ADVISORY_STATE_WORDS,
  AUDIENCE_WORDS,
  CENTRE_REASON_WORDS,
  CHANNEL_WORDS,
  DIMENSION_WORDS,
  DISASTER_HIDDEN,
  disasterNames,
  filterWords,
  LEVEL_WORDS,
  OUTCOME_WORDS,
  plainWords,
  standing,
  TYPE_WORDS,
  URGENCY_WORDS,
  wordOf,
} from './words.ts';
import { exportFileName } from '../../lib/file-names.ts';

/**
 * Sakuna v2 §4: server-side .xlsx and .pdf of what a Sakuna page shows, with the page's own filters, permission and
 * scope (the same service functions the page reads). Record datasets need the page's View plus Export reports on the
 * same Sakuna sub (no built-in role holds it: Q-17 / Q-01); analytics datasets need only View. Actual actor only. Above
 * 5,000 rows: 409 EXPORT_TOO_LARGE, never truncated. Each export is audited (dataset, format, filters, rows; the search
 * text by its length only). Reporter names only with SAKUNA_EXPORT_PERSONAL=on; the report description is never exported.
 * The files are official papers: every status, kind and filter is in words (words.ts), and no id or code is printed.
 */
const EXPORT_MAX_ROWS = 5000;
export const DATASETS = [
  'incident-register',
  'incident-analytics',
  'evacuation-centres',
  'centre-analytics',
  'advisories',
  'advisory-analytics',
  'relief-distribution',
] as const;
export type Dataset = (typeof DATASETS)[number];
type Built = {
  title: string;
  columns: Column[];
  rows: Cell[][];
  included: string[];
  excluded: string[];
  filters: Record<string, unknown>;
};

const at = (iso: string | null | undefined): Cell => (iso ? { datetime: iso } : null);
/** A PDF cell (standards batch 1): "24 Nov 2026, 3:42 PM" and "24 Nov 2026" in Manila; the workbook keeps date cells. */
const pdfCell = (c: Cell): string =>
  c === null || c === undefined
    ? ''
    : typeof c === 'object'
      ? 'datetime' in c
        ? formatDateTime(c.datetime)
        : 'peso' in c
          ? formatPesoPlain(c.peso)
          : formatDate(c.date)
      : String(c);
const exportable = (req: FastifyRequest, sub: string) => {
  const p = req.staffCtx!.person;
  return can(p, 'sakuna', sub, 'Export reports');
};

async function incidentRegister(req: FastifyRequest, q: RegisterFilters): Promise<Built> {
  const { rows, sources, range } = await registerRows(req, q);
  const personal = req.server.config.SAKUNA_EXPORT_PERSONAL === 'on';
  const allowed = { command: exportable(req, 'Command & response'), legacy: exportable(req, 'Incident reports') };
  const names = BLOCK_NAMES['incident-analytics']!;
  const kinds: string[] = [],
    excluded: string[] = [];
  for (const k of ['command', 'legacy'] as const) {
    if (sources[k].status !== 'available') excluded.push(`${names[k]}: ${reasonText(sources[k].reasons)}`);
    else if (!allowed[k]) excluded.push(`${names[k]}: Export reports not granted`);
    else kinds.push(k);
  }
  if (!kinds.length)
    throw new AppError(
      403,
      'EXPORT_NOT_GRANTED',
      'Exporting incident reports needs Export reports on Incident reports or Command & response (Q-17)',
    );
  const kept = rows.filter((r) => kinds.includes(r.kind));
  if (kept.length > EXPORT_MAX_ROWS)
    throw new AppError(409, 'EXPORT_TOO_LARGE', `More than ${EXPORT_MAX_ROWS} rows; narrow the range`, {
      rows: kept.length,
      max: EXPORT_MAX_ROWS,
    });
  const source = (r: RegisterItem) =>
    ({
      resident_app: 'Resident (app)',
      staff_intake: 'Staff intake',
      legacy_resident: 'Older app report',
      legacy_adopted: 'Older app report (adopted)',
      imported: 'Imported',
    })[r.source.channel];
  const { person } = req.staffCtx!;
  const disasters = await disasterNames(
    req.server.deps.store,
    person,
    kept.map((r) => r.event_id),
  );
  const columns: Column[] = [
    { header: 'Ref', width: 15 },
    { header: 'Received (Manila)', width: 17 },
    { header: 'Kept in', width: 18 },
    { header: 'Type', width: 10 },
    { header: 'Title', width: 30 },
    { header: 'Barangay', width: 16 },
    { header: 'Location description', width: 30 },
    { header: 'Reported urgency', width: 11 },
    { header: 'Reviewed severity', width: 11 },
    { header: 'Phase / status', width: 14 },
    { header: 'Resolution', width: 14 },
    { header: 'Source', width: 18 },
    { header: 'Staff channel', width: 11 },
    { header: 'Disaster', width: 28 },
    { header: 'Evidence files', width: 9 },
    { header: 'Last updated (Manila)', width: 17 },
    ...(personal ? [{ header: 'Reporter name', width: 22 }] : []),
  ];
  return {
    title: 'Sakuna: Incident reports',
    columns,
    included: kinds.map((k) => names[k]!),
    excluded,
    filters: { ...q, q: undefined, q_length: q.q?.length ?? 0, range },
    rows: kept.map((r) => [
      r.ref,
      at(r.received_at),
      r.kind === 'command' ? 'Command & response' : 'Older app',
      wordOf(TYPE_WORDS, r.type),
      r.title,
      r.barangay,
      r.location.description,
      wordOf(URGENCY_WORDS, r.reported_urgency),
      wordOf(URGENCY_WORDS, r.reviewed_severity),
      standing(r),
      wordOf(OUTCOME_WORDS, r.resolution),
      source(r),
      wordOf(CHANNEL_WORDS, r.source.staff_channel),
      r.event_id && (disasters.get(r.event_id) ?? `Linked (${DISASTER_HIDDEN})`),
      r.evidence_count,
      at(r.updated_at),
      ...(personal ? [r.reporter_name] : []),
    ]),
  };
}

/** Readable names for figure keys (E2E1-14). Category keys under a "by_…" dimension are stored words, kept as they are. */
const FIGURE_NAMES: Record<string, string> = {
  total: 'Total',
  by_phase: 'By phase',
  received_decided: 'Received, already reviewed and waiting to be closed',
  by_type: 'By type',
  by_barangay: 'By barangay',
  by_source: 'By source',
  by_staff_channel: 'By staff channel',
  by_reported_urgency: 'By reported urgency',
  by_reviewed_severity: 'By reviewed severity',
  by_status: 'By status',
  by_level: 'By level',
  by_audience: 'By audience',
  by_reported_status: 'By reported status',
  resolution: 'Resolution',
  trend: 'Trend',
  published_trend: 'Publications',
  timings: 'Timings',
  points: '',
  to_first_validation: 'Time to first validation',
  to_first_dispatch: 'Time to first dispatch',
  to_first_responding: 'Time to first responding',
  to_closure_approved: 'Time to approved closure',
  to_reported_arrival: 'Time to reported arrival (staff-entered)',
  to_acknowledge: 'Time to acknowledge',
  to_close: 'Time to close',
  excluded_adopted_legacy: 'Adopted older-app reports left out of timings',
  n: 'Cases timed',
  median_minutes: 'Median (minutes)',
  p90_minutes: '90th percentile (minutes)',
  basis: 'Basis',
  bucket: 'Bucket',
  count: 'Count',
  active: 'Active',
  closed_resolved: 'Closed: resolved',
  closed_referred: 'Closed: referred',
  closed_unable_to_complete: 'Closed: unable to complete',
  legacy_closed: 'Closed before command review (older app)',
  sample: 'Sample rows',
  sample_origin: 'Sample profiles',
  excluded_synthetic: 'Sample centers left out',
  manual_occupancy: 'Typed-in occupancy (not admissions)',
  label: 'Label',
  items: '',
  capacity: 'Capacity',
  reported_occupancy: 'Reported occupancy (typed in)',
  reported_status: 'Reported status',
  is_sample: 'Sample',
  reported_capacity: 'Reported capacity (not approved)',
  people: 'People',
  unknown_centres: 'Centers with no figure',
  scope: 'Scope',
  present_people: 'People present',
  present_families: 'Families present',
  reserved_people: 'People reserved',
  reserved: 'Reserved',
  present: 'Present',
  assigned_centres: 'Assigned centers',
  evaluated_centres: 'Centers evaluated',
  reported_open_centres: 'Centers reported open',
  current_approved_centres: 'Centers with current approval',
  approved_capacity_people: 'Approved capacity (people)',
  capacity_residual_people: 'Capacity left (people)',
  residual: 'Capacity left',
  limit: 'Room limit',
  by_centre: 'By center',
  rooms: 'Rooms',
  excluded: 'Not counted',
  reasons: 'Reasons',
  arrived_people: 'People arrived',
  checked_out_people: 'People checked out',
  transfer_departed_people: 'People leaving on transfer',
  transfer_received_people: 'People received on transfer',
  created_in_range: 'Created in range',
  in_effect_now: 'In effect now',
  expired_published: 'Published but expired',
  notices_addressed: 'Inbox notices addressed (not deliveries)',
  excluded_by_filter: 'Left out by a filter',
  step_timings: 'Time per step',
  step_timings_min_n: 'Fewest cases for a step figure',
  from_phase: 'From phase',
  to_phase: 'To phase',
  totals: 'Totals',
  in_effect_by_level: 'In effect now, by level',
  published_in_range: 'Published in range',
};
const nice = (k: string) => FIGURE_NAMES[k] ?? americanWords(k.charAt(0).toUpperCase() + k.slice(1).replace(/_/g, ' '));
/** The readable name of one array entry: its barangay, name, label or bucket start; ids are never shown. */
const STEP_NAMES: Record<string, string> = {
  received_to_validated: 'Received to validated',
  validated_to_dispatched: 'Validated to dispatched',
  dispatched_to_responding: 'Dispatched to responding',
  responding_to_closure_review: 'Responding to closure review',
  closure_review_to_closed: 'Closure review to closed',
};
const entryName = (o: Record<string, unknown>, own: boolean) => {
  if (typeof o['step'] === 'string') return STEP_NAMES[o['step']] ?? o['step'];
  const name = String(o['name'] ?? o['label'] ?? o['barangay'] ?? o['start'] ?? '');
  return own ? dayWords(name) : name;
};
const IDS = new Set(['barangay_id', 'centre_id', 'room_id', 'barangay', 'name', 'label', 'start', 'step', 'from_phase', 'to_phase']);
/** Machine values written as words (E2E1-14); a `label` code that only restates its dimension's name is left out. */
const VALUE_NAMES: Record<string, string> = {
  server_recorded_at: 'Server-recorded times',
  staff_reported_occurred_at: 'Times entered by staff',
  server_recorded_history: 'Server-recorded history',
  server_received_at: 'Server receipt time',
  your_evacuation_offices_and_barangays: 'Your evacuation offices and barangays',
  day: 'Daily',
  week: 'Weekly (from Monday)',
  month: 'Monthly',
  // Owner, 1 Dec 2026: which managed centres the occupancy covers.
  lgu_wide: 'Every managed center (whole-LGU access)',
  assigned: 'The centers assigned to you',
};
const SILENT_LABELS = new Set(['reported_manual_not_admissions', 'reported_not_approved']);
/** Category keys that are this module's own (not stored status words) and read as words. Stored words stay as stored. */
const OWN_CATEGORIES: Record<string, string> = {
  resident_app: 'Resident app',
  staff_intake: 'Staff intake',
  legacy_adopted: 'Adopted older-app report',
  imported: 'Imported',
  not_triaged: 'Not triaged yet',
  // QA9-03: every key printed as a category reads as words.
  closure_review: COMMAND_PHASE_WORD.closure_review,
  legacy_closed: COMMAND_PHASE_WORD.legacy_closed,
  municipality_public: 'Whole municipality',
  walk_in: 'Walk-in',
  not_recorded: 'Not recorded',
  in_review: 'In review',
};

/** A calendar day or a moment written as a date people read; anything else as it is. */
const dayWords = (v: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(v) ? formatDate(v) : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) ? formatDateTime(v) : v;
/** A field that says why a figure is missing; with nothing missing it has no row. */
const REASON_KEY = /(^|_)reasons?$/;
/** A stored text value in these files' words: a reason, a date, or a code spelled out. */
const valueWords = (key: string | null, v: string) =>
  REASON_KEY.test(key ?? '') && /^[A-Z0-9_]+$/.test(v) ? reasonText([v]) : plainWords(dayWords(v));
/** An id, or the code beside an entry's own name: never printed. */
const isId = (field: string, o: Record<string, unknown>) =>
  /(^|_)ids?$/.test(field) || (field === 'key' && (o['label'] ?? o['name']) !== undefined);

/**
 * Figure rows from a block's data. `dimension` is the "by_…" the keys are categories of. `own` is set for this module's
 * own files, which print no code and no id; the overview's exports read the rows once more with their own labels.
 */
function flatten(prefix: string, key: string | null, v: unknown, out: Array<[string, Cell]>, dimension: string | null, own: boolean) {
  const category = (k: string) => (own ? DIMENSION_WORDS[dimension!]?.[k] : undefined) ?? OWN_CATEGORIES[k] ?? (own ? wordOf({}, k)! : k);
  const here = key === null ? prefix : [prefix, dimension ? category(key) : nice(key)].filter(Boolean).join(' · ');
  const words = (x: Cell): Cell => (own && typeof x === 'string' ? valueWords(key, x) : x);
  if (v === null || v === undefined) {
    if (!(own && REASON_KEY.test(key ?? ''))) out.push([here, null]);
    return;
  }
  if (typeof v !== 'object') {
    if (key === 'label' && typeof v === 'string' && SILENT_LABELS.has(v)) return;
    out.push([
      here,
      typeof v === 'boolean' ? (v ? 'Yes' : 'No') : typeof v === 'string' && VALUE_NAMES[v] ? VALUE_NAMES[v]! : words(v as Cell),
    ]);
    return;
  }
  if (Array.isArray(v)) {
    for (const x of v) {
      if (x === null || typeof x !== 'object') {
        out.push([here, words(x as Cell)]);
        continue;
      }
      const o = x as Record<string, unknown>;
      const fields = Object.entries(o).filter(([f]) => !IDS.has(f) && !(own && isId(f, o)));
      const name = [here, entryName(o, own)].filter(Boolean).join(': ');
      const joined = (f: string, y: string[]) => (own ? y.map((z) => valueWords(f, z)).join('; ') : y.join(', '));
      if (fields.length === 1 && fields[0]![0] === 'count') out.push([name, fields[0]![1] as Cell]);
      else
        for (const [f, y] of fields)
          flatten(name, f, Array.isArray(y) && y.every((z) => typeof z === 'string') ? joined(f, y as string[]) : y, out, null, own);
    }
    return;
  }
  const byDimension = key !== null && key.startsWith('by_') ? key : null;
  for (const [k, x] of Object.entries(v as Record<string, unknown>))
    if (!(own && !byDimension && isId(k, {}))) flatten(here, k, x, out, byDimension, own);
}

/** Which rows are samples: left out of the files where the server hides its test data labels (a staging server only). */
const SAMPLE_MARKS = new Set(['excluded_synthetic', 'is_sample', 'sample', 'sample_origin']);
export const samplesMarked = (req: FastifyRequest) => req.server.config.TEST_DATA_LABELS !== 'hidden';
const withoutSampleMarks = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(withoutSampleMarks)
    : v !== null && typeof v === 'object'
      ? Object.fromEntries(
          Object.entries(v)
            .filter(([k]) => !SAMPLE_MARKS.has(k))
            .map(([k, x]) => [k, withoutSampleMarks(x)]),
        )
      : v;

/** Block statuses and reason codes in words (E2E1-14, QA on fe14a4a). */
const STATUS_WORDS: Record<string, string> = {
  available: 'Available',
  partial: 'Partial',
  denied: 'Not available to you',
  unavailable: 'Unavailable',
};
const REASON_WORDS: Record<string, string> = {
  NO_ACCESS: 'no access to this page',
  COMMAND_OFFICE_UNASSIGNED: 'no Command & response office is assigned to you',
  ALERT_OFFICE_UNASSIGNED: 'no advisory office is assigned to you',
  EVAC_OFFICE_UNASSIGNED: 'no evacuation office is assigned to you',
  READINESS_CENTRE_UNASSIGNED: 'no readiness center is assigned to you',
  ANALYTICS_LOCAL_LIMIT: 'too many records for one report; narrow the date range',
  TOO_MANY_RECORDS: 'too many records for one report; narrow it',
  SOME_CENTRES_UNKNOWN: 'some centers could not be counted',
  EXPORT_NOT_GRANTED: 'Export reports is not granted',
  SYNTHETIC_SOURCE: 'a sample center',
  ...CENTRE_REASON_WORDS,
  ROSTER_NOT_AVAILABLE: 'the list of people present is not available to you',
  NEEDS_NOT_GRANTED: 'the household support records are not in your access',
};
// Demo copy: reasons in words only (no codes); an unknown code reads as its words.
const reasonText = (codes: string[]) => codes.map((c) => REASON_WORDS[c] ?? americanWords(c.toLowerCase().replace(/_/g, ' '))).join('; ');
const statusText = (status: string, codes: string[]) => (STATUS_WORDS[status] ?? status) + (codes.length ? `: ${reasonText(codes)}` : '');

/** Readable block names per dataset (E2E1-14). */
const BLOCK_NAMES: Record<string, Record<string, string>> = {
  'incident-analytics': { command: 'App and staff reports (Command & response)', legacy: 'Older app reports' },
  'centre-analytics': {
    listing: 'Older center list',
    profiles: 'Center profiles (as reported)',
    roster: 'People present (your scope)',
    managed: 'Approved centers (readiness)',
    flows: 'Evacuee flows',
  },
  'advisory-analytics': { managed: 'Advisories', legacy: 'Older advisories' },
};

/**
 * Analytics as a table (block, figure, value) with each block's status; nothing is reshaped or estimated. `own`: no id
 * and no code in any row; an overview that gives its own block names asks for it. `samples`: say which rows are samples.
 */
export function analyticsTable(
  dataset: string,
  title: string,
  body: Record<string, unknown>,
  blocks: string[],
  blockNames?: Record<string, string>,
  { own = !blockNames, samples = true }: { own?: boolean; samples?: boolean } = {},
): Built {
  const rows: Cell[][] = [];
  const included: string[] = [],
    excluded: string[] = [];
  const names = blockNames ?? BLOCK_NAMES[dataset] ?? {};
  for (const b of blocks) {
    const block = body[b] as { status: string; reasons: string[]; data: unknown };
    const label = names[b] ?? nice(b);
    rows.push([label, 'Status', statusText(block.status, block.reasons)]);
    if (block.status === 'denied' || block.status === 'unavailable') {
      excluded.push(`${label}: ${reasonText(block.reasons)}`);
      continue;
    }
    included.push(label);
    const flat: Array<[string, Cell]> = [];
    flatten('', null, samples ? block.data : withoutSampleMarks(block.data), flat, null, own);
    for (const [k, v] of flat) rows.push([label, k, v]);
  }
  for (const na of (body['not_available'] as Array<{ metric: string; reason: string }>) ?? [])
    rows.push(['Not available', nice(na.metric), na.reason]);
  return {
    title,
    columns: [
      { header: 'Block', width: 30 },
      { header: 'Figure', width: 60 },
      { header: 'Value', width: 40 },
    ],
    rows,
    included,
    excluded,
    filters: { ...(body['filters'] as object), range: body['range'] },
  };
}

async function centreList(req: FastifyRequest, q: { barangay_id?: string | undefined }): Promise<Built> {
  const person = req.staffCtx!.person;
  const store = req.server.deps.store;
  const included: string[] = [],
    excluded: string[] = [];
  const rows: Cell[][] = [];
  const { filterBarangay } = await import('./register.ts');
  const barangay = await filterBarangay(store, person, q.barangay_id);
  const tryBlock = async (name: string, sub: string, read: () => Promise<void>) => {
    if (!exportable(req, sub)) {
      excluded.push(`${name}: Export reports not granted`);
      return;
    }
    try {
      await read();
      included.push(name);
    } catch (e) {
      if (e instanceof AppError && [403, 409, 503].includes(e.statusCode)) excluded.push(`${name}: ${reasonText([e.code])}`);
      else throw e;
    }
  };
  await tryBlock('older center list', 'Evacuation centres', async () => {
    const l = await centreListing(store, person, barangay);
    for (const c of l.manual_occupancy.items)
      rows.push([
        c.name,
        c.barangay,
        'Older center list',
        c.is_sample ? 'Sample' : '',
        c.reported_status,
        c.capacity,
        c.reported_occupancy,
        'Typed in by staff',
        null,
        null,
        null,
      ]);
  });
  let managedById = new Map<string, { present: number; reserved: number; capacity: number; residual: number }>();
  try {
    const m = await managedCentres(req, store, barangay);
    managedById = new Map(m.by_centre.map((c) => [c.centre_id, c]));
  } catch (e) {
    if (!(e instanceof AppError && [403, 409, 503].includes(e.statusCode))) throw e;
    excluded.push(`approved occupancy: ${reasonText([e.code])}`);
  }
  req.staffCtx = undefined;
  await requireStaff(req);
  await tryBlock('center profiles', 'Centre profiles', async () => {
    await centreProfiles(req, store, barangay);
    // Round 2 item 8: every profile or the block is left out with its reason (it used to list the first 1,001 only).
    const rowsP = (
      await findWithin(store.repo(C.evacuationCentres), { where: { managed_profile: true } }, 1000, 'center profiles', {
        legacy: ANALYTICS_BOUND,
      })
    ).filter((r) => r.profile_state && inScope(person, 'sakuna', r.barangay) && (!barangay || r.barangay === barangay));
    for (const r of rowsP.sort((a, b) => a.profile_state!.profile.name.localeCompare(b.profile_state!.profile.name))) {
      const p = r.profile_state!.profile,
        m = managedById.get(r.id);
      rows.push([
        p.name,
        r.barangay,
        'Center profile',
        r.profile_state!.sample_origin ? 'Sample' : '',
        p.reported_status,
        p.reported_capacity,
        null,
        m ? 'Counted at check-in' : 'Not available',
        m?.capacity ?? null,
        m?.present ?? null,
        m?.residual ?? null,
      ]);
    }
  });
  req.staffCtx = undefined;
  await requireStaff(req);
  if (!included.length)
    throw new AppError(
      403,
      'EXPORT_NOT_GRANTED',
      'Exporting evacuation centers needs Export reports on Evacuation centers or Center profiles (Q-17)',
    );
  const marked = samplesMarked(req),
    SAMPLE = 3;
  return {
    title: 'Sakuna: Evacuation centers',
    included,
    excluded,
    filters: { barangay_id: q.barangay_id ?? null },
    rows: marked ? rows : rows.map((r) => r.filter((_, i) => i !== SAMPLE)),
    columns: [
      { header: 'Center', width: 30 },
      { header: 'Barangay', width: 16 },
      { header: 'Kind', width: 15 },
      ...(marked ? [{ header: 'Sample?', width: 8 }] : []),
      { header: 'Reported status', width: 12 },
      { header: 'Reported capacity', width: 11 },
      { header: 'Reported occupancy (manual)', width: 13 },
      { header: 'Occupancy source', width: 22 },
      { header: 'Approved capacity', width: 11 },
      { header: 'Present (admissions)', width: 11 },
      { header: 'Residual', width: 10 },
    ],
  };
}

const handOuts = (n: number) => `${n} ${n === 1 ? 'hand-out' : 'hand-outs'}`;

/**
 * Relief distribution report (owner, 1 Dec 2026): the report page's own figures, one table. It is a Reports & executive
 * page, so the file needs Export reports there (as the saved reports' downloads do); the figures keep their Relief &
 * logistics gate and Sakuna scope. No family or person is named.
 */
async function reliefReport(
  req: FastifyRequest,
  q: { from?: string | undefined; to?: string | undefined; barangay_ids?: string | undefined; event_id?: string | undefined },
): Promise<Built> {
  if (!exportable(req, 'Reports & executive'))
    throw new AppError(403, 'EXPORT_NOT_GRANTED', 'Exporting the relief distribution report needs Export reports on Reports & executive');
  const d = await reliefDistribution(req, q);
  const barangays = d.filters.barangay_ids.length
    ? (await req.server.deps.store.repo(C.barangays).find({ in: { id: d.filters.barangay_ids } })).map((b) => b.name).join(', ')
    : undefined;
  const rows: Cell[][] = [
    ['Totals', 'All barangays in the report', null, null, null, d.totals.releases, d.totals.families, null, null],
    ...d.by_barangay.flatMap((b) => [
      ['By barangay', b.barangay, 'All items', null, null, b.releases, b.families, null, null] as Cell[],
      ...b.items.map(
        (i) => ['By barangay and item', b.barangay, i.item, plainWords(i.unit), i.quantity, i.releases, null, null, null] as Cell[],
      ),
    ]),
    ...d.by_item.map(
      (i) =>
        ['By item', 'All barangays in the report', i.item, plainWords(i.unit), i.quantity, i.releases, i.families, null, null] as Cell[],
    ),
    ...d.newest.map(
      (x) => ['Newest hand-outs', x.barangay, x.item, plainWords(x.unit), x.quantity, 1, null, at(x.recorded_at), x.warehouse] as Cell[],
    ),
  ];
  const excluded = [
    ...(d.left_out.no_barangay_recorded ? [`${handOuts(d.left_out.no_barangay_recorded)} with no barangay recorded`] : []),
    ...(d.left_out.outside_your_barangays ? [`${handOuts(d.left_out.outside_your_barangays)} to barangays outside your access`] : []),
  ];
  return {
    title: 'Sakuna: Relief distribution',
    columns: [
      { header: 'Section', width: 18 },
      { header: 'Barangay', width: 22 },
      { header: 'Item', width: 22 },
      { header: 'Unit', width: 9 },
      { header: 'Quantity handed out', width: 12 },
      { header: 'Hand-outs', width: 9 },
      { header: 'Families reached', width: 10 },
      { header: 'Recorded (Manila)', width: 17 },
      { header: 'Warehouse', width: 20 },
    ],
    rows,
    included: ['relief handed out, as recorded in Relief & logistics (stock counts are not final until the LGU confirms them)'],
    excluded,
    filters: { barangays, event_id: q.event_id, range: d.range },
  };
}

async function advisoryList(
  req: FastifyRequest,
  q: {
    from?: string | undefined;
    to?: string | undefined;
    office_id?: string | undefined;
    level?: 'info' | 'warning' | 'danger' | undefined;
  },
): Promise<Built> {
  const person = req.staffCtx!.person;
  const store = req.server.deps.store;
  if (!exportable(req, 'Advisories & alerts'))
    throw new AppError(403, 'EXPORT_NOT_GRANTED', 'Exporting advisories needs Export reports on Advisories & alerts (Q-17)');
  const { rangeOf } = await import('./analytics.ts');
  const range = rangeOf(req, q, 'created_at');
  const inRange = (t: string) => {
    const d = manilaDate(new Date(t));
    return d >= range.from && d <= range.to;
  };
  const rows: Cell[][] = [],
    included: string[] = [],
    excluded: string[] = [];
  try {
    const { access } = await import('../alerts/access.ts');
    const ctx = await access(req, store);
    if (ctx.offices && ctx.offices.length === 0)
      throw new AppError(
        403,
        'ALERT_OFFICE_UNASSIGNED',
        'You have no office in Advisories & alerts yet. Ask the Super Admin to give you one.',
      );
    req.staffCtx = undefined;
    const list = await visibleAdvisories(req, store, { office_id: q.office_id, level: q.level });
    const offices = new Map((await store.repo(C.offices).find({})).map((o) => [o.id, o.name]));
    for (const a of list.filter((x) => inRange(x.created_at)))
      rows.push([
        a.content.title,
        'Advisory',
        wordOf(ADVISORY_STATE_WORDS, a.state),
        wordOf(LEVEL_WORDS, a.content.level),
        wordOf(AUDIENCE_WORDS, a.content.audience),
        offices.get(a.office_id) ?? null,
        at(a.content.issued_at),
        at(a.published_at),
        at(a.content.expires_at),
        at(a.created_at),
      ]);
    included.push('advisories');
  } catch (e) {
    if (e instanceof AppError && [403, 409].includes(e.statusCode)) excluded.push(`Advisories: ${reasonText([e.code])}`);
    else throw e;
  }
  req.staffCtx = undefined;
  await requireStaff(req);
  const legacy = (
    await store
      .repo(C.advisories)
      .find({ in: { alert_managed: [false, undefined] }, ...(q.level ? { where: { level: q.level } } : {}), limit: EXPORT_MAX_ROWS + 1 })
  ).filter(
    (a) => (a.audience_barangays.length === 0 || a.audience_barangays.some((b) => inScope(person, 'sakuna', b))) && inRange(a.created_at),
  );
  for (const a of legacy)
    rows.push([
      a.title,
      'Older advisory',
      a.status,
      wordOf(LEVEL_WORDS, a.level),
      a.audience_barangays.length ? a.audience_barangays.join(', ') : 'All barangays',
      null,
      null,
      at(a.published_at),
      at(a.expires_at),
      at(a.created_at),
    ]);
  included.push('older advisories');
  if (rows.length > EXPORT_MAX_ROWS)
    throw new AppError(409, 'EXPORT_TOO_LARGE', `More than ${EXPORT_MAX_ROWS} rows; narrow the range`, {
      rows: rows.length,
      max: EXPORT_MAX_ROWS,
    });
  return {
    title: 'Sakuna: Advisories and alerts',
    included,
    excluded,
    filters: { ...q, range },
    rows,
    columns: [
      { header: 'Title', width: 34 },
      { header: 'Kind', width: 13 },
      { header: 'State', width: 12 },
      { header: 'Level', width: 9 },
      { header: 'Audience', width: 22 },
      { header: 'Office', width: 22 },
      { header: 'Issued (Manila)', width: 17 },
      { header: 'Published (Manila)', width: 17 },
      { header: 'Expires (Manila)', width: 17 },
      { header: 'Created (Manila)', width: 17 },
    ],
  };
}

export async function sakunaExport(req: FastifyRequest, dataset: Dataset, format: 'xlsx' | 'pdf', q: Record<string, string | undefined>) {
  const ctx = await requireStaff(req);
  if (ctx.viewingAs) throw new AppError(403, 'ACTUAL_ACTOR_REQUIRED', 'Export as yourself, not while viewing as someone else');
  let built: Built;
  switch (dataset) {
    case 'incident-register':
      built = await incidentRegister(req, q as RegisterFilters);
      break;
    case 'incident-analytics':
      built = analyticsTable(dataset, 'Sakuna: Incident analytics', await incidentAnalytics(req, q as RegisterFilters), [
        'command',
        'legacy',
      ]);
      break;
    case 'evacuation-centres':
      built = await centreList(req, q);
      break;
    case 'centre-analytics':
      built = analyticsTable(
        dataset,
        'Sakuna: Evacuation center analytics',
        await centreAnalytics(req, q),
        ['listing', 'profiles', 'roster', 'managed', 'flows'],
        undefined,
        { samples: samplesMarked(req) },
      );
      break;
    case 'advisories':
      built = await advisoryList(req, q as Parameters<typeof advisoryList>[1]);
      break;
    case 'advisory-analytics':
      built = analyticsTable(
        dataset,
        'Sakuna: Advisory analytics',
        await advisoryAnalytics(req, q as Parameters<typeof advisoryAnalytics>[1]),
        ['managed', 'legacy'],
        undefined,
        { samples: samplesMarked(req) },
      );
      break;
    case 'relief-distribution':
      built = await reliefReport(req, q);
      break;
  }
  if (built.rows.length > EXPORT_MAX_ROWS)
    throw new AppError(409, 'EXPORT_TOO_LARGE', `More than ${EXPORT_MAX_ROWS} rows; narrow the range`, {
      rows: built.rows.length,
      max: EXPORT_MAX_ROWS,
    });
  req.staffCtx = undefined;
  const me = await requireStaff(req);
  const now = req.server.deps.clock.now();
  const scope = visibleBarangays(me.person, tabByKey('sakuna'));
  // The filters as people read them (edge checks P1 and P4, 25 Dec 2026): names and words, never an id or a code. A file
  // for one disaster says so on a line of its own, or it would read as the whole municipality's.
  const { disaster, others } = await filterWords(req.server.deps.store, me.person, built.filters);
  const range = built.filters['range'] as { from?: string | null; to?: string | null } | undefined;
  const day = (v: string | null | undefined, open: string) => (v ? formatDate(v) : open);
  const dates = !range ? '' : range.from || range.to ? `${day(range.from, 'the start')} to ${day(range.to, 'today')} (Manila time)` : 'all';
  const meta = [
    ...(disaster ? [`Disaster: ${disaster}`] : []),
    `Filters: ${others.join('; ') || (disaster ? 'no others' : 'none')}${dates ? `. Dates: ${dates}` : ''}`,
    `Generated ${formatDateTime(now)} (Manila time) by ${me.actor.name}; scope: ${scope === null ? 'all barangays' : scope.join(', ')}`,
    `Rows: ${built.rows.length}. Included: ${built.included.join('; ') || 'none'}.${built.excluded.length ? ` Not included: ${built.excluded.join('; ')}.` : ''}`,
  ];
  const bytes =
    format === 'xlsx'
      ? xlsx(
          {
            sheet: built.title.replace(/^Sakuna: /, '').slice(0, 31),
            title: `Milagros, Masbate · ${built.title}`,
            meta,
            columns: built.columns,
            rows: built.rows,
          },
          now,
        )
      : Buffer.from(
          await pdfTable(
            {
              title: `Milagros, Masbate · ${built.title}`,
              meta,
              columns: built.columns,
              rows: built.rows.map((r) => r.map(pdfCell)),
              footer: `${built.title} · generated ${formatDateTime(now)}, Manila time`,
            },
            now,
          ),
        );
  const { q_length: _ql, ...auditFilters } = built.filters as Record<string, unknown>;
  await req.server.deps.store.run((tx) =>
    appendAudit(tx, req, {
      action: 'sakuna.export',
      entity: 'sakuna_export',
      entity_id: null,
      after: {
        dataset,
        format,
        filters: { ...auditFilters, q: undefined, q_length: typeof q['q'] === 'string' ? q['q'].length : 0 },
        rows: built.rows.length,
        sources_included: built.included,
        sources_excluded: built.excluded,
      },
    }),
  );
  // Standards batch 4: milagros-sakuna-<dataset>[-<barangay>]-<Manila day>, the dataset in American spelling.
  const oneId = q['barangay_id'] ?? (q['barangay_ids'] && !q['barangay_ids'].includes(',') ? q['barangay_ids'] : undefined);
  const oneBarangay = oneId
    ? ((await req.server.deps.store.repo(C.barangays).get(oneId))?.name ?? null)
    : scope?.length === 1
      ? scope[0]
      : null;
  return {
    bytes,
    rows: built.rows.length,
    filename: exportFileName(`sakuna-${americanWords(dataset)}`, format, { barangay: oneBarangay, date: now }),
  };
}
