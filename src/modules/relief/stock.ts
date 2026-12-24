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
  StockExpiry,
  StockOriginal,
  StockMovement,
  StockQuarantine,
  StockTransfer,
  type AdjustBodyType,
  type ExpiryBodyType,
  type QuarantineBodyType,
  type TransferBodyType,
  type StockBody,
  type StockLotType,
} from './stock-schemas.ts';
import type { ItemRow, LotRow } from './schemas.ts';
import { ReadAhead } from '../../lib/read-ahead.ts';
import { assertWithin } from '../../lib/row-limits.ts';
import { manilaDate } from '../../lib/time.ts';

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
/** A sourced opening for this very lot, item, warehouse and unit: the stock in it has been counted. */
async function compatibleOpening(tx: RepositoryFactory, lot: LotRow) {
  const op = StockReceipt.safeParse(await opening(tx, lot.id));
  return (
    op.success &&
    op.data.item_id === lot.item_id &&
    op.data.warehouse_id === lot.warehouse_id &&
    op.data.unit.unit_code === lot.unit_code &&
    op.data.unit.precision === lot.precision
  );
}
/** Past its expiry date today, in Manila: the UTC day would keep a batch usable until 8 AM the morning after. */
const expired = (req: FastifyRequest, lot: LotRow) =>
  lot.expiry_kind === 'known' && lot.expires_on! < manilaDate(req.server.deps.clock.now());
/**
 * Stage C (21 Dec 2026): how much of an item a warehouse can give now, in the item's atoms. The available stock (on
 * hand less reserved and set aside) of its counted batches in the item's unit whose expiry is known and not past
 * `today` (a Manila day), or does not apply. A plan is checked against it and shown against it; it reserves nothing.
 */
