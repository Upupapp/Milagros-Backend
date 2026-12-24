import type { FastifyRequest } from 'fastify';
import { C, type DamageRow, type DisasterReportRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { cellDateTime } from '../../lib/format-date.ts';
import { manilaDate } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { bundle, hash } from '../damage/service.ts';
import { toCsv } from '../reports/service.ts';
import { xlsxBook, type Cell, type Table, type Toned } from '../../lib/xlsx.ts';
import { reportDto, scopeKey, sourceAccess } from './access.ts';
import { LegacyManifest, type LegacyParams, type ParamsType } from './schemas.ts';
import type { z } from 'zod';

export const normalize = (p: ParamsType): ParamsType =>
  ({
    ...('source_basis' in p ? { source_basis: p.source_basis } : {}),
    event_id: p.event_id,
    kind: p.kind,
    office_ids: [...p.office_ids].sort(),
    barangay_ids: [...p.barangay_ids].sort(),
    from: new Date(p.from).toISOString(),
    through: new Date(p.through).toISOString(),
    cutoff: p.cutoff ? new Date(p.cutoff).toISOString() : null,
  }) as ParamsType;
/** Refuses a report period that can't be reported on, saying which date is wrong (`details.field`), one mistake at a time. */
export function validPeriod(req: FastifyRequest, p: ParamsType) {
  const now = req.server.deps.clock.now().toISOString();
  const refuse = (code: string, field: 'from' | 'through' | 'cutoff', message: string) => new AppError(400, code, message, { field });
  if (p.from > p.through)
    throw refuse('REPORT_PERIOD_REVERSED', 'through', 'The report period ends before it starts. Choose an end after its start.');
  if (p.from > now)
    throw refuse('REPORT_PERIOD_IN_FUTURE', 'from', 'The report period starts in the future. Choose a start no later than now.');
  if (p.through > now)
    throw refuse('REPORT_PERIOD_IN_FUTURE', 'through', 'The report period ends in the future. Choose an end no later than now.');
  if (p.cutoff && p.cutoff > now) throw refuse('INVALID_REPORT_PERIOD', 'cutoff', 'The cut-off can’t be in the future.');
  if (p.cutoff && p.through > p.cutoff)
    throw refuse('INVALID_REPORT_PERIOD', 'through', 'The report period ends after the cut-off. Choose an end no later than the cut-off.');
  if (Date.parse(p.through) - Date.parse(p.from) > 366 * 86400000)
    throw refuse('INVALID_REPORT_PERIOD', 'from', 'The report period can cover 366 days at most. Choose a later start.');
}
const metricSpecs = [
  ['families', 'Reported affected families', 'families'],
  ['people', 'Reported affected people', 'persons'],
  ['houses_total', 'Totally destroyed houses', 'houses'],
  ['houses_partial', 'Partially damaged houses', 'houses'],
  ['housing', 'Housing estimate', 'PHP'],
  ['infrastructure', 'Infrastructure estimate', 'PHP'],
  ['agriculture', 'Agriculture estimate', 'PHP'],
  ['livelihood', 'Livelihood estimate', 'PHP'],
] as const;
const cents = (value: string) => {
  const [a, b = ''] = value.split('.');
  return BigInt(a!) * 100n + BigInt(b.padEnd(2, '0'));
};
const decimal = (value: bigint) => {
  const n = value < 0n ? -value : value;
  return `${value < 0n ? '-' : ''}${n / 100n}.${String(n % 100n).padStart(2, '0')}`;
};
const domainsFor = (kind: ParamsType['kind']) =>
  kind === 'damage'
    ? ['damage']
    : kind === 'vulnerability'
      ? ['vulnerability']
      : kind === 'evacuation'
        ? ['evacuation', 'relief']
        : ['situation', 'vulnerability', 'evacuation', 'relief', 'damage'];

export async function makeManifest(req: FastifyRequest, tx: RepositoryFactory, p: z.infer<typeof LegacyParams>) {
  validPeriod(req, p);
  const now = req.server.deps.clock.now().toISOString();
  const cutoff = p.cutoff ?? now;
  const event = await tx.repo(C.damageEvents).require(p.event_id);
  if (event.created_at > cutoff)
    throw new AppError(
      409,
      'EVENT_NOT_KNOWN_AT_CUTOFF',
      "This event was recorded after the report's cut-off time. Choose a later cut-off or another event.",
    );
  if (manilaDate(new Date(p.through)) < event.started_on)
    throw new AppError(400, 'INVALID_REPORT_PERIOD', 'The period ends before the event started. Check the dates.', { field: 'through' });
  const manifest: z.infer<typeof LegacyManifest> = {
    schema_version: 'S09-1',
    kind: p.kind,
    params: p,
    effective_cutoff: cutoff,
    cutoff_mode: p.cutoff ? 'historical_known_at' : 'current_atomic',
    generated_at: now,
    event_name: event.name,
    display_timezone: 'Asia/Manila',
    interval_semantics: 'inclusive',
    scope_key: scopeKey(p.office_ids, p.barangay_ids),
    units_policy: 'separate_units_and_loss_categories',
    metrics: [],
    provenance: [],
    dependencies: [],
    improvements: [],
  };
  const sourceLinks: Array<{ ref: string; assessment_id: string; history_id: string | null }> = [];
  let sourceDamage = false;
  const domains = domainsFor(p.kind);
  for (const domain of domains.filter((d) => d !== 'damage')) {
    const reason =
      domain === 'vulnerability'
        ? 'S01/S02 have no canonical disaster-event binding and complete historical aggregate/identity contract; current-only values are not backdated'
        : 'Ungated operational source/historical contract unavailable; no S03–S07 implementation triggered';
    manifest.dependencies.push({ domain, reason });
    manifest.metrics.push({
      domain: domain as 'situation' | 'vulnerability' | 'evacuation' | 'relief',
      metric: `${domain}_source`,
      label: `${domain} source unavailable`,
      kind: 'Snapshot',
      unit: 'unavailable',
      validation: 'Unknown',
      value: null,
      known: 0,
      unknown: p.barangay_ids.length,
      coverage: [],
      qualification: reason,
    });
  }
  if (domains.includes('damage')) {
    let allowed = true;
    try {
      await sourceAccess(req, tx, p.office_ids);
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 403) allowed = false;
      else throw error;
    }
    sourceDamage = allowed;
    const rows = allowed
      ? await tx
          .repo(C.damageAssessments)
          .find({ where: { event_id: p.event_id }, in: { office_id: p.office_ids, barangay_id: p.barangay_ids }, limit: 28 })
      : [];
    if (rows.length > 27)
      throw new AppError(409, 'REPORT_SOURCE_LIMIT', 'There are too many assessments for one report. Narrow the report.');
    const selected = new Map<string, { row: DamageRow; validation: 'Validated' | 'Preliminary'; qualification: string }>();
    for (const row of rows) {
      let chosen = row;
      let historyId: string | null = null;
      let recorded = row.updated_at;
      let validation: 'Validated' | 'Preliminary' = 'Preliminary';
      let qualification: string;
      if (p.cutoff) {
        const known = await tx.repo(C.damageHistory).find({
          where: { assessment_id: row.id },
          range: { field: 'recorded_at', lt: new Date(Date.parse(cutoff) + 1).toISOString() },
          limit: 101,
        });
        // Never pick a plausible head from a truncated history or backfill current values.
        if (known.length > 100) {
          manifest.dependencies.push({
            domain: 'damage',
            reason: 'Assessment history exceeds100 known revisions; historical value unavailable',
          });
          continue;
        }
        const max = Math.max(...known.map((h) => h.snapshot.version));
        const candidates = known.filter((h) => h.snapshot.version === max);
        if (!candidates.length) continue;
        if (new Set(candidates.map((h) => hash(h.snapshot))).size !== 1) {
          manifest.dependencies.push({ domain: 'damage', reason: 'Ambiguous source revision; value withheld' });
          continue;
        }
        const latest = candidates[0]!;
        chosen = latest.snapshot;
        historyId = latest.id;
        recorded = latest.recorded_at;
        qualification =
          'Historical recorded values only; complete canonical identity/evidence currentness at past cutoff cannot be proven. Never classified current validated';
        manifest.dependencies.push({
          domain: 'damage',
          reason: 'Historical currentness unavailable; recorded observations remain Preliminary',
        });
      } else {
        const current = await bundle(req, tx, row);
        if (current.validation_current) {
          validation = 'Validated';
          qualification = 'Current atomic S08 validation and source/byte eligibility verified at generation';
        } else qualification = current.currentness_reasons.join(';');
      }
      if (!chosen.data.observed_at || chosen.data.observed_at > p.through) continue;
      const key = chosen.barangay_id;
      if (selected.has(key)) {
        selected.delete(key);
        manifest.dependencies.push({ domain: 'damage', reason: 'Ambiguous canonical barangay source; values withheld' });
        continue;
      }
      selected.set(key, { row: chosen, validation, qualification });
      const ref = hash({ source: 'S08', id: chosen.id, revision: chosen.version });
      manifest.provenance.push({
        ref,
        source: 'S08',
        revision: chosen.version,
        content_revision: chosen.content_revision,
        observed_at: chosen.data.observed_at,
        recorded_at: recorded,
        recorded_status: chosen.status,
        digest: hash(chosen),
        barangay_id: chosen.barangay_id,
        office_id: chosen.office_id,
      });
      sourceLinks.push({ ref, assessment_id: chosen.id, history_id: historyId });
    }
    for (const [key, label, unit] of metricSpecs) {
      for (const validation of ['Validated', 'Preliminary', 'Unknown'] as const) {
        const group = [...selected.values()].filter((s) => s.validation === validation);
        const unknownIds = p.barangay_ids.filter((id) => !selected.has(id));
        if (validation === 'Unknown') {
          if (unknownIds.length)
            manifest.metrics.push({
              domain: 'damage',
              metric: key,
              label,
              kind: 'Snapshot',
              unit,
              validation,
              value: null,
              known: 0,
              unknown: unknownIds.length,
              coverage: [],
              qualification: allowed ? 'No eligible known observation; unknown is not zero' : 'Current source access unavailable',
            });
          continue;
        }
        if (!group.length) continue;
        const values = group.map((s) =>
          unit === 'PHP'
            ? s.row.data.categories.find((c) => c.kind === key)!.estimate_php
            : (s.row.data[key as 'families' | 'people' | 'houses_total' | 'houses_partial']?.toString() ?? null),
        );
        const known = values.filter((v): v is string => v !== null);
        const value = known.length
          ? unit === 'PHP'
            ? decimal(known.reduce((a, v) => a + cents(v), 0n))
            : known.reduce((a, v) => a + BigInt(v), 0n).toString()
          : null;
        manifest.metrics.push({
          domain: 'damage',
          metric: key,
          label,
          kind: 'Snapshot',
          unit,
          validation,
          value,
          known: known.length,
          unknown: values.length - known.length,
          coverage: group.map((s) => s.row.barangay_id).sort(),
          qualification:
            [...new Set(group.map((s) => s.qualification))].join(';') +
            '; reported totals may overlap; no combined economic-loss or deduplicated population claim',
        });
      }
    }
    // Live test S7-DATA-2 (25 Dec 2026): the "Damage & needs" report for the RDANA left out the needs (the validated
    // drinking water need of 26 appeared nowhere). The needs on the chosen assessments, one figure per need and unit:
    // only the same words (any case or spacing) in the same unit add up; a need with no quantity counts as unknown.
    for (const validation of ['Validated', 'Preliminary'] as const) {
      const needs = new Map<
        string,
        { words: string; unit: string; cents: bigint; known: number; unknown: number; coverage: Set<string> }
      >();
      for (const s of selected.values()) {
        if (s.validation !== validation) continue;
        for (const need of s.row.data.needs) {
          const words = need.description.trim().replace(/\s+/g, ' ');
          const key = `${words.toLowerCase()}|${need.unit}`;
          const g = needs.get(key) ?? { words, unit: need.unit, cents: 0n, known: 0, unknown: 0, coverage: new Set<string>() };
          if (need.quantity === null) g.unknown++;
          else {
            g.cents += cents(need.quantity);
            g.known++;
          }
          g.coverage.add(s.row.barangay_id);
          needs.set(key, g);
        }
      }
      for (const [, g] of [...needs].sort(([a], [b]) => a.localeCompare(b)))
        manifest.metrics.push({
          domain: 'damage',
          metric: `need:${g.words.toLowerCase()}`,
          label: `Need: ${g.words}`,
          kind: 'Snapshot',
          unit: g.unit,
          validation,
          value: g.known ? decimal(g.cents).replace(/\.00$/, '') : null,
          known: g.known,
          unknown: g.unknown,
          coverage: [...g.coverage].sort(),
          qualification:
            'Needs stated on the damage assessments; the same need in the same unit is added up; not checked against relief given',
        });
    }
    manifest.dependencies.push({
      domain: 'damage',
      reason:
        'Flow counts, historical canonical population deduplication and combined economic loss are unavailable; needs add up only for the same need in the same unit; no invented aggregate',
    });
  }
  const history = await tx.repo(C.improvementHistory).find({
    where: { event_id: p.event_id },
    in: { office_id: p.office_ids, barangay_id: p.barangay_ids },
    range: { field: 'recorded_at', lt: new Date(Date.parse(cutoff) + 1).toISOString() },
    limit: 1001,
  });
  if (history.length > 1000)
    throw new AppError(409, 'REPORT_IMPROVEMENT_LIMIT', 'At most1000 scoped improvement revisions may be frozen; narrow scope');
  const latest = new Map<string, (typeof history)[number]>();
  for (const h of history) {
    if (h.recorded_at > cutoff) continue;
    const old = latest.get(h.improvement_id);
    if (!old || h.snapshot.version > old.snapshot.version) latest.set(h.improvement_id, h);
  }
  for (const { snapshot: s } of latest.values()) {
    if (s.plan.observed_at < p.from || s.plan.observed_at > p.through) continue;
    manifest.improvements.push({
      id: s.id,
      version: s.version,
      stage: s.stage,
      barangay_id: s.barangay_id,
      office_id: s.office_id,
      due: s.plan.due,
      evidence_recorded: !!s.plan.evidence,
      owner_recorded: !!s.plan.owner_role_id,
      measure_recorded: !!s.plan.success_measure,
    });
  }
  manifest.improvements.sort((a, b) => a.id.localeCompare(b.id));
  // Parsing is an explicit allowlist: no raw private source or working-plan properties survive.
  return { manifest: LegacyManifest.parse(manifest), sourceLinks, sourceDamage };
}

