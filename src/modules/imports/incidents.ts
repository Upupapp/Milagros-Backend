/**
 * Sakuna history imports (Kim, 20 Nov 2026): kind `incidents`, past incident reports from the MDRRMO's logbooks
 * (Sakuna › Reports & executive, action Import records).
 *
 * Each row becomes a closed historical report: a Command & response case in phase `legacy_closed` (the closed-before-
 * this-system phase adopted older-app reports already use), with its mirror `incidents` row (same id, command-managed),
 * both dated the day in the file, so the Incident reports register lists it on its own date, channel `imported`, and the
 * disaster figures, analytics and exports count it. Nothing about a response is invented: no triage, dispatch or closure
 * review, so it never enters processing-time figures. The disaster column links it to a disaster already recorded.
 *
 * Duplicates: the same reference number; else the same day, barangay, type and title. Undo removes a report the import
 * added while it is unchanged (not reopened, edited or relinked).
 */
import {
  C,
  type BarangayRow,
  type CommandCaseRow,
  type DamageEventRow,
  type ImportJobRow,
  type ImportRowRow,
  type IncidentRow,
} from '../../data/collections.ts';
import { manilaDate } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { inScope } from '../access/engine.ts';
import { ReportFields, Severity } from '../command/schemas.ts';
import { COMMAND_TYPES } from '../sakuna-insights/register.ts';
import { squash, type FieldDef, type Normalized } from './fields.ts';
import { RowProblem, type CheckResult, type ImportContext, type ImportHandler, type PreparedRow, type WriteResult } from './kinds.ts';
import { barangayAliases } from './residents.ts';
import { IMPORT_RECORDS, SAKUNA_SUB, SAKUNA_TAB, canImportSakuna } from './sakuna-access.ts';
import { formatDate } from '../../lib/format-date.ts';

const TYPE_ALIASES: Record<string, string> = {
  emergency: 'sos',
  distress: 'sos',
  'search and rescue': 'rescue',
  sar: 'rescue',
  saklolo: 'rescue',
  'water rescue': 'rescue',
  baha: 'flood',
  pagbaha: 'flood',
  flooding: 'flood',
  'flash flood': 'flood',
  sunog: 'fire',
  'house fire': 'fire',
  'grass fire': 'fire',
  guho: 'landslide',
  pagguho: 'landslide',
  'pagguho ng lupa': 'landslide',
  mudslide: 'landslide',
  'soil erosion': 'landslide',
  'medical emergency': 'medical',
  medikal: 'medical',
  injury: 'medical',
  sakit: 'medical',
  'road accident': 'road',
  'vehicular accident': 'road',
  vehicular: 'road',
  aksidente: 'road',
  'road obstruction': 'road',
  'road blockage': 'road',
  'fallen tree': 'road',
  iba: 'other',
  others: 'other',
  'other concern': 'other',
};
const URGENCY_ALIASES: Record<string, string> = {
  medium: 'moderate',
  katamtaman: 'moderate',
  severe: 'high',
  serious: 'high',
  urgent: 'high',
  mataas: 'high',
  minor: 'low',
  mababa: 'low',
  'life threatening': 'critical',
  'life-threatening': 'critical',
  'not stated': 'unknown',
  'n/a': 'unknown',
};
const CLOSED = 'Closed';
const STATUS_ALIASES: Record<string, string> = {
  resolved: CLOSED,
  done: CLOSED,
  completed: CLOSED,
  complete: CLOSED,
  'case closed': CLOSED,
  sarado: CLOSED,
  tapos: CLOSED,
  responded: CLOSED,
  settled: CLOSED,
  finished: CLOSED,
};

const disasterLabel = (e: Pick<DamageEventRow, 'name' | 'started_on'>) => `${e.name} (${e.started_on})`;
async function barangays(tx: RepositoryFactory): Promise<BarangayRow[]> {
  return (await tx.repo(C.barangays).all()).sort((a, b) => a.name.localeCompare(b.name));
}
async function disasters(tx: RepositoryFactory): Promise<DamageEventRow[]> {
  return (await tx.repo(C.damageEvents).all()).sort((a, b) => b.started_on.localeCompare(a.started_on) || a.name.localeCompare(b.name));
}
/** A disaster's name alone also names it, when no other disaster has that name. */
function disasterAliases(list: readonly DamageEventRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of list) if (list.filter((x) => squash(x.name) === squash(e.name)).length === 1) out[e.name] = disasterLabel(e);
  return out;
}

