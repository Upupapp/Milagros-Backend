import { physicalGuard } from '../relief-qr/guard.ts';
import type { FastifyRequest } from 'fastify';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { bodyHash, staffContext } from '../relief-intake/service.ts';
import { markNoChange } from '../audit/no-change.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertCan, assertInScope } from '../access/service.ts';
import { atoms, decimal, sameUnit } from '../relief/quantity.ts';
import { advancePublicTracking } from '../relief-intake/tracking.ts';
import { bounded } from '../relief-coverage/authority.ts';
import { actions, load, lotView, stockOptions, scopedPage, type Loaded } from './authority.ts';
import * as S from './schemas.ts';
import type { z } from 'zod';

const changed = (okay: boolean) => {
  if (!okay) throw new AppError(409, 'PHYSICAL_CHANGED', 'Refresh exact current source, versions and command binding');
};
function equalRef(actual: { id: string; version: number } | null, expected: { id: string; version: number } | null) {
  return bodyHash(actual ? { id: actual.id, version: actual.version } : null) === bodyHash(expected);
}
function occurrence(value: string, prior: string, at: string) {
  const t = Date.parse(value),
    p = Date.parse(prior);
  if (t > Date.parse(at) || (t < p && !(t % 1000 === 0 && Math.floor(t / 1000) === Math.floor(p / 1000))))
    throw new AppError(
      422,
      'PHYSICAL_OCCURRENCE',
      'Use an actual non-future event time after its prerequisite, at supported form precision',
    );
}
export async function collision(tx: RepositoryFactory, actor: string, uuid: string) {
  const where = { actor_user_id: actor, client_uuid: uuid };
  return !!(
    (await tx.repo(C.reliefPhysicalCommands).findOne(where)) ||
    (await tx.repo(C.reliefCoverageCommands).findOne(where)) ||
    (await tx.repo(C.reliefRuleCommands).findOne(where)) ||
    (await tx.repo(C.reliefIntakeCommands).findOne(where)) ||
    (await tx.repo(C.reliefCommands).findOne(where))
  );
}
async function originalScope(
  req: FastifyRequest,
  tx: RepositoryFactory,
  cmd: { kind: S.KindType; authorization: { program_key: string; office_id: string; barangay_id: string; warehouse_id: string | null } },
  requireAction = true,
) {
  const s = await staffContext(req, tx),
    ctx = req.staffCtx!,
    a = cmd.authorization;
  assertCan(ctx.person, 'sakuna', 'Relief & logistics', requireAction ? actions[cmd.kind] : 'View');
  if (!s.assignments.some((x) => x.scope.kind === 'tulong_overall' || x.scope.program.key === a.program_key))
    throw new AppError(403, 'PHYSICAL_HISTORICAL_ASSIGNMENT', 'Current historical program assignment required');
  const acl = await tx.repo(C.reliefAccess).findOne({ person_id: s.actor.person_id });
  if (!acl?.office_ids.includes(a.office_id) || (a.warehouse_id && !acl.warehouse_ids.includes(a.warehouse_id)))
    throw new AppError(403, 'PHYSICAL_HISTORICAL_SCOPE', 'Current original office/warehouse access required');
  assertInScope(ctx.person, 'sakuna', (await tx.repo(C.barangays).require(a.barangay_id)).name);
  if (a.warehouse_id) await lotWarehouseScope(tx, ctx.person, a.warehouse_id, acl.office_ids);
}
async function lotWarehouseScope(
  tx: RepositoryFactory,
  person: NonNullable<FastifyRequest['staffCtx']>['person'],
  id: string,
  offices: string[],
) {
  const w = await tx.repo(C.reliefWarehouses).require(id);
  if (!offices.includes(w.office_id))
    throw new AppError(403, 'PHYSICAL_HISTORICAL_WAREHOUSE_OFFICE', 'Current historical warehouse office access required');
  assertInScope(person, 'sakuna', (await tx.repo(C.barangays).require(w.barangay_id)).name);
}
async function move(
  req: FastifyRequest,
  tx: RepositoryFactory,
  a: Loaded,
  lotId: string,
  expected: number,
  kind: 'stock_reserve' | 'stock_unreserve' | 'stock_release',
  quantity: string,
  source: string,
  reason: string,
  uuid: string,
  occurredAt = a.at,
) {
  const approvedUnit = a.context.approved.unit,
    lot = await lotView(req, tx, lotId, a.officeId, approvedUnit),
    row = await tx.repo(C.reliefLots).require(lotId);
  changed(row.version === expected);
  if (!lot.balance || lot.opening !== 'declared' || !sameUnit(lot.unit, approvedUnit))
    throw new AppError(409, 'PHYSICAL_STOCK_AUTHORITY', 'Declared compatible normal stock required');
  const q = atoms(quantity, lot.unit.precision),
    on = BigInt(row.on_hand_atoms) - (kind === 'stock_release' ? q : 0n),
    held = BigInt(row.reserved_atoms) + (kind === 'stock_reserve' ? q : -q),
    qu = BigInt(row.quarantined_atoms);
  if (q <= 0n || on < 0n || held < 0n || qu < 0n || on - held - qu < 0n)
    throw new AppError(409, 'PHYSICAL_STOCK_INSUFFICIENT', 'Exact recorded stock/hold quantity is unavailable');
  const after = {
      on_hand: decimal(on, lot.unit.precision),
      reserved: decimal(held, lot.unit.precision),
      quarantined: decimal(qu, lot.unit.precision),
      available: decimal(on - held - qu, lot.unit.precision),
    },
    updated = await tx.repo(C.reliefLots).update(lotId, { on_hand_atoms: on.toString(), reserved_atoms: held.toString() }, expected),
    movement_id = req.server.deps.ids.uuid();
  await tx.repo(C.reliefStockMovements).insert({
    id: movement_id,
    command_uuid: uuid,
    kind,
    movement_id,
    lot_id: lotId,
    warehouse_id: lot.warehouse.id,
    item_id: lot.item_id,
    actor_user_id: a.staff.actor.user_id,
    acting_person_id: a.staff.actor.person_id,
    quantity,
    unit: approvedUnit,
    lot_before_version: expected,
    lot_after_version: updated.version,
    before: { on_hand: lot.balance.on_hand, reserved: lot.balance.reserved, quarantined: lot.balance.quarantined },
    after: { on_hand: after.on_hand, reserved: after.reserved, quarantined: after.quarantined },
    occurred_at: occurredAt,
    recorded_at: a.at,
    source,
    reason,
    provider: null,
  });
  return {
    movement_id,
    lot_id: lotId,
    lot_before_version: expected,
    lot_after_version: updated.version,
    before: lot.balance,
    after,
    unit: approvedUnit,
  };
}
export async function write(req: FastifyRequest, tx: RepositoryFactory, id: string, kind: S.KindType, b: S.Body) {
  const a = await load(req, tx, id),
    actor = a.staff.actor,
    identity = { actor_user_id: actor.user_id, client_uuid: b.client_uuid },
    digest = bodyHash({ namespace: S.PHYSICAL, kind, id, actor, request_hash: req.intakeBodyHash ?? bodyHash(b) }),
    prior = await tx.repo(C.reliefPhysicalCommands).findOne(identity);
  if (prior) {
    if (prior.digest !== digest || prior.acting_person_id !== actor.person_id)
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a different release. Start again from the page.');
    await originalScope(req, tx, prior);
    markNoChange(req);
    return S.Outcome.parse({ original: prior.original, current: a.context });
  }
  if (await collision(tx, actor.user_id, b.client_uuid))
    throw new AppError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'This request was already used for a different relief action. Start again from the page.',
    );
  // A missing permission is named (403 MISSING_ACTION with the action) before any state check; PHYSICAL_ACTION_UNAVAILABLE is for state only.
  assertCan(a.who.person, 'sakuna', 'Relief & logistics', actions[kind]);
  let qrReference: { id: string; version: number } | null = null;
  if ((kind === 'release' || kind === 'receive') && 'distribution_reference' in b && b.distribution_reference)
    qrReference = await physicalGuard(req, tx, id, b.distribution_reference, 'recipient' in b ? b.recipient : undefined);
  changed(
    b.expected_intake_version === a.intake.version &&
      b.expected_operation_version === a.op.version &&
      b.expected_claim_id === a.claim.id &&
      b.expected_claim_version === a.claim.version &&
      b.expected_physical_version === (a.stored?.version ?? 0) &&
      b.expected_decision_id === a.decision.id &&
      b.expected_decision_version === a.decision.version &&
      b.expected_binding === a.context.binding,
  );
  if (!a.context.capabilities[kind].allowed)
    throw new AppError(403, 'PHYSICAL_ACTION_UNAVAILABLE', a.context.capabilities[kind].reasons.map((r) => r.detail).join('; '));
  const data = structuredClone(a.state),
    makeRef = () => ({ id: req.server.deps.ids.uuid(), version: 1 });
  let stage = a.intake.stage,
    claimState = a.claim.state,
    effect: z.infer<typeof S.Effect> = null,
    eventQuantity: string | null = null,
    citizenReason: string | null = null;
  const close = (closeKind: 'cancel' | 'expire' | 'release', source: string | null, reason: string | null) => {
    const r = data.reservation!;
    data.reservation = {
      ...r,
      version: r.version + 1,
      state: closeKind === 'cancel' ? 'cancelled' : closeKind === 'expire' ? 'expired' : 'released',
      due: false,
      closed_at: a.at,
      close_reason:
        reason ?? (closeKind === 'expire' ? 'Published reservation duration expired' : 'Physical full-quantity release recorded'),
      closure: { kind: closeKind, actor, source, reason, recorded_at: a.at },
    };
  };
  if (kind === 'reserve') {
    const body = S.Reserve.parse(b),
      selected = await stockOptions(req, tx, id, {
        contract: S.STOCK,
        program_key: a.op.mapping.program.key,
        item_id: a.item.id,
        limit: 50,
      });
    // Resolve every bounded inventory page before selecting; selection is generation-stable and never client-authoritative.
    let choice = selected.items.find((x) => x.lot_id === body.lot_id),
      cursor = selected.next_cursor;
    while (!choice && cursor) {
      const next = await stockOptions(req, tx, id, {
        contract: S.STOCK,
        program_key: a.op.mapping.program.key,
        item_id: a.item.id,
        limit: 50,
        cursor,
      });
      choice = next.items.find((x) => x.lot_id === body.lot_id);
      cursor = next.next_cursor;
    }
    if (!choice || !choice.physical_operation.allowed)
      throw new AppError(409, 'PHYSICAL_STOCK_UNAVAILABLE', 'Choose an authorized available normal lot');
    changed(
      choice.selection_binding === body.selection_binding &&
        choice.lot_version === body.expected_lot_version &&
        choice.warehouse.id === body.warehouse_id &&
        choice.warehouse.version === body.expected_warehouse_version &&
        // The page sends the item as approved. An edit since it was read is caught by expected_binding, which has the whole item.
        [a.item.version, a.context.approved.unit.item_version].includes(body.expected_item_version),
    );
    if (
      !sameUnit(body.unit, a.context.approved.unit) ||
      atoms(body.quantity, body.unit.precision) !== atoms(a.context.approved.quantity, body.unit.precision)
    )
      throw new AppError(422, 'PHYSICAL_QUANTITY', 'Reserve the exact full approved item/unit/quantity');
    effect = await move(
      req,
      tx,
      a,
      body.lot_id,
      body.expected_lot_version,
      'stock_reserve',
      body.quantity,
      body.source,
      'Explicit approved assistance hold',
      b.client_uuid,
    );
    const validity = a.policy.reservation.validity;
    data.reservation = {
      ...makeRef(),
      claim_id: a.claim.id,
      lot: await lotView(req, tx, body.lot_id, a.officeId, a.context.approved.unit),
      quantity: body.quantity,
      state: 'active',
      created_at: a.at,
      expires_at: validity.kind === 'duration' ? new Date(Date.parse(a.at) + validity.seconds * 1000).toISOString() : null,
      due: false,
      closed_at: null,
      close_reason: null,
      created_source: body.source,
      created_by: actor,
      closure: null,
    };
    stage = 'reserved';
    claimState = 'reserved';
    eventQuantity = body.quantity;
  } else if (kind === 'cancel') {
    const body = S.Cancel.parse(b);
    changed(equalRef(data.reservation, body.expected_reservation));
    if (data.reservation) {
      changed(['active', 'expired'].includes(data.reservation.state) && body.expected_lot_version === data.reservation.lot.lot_version);
      if (data.reservation.state === 'active') {
        effect = await move(
          req,
          tx,
          a,
          data.reservation.lot.lot_id,
          body.expected_lot_version!,
          'stock_unreserve',
          data.reservation.quantity,
          body.reason,
          body.reason,
          b.client_uuid,
        );
        close('cancel', null, body.reason);
        eventQuantity = data.reservation.quantity;
      }
    } else changed(body.expected_lot_version === null);
    data.cancellation = {
      ...makeRef(),
      actor,
      reason: body.reason,
      citizen_reason: body.citizen_reason,
      reservation_id: data.reservation?.id ?? null,
      recorded_at: a.at,
    };
    stage = 'cancelled';
    claimState = 'cancelled';
    citizenReason = body.citizen_reason;
  } else if (kind === 'expire') {
    const body = S.Expire.parse(b);
    changed(
      equalRef(data.reservation, body.expected_reservation) &&
        body.expected_lot_version === data.reservation?.lot.lot_version &&
        data.reservation?.due === true,
    );
    effect = await move(
      req,
      tx,
      a,
      data.reservation!.lot.lot_id,
      body.expected_lot_version,
      'stock_unreserve',
      data.reservation!.quantity,
      body.source,
      'Published hold duration expired',
      b.client_uuid,
    );
    eventQuantity = data.reservation!.quantity;
    close('expire', body.source, null);
    stage = 'approved';
    claimState = 'approved';
    citizenReason = 'Your stock hold expired; your approved assistance remains allocated.';
  } else if (kind === 'release') {
    const body = S.ReleaseBody.parse(b);
    changed(equalRef(data.reservation, body.expected_reservation) && body.expected_lot_version === data.reservation?.lot.lot_version);
    if (
      !sameUnit(body.unit, a.context.approved.unit) ||
      atoms(body.quantity, body.unit.precision) !== atoms(data.reservation!.quantity, body.unit.precision)
    )
      throw new AppError(422, 'PHYSICAL_QUANTITY', 'Release the full reserved quantity/unit');
    occurrence(body.occurred_at, data.reservation!.created_at, a.at);
    effect = await move(
      req,
      tx,
      a,
      data.reservation!.lot.lot_id,
      body.expected_lot_version,
      'stock_release',
      body.quantity,
      body.source,
      'Actual physical full-quantity release',
      b.client_uuid,
      body.occurred_at,
    );
    close('release', body.source, null);
    data.release = {
      ...makeRef(),
      reservation_id: data.reservation!.id,
      lot_id: data.reservation!.lot.lot_id,
      quantity: body.quantity,
      // R2: saved as approved, whichever version of the item the page named: every later step is read against it.
      unit: a.context.approved.unit,
      actor,
      occurred_at: body.occurred_at,
      recorded_at: a.at,
      source: body.source,
    };
    stage = 'released';
    claimState = 'released';
    eventQuantity = body.quantity;
  } else if (kind === 'deliver') {
    const body = S.Deliver.parse(b);
    changed(equalRef(data.release, body.expected_release));
    if (
      !sameUnit(body.unit, data.release!.unit) ||
      atoms(body.quantity, body.unit.precision) !== atoms(data.release!.quantity, body.unit.precision)
    )
      throw new AppError(422, 'PHYSICAL_QUANTITY', 'Record exactly the full issued delivery quantity');
    occurrence(body.occurred_at, data.release!.occurred_at, a.at);
    data.delivery = {
      ...makeRef(),
      release_id: data.release!.id,
      quantity: body.quantity,
      unit: data.release!.unit,
      actor,
      occurred_at: body.occurred_at,
      recorded_at: a.at,
      source: body.source,
    };
    stage = 'delivery_recorded';
    eventQuantity = body.quantity;
  } else if (kind === 'receive') {
    const body = S.Receive.parse(b);
    changed(equalRef(data.release, body.expected_release) && equalRef(data.delivery, body.expected_delivery));
    const recipient = a.context.recipients.find(
      (r) => r.member_id === body.recipient.member_id && r.identity_fingerprint === body.recipient.identity_fingerprint,
    );
    if (!recipient) throw new AppError(422, 'PHYSICAL_RECIPIENT_MISMATCH', 'Choose a current approved recipient.');
    const p = body.unit.precision,
      issued = atoms(body.issued_quantity, p),
      usable = atoms(body.usable_received_quantity, p),
      damaged = atoms(body.damaged_received_quantity, p),
      missing = atoms(body.missing_quantity, p);
    if (
      !sameUnit(body.unit, data.release!.unit) ||
      issued !== atoms(data.release!.quantity, p) ||
      usable + damaged + missing !== issued ||
      (a.policy.receipt.mode === 'full_usable_only' && (damaged !== 0n || missing !== 0n))
    )
      throw new AppError(
        422,
        'PHYSICAL_RECEIPT_CONSERVATION',
        'Exact usable plus damaged plus missing must equal the full issued quantity under the approved receipt policy',
      );
    occurrence(body.occurred_at, data.delivery?.occurred_at ?? data.release!.occurred_at, a.at);
    data.receipt = {
      ...makeRef(),
      release_id: data.release!.id,
      delivery_id: data.delivery?.id ?? null,
      recipient,
      actor,
      issued_quantity: body.issued_quantity,
      usable_received_quantity: body.usable_received_quantity,
      damaged_received_quantity: body.damaged_received_quantity,
      missing_quantity: body.missing_quantity,
      unit: data.release!.unit,
      occurred_at: body.occurred_at,
      recorded_at: a.at,
      source: body.source,
    };
    if (damaged + missing > 0n)
      data.variance = {
        ...makeRef(),
        receipt_id: data.receipt.id,
        state: 'follow_up_pending',
        damaged_received_quantity: body.damaged_received_quantity,
        missing_quantity: body.missing_quantity,
        resolution: null,
      };
    stage = 'received';
    claimState = 'received';
    eventQuantity = decimal(usable + damaged, p);
    citizenReason = body.citizen_reason;
  } else {
    const body = S.Resolve.parse(b);
    changed(equalRef(data.receipt, body.expected_receipt) && equalRef(data.variance, body.expected_variance));
    data.variance = {
      ...data.variance!,
      version: data.variance!.version + 1,
      state: 'resolved',
      resolution: { ...body.resolution, actor, recorded_at: a.at },
    };
    citizenReason = body.resolution.citizen_reason;
  }
  if (data.reservation) data.reservation.lot = await lotView(req, tx, data.reservation.lot.lot_id, a.officeId, a.context.approved.unit);
  const physical = a.stored
    ? await tx.repo(C.reliefPhysicalStates).update(a.stored.id, { data }, a.stored.version)
    : await tx.repo(C.reliefPhysicalStates).insert({ intake_id: id, data });
  let intake = a.intake;
  if (stage !== a.intake.stage) {
    intake = await tx.repo(C.reliefIntakes).update(id, { stage }, a.intake.version);
    await tx.repo(C.reliefIntakeHistory).insert({
      intake_id: id,
      intake_version: intake.version,
      stage,
      recorded_at: a.at,
      actor_user_id: actor.user_id,
      acting_person_id: actor.person_id,
    });
  }
  const op = await tx.repo(C.reliefOperations).update(a.op.id, {}, a.op.version);
  let claim = a.claim;
  if (claimState !== claim.state) {
    claim = { ...claim, state: claimState, version: claim.version + 1 };
    await tx.repo(C.reliefCoverageClaims).update(a.claimRow.id, { claim }, a.claimRow.version);
  }
  const sequence = await advancePublicTracking(tx, id, a.intake.version),
    original = S.Original.parse({
      ...data,
      namespace: S.PHYSICAL,
      kind,
      client_uuid: b.client_uuid,
      attempt_id: b.attempt_id,
      actor_user_id: actor.user_id,
      acting_person_id: actor.person_id,
      intake_id: id,
      claim_id: claim.id,
      decision_id: a.decision.id,
      before_intake_version: a.intake.version,
      intake_version: intake.version,
      before_operation_version: a.op.version,
      operation_version: op.version,
      before_claim_version: a.claim.version,
      claim_version: claim.version,
      before_physical_version: a.stored?.version ?? 0,
      physical_version: physical.version,
      stock_effect: effect,
      recorded_at: a.at,
      request_hash: req.intakeBodyHash ?? bodyHash(b),
    });
  await tx.repo(C.reliefPhysicalCommands).insert({
    actor_user_id: actor.user_id,
    acting_person_id: actor.person_id,
    client_uuid: b.client_uuid,
    intake_id: id,
    digest,
    kind,
    authorization: {
      program_key: a.op.mapping.program.key,
      office_id: a.officeId,
      barangay_id: a.identity.barangay_id,
      warehouse_id: data.reservation?.lot.warehouse.id ?? null,
    },
    original,
    public_event: { sequence, stage, quantity: eventQuantity, citizen_reason: citizenReason },
  });
  // Resident case update (P1-MSW-03): every physical write advances the public tracking; notices on by owner ruling of 18 Nov 2026.
  await req.server.deps.events.emit(
    tx,
    {
      type: 'relief.tracking_changed',
      entity: 'relief_intake',
      entity_id: id,
      payload: { user_id: intake.owner_user_id, intake_id: id, change: kind, program: intake.program_label ?? '' },
    },
    { actor_user_id: actor.user_id, request_id: req.id },
  );
  await appendAudit(tx, req, {
    action: 'relief_physical.' + kind,
    entity: 'relief_operation',
    entity_id: a.op.id,
    after: qrReference ? { ...original, distribution_reference: qrReference } : original,
  });
  return S.Outcome.parse({ original, current: (await load(req, tx, id)).context });
}
export async function recover(req: FastifyRequest, tx: RepositoryFactory, uuid: string) {
  const s = await staffContext(req, tx),
    cmd = await tx.repo(C.reliefPhysicalCommands).findOne({ actor_user_id: s.actor.user_id, client_uuid: uuid });
  if (!cmd || cmd.acting_person_id !== s.actor.person_id)
    throw new AppError(404, 'PHYSICAL_COMMAND_UNRESOLVED', 'No resolved own physical command; retain pending identity');
  await originalScope(req, tx, cmd);
  return S.Outcome.parse({ original: cmd.original, current: (await load(req, tx, cmd.intake_id)).context });
}
export async function history(req: FastifyRequest, tx: RepositoryFactory, id: string, q: z.infer<typeof S.HistoryQuery>) {
  const a = await load(req, tx, id),
    commands = await tx.repo(C.reliefPhysicalCommands).find({ where: { intake_id: id }, limit: 501 });
  bounded(commands.length);
  for (const cmd of commands) await originalScope(req, tx, cmd, false);
  commands.sort((x, y) => x.public_event.sequence - y.public_event.sequence);
  const binding = bodyHash({ actor: a.staff.actor, commands }),
    page = scopedPage(commands, q.limit, q.cursor, binding);
  return S.History.parse({
    ...page,
    items: page.items.map((r) => ({
      id: r.id,
      kind: r.kind,
      actor: { user_id: r.actor_user_id, person_id: r.acting_person_id },
      recorded_at: r.original.recorded_at,
      original: r.original,
    })),
    complete_page: true,
    server_time: a.at,
  });
}
