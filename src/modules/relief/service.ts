import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { assertCan, assertInScope, assertSub, requireStaff } from '../access/service.ts';
import { can } from '../access/engine.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { hash } from '../damage/service.ts';
import { canonicalFamily } from '../evacuees/identity.ts';
import { atoms, positive } from './quantity.ts';
import { currentUser } from '../relief-intake/service.ts';
import { findTarget } from '../access/admin.ts';
import type { RequestCreate, RequestEdit, OwnEdit, RequestRow, ReceiptType, WarehouseRow } from './schemas.ts';
import { assertWithin } from '../../lib/row-limits.ts';

export const item = 'Relief & logistics';
/** Administrative discovery only: identifiers and current scope for the unchanged normal PUT. */
export async function reliefAccessTarget(req: FastifyRequest, tx: RepositoryFactory, personId: string) {
  await currentUser(req, tx);
  if (req.headers['x-view-as']) throw new AppError(403, 'SUPER_ADMIN_ONLY', 'Actual controller required without view-as');
  const ctx = await access(req, tx);
  if (!ctx.actor.superAdmin || ctx.viewingAs) throw new AppError(403, 'SUPER_ADMIN_ONLY', 'Actual Super Admin required');
  const target = await findTarget(tx, personId);
  if (target.profile.person_id !== personId) throw new AppError(404, 'NOT_FOUND', 'Choose the person from the list.');
  const acl = await tx.repo(C.reliefAccess).findOne({ person_id: target.profile.person_id }),
    disabled = !!target.user.disabled_at;
  return {
    contract: 'S07-RELIEF-ACCESS-1' as const,
    actor: { user_id: ctx.user.id, person_id: ctx.actor.id },
    target: { user_id: target.user.id, person_id: target.profile.person_id, profile_id: target.profile.id, disabled },
    access: { id: acl?.id ?? null, version: acl?.version ?? 0, office_ids: acl?.office_ids ?? [], warehouse_ids: acl?.warehouse_ids ?? [] },
    capabilities: {
      assign: { allowed: !disabled, reasons: disabled ? [{ code: 'TARGET_DISABLED', detail: 'Target staff account is disabled' }] : [] },
    },
  };
}
const time = (req: FastifyRequest) => req.server.deps.clock.now().toISOString();
const bound = (n: number) => {
  assertWithin(n, 500, 'relief records', {
    message: 'Narrow the local scope; no silent truncation',
    legacy: { code: 'RELIEF_LOCAL_LIMIT', status: 409 },
  });
};
export async function access(req: FastifyRequest, tx: RepositoryFactory, action = 'View') {
  req.staffCtx = undefined;
  const ctx = await requireStaff(req);
  if ((await tx.repo(C.users).require(ctx.user.id)).disabled_at) throw new AppError(401, 'ACCOUNT_DISABLED', 'Account disabled');
  assertSub(ctx.person, 'sakuna', item);
  assertCan(ctx.person, 'sakuna', item, 'View');
  assertCan(ctx.person, 'sakuna', item, action);
  const acl = await tx.repo(C.reliefAccess).findOne({ person_id: ctx.person.id });
  return {
    ...ctx,
    offices: ctx.person.superAdmin ? null : (acl?.office_ids ?? []),
    warehouses: ctx.person.superAdmin ? null : (acl?.warehouse_ids ?? []),
  };
}
type Context = Awaited<ReturnType<typeof access>>;
export function office(ctx: Context, id: string) {
  if (ctx.offices && !ctx.offices.includes(id))
    throw new AppError(403, 'RELIEF_OFFICE_OUT_OF_SCOPE', 'Explicit relief office assignment required');
}
export async function warehouse(tx: RepositoryFactory, ctx: Context, id: string) {
  const row = await tx.repo(C.reliefWarehouses).require(id);
  office(ctx, row.office_id);
  if (ctx.warehouses && !ctx.warehouses.includes(id))
    throw new AppError(403, 'RELIEF_WAREHOUSE_OUT_OF_SCOPE', 'Explicit warehouse assignment required');
  assertInScope(ctx.person, 'sakuna', (await tx.repo(C.barangays).require(row.barangay_id)).name);
  return row;
}
async function familyScope(tx: RepositoryFactory, ctx: Context, id: string) {
  const family = await tx.repo(C.families).require(id);
  assertInScope(ctx.person, 'sakuna', (await tx.repo(C.barangays).require(family.barangay_id)).name);
}
async function references(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  row: RequestRow | z.infer<typeof RequestCreate>['fields'],
) {
  const w = await warehouse(tx, ctx, row.warehouse_id);
  const i = await tx.repo(C.reliefItems).require(row.item_id);
  const c = await tx.repo(C.reliefCycles).require(row.cycle_id);
  office(ctx, i.office_id);
  office(ctx, c.office_id);
  if (w.office_id !== i.office_id || w.office_id !== c.office_id)
    throw new AppError(409, 'RELIEF_REFERENCE_OFFICE', 'Warehouse, item and cycle must belong to the same office');
  if (row.target.kind === 'family') await familyScope(tx, ctx, row.target.family_id);
  else
    await req.server.deps.reliefAuthority.assertCentreScope(tx, {
      actor_user_id: ctx.user.id,
      acting_person_id: ctx.person.id,
      centre_ids: [row.target.centre_id],
    });
  if ('recipient_barangay_id' in row && row.recipient_barangay_id)
    assertInScope(ctx.person, 'sakuna', (await tx.repo(C.barangays).require(row.recipient_barangay_id)).name);
  return { w, i, c };
}
export async function scoped(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'View') {
  const ctx = await access(req, tx, action);
  const row = await tx.repo(C.reliefRequests).require(id);
  await references(req, tx, ctx, row);
  const history = await tx.repo(C.reliefHistory).find({ where: { request_id: id }, limit: 501 });
  bound(history.length);
  for (const h of history) await references(req, tx, ctx, h.snapshot);
  return { ctx, row };
}
export function projectStaff(ctx: Context, row: RequestRow) {
  return can(ctx.person, 'sakuna', item, 'View relief notes') ? row : { ...row, private_note: '' };
}
function notes(ctx: Context, value: string) {
  if (value) assertCan(ctx.person, 'sakuna', item, 'View relief notes');
}
export async function replay(req: FastifyRequest, tx: RepositoryFactory, actor: string, uuid: string, body: unknown) {
  if (
    (await tx.repo(C.reliefPhysicalCommands).findOne({ actor_user_id: actor, client_uuid: uuid })) ||
    (await tx.repo(C.reliefCoverageCommands).findOne({ actor_user_id: actor, client_uuid: uuid }))
  )
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for coverage or a decision. Start again from the page.');
  if (await tx.repo(C.reliefRuleCommands).findOne({ actor_user_id: actor, client_uuid: uuid }))
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a rule or mapping. Start again from the page.');
  const digest = hash({ path: req.routeOptions.url, params: req.params, acting_person: req.staffCtx?.person.id ?? null, body });
  const prior = await tx.repo(C.reliefCommands).findOne({ actor_user_id: actor, client_uuid: uuid });
  if (prior && prior.digest !== digest)
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a different action. Start again from the page.');
  if (prior && !('entity_id' in prior.result))
    throw new AppError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'This request was already used for a different kind of action. Start again from the page.',
    );
  return { digest, prior: prior && 'entity_id' in prior.result ? { ...prior, result: prior.result } : null };
}
export async function remember(
  req: FastifyRequest,
  tx: RepositoryFactory,
  actor: string,
  uuid: string,
  digest: string,
  row: { id: string; version: number },
  kind: ReceiptType['kind'],
) {
  const result: ReceiptType = { entity_id: row.id, version: row.version, kind, command_uuid: uuid, recorded_at: time(req) };
  await tx
    .repo(C.reliefCommands)
    .insert({ actor_user_id: actor, client_uuid: uuid, digest, resource_kind: kind, resource_id: row.id, result });
  return result;
}
async function record(req: FastifyRequest, tx: RepositoryFactory, actor: string, row: RequestRow, action: string, staff: boolean) {
  bound((await tx.repo(C.reliefHistory).count({ request_id: row.id })) + 1);
  await tx.repo(C.reliefHistory).insert({ request_id: row.id, actor_user_id: actor, action, recorded_at: time(req), snapshot: row });
  if (staff)
    await appendAudit(tx, req, {
      action: `relief.${action}`,
      entity: 'relief_request',
      entity_id: row.id,
      after: { version: row.version },
    });
}
function initial(fields: z.infer<typeof RequestCreate>['fields'], identity: Awaited<ReturnType<typeof canonicalFamily>>) {
  // Saving a durable server draft is not formal submission, entitlement or a physical movement.
  positive(atoms(fields.quantity, 6));
  return {
    ...fields,
    owner_account_id: identity.owner_account_id,
    owner_user_id: identity.owner_user_id,
    recipient_barangay_id: identity.barangay_id,
    private_note: '',
    phase: 'draft' as const,
    quantity_atoms: null,
    unit_code: null,
    precision: null,
    identity_fingerprint: identity.fingerprint,
    person_keys: Object.values(identity.member_keys),
    policy_revision: null,
    approved_by: null,
    approved_at: null,
    lot_id: null,
    reservation_expires_at: null,
    issued_by: null,
    issued_at: null,
    received_by: null,
    received_at: null,
    received_atoms: null,
    damaged_atoms: null,
    returned_atoms: '0',
    variance: null,
    follow_up: null,
    origin: 'local_reference' as const,
  };
}
export async function createRequest(req: FastifyRequest, tx: RepositoryFactory, body: z.infer<typeof RequestCreate>) {
  const ctx = await access(req, tx, 'Request relief');
  notes(ctx, body.private_note);
  await references(req, tx, ctx, body.fields);
  if (body.fields.target.kind !== 'family')
    throw new AppError(503, 'RELIEF_CENTRE_DEPENDENCY_UNAVAILABLE', 'Centre recipients cannot be checked right now. Try again shortly.');
  const identity = await canonicalFamily(tx, body.fields.target.family_id);
  const cmd = await replay(req, tx, ctx.user.id, body.client_uuid, body);
  if (cmd.prior) {
    await scoped(req, tx, cmd.prior.resource_id, 'Request relief');
    markNoChange(req);
    return cmd.prior.result;
  }
  bound((await tx.repo(C.reliefRequests).count({ owner_user_id: identity.owner_user_id })) + 1);
  const row = await tx.repo(C.reliefRequests).insert({ ...initial(body.fields, identity), private_note: body.private_note });
  await record(req, tx, ctx.user.id, row, 'draft_create', true);
  return remember(req, tx, ctx.user.id, body.client_uuid, cmd.digest, row, 'request');
}
export async function editRequest(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof RequestEdit>) {
  const { ctx, row } = await scoped(req, tx, id, 'Request relief');
  notes(ctx, body.private_note);
  notes(ctx, row.private_note);
  await references(req, tx, ctx, body.fields);
  const cmd = await replay(req, tx, ctx.user.id, body.client_uuid, body);
  if (cmd.prior) {
    markNoChange(req);
    return cmd.prior.result;
  }
  assertVersion('relief_request', row, body.expected_version);
  if (row.phase !== 'draft') throw new AppError(409, 'RELIEF_NOT_DRAFT', 'Only draft requests can be edited');
  if (body.fields.target.kind !== 'family' || row.target.kind !== 'family' || body.fields.target.family_id !== row.target.family_id)
    throw new AppError(409, 'RELIEF_RECIPIENT_IMMUTABLE', 'Create another request for a different recipient');
  const identity = await canonicalFamily(tx, body.fields.target.family_id);
  if (identity.owner_account_id !== row.owner_account_id || identity.owner_user_id !== row.owner_user_id)
    throw new AppError(409, 'RELIEF_IDENTITY_CHANGED', 'Original recipient owner changed');
  const updated = await tx
    .repo(C.reliefRequests)
    .update(id, { ...initial(body.fields, identity), private_note: body.private_note }, row.version);
  await record(req, tx, ctx.user.id, updated, 'draft_edit', true);
  return remember(req, tx, ctx.user.id, body.client_uuid, cmd.digest, updated, 'request');
}
export async function own(req: FastifyRequest, tx: RepositoryFactory) {
  req.staffCtx = undefined;
  const who = await requireCitizen(req);
  const account = await tx.repo(C.residentAccounts).require(who.account.id);
  const user = await tx.repo(C.users).require(who.user.id);
  if (account.blocked || user.disabled_at) throw new AppError(403, 'ACCOUNT_BLOCKED', 'Current account unavailable');
  const family = await tx.repo(C.families).findOne({ owner_account_id: account.id });
  if (!family) throw new AppError(404, 'NOT_FOUND', 'No family is recorded for your account yet.');
  return { account, user, identity: await canonicalFamily(tx, family.id) };
}
export async function owned(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const who = await own(req, tx);
  const row = await tx.repo(C.reliefRequests).require(id);
  if (
    row.owner_user_id !== who.user.id ||
    row.owner_account_id !== who.account.id ||
    row.target.kind !== 'family' ||
    row.target.family_id !== who.identity.family_id
  )
    throw new AppError(404, 'NOT_FOUND', 'No own relief request');
  return { ...who, row };
}
export function projectOwn(req: FastifyRequest, row: RequestRow) {
  return {
    id: row.id,
    version: row.version,
    phase: row.phase,
    quantity: row.quantity,
    unit_code: row.unit_code,
    precision: row.precision,
    cycle_id: row.cycle_id,
    need: row.need,
    citizen_note: row.citizen_note,
    submitted: row.phase !== 'draft',
    entitlement: 'not_inferred' as const,
    issue_recorded: !!row.issued_at,
    receipt_recorded: !!row.received_at,
    recorded_received: null,
    recorded_damaged: null,
    origin: row.origin,
    dependency: req.server.deps.reliefAuthority.kind,
    server_time: time(req),
  };
}
export async function createOwn(req: FastifyRequest, tx: RepositoryFactory, body: Omit<z.infer<typeof RequestCreate>, 'private_note'>) {
  const who = await own(req, tx);
  if (body.fields.target.kind !== 'family' || body.fields.target.family_id !== who.identity.family_id)
    throw new AppError(404, 'NOT_FOUND', 'Only own family recipient');
  // Reference existence only; no warehouse balances, staff scope or eligibility are disclosed.
  const w = await tx.repo(C.reliefWarehouses).require(body.fields.warehouse_id);
  const i = await tx.repo(C.reliefItems).require(body.fields.item_id);
  const c = await tx.repo(C.reliefCycles).require(body.fields.cycle_id);
  if (w.office_id !== i.office_id || w.office_id !== c.office_id || w.barangay_id !== who.identity.barangay_id)
    throw new AppError(403, 'RELIEF_REFERENCE_SCOPE', 'Own barangay reference required');
  const cmd = await replay(req, tx, who.user.id, body.client_uuid, body);
  if (cmd.prior) {
    await owned(req, tx, cmd.prior.resource_id);
    markNoChange(req);
    return cmd.prior.result;
  }
  bound((await tx.repo(C.reliefRequests).count({ owner_user_id: who.user.id })) + 1);
  const row = await tx.repo(C.reliefRequests).insert(initial(body.fields, who.identity));
  await record(req, tx, who.user.id, row, 'citizen_draft_create', false);
  return remember(req, tx, who.user.id, body.client_uuid, cmd.digest, row, 'request');
}
export async function editOwn(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof OwnEdit>) {
  const who = await owned(req, tx, id);
  const row = who.row;
  if (body.fields.target && (body.fields.target.kind !== 'family' || body.fields.target.family_id !== who.identity.family_id))
    throw new AppError(404, 'NOT_FOUND', 'Only own family recipient');
  if (
    (body.fields.warehouse_id !== undefined && row.warehouse_id !== body.fields.warehouse_id) ||
    (body.fields.item_id !== undefined && row.item_id !== body.fields.item_id) ||
    (body.fields.cycle_id !== undefined && row.cycle_id !== body.fields.cycle_id) ||
    (body.fields.source !== undefined && row.source !== body.fields.source)
  )
    throw new AppError(409, 'RELIEF_REFERENCE_IMMUTABLE', 'Citizen edits retain original reference and source fields');
  const cmd = await replay(req, tx, who.user.id, body.client_uuid, body);
  if (cmd.prior) {
    markNoChange(req);
    return cmd.prior.result;
  }
  assertVersion('relief_request', row, body.expected_version);
  if (row.phase !== 'draft') throw new AppError(409, 'RELIEF_NOT_DRAFT', 'Only draft requests can be edited');
  const fields = {
    warehouse_id: row.warehouse_id,
    item_id: row.item_id,
    cycle_id: row.cycle_id,
    target: row.target,
    source: row.source,
    quantity: body.fields.quantity,
    need: body.fields.need,
    citizen_note: body.fields.citizen_note,
  };
  const updated = await tx
    .repo(C.reliefRequests)
    .update(id, { ...initial(fields, who.identity), private_note: row.private_note }, row.version);
  await record(req, tx, who.user.id, updated, 'citizen_draft_edit', false);
  return remember(req, tx, who.user.id, body.client_uuid, cmd.digest, updated, 'request');
}
export async function safeReliefExport(tx: RepositoryFactory, userId: string) {
  const account = await tx.repo(C.residentAccounts).findOne({ user_id: userId });
  const family = account ? await tx.repo(C.families).findOne({ owner_account_id: account.id }) : null;
  if (!family) return { drafts: [], operational_history: 'unavailable' as const };
  const rows = await tx.repo(C.reliefRequests).find({ where: { owner_user_id: userId, owner_account_id: account!.id }, limit: 501 });
  bound(rows.length);
  return {
    drafts: rows
      .filter((r) => r.target.kind === 'family' && r.target.family_id === family.id)
      .map((r) => ({
        id: r.id,
        version: r.version,
        phase: r.phase,
        quantity: r.quantity,
        need: r.need,
        citizen_note: r.citizen_note,
        origin: r.origin,
      })),
    operational_history: 'unavailable' as const,
  };
}
export async function submit(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  body: { client_uuid: string; expected_version: number },
  citizen = false,
) {
  const ownedRow = citizen ? await owned(req, tx, id) : null;
  const staff = citizen ? null : await scoped(req, tx, id, 'Request relief');
  const row = ownedRow?.row ?? staff!.row;
  const actor = ownedRow?.user.id ?? staff!.ctx.user.id;
  const cmd = await replay(req, tx, actor, body.client_uuid, body);
  if (cmd.prior) {
    markNoChange(req);
    return cmd.prior.result;
  }
  assertVersion('relief_request', row, body.expected_version);
  if (row.phase !== 'draft') throw new AppError(409, 'RELIEF_NOT_DRAFT', 'Only a draft may be submitted');
  // Deliberately unavailable until the separate approved operational adapter/protocol exists.
  await req.server.deps.reliefAuthority.authorize(tx, {
    operation: 'submit',
    actor_user_id: actor,
    acting_person_id: staff?.ctx.person.id ?? actor,
    warehouse_id: row.warehouse_id,
    item_id: row.item_id,
    cycle_id: row.cycle_id,
    family_id: row.target.kind === 'family' ? row.target.family_id : null,
    centre_id: row.target.kind === 'centre' ? row.target.centre_id : null,
    person_keys: row.person_keys,
    request_id: id,
  });
  throw new AppError(
    503,
    'RELIEF_EXECUTION_NOT_AVAILABLE',
    'Operational submission protocol is not implemented or approved; durable draft preserved',
  );
}
export async function unavailableMovement(
  req: FastifyRequest,
  tx: RepositoryFactory,
  warehouseId: string,
  itemId: string,
  operation: Parameters<typeof req.server.deps.reliefAuthority.authorize>[1]['operation'],
) {
  const ctx = await access(req, tx, operation === 'receive_stock' ? 'Receive stock' : 'Adjust stock');
  const w = await warehouse(tx, ctx, warehouseId);
  const i = await tx.repo(C.reliefItems).require(itemId);
  office(ctx, i.office_id);
  if (w.office_id !== i.office_id) throw new AppError(409, 'RELIEF_REFERENCE_OFFICE', 'Item belongs to another office');
  if (ctx.viewingAs) throw new AppError(403, 'RELIEF_ACTUAL_ACTOR_REQUIRED', 'Physical operations require the actual actor');
  await req.server.deps.reliefAuthority.authorize(tx, {
    operation,
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    warehouse_id: warehouseId,
    item_id: itemId,
    cycle_id: null,
    family_id: null,
    centre_id: null,
    person_keys: [],
    request_id: null,
  });
  throw new AppError(503, 'RELIEF_EXECUTION_NOT_AVAILABLE', 'Physical stock protocol is not implemented or approved');
}
export async function warehouseReference(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  data: Omit<WarehouseRow, 'id' | 'version' | 'created_at' | 'updated_at'>,
) {
  office(ctx, data.office_id);
  await tx.repo(C.offices).require(data.office_id);
  assertInScope(ctx.person, 'sakuna', (await tx.repo(C.barangays).require(data.barangay_id)).name);
  provenance(req, data.provenance);
}
export function provenance(req: FastifyRequest, source: { checked_at: string; expires_at: string }) {
  const n = Date.parse(time(req));
  if (
    Date.parse(source.checked_at) > n ||
    Date.parse(source.expires_at) <= n ||
    Date.parse(source.checked_at) >= Date.parse(source.expires_at)
  )
    throw new AppError(
      422,
      'RELIEF_SOURCE_NOT_CURRENT',
      'Where this reference came from cannot be confirmed. Reload the page and choose it again.',
    );
}