async function fields(tx: RepositoryFactory): Promise<FieldDef[]> {
  const brgys = await barangays(tx);
  const events = await disasters(tx);
  return [
    {
      key: 'reference_no',
      label: 'Reference no.',
      required: false,
      kind: 'text',
      max: 60,
      headers: [
        'reference number',
        'ref no',
        'ref',
        'report no',
        'report number',
        'control no',
        'control number',
        'incident no',
        'reference',
      ],
      hint: 'Optional. The logbook’s own number; kept as the report’s reference. A second row with the same number is skipped.',
    },
    {
      key: 'date',
      label: 'Date reported',
      required: true,
      kind: 'date',
      past: true,
      headers: ['date', 'date of incident', 'incident date', 'date observed', 'date occurred', 'date received', 'petsa'],
      hint: 'Required. The day it was observed or reported (not in the future).',
    },
    {
      key: 'barangay',
      label: 'Barangay',
      required: true,
      kind: 'enum',
      options: brgys.map((b) => b.name),
      aliases: barangayAliases(brgys),
      headers: ['brgy', 'barangay name'],
      hint: 'Required. One of the 27 barangays of Milagros.',
    },
    {
      key: 'type',
      label: 'Type',
      required: true,
      kind: 'enum',
      options: [...COMMAND_TYPES],
      optionLabels: {
        sos: 'SOS',
        rescue: 'Rescue',
        flood: 'Flooding',
        fire: 'Fire',
        landslide: 'Landslide',
        medical: 'Medical emergency',
        road: 'Road accident',
        other: 'Other concern',
      },
      aliases: TYPE_ALIASES,
      headers: ['type of incident', 'incident type', 'kind', 'nature of incident', 'uri'],
      // QA (1 Dec 2026): a logbook column named just "Incident" holds fire, flood … : the type, not what happened.
      exactHeaders: ['incident'],
      hint: `Required. One of: ${COMMAND_TYPES.join(', ')} (baha, sunog, guho, road accident … are understood).`,
    },
    {
      key: 'title',
      label: 'What happened',
      required: true,
      kind: 'text',
      max: 2000,
      headers: ['title', 'description', 'details', 'narrative', 'summary', 'pangyayari'],
      hint: 'Required. A title or a description (the first 140 characters become the title).',
    },
    {
      key: 'location',
      label: 'Location',
      required: false,
      kind: 'text',
      max: 1000,
      headers: ['place', 'sitio', 'purok', 'exact location', 'lugar'],
      hint: 'Optional. Sitio, purok or landmark. Blank: the barangay.',
    },
    {
      key: 'urgency',
      label: 'Reported urgency',
      required: false,
      kind: 'enum',
      options: [...Severity.options],
      optionLabels: { critical: 'Critical', high: 'High', moderate: 'Moderate', low: 'Low', unknown: 'Not known' },
      aliases: URGENCY_ALIASES,
      headers: ['urgency', 'severity', 'priority', 'level'],
      hint: 'Optional. critical, high, moderate, low or unknown. Blank: unknown.',
    },
    {
      key: 'people',
      label: 'People affected',
      required: false,
      kind: 'number',
      headers: ['persons affected', 'no of persons', 'number of persons', 'affected', 'individuals', 'apektado'],
      hint: 'Optional. A whole number.',
    },
    {
      key: 'outcome',
      label: 'Outcome',
      required: false,
      kind: 'text',
      max: 1000,
      headers: ['resolution', 'action taken', 'actions taken', 'result', 'remarks', 'findings'],
      hint: 'Optional. How it ended.',
    },
    {
      key: 'status',
      label: 'Status',
      required: false,
      kind: 'enum',
      options: [CLOSED],
      aliases: STATUS_ALIASES,
      headers: ['kalagayan'],
      hint: 'Optional. Only closed reports are imported. Blank: Closed.',
    },
    {
      key: 'disaster',
      label: 'Disaster',
      required: false,
      kind: 'enum',
      options: events.map(disasterLabel),
      aliases: disasterAliases(events),
      headers: ['event', 'typhoon', 'bagyo', 'related disaster', 'disaster name'],
      hint: 'Optional. A disaster already recorded: its name, or “name (YYYY-MM-DD)” when two share a name. Import past disasters first.',
    },
  ];
}

