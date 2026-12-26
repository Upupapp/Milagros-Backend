import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { pageAfterId } from '../../lib/pagination.ts';
import { bodyHash, effectiveStage, reviewOpen } from '../relief-intake/service.ts';
import { markNoChange } from '../audit/no-change.ts';
import { appendAudit } from '../audit/audit.ts';
import { atoms, positive, sameUnit } from '../relief/quantity.ts';
import { authority, stableId, bounded } from './authority.ts';
import { program } from '../relief-rules/service.ts';
import { assertInScope } from '../access/service.ts';
import * as S from './schemas.ts';
import { assertWithin } from '../../lib/row-limits.ts';

type Authority = Awaited<ReturnType<typeof authority>>;
const conflict = (ok: boolean) => {
  if (!ok) throw new AppError(409, 'COVERAGE_CHANGED', 'Refresh the current identity, scope, sources and versions');
};
const capability = (allowed: boolean) => ({
  allowed,
  reasons: allowed
    ? []
    : [{ code: 'COVERAGE_WRITE_UNAVAILABLE', detail: 'Current Under review stage and complete normal source authority required' }],
});
const correctable = new Set(['COVERAGE_UNIT_CHANGED', 'COVERAGE_FACT_SOURCE_CHANGED', 'COVERAGE_DUPLICATE_UNRESOLVED']);
export function page(a: Authority, kind: 'sources' | 'entries', limit = 10, cursor?: string) {
  const rows =
    kind === 'sources'
      ? a.sources.map((s) => ({ ...s, id: s.source_id, status: a.review && s.status === 'unreviewed' ? ('available' as const) : s.status }))
      : a.entries;
  const prefix = bodyHash({ actor: a.p.actor, scope: a.scope, generation: a.generation, kind }) + ':';
  if (cursor) {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    if (/^[a-f0-9]{64}:[a-f0-9-]{36}$/.test(raw) && !raw.startsWith(prefix))
      throw new AppError(409, 'COVERAGE_CURSOR_CHANGED', 'Refresh the current register before continuing pagination');
  }
  const result = pageAfterId<{ id: string }>(rows, cursor, limit, prefix);
  return {
    items: result.items.map((r) => (kind === 'sources' ? S.Source.parse(r) : S.Entry.parse(r))),
    next_cursor: result.next_cursor,
    complete_page: true as const,
    server_time: a.server_time,
  };
}
export function context(a: Authority) {
  const at = new Date(a.server_time),
    open = reviewOpen(a.d.row, at),
    available = open && !a.gaps.some((g) => g.resolution !== 'review_source'),
    correction = open && !a.gaps.some((g) => g.resolution !== 'review_source' && !correctable.has(g.code));
  const reconciliation = a.gaps.some((g) => g.code === 'ASSISTANCE_RECONCILIATION_REQUIRED'),
    reviewCapability = reconciliation
      ? {
          allowed: false,
          reasons: [
            {
              code: 'ASSISTANCE_RECONCILIATION_REQUIRED',
              detail:
                'Record the evidenced quantity/unit (0 when it was none of this item) through a reviewed register linked to each actual S06 assistance reference before reviewing the inventory',
            },
          ],
        }
      : capability(available);
  return S.Context.parse({
    contract: S.COVERAGE,
    actor: a.p.actor,
    intake_id: a.d.row.id,
    intake_version: a.d.row.version,
    intake_stage: effectiveStage(a.d.row, at),
    operation_version: a.op.version,
    applicable_assignment: a.p.assignment,
    scope: a.scope,
    generation: a.generation,
    source_inventory_hash: a.source_inventory_hash,
    source_count: a.sources.length,
    entry_count: a.entries.length,
    status: a.gaps.length ? 'needs_verification' : 'current',
    gaps: a.gaps,
    gaps_complete: true,
    sources: page(a, 'sources'),
    entries: page(a, 'entries'),
    review: a.review,
    capabilities: { add_entry: capability(available), correct_entry: capability(correction), review: reviewCapability },
    server_time: a.server_time,
  });
}
export async function coverageContext(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  return context(await authority(req, tx, id));
}
export async function assertCommandScope(
  req: FastifyRequest,
  tx: RepositoryFactory,
  authorization: { program_key: string; barangay_id: string; office_id: string; centre_ids: string[] },
) {
  await program(req, tx, authorization.program_key, 'relief', true);
  assertInScope(req.staffCtx!.person, 'sakuna', (await tx.repo(C.barangays).require(authorization.barangay_id)).name);
  const acl = await tx.repo(C.reliefAccess).findOne({ person_id: req.staffCtx!.person.id });
  if (!acl?.office_ids.includes(authorization.office_id))
    throw new AppError(403, 'COVERAGE_HISTORICAL_OFFICE_SCOPE', 'Current explicit historical office access required');
  bounded(authorization.centre_ids.length);
  for (const centreId of authorization.centre_ids) {
    const centre = await tx.repo(C.evacuationCentres).require(centreId);
    assertInScope(req.staffCtx!.person, 'sakuna', centre.barangay);
    const histories = await tx.repo(C.centreHistory).find({ where: { centre_id: centreId }, limit: 501 });
    bounded(histories.length);
    for (const h of histories) assertInScope(req.staffCtx!.person, 'sakuna', h.snapshot.barangay);
  }
}
export async function command(
  req: FastifyRequest,
  tx: RepositoryFactory,
  a: Authority,
  b: { client_uuid: string },
  namespace: string,
  kind: string,
  targetEntryId?: string,
) {
  const actor = a.p.actor,
    digest = bodyHash({ namespace, kind, intake_id: a.d.row.id, target_entry_id: targetEntryId ?? null, body: req.intakeBodyHash, actor }),
    prior = await tx.repo(C.reliefCoverageCommands).findOne({ actor_user_id: actor.user_id, client_uuid: b.client_uuid });
  if (
    (await tx.repo(C.reliefPhysicalCommands).findOne({ actor_user_id: actor.user_id, client_uuid: b.client_uuid })) ||
    (await tx.repo(C.reliefRuleCommands).findOne({ actor_user_id: actor.user_id, client_uuid: b.client_uuid })) ||
    (await tx.repo(C.reliefIntakeCommands).findOne({ actor_user_id: actor.user_id, client_uuid: b.client_uuid })) ||
    (await tx.repo(C.reliefCommands).findOne({ actor_user_id: actor.user_id, client_uuid: b.client_uuid }))
  )
    throw new AppError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'This request was already used for a different relief action. Start again from the page.',
    );
  if (prior && (prior.digest !== digest || prior.acting_person_id !== actor.person_id))
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a different action. Start again from the page.');
  if (prior) {
    await assertCommandScope(req, tx, prior.authorization);
    markNoChange(req);
  }
  return { digest, prior };
}
export async function remember(
  req: FastifyRequest,
  tx: RepositoryFactory,
  a: Authority,
  b: { client_uuid: string },
  namespace: string,
  kind: string,
  digest: string,
  original: z.infer<typeof S.Original> | z.infer<typeof S.DecisionOriginal>,
) {
  await tx.repo(C.reliefCoverageCommands).insert({
    actor_user_id: a.p.actor.user_id,
    acting_person_id: a.p.actor.person_id,
    client_uuid: b.client_uuid,
    namespace,
    kind,
    intake_id: a.d.row.id,
    digest,
    authorization: {
      program_key: a.op.mapping.program.key,
      barangay_id: a.d.identity.barangay_id,
      office_id: a.p.officeRow.id,
      centre_ids: [...new Set(a.sources.flatMap((s) => (s.centre ? [s.centre.id] : [])))].sort(),
    },
    original,
  });
  await appendAudit(tx, req, { action: 'relief_coverage.' + kind, entity: 'relief_operation', entity_id: a.op.id, after: original });
}
function checkEvidence(a: Authority, source: z.infer<typeof S.SourceRef>, effective_at: string, occurred_at?: string) {
  const s = a.sources.find((s) => s.source_id === source.source_id && s.source_version === source.source_version);
  if (!s || s.status === 'unavailable') throw new AppError(409, 'COVERAGE_SOURCE_UNAVAILABLE', 'Current referenced normal source required');
  const effective = Date.parse(effective_at),
    occurred = occurred_at === undefined ? null : Date.parse(occurred_at);
  if (
    effective < Date.parse(s.interval.starts_at) ||
    effective > Date.parse(s.interval.ends_at) ||
    effective > Date.parse(a.server_time) ||
    (occurred !== null &&
      (occurred < Date.parse(a.scope.cycle.starts_at) ||
        occurred > Date.parse(a.scope.cycle.ends_at) ||
        occurred < Date.parse(s.interval.starts_at) ||
        occurred > Date.parse(s.interval.ends_at) ||
        occurred > Date.parse(a.server_time)))
  )
    throw new AppError(
      422,
      'COVERAGE_EVIDENCE_INTERVAL',
      'Explicit evidence and occurrence dates must belong to the source/cycle and cannot be future',
    );
  return s;
}
function checkFact(a: Authority, f: z.infer<typeof S.Fact>, oldAssistanceKey?: string) {
  if (a.claims.some((r) => r.id === f.external_record_key))
    throw new AppError(
      409,
      'COVERAGE_EXISTING_CLAIM',
      'The structured normal allocation is already counted; do not duplicate it as manual register evidence',
    );
  const record = a.assistanceRecords.find(
    (r) => r.id === f.external_record_key || r.assistance_key === (f.assistance_key ?? oldAssistanceKey),
  );
  if (record) {
    const entered = Date.parse(f.occurred_at),
      actual = Date.parse(record.occurred_at);
    if (entered !== actual && (entered % 1000 !== 0 || Math.floor(entered / 1000) !== Math.floor(actual / 1000)))
      throw new AppError(
        422,
        'COVERAGE_OPERATIONAL_OCCURRENCE',
        'Use the recorded occurrence exactly or at the available whole-second form precision',
      );
  }
  // Validate cycle/source membership using the actual operational event; preserve the explicitly entered
  // whole-second timestamp in the immutable fact/receipt so the approved client can verify its exact body.
  const s = checkEvidence(a, f.source, f.effective_at, record?.occurred_at ?? f.occurred_at);
  if (s.kind === 'authoritative_system')
    throw new AppError(
      422,
      'COVERAGE_FACT_SOURCE_REQUIRED',
      'Record reconciliation in a reviewed family/centre register; authoritative operational records are read-only',
    );
  conflict(sameUnit(f.unit, a.scope.item.unit));
  // R1 (25 Dec 2026): what a center recorded may be none of this item (clothes, medicine). Its record is then matched with 0,
  // which counts for nothing; a record typed from any other list says an amount.
  const amount = atoms(f.quantity, f.unit.precision);
  if (!record) positive(amount);
  return s;
}
export async function writeCoverage(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  kind: 'add_entry' | 'correct_entry' | 'review',
  b: z.infer<typeof S.Add> | z.infer<typeof S.Correct> | z.infer<typeof S.ReviewBody>,
  targetEntryId?: string,
) {
  const a = await authority(req, tx, id),
    cmd = await command(req, tx, a, b, S.COVERAGE, kind, targetEntryId);
  if (cmd.prior) return S.Outcome.parse({ original: cmd.prior.original, current: context(a) });
  if (!reviewOpen(a.d.row, new Date(a.server_time)))
    throw new AppError(409, 'COVERAGE_STAGE_REQUIRED', 'Coverage writes require Under review');
  conflict(
    b.expected_intake_version === a.d.row.version &&
      b.expected_operation_version === a.op.version &&
      b.scope_id === a.scope.id &&
      b.expected_scope_version === a.scope.version &&
      b.expected_identity_fingerprint === a.d.identity.fingerprint &&
      b.expected_generation === a.generation,
  );
  if (a.gaps.some((g) => g.resolution !== 'review_source' && !(kind === 'correct_entry' && correctable.has(g.code))))
    throw new AppError(
      409,
      'COVERAGE_AUTHORITY_UNAVAILABLE',
      'Coverage cannot be recorded or reviewed right now because the needed permissions are not in place. Ask an administrator.',
    );
  const scopeRecord =
    a.scopeRecord ??
    (await tx
      .repo(C.reliefCoverageScopes)
      .insert({ id: a.scope.id, scope_key: a.key, scope: a.scope, membership_keys: a.membershipKeys, generation_sequence: 0 }));
  await tx
    .repo(C.reliefCoverageScopes)
    .update(scopeRecord.id, { generation_sequence: scopeRecord.generation_sequence + 1 }, scopeRecord.version);
  let entry: z.infer<typeof S.Entry> | null = null,
    review: z.infer<typeof S.Review> | null = null;
  if (kind === 'review') {
    const body = S.ReviewBody.parse(b),
      refs = a.sources.map((s) => ({ source_id: s.source_id, source_version: s.source_version }));
    conflict(
      body.expected_source_inventory_hash === a.source_inventory_hash &&
        bodyHash([...body.reviewed_sources].sort((x, y) => x.source_id.localeCompare(y.source_id))) === bodyHash(refs),
    );
    const current = a.entries.filter((e) => e.state === 'current');
    if (
      current.some(
        (e) =>
          !a.sources.some((s) => s.source_id === e.provenance.source.source_id && s.source_version === e.provenance.source.source_version),
      )
    )
      throw new AppError(409, 'COVERAGE_FACT_SOURCE_CHANGED', 'Reconcile facts against the current source revision before review');
    if (
      body.result === 'confirmed_no_records' &&
      (current.length ||
        a.claims.some((r) => r.claim.state !== 'cancelled') ||
        a.sources.some((s) => s.kind === 'authoritative_system' && s.reference !== 'normal-local-S05-S06'))
    )
      throw new AppError(
        409,
        'COVERAGE_RECORDS_EXIST',
        'Recorded assistance or shared claims require reconciliation rather than a no-records assertion',
      );
    if (a.gaps.some((g) => g.code === 'ASSISTANCE_RECONCILIATION_REQUIRED'))
      throw new AppError(
        409,
        'COVERAGE_ASSISTANCE_UNRECONCILED',
        'Every recorded assistance source must be matched to the register first. Match them, then try again.',
      );
    const priorReviews = await tx.repo(C.reliefCoverageReviews).find({ where: { scope_id: a.scope.id }, limit: 501 });
    assertWithin(priorReviews.length, 500, 'coverage records', { message: 'Complete bounded review history required' });
    const reviewGeneration = (await authority(req, tx, id)).generation;
    review = S.Review.parse({
      id: req.server.deps.ids.uuid(),
      version: Math.max(0, ...priorReviews.map((r) => r.review.version)) + 1,
      generation: reviewGeneration,
      scope_id: a.scope.id,
      scope_version: a.scope.version,
      identity_fingerprint: a.d.identity.fingerprint,
      source_inventory_hash: a.source_inventory_hash,
      sources: refs,
      result: body.result,
      actor: a.p.actor,
      recorded_at: a.server_time,
    });
    await tx.repo(C.reliefCoverageReviews).insert({ id: review.id, scope_id: a.scope.id, reference: body.reference, review });
  } else {
    const old = targetEntryId ? a.entries.find((e) => e.id === targetEntryId && e.state === 'current') : undefined;
    const correction = kind === 'correct_entry' ? S.Correct.parse(b) : null;
    if (correction && (!old || old.version !== correction.expected_entry_version))
      throw new AppError(409, 'COVERAGE_ENTRY_CHANGED', 'Correct the current exact entry revision');
    const fact =
      kind === 'add_entry' ? S.Add.parse(b).fact : correction!.correction.kind === 'replace' ? correction!.correction.fact : null;
    let assistanceKey = old?.assistance_key ?? '';
    if (fact) {
      checkFact(a, fact, old?.assistance_key);
      const existing = fact.assistance_key
        ? a.entries.find((e) => e.assistance_key === fact.assistance_key && e.state === 'current')
        : undefined;
      if (fact.assistance_key && !existing) throw new AppError(422, 'COVERAGE_ASSISTANCE_KEY', 'Use a returned current assistance key');
      if (existing && old && existing.assistance_key !== old.assistance_key)
        throw new AppError(409, 'COVERAGE_CORRECTION_TARGET', 'A correction cannot move a fact to another assistance');
      assistanceKey =
        existing?.assistance_key ??
        old?.assistance_key ??
        stableId('assistance:' + a.scope.id + ':' + fact.source.source_id + ':' + fact.external_record_key);
      const recorded = a.assistanceRecords.find((r) => r.id === fact.external_record_key);
      if (recorded) {
        if ((existing && existing.assistance_key !== recorded.assistance_key) || (old && old.assistance_key !== recorded.assistance_key))
          throw new AppError(
            409,
            'COVERAGE_ASSISTANCE_KEY',
            'The recorded assistance is a different program. Choose the program that was recorded.',
          );
        assistanceKey = recorded.assistance_key;
      }
      const boundRecord = a.assistanceRecords.find((r) => r.assistance_key === assistanceKey);
      if (boundRecord && Math.floor(Date.parse(boundRecord.occurred_at) / 1000) !== Math.floor(Date.parse(fact.occurred_at) / 1000))
        throw new AppError(
          422,
          'COVERAGE_OPERATIONAL_OCCURRENCE',
          'Use the actual recorded assistance occurrence, to the available one-second form precision',
        );
      const others = a.entries.filter((e) => e.state === 'current' && e.id !== old?.id);
      if (
        others.some(
          (e) =>
            e.assistance_key === assistanceKey &&
            e.stage === fact.stage &&
            (!sameUnit(e.unit, fact.unit) || atoms(e.quantity, e.unit.precision) !== atoms(fact.quantity, fact.unit.precision)),
        )
      )
        throw new AppError(
          409,
          'COVERAGE_DUPLICATE_CANDIDATE',
          'Conflicting evidence for one assistance/stage must be corrected explicitly',
        );
      if (
        others.some(
          (e) =>
            e.provenance.source.source_id === fact.source.source_id &&
            e.external_record_key === fact.external_record_key &&
            e.stage === fact.stage,
        ) ||
        others.some((e) => e.external_record_key === fact.external_record_key && e.assistance_key !== assistanceKey)
      )
        throw new AppError(409, 'COVERAGE_DUPLICATE_CANDIDATE', 'Resolve existing assistance instead of inventing a second fact key');
    } else {
      const evidence = correction!.correction;
      if (evidence.kind !== 'void') throw new AppError(422, 'COVERAGE_CORRECTION_REQUIRED', 'Explicit correction required');
      checkEvidence(a, evidence.provenance.source, evidence.provenance.effective_at);
    }
    const provenance = fact
      ? { source: fact.source, reference: fact.reference, effective_at: fact.effective_at }
      : (correction!.correction as Extract<z.infer<typeof S.Correct>['correction'], { kind: 'void' }>).provenance;
    entry = S.Entry.parse({
      ...(old ?? {}),
      id: req.server.deps.ids.uuid(),
      version: (old?.version ?? 0) + 1,
      scope_id: a.scope.id,
      target: a.scope.target,
      assistance_key: assistanceKey,
      external_record_key: fact?.external_record_key ?? old!.external_record_key,
      provenance,
      quantity: fact?.quantity ?? old!.quantity,
      unit: fact?.unit ?? old!.unit,
      stage: fact?.stage ?? old!.stage,
      occurred_at: fact?.occurred_at ?? old!.occurred_at,
      state: fact ? 'current' : 'void',
      supersedes_id: old?.id ?? null,
      correction_reason: correction?.reason ?? null,
      actor: a.p.actor,
      recorded_at: a.server_time,
    });
    const source = a.sources.find((s) => s.source_id === entry!.provenance.source.source_id)!;
    await tx.repo(C.reliefCoverageEntries).insert({
      id: entry.id,
      scope_id: a.scope.id,
      barangay_id: a.d.identity.barangay_id,
      office_id: a.p.officeRow.id,
      source_snapshot: source,
      entry,
    });
    const oldLinks = old ? await tx.repo(C.reliefCoverageEntryMembers).find({ where: { entry_id: old.id }, limit: 501 }) : [];
    assertWithin(oldLinks.length, 500, 'coverage records', {
      message: 'The full history of corrections is needed and is not available. Try again shortly.',
    });
    for (const member_key of new Set([...a.membershipKeys, ...oldLinks.map((r) => r.member_key)]))
      await tx.repo(C.reliefCoverageEntryMembers).insert({
        entry_id: entry.id,
        member_key,
        program_key: a.op.mapping.program.key,
        cycle_id: a.op.mapping.cycle.id,
        item_id: a.op.mapping.line.item.id,
      });
  }
  const operation = await tx.repo(C.reliefOperations).update(a.op.id, { mapping: a.op.mapping }, a.op.version),
    current = context(await authority(req, tx, id));
  const original = S.Original.parse({
    namespace: S.COVERAGE,
    kind,
    client_uuid: b.client_uuid,
    attempt_id: b.attempt_id,
    actor_user_id: a.p.actor.user_id,
    acting_person_id: a.p.actor.person_id,
    intake_id: id,
    scope_id: a.scope.id,
    scope_version: a.scope.version,
    before_generation: a.generation,
    generation: current.generation,
    target_entry_id: targetEntryId ?? null,
    entry_id: entry?.id ?? null,
    entry_version: entry?.version ?? null,
    review_id: review?.id ?? null,
    review_version: review?.version ?? null,
    before_operation_version: a.op.version,
    operation_version: operation.version,
    recorded_at: a.server_time,
  });
  await remember(req, tx, a, b, S.COVERAGE, kind, cmd.digest, original);
  return S.Outcome.parse({ original, current });
}
