/**
 * Sakuna history imports (Kim, 20 Nov 2026): kind `disasters`, past disasters from a list (Sakuna › Reports & executive,
 * action Import records).
 *
 * Each row becomes a completed disaster (the `damage_events` row the disaster pages, incidents, damage, relief and SitReps
 * point at), with its kind, signal level, start and end dates, exactly as POST /staff/disasters and its closing PATCH
 * would leave it, in one step. A disaster with the same name and start date is a duplicate. Undo removes a disaster the
 * import added only while nothing points at it (incidents, assessments, SitReps, teams, relief, evacuee lists).
 */
import { C, type ImportJobRow, type ImportRowRow } from '../../data/collections.ts';
import { hash } from '../damage/service.ts';
import { Hazard, Level } from '../damage/schemas.ts';
import { disasterKey } from '../disasters/key.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import type { FieldDef, Normalized } from './fields.ts';
import { RowProblem, type CheckResult, type ImportContext, type ImportHandler, type PreparedRow, type WriteResult } from './kinds.ts';
import { IMPORT_RECORDS, SAKUNA_SUB, SAKUNA_TAB, canImportSakuna, municipal } from './sakuna-access.ts';
import { formatDate } from '../../lib/format-date.ts';

const DEFAULT_SOURCE = 'Imported past report';
const HAZARD_ALIASES: Record<string, string> = {
  bagyo: 'typhoon',
  storm: 'typhoon',
  'tropical storm': 'typhoon',
  'severe tropical storm': 'typhoon',
  'tropical depression': 'typhoon',
  'super typhoon': 'typhoon',
  'tropical cyclone': 'typhoon',
  baha: 'flood',
  pagbaha: 'flood',
  flooding: 'flood',
  'flash flood': 'flood',
  'storm surge': 'storm_surge',
  daluyong: 'storm_surge',
  'daluyong ng bagyo': 'storm_surge',
  lindol: 'earthquake',
  quake: 'earthquake',
  guho: 'landslide',
  pagguho: 'landslide',
  'pagguho ng lupa': 'landslide',
  mudslide: 'landslide',
  'rain-induced landslide': 'landslide',
  sunog: 'fire',
  'fire incident': 'fire',
  tagtuyot: 'drought',
  'el nino': 'drought',
  iba: 'other',
  others: 'other',
};
function levelAliases(): Record<string, string> {
  const out: Record<string, string> = { 'no signal': 'none', wala: 'none', 'n/a': 'none', na: 'none' };
  for (let n = 1; n <= 5; n++)
    for (const a of [
      `signal ${n}`,
      `signal no ${n}`,
      `signal no. ${n}`,
      `signal #${n}`,
      `tcws ${n}`,
      `tcws #${n}`,
      `tcws no. ${n}`,
      `${n}`,
    ])
      out[a] = `signal_${n}`;
  return out;
}

