import type { FastifyRequest } from 'fastify';
import { isDeepStrictEqual } from 'node:util';
import { C, type EvacuationRow } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { openingCounts, counterData, counterMatches, centreScope, bounded } from '../centre-readiness/basis.ts';
import { evacuationFamily } from '../evacuees/identity.ts';
import { checkout, validateState } from '../evacuees/transitions.ts';
import { hash } from '../damage/service.ts';
import type { access } from '../evacuees/service.ts';
import { Binding, Selection, Source, type ReasonType, type SelectionType, type DepartureType } from './schemas.ts';
type Context = Awaited<ReturnType<typeof access>>;
export function reason(code: ReasonType['code'], source: ReasonType['source'], detail: string): ReasonType {
  return { code, source, detail };
}
function reconciliation(detail = 'Contact the coordinator to reconcile the recorded stay and counts.') {
  return new AppError(409, 'CHECKOUT_RECONCILIATION_REQUIRED', 'This record needs reconciliation', {
    reasons: [reason('POPULATION_RECONCILIATION_REQUIRED', 'population', detail)],
  });
}
export function affected(row: EvacuationRow) {
  validateState(row.state);
  const ids = [
    ...new Set([
      ...row.state.stays.flatMap((s) => (s.placement ? [s.placement.centre_id] : [])),
      ...row.state.transfers
        .filter((t) => ['reserved', 'in_transit'].includes(t.state))
        .flatMap((t) => [t.source.centre_id, t.destination.centre_id]),
    ]),
  ].sort();
  bounded(ids.length, 100);
  return ids;
}
export async function identity(tx: RepositoryFactory, row: EvacuationRow) {
  const i = await evacuationFamily(tx, row.family_id);
  if (
    i.owner_user_id !== row.owner_user_id ||
    i.owner_account_id !== row.owner_account_id ||
    i.household_id !== row.household_id ||
    row.state.stays.some((s) => s.family_id !== row.family_id || !i.member_ids.includes(s.member_id))
  )
    throw reconciliation('Canonical family identity needs reconciliation.');
  return i;
}
export async function recordedSource(tx: RepositoryFactory, ctx: Context, row: EvacuationRow, ids: string[]) {
  await identity(tx, row);
  const stays = ids.map((id) => row.state.stays.find((s) => s.member_id === id));
  if (!stays.length || stays.some((s) => s?.state !== 'present' || !s.placement)) return null;
  const p = stays[0]!.placement!;
  if (stays.some((s) => s!.placement!.centre_id !== p.centre_id || s!.placement!.room_id !== p.room_id)) return null;
  const c = await centreScope(tx, ctx, p.centre_id),
    cfg = await tx.repo(C.centreConfigurations).findOne({ centre_id: c.id }),
    room = cfg?.inventory.rooms.find((r) => r.id === p.room_id);
  if (room && c.profile_state)
    return Source.parse({
      ...p,
      centre_label: c.profile_state.profile.name,
      room_label: room.name,
      label_source: 'current_lookup',
      inventory_status: room.archived || !cfg!.inventory.zones.some((z) => z.id === room.zone_id && !z.archived) ? 'archived' : 'current',
      readonly: true,
    });
  const commands = await tx.repo(C.normalArrivalCommands).find({ where: { aggregate_id: row.id, kind: 'arrive' }, limit: 501 });
  bounded(commands.length);
  commands.sort((a, b) => b.original.aggregate_version - a.original.aggregate_version);
  const prior = commands.find(
    (v) =>
      v.original.family_id === row.family_id &&
      v.original.selection?.placement.centre_id === p.centre_id &&
      v.original.selection.placement.room_id === p.room_id,
  )?.original.selection;
  return prior
    ? Source.parse({
        ...p,
        centre_label: prior.centre_label,
        room_label: prior.room_label,
        label_source: 'recorded_snapshot',
        inventory_status: 'unresolved',
        readonly: true,
      })
    : null;
}
export async function exitCounter(req: FastifyRequest, tx: RepositoryFactory, ctx: Context, id: string, match = true) {
  const b = await openingCounts(req, tx, ctx, id, true),
    c = await tx.repo(C.readinessCounters).findOne({ centre_id: id });
  if (!c || c.generation < 1)
    throw reconciliation(
      'This center has no opening count yet: no readiness with an opening count has been approved for it. Contact the coordinator.',
    );
  if (match && !counterMatches(c, b))
    throw reconciliation("The center's saved count no longer matches its recorded stays. Contact the coordinator to reconcile them.");
  return {
    basis: b,
    counter: c,
    binding: Binding.parse({
      centre_id: id,
      counter_id: c.id,
      opening_generation: c.generation,
      counter_version: c.version,
      population_hash: b.population_hash,
    }),
    result: { centre_id: id, opening_generation: c.generation, counter_version: c.version, counts: c.counts },
  };
}
export function asReasons(e: AppError): ReasonType[] {
  if (e.statusCode === 403) return [reason('EXIT_SCOPE_REQUIRED', 'scope', 'Current source and population scope required.')];
  if (e.statusCode === 503) return [reason('DEPENDENCY_UNAVAILABLE', 'dependency', 'Complete source verification is unavailable.')];
  // E2E 10 Dec 2026 (flow 06): a center's counts can be unreadable for several reasons (no opening count yet, a sample
  // source, an incomplete placement index), but the departure page only ever said "Contact the coordinator", so nobody
  // could tell which. A reconciliation refusal keeps its own reasons; any other refusal is passed on in its own words.
  const own = (e.details as { reasons?: ReasonType[] } | undefined)?.reasons;
  if (own?.length) return own;
  const generic = 'Contact the coordinator to reconcile the recorded stay and counts.';
  return [reason('POPULATION_RECONCILIATION_REQUIRED', 'population', e.message ? `${e.message} ${generic}` : generic)];
}
export async function reads(req: FastifyRequest, tx: RepositoryFactory, ctx: Context, row: EvacuationRow, roomNames = false) {
  const ids = affected(row),
    refs = await tx.repo(C.evacuationCentreRefs).find({ where: { aggregate_id: row.id }, limit: 101 });
  bounded(refs.length, 100);
  const index = await tx.repo(C.evacuationStateIndex).findOne({ aggregate_id: row.id });
  if (!index || index.state_hash !== hash(row.state) || !isDeepStrictEqual(refs.map((r) => r.centre_id).sort(), ids))
    throw reconciliation('Canonical placement index needs reconciliation.');
  const counter_reads = [];
  for (const centre_id of ids) {
    // E2E 10 Dec 2026 (flow 06): the center's name, so the departure page need not ask the Manage-only source options.
    const centre = await tx.repo(C.evacuationCentres).get(centre_id),
      centre_label = centre ? (centre.profile_state?.profile.name ?? centre.name) : null;
    try {
      const a = await exitCounter(req, tx, ctx, centre_id);
      counter_reads.push({
        centre_id,
        centre_label,
        status: 'current' as const,
        binding: a.binding,
        result: a.result,
        ...(roomNames
          ? {
              room_names: a.counter.counts.rooms.flatMap((r) => {
                const name = a.basis.rooms.find((v) => v.room_id === r.room_id)?.name;
                return name ? [{ room_id: r.room_id, name }] : [];
              }),
            }
          : {}),
        reasons: [] as [],
        checked_at: req.server.deps.clock.now().toISOString(),
      });
    } catch (e) {
      if (!(e instanceof AppError) || ![403, 409, 503].includes(e.statusCode)) throw e;
      counter_reads.push({
        centre_id,
        centre_label,
        status: 'unavailable' as const,
        binding: null,
        result: null,
        reasons: asReasons(e),
        checked_at: req.server.deps.clock.now().toISOString(),
      });
    }
  }
  return {
    counters: counter_reads.flatMap((r) => (r.result ? [r.result] : [])),
    counter_reads,
    counters_complete: counter_reads.every((r) => r.status === 'current'),
  };
}
export async function selection(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  row: EvacuationRow,
  memberIds: string[],
): Promise<SelectionType> {
  const i = await identity(tx, row),
    ids = [...memberIds].sort();
  if (new Set(ids).size !== ids.length || !ids.length || ids.some((id) => !i.member_ids.includes(id)))
    throw new AppError(400, 'CHECKOUT_SELECTION_INVALID', 'Choose current members of this family.');
  const stays = ids.map((id) => row.state.stays.find((s) => s.member_id === id));
  if (stays.some((s) => s?.state !== 'present' || !s.placement))
    throw new AppError(409, 'CHECKOUT_SELECTION_CHANGED', 'Only members currently recorded present can be checked out', {
      reasons: [reason('MEMBER_NOT_PRESENT', 'stay', 'No selected present stay is available.')],
    });
  const source = stays[0]!.placement!;
  if (stays.some((s) => s!.placement!.centre_id !== source.centre_id || s!.placement!.room_id !== source.room_id))
    throw new AppError(409, 'CHECKOUT_SELECTION_CHANGED', 'Select members from one recorded room', {
      reasons: [reason('ONE_SOURCE_ROOM_REQUIRED', 'stay', 'Choose one recorded source room.')],
    });
  if (row.state.transfers.some((t) => ['reserved', 'in_transit'].includes(t.state) && t.member_ids.some((id) => ids.includes(id))))
    throw new AppError(409, 'CHECKOUT_SELECTION_CHANGED', 'Resolve the active transfer before checkout', {
      reasons: [reason('MEMBER_TRANSFER_LOCKED', 'stay', 'Selected members have an active transfer lock.')],
    });
  checkout(row.state, row.family_id, { member_ids: ids, destination: '', follow_up: '' }, true);
  const checked = await reads(req, tx, ctx, row);
  if (!checked.counters_complete) throw reconciliation();
  const c = await centreScope(tx, ctx, source.centre_id),
    cfg = await tx.repo(C.centreConfigurations).findOne({ centre_id: c.id }),
    room = cfg?.inventory.rooms.find((r) => r.id === source.room_id);
  if (!room || !c.profile_state || !checked.counters.find((v) => v.centre_id === c.id)?.counts.rooms.some((r) => r.room_id === room.id))
    throw reconciliation('Recorded source room needs independent reconciliation; do not replace it.');
  return Selection.parse({
    aggregate_id: row.id,
    aggregate_version: row.version,
    family_id: row.family_id,
    identity_fingerprint: i.fingerprint,
    stay_fingerprint: hash(stays),
    member_ids: ids,
    source: {
      ...source,
      centre_label: c.profile_state.profile.name,
      room_label: room.name,
      label_source: 'current_lookup',
      inventory_status: room.archived || !cfg!.inventory.zones.some((z) => z.id === room.zone_id && !z.archived) ? 'archived' : 'current',
      readonly: true,
    },
    sources: checked.counter_reads.flatMap((r) => (r.binding ? [r.binding] : [])),
  });
}
const canonical = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canonical)
    : v !== null && typeof v === 'object'
      ? Object.fromEntries(
          Object.entries(v)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, x]) => [k, canonical(x)]),
        )
      : v;
export function requestHash(v: unknown) {
  return hash(canonical(v));
}
export function selectionHash(selection: SelectionType, departure: DepartureType) {
  return requestHash({ namespace: 'S06-CHECKOUT-1', selection, departure });
}
export async function refresh(req: FastifyRequest, tx: RepositoryFactory, ctx: Context, s: SelectionType) {
  const results = [];
  for (const b of s.sources) {
    const a = await exitCounter(req, tx, ctx, b.centre_id, false);
    if (a.counter.id !== b.counter_id || a.counter.version !== b.counter_version || a.counter.generation !== b.opening_generation)
      throw reconciliation();
    const c = await tx.repo(C.readinessCounters).update(a.counter.id, counterData(a.basis), b.counter_version);
    results.push({ centre_id: b.centre_id, opening_generation: c.generation, counter_version: c.version, counts: c.counts });
  }
  for (const b of s.sources) await exitCounter(req, tx, ctx, b.centre_id);
  return results;
}
