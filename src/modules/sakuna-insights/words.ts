import { C } from '../../data/collections.ts';
import { americanWords } from '../../lib/display-words.ts';
import { formatDate, formatDateRange } from '../../lib/format-date.ts';
import { COMMAND_PHASE_WORD } from '../../lib/status-labels.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import type { Person } from '../access/engine.ts';
import { canReadDisasters } from '../disasters/access.ts';
import { INCIDENT_TYPES } from '../sakuna/service.ts';
import type { RegisterItem } from './register.ts';

/**
 * The words of the Sakuna report files (edge checks P1 and P4, 25 Dec 2026): official papers, so every stored code reads
 * as the page reads it. The backend's own labels where it has them (incident types, phases); the rest are the portal's
 * words (command-fields.ts, incident-register-api.ts, status.ts). Stored and API values never change here.
 */
type Words = Readonly<Record<string, string>>;
export const TYPE_WORDS: Words = { sos: 'SOS', rescue: 'Rescue', ...INCIDENT_TYPES };
const PHASE_WORDS: Words = COMMAND_PHASE_WORD;
/** The app's word for `unknown` is "Not sure"; a report nobody reviewed has no severity yet. */
export const URGENCY_WORDS: Words = {
  critical: 'Critical',
  high: 'High',
  moderate: 'Moderate',
  low: 'Low',
  unknown: 'Not sure',
  not_triaged: 'Not triaged yet',
};
export const OUTCOME_WORDS: Words = {
  resolved: 'Resolved',
  referred: 'Referred to another office',
  unable_to_complete: 'Could not be completed',
};
export const CHANNEL_WORDS: Words = {
  hotline: 'Hotline',
  walk_in: 'Walk-in',
  responder: 'Responder',
  barangay: 'Barangay',
  other: 'Other',
};
export const LEVEL_WORDS: Words = { info: 'Info', warning: 'Warning', danger: 'Danger' };
export const AUDIENCE_WORDS: Words = { communities: 'Communities', municipality_public: 'Whole municipality' };
export const ADVISORY_STATE_WORDS: Words = { In_review: 'In review' };
const SOURCE_WORDS: Words = { resident: 'Residents (app)', staff: 'Staff intake', legacy: 'Older app', imported: 'Imported' };

/** The words of a figure's categories, by its dimension ("by_type" · "road" → "Road accident"). */
export const DIMENSION_WORDS: Readonly<Record<string, Words>> = {
  by_type: TYPE_WORDS,
  by_phase: PHASE_WORDS,
  by_staff_channel: CHANNEL_WORDS,
  by_reported_urgency: URGENCY_WORDS,
  by_reviewed_severity: URGENCY_WORDS,
  by_level: LEVEL_WORDS,
  by_audience: AUDIENCE_WORDS,
  by_state: ADVISORY_STATE_WORDS,
};

const CODE = /^[A-Za-z0-9]+(_[A-Za-z0-9]+)+$/;
const cap = (v: string) => v.charAt(0).toUpperCase() + v.slice(1);
/** "needs_information" → "Needs information"; a text that is not a code is left as it is. */
export const plainWords = (v: string) => (CODE.test(v) ? americanWords(cap(v.toLowerCase().replace(/_/g, ' '))) : v);
/** A stored value in words; one the map does not know reads as its own words, never as a code. */
export const wordOf = (words: Words, v: string | null | undefined): string | null => (v ? (words[v] ?? cap(plainWords(v))) : null);

/** Where a report stands, as its row on the page reads: a received one already reviewed reads as that outcome. */
export function standing(r: Pick<RegisterItem, 'phase' | 'decision' | 'legacy_status'>): string | null {
  if (r.phase === 'received' && (r.decision === 'duplicate' || r.decision === 'not_actionable')) return cap(plainWords(r.decision));
  return r.phase ? wordOf(PHASE_WORDS, r.phase) : r.legacy_status;
}

/** Said in place of the name of a disaster the person may not open (or that is not there: the same words for both). */
export const DISASTER_HIDDEN = 'not named here, because you cannot open it';
/** "Typhoon Sample (22–25 Sep 2026)", or "(since 22 Sep 2026)" while it goes on. */
const disasterWords = (d: { name: string; started_on: string; ended_on?: string | null | undefined }) =>
  `${d.name} (${d.ended_on ? formatDateRange(d.started_on, d.ended_on) : `since ${formatDate(d.started_on)}`})`;
/** The disasters' names with their dates, by id; empty for someone who can't open the disasters page. */
export async function disasterNames(
  tx: RepositoryFactory,
  person: Person,
  ids: ReadonlyArray<string | null>,
): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (!wanted.length || !canReadDisasters(person)) return new Map();
  return new Map((await tx.repo(C.damageEvents).find({ in: { id: wanted } })).map((d) => [d.id, disasterWords(d)]));
}

/**
 * The filters a file was made with, as its header says them: the disaster on a line of its own, then the others. No id
 * and no code. The search text may be a person's name, so the header says only that one was used.
 */
export async function filterWords(tx: RepositoryFactory, person: Person, filters: Readonly<Record<string, unknown>>) {
  const text = (k: string) => {
    const v = filters[k];
    return typeof v === 'string' && v ? v : undefined;
  };
  const event = text('event_id'),
    barangay = text('barangay_id'),
    office = text('office_id');
  const names: Record<string, string | null | undefined> = {
    Barangay: barangay ? ((await tx.repo(C.barangays).get(barangay))?.name ?? 'not found') : text('barangays'),
    Office: office && ((await tx.repo(C.offices).get(office))?.name ?? 'not found'),
    Source: wordOf(SOURCE_WORDS, text('source')),
    Type: wordOf(TYPE_WORDS, text('type')),
    Phase: wordOf(PHASE_WORDS, text('phase')),
    'Status of older app reports': text('legacy_status'),
    Level: wordOf(LEVEL_WORDS, text('level')),
  };
  return {
    disaster: !event
      ? null
      : event === 'none'
        ? 'reports not linked to a disaster'
        : ((await disasterNames(tx, person, [event])).get(event) ?? DISASTER_HIDDEN),
    others: [
      ...Object.entries(names).flatMap(([k, v]) => (v ? [`${k}: ${v}`] : [])),
      ...(filters['open_only'] ? ['Open reports only'] : []),
      ...(filters['q_length'] ? ['Search words were used (not printed here)'] : []),
    ],
  };
}
