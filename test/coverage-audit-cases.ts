import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { verifiedCitizen } from './request-helpers.ts';
import { ruleFixture, key } from './relief-rules-fixtures.ts';
import { COVERAGE, DECISION } from '../src/modules/relief-coverage/schemas.ts';
type Case = (c: {
  app: FastifyInstance;
  sa: Record<string, string>;
}) => Promise<{ method: string; url: string; payload?: unknown; headers?: Record<string, string> }>;
let n = 0;
async function setup(app: FastifyInstance) {
  const sequence = ++n,
    who = await verifiedCitizen(app, {
      first: 'Coverage' + sequence,
      last: 'Audit',
      mobile: '0917111' + String(sequence).padStart(4, '0'),
      barangay: 'Matanglad',
    }),
    f = await ruleFixture(app, who.email);
  await f.save();
  await f.publish();
  const id = await f.intake(),
    root = '/staff/relief-operations/' + id;
  await f.okay('POST', root + '/mapping', f.reviewer, f.mapBody(await f.operation(id)));
  const coverage = () => f.okay('GET', root + '/coverage-context?contract=' + COVERAGE, f.reviewer),
    c = await coverage(),
    expected = (current: typeof c) => ({
      expected_intake_version: current.intake_version,
      expected_operation_version: current.operation_version,
      scope_id: current.scope.id,
      expected_scope_version: current.scope.version,
      expected_identity_fingerprint: current.scope.target.identity_fingerprint,
      expected_generation: current.generation,
    });
  const source = c.sources.items.find((s: { kind: string }) => s.kind === 'reviewed_family_register');
  assert(source);
  const fact = {
    source: { source_id: source.source_id, source_version: source.source_version },
    external_record_key: 'Generated audit folio',
    assistance_key: null,
    reference: 'Generated audit source',
    quantity: '0.125',
    unit: c.scope.item.unit,
    stage: 'issued',
    occurred_at: c.server_time,
    effective_at: c.server_time,
  };
  return { ...f, id, root, c, coverage, expected, fact };
}
export const coverageAuditCases: Record<string, Case> = {
  'POST /staff/relief-operations/{intake_id}/coverage-entries': async ({ app }) => {
    const f = await setup(app);
    return {
      method: 'POST',
      url: f.root + '/coverage-entries',
      headers: f.reviewer,
      payload: { ...key(COVERAGE), ...f.expected(f.c), fact: f.fact },
    };
  },
  'POST /staff/relief-operations/{intake_id}/coverage-entries/{entry_id}/corrections': async ({ app }) => {
    const f = await setup(app),
      added = await f.okay('POST', f.root + '/coverage-entries', f.reviewer, { ...key(COVERAGE), ...f.expected(f.c), fact: f.fact });
    return {
      method: 'POST',
      url: f.root + '/coverage-entries/' + added.original.entry_id + '/corrections',
      headers: f.reviewer,
      payload: {
        ...key(COVERAGE),
        ...f.expected(added.current),
        expected_entry_version: 1,
        reason: 'Generated correction audit',
        correction: {
          kind: 'void',
          provenance: { source: f.fact.source, reference: 'Generated correction source', effective_at: f.c.server_time },
        },
      },
    };
  },
  'POST /staff/relief-operations/{intake_id}/coverage-reviews': async ({ app }) => {
    const f = await setup(app);
    return {
      method: 'POST',
      url: f.root + '/coverage-reviews',
      headers: f.reviewer,
      payload: {
        ...key(COVERAGE),
        ...f.expected(f.c),
        expected_source_inventory_hash: f.c.source_inventory_hash,
        reviewed_sources: f.c.sources.items.map((s: { source_id: string; source_version: number }) => ({
          source_id: s.source_id,
          source_version: s.source_version,
        })),
        result: 'confirmed_no_records',
        reference: 'Generated complete audit source review',
      },
    };
  },
  'POST /staff/relief-operations/{intake_id}/decision': async ({ app }) => {
    const f = await setup(app),
      d = await f.okay('GET', f.root + '/decision?contract=' + DECISION, f.reviewer);
    return {
      method: 'POST',
      url: f.root + '/decision',
      headers: f.reviewer,
      payload: {
        ...key(DECISION),
        expected_intake_version: d.intake.version,
        expected_operation_version: d.operation.version,
        expected_mapping_version: d.mapping.version,
        expected_publication_id: d.mapping.publication.id,
        expected_rule_revision: d.mapping.publication.revision,
        expected_material_hash: d.mapping.publication.material_hash,
        expected_identity_fingerprint: d.identity.fingerprint,
        expected_coverage_generation: d.coverage.generation,
        expected_scope_version: d.coverage.scope.version,
        evaluation_binding: null,
        note: null,
        supporting_reference: null,
        decision: 'decline',
        lines: [],
        citizen_reason: 'Generated safe audit decision',
      },
    };
  },
};