const str = (v: Normalized, k: string) => (typeof v[k] === 'string' ? (v[k] as string) : null);
/** A Manila date as the stored instant (08:00 Manila, so it never crosses a day). */
const instant = (day: string) => `${day}T00:00:00.000Z`;
const titleOf = (text: string) => (text.length <= 140 ? text : `${text.slice(0, 139).replace(/\s+\S*$/, '')}…`);

interface Evaluated {
  problems: string[];
  reference: string | null;
  date: string;
  barangay: BarangayRow | null;
  type: string;
  title: string;
  description: string;
  location: string;
  urgency: string;
  people: number | null;
  outcome: string | null;
  event: DamageEventRow | null;
}
function evaluate(c: ImportContext, r: PreparedRow, brgys: readonly BarangayRow[], events: readonly DamageEventRow[]): Evaluated {
  const v = r.values;
  const problems = [...r.errors];
  const barangay = brgys.find((b) => b.name === v['barangay']) ?? null;
  if (barangay && !inScope(c.staff.person, SAKUNA_TAB, barangay.name))
    problems.push(`Barangay ${barangay.name} is outside your barangays.`);
  const people = typeof v['people'] === 'number' ? v['people'] : null;
  if (people !== null && !Number.isInteger(people)) problems.push(`People affected “${people}” is not a whole number.`);
  const event = events.find((e) => disasterLabel(e) === v['disaster']) ?? null;
  const date = str(v, 'date') ?? '';
  if (event && date && date < event.started_on)
    problems.push(`The report (${formatDate(date)}) is before ${event.name} started (${formatDate(event.started_on)}).`);
  const text = str(v, 'title') ?? '';
  return {
    problems,
    reference: str(v, 'reference_no'),
    date,
    barangay,
    type: str(v, 'type') ?? 'other',
    title: titleOf(text),
    description: text,
    location: str(v, 'location') ?? (barangay ? `Barangay ${barangay.name}` : ''),
    urgency: str(v, 'urgency') ?? 'unknown',
    people,
    outcome: str(v, 'outcome'),
    event,
  };
}

/** A barangay's reports (command-managed mirrors and older ones), read once per request; rows saved now are added. */
const reportsIn = (c: ImportContext, barangay: string) =>
  c.memo(`incidents:${barangay}`, () => c.tx.repo(C.incidents).find({ where: { barangay } }));
function duplicateOf(e: Evaluated, rows: readonly IncidentRow[]): IncidentRow | null {
  const ref = e.reference?.toLowerCase();
  const title = squash(e.title);
  return (
    rows.find(
      (r) =>
        (ref && r.ref.toLowerCase() === ref) ||
        (manilaDate(new Date(r.created_at)) === e.date && r.type_key === e.type && squash(r.title) === title),
    ) ?? null
  );
}
const why = (d: IncidentRow, e: Evaluated) =>
  e.reference && d.ref.toLowerCase() === e.reference.toLowerCase()
    ? `Already recorded as ${d.ref} (same reference no.).`
    : `Already recorded as ${d.ref} (same day, barangay, type and title).`;