export async function giveableAtoms(tx: RepositoryFactory, warehouseId: string, item: ItemRow, today: string) {
  const lots = await tx.repo(C.reliefLots).find({ where: { warehouse_id: warehouseId, item_id: item.id }, limit: 501 });
  assertWithin(lots.length, 500, 'stock batches', { message: 'Too many stock batches of this item in this warehouse to add up here' });
  let total = 0n;
  for (const lot of lots) {
    if (lot.unit_code !== item.unit_code || lot.precision !== item.precision) continue;
    if (lot.expiry_kind === 'unknown' || (lot.expiry_kind === 'known' && (lot.expires_on ?? '') < today)) continue;
    if (!(await compatibleOpening(tx, lot))) continue;
    const available = BigInt(lot.on_hand_atoms) - BigInt(lot.reserved_atoms) - BigInt(lot.quarantined_atoms);
    if (available > 0n) total += available;
  }
  return total;
}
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
  const expiryReasons: NonNullable<StockLotType['record_expiry']>['reasons'] = [];
  if (!permitted(ctx, 'Adjust stock') || ctx.viewingAs) adjustReasons.push('ACTION_REQUIRED');
  if (!(await explicitlyAssigned(tx, ctx, w.id, w.office_id))) adjustReasons.push('ASSIGNMENT_REQUIRED');
  for (const r of adjustReasons) if (r === 'ACTION_REQUIRED' || r === 'ASSIGNMENT_REQUIRED') expiryReasons.push(r);
  if (lot.expiry_kind !== 'unknown') expiryReasons.push('EXPIRY_ALREADY_RECORDED');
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
  if (expired(req, lot)) reasons.push('EXPIRED');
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
  // A transfer follows the count-correction rules, except that stock may leave an archived warehouse.
  const transferReasons: NonNullable<StockLotType['transfer']>['reasons'] = adjustReasons.filter((r) => r !== 'REFERENCE_INACTIVE');
  if (!i.active) transferReasons.push('REFERENCE_INACTIVE');
  if (lot.expiry_kind === 'unknown') transferReasons.push('EXPIRY_UNKNOWN');
  if (expired(req, lot)) transferReasons.push('EXPIRED');
  if (known && available <= 0n) transferReasons.push('NOTHING_AVAILABLE');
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
    transfer: { allowed: transferReasons.length === 0, reasons: transferReasons },
    record_expiry: { allowed: expiryReasons.length === 0, reasons: expiryReasons },
    receive: { allowed: reasons.length === 0, reasons },
    server_time: now(req),
  };
}
/** What `stockLot` reads of each of these batches, read together, for a figure over many of them. */
export async function lotsAhead(tx: RepositoryFactory, lots: readonly LotRow[]) {
  const ahead = new ReadAhead(tx);
  ahead.keep(C.reliefLots, lots);
  await ahead.byId(
    C.reliefItems,
    lots.map((l) => l.item_id),
  );
  await ahead.oneEach(
    C.reliefStockMovements,
    'lot_id',
    lots.map((l) => l.id),
    { kind: 'stock_opening' },
  );
  return ahead;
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
      warehouses.push({
        id: w.id,
        version: w.version,
        office_id: w.office_id,
        name: w.name,
        barangay_id: w.barangay_id,
        active: w.active,
        address: w.address ?? null,
        description: w.description ?? null,
      });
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
      quarantine_stock: mayAdjust,
      transfer_stock: mayAdjust,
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
      category: i.category ?? null,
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
  // Nothing is received or opened into an archived (inactive) warehouse, or for an inactive item. `inactive` says which.
  if (!w.active)
    throw new AppError(422, 'RELIEF_STOCK_RECEIVE_UNSUPPORTED', 'This warehouse is archived, so no stock can be received into it', {
      reason: 'REFERENCE_INACTIVE',
      inactive: 'warehouse',
    });
  if (!i.active)
    throw new AppError(422, 'RELIEF_STOCK_RECEIVE_UNSUPPORTED', 'This item is no longer in use, so no stock can be received for it', {
      reason: 'REFERENCE_INACTIVE',
      inactive: 'item',
    });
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
    if (!('condition' in body.fields) || body.fields.condition !== 'usable' || atoms(body.fields.damaged, lot.precision) !== 0n)
      throw new AppError(422, 'RELIEF_STOCK_RECEIVE_UNSUPPORTED', 'Only usable, undamaged stock can be received', { reason: 'CONDITION' });
    // Server items (25 Dec 2026): a delivery whose expiry is not known yet is recorded, so the warehouse count is right.
    // None of it can be given, held or moved until the expiry is recorded (recordExpiry).
    if (expired(req, lot))
      throw new AppError(
        422,
        'RELIEF_STOCK_RECEIVE_UNSUPPORTED',
        'This batch is past its expiry date, so no stock can be received into it',
        { reason: 'EXPIRED' },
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
    ...(kind === 'stock_receive' ? { reference: ('reference' in body.fields ? body.fields.reference : null) ?? null } : {}),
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
const outOfScope = () =>
  new AppError(
    403,
    'RELIEF_WAREHOUSE_OUT_OF_SCOPE',
    'Explicit inventory office and warehouse assignment required, including administrators',
  );
/**
 * What every inventory command (count correction, set aside or release, transfer) checks first: Adjust stock, the
 * actual staff identity (never view-as), an explicit office and warehouse assignment for the lot's warehouse (Super
 * Admin included), and a client_uuid that no other relief command used. Then the digest and any earlier command with it.
 */
async function inventoryCommand(req: FastifyRequest, tx: RepositoryFactory, id: string, body: { client_uuid: string }) {
  const s = await refs(req, tx, id, 'Adjust stock');
  actual(s.ctx);
  if (!(await explicitlyAssigned(tx, s.ctx, s.w.id, s.w.office_id))) throw outOfScope();
  const own = { actor_user_id: s.ctx.user.id, client_uuid: body.client_uuid };
  if (
    (await tx.repo(C.reliefPhysicalCommands).findOne(own)) ||
    (await tx.repo(C.reliefCoverageCommands).findOne(own)) ||
    (await tx.repo(C.reliefRuleCommands).findOne(own)) ||
    (await tx.repo(C.reliefIntakeCommands).findOne(own))
  )
    throw new AppError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'This request was already used for a different relief action. Start again from the page.',
    );
  const digest = hash({ path: req.routeOptions.url, params: req.params, acting_person: s.ctx.person.id, body }),
    prior = await tx.repo(C.reliefCommands).findOne(own);
  return { ...s, digest, prior };
}
/** An earlier command with this client_uuid: the same request again answers it; anything else is a conflict. */
function replayed(req: FastifyRequest, prior: { digest: string; resource_kind: string }, digest: string, kinds: readonly string[]) {
  if (prior.digest !== digest || !kinds.includes(prior.resource_kind))
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already sent with different details. Start again from the page.');
  markNoChange(req);
}
/** The stored figures of a lot; 503 when they do not add up, as for every stock action. */
function figures(lot: LotRow) {
  const on = BigInt(lot.on_hand_atoms),
    r = BigInt(lot.reserved_atoms),
    qu = BigInt(lot.quarantined_atoms);
  if (on < 0n || r < 0n || qu < 0n || on - r - qu < 0n)
    throw new AppError(
      503,
      'RELIEF_EXECUTION_NOT_AVAILABLE',
      'The recorded stock figures do not add up, so stock actions are paused. Contact the system administrator.',
    );
  return { on, r, qu, available: on - r - qu };
}
const shown = (lot: LotRow, on: bigint, r: bigint, qu: bigint) => ({
  on_hand: decimal(on, lot.precision),
  reserved: decimal(r, lot.precision),
  quarantined: decimal(qu, lot.precision),
});
export async function adjustStock(req: FastifyRequest, tx: RepositoryFactory, id: string, body: AdjustBodyType) {
  const { ctx, lot, w, i, digest, prior } = await inventoryCommand(req, tx, id, body);
  if (prior) {
    replayed(req, prior, digest, ['stock_adjustment']);
    return { original: StockAdjustment.parse(prior.result), current: await stockLot(req, tx, id), server_time: now(req) };
  }
  assertVersion('relief_lot', lot, body.expected_version);
  if (i.version !== body.expected_item_version || i.unit_code !== lot.unit_code || i.precision !== lot.precision)
    throw new AppError(409, 'RELIEF_STOCK_UNIT_CHANGED', 'Reload the current lot and item unit revision');
  if (!i.active || !w.active)
    throw new AppError(422, 'RELIEF_STOCK_ADJUST_UNSUPPORTED', 'Item or warehouse is inactive', { reason: 'REFERENCE_INACTIVE' });
  if (Date.parse(body.fields.occurred_at) > Date.parse(now(req)))
    throw new AppError(422, 'RELIEF_STOCK_ADJUST_UNSUPPORTED', 'Occurred time must not be in the future', { reason: 'OCCURRED_AT' });
  if (!(await compatibleOpening(tx, lot)))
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
/**
 * Server items (25 Dec 2026): records when a batch made as "expiry not known yet" expires, or that expiry does not apply,
 * with the count-correction rules (inventoryCommand). Once only: a recorded expiry is never changed here, so an expired
 * batch can't be made current. No quantity moves, so the ledger gains no row; the audit log keeps who, what and why.
 */
export async function recordExpiry(req: FastifyRequest, tx: RepositoryFactory, id: string, body: ExpiryBodyType) {
  const { ctx, lot, w, i, digest, prior } = await inventoryCommand(req, tx, id, body);
  if (prior) {
    replayed(req, prior, digest, ['stock_expiry']);
    return { original: StockExpiry.parse(prior.result), current: await stockLot(req, tx, id), server_time: now(req) };
  }
  assertVersion('relief_lot', lot, body.expected_version);
  if (lot.expiry_kind !== 'unknown')
    throw new AppError(409, 'RELIEF_EXPIRY_ALREADY_RECORDED', 'The expiry of this batch is already recorded and can’t be changed');
  const expires_on = body.expires_on ?? null;
  if ((body.expiry_kind === 'known') !== !!expires_on)
    throw new AppError(422, 'RELIEF_EXPIRY_REQUIRED', 'Known expiry requires date; not applicable must omit it');
  const updated = await tx.repo(C.reliefLots).update(id, { expiry_kind: body.expiry_kind, expires_on }, lot.version);
  const original = StockExpiry.parse({
    command_uuid: body.client_uuid,
    kind: 'stock_expiry',
    lot_id: id,
    warehouse_id: w.id,
    item_id: i.id,
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    expiry_kind: body.expiry_kind,
    expires_on,
    reason: body.reason,
    lot_before_version: lot.version,
    lot_after_version: updated.version,
    recorded_at: now(req),
  });
  await tx.repo(C.reliefCommands).insert({
    actor_user_id: ctx.user.id,
    client_uuid: body.client_uuid,
    digest,
    resource_kind: 'stock_expiry',
    resource_id: id,
    result: original,
  });
  await appendAudit(tx, req, {
    action: 'relief.stock_expiry',
    entity: 'relief_lot',
    entity_id: id,
    before: { expiry_kind: lot.expiry_kind, expires_on: lot.expires_on },
    after: original,
  });
  return { original, current: await stockLot(req, tx, id), server_time: now(req) };
}
const QUARANTINE_KINDS = ['stock_quarantine', 'stock_unquarantine'] as const;
/**
 * Set aside (quarantine) or release from quarantine (21 Dec 2026), with the count-correction rules (inventoryCommand).
 * On hand never changes: setting aside takes from what is available, releasing gives back up to what is set aside.
 * Expired stock may be set aside; the batch must have been counted (a sourced opening).
 */
export async function quarantineStock(req: FastifyRequest, tx: RepositoryFactory, id: string, body: QuarantineBodyType) {
  const { ctx, lot, w, i, digest, prior } = await inventoryCommand(req, tx, id, body);
  if (prior) {
    replayed(req, prior, digest, QUARANTINE_KINDS);
    return { original: StockQuarantine.parse(prior.result), current: await stockLot(req, tx, id), server_time: now(req) };
  }
  assertVersion('relief_lot', lot, body.expected_version);
  if (i.unit_code !== lot.unit_code || i.precision !== lot.precision)
    throw new AppError(409, 'RELIEF_STOCK_UNIT_CHANGED', 'Reload the current lot and item unit revision');
  if (!i.active || !w.active)
    throw new AppError(422, 'RELIEF_STOCK_QUARANTINE_UNSUPPORTED', 'Item or warehouse is inactive', { reason: 'REFERENCE_INACTIVE' });
  if (!(await compatibleOpening(tx, lot)))
    throw new AppError(409, 'RELIEF_OPENING_UNKNOWN', 'Count this batch (its opening stock) before setting any of it aside');
  const { on, r, qu, available } = figures(lot),
    q = positive(atoms(body.quantity, lot.precision)),
    setAside = body.direction === 'set_aside';
  if (setAside && q > available)
    throw new AppError(409, 'RELIEF_QUANTITY', 'Only the available stock can be set aside', {
      available: decimal(available, lot.precision),
    });
  if (!setAside && q > qu)
    throw new AppError(409, 'RELIEF_QUANTITY', 'Only the stock that is set aside can be released', {
      quarantined: decimal(qu, lot.precision),
    });
  const next = setAside ? qu + q : qu - q,
    kind = setAside ? QUARANTINE_KINDS[0] : QUARANTINE_KINDS[1],
    before = shown(lot, on, r, qu),
    at = now(req),
    updated = await tx.repo(C.reliefLots).update(id, { quarantined_atoms: next.toString() }, lot.version),
    movement_id = req.server.deps.ids.uuid();
  const original = StockQuarantine.parse({
    command_uuid: body.client_uuid,
    kind,
    direction: body.direction,
    movement_id,
    lot_id: id,
    warehouse_id: w.id,
    item_id: i.id,
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    quantity: decimal(q, lot.precision),
    unit: { unit_code: lot.unit_code, precision: lot.precision, item_version: i.version },
    lot_before_version: lot.version,
    lot_after_version: updated.version,
    before,
    after: shown(lot, on, r, next),
    source: setAside ? 'Set aside' : 'Released from set aside',
    reason: body.reason,
    occurred_at: at,
    recorded_at: at,
  });
  await tx.repo(C.reliefStockMovements).insert({ ...StockMovement.parse({ ...original, provider: null }), id: movement_id });
  await tx.repo(C.reliefCommands).insert({
    actor_user_id: ctx.user.id,
    client_uuid: body.client_uuid,
    digest,
    resource_kind: kind,
    resource_id: id,
    result: original,
  });
  await appendAudit(tx, req, { action: 'relief.' + kind, entity: 'relief_lot', entity_id: id, before, after: original });
  return { original, current: await stockLot(req, tx, id), server_time: at };
}
/**
 * Transfer between two warehouses of one office (21 Dec 2026). The source batch follows the count-correction rules
 * (inventoryCommand); the destination is another active warehouse of the same office in the caller's relief scope.
 * Stock may leave an archived warehouse but never enter one; expired stock and stock whose expiry is unknown stay put.
 * In one transaction the source loses `quantity` on hand and the destination batch with the same item, code and expiry
 * gains it (made, and opened at zero, when missing); the two movements share one transfer id and the reference.
 */
export async function transferStock(req: FastifyRequest, tx: RepositoryFactory, id: string, body: TransferBodyType) {
  const { ctx, lot, w, i, digest, prior } = await inventoryCommand(req, tx, id, body);
  if (prior) {
    replayed(req, prior, digest, ['stock_transfer']);
    const original = StockTransfer.parse(prior.result);
    return {
      original,
      current: await stockLot(req, tx, id),
      destination: await stockLot(req, tx, original.to.lot_id),
      server_time: now(req),
    };
  }
  assertVersion('relief_lot', lot, body.expected_version);
  if (i.unit_code !== lot.unit_code || i.precision !== lot.precision)
    throw new AppError(409, 'RELIEF_STOCK_UNIT_CHANGED', 'Reload the current lot and item unit revision');
  if (!i.active)
    throw new AppError(422, 'RELIEF_STOCK_TRANSFER_UNSUPPORTED', 'This item is no longer in use, so its stock cannot be moved', {
      reason: 'REFERENCE_INACTIVE',
    });
  if (body.to_warehouse_id === w.id)
    throw new AppError(422, 'RELIEF_TRANSFER_SAME_WAREHOUSE', 'Choose another warehouse: the stock is already in this one');
  const to = await warehouse(tx, ctx, body.to_warehouse_id);
  if (to.office_id !== w.office_id)
    throw new AppError(
      409,
      'RELIEF_TRANSFER_OTHER_OFFICE',
      'That warehouse belongs to another office. Stock moves only between warehouses of the same office, because each office keeps its own items.',
    );
  if (!to.active) throw new AppError(422, 'RELIEF_WAREHOUSE_INACTIVE', 'That warehouse is archived, so no stock can be moved into it');
  if (lot.expiry_kind === 'unknown')
    throw new AppError(422, 'RELIEF_TRANSFER_EXPIRY_UNKNOWN', 'Record when this batch expires before moving it');
  if (expired(req, lot))
    throw new AppError(422, 'RELIEF_TRANSFER_EXPIRED', 'This batch has expired, so it cannot be moved. Set it aside instead.');
  if (!(await compatibleOpening(tx, lot)))
    throw new AppError(409, 'RELIEF_OPENING_UNKNOWN', 'Count this batch (its opening stock) before moving any of it');
  const src = figures(lot),
    q = positive(atoms(body.quantity, lot.precision));
  if (q > src.available)
    throw new AppError(409, 'RELIEF_QUANTITY', 'Only the available stock can be moved', {
      available: decimal(src.available, lot.precision),
    });
  const ids = req.server.deps.ids,
    at = now(req),
    transfer_id = ids.uuid(),
    unit = { unit_code: lot.unit_code, precision: lot.precision, item_version: i.version },
    actor = { actor_user_id: ctx.user.id, acting_person_id: ctx.person.id },
    reference = body.reference ?? null,
    reason = body.reason ?? null;
  let dest = await tx.repo(C.reliefLots).findOne({ warehouse_id: to.id, item_id: i.id, lot_code: lot.lot_code });
  const created = !dest;
  if (dest) {
    if (dest.expiry_kind !== lot.expiry_kind || dest.expires_on !== lot.expires_on)
      throw new AppError(
        409,
        'RELIEF_TRANSFER_LOT_MISMATCH',
        'That warehouse has a batch with this code but another expiry date. Correct one of the two batches first.',
        { lot_id: dest.id },
      );
    if (dest.unit_code !== lot.unit_code || dest.precision !== lot.precision)
      throw new AppError(409, 'RELIEF_STOCK_UNIT_CHANGED', 'The batch in that warehouse counts in another unit', { lot_id: dest.id });
    if (!(await compatibleOpening(tx, dest)))
      throw new AppError(
        409,
        'RELIEF_OPENING_UNKNOWN',
        'Count the batch in that warehouse (its opening stock) before moving stock into it',
        {
          lot_id: dest.id,
        },
      );
  } else {
    // The same shape POST /staff/relief-lots makes, then a zero opening so the new batch counts as counted.
    const made = await tx.repo(C.reliefLots).insert({
      id: ids.uuid(),
      warehouse_id: to.id,
      item_id: i.id,
      lot_code: lot.lot_code,
      expiry_kind: lot.expiry_kind,
      expires_on: lot.expires_on,
      unit_code: lot.unit_code,
      precision: lot.precision,
      on_hand_atoms: '0',
      reserved_atoms: '0',
      quarantined_atoms: '0',
    });
    const opened = await tx.repo(C.reliefLots).update(made.id, { on_hand_atoms: '0' }, made.version),
      opening_id = ids.uuid();
    await tx.repo(C.reliefStockMovements).insert({
      ...StockMovement.parse({
        ...actor,
        command_uuid: ids.uuid(),
        kind: 'stock_opening',
        movement_id: opening_id,
        lot_id: made.id,
        warehouse_id: to.id,
        item_id: i.id,
        quantity: decimal(0n, lot.precision),
        unit,
        lot_before_version: made.version,
        lot_after_version: opened.version,
        before: { on_hand: null, reserved: null, quarantined: null },
        after: shown(lot, 0n, 0n, 0n),
        occurred_at: at,
        recorded_at: at,
        source: `Transfer from ${w.name}`,
        reason: 'New batch in this warehouse, opened empty for a transfer',
        provider: null,
      }),
      id: opening_id,
    });
    dest = opened;
  }
  const dst = figures(dest),
    out = await tx.repo(C.reliefLots).update(id, { on_hand_atoms: (src.on - q).toString() }, lot.version),
    into = await tx.repo(C.reliefLots).update(dest.id, { on_hand_atoms: (dst.on + q).toString() }, dest.version),
    out_id = ids.uuid(),
    in_id = ids.uuid();
  const original = StockTransfer.parse({
    ...actor,
    command_uuid: body.client_uuid,
    kind: 'stock_transfer',
    transfer_id,
    lot_id: id,
    warehouse_id: w.id,
    item_id: i.id,
    quantity: decimal(q, lot.precision),
    unit,
    reference,
    reason,
    from: {
      lot_id: id,
      warehouse_id: w.id,
      movement_id: out_id,
      lot_before_version: lot.version,
      lot_after_version: out.version,
      before: shown(lot, src.on, src.r, src.qu),
      after: shown(lot, src.on - q, src.r, src.qu),
    },
    to: {
      lot_id: dest.id,
      warehouse_id: to.id,
      movement_id: in_id,
      lot_before_version: dest.version,
      lot_after_version: into.version,
      before: shown(dest, dst.on, dst.r, dst.qu),
      after: shown(dest, dst.on + q, dst.r, dst.qu),
      lot_created: created,
    },
    occurred_at: at,
    recorded_at: at,
  });
  const common = { ...actor, item_id: i.id, quantity: original.quantity, unit, occurred_at: at, recorded_at: at, transfer_id, reference };
  // Each movement needs its own command_uuid (one per actor): the source row carries the request's, the destination row the transfer id.
  await tx.repo(C.reliefStockMovements).insert({
    ...StockMovement.parse({
      ...common,
      ...original.from,
      command_uuid: body.client_uuid,
      kind: 'stock_transfer_out',
      source: `Transfer to ${to.name}`,
      reason: reason ?? '',
      provider: null,
      counterpart_warehouse_id: to.id,
      counterpart_lot_id: dest.id,
    }),
    id: out_id,
  });
  await tx.repo(C.reliefStockMovements).insert({
    ...StockMovement.parse({
      ...common,
      ...original.to,
      command_uuid: transfer_id,
      kind: 'stock_transfer_in',
      source: `Transfer from ${w.name}`,
      reason: reason ?? '',
      provider: null,
      counterpart_warehouse_id: w.id,
      counterpart_lot_id: id,
    }),
    id: in_id,
  });
  await tx.repo(C.reliefCommands).insert({
    actor_user_id: ctx.user.id,
    client_uuid: body.client_uuid,
    digest,
    resource_kind: 'stock_transfer',
    resource_id: id,
    result: original,
  });
  await appendAudit(tx, req, {
    action: 'relief.stock_transfer',
    entity: 'relief_lot',
    entity_id: id,
    before: { from: original.from.before, to: original.to.before },
    after: original,
  });
  return { original, current: await stockLot(req, tx, id), destination: await stockLot(req, tx, dest.id), server_time: at };
}
/** The action each own stock command is recovered with; the inventory commands also need the explicit assignment. */
const RECOVERABLE = new Map<string, string>([
  ['stock_opening', 'Declare opening stock'],
  ['stock_receive', 'Receive stock'],
  ['stock_adjustment', 'Adjust stock'],
  ['stock_quarantine', 'Adjust stock'],
  ['stock_unquarantine', 'Adjust stock'],
  ['stock_transfer', 'Adjust stock'],
  ['stock_expiry', 'Adjust stock'],
]);
export async function recoverStock(req: FastifyRequest, tx: RepositoryFactory, uuid: string) {
  const ctx = await access(req, tx);
  actual(ctx);
  const cmd = await tx.repo(C.reliefCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid });
  if (!cmd || !RECOVERABLE.has(cmd.resource_kind)) throw new AppError(404, 'NOT_FOUND', 'No own stock command');
  const original = StockOriginal.parse(cmd.result);
  if (original.acting_person_id !== ctx.person.id) throw new AppError(404, 'NOT_FOUND', 'No own acting-person command');
  const action = RECOVERABLE.get(original.kind)!,
    scoped = await refs(req, tx, original.lot_id, action);
  if (action === 'Adjust stock' && !(await explicitlyAssigned(tx, scoped.ctx, scoped.w.id, scoped.w.office_id))) throw outOfScope();
  return {
    original,
    current: await stockLot(req, tx, original.lot_id),
    ...(original.kind === 'stock_transfer' ? { destination: await stockLot(req, tx, original.to.lot_id) } : {}),
    server_time: now(req),
  };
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
  return { ...page, items: page.items.map((m) => ({ ...m, reference: m.reference ?? null })), server_time: now(req) };
}
