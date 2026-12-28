import type { FastifyRequest } from 'fastify';
import { resolveOfficeLabel } from '../reference/offices.ts';
import type { z } from 'zod';
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { manilaDate } from '../../lib/time.ts';
import { pageAfterId } from '../../lib/pagination.ts';
import { bodyHash, staffContext } from '../relief-intake/service.ts';
import { assertCan, assertSub, assertInScope } from '../access/service.ts';
import { can } from '../access/engine.ts';
import { canonicalFamily } from '../evacuees/identity.ts';
import { recipientAliases } from '../residents/identity-aliases.ts';
import { liveDefinition } from '../catalog/service.ts';
import type { LotRow, WarehouseRow } from '../relief/schemas.ts';
import { StockReceipt, type StockUnit } from '../relief/stock-schemas.ts';
import { atoms, decimal, sameUnit } from '../relief/quantity.ts';
import { ManualDecision, Claim } from '../relief-coverage/schemas.ts';
import { Material } from '../relief-rules/schemas.ts';
import { closedButHeld, publicationHolds } from '../relief-rules/holds.ts';
import { termsVersion } from '../tulong/windows.ts';
import { bounded } from '../relief-coverage/authority.ts';
import { sameFamily } from '../relief-coverage/recipient.ts';
import * as S from './schemas.ts';

export const actions: Record<S.KindType, string> = {
  reserve: 'Approve relief',
  cancel: 'Approve relief',
  expire: 'Approve relief',
  release: 'Release relief',
  deliver: 'Distribute relief',
  receive: 'Receive relief',
  resolve_variance: 'Approve relief',
};
const cap = (okay: boolean, code: string, detail: string) => ({ allowed: okay, reasons: okay ? [] : [{ code, detail }] });
/**
 * The stock batch as this approval sees it. `approvedUnit`: the unit the pack was approved in. A batch in the same unit is
 * shown in exactly that one, so the hand-out page, which compares the two, goes on after an edit of the item (R2, 25 Dec 2026).
 */