/** Names for the ids a saved report holds, so the spreadsheet reads in words. */
export type ReportNames = { offices: Map<string, string>; barangays: Map<string, string> };
const KIND_WORDS: Record<string, string> = {
  executive: 'Executive',
  situation: 'Situation',
  vulnerability: 'Vulnerability and preparedness',
  evacuation: 'Evacuation and relief',
  damage: 'Damage and needs',
  afteraction: 'After-action',
};
/** The part of the system a figure or gap belongs to. */
const DOMAIN_WORDS: Record<string, string> = { ...KIND_WORDS, evacuation: 'Evacuation', relief: 'Relief' };
const SOURCE_WORDS: Record<string, string> = {
  S08: 'Damage assessment',
  command: 'Incidents and response',
  household_support: 'Household support needs',
  preparedness: 'Barangay preparedness',
  centre_readiness: 'Evacuation centers',
  relief_inventory: 'Relief stock',
};
/** Notes saved inside a locked report, in plain words. A saved report never changes, so they are put into words when read. */
const NOTE_WORDS: [RegExp, string][] = [
  [/implementation triggered|canonical disaster-event binding/, 'No data yet from this part of the system for this disaster.'],
  [/Current atomic S08 validation/, 'From validated assessments. Families reported by more than one source may be counted twice.'],
  [/current_revision_not_validated/, 'From assessments not validated yet. Families reported by more than one source may be counted twice.'],
  [/No eligible known observation/, 'No report for these barangays in this period. This does not mean zero.'],
  [
    /Historical recorded values only|Historical currentness unavailable/,
    'As recorded at the cut-off time. Not checked against later changes.',
  ],
  [/Current source access unavailable/, 'Your access does not include these records.'],
  [
    /^Flow counts, historical/,
    'Totals add up what each barangay reported. People are not matched between reports, and losses are not added together. A need adds up only with the same need in the same unit.',
  ],
  [/^Ambiguous/, 'The saved records disagree, so this figure is left out.'],
  [
    /^Needs stated on the damage assessments/,
    'The needs written on the damage reports. The same need in the same unit is added up. Not checked against relief given.',
  ],
  [
    /^Current scoped records at generation/,
    'Current records for the chosen area when the report was made. They are not tied to this disaster.',
  ],
];
const plain = (v: string) => {
  const t = v.replace(/_/g, ' ').trim();
  return t ? t[0]!.toUpperCase() + t.slice(1) : t;
};
export const reportNote = (v: string) => NOTE_WORDS.find(([match]) => match.test(v))?.[1] ?? plain(v);
/** Philippine time, in the spreadsheets' one format. */
const when = (v: string | null | undefined) => (v ? cellDateTime(v) : 'Not recorded');
const formulaLike = (value: string) => {
  let index = 0;
  while (index < value.length && (value.charCodeAt(index) <= 32 || /\s/.test(value[index]!))) index++;
  return /^[=+\-@]/.test(value.slice(index));
};

