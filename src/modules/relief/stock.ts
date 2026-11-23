import type { FastifyRequest } from 'fastify';
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { access, warehouse, office } from './service.ts';
import { can } from '../access/engine.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { hash } from '../damage/service.ts';
import { atoms, decimal, positive } from './quantity.ts';
import {
  StockReceipt,
  StockAdjustment,
  StockOriginal,
  StockMovement,
  type AdjustBodyType,
  type StockBody,
  type StockLotType,
} from './stock-schemas.ts';
import { assertWithin } from '../../lib/row-limits.ts';

type Context = Awaited<ReturnType<typeof access>>;
const now = (req: FastifyRequest) => req.server.deps.clock.now().toISOString();
const permitted = (ctx: Context, action: string) => can(ctx.person, 'sakuna', 'Relief & logistics', action);
const actual = (ctx: Context) => {
  if (ctx.viewingAs) throw new AppError(403, 'RELIEF_ACTUAL_ACTOR_REQUIRED', 'Use the actual staff identity for stock commands');
};
async function refs(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'View') {
  const ctx = await access(req, tx, action),
    lot = await tx.repo(C.reliefLots).require(id),
    w = await warehouse(tx, ctx, lot.warehouse_id),
    i = await tx.repo(C.reliefItems).require(lot.item_id);
  office(ctx, i.office_id);
  if (i.office_id !== w.office_id) throw new AppError(409, 'RELIEF_REFERENCE_OFFICE', 'Item and warehouse offices differ');
  return { ctx, lot, w, i };
}
const opening = (tx: RepositoryFactory, id: string) => tx.repo(C.reliefStockMovements).findOne({ lot_id: id, kind: 'stock_opening' });
async function explicitlyAssigned(tx: RepositoryFactory, ctx: Context, warehouseId: string, officeId: string) {
  const acl = await tx.repo(C.reliefAccess).findOne({ person_id: ctx.person.id });
  return !!acl?.office_ids.includes(officeId) && acl.warehouse_ids.includes(warehouseId);
}
export async function stockLot(req: FastifyRequest, tx: RepositoryFactory, id: string): Promise<StockLotType> {
  const { ctx, lot, w, i } = await refs(req, tx, id),
    op = await opening(tx, id),
    known = !!op,
    p = i.precision;
  const unit = { unit_code: lot.unit_code, precision: lot.precision, item_version: i.version };
  const reasons: StockLotType['receive']['reasons'] = [];
  const adjustReasons: NonNullable<StockLotType['adjust']>['reasons'] = [];
  if (!permitted(ctx, 'Adjust stock') || ctx.viewingAs) adjustReasons.push('ACTION_REQUIRED');
  if (!(await explicitlyAssigned(tx, ctx, w.id, w.office_id))) adjustReasons.push('ASSIGNMENT_REQUIRED');
  const declared = StockReceipt.safeParse(op);
  if (
    !declared.success ||
    declared.data.item_id !== lot.item_id ||
    declared.data.warehouse_id !== lot.warehouse_id ||
    declared.data.unit.unit_code !== lot.unit_code ||
    declared.data.unit.precision !== lot.precision
  )
    adjustReasons.push('OPENING_UNKNOWN');
  if (!w.active || !i.active) adjustReasons.push('REFERENCE_INACTIVE');
  if (i.unit_code !== lot.unit_code || i.precision !== lot.precision) adjustReasons.push('UNIT_CHANGED');
  if (!known) reasons.push('OPENING_UNKNOWN');
  if (!permitted(ctx, 'Receive stock') || ctx.viewingAs) reasons.push('ACTION_REQUIRED');
  if (!w.active || !i.active) reasons.push('REFERENCE_INACTIVE');
  if (i.unit_code !== lot.unit_code || i.precision !== lot.precision) reasons.push('UNIT_CHANGED');
  if (lot.expiry_kind === 'unknown') reasons.push('EXPIRY_UNKNOWN');
  if (lot.expiry_kind === 'known' && lot.expires_on! < now(req).slice(0, 10)) reasons.push('EXPIRED');
  // Always format stored atom counts using the LOT snapshot, never a changed item's new precision.
  const quantity = (v: string) => decimal(BigInt(v), lot.precision),
    on = BigInt(lot.on_hand_atoms),
    reserved = BigInt(lot.reserved_atoms),
    quarantined = BigInt(lot.quarantined_atoms),
    available = on - reserved - quarantined;
  if (known && (available < 0n || on < 0n || reserved < 0n || quarantined < 0n))
    throw new AppError(
      503,
      'RELIEF_EXECUTION_NOT_AVAILABLE',
      'The recorded stock figures do not add up, so stock actions are paused. Contact the system administrator.',
    );
  return {
    lot_id: lot.id,
    lot_version: lot.version,
    warehouse: { id: w.id, version: w.version, office_id: w.office_id, name: w.name, barangay_id: w.barangay_id },
    item: { id: i.id, version: i.version, office_id: i.office_id, name: i.name, unit_code: i.unit_code, precision: p, active: i.active },
    lot_code: lot.lot_code,
    unit,
    expiry_kind: lot.expiry_kind,
    expires_on: lot.expires_on,
    opening: op
      ? {
          state: 'declared',
          declaration: {
            command_uuid: op.command_uuid,
            movement_id: op.movement_id,
            quantity: op.quantity,
            unit: op.unit,
            source: op.source,
            occurred_at: op.occurred_at,
            recorded_at: op.recorded_at,
            actor_user_id: op.actor_user_id,
            acting_person_id: op.acting_person_id,
          },
        }
      : { state: 'unknown', declaration: null },
    balance: {
      on_hand: known ? quantity(lot.on_hand_atoms) : null,
      reserved: known ? quantity(lot.reserved_atoms) : null,
      quarantined: known ? quantity(lot.quarantined_atoms) : null,
      available: known ? quantity(available.toString()) : null,
      low_stock: known && i.unit_code === lot.unit_code && i.precision === lot.precision ? available <= atoms(i.low_buffer, p) : null,
    },
    adjust: { allowed: adjustReasons.length === 0, reasons: adjustReasons },
    receive: { allowed: reasons.length === 0, reasons },
    server_time: now(req),
  };
}
export async function stockContext(req: FastifyRequest, tx: RepositoryFactory) {
  const ctx = await access(req, tx),
    candidates = await tx
      .repo(C.reliefWarehouses)
      .find({ in: { ...(ctx.offices ? { office_id: ctx.offices } : {}), ...(ctx.warehouses ? { id: ctx.warehouses } : {}) }, limit: 501 });
  assertWithin(candidates.length, 500, 'relief records', {
    message: 'Narrow reference scope',
    legacy: { code: 'RELIEF_LOCAL_LIMIT', status: 409 },
  });
  const warehouses = [];
  for (const candidate of candidates) {
    try {
      const w = await warehouse(tx, ctx, candidate.id);
      warehouses.push({ id: w.id, version: w.version, office_id: w.office_id, name: w.name, barangay_id: w.barangay_id });
    } catch (e) {
      if (e instanceof AppError && e.statusCode === 403) continue;
      throw e;
    }
  }
  const assignment = await tx.repo(C.reliefAccess).findOne({ person_id: ctx.person.id });
  const mayAdjust =
    !ctx.viewingAs &&
    permitted(ctx, 'Adjust stock') &&
    warehouses.some((w) => assignment?.office_ids.includes(w.office_id) && assignment.warehouse_ids.includes(w.id));
  const items = await tx.repo(C.reliefItems).find({ in: { office_id: [...new Set(warehouses.map((w) => w.office_id))] }, limit: 501 });
  assertWithin(items.length, 500, 'relief records', { message: 'Narrow item scope', legacy: { code: 'RELIEF_LOCAL_LIMIT', status: 409 } });
  return {
    contract: 'S07-STOCK-1' as const,
    capabilities: {
      adjust_stock: mayAdjust,
      view_inventory: true,
      receive_stock: !ctx.viewingAs && permitted(ctx, 'Receive stock'),
      declare_opening: !ctx.viewingAs && permitted(ctx, 'Declare opening stock'),
      view_ledger: true,
      recover_own_commands: !ctx.viewingAs && (permitted(ctx, 'Receive stock') || permitted(ctx, 'Declare opening stock') || mayAdjust),
    },
    dependencies: { stock_recording: 'available' as const, entitlement: 'unavailable' as const, distribution: 'unavailable' as const },
    warehouses,
    items: items.map((i) => ({
      id: i.id,
      version: i.version,
      office_id: i.office_id,
      name: i.name,
      unit_code: i.unit_code,
      precision: i.precision,
      active: i.active,
    })),
  };
}
export async function stockCommand(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  body: StockBody,
  kind: 'stock_opening' | 'stock_receive',
) {
  const action = kind === 'stock_opening' ? 'Declare opening stock' : 'Receive stock';
  const { ctx, lot, w, i } = await refs(req, tx, id, action);
  actual(ctx);
  if (
    (await tx.repo(C.reliefPhysicalCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid })) ||
    (await tx.repo(C.reliefCoverageCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid }))
  )
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for coverage or a decision. Start again from the page.');
  if (await tx.repo(C.reliefRuleCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid }))
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a rule or mapping. Start again from the page.');
  const digest = hash({ path: req.routeOptions.url, params: req.params, acting_person: ctx.person.id, body }),
    prior = await tx.repo(C.reliefCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid });
  if (prior) {
    if (prior.digest !== digest || prior.resource_kind !== kind)
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already sent with different details. Start again from the page.');
    markNoChange(req);
    return { original: StockReceipt.parse(prior.result), current: await stockLot(req, tx, id), server_time: now(req) };
  }
  assertVersion('relief_lot', lot, body.expected_version);
  if (i.version !== body.expected_item_version || i.unit_code !== lot.unit_code || i.precision !== lot.precision)
    throw new AppError(409, 'RELIEF_STOCK_UNIT_CHANGED', 'Reload the current lot and item unit revision');
  if (!i.active || !w.active)
    throw new AppError(422, 'RELIEF_STOCK_RECEIVE_UNSUPPORTED', 'Item or warehouse is inactive', { reason: 'REFERENCE_INACTIVE' });
  if (Date.parse(body.fields.occurred_at) > Date.parse(now(req)))
    throw new AppError(422, 'RELIEF_STOCK_RECEIVE_UNSUPPORTED', 'Occurred time must not be in the future', { reason: 'OCCURRED_AT' });
  const existing = await opening(tx, id),
    q = atoms(body.fields.quantity, lot.precision),
    before = {
      on_hand: existing ? decimal(BigInt(lot.on_hand_atoms), lot.precision) : null,
      reserved: existing ? decimal(BigInt(lot.reserved_atoms), lot.precision) : null,
      quarantined: existing ? decimal(BigInt(lot.quarantined_atoms), lot.precision) : null,
    };
  if (kind === 'stock_opening') {
    if (
      existing ||
      (await tx.repo(C.reliefStockMovements).count({ lot_id: id })) ||
      BigInt(lot.on_hand_atoms) !== 0n ||
      BigInt(lot.reserved_atoms) !== 0n ||
      BigInt(lot.quarantined_atoms) !== 0n
    )
      throw new AppError(409, 'RELIEF_OPENING_ALREADY_DECLARED', 'Opening cannot reset existing stock or movements');
  } else {
    if (!existing) throw new AppError(409, 'RELIEF_OPENING_UNKNOWN', 'Declare a sourced opening before receiving');
    positive(q);
    if (
      !('condition' in body.fields) ||
      body.fields.condition !== 'usable' ||
      atoms(body.fields.damaged, lot.precision) !== 0n ||
      lot.expiry_kind === 'unknown' ||
      (lot.expiry_kind === 'known' && lot.expires_on! < now(req).slice(0, 10))
    )
      throw new AppError(
        422,
        'RELIEF_STOCK_RECEIVE_UNSUPPORTED',
        'Only usable, undamaged, current-expiry or not-applicable stock is supported',
      );
  }
  const on = kind === 'stock_opening' ? q : BigInt(lot.on_hand_atoms) + q,
    r = BigInt(lot.reserved_atoms),
    qu = BigInt(lot.quarantined_atoms);
  if (on - r - qu < 0n) throw new AppError(409, 'RELIEF_QUANTITY', 'Stock would become negative');
  atoms(decimal(on, lot.precision), lot.precision);
  const updated = await tx.repo(C.reliefLots).update(id, { on_hand_atoms: on.toString() }, lot.version),
    movement_id = req.server.deps.ids.uuid();
  const result = StockReceipt.parse({
    command_uuid: body.client_uuid,
    kind,
    movement_id,
    lot_id: id,
    warehouse_id: w.id,
    item_id: i.id,
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    quantity: decimal(q, lot.precision),
    unit: { unit_code: lot.unit_code, precision: lot.precision, item_version: body.expected_item_version },
    lot_before_version: lot.version,
    lot_after_version: updated.version,
    before,
    after: { on_hand: decimal(on, lot.precision), reserved: decimal(r, lot.precision), quarantined: decimal(qu, lot.precision) },
    occurred_at: body.fields.occurred_at,
    recorded_at: now(req),
  });
  await tx.repo(C.reliefStockMovements).insert({
    ...result,
    id: movement_id,
    source: body.fields.source,
    reason: body.fields.reason,
    provider: 'provider' in body.fields ? body.fields.provider : null,
  });
  await tx
    .repo(C.reliefCommands)
    .insert({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid, digest, resource_kind: kind, resource_id: id, result });
  await appendAudit(tx, req, {
    action: 'relief.' + kind,
    entity: 'relief_lot',
    entity_id: id,
    after: { command_uuid: body.client_uuid, movement_id, lot_version: updated.version, quantity: result.quantity },
  });
  return { original: result, current: await stockLot(req, tx, id), server_time: now(req) };
}
export async function adjustStock(req: FastifyRequest, tx: RepositoryFactory, id: string, body: AdjustBodyType) {
  const { ctx, lot, w, i } = await refs(req, tx, id, 'Adjust stock');
  actual(ctx);
  if (!(await explicitlyAssigned(tx, ctx, w.id, w.office_id)))
    throw new AppError(
      403,
      'RELIEF_WAREHOUSE_OUT_OF_SCOPE',
      'Explicit inventory office and warehouse assignment required, including administrators',
    );
  if (
    (await tx.repo(C.reliefPhysicalCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid })) ||
    (await tx.repo(C.reliefCoverageCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid })) ||
    (await tx.repo(C.reliefRuleCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid })) ||
    (await tx.repo(C.reliefIntakeCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid }))
  )
    throw new AppError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'This request was already used for a different relief action. Start again from the page.',
    );
  const digest = hash({ path: req.routeOptions.url, params: req.params, acting_person: ctx.person.id, body }),
    prior = await tx.repo(C.reliefCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid });
  if (prior) {
    if (prior.digest !== digest || prior.resource_kind !== 'stock_adjustment')
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already sent with different details. Start again from the page.');
    markNoChange(req);
    return { original: StockAdjustment.parse(prior.result), current: await stockLot(req, tx, id), server_time: now(req) };
  }
  assertVersion('relief_lot', lot, body.expected_version);
  if (i.version !== body.expected_item_version || i.unit_code !== lot.unit_code || i.precision !== lot.precision)
    throw new AppError(409, 'RELIEF_STOCK_UNIT_CHANGED', 'Reload the current lot and item unit revision');
  if (!i.active || !w.active)
    throw new AppError(422, 'RELIEF_STOCK_ADJUST_UNSUPPORTED', 'Item or warehouse is inactive', { reason: 'REFERENCE_INACTIVE' });
  if (Date.parse(body.fields.occurred_at) > Date.parse(now(req)))
    throw new AppError(422, 'RELIEF_STOCK_ADJUST_UNSUPPORTED', 'Occurred time must not be in the future', { reason: 'OCCURRED_AT' });
  const op = StockReceipt.safeParse(await opening(tx, id));
  if (
    !op.success ||
    op.data.item_id !== lot.item_id ||
    op.data.warehouse_id !== lot.warehouse_id ||
    op.data.unit.unit_code !== lot.unit_code ||
    op.data.unit.precision !== lot.precision
  )
    throw new AppError(409, 'RELIEF_OPENING_UNKNOWN', 'A compatible sourced opening is required before correction');
  const on = BigInt(lot.on_hand_atoms),
    r = BigInt(lot.reserved_atoms),
    qu = BigInt(lot.quarantined_atoms),
    counted = atoms(body.fields.counted_on_hand, lot.precision);
  if (on < 0n || r < 0n || qu < 0n || on - r - qu < 0n)
    throw new AppError(
      503,
      'RELIEF_EXECUTION_NOT_AVAILABLE',
      'The recorded stock figures do not add up, so stock actions are paused. Contact the system administrator.',
    );
  if (counted < r + qu)
    throw new AppError(409, 'RELIEF_QUANTITY', 'Counted total cannot reduce held or quarantined stock', {
      minimum_on_hand: decimal(r + qu, lot.precision),
    });
  const quantity = decimal(counted - on, lot.precision);
  atoms(quantity, lot.precision, true);
  const changed = counted !== on,
    before = { on_hand: decimal(on, lot.precision), reserved: decimal(r, lot.precision), quarantined: decimal(qu, lot.precision) },
    after = { ...before, on_hand: decimal(counted, lot.precision) };
  const updated = changed ? await tx.repo(C.reliefLots).update(id, { on_hand_atoms: counted.toString() }, lot.version) : lot,
    movement_id = changed ? req.server.deps.ids.uuid() : null;
  const original = StockAdjustment.parse({
    command_uuid: body.client_uuid,
    kind: 'stock_adjustment',
    movement_id,
    changed,
    lot_id: id,
    warehouse_id: w.id,
    item_id: i.id,
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    counted_on_hand: after.on_hand,
    quantity,
    unit: { unit_code: lot.unit_code, precision: lot.precision, item_version: i.version },
    lot_before_version: lot.version,
    lot_after_version: updated.version,
    before,
    after,
    source: body.fields.source,
    reason: body.fields.reason,
    occurred_at: body.fields.occurred_at,
    recorded_at: now(req),
  });
  if (movement_id)
    await tx.repo(C.reliefStockMovements).insert({ ...StockMovement.parse({ ...original, movement_id, provider: null }), id: movement_id });
  await tx.repo(C.reliefCommands).insert({
    actor_user_id: ctx.user.id,
    client_uuid: body.client_uuid,
    digest,
    resource_kind: 'stock_adjustment',
    resource_id: id,
    result: original,
  });
  await appendAudit(tx, req, {
    action: 'relief.stock_adjustment',
    entity: 'relief_lot',
    entity_id: id,
    before,
    after: { ...original, source: body.fields.source, reason: body.fields.reason },
  });
  return { original, current: await stockLot(req, tx, id), server_time: now(req) };
}
export async function recoverStock(req: FastifyRequest, tx: RepositoryFactory, uuid: string) {
  const ctx = await access(req, tx);
  actual(ctx);
  const cmd = await tx.repo(C.reliefCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid });
  if (!cmd || !['stock_opening', 'stock_receive', 'stock_adjustment'].includes(cmd.resource_kind))
    throw new AppError(404, 'NOT_FOUND', 'No own stock command');
  const original = StockOriginal.parse(cmd.result);
  if (original.acting_person_id !== ctx.person.id) throw new AppError(404, 'NOT_FOUND', 'No own acting-person command');
  const scoped = await refs(
    req,
    tx,
    original.lot_id,
    original.kind === 'stock_opening' ? 'Declare opening stock' : original.kind === 'stock_adjustment' ? 'Adjust stock' : 'Receive stock',
  );
  if (original.kind === 'stock_adjustment' && !(await explicitlyAssigned(tx, scoped.ctx, scoped.w.id, scoped.w.office_id)))
    throw new AppError(
      403,
      'RELIEF_WAREHOUSE_OUT_OF_SCOPE',
      'Explicit inventory office and warehouse assignment required, including administrators',
    );
  return { original, current: await stockLot(req, tx, original.lot_id), server_time: now(req) };
}
export async function inventory(
  req: FastifyRequest,
  tx: RepositoryFactory,
  q: { warehouse_id: string; item_id?: string; limit: number; cursor?: string },
) {
  const ctx = await access(req, tx),
    w = await warehouse(tx, ctx, q.warehouse_id);
  if (q.item_id) {
    const i = await tx.repo(C.reliefItems).require(q.item_id);
    office(ctx, i.office_id);
    if (i.office_id !== w.office_id) throw new AppError(409, 'RELIEF_REFERENCE_OFFICE', 'Item belongs to another office');
  }
  const page = await tx
    .repo(C.reliefLots)
    .list({ where: { warehouse_id: q.warehouse_id, ...(q.item_id ? { item_id: q.item_id } : {}) }, limit: q.limit, cursor: q.cursor });
  return { ...page, items: await Promise.all(page.items.map((l) => stockLot(req, tx, l.id))), server_time: now(req) };
}
export async function ledger(
  req: FastifyRequest,
  tx: RepositoryFactory,
  item_id: string,
  q: { warehouse_id: string; lot_id?: string; limit: number; cursor?: string },
) {
  const ctx = await access(req, tx),
    w = await warehouse(tx, ctx, q.warehouse_id),
    i = await tx.repo(C.reliefItems).require(item_id);
  office(ctx, i.office_id);
  if (i.office_id !== w.office_id) throw new AppError(409, 'RELIEF_REFERENCE_OFFICE', 'Item belongs to another office');
  if (q.lot_id) {
    const s = await refs(req, tx, q.lot_id);
    if (s.lot.item_id !== item_id || s.lot.warehouse_id !== w.id) throw new AppError(404, 'NOT_FOUND', 'No matching scoped lot');
  }
  const page = await tx
    .repo(C.reliefStockMovements)
    .list({ where: { warehouse_id: w.id, item_id, ...(q.lot_id ? { lot_id: q.lot_id } : {}) }, limit: q.limit, cursor: q.cursor });
  return { ...page, server_time: now(req) };
}
