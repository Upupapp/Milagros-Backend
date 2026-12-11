import type { FastifyRequest } from 'fastify';
import { C, type DamageRow, type DisasterReportRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { manilaDate } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { bundle, hash } from '../damage/service.ts';
import { toCsv } from '../reports/service.ts';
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
export function validPeriod(req: FastifyRequest, p: ParamsType) {
  const now = req.server.deps.clock.now().toISOString();
  if (
    p.from > p.through ||
    p.through > (p.cutoff ?? now) ||
    (p.cutoff && p.cutoff > now) ||
    Date.parse(p.through) - Date.parse(p.from) > 366 * 86400000
  )
    throw new AppError(400, 'INVALID_REPORT_PERIOD', 'Use inclusive start ≤ end ≤ cutoff ≤ now, spanning at most366 days');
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
    throw new AppError(400, 'INVALID_REPORT_PERIOD', 'The period ends before the event started. Check the dates.');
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
    manifest.dependencies.push({
      domain: 'damage',
      reason:
        'Flow counts, historical canonical population deduplication, needs-unit totals and combined economic loss are unavailable; no invented aggregate',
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

export function exportBytes(row: DisasterReportRow, format: 'json' | 'csv') {
  const safe = reportDto(row);
  if (format === 'json') return Buffer.from(JSON.stringify(safe, null, 2) + '\n');
  const m = safe.manifest;
  if (m.schema_version === 'S09-2') {
    const lines: unknown[][] = [
      ['schema', m.schema_version],
      ['report_id', row.id],
      ['manifest_sha256', row.manifest_sha256],
      ['source_basis', m.source_basis],
      ['event_role', m.event_role],
      ['period_application', m.period_application],
      [
        'qualification',
        'Current scoped records at generation. Selected event is report context; these records are not attributed to that disaster.',
      ],
      ['params', JSON.stringify(m.params)],
      ['event_name', m.event_name],
      ['generated_at', m.generated_at],
      ['effective_cutoff', m.effective_cutoff],
      ['scope_key', m.scope_key],
      ['display_timezone', m.display_timezone],
      ['interval_semantics', m.interval_semantics],
    ];
    lines.push([
      'source',
      'status',
      'checked_at',
      'scope_basis',
      'office_application',
      'office_ids',
      'barangay_ids',
      'complete',
      'known_records',
      'unknown_records',
      'reasons',
      'oldest_updated_at',
      'newest_updated_at',
      'earliest_expires_at',
      'provenance_ref',
      'source_digest',
    ]);
    for (const s of m.current_sources)
      lines.push([
        s.source,
        s.status,
        s.checked_at,
        s.scope_basis,
        s.office_application,
        s.office_ids,
        s.barangay_ids,
        s.complete,
        s.known_records,
        s.unknown_records,
        s.reasons,
        s.oldest_updated_at,
        s.newest_updated_at,
        s.earliest_expires_at,
        s.provenance_ref,
        s.source_digest,
      ]);
    lines.push([
      'source',
      'domain',
      'metric',
      'label',
      'kind',
      'unit',
      'validation',
      'value',
      'known',
      'unknown',
      'coverage',
      'qualification',
      'dimensions',
    ]);
    for (const v of m.metrics)
      lines.push([
        v.source,
        v.domain,
        v.metric,
        v.label,
        v.kind,
        v.unit,
        v.validation,
        v.value,
        v.known,
        v.unknown,
        v.coverage,
        v.qualification,
        v.dimensions,
      ]);
    lines.push([
      'ref',
      'source',
      'checked_at',
      'digest',
      'record_count',
      'oldest_updated_at',
      'newest_updated_at',
      'office_ids',
      'barangay_ids',
      'inspection',
    ]);
    for (const v of m.provenance)
      lines.push([
        v.ref,
        v.source,
        v.checked_at,
        v.digest,
        v.record_count,
        v.oldest_updated_at,
        v.newest_updated_at,
        v.office_ids,
        v.barangay_ids,
        v.inspection,
      ]);
    lines.push(['unavailable_domain', 'reason']);
    for (const d of m.dependencies) lines.push([d.domain, d.reason]);
    return Buffer.from(
      toCsv(
        ['record', 'value'],
        lines.map((line) => line.map((v) => (typeof v === 'string' && /^\s*[=+\-@]/.test(v) ? "'" + v : v))),
      ),
    );
  }
  const lines: unknown[][] = [
    ['schema', m.schema_version],
    ['report_id', row.id],
    ['manifest_sha256', row.manifest_sha256],
    ['event_id', m.params.event_id],
    ['event_name', m.event_name],
    ['kind', m.kind],
    ['from', m.params.from],
    ['through', m.params.through],
    ['knowledge_cutoff', m.effective_cutoff],
    ['cutoff_mode', m.cutoff_mode],
    ['scope_key', m.scope_key],
    ['office_ids', m.params.office_ids.join('|')],
    ['barangay_ids', m.params.barangay_ids.join('|')],
    ['generated_at', m.generated_at],
  ];
  lines.push(['domain', 'metric', 'label', 'kind', 'unit', 'validation', 'value', 'known', 'unknown', 'coverage', 'qualification']);
  for (const v of m.metrics)
    lines.push([
      v.domain,
      v.metric,
      v.label,
      v.kind,
      v.unit,
      v.validation,
      v.value,
      v.known,
      v.unknown,
      v.coverage.join('|'),
      v.qualification,
    ]);
  lines.push([
    'provenance_ref',
    'source',
    'revision',
    'content_revision',
    'observed_at',
    'recorded_at',
    'recorded_status',
    'digest',
    'barangay_id',
    'office_id',
  ]);
  for (const v of m.provenance)
    lines.push([
      v.ref,
      v.source,
      v.revision,
      v.content_revision,
      v.observed_at,
      v.recorded_at,
      v.recorded_status,
      v.digest,
      v.barangay_id,
      v.office_id,
    ]);
  lines.push([
    'improvement_id',
    'version',
    'stage',
    'barangay_id',
    'office_id',
    'due',
    'evidence_recorded',
    'owner_recorded',
    'measure_recorded',
  ]);
  for (const v of m.improvements)
    lines.push([v.id, v.version, v.stage, v.barangay_id, v.office_id, v.due, v.evidence_recorded, v.owner_recorded, v.measure_recorded]);
  lines.push(['unavailable_domain', 'reason']);
  for (const v of m.dependencies) lines.push([v.domain, v.reason]);
  lines.push(['display_timezone', m.display_timezone], ['interval_semantics', m.interval_semantics]);
  const formulaLike = (value: string) => {
    let index = 0;
    while (index < value.length && (value.charCodeAt(index) <= 32 || /\s/.test(value[index]!))) index++;
    return /^[=+\-@]/.test(value.slice(index));
  };
  const guarded = lines.map((line) => line.map((value) => (typeof value === 'string' && formulaLike(value) ? `'${value}` : value)));
  return Buffer.from(toCsv(['record', 'value'], guarded));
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