async function fields(_tx: RepositoryFactory): Promise<FieldDef[]> {
  return [
    {
      key: 'name',
      label: 'Disaster name',
      required: true,
      kind: 'text',
      max: 200,
      headers: ['name', 'disaster', 'event', 'event name', 'name of disaster', 'typhoon name', 'pangalan', 'pangalan ng bagyo'],
      hint: 'Required. As staff call it (for example the typhoon’s local name).',
    },
    {
      key: 'hazard',
      label: 'Kind',
      required: true,
      kind: 'enum',
      options: [...Hazard.options],
      optionLabels: {
        typhoon: 'Typhoon',
        flood: 'Flood',
        storm_surge: 'Storm surge',
        earthquake: 'Earthquake',
        landslide: 'Landslide',
        fire: 'Fire',
        drought: 'Drought',
        other: 'Other',
      },
      aliases: HAZARD_ALIASES,
      headers: ['hazard', 'type', 'type of disaster', 'disaster type', 'hazard type', 'uri', 'klase'],
      hint: `Required. One of: ${Hazard.options.join(', ')} (bagyo, baha, lindol, guho, sunog … are understood).`,
    },
    {
      key: 'level',
      label: 'Signal level',
      required: false,
      kind: 'enum',
      options: [...Level.options],
      optionLabels: {
        none: 'No signal',
        signal_1: 'Signal no. 1',
        signal_2: 'Signal no. 2',
        signal_3: 'Signal no. 3',
        signal_4: 'Signal no. 4',
        signal_5: 'Signal no. 5',
      },
      aliases: levelAliases(),
      headers: ['signal', 'level', 'signal no', 'tcws', 'warning signal', 'pagasa signal', 'highest signal'],
      hint: 'Optional. The highest PAGASA signal: none, or Signal 1 to 5.',
    },
    {
      key: 'started_on',
      label: 'Start date',
      required: true,
      kind: 'date',
      past: true,
      headers: ['start', 'date started', 'started', 'from', 'date', 'date of occurrence', 'petsa', 'nagsimula'],
      hint: 'Required. YYYY-MM-DD.',
    },
    {
      key: 'ended_on',
      label: 'End date',
      required: false,
      kind: 'date',
      past: true,
      headers: ['end', 'date ended', 'ended', 'to', 'until', 'natapos'],
      hint: 'Optional. Blank: the same day as the start.',
    },
    {
      key: 'source',
      label: 'Source',
      required: false,
      kind: 'text',
      max: 400,
      headers: ['reference', 'source of information', 'basis', 'pinagmulan'],
      hint: `Optional. Where the record comes from. Blank: “${DEFAULT_SOURCE}”.`,
    },
    {
      key: 'notes',
      label: 'Notes',
      required: false,
      kind: 'text',
      max: 500,
      headers: ['remarks', 'note', 'details', 'tala'],
      hint: 'Optional. Kept with the source.',
    },
  ];
}

const str = (v: Normalized, k: string) => (typeof v[k] === 'string' ? (v[k] as string) : null);
interface Evaluated {
  problems: string[];
  name: string;
  key: string;
  hazard: string;
  level: string;
  started: string;
  ended: string;
  source: string;
}
function evaluate(c: ImportContext, r: PreparedRow): Evaluated {
  const v = r.values;
  const problems = [...r.errors];
  if (!municipal(c.staff.person)) problems.push('Only staff who cover the whole municipality can add disasters.');
  const name = str(v, 'name') ?? '';
  const started = str(v, 'started_on') ?? '';
  const ended = str(v, 'ended_on') ?? started;
  if (started && ended < started) problems.push(`End date ${ended} is before the start date (${started}).`);
  const notes = str(v, 'notes');
  return {
    problems,
    name,
    key: name && started ? disasterKey(name, started) : '',
    hazard: str(v, 'hazard') ?? 'other',
    level: str(v, 'level') ?? 'none',
    started,
    ended,
    source: [str(v, 'source') ?? DEFAULT_SOURCE, notes ? `Notes: ${notes}` : null].filter(Boolean).join('. '),
  };
}
const already = (name: string, started: string) => `Already recorded as ${name} (${started}).`;

async function check(c: ImportContext, rows: PreparedRow[]): Promise<CheckResult[]> {
  const known = await c.memo('events', async () => new Map((await c.tx.repo(C.damageEvents).all()).map((e) => [e.key, e])));
  const inFile = new Map<string, number>();
  return rows.map((r) => {
    const e = evaluate(c, r);
    if (e.problems.length) return { row_no: r.row_no, outcome: 'error', messages: e.problems };
    const old = known.get(e.key);
    if (old) return { row_no: r.row_no, outcome: 'duplicate', messages: [already(old.name, old.started_on)] };
    if (inFile.has(e.key))
      return { row_no: r.row_no, outcome: 'duplicate', messages: [`The same disaster as row ${inFile.get(e.key)} of this file.`] };
    inFile.set(e.key, r.row_no);
    return {
      row_no: r.row_no,
      outcome: 'ok',
      messages: [
        `Completed disaster ${e.name}, ${e.started}${e.ended !== e.started ? ` to ${e.ended}` : ''} (${e.hazard}${e.level !== 'none' ? `, ${e.level.replace('_', ' ')}` : ''}).`,
      ],
    };
  });
}

