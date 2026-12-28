import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { bodyHash } from '../relief-intake/service.ts';
import { operational, program } from '../relief-rules/service.ts';
import { assertInScope } from '../access/service.ts';
import { hash } from '../damage/service.ts';
import { NormalRecordedScope } from '../normal-arrival/authority.ts';
import { atoms, sameUnit } from '../relief/quantity.ts';
import { recipientAliases } from '../residents/identity-aliases.ts';
import * as S from './schemas.ts';
import { assertWithin } from '../../lib/row-limits.ts';

export function stableId(value: string) {
  const h = createHash('sha256').update(value).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
const recordedAssistanceKey = (program: string, cycle: string, item: string, record: string) =>
  stableId('normal-assistance:' + program + ':' + cycle + ':' + item + ':' + record);
const revision = (value: unknown) => parseInt(bodyHash(value).slice(0, 12), 16) + 1;
export function bounded(n: number) {
  assertWithin(n, 500, 'coverage records', { message: 'Complete bounded source inventory required; narrow the scope' });
}

/**
 * The evacuation records that count for a family: its own, and those its members are listed in. Whoever decides its relief has to
 * be allowed to see each of them.
 */
export async function evacuationRecords(tx: RepositoryFactory, memberKeys: string[], family_id: string): Promise<string[]> {
  const links = await tx.repo(C.evacuationCoverageMembers).find({ in: { member_key: memberKeys }, limit: 501 });
  bounded(links.length);
  const own = await tx.repo(C.evacuationFamilies).findOne({ family_id }),
    ids = [...new Set([...links.map((x) => x.aggregate_id), ...(own ? [own.id] : [])])].sort();
  bounded(ids.length);
  return ids;
}

/** Read-only authority. Missing legacy lineage is a gap, never an empty history assertion.
 * Registers require an explicit referenced review; normal operational history cannot be waived.
 */
export async function authority(req: FastifyRequest, tx: RepositoryFactory, intakeId: string) {
  const d = await operational(req, tx, intakeId, true),
    op = await tx.repo(C.reliefOperations).findOne({ intake_id: intakeId });
  if (!op) throw new AppError(409, 'COVERAGE_MAPPING_REQUIRED', 'Map a current program item before coverage review');
  const m = op.mapping,
    p = await program(req, tx, m.program.key, 'relief', true),
    publication = await tx.repo(C.reliefRulePublications).require(m.publication.id),
    policy = publication.material.material;
  const person = policy.coverage.unit === 'canonical_person',
    target = S.Target.parse({
      kind: policy.coverage.unit,
      id: person ? d.identity.member_ids[0] : d.identity.family_id,
      label: person ? d.identity.display.members[0]!.name : d.identity.display.family_name,
      identity_fingerprint: d.identity.fingerprint,
    });
  const aliases = await recipientAliases(
      tx,
      (person ? [d.identity.member_ids[0]!] : d.identity.member_ids).map((id) => d.identity.member_keys[id]!),
    ),
    membershipKeys = aliases.keys;
  const key = bodyHash({
    target: { kind: target.kind, id: target.id },
    program: m.program.key,
    cycle: m.cycle.id,
    item: m.line.item.id,
    unit: m.line.item.unit,
  });
  const scope = S.Scope.parse({
    id: stableId('coverage:' + key),
    version: revision({ identity: d.identity.fingerprint, cycle: m.cycle, item: m.line.item }),
    target,
    program: m.program,
    cycle: { id: m.cycle.id, version: m.cycle.version, label: m.cycle.label, starts_at: m.cycle.opens_at, ends_at: m.cycle.closes_at },
    item: { id: m.line.item.id, version: m.line.item.version, label: m.line.item.label, unit: m.line.item.unit },
  });
  const gaps: z.infer<typeof S.Gap>[] = [],
    sources: z.infer<typeof S.Source>[] = [],
    at = req.server.deps.clock.now().toISOString(),
    interval = { starts_at: scope.cycle.starts_at, ends_at: scope.cycle.ends_at };
  const gap = (
    code: string,
    detail: string,
    source_id: string | null = null,
    resolution: z.infer<typeof S.Gap>['resolution'] = 'restore_source',
  ) => {
    const id = code + ':' + (source_id ?? scope.id);
    if (!gaps.some((g) => g.id === id)) gaps.push({ id, code, detail, source_id, interval, resolution });
  };
  const systemId = stableId('coverage-system:' + scope.id);
  if (aliases.ambiguous)
    gap(
      'IDENTITY_ALIAS_AMBIGUOUS',
      'A historical family member links multiple accounts; reconcile canonical identity before approval',
      systemId,
      'correct_identity',
    );
  if (!(req.server.deps.evacuationAuthority instanceof NormalRecordedScope))
    gap(
      'NORMAL_COVERAGE_AUTHORITY_UNAVAILABLE',
      'Normal S05/S06 source wiring is required; synthetic or unavailable adapters cannot attest shared coverage',
      systemId,
    );
  if (
    (await tx.repo(C.reliefRequests).find({ in: { phase: ['approved', 'reserved', 'in_transit', 'received', 'distributed'] }, limit: 1 }))
      .length
  )
    gap(
      'LEGACY_RELIEF_ALLOCATION_UNAVAILABLE',
      'This source contains legacy allocations without normal B1 claim lineage; reconcile the source before asserting complete shared coverage',
      systemId,
    );
  if (d.identity.identity !== 'verified_account')
    gap('IDENTITY_VERIFICATION_REQUIRED', 'Current canonical recipient identity requires verification', null, 'correct_identity');
  const total = await tx.repo(C.evacuationFamilies).count(),
    heads = await tx.repo(C.evacuationCoverageHeads).count(),
    incomplete = await tx.repo(C.evacuationCoverageHeads).count({ complete_from_registration: false });
  if (total !== heads || incomplete)
    gap(
      'MEMBERSHIP_HISTORY_UNAVAILABLE',
      'Normal evacuation membership lineage is incomplete; legacy history cannot be asserted empty',
      systemId,
      'reconcile_membership',
    );
  const aggregateIds = await evacuationRecords(tx, membershipKeys, d.identity.family_id);
  const systemFacts: unknown[] = [],
    centreIds = new Set<string>(),
    assistanceRecords: { id: string; source_id: string; occurred_at: string; assistance_key: string }[] = [];
  for (const id of aggregateIds) {
    const row = await tx.repo(C.evacuationFamilies).require(id),
      lineage = await tx.repo(C.evacuationCoverageHeads).findOne({ aggregate_id: id }),
      index = await tx.repo(C.evacuationStateIndex).findOne({ aggregate_id: id });
    assertInScope(req.staffCtx!.person, 'sakuna', (await tx.repo(C.barangays).require(row.barangay_id)).name);
    // Who may see the family's stay, by the evacuation module's own rule (evacuees/service.ts `access`): people of the office
    // that registered it, and the Super Admin, who sees every office's families there and was refused here (25 Dec 2026).
    const acl = await tx.repo(C.evacuationAccess).findOne({ person_id: req.staffCtx!.person.id });
    if (!req.staffCtx!.person.superAdmin && !acl?.office_ids.includes(row.office_id))
      throw new AppError(403, 'COVERAGE_EVAC_OFFICE_SCOPE', 'Current explicit evacuation office scope required');
    const histories = await tx.repo(C.evacuationHistory).find({ where: { aggregate_id: id }, limit: 501 }),
      assistance = await tx.repo(C.evacuationAssistance).find({ where: { aggregate_id: id }, limit: 501 });
    bounded(histories.length);
    bounded(assistance.length);
    histories.sort((a, b) => a.snapshot.version - b.snapshot.version);
    assistance.sort((a, b) => a.id.localeCompare(b.id));
    const versions = new Set(histories.map((h) => h.snapshot.version));
    const states = new Map<number, string>();
    let inconsistent = false;
    for (const h of histories) {
      const fingerprint = hash(h.snapshot.state),
        before = states.get(h.snapshot.version);
      if (before && before !== fingerprint) inconsistent = true;
      states.set(h.snapshot.version, fingerprint);
    }
    if (
      !lineage?.complete_from_registration ||
      lineage.aggregate_version !== row.version ||
      index?.state_hash !== hash(row.state) ||
      histories.length !== lineage.history_count ||
      versions.size !== row.version ||
      inconsistent ||
      histories.some((h) => h.snapshot.version < 1 || h.snapshot.version > row.version)
    )
      gap('EVACUATION_HISTORY_INCOMPLETE', 'Normal aggregate history/index is incomplete', systemId, 'reconcile_membership');
    for (const h of histories) {
      assertInScope(req.staffCtx!.person, 'sakuna', (await tx.repo(C.barangays).require(h.snapshot.barangay_id)).name);
      for (const s of h.snapshot.state.stays) if (s.placement) centreIds.add(s.placement.centre_id);
      for (const t of h.snapshot.state.transfers) {
        centreIds.add(t.source.centre_id);
        centreIds.add(t.destination.centre_id);
      }
    }
    // Free-text S06 assistance has no quantity/unit contract. Keep each as a required reconciliation source.
    for (const a of assistance) {
      if (Date.parse(a.occurred_at) < Date.parse(interval.starts_at) || Date.parse(a.occurred_at) > Date.parse(interval.ends_at)) continue;
      const source_id = stableId('coverage-assistance:' + scope.id + ':' + a.id);
      assistanceRecords.push({
        id: a.id,
        source_id,
        occurred_at: a.occurred_at,
        assistance_key: recordedAssistanceKey(m.program.key, m.cycle.id, m.line.item.id, a.id),
      });
      sources.push({
        source_id,
        source_version: a.version,
        label: 'Recorded normal evacuation assistance',
        kind: 'authoritative_system',
        centre: null,
        interval,
        reference: a.id,
        status: 'unreviewed',
        provenance_label:
          'S06 assistance recorded at ' +
          a.occurred_at +
          '; reconcile its returned record reference through a reviewed register, never edit the system record',
        updated_at: a.updated_at,
      });
    }
    systemFacts.push({ row, index, lineage, histories, assistance });
  }
  for (const id of [...centreIds].sort()) {
    const c = await tx.repo(C.evacuationCentres).require(id),
      history = await tx.repo(C.centreHistory).find({ where: { centre_id: id }, limit: 501 });
    bounded(history.length);
    assertInScope(req.staffCtx!.person, 'sakuna', c.barangay);
    for (const h of history) assertInScope(req.staffCtx!.person, 'sakuna', h.snapshot.barangay);
    history.sort((a, b) => a.id.localeCompare(b.id));
    const normal = !!c.managed_profile && !!c.profile_state && !(await tx.repo(C.arrivalSources).findOne({ centre_id: id }));
    const source_id = stableId('coverage-centre:' + scope.id + ':' + id);
    if (!normal) gap('CENTRE_HISTORY_UNAVAILABLE', 'Relevant center has no normal authoritative profile/history', source_id);
    sources.push({
      source_id,
      source_version: revision({ c, history }),
      label: 'Center assistance register',
      kind: 'reviewed_centre_register',
      centre: { id, label: c.profile_state?.profile.name ?? c.name },
      interval,
      reference: null,
      status: normal ? 'unreviewed' : 'unavailable',
      provenance_label: 'Normal center profile and recorded membership history',
      updated_at: c.updated_at,
    });
  }
  sources.push({
    source_id: systemId,
    source_version: revision({ total, heads, incomplete, systemFacts, aliases }),
    label: 'Normal family and center membership history',
    kind: 'authoritative_system',
    centre: null,
    interval,
    reference: 'normal-local-S05-S06',
    status: gaps.length ? 'unavailable' : 'available',
    provenance_label: 'Normal local service history; legacy or missing lineage blocks review',
    updated_at: at,
  });
  sources.push({
    source_id: stableId('coverage-family-register:' + scope.id),
    source_version: scope.version,
    label: 'Family assistance register',
    kind: 'reviewed_family_register',
    centre: null,
    interval,
    reference: null,
    status: 'unreviewed',
    provenance_label: 'Explicit referenced family assistance review required',
    updated_at: d.row.updated_at,
  });
  sources.sort((a, b) => a.source_id.localeCompare(b.source_id));
  bounded(sources.length);
  const entryLinks = await tx.repo(C.reliefCoverageEntryMembers).find({
    in: { member_key: membershipKeys },
    where: { program_key: m.program.key, cycle_id: m.cycle.id, item_id: m.line.item.id },
    limit: 501,
  });
  bounded(entryLinks.length);
  const stored = [];
  for (const entryId of [...new Set(entryLinks.map((r) => r.entry_id))].sort()) {
    const row = await tx.repo(C.reliefCoverageEntries).require(entryId);
    assertInScope(req.staffCtx!.person, 'sakuna', (await tx.repo(C.barangays).require(row.barangay_id)).name);
    const acl = await tx.repo(C.reliefAccess).findOne({ person_id: req.staffCtx!.person.id });
    if (!acl?.office_ids.includes(row.office_id))
      throw new AppError(403, 'COVERAGE_FACT_OFFICE_SCOPE', 'Current explicit office scope for related shared facts required');
    const source = row.source_snapshot;
    if (source.centre) {
      const centre = await tx.repo(C.evacuationCentres).require(source.centre.id);
      assertInScope(req.staffCtx!.person, 'sakuna', centre.barangay);
      const history = await tx.repo(C.centreHistory).find({ where: { centre_id: centre.id }, limit: 501 });
      bounded(history.length);
      for (const h of history) assertInScope(req.staffCtx!.person, 'sakuna', h.snapshot.barangay);
    }
    if (!sources.some((s) => s.source_id === source.source_id)) sources.push(source);
    stored.push(row);
  }
  sources.sort((a, b) => a.source_id.localeCompare(b.source_id));
  bounded(sources.length);
  bounded(stored.length);
  const superseded = new Set(stored.flatMap((r) => (r.entry.supersedes_id ? [r.entry.supersedes_id] : []))),
    entries = stored.map((r) => ({ ...r.entry, state: superseded.has(r.entry.id) ? ('superseded' as const) : r.entry.state }));
  for (const entry of entries)
    if (entry.state === 'current' && !sameUnit(entry.unit, scope.item.unit))
      gap(
        'COVERAGE_UNIT_CHANGED',
        'Current related coverage uses another item unit revision; correct or void the exact fact explicitly',
        entry.provenance.source.source_id,
        'resolve_duplicate',
      );
  const amounts = new Map<string, bigint>();
  for (const entry of entries.filter((e) => e.state === 'current')) {
    if (
      !sources.some((s) => s.source_id === entry.provenance.source.source_id && s.source_version === entry.provenance.source.source_version)
    )
      gap(
        'COVERAGE_FACT_SOURCE_CHANGED',
        'Correct or void the exact fact against a current source revision',
        entry.provenance.source.source_id,
        'resolve_duplicate',
      );
    const key = [entry.assistance_key, entry.stage, entry.unit.unit_code, entry.unit.precision].join(':'),
      amount = atoms(entry.quantity, entry.unit.precision),
      before = amounts.get(key);
    if (before !== undefined && before !== amount)
      gap(
        'COVERAGE_DUPLICATE_UNRESOLVED',
        'Evidence for the same assistance and stage has conflicting quantities; review cannot waive the conflict',
        entry.provenance.source.source_id,
        'resolve_duplicate',
      );
    amounts.set(key, amount);
  }
  for (const recorded of assistanceRecords)
    if (
      !entries.some(
        (e) =>
          e.state === 'current' &&
          e.assistance_key === recorded.assistance_key &&
          Math.floor(Date.parse(e.occurred_at) / 1000) === Math.floor(Date.parse(recorded.occurred_at) / 1000),
      )
    )
      gap(
        'ASSISTANCE_RECONCILIATION_REQUIRED',
        'Use a reviewed register with the returned S06 record reference as external record key and its actual occurrence time; record explicit evidenced quantity/unit, 0 when it was none of this item',
        recorded.source_id,
        'review_source',
      );
  const memberClaims = await tx.repo(C.reliefCoverageClaimMembers).find({
    in: { member_key: membershipKeys },
    where: { program_key: m.program.key, cycle_id: m.cycle.id, item_id: m.line.item.id },
    limit: 501,
  });
  bounded(memberClaims.length);
  const claims = [];
  for (const id of [...new Set(memberClaims.map((x) => x.claim_id))].sort()) {
    const listed = await tx.repo(C.reliefCoverageClaims).require(id);
    if (listed.list_id) {
      // Handed out from an approved list (S9): the list is its approval, and no request stands behind it.
      if (listed.claim.state === 'cancelled') continue;
      claims.push(listed);
      sources.push({
        source_id: listed.id,
        source_version: listed.version,
        label: 'Relief handed out from an approved list',
        kind: 'authoritative_system',
        centre: null,
        interval,
        reference: listed.id,
        status: 'available',
        provenance_label: `${listed.claim.state} · ${listed.claim.quantity} ${listed.claim.unit.unit_code}; already counted, do not add it again`,
        updated_at: listed.updated_at,
      });
      continue;
    }
    const claim = listed,
      // The approval this claim is of: a make-up pack refused and then approved on appeal has two (R3, 25 Dec 2026).
      approvals = await tx
        .repo(C.reliefCoverageCommands)
        .find({ where: { intake_id: claim.intake_id, namespace: S.DECISION, kind: 'approve' } }),
      command = approvals.find((c) => {
        const original = S.DecisionOriginal.safeParse(c.original);
        return original.success && original.data.claim_id === id && original.data.decision_id === claim.claim.decision_id;
      });
    if (!command) {
      gap('CLAIM_SOURCE_UNAVAILABLE', 'A related allocation is missing its normal immutable decision lineage', id);
      continue;
    }
    assertInScope(req.staffCtx!.person, 'sakuna', (await tx.repo(C.barangays).require(command.authorization.barangay_id)).name);
    const acl = await tx.repo(C.reliefAccess).findOne({ person_id: req.staffCtx!.person.id });
    if (!acl?.office_ids.includes(command.authorization.office_id))
      throw new AppError(403, 'COVERAGE_CLAIM_OFFICE_SCOPE', 'Current explicit historical claim office access required');
    const intake = await tx.repo(C.reliefIntakes).require(claim.intake_id),
      family = await tx.repo(C.families).require(intake.family_id);
    assertInScope(req.staffCtx!.person, 'sakuna', (await tx.repo(C.barangays).require(family.barangay_id)).name);
    if (claim.claim.state !== 'cancelled' && !sameUnit(claim.claim.unit, scope.item.unit))
      gap('CLAIM_UNIT_CHANGED', 'Related shared claims use another unit revision; no implicit conversion', null, 'resolve_duplicate');
    claims.push(claim);
    sources.push({
      source_id: claim.id,
      source_version: claim.version,
      label: 'Existing shared canonical coverage claim',
      kind: 'authoritative_system',
      centre: null,
      interval,
      reference: claim.id,
      status: 'available',
      provenance_label:
        claim.claim.state +
        ' · ' +
        claim.claim.quantity +
        ' ' +
        claim.claim.unit.unit_code +
        '; structured normal allocation already counted, do not duplicate it as a register fact',
      updated_at: claim.updated_at,
    });
  }
  sources.sort((a, b) => a.source_id.localeCompare(b.source_id));
  bounded(sources.length);
  const source_inventory_hash = bodyHash(
    sources.map(({ updated_at, ...s }) => {
      void updated_at;
      return s;
    }),
  );
  const scopeRecord = await tx.repo(C.reliefCoverageScopes).findOne({ scope_key: key });
  const generation = bodyHash({ scope, source_inventory_hash, entries, claims, sequence: scopeRecord?.generation_sequence ?? 0 });
  const reviews = await tx.repo(C.reliefCoverageReviews).find({ where: { scope_id: scope.id }, limit: 501 });
  bounded(reviews.length);
  reviews.sort((a, b) => b.review.version - a.review.version);
  const review =
    reviews.find(
      (r) =>
        r.review.generation === generation &&
        r.review.identity_fingerprint === d.identity.fingerprint &&
        r.review.source_inventory_hash === source_inventory_hash,
    )?.review ?? null;
  if (!review) gap('COVERAGE_REVIEW_REQUIRED', 'Review every current source with an explicit supporting reference', null, 'review_source');
  return {
    d,
    op,
    p,
    policy,
    key,
    scope,
    scopeRecord,
    membershipKeys,
    sources,
    entries,
    claims,
    gaps,
    review,
    generation,
    source_inventory_hash,
    assistanceRecords,
    server_time: at,
  };
}