/**
 * A saved report's download. JSON is the locked report as stored. The spreadsheet is for people (owner, 16 Dec 2026): office
 * and barangay names, Philippine time and plain notes, with the report's id and check code at the end.
 */
export function exportBytes(row: DisasterReportRow, format: 'json' | 'csv' | 'xlsx', names?: ReportNames) {
  if (format === 'xlsx') return exportWorkbook(row, names);
  const safe = reportDto(row);
  if (format === 'json') return Buffer.from(JSON.stringify(safe, null, 2) + '\n');
  const m = safe.manifest;
  const office = (id: string) => names?.offices.get(id) ?? 'Office no longer listed';
  const barangay = (id: string) => names?.barangays.get(id) ?? 'Barangay no longer listed';
  const list = (ids: readonly string[] | null | undefined, name: (id: string) => string) => (ids ?? []).map(name).sort().join('; ');
  const current = m.schema_version === 'S09-2';
  const lines: unknown[][] = [
    ['Disaster', m.event_name],
    ['Period starts', when(m.params.from)],
    ['Period ends', when(m.params.through)],
    ['Figures as of', when(m.effective_cutoff)],
    ['Offices', list(m.params.office_ids, office)],
    ['Barangays', list(m.params.barangay_ids, barangay)],
    ['Times', 'Philippine time'],
  ];
  if (current) lines.push(['Note', reportNote('Current scoped records at generation')]);
  lines.push([], ['Figure', 'Status', 'Value', 'Unit', 'Barangays with data', 'Records with no data', 'Note']);
  for (const v of m.metrics) {
    // A part of the system with no data is said once, under "No data yet", not as a figure.
    if (v.metric.endsWith('_source') && v.unit === 'unavailable') continue;
    lines.push([
      plain(v.label),
      v.validation === 'Unknown' ? 'No data' : v.validation,
      v.value ?? 'No data',
      v.unit === 'persons' ? 'people' : v.unit,
      list(v.coverage, barangay),
      v.unknown,
      reportNote(v.qualification),
    ]);
  }
  if (m.schema_version === 'S09-2') {
    lines.push([], ['Source', 'Status', 'Checked', 'Offices', 'Barangays', 'Records with data', 'Records with no data', 'Notes']);
    for (const v of m.current_sources)
      lines.push([
        SOURCE_WORDS[v.source] ?? plain(v.source),
        plain(v.status),
        when(v.checked_at),
        list(v.office_ids, office),
        list(v.barangay_ids, barangay),
        v.known_records,
        v.unknown_records,
        v.reasons.map(reportNote).join('; '),
      ]);
  } else {
    if (m.provenance.length) {
      lines.push([], ['Source', 'Barangay', 'Office', 'Status', 'Observed', 'Recorded']);
      for (const v of m.provenance)
        lines.push([
          SOURCE_WORDS[v.source] ?? plain(v.source),
          barangay(v.barangay_id),
          office(v.office_id),
          plain(v.recorded_status),
          when(v.observed_at),
          when(v.recorded_at),
        ]);
    }
    if (m.improvements.length) {
      const yes = (v: boolean) => (v ? 'Yes' : 'No');
      lines.push([], ['Improvement in', 'Office', 'Stage', 'Due', 'Evidence recorded', 'Owner recorded', 'Measure recorded']);
      for (const v of m.improvements)
        lines.push([
          barangay(v.barangay_id),
          office(v.office_id),
          plain(v.stage),
          v.due,
          yes(v.evidence_recorded),
          yes(v.owner_recorded),
          yes(v.measure_recorded),
        ]);
    }
  }
  if (m.dependencies.length) {
    lines.push([], ['No data yet', 'Why']);
    for (const v of m.dependencies) lines.push([DOMAIN_WORDS[v.domain] ?? plain(v.domain), reportNote(v.reason)]);
  }
  lines.push([], ['Report ID', row.id], ['Report check code', row.manifest_sha256]);
  const guarded = lines.map((line) => line.map((value) => (typeof value === 'string' && formulaLike(value) ? `'${value}` : value)));
  return Buffer.from(toCsv(['Report', KIND_WORDS[m.kind] ?? plain(m.kind)], guarded));
}

