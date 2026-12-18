import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { ruleFixture, key } from './relief-rules-fixtures.ts';
import { C } from '../src/data/collections.ts';
import { COVERAGE, DECISION } from '../src/modules/relief-coverage/schemas.ts';
import { PHYSICAL, STOCK } from '../src/modules/relief-physical/schemas.ts';

export async function physicalFixture(
  app: FastifyInstance,
  o: {
    email?: string;
    duration?: number;
    separate?: boolean;
    delivery?: boolean;
    full?: boolean;
    stock?: string;
    /** Rule form fields to change, such as an allowance (relief plan 4.3). */
    rule?: Record<string, string>;
  } = {},
) {
  const f = await ruleFixture(app, o.email),
    own = await f.okay('GET', '/citizen/relief-intake-context?contract=S07-INTAKE-1', f.citizen),
    family = await app.deps.store.repo(C.families).require(own.family.id);
  await f.okay('PUT', '/staff/users/viewer/grants', f.sa, {
    scope: 'lgu',
    tabs: {
      sakuna: {
        subs: ['relief-and-logistics'],
        items: { 'Relief & logistics': ['View', 'Approve relief', 'Release relief', 'Distribute relief', 'Receive relief'] },
      },
      tulong: { subs: ['programs', 'applications'], items: { [f.svc.item]: ['View', 'Approve'] } },
    },
  });
  const provenance = {
    source: 'SYNTHETIC physical fixture',
    checked_at: app.deps.clock.now().toISOString(),
    expires_at: new Date(app.deps.clock.now().getTime() + 86400000).toISOString(),
  };
  const warehouse = await f.okay('POST', '/staff/relief-warehouses', f.sa, {
    client_uuid: randomUUID(),
    data: { office_id: f.office.id, barangay_id: family.barangay_id, name: 'SYNTHETIC normal warehouse', active: true, provenance },
  });
  const discovered = await f.okay('GET', '/staff/relief-access-targets/viewer', f.sa);
  await f.okay('PUT', '/staff/relief-access/' + discovered.target.profile_id, f.sa, {
    expected_version: discovered.access.version,
    office_ids: discovered.access.office_ids,
    warehouse_ids: [...discovered.access.warehouse_ids, warehouse.id],
  });
  const lot = await f.okay('POST', '/staff/relief-lots', f.sa, {
    client_uuid: randomUUID(),
    data: { warehouse_id: warehouse.id, item_id: f.item.id, lot_code: randomUUID(), expiry_kind: 'not_applicable', expires_on: null },
  });
  await f.okay('POST', '/staff/relief-lots/' + lot.id + '/opening', f.sa, {
    client_uuid: randomUUID(),
    expected_version: lot.version,
    expected_item_version: f.item.version,
    fields: {
      quantity: o.stock ?? '5.000',
      source: 'SYNTHETIC explicit opening',
      reason: 'SYNTHETIC sourced count',
      occurred_at: app.deps.clock.now().toISOString(),
    },
  });
  const form = {
    ...f.form,
    quantity_raw: '10.000',
    repeat_rule: 'within_published_quantity_cap' as const,
    reservation_lifetime: o.duration ? ('duration' as const) : ('no_auto_expiry' as const),
    reservation_seconds_raw: o.duration ? String(o.duration) : '',
    separate_approver_issuer: o.separate ? ('yes' as const) : ('no' as const),
    separate_issuer_receiver: o.separate ? ('yes' as const) : ('no' as const),
    distinct_delivery_required: o.delivery ? ('yes' as const) : ('no' as const),
    receipt_mode: o.full ? ('full_usable_only' as const) : ('record_variance_for_assigned_resolution' as const),
    ...o.rule,
  };
  await f.save(form);
  await f.publish();
  /** Maps a request to the program and reviews its past relief: the decision is next. */
  async function reviewed(id: string) {
    const root = '/staff/relief-operations/' + id;
    await f.okay('POST', root + '/mapping', f.reviewer, f.mapBody(await f.operation(id)));
    const c = await f.okay('GET', root + '/coverage-context?contract=' + COVERAGE, f.reviewer);
    await f.okay('POST', root + '/coverage-reviews', f.reviewer, {
      ...key(COVERAGE),
      expected_intake_version: c.intake_version,
      expected_operation_version: c.operation_version,
      scope_id: c.scope.id,
      expected_scope_version: c.scope.version,
      expected_identity_fingerprint: c.scope.target.identity_fingerprint,
      expected_generation: c.generation,
      expected_source_inventory_hash: c.source_inventory_hash,
      reviewed_sources: c.sources.items.map((s: { source_id: string; source_version: number }) => ({
        source_id: s.source_id,
        source_version: s.source_version,
      })),
      result: c.sources.items.some(
        (s: { kind: string; reference: string }) => s.kind === 'authoritative_system' && s.reference !== 'normal-local-S05-S06',
      )
        ? 'reconciled_records'
        : 'confirmed_no_records',
      reference: 'SYNTHETIC full source review',
    });
    return f.okay('GET', root + '/decision?contract=' + DECISION, f.reviewer);
  }
  const decisionBody = (d: Awaited<ReturnType<typeof reviewed>>) => ({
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
    evaluation_binding: d.evaluation.binding,
    note: null,
    supporting_reference: null,
    decision: 'approve' as const,
    lines: [{ item_id: d.mapping.line.item.id, unit: d.mapping.line.item.unit, quantity: d.mapping.line.quantity }],
    citizen_reason: 'SYNTHETIC approved allocation',
  });
  async function approved() {
    const id = await f.intake(),
      root = '/staff/relief-operations/' + id;
    const d = await reviewed(id);
    assert.equal(d.evaluation.status, 'eligible');
    const decision = await f.okay('POST', root + '/decision', f.reviewer, {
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
      evaluation_binding: d.evaluation.binding,
      note: null,
      supporting_reference: null,
      decision: 'approve',
      lines: [{ item_id: d.mapping.line.item.id, unit: d.mapping.line.item.unit, quantity: d.mapping.line.quantity }],
      citizen_reason: 'SYNTHETIC approved allocation',
    });
    return { id, root, decision };
  }
  const context = (id: string, h = f.reviewer) => f.okay('GET', '/staff/relief-operations/' + id + '/physical?contract=' + PHYSICAL, h);
  const expected = (c: Awaited<ReturnType<typeof context>>) => ({
    ...key(PHYSICAL),
    expected_intake_version: c.intake.version,
    expected_operation_version: c.operation.version,
    expected_claim_id: c.current_claim.id,
    expected_claim_version: c.current_claim.version,
    expected_physical_version: c.physical.version,
    expected_decision_id: c.approved.decision.id,
    expected_decision_version: c.approved.decision.version,
    expected_binding: c.binding,
  });
  const options = (id: string, h = f.reviewer) =>
    f.okay(
      'GET',
      '/staff/relief-operations/' + id + '/stock-options?contract=' + STOCK + '&program_key=' + f.svc.key + '&item_id=' + f.item.id,
      h,
    );
  const reserveBody = async (id: string) => {
    const c = await context(id),
      p = await options(id),
      choice = p.items.find((r: { lot_id: string }) => r.lot_id === lot.id);
    assert(choice);
    return {
      ...expected(c),
      lot_id: lot.id,
      expected_lot_version: choice.lot_version,
      warehouse_id: choice.warehouse.id,
      expected_warehouse_version: choice.warehouse.version,
      expected_item_version: choice.item.version,
      unit: choice.unit,
      quantity: c.approved.quantity,
      selection_binding: choice.selection_binding,
      source: 'SYNTHETIC explicit hold',
    };
  };
  const attest = () => ({
    physical_confirmed: true as const,
    occurred_at: app.deps.clock.now().toISOString(),
    source: 'SYNTHETIC actual physical attestation',
  });
  const reserve = async (id: string) =>
    f.okay('POST', '/staff/relief-operations/' + id + '/reservations', f.reviewer, await reserveBody(id));
  const releaseBody = async (id: string) => {
    const c = await context(id);
    return {
      ...expected(c),
      ...attest(),
      expected_reservation: { id: c.reservation.id, version: c.reservation.version },
      expected_lot_version: c.reservation.lot.lot_version,
      unit: c.approved.unit,
      quantity: c.approved.quantity,
    };
  };
  const release = async (id: string) => f.okay('POST', '/staff/relief-operations/' + id + '/releases', f.reviewer, await releaseBody(id));
  const receiveBody = async (id: string, values = { usable: '1.000', damaged: '0.125', missing: '0.125' }) => {
    const c = await context(id);
    return {
      ...expected(c),
      ...attest(),
      expected_release: { id: c.release.id, version: c.release.version },
      expected_delivery: c.delivery ? { id: c.delivery.id, version: c.delivery.version } : null,
      recipient: { member_id: c.recipients[0].member_id, identity_fingerprint: c.recipients[0].identity_fingerprint },
      unit: c.release.unit,
      issued_quantity: c.release.quantity,
      usable_received_quantity: values.usable,
      damaged_received_quantity: values.damaged,
      missing_quantity: values.missing,
      citizen_reason: 'SYNTHETIC safe receipt follow-up',
    };
  };
  return {
    ...f,
    warehouse,
    lot,
    form,
    reviewed,
    decisionBody,
    approved,
    context,
    expected,
    options,
    reserveBody,
    reserve,
    releaseBody,
    release,
    receiveBody,
    attest,
  };
}
