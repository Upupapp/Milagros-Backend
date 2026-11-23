import type { FastifyRequest } from 'fastify';
import { isDeepStrictEqual } from 'node:util';
import { C, type EvacuationRow } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import type { actual } from '../normal-arrival/service.ts';
import { centreAuthority } from '../normal-arrival/authority.ts';
import { exitCounter, affected, identity, reads as exitReads, requestHash } from '../normal-checkout/authority.ts';
import { centreScope, bounded } from '../centre-readiness/basis.ts';
import { reserveTransfer, moveTransfer, type Placement } from '../evacuees/transitions.ts';
import { hash } from '../damage/service.ts';
import { Selection, Destination, Reason, type SelectionType, type PhaseType, type ReasonType } from './schemas.ts';
export { identity, requestHash };
export type ActorContext = Awaited<ReturnType<typeof actual>>;
export const reason = (code: ReasonType['code'], source: ReasonType['source'], detail: string): ReasonType => ({ code, source, detail });
export function failure(code: ReasonType['code'], source: ReasonType['source'], detail: string, status = 409) {
  return new AppError(status, 'TRANSFER_' + code, detail, { reasons: [reason(code, source, detail)] });
}
export function reasons(e: AppError): ReasonType[] {
  const supplied = Reason.array().safeParse((e.details as { reasons?: unknown } | undefined)?.reasons);
  if (supplied.success) return supplied.data;
  const code: ReasonType['code'] =
    e.statusCode === 403
      ? 'SCOPE_REQUIRED'
      : e.statusCode === 503
        ? 'DEPENDENCY_UNAVAILABLE'
        : e.code === 'EVAC_MEMBER_LOCKED'
          ? 'MEMBER_TRANSFER_LOCKED'
          : e.code === 'EVAC_SAME_CENTRE'
            ? 'DIFFERENT_CENTRE_REQUIRED'
            : e.code === 'EVAC_PLACEMENT_MISMATCH'
              ? 'ONE_SOURCE_ROOM_REQUIRED'
              : e.code.startsWith('ARRIVAL_')
                ? 'DESTINATION_UNAVAILABLE'
                : e.code === 'EVAC_TRANSFER_TRANSITION'
                  ? 'TRANSFER_STATE_CHANGED'
                  : 'POPULATION_RECONCILIATION_REQUIRED';
  return [reason(code, e.statusCode === 403 ? 'scope' : code === 'DESTINATION_UNAVAILABLE' ? 'destination' : 'population', e.message)];
}
/**
 * Receiving-inbox entry for a family outside the actor's office or barangay scope. Its canonical state and placement
 * index are still checked (no assumed zero), but only the number of its incoming transfers to this centre is returned:
 * no family, member, label or transfer identity. Direct actions on it still refuse through `scoped`.
 */