async function check(c: ImportContext, rows: PreparedRow[]): Promise<CheckResult[]> {
  const brgys = await c.memo('barangays', () => barangays(c.tx));
  const events = await c.memo('disasters', () => disasters(c.tx));
  const out: CheckResult[] = [];
  for (const r of rows) {
    const e = evaluate(c, r, brgys, events);
    if (e.problems.length) {
      out.push({ row_no: r.row_no, outcome: 'error', messages: e.problems });
      continue;
    }
    // A reference number is unique across barangays.
    const byRef = e.reference ? await c.tx.repo(C.incidents).findOne({ ref: e.reference }) : null;
    const list = await reportsIn(c, e.barangay!.name);
    const dup = byRef ?? duplicateOf(e, list);
    if (dup) {
      out.push({
        row_no: r.row_no,
        outcome: 'duplicate',
        messages: [dup.id ? why(dup, e) : `The same report as row ${dup.ref.replace('row ', '')} of this file.`],
      });
      continue;
    }
    list.push({ id: '', ref: `row ${r.row_no}`, created_at: instant(e.date), type_key: e.type, title: e.title } as IncidentRow);
    out.push({
      row_no: r.row_no,
      outcome: 'ok',
      messages: [
        `Closed ${e.type} report of ${formatDate(e.date)}, ${e.barangay!.name}${e.event ? `, linked to ${disasterLabel(e.event)}` : ''}.`,
      ],
    });
  }
  return out;
}

async function write(c: ImportContext, imp: ImportJobRow, r: PreparedRow): Promise<WriteResult> {
  const brgys = await c.memo('barangays', () => barangays(c.tx));
  const events = await c.memo('disasters', () => disasters(c.tx));
  const e = evaluate(c, r, brgys, events);
  if (e.problems.length) throw new RowProblem(e.problems.join(' '));
  const byRef = e.reference ? await c.tx.repo(C.incidents).findOne({ ref: e.reference }) : null;
  const list = await reportsIn(c, e.barangay!.name);
  const dup = byRef ?? duplicateOf(e, list);
  if (dup) return { outcome: 'duplicate', record_id: dup.id, record_ref: dup.ref, message: why(dup, e), created: [] };
  const office = await c.memo('mdrrmo', () => c.tx.repo(C.offices).findOne({ key: 'mdrrmo' }));
  if (!office) throw new RowProblem('The MDRRMO office is not set up yet. Ask an administrator to set it up.');
  const parsed = ReportFields.safeParse({
    type: e.type,
    title: e.title,
    reported_urgency: e.urgency,
    description: e.description,
    people: e.people,
    households: null,
    location: { mode: 'manual', description: e.location.slice(0, 1000), lat: null, lng: null, accuracy_m: null, observed_at: null },
    relation: { kind: 'none', reported_id: '', source: '' },
    evidence_ids: [],
  });
  if (!parsed.success)
    throw new RowProblem(`This row cannot be saved as a report: ${parsed.error.issues.map((i) => i.message).join('; ')}.`);
  const data = parsed.data;
  const at = instant(e.date);
  const now = c.now.toISOString();
  const by = `Imported by ${c.staff.actor.name}`;
  const note = `Imported past report (${imp.ref}, row ${r.row_no}${e.reference ? `, reference no. ${e.reference}` : ''}). Closed before it was recorded here${e.outcome ? `: ${e.outcome}` : '.'}`;
  const ref = e.reference ?? (await c.deps.refs.next('IR'));
  const severity =
    data.reported_urgency === 'unknown'
      ? null
      : data.reported_urgency === 'moderate'
        ? 'medium'
        : data.reported_urgency === 'critical'
          ? 'high'
          : data.reported_urgency;
  const mirror = await c.tx.repo(C.incidents).insert(
    {
      ref,
      client_uuid: c.deps.ids.uuid(),
      user_id: c.staff.user.id,
      account_id: '',
      reporter_name: by,
      reporter_mobile: null,
      type_key: data.type,
      type: data.type,
      title: data.title,
      severity,
      barangay: e.barangay!.name,
      sitio: data.location.description,
      description: data.description,
      lat: null,
      lng: null,
      photo_file_id: null,
      status: 'Closed',
      source: 'Staff intake',
      command_managed: true,
      history: [{ status: 'Closed', by, at, remarks: note }],
    },
    { created_at: at },
  );
  const kase = await c.tx.repo(C.commandCases).insert(
    {
      id: mirror.id,
      incident_id: mirror.id,
      ref,
      owner_user_id: null,
      office_id: office.id,
      barangay_id: e.barangay!.id,
      barangay: e.barangay!.name,
      event_id: e.event?.id ?? null,
      intake: data,
      assessment: data,
      reporter: by,
      intake_source: `import:${imp.ref}`,
      phase: 'legacy_closed',
      legacy_origin: null,
      content_revision: 1,
      verified_revision: null,
      triage: null,
      response_revision: 0,
      evacuees_transported: false,
      response_evidence_ids: [],
      last_response: null,
      active_assignment_id: null,
      current_handoff_id: null,
      receiving_status: 'not_requested',
      closure: null,
      retained_evidence_ids: [],
      public_updates: [{ phase: 'legacy_closed', message: note, occurred_at: at, recorded_at: now }],
    },
    { created_at: at },
  );
  const history = await c.tx.repo(C.commandHistory).insert({
    event_snapshot: e.event ? { id: e.event.id, version: e.event.version, label: e.event.name } : null,
    incident_id: kase.id,
    action: 'import',
    source: note,
    actor_user_id: c.staff.user.id,
    acting_person_id: c.staff.person.id,
    occurred_at: at,
    recorded_at: now,
    snapshot: kase as CommandCaseRow,
  });
  list.push(mirror);
  return {
    outcome: 'created',
    record_id: kase.id,
    record_ref: ref,
    message: `Saved as ${ref}, closed, ${formatDate(e.date)}${e.event ? `, linked to ${disasterLabel(e.event)}` : ''}.`,
    created: [
      { collection: 'incidents', id: mirror.id, version: mirror.version },
      { collection: 'command_cases', id: kase.id, version: kase.version },
      { collection: 'command_history', id: history.id, version: history.version },
    ],
  };
}