export function compare(a: DisasterReportRow, b: DisasterReportRow) {
  const x = a.manifest,
    y = b.manifest;
  const compatible =
    x.schema_version === y.schema_version &&
    x.kind === y.kind &&
    x.params.event_id === y.params.event_id &&
    x.scope_key === y.scope_key &&
    x.cutoff_mode === y.cutoff_mode &&
    Date.parse(x.params.through) - Date.parse(x.params.from) === Date.parse(y.params.through) - Date.parse(y.params.from);
  if (!compatible) return { compatible: false, reason: 'Template/event/full scope/period duration/cutoff mode differ', rows: [] };
  return {
    compatible: true,
    reason: 'Matched structural parameters; individual unknown/coverage/status/unit differences are withheld',
    rows: x.metrics.map((now) => {
      const old = y.metrics.find(
        (v) =>
          v.domain === now.domain &&
          v.metric === now.metric &&
          v.unit === now.unit &&
          v.kind === now.kind &&
          v.validation === now.validation &&
          v.qualification === now.qualification &&
          hash('dimensions' in v ? v.dimensions : null) === hash('dimensions' in now ? now.dimensions : null),
      );
      const valid =
        old &&
        now.value !== null &&
        old.value !== null &&
        now.unknown === 0 &&
        old.unknown === 0 &&
        now.coverage.length === x.params.barangay_ids.length &&
        old.coverage.length === y.params.barangay_ids.length &&
        hash(now.coverage) === hash(old.coverage);
      const precision =
        'dimensions' in now && now.dimensions && ['on_hand', 'reserved', 'quarantined', 'ledger_unheld'].includes(now.metric)
          ? now.dimensions.precision
          : null;
      const scaled = (v: string, p: number) => {
        const [whole, fraction = ''] = v.split('.');
        return BigInt(whole!) * 10n ** BigInt(p) + BigInt(fraction.padEnd(p, '0'));
      };
      const difference = valid && precision !== null ? scaled(now.value!, precision) - scaled(old.value!, precision) : null;
      const delta = valid
        ? precision !== null
          ? `${difference! < 0n ? '-' : ''}${(difference! < 0n ? -difference! : difference!) / 10n ** BigInt(precision)}${precision ? '.' + String((difference! < 0n ? -difference! : difference!) % 10n ** BigInt(precision)).padStart(precision, '0') : ''}`
          : now.unit === 'PHP'
            ? decimal(cents(now.value!) - cents(old.value!))
            : (BigInt(now.value!) - BigInt(old.value!)).toString()
        : null;
      return { metric: now.metric, unit: now.unit, validation: now.validation, current: now.value, previous: old?.value ?? null, delta };
    }),
  };
}

