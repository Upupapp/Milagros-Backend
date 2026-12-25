import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { C } from '../src/data/collections.ts';
import { liveDefinition } from '../src/modules/catalog/service.ts';
import { Form, RULES, ASSESS } from '../src/modules/relief-rules/schemas.ts';
import { bearer, signIn, PERLITA } from './helpers.ts';
import { caller } from './request-helpers.ts';
export const key = (contract = RULES) => ({ contract, client_uuid: randomUUID(), attempt_id: randomUUID() });
export async function ruleFixture(app: FastifyInstance, email = PERLITA) {
  const call = caller(app),
    sa = bearer(await signIn(app, 'sa@milagros-admin.test')),
    citizen = bearer(await signIn(app, email, email === PERLITA ? 'demo' : 'Sample-Pass1'));
  const okay = async (method: 'GET' | 'POST' | 'PUT', path: string, headers: Record<string, string>, body?: unknown) => {
    const r = await call(method, path, headers, body);
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  await okay('GET', '/citizen/household', citizen);
  const svc = (await app.deps.store.repo(C.services).findOne({ kind: 'tulong', key: 'tulong_medical' }))!,
    def = (await liveDefinition(app.deps.store, svc))!;
  const office =
    (await app.deps.store.repo(C.offices).findOne({ key: def.office.toLowerCase() })) ??
    (await app.deps.store.repo(C.offices).findOne({ name: def.office }));
  assert(office, 'Published programme office must resolve');
  await okay('PUT', '/staff/users/viewer/grants', sa, {
    scope: 'lgu',
    tabs: {
      sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View', 'Approve relief'] } },
      tulong: { subs: ['programs', 'applications'], items: { [svc.item]: ['View', 'Approve'] } },
    },
  });
  const discovered = await okay('GET', '/staff/relief-access-targets/viewer', sa);
  await okay('PUT', '/staff/relief-access/' + discovered.target.profile_id, sa, {
    expected_version: discovered.access.version,
    office_ids: [...new Set([...discovered.access.office_ids, office.id])],
    warehouse_ids: discovered.access.warehouse_ids,
  });
  const binding = await app.deps.store.repo(C.reliefIntakeAssignments).findOne({ person_id: 'viewer', scope_key: 'overall' });
  if (!binding?.active)
    await okay('PUT', '/staff/relief-intake-assignments/viewer', sa, {
      ...key('S07-INTAKE-ASSIGNMENTS-1'),
      expected_version: binding?.version ?? 0,
      scope: { kind: 'tulong_overall' },
      active: true,
    });
  const reviewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
  const provenance = {
    source: 'Generated reference',
    checked_at: app.deps.clock.now().toISOString(),
    expires_at: new Date(app.deps.clock.now().getTime() + 86400000).toISOString(),
  };
  const item = await okay('POST', '/staff/relief-items', sa, {
    client_uuid: randomUUID(),
    data: { office_id: office.id, name: 'Generated rule item', unit_code: 'kg', precision: 3, low_buffer: '0', active: true, provenance },
  });
  const cycle = await okay('POST', '/staff/relief-cycles', sa, {
    client_uuid: randomUUID(),
    data: {
      office_id: office.id,
      code: randomUUID(),
      name: 'Generated cycle',
      opens_at: app.deps.clock.now().toISOString(),
      closes_at: provenance.expires_at,
      event_id: null,
      active: true,
      provenance,
    },
  });
  /** Edits the item as the Inventory page does: its name, its low-stock level, or closed (`active: false`). */
  const editItem = async (patch: Record<string, unknown>) => {
    const { id, version, created_at: _c, updated_at: _u, ...data } = await okay('GET', '/staff/relief-items/' + item.id, sa);
    const r = await call('PATCH', '/staff/relief-items/' + id, sa, {
      client_uuid: randomUUID(),
      expected_version: version,
      data: { ...data, ...patch },
    });
    assert.equal(r.statusCode, 200, r.body);
  };
  const form = Form.parse({
    eligibility_key: svc.key,
    cycle_id: cycle.id,
    item_id: item.id,
    quantity_kind: 'maximum',
    quantity_raw: '2.500',
    citizen_selectable: 'no',
    citizen_quantity_mode: '',
    citizen_quantities_raw: '  unfinished, ',
    coverage_unit: 'canonical_family',
    repeat_rule: 'once_per_cycle',
    reservation_lifetime: 'no_auto_expiry',
    reservation_seconds_raw: ' unfinished ',
    stock_expiry: 'known_current_or_not_applicable',
    separate_approver_issuer: 'yes',
    separate_issuer_receiver: 'yes',
    receipt_mode: 'record_variance_for_assigned_resolution',
    distinct_delivery_required: 'no',
    supporting_reference_raw: ' generated ',
    source_note_raw: ' generated ',
  });
  const path = '/staff/relief-programs/' + svc.key + '/rules';
  const context = () => okay('GET', path + '?contract=' + RULES, reviewer);
  const saveBody = (current: Awaited<ReturnType<typeof context>>, draft_form = form) => ({
    ...key(),
    expected_record_version: current.head?.version ?? 0,
    expected_draft_version: current.head?.draft?.version ?? 0,
    expected_active_revision: current.head?.active?.revision ?? null,
    draft_form,
  });
  const save = async (draft_form = form) => okay('PUT', path + '/draft', reviewer, saveBody(await context(), draft_form));
  const publishBody = (c: Awaited<ReturnType<typeof context>>) => ({
    ...key(),
    expected_record_version: c.head.version,
    expected_draft_version: c.head.draft.version,
    expected_active_revision: c.head.active?.revision ?? null,
    reviewed_form_hash: c.head.draft.form_hash,
    reviewed_material_hash: c.head.draft.preview.material_hash,
  });
  const publish = async () => okay('POST', path + '/publish', reviewer, publishBody(await context()));
  const intake = async () => {
    const d = await okay('POST', '/citizen/relief-intakes', citizen, {
      ...key('S07-INTAKE-1'),
      need: 'Generated family need',
      program_key: null,
      catalogue_choice: null,
    });
    const id = d.current.id as string;
    const sent = await call('POST', '/citizen/relief-intakes/' + id + '/submit', citizen, { ...key('S07-INTAKE-1'), expected_version: 1 });
    if (sent.statusCode === 409 && sent.json().error.code === 'RELIEF_REQUEST_ALREADY_OPEN') await sentBeforeTheRule(id);
    else assert.equal(sent.statusCode, 200, sent.body);
    await okay('POST', '/staff/relief-intakes/' + id + '/start-assessment', reviewer, { ...key('S07-ASSESSMENT-1'), expected_version: 2 });
    return id;
  };
  /**
   * Relief plan 4.5 (18 Dec 2026): a family can have one open request. Tests of two requests from one family stand for
   * requests sent before that rule, which stay in the data: the second one is sent the way the app sent it then.
   */
  async function sentBeforeTheRule(id: string) {
    const store = app.deps.store,
      row = await store.repo(C.reliefIntakes).require(id),
      next = await store.repo(C.reliefIntakes).update(id, { stage: 'requested' }, row.version);
    await store.repo(C.reliefIntakeHistory).insert({
      intake_id: id,
      intake_version: next.version,
      stage: 'requested',
      recorded_at: app.deps.clock.now().toISOString(),
      actor_user_id: row.owner_user_id,
      acting_person_id: null,
    });
  }
  const operation = (id: string) => okay('GET', '/staff/relief-operations/' + id + '?contract=' + ASSESS, reviewer);
  const mapBody = (c: Awaited<ReturnType<typeof operation>>) => {
    const p = c.programs.find((p: { program: { key: string } }) => p.program.key === svc.key);
    return {
      ...key(ASSESS),
      expected_intake_version: c.intake.version,
      expected_operation_version: c.operation.version,
      expected_identity_fingerprint: c.identity.fingerprint,
      expected_coverage_generation: c.coverage.generation,
      program_key: svc.key,
      expected_publication_id: p.publication.id,
      expected_rule_revision: p.publication.revision,
      expected_material_hash: p.publication.material_hash,
      cycle_id: cycle.id,
      expected_cycle_version: cycle.version,
      line: { item_id: item.id, unit: p.items[0].unit, quantity: '1.250' },
    };
  };
  return {
    app,
    call,
    okay,
    sa,
    citizen,
    reviewer,
    svc,
    office,
    item,
    editItem,
    cycle,
    form,
    path,
    context,
    saveBody,
    save,
    publishBody,
    publish,
    intake,
    operation,
    mapBody,
  };
}