export async function lotView(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  officeId: string,
  approvedUnit: z.infer<typeof StockUnit>,
) {
  const who = req.staffCtx!,
    acl = await tx.repo(C.reliefAccess).findOne({ person_id: who.person.id }),
    row = await tx.repo(C.reliefLots).require(id),
    w = await tx.repo(C.reliefWarehouses).require(row.warehouse_id);
  if (!acl?.office_ids.includes(w.office_id) || !acl.warehouse_ids.includes(w.id))
    throw new AppError(403, 'PHYSICAL_WAREHOUSE_SCOPE', 'Current explicit warehouse and office access required, including administrators');
  if (!acl.office_ids.includes(officeId)) throw new AppError(403, 'PHYSICAL_ORIGINAL_OFFICE', 'Original allocation office access required');
  assertInScope(who.person, 'sakuna', (await tx.repo(C.barangays).require(w.barangay_id)).name);
  return lotNow(tx, row, w, approvedUnit);
}
/** The same batch without asking whose it is: for who can hand out from it (28 Dec 2026), never for an answer to somebody. */
export async function lotNow(tx: RepositoryFactory, row: LotRow, w: WarehouseRow, approvedUnit: z.infer<typeof StockUnit>) {
  const item = await tx.repo(C.reliefItems).require(row.item_id),
    opening = StockReceipt.safeParse(await tx.repo(C.reliefStockMovements).findOne({ lot_id: row.id, kind: 'stock_opening' }));
  const known =
    opening.success &&
    opening.data.item_id === row.item_id &&
    opening.data.warehouse_id === row.warehouse_id &&
    opening.data.unit.unit_code === row.unit_code &&
    opening.data.unit.precision === row.precision;
  const p = row.precision,
    balance = known
      ? {
          on_hand: decimal(BigInt(row.on_hand_atoms), p),
          reserved: decimal(BigInt(row.reserved_atoms), p),
          quarantined: decimal(BigInt(row.quarantined_atoms), p),
          available: decimal(BigInt(row.on_hand_atoms) - BigInt(row.reserved_atoms) - BigInt(row.quarantined_atoms), p),
        }
      : null;
  return S.Lot.parse({
    lot_id: row.id,
    lot_version: row.version,
    lot_label: row.lot_code,
    warehouse: { id: w.id, version: w.version, label: w.name },
    item_id: row.item_id,
    unit: sameUnit(row, approvedUnit) ? approvedUnit : { unit_code: row.unit_code, precision: row.precision, item_version: item.version },
    expiry_kind: row.expiry_kind,
    expires_on: row.expires_on,
    opening: known ? 'declared' : 'unknown',
    balance,
  });
}
export function lotReasons(l: z.infer<typeof S.Lot>, unit: z.infer<typeof StockUnit>, quantity: string, at: string) {
  const out: string[] = [];
  if (l.opening !== 'declared' || !l.balance) out.push('OPENING_UNKNOWN');
  if (!sameUnit(l.unit, unit)) out.push('UNIT_CHANGED');
  if (l.expiry_kind === 'unknown') out.push('EXPIRY_UNKNOWN');
  // By the Manila day: the UTC day would let a batch go out until 8 AM the morning after it expired.
  if (l.expiry_kind === 'known' && (!l.expires_on || l.expires_on < manilaDate(new Date(at)))) out.push('LOT_EXPIRED');
  if (l.balance && sameUnit(l.unit, unit) && atoms(l.balance.available, l.unit.precision) < atoms(quantity, l.unit.precision))
    out.push('STOCK_INSUFFICIENT');
  return out;
}
export async function load(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const staff = await staffContext(req, tx),
    who = req.staffCtx!;
  if (who.viewingAs || req.headers['x-view-as'])
    throw new AppError(403, 'PHYSICAL_ACTUAL_ACTOR', 'Use the actual authenticated staff actor');
  assertSub(who.person, 'sakuna', 'Relief & logistics');
  assertCan(who.person, 'sakuna', 'Relief & logistics', 'View');
  const intake = await tx.repo(C.reliefIntakes).get(id),
    op = await tx.repo(C.reliefOperations).findOne({ intake_id: id }),
    saved = await tx.repo(C.reliefDecisions).findOne({ intake_id: id });
  if (!intake || !op || !saved) throw new AppError(404, 'PHYSICAL_OPERATION_UNAVAILABLE', 'No approved mapped physical operation');
  const decision = ManualDecision.parse(saved.decision);
  if (decision.kind !== 'approve' || !decision.claim || !decision.line)
    throw new AppError(409, 'PHYSICAL_APPROVAL_REQUIRED', 'An explicit approved allocation is required');
  if (decision.mapping_version !== op.mapping.version || decision.publication.id !== op.mapping.publication.id)
    throw new AppError(
      503,
      'PHYSICAL_APPROVAL_LINEAGE',
      'The approval and mapping history cannot be confirmed, so this is paused. Contact the system administrator.',
    );
  const claimRow = await tx.repo(C.reliefCoverageClaims).findOne({ intake_id: id });
  if (!claimRow || claimRow.id !== decision.claim.id)
    throw new AppError(503, 'PHYSICAL_CLAIM_LINEAGE', 'Original live allocation required');
  const claim = Claim.parse(claimRow.claim);
  if (
    claim.decision_id !== decision.id ||
    claim.recorded_at !== decision.claim.recorded_at ||
    bodyHash({ ...claim, version: decision.claim.version, state: decision.claim.state }) !== bodyHash(decision.claim)
  )
    throw new AppError(503, 'PHYSICAL_CLAIM_LINEAGE', "Where this claim's allocation came from cannot be changed.");
  const key = op.mapping.program.key,
    svc = await tx.repo(C.services).findOne({ key, kind: 'tulong' });
  if (!svc) throw new AppError(403, 'PHYSICAL_PROGRAMME_ACCESS', 'Current program access reference required');
  const assignment = staff.assignments.find((a) => a.scope.kind === 'tulong_overall' || a.scope.program.key === key);
  if (!assignment) throw new AppError(403, 'PHYSICAL_ASSIGNMENT_REQUIRED', 'Current program or overall assignment required');
  // No Tulong right here (decided 26 Dec 2026): the approval is made already, and whoever gives it out needs the relief
  // assignment for the program, its office and the warehouse. With the right to approve aid applications in the way, no
  // ready-made role could release and hand out relief.
  const acl = await tx.repo(C.reliefAccess).findOne({ person_id: who.person.id }),
    officeId = op.mapping.line.item.office.id;
  if (!acl?.office_ids.includes(officeId))
    throw new AppError(403, 'PHYSICAL_OFFICE_SCOPE', 'Explicit original program office access required');
  const identity = await canonicalFamily(tx, intake.family_id);
  if (identity.owner_account_id !== intake.owner_account_id || identity.owner_user_id !== intake.owner_user_id)
    throw new AppError(409, 'PHYSICAL_CANONICAL_OWNER', "The intake's owner changed. Reload the intake and check it again.");
  for (const bar of new Set([intake.barangay_id, identity.barangay_id]))
    assertInScope(who.person, 'sakuna', (await tx.repo(C.barangays).require(bar)).name);
  const def = await liveDefinition(tx, svc),
    window = await tx.repo(C.programWindows).findOne({ service_key: key }),
    currentOffice = def ? await resolveOfficeLabel(tx, def.office) : null;
  if (currentOffice && !acl.office_ids.includes(currentOffice.id))
    throw new AppError(403, 'PHYSICAL_CURRENT_OFFICE_SCOPE', 'Explicit current program office access required');
  const publication = await tx.repo(C.reliefRulePublications).require(decision.publication.id),
    policy = Material.parse(publication.material.material);
  const item = await tx.repo(C.reliefItems).require(decision.line.item_id),
    cycle = await tx.repo(C.reliefCycles).require(op.mapping.cycle.id),
    active = (await tx.repo(C.reliefRuleHeads).findOne({ program_key: key }))?.active;
  const stored = await tx.repo(C.reliefPhysicalStates).findOne({ intake_id: id }),
    state = S.State.parse(
      stored?.data ?? { reservation: null, release: null, delivery: null, receipt: null, variance: null, cancellation: null },
    ),
    at = req.server.deps.clock.now().toISOString();
  if (!stored && intake.stage !== 'approved')
    throw new AppError(
      503,
      'PHYSICAL_STATE_UNAVAILABLE',
      'The release history is incomplete, so no quantities are assumed. Contact the system administrator.',
    );
  const originalReservation = state.reservation;
  if (stored) {
    const commands = await tx.repo(C.reliefPhysicalCommands).find({ where: { intake_id: id }, limit: 501 });
    bounded(commands.length);
    commands.sort((a, b) => a.original.physical_version - b.original.physical_version);
    const last = commands.at(-1);
    if (
      commands.length !== stored.version ||
      commands.some((c, i) => c.original.physical_version !== i + 1) ||
      !last ||
      last.original.intake_version !== intake.version ||
      last.original.operation_version !== op.version ||
      last.original.claim_version !== claim.version ||
      last.public_event.stage !== intake.stage ||
      bodyHash(S.State.parse(last.original)) !== bodyHash(stored.data)
    )
      throw new AppError(
        503,
        'PHYSICAL_HISTORY_UNAVAILABLE',
        'The full release history is needed and is not available. Contact the system administrator.',
      );
  }
  if (state.reservation) {
    state.reservation = {
      ...state.reservation,
      lot: await lotView(req, tx, state.reservation.lot.lot_id, officeId, decision.line.unit),
      due:
        state.reservation.state === 'active' &&
        state.reservation.expires_at !== null &&
        Date.parse(at) >= Date.parse(state.reservation.expires_at),
    };
  }
  const aliases = await recipientAliases(
      tx,
      identity.member_ids.map((member) => identity.member_keys[member]!),
    ),
    members = await tx.repo(C.reliefCoverageClaimMembers).find({ where: { claim_id: claim.id }, limit: 501 });
  bounded(members.length);
  const recipients = [];
  if (!aliases.ambiguous)
    for (const m of identity.display.members) {
      const keys = await recipientAliases(tx, [identity.member_keys[m.member_id]!]);
      if (!keys.ambiguous && members.some((link) => keys.keys.includes(link.member_key)))
        recipients.push({ member_id: m.member_id, label: m.name, identity_fingerprint: identity.fingerprint });
    }
  const sourceCurrent =
    svc.status === 'Published' &&
    !!def &&
    currentOffice?.id === officeId &&
    // Relief plan 4.2: a later publication of the same item and unit (a new operation or allowance) keeps the approval. So does
    // another number of slots, other dates or other conditions of the program (decided 26 Dec 2026): what was approved is
    // handed out, unless staff stop the program ("Stop giving relief now"), pause it or archive it.
    publicationHolds(active, decision.publication, policy) &&
    identity.identity === 'verified_account' &&
    !aliases.ambiguous &&
    (await sameFamily(tx, identity, decision, claimRow, members)) &&
    // R2 (25 Dec 2026): the item may be edited (its name, its low-stock level); it must be given in the same unit and not closed.
    sameUnit(item, decision.line.unit) &&
    item.active &&
    // Decided 26 Dec 2026: a passed "Check again by" of the item or the warehouse only warns. Expired goods still stop (lotReasons).
    Date.parse(item.provenance.checked_at) <= Date.parse(at) &&
    // The operation (cycle) may be renamed or closed: approved packs can be handed out until their hold ends.
    closedButHeld(cycle, at, policy, state.reservation);
  const reasons = sourceCurrent
    ? []
    : [
        // 26 Dec 2026: an archived or paused program is named, so the desk knows what to do next.
        svc.status === 'Archived'
          ? {
              code: 'APPROVED_PROGRAM_ARCHIVED',
              detail: 'This program was archived after the approval: restore it, or cancel the approval',
            }
          : svc.status === 'Paused'
            ? { code: 'APPROVED_PROGRAM_PAUSED', detail: 'This program is paused: nothing can be handed out from it until it is resumed' }
            : {
                code: 'APPROVED_SOURCE_CHANGED',
                detail: 'Current program, policy, identity, cycle or item source differs from approval; no implicit reapproval',
              },
      ];
  const sourceStatus = !def || !currentOffice ? ('unavailable' as const) : sourceCurrent ? ('current' as const) : ('changed' as const);
  // A missing permission is reported as MISSING_ACTION naming the action, separately from the state reason, so a locked button can say which.
  const allowed = (kind: S.KindType, okay: boolean, detail: string) => {
    const action = actions[kind],
      permitted = can(who.person, 'sakuna', 'Relief & logistics', action);
    return {
      allowed: okay && permitted,
      reasons: [
        ...(permitted ? [] : [{ code: 'MISSING_ACTION', detail: `Needs the ${action} action on Relief & logistics` }]),
        ...cap(okay, 'PHYSICAL_' + kind.toUpperCase() + '_UNAVAILABLE', detail).reasons,
      ],
    };
  };
  const reserved = state.reservation,
    release = state.release,
    quantity = decision.line.quantity,
    held = !!reserved && reserved.state === 'active' && intake.stage === 'reserved' && claim.state === 'reserved';
  const heldWarehouse = reserved ? await tx.repo(C.reliefWarehouses).require(reserved.lot.warehouse.id) : null;
  const lotOkay =
    !!reserved &&
    !!reserved.lot.balance &&
    reserved.lot.opening === 'declared' &&
    !!heldWarehouse?.active &&
    heldWarehouse.office_id === officeId &&
    Date.parse(heldWarehouse.provenance.checked_at) <= Date.parse(at) &&
    sameUnit(reserved.lot.unit, decision.line.unit) &&
    atoms(reserved.lot.balance.reserved, reserved.lot.unit.precision) >= atoms(reserved.quantity, reserved.lot.unit.precision) &&
    !lotReasons({ ...reserved.lot, balance: { ...reserved.lot.balance, available: reserved.quantity } }, decision.line.unit, quantity, at)
      .length;
  const issuerDifferent =
    !policy.actors.separate_approver_issuer ||
    (decision.actor.user_id !== staff.actor.user_id && decision.actor.person_id !== staff.actor.person_id);
  const receiverDifferent =
    !policy.actors.separate_issuer_receiver ||
    (!!release && release.actor.user_id !== staff.actor.user_id && release.actor.person_id !== staff.actor.person_id);
  const capabilities = {
    reserve: allowed(
      'reserve',
      sourceCurrent &&
        intake.stage === 'approved' &&
        claim.state === 'approved' &&
        !release &&
        !state.cancellation &&
        (!reserved || reserved.state === 'expired'),
      'Current approved source, exact stock selection and reserve action required',
    ),
    cancel: allowed(
      'cancel',
      ['approved', 'reserved'].includes(intake.stage) && ['approved', 'reserved'].includes(claim.state) && !release && !state.cancellation,
      'Whole assistance cancellation is allowed only before physical release',
    ),
    expire: allowed('expire', held && !!reserved?.due, 'Only a server-due active duration hold may be explicitly released'),
    release: allowed(
      'release',
      sourceCurrent && held && !reserved?.due && lotOkay && issuerDifferent,
      'Current unexpired hold, recorded stock and required separate issuer are required',
    ),
    deliver: allowed(
      'deliver',
      intake.stage === 'released' && claim.state === 'released' && !!release && !state.delivery && !state.receipt,
      'Record one actual full-quantity delivery after release',
    ),
    receive: allowed(
      'receive',
      !!release &&
        !state.receipt &&
        ['released', 'delivery_recorded'].includes(intake.stage) &&
        claim.state === 'released' &&
        (!policy.delivery.distinct_record_required || !!state.delivery) &&
        recipients.length > 0 &&
        receiverDifferent,
      'Current canonical recipient, required delivery and separate receiver are required',
    ),
    resolve_variance: allowed(
      'resolve_variance',
      intake.stage === 'received' && claim.state === 'received' && state.variance?.state === 'follow_up_pending',
      'A current received request and assigned pending variance are required',
    ),
  };
  const validUntil = new Date((Math.floor(Date.parse(at) / 60000) + 1) * 60000).toISOString();
  const approved = {
    decision: { id: decision.id, version: decision.version },
    publication: decision.publication,
    item_id: item.id,
    item_label: op.mapping.line.item.label,
    quantity,
    unit: decision.line.unit,
    policy,
    source_status: sourceStatus,
    reasons,
  };
  const maskedDecision = can(who.person, 'sakuna', 'Relief & logistics', 'View relief notes') ? decision : { ...decision, note: null };
  const base = {
    ...state,
    contract: S.PHYSICAL,
    actor: staff.actor,
    intake: { id, version: intake.version, stage: intake.stage, need: intake.need, family_label: identity.display.family_name },
    operation: { id: op.id, version: op.version },
    applicable_assignment: assignment,
    manual_decision: maskedDecision,
    current_claim: claim,
    physical: { id: stored?.id ?? null, version: stored?.version ?? 0 },
    approved,
    recipients,
    recipients_complete: true as const,
    capabilities,
    valid_until: validUntil,
    stock_effect: 'none_on_read' as const,
  };
  const binding = bodyHash({
    base,
    person: who.person,
    identity,
    acl,
    svc,
    def,
    terms: termsVersion(window),
    item,
    cycle,
    active,
    validUntil,
  });
  return {
    intake,
    op,
    decision,
    claimRow,
    claim,
    stored,
    state,
    originalReservation,
    identity,
    staff,
    who,
    acl,
    officeId,
    item,
    cycle,
    policy,
    context: S.Context.parse({ ...base, binding, server_time: at }),
    at,
  };
}
export type Loaded = Awaited<ReturnType<typeof load>>;
export async function stockOptions(req: FastifyRequest, tx: RepositoryFactory, id: string, q: z.infer<typeof S.StockQuery>) {
  const a = await load(req, tx, id);
  if (q.program_key !== a.op.mapping.program.key || q.item_id !== a.item.id)
    throw new AppError(404, 'PHYSICAL_STOCK_SCOPE', 'Stock query must match the approved item and program');
  const rows = await tx.repo(C.reliefLots).find({ where: { item_id: a.item.id }, in: { warehouse_id: a.acl.warehouse_ids }, limit: 501 });
  bounded(rows.length);
  rows.sort((x, y) => x.id.localeCompare(y.id));
  const lots = [];
  for (const row of rows) {
    const w = await tx.repo(C.reliefWarehouses).require(row.warehouse_id);
    if (w.office_id === a.officeId)
      lots.push({ id: row.id, lot: await lotView(req, tx, row.id, a.officeId, a.context.approved.unit), warehouse: w });
  }
  const binding = bodyHash({ context: a.context.binding, lots }),
    items = lots.map(({ id, lot, warehouse }) => {
      const failures = lotReasons(lot, a.context.approved.unit, a.context.approved.quantity, a.at);
      if (!warehouse.active || Date.parse(warehouse.provenance.checked_at) > Date.parse(a.at)) failures.push('WAREHOUSE_REFERENCE_CHANGED');
      return {
        id,
        lot_id: id,
        lot_version: lot.lot_version,
        lot_label: lot.lot_label,
        warehouse: lot.warehouse,
        item: a.op.mapping.line.item,
        unit: lot.unit,
        expiry_kind: lot.expiry_kind,
        expires_on: lot.expires_on,
        opening: lot.opening,
        recorded_available: lot.balance?.available ?? null,
        physical_operation: cap(
          a.context.capabilities.reserve.allowed && !failures.length,
          'PHYSICAL_STOCK_UNAVAILABLE',
          failures.join(', ') || 'Current reserve capability required',
        ),
        expected_claim_version: a.claim.version,
        selection_binding: bodyHash({ binding, id, lot }),
      };
    });
  const page = scopedPage(items, q.limit, q.cursor, binding);
  // Stage C (21 Dec 2026): the warehouse the operation's plan names for this request's barangay and item, for the
  // portal to preselect. Every scoped warehouse stays a choice.
  const site = (a.cycle.sites ?? []).find((x) => x.barangay_id === a.intake.barangay_id && x.item_id === a.item.id);
  return S.StockOptions.parse({
    ...page,
    site_warehouse_id: site?.warehouse_id ?? null,
    contract: S.STOCK,
    actor: a.staff.actor,
    binding,
    valid_until: a.context.valid_until,
    complete_page: true,
    server_time: a.at,
  });
}
export function scopedPage<T extends { id: string }>(rows: T[], limit: number, cursor: string | undefined, binding: string) {
  const prefix = binding + ':';
  if (cursor) {
    const raw = Buffer.from(cursor, 'base64url').toString();
    if (/^[a-f0-9]{64}:[a-f0-9-]{36}$/.test(raw) && !raw.startsWith(prefix))
      throw new AppError(409, 'PHYSICAL_CURSOR_CHANGED', 'Refresh the complete current inventory/history');
  }
  return pageAfterId(rows, cursor, limit, prefix);
}