/** The same report as a workbook (owner, 18 Dec 2026): Figures, Sources, No data yet and About, in the portal's greens. */
export function exportWorkbook(row: DisasterReportRow, names?: ReportNames) {
  const m = reportDto(row).manifest;
  const office = (id: string) => names?.offices.get(id) ?? 'Office no longer listed';
  const barangay = (id: string) => names?.barangays.get(id) ?? 'Barangay no longer listed';
  const list = (ids: readonly string[] | null | undefined, name: (id: string) => string) => (ids ?? []).map(name).sort().join('; ');
  const muted = (value: string): Toned => ({ value, tone: 'muted' });
  const at = (v: string | null | undefined): Cell | Toned => (v ? { datetime: v } : muted('Not recorded'));
  const TONE: Record<string, 'good' | 'soft' | 'muted'> = {
    Validated: 'good',
    Preliminary: 'soft',
    Submitted: 'soft',
    'No data': 'muted',
    Draft: 'muted',
  };
  const toned = (v: string | number): Cell | Toned => (typeof v === 'string' && TONE[v] ? { value: v, tone: TONE[v] } : v);
  const safeText = (v: Cell | Toned): Cell | Toned => (typeof v === 'string' && formulaLike(v) ? `'${v}` : v);
  const kind = KIND_WORDS[m.kind] ?? plain(m.kind);
  const title = `${kind}: ${m.event_name}`;
  const all = (m.params.barangay_ids ?? []).length;
  const meta = [
    `Period ${when(m.params.from)} to ${when(m.params.through)}, Philippine time. Figures as of ${when(m.effective_cutoff)}.`,
    `${(m.params.office_ids ?? []).length === 1 ? 'Office' : 'Offices'}: ${list(m.params.office_ids, office)}. Barangays: ${all === 27 ? 'all 27' : list(m.params.barangay_ids, barangay)}.`,
  ];
  const footer = `${title} · Report ID ${row.id}`;
  const metrics = m.metrics.filter((v) => !(v.metric.endsWith('_source') && v.unit === 'unavailable'));
  let g = -1,
    last = '';
  const sheets: Table[] = [
    {
      sheet: 'Figures',
      title,
      meta,
      footer,
      columns: [
        { header: 'Figure', width: 28 },
        { header: 'Status', width: 13 },
        { header: 'Value', width: 12 },
        { header: 'Unit', width: 10 },
        { header: 'Barangays with data', width: 22 },
        { header: 'Records with no data', width: 12 },
        { header: 'Note', width: 62 },
      ],
      band: metrics.map((v) => (v.label !== last ? ((last = v.label), ++g) : g) % 2 === 1),
      rows: metrics.map((v) =>
        [
          plain(v.label),
          toned(v.validation === 'Unknown' ? 'No data' : v.validation),
          v.value === null || v.value === undefined
            ? muted('No data')
            : Number.isFinite(Number(v.value))
              ? Number(v.value)
              : String(v.value),
          v.unit === 'persons' ? 'people' : v.unit,
          list(v.coverage, barangay) || muted('None'),
          v.unknown,
          reportNote(v.qualification),
        ].map(safeText),
      ),
    },
  ];
  if (m.schema_version === 'S09-2') {
    if (m.current_sources.length)
      sheets.push({
        sheet: 'Sources',
        title,
        meta,
        footer,
        columns: [
          { header: 'Source', width: 20 },
          { header: 'Status', width: 12 },
          { header: 'Checked', width: 17 },
          { header: 'Offices', width: 36 },
          { header: 'Barangays', width: 30 },
          { header: 'Records with data', width: 12 },
          { header: 'Records with no data', width: 12 },
          { header: 'Notes', width: 50 },
        ],
        rows: m.current_sources.map((v) =>
          [
            SOURCE_WORDS[v.source] ?? plain(v.source),
            toned(plain(v.status)),
            at(v.checked_at),
            list(v.office_ids, office),
            list(v.barangay_ids, barangay),
            v.known_records,
            v.unknown_records,
            v.reasons.map(reportNote).join('; '),
          ].map(safeText),
        ),
      });
  } else {
    if (m.provenance.length)
      sheets.push({
        sheet: 'Sources',
        title,
        meta,
        footer,
        columns: [
          { header: 'Source', width: 20 },
          { header: 'Barangay', width: 16 },
          { header: 'Office', width: 44 },
          { header: 'Status', width: 12 },
          { header: 'Observed', width: 17 },
          { header: 'Recorded', width: 17 },
        ],
        rows: m.provenance.map((v) =>
          [
            SOURCE_WORDS[v.source] ?? plain(v.source),
            barangay(v.barangay_id),
            office(v.office_id),
            toned(plain(v.recorded_status)),
            at(v.observed_at),
            at(v.recorded_at),
          ].map(safeText),
        ),
      });
    if (m.improvements.length)
      sheets.push({
        sheet: 'Improvements',
        title,
        meta,
        footer,
        columns: [
          { header: 'Improvement in', width: 18 },
          { header: 'Office', width: 40 },
          { header: 'Stage', width: 14 },
          { header: 'Due', width: 12 },
          { header: 'Evidence recorded', width: 12 },
          { header: 'Owner recorded', width: 12 },
          { header: 'Measure recorded', width: 12 },
        ],
        rows: m.improvements.map((v) => [
          barangay(v.barangay_id),
          office(v.office_id),
          plain(v.stage),
          v.due ? { date: v.due } : '',
          v.evidence_recorded ? 'Yes' : 'No',
          v.owner_recorded ? 'Yes' : 'No',
          v.measure_recorded ? 'Yes' : 'No',
        ]),
      });
  }
  if (m.dependencies.length)
    sheets.push({
      sheet: 'No data yet',
      title,
      meta,
      footer,
      columns: [
        { header: 'Part', width: 22 },
        { header: 'Why', width: 90 },
      ],
      rows: m.dependencies.map((v) => [DOMAIN_WORDS[v.domain] ?? plain(v.domain), reportNote(v.reason)]),
    });
  sheets.push({
    sheet: 'About this report',
    title,
    meta: [],
    footer,
    columns: [
      { header: 'Item', width: 20 },
      { header: 'Value', width: 100 },
    ],
    rows: [
      ['Report', kind],
      ['Disaster', m.event_name],
      ['Period starts', at(m.params.from)],
      ['Period ends', at(m.params.through)],
      ['Figures as of', at(m.effective_cutoff)],
      ['Offices', list(m.params.office_ids, office)],
      ['Barangays', list(m.params.barangay_ids, barangay)],
      ['Times', 'Philippine time'],
      ['Report ID', row.id],
      ['Report check code', row.manifest_sha256],
    ].map((r) => r.map(safeText)),
  });
  return xlsxBook(sheets);
}