async function write(c: ImportContext, imp: ImportJobRow, r: PreparedRow): Promise<WriteResult> {
  const e = evaluate(c, r);
  if (e.problems.length) throw new RowProblem(e.problems.join(' '));
  const old = await c.tx.repo(C.damageEvents).findOne({ key: e.key });
  if (old)
    return { outcome: 'duplicate', record_id: old.id, record_ref: old.name, message: already(old.name, old.started_on), created: [] };
  const data = { name: e.name, hazard: e.hazard, level: e.level, started_on: e.started, ended_on: e.ended, source: e.source };
  const saved = await c.tx.repo(C.damageEvents).insert({
    ...data,
    hazard: Hazard.parse(e.hazard),
    level: Level.parse(e.level),
    state: 'completed',
    key: e.key,
    client_uuid: c.deps.ids.uuid(),
    request_hash: hash({ import: imp.id, row_no: r.row_no, ...data }),
  });
  return {
    outcome: 'created',
    record_id: saved.id,
    record_ref: saved.name,
    message: `Saved as a completed disaster: ${saved.name} (${formatDate(saved.started_on)}).`,
    created: [{ collection: 'damage_events', id: saved.id, version: saved.version }],
  };
}

/** What points at a disaster, by the name staff know it by. */
async function disasterLinks(tx: RepositoryFactory, eventId: string): Promise<string[]> {
  const where = { event_id: eventId };
  const checks: Array<[string, Promise<unknown[]>]> = [
    ['incident reports', tx.repo(C.commandCases).find({ where, limit: 1 })],
    ['damage assessments', tx.repo(C.damageAssessments).find({ where, limit: 1 })],
    ['SitReps', tx.repo(C.disasterSitreps).find({ where, limit: 1 })],
    ['situation reports', tx.repo(C.disasterReports).find({ where, limit: 1 })],
    ['centre teams', tx.repo(C.centreTeams).find({ where, limit: 1 })],
    ['relief cycles', tx.repo(C.reliefCycles).find({ where, limit: 1 })],
    ['handoffs', tx.repo(C.commandHandoffs).find({ where, limit: 1 })],
    ['evacuee lists', tx.repo(C.evacueeRecords).find({ where, limit: 1 })],
  ];
  const out: string[] = [];
  for (const [label, p] of checks) if ((await p).length) out.push(label);
  return out;
}

async function undo(c: ImportContext, _imp: ImportJobRow, rows: ImportRowRow[]): Promise<Array<{ row_no: number; reason: string }>> {
  const kept: Array<{ row_no: number; reason: string }> = [];
  for (const r of rows) {
    const ref = r.created.find((x) => x.collection === 'damage_events');
    const ev = ref ? await c.tx.repo(C.damageEvents).get(ref.id) : null;
    if (!ref || !ev) continue;
    if (ev.version !== ref.version) {
      kept.push({ row_no: r.row_no, reason: `${ev.name} was changed after the import.` });
      continue;
    }
    const links = await disasterLinks(c.tx, ev.id);
    if (links.length) {
      kept.push({ row_no: r.row_no, reason: `${ev.name} has ${links.join(', ')} linked to it now.` });
      continue;
    }
    await c.tx.repo(C.damageEvents).delete(ev.id, ev.version);
  }
  return kept;
}

export const disastersImport: ImportHandler = {
  kind: 'disasters',
  label: 'Past disasters',
  tab: SAKUNA_TAB,
  sub: SAKUNA_SUB,
  action: IMPORT_RECORDS,
  allowed: canImportSakuna,
  fields,
  examples: [
    [
      'Sample Typhoon (synthetic)',
      'typhoon',
      'Signal 2',
      '2024-10-20',
      '2024-10-23',
      'Sample bulletin (synthetic)',
      'Sample row: replace it',
    ],
    ['Sample Flood (synthetic)', 'flood', '', '2023-07-02', '', '', 'Sample row: replace it'],
  ],
  notes: [
    'One row per past disaster. Each is saved as a completed disaster with its own dates, so past incident reports and evacuee lists can be linked to it.',
    'A row with the same name and start date as a disaster already recorded is skipped.',
    'Import past disasters first, then the incident reports and evacuee lists that belong to them.',
    'Column names may differ from this template: you match them when you upload the file.',
  ],
  check,
  write,
  undo,
  plan: async (_c, _imp, rows) => rows,
};