async function undo(c: ImportContext, _imp: ImportJobRow, rows: ImportRowRow[]): Promise<Array<{ row_no: number; reason: string }>> {
  const kept: Array<{ row_no: number; reason: string }> = [];
  for (const r of rows) {
    const refs = new Map(r.created.map((x) => [x.collection, x]));
    const caseRef = refs.get('command_cases'),
      mirrorRef = refs.get('incidents');
    const kase = caseRef ? await c.tx.repo(C.commandCases).get(caseRef.id) : null;
    const mirror = mirrorRef ? await c.tx.repo(C.incidents).get(mirrorRef.id) : null;
    if (!kase && !mirror) continue;
    if (!kase || !mirror || kase.version !== caseRef!.version || mirror.version !== mirrorRef!.version) {
      kept.push({
        row_no: r.row_no,
        reason: `${kase?.ref ?? mirror?.ref} was changed after the import (for example reopened, edited or linked to another disaster).`,
      });
      continue;
    }
    for (const h of await c.tx.repo(C.commandHistory).find({ where: { incident_id: kase.id } }))
      await c.tx.repo(C.commandHistory).delete(h.id);
    await c.tx.repo(C.commandCases).delete(kase.id, kase.version);
    await c.tx.repo(C.incidents).delete(mirror.id, mirror.version);
  }
  return kept;
}

export const incidentsImport: ImportHandler = {
  kind: 'incidents',
  label: 'Past incident reports',
  tab: SAKUNA_TAB,
  sub: SAKUNA_SUB,
  action: IMPORT_RECORDS,
  allowed: canImportSakuna,
  fields,
  examples: [
    [
      'SAMPLE-IR-0001',
      '2024-10-21',
      'Tawad',
      'flood',
      'Sample: road flooded near the school (synthetic)',
      'Sample sitio (synthetic)',
      'moderate',
      '12',
      'Sample: residents moved to higher ground',
      'Closed',
      '',
    ],
    [
      'SAMPLE-IR-0002',
      '2024-03-02',
      'Tawad',
      'fire',
      'Sample: grass fire (synthetic)',
      '',
      'low',
      '',
      'Sample: put out by volunteers',
      'Closed',
      '',
    ],
  ],
  notes: [
    'One row per past incident report. Each is saved as a closed report on its own date: it shows in the Incident reports register (channel Imported), and in the disaster’s figures, analytics and exports.',
    'Only closed reports are imported; no response steps are made up, so they are left out of processing-time figures.',
    'A row with the same reference number, or the same day, barangay, type and title, as a report already recorded is skipped.',
    'The Disaster column links a report to a disaster already recorded (import past disasters first).',
    'Column names may differ from this template: you match them when you upload the file.',
  ],
  check,
  write,
  undo,
  plan: async (_c, _imp, rows) => rows,
};