export async function restrictedIncoming(tx: RepositoryFactory, aggregateId: string, centreId: string, state?: 'reserved' | 'in_transit') {
  const row = await tx.repo(C.evacuationFamilies).require(aggregateId),
    index = await tx.repo(C.evacuationStateIndex).findOne({ aggregate_id: row.id });
  affected(row);
  if (!index || index.state_hash !== hash(row.state))
    throw failure('POPULATION_RECONCILIATION_REQUIRED', 'population', 'Canonical placement index needs reconciliation');
  return row.state.transfers.filter(
    (t) => t.destination.centre_id === centreId && ['reserved', 'in_transit'].includes(t.state) && (!state || state === t.state),
  ).length;
}
export async function receiving(tx: RepositoryFactory, ctx: ActorContext, id: string) {
  const acl = await tx.repo(C.evacuationAccess).findOne({ person_id: ctx.person.id });
  if (!acl?.receiving_centre_ids.includes(id))
    throw failure('RECEIVING_ASSIGNMENT_REQUIRED', 'scope', 'Current explicit receiving-centre assignment required', 403);
  await centreScope(tx, ctx, id);
}
export async function sourceLabel(tx: RepositoryFactory, ctx: ActorContext, row: EvacuationRow, p: Placement) {
  const centre = await centreScope(tx, ctx, p.centre_id),
    cfg = await tx.repo(C.centreConfigurations).findOne({ centre_id: p.centre_id }),
    room = cfg?.inventory.rooms.find((r) => r.id === p.room_id);
  if (centre.profile_state && room)
    return {
      ...p,
      centre_label: centre.profile_state.profile.name,
      room_label: room.name,
      label_source: 'current_lookup' as const,
      inventory_status:
        room.archived || !cfg!.inventory.zones.some((z) => z.id === room.zone_id && !z.archived)
          ? ('archived' as const)
          : ('current' as const),
      readonly: true as const,
    };
  const arrivals = await tx.repo(C.normalArrivalCommands).find({ where: { aggregate_id: row.id, kind: 'arrive' }, limit: 501 }),
    transfers = await tx.repo(C.normalTransferCommands).find({ where: { aggregate_id: row.id }, limit: 501 });
  bounded(arrivals.length);
  bounded(transfers.length);
  const labels = [
    ...arrivals.flatMap((c) =>
      c.original.selection &&
      c.original.selection.placement.centre_id === p.centre_id &&
      c.original.selection.placement.room_id === p.room_id
        ? [{ centre_label: c.original.selection.centre_label, room_label: c.original.selection.room_label }]
        : [],
    ),
    ...transfers.flatMap((c) =>
      [c.original.selection.source, c.original.selection.destination].filter((s) => s.centre_id === p.centre_id && s.room_id === p.room_id),
    ),
  ];
  const label = labels.at(-1);
  if (!label) throw failure('SOURCE_STAY_CHANGED', 'stay', 'Trustworthy recorded source label unavailable');
  return {
    ...p,
    centre_label: label.centre_label,
    room_label: label.room_label,
    label_source: 'recorded_snapshot' as const,
    inventory_status: 'unresolved' as const,
    readonly: true as const,
  };
}
export async function reads(req: FastifyRequest, tx: RepositoryFactory, ctx: ActorContext, row: EvacuationRow) {
  const r = await exitReads(req, tx, ctx, row);
  return {
    ...r,
    counter_reads: r.counter_reads.map((c) =>
      c.status === 'current'
        ? { ...c, reasons: [] as [] }
        : {
            ...c,
            reasons: c.reasons.map((x) =>
              reason(
                x.code === 'EXIT_SCOPE_REQUIRED'
                  ? 'SCOPE_REQUIRED'
                  : x.code === 'DEPENDENCY_UNAVAILABLE'
                    ? 'DEPENDENCY_UNAVAILABLE'
                    : 'POPULATION_RECONCILIATION_REQUIRED',
                x.source === 'scope' ? 'scope' : 'population',
                x.detail,
              ),
            ),
          },
    ),
  };
}
export async function select(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: ActorContext,
  row: EvacuationRow,
  phase: PhaseType,
  ids: string[],
  destination?: Placement,
  transferId?: string,
): Promise<SelectionType> {
  const i = await identity(tx, row);
  await reads(req, tx, ctx, row);
  if (destination) destination = { centre_id: destination.centre_id, room_id: destination.room_id };
  const transfer = transferId ? row.state.transfers.find((t) => t.id === transferId) : undefined;
  if (phase !== 'reserve' && !transfer) throw failure('TRANSFER_STATE_CHANGED', 'transfer', 'Current transfer required');
  ids = [...(transfer?.member_ids ?? ids)].sort();
  if (!ids.length || ids.some((id) => !i.member_ids.includes(id)))
    throw failure('IDENTITY_CHANGED', 'identity', 'Current canonical selected members required');
  if (phase === 'reserve' && !destination) throw failure('DESTINATION_UNAVAILABLE', 'destination', 'Select a destination room');
  const stays = ids.map((id) => row.state.stays.find((s) => s.member_id === id));
  let source: Placement;
  if (transfer) {
    source = transfer.source;
    destination = transfer.destination;
    moveTransfer(
      row.state,
      transfer.id,
      phase === 'receive' ? 'receive' : phase === 'cancel' ? 'cancel' : 'depart',
      phase === 'receive' ? ctx.user.id : undefined,
    );
  } else {
    if (stays.some((s) => !s?.placement || s.state !== 'present'))
      throw failure('SOURCE_STAY_CHANGED', 'stay', 'Selected members must be currently present');
    source = stays[0]!.placement!;
    if (stays.some((s) => s!.placement!.centre_id !== source.centre_id || s!.placement!.room_id !== source.room_id))
      throw failure('ONE_SOURCE_ROOM_REQUIRED', 'stay', 'Choose one recorded source room');
    reserveTransfer(row.state, req.server.deps.ids.uuid(), row.family_id, ids, destination!);
  }
  if (phase === 'receive') await receiving(tx, ctx, destination!.centre_id);
  const needs = await tx.repo(C.vulnerability).findOne({ family_id: row.family_id });
  if (!needs || needs.owner_account_id !== i.owner_account_id || needs.household_id !== i.household_id)
    throw failure('IDENTITY_CHANGED', 'identity', 'Current canonical needs binding required');
  const sources = [];
  for (const id of [...new Set([...affected(row), source.centre_id, destination!.centre_id])].sort())
    sources.push((await exitCounter(req, tx, ctx, id)).binding);
  const src = await sourceLabel(tx, ctx, row, source),
    dest = await sourceLabel(tx, ctx, row, destination!);
  let admission = null;
  if (phase === 'reserve' || phase === 'receive') {
    const a = await centreAuthority(req, tx, ctx, destination!.centre_id),
      facts = a.declaration.material.rooms.find((r) => r.room_id === destination!.room_id),
      room = a.basis.rooms.find((r) => r.room_id === destination!.room_id),
      count = a.counter.counts.rooms.find((r) => r.room_id === destination!.room_id);
    if (!facts || !room || !count || facts.ready !== 'yes' || facts.limit === null || dest.inventory_status !== 'current')
      throw failure('DESTINATION_UNAVAILABLE', 'destination', 'Current approved destination room required');
    const additional = phase === 'reserve' ? ids.length : 0;
    if (
      a.counter.counts.present + a.counter.counts.reserved + additional > a.declaration.material.centre_limit! ||
      count.present + count.reserved + additional > facts.limit
    )
      throw failure('CAPACITY_UNAVAILABLE', 'destination', 'Selected members exceed destination capacity');
    for (const id of ids) {
      const matches = needs.members.filter((m) => m.individual_id === id);
      if (matches.length !== 1) throw failure('SUPPORT_UNAVAILABLE', 'destination', 'Current selected needs required');
      const m = matches[0]!;
      if (
        [m.mobility.status, m.medical.status, m.assisted.status].includes('unknown') ||
        (m.mobility.status === 'required' && facts.accessible !== 'yes') ||
        (m.medical.status === 'required' && facts.medical !== 'yes') ||
        (m.assisted.status === 'required' && facts.assisted !== 'yes')
      )
        throw failure('SUPPORT_UNAVAILABLE', 'destination', 'Selected support unavailable');
    }
    admission = a.binding;
  }
  return Selection.parse({
    aggregate_id: row.id,
    aggregate_version: row.version,
    family_id: row.family_id,
    identity_fingerprint: i.fingerprint,
    needs_revision: needs.dependency_revision,
    stay_fingerprint: requestHash(stays),
    member_ids: ids,
    source: src,
    destination: Destination.parse({
      centre_id: dest.centre_id,
      room_id: dest.room_id,
      centre_label: dest.centre_label,
      room_label: dest.room_label,
      label_source: dest.label_source,
    }),
    sources,
    phase,
    transfer_id: transfer?.id ?? null,
    transfer_state: transfer?.state ?? null,
    transfer_fingerprint: transfer ? requestHash(transfer) : null,
    destination_authority: admission,
  });
}
export const selectionHash = (s: SelectionType) => requestHash({ namespace: 'S06-TRANSFER-1', selection: s });
export async function refresh(req: FastifyRequest, tx: RepositoryFactory, ctx: ActorContext, s: SelectionType) {
  const results = [];
  for (const b of s.sources) {
    const a = await exitCounter(req, tx, ctx, b.centre_id, false);
    if (a.counter.id !== b.counter_id || a.counter.version !== b.counter_version || a.counter.generation !== b.opening_generation)
      throw failure('COUNTER_CHANGED', 'counter', 'Counter changed before publication');
    const c = await tx
      .repo(C.readinessCounters)
      .update(a.counter.id, { population_hash: a.basis.population_hash, counts: a.basis.counts }, b.counter_version);
    results.push({ centre_id: b.centre_id, opening_generation: c.generation, counter_version: c.version, counts: c.counts });
  }
  for (const b of s.sources) await exitCounter(req, tx, ctx, b.centre_id);
  if (s.destination_authority) {
    const a = await centreAuthority(req, tx, ctx, s.destination.centre_id);
    if (a.binding.source_hash !== s.destination_authority.source_hash || a.binding.decision_id !== s.destination_authority.decision_id)
      throw failure('DESTINATION_UNAVAILABLE', 'destination', 'Destination authority changed');
  }
  return results;
}
export async function recheck(req: FastifyRequest, tx: RepositoryFactory, ctx: ActorContext, s: SelectionType) {
  const row = await tx.repo(C.evacuationFamilies).require(s.aggregate_id),
    fresh = await select(req, tx, ctx, row, s.phase, s.member_ids, s.destination, s.transfer_id ?? undefined);
  if (!isDeepStrictEqual(fresh, s)) throw failure('TRANSFER_STATE_CHANGED', 'transfer', 'Selection changed; review and reconfirm');
  return row;
}
