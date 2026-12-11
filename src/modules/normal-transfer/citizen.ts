import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { ownStatus } from '../normal-arrival/citizen.ts';
import { bounded } from '../centre-readiness/basis.ts';
import { OwnStay3 } from './schemas.ts';
export async function ownStay(req: FastifyRequest, tx: RepositoryFactory) {
  const base = await ownStatus(req, tx, true, true),
    row = await tx.repo(C.evacuationFamilies).findOne({ family_id: base.family_id });
  if (!row) return OwnStay3.parse({ ...base, contract: 'S06-OWN-STAY-3', transfers: [] });
  const commands = await tx.repo(C.normalTransferCommands).find({ where: { aggregate_id: row.id }, limit: 1001 }),
    events = await tx.repo(C.evacuationHistory).find({ where: { aggregate_id: row.id }, limit: 1001 });
  bounded(commands.length, 1000);
  bounded(events.length, 1000);
  const fail = () => new AppError(409, 'TRANSFER_HISTORY_UNAVAILABLE', 'Complete trustworthy own transfer history unavailable');
  const label = async (p: { centre_id: string; centre_label: string }) => {
    const c = await tx.repo(C.evacuationCentres).get(p.centre_id);
    if (await tx.repo(C.arrivalSources).findOne({ centre_id: p.centre_id })) throw fail();
    return {
      id: p.centre_id,
      label: c?.managed_profile && c.profile_state ? c.profile_state.profile.name : p.centre_label,
      label_source: c?.managed_profile && c.profile_state ? ('current_lookup' as const) : ('recorded_snapshot' as const),
    };
  };
  const members = new Set(base.members.map((m) => m.member_id)),
    physical = commands.filter((c) => ['reserve', 'depart', 'receive', 'cancel'].includes(c.kind)),
    history: z.infer<typeof OwnStay3>['history'] = [...base.history];
  const kinds = {
    transfer_reserve: 'transfer_reserved',
    depart: 'transfer_departed',
    receive: 'transfer_received',
    transfer_cancel: 'transfer_cancelled',
  } as const;
  if (physical.length !== events.filter((e) => Object.hasOwn(kinds, e.action)).length) throw fail();
  for (const event of events) {
    if (!Object.hasOwn(kinds, event.action)) continue;
    if (
      event.snapshot.owner_user_id !== row.owner_user_id ||
      event.snapshot.owner_account_id !== row.owner_account_id ||
      event.snapshot.family_id !== base.family_id
    )
      throw new AppError(403, 'TRANSFER_HISTORY_SCOPE', 'Historical own transfer scope unavailable');
    const matches = physical.filter((c) => c.original.aggregate_version === event.snapshot.version);
    if (matches.length !== 1) throw fail();
    const o = matches[0]!.original,
      s = o.selection;
    const expected = o.kind === 'reserve' ? 'transfer_reserve' : o.kind === 'cancel' ? 'transfer_cancel' : o.kind;
    if (
      expected !== event.action ||
      o.family_id !== base.family_id ||
      o.transfer_id !== event.detail?.transfer_id ||
      JSON.stringify([...s.member_ids].sort()) !== JSON.stringify([...(event.detail?.member_ids ?? [])].sort())
    )
      throw fail();
    const ids = s.member_ids.filter((id) => members.has(id));
    if (!ids.length) continue;
    const t = event.snapshot.state.transfers.find((t) => t.id === o.transfer_id);
    if (!t || t.state !== o.transfer_state) throw fail();
    history.push({
      id: event.id,
      version: event.snapshot.version,
      recorded_at: event.created_at,
      member_ids: ids,
      kind: kinds[event.action as keyof typeof kinds],
      transfer_id: o.transfer_id,
      source: await label(s.source),
      destination: await label(s.destination),
    });
  }
  const transfers = [];
  for (const t of row.state.transfers) {
    const ids = t.member_ids.filter((id) => members.has(id));
    if (!ids.length) continue;
    const matches = physical
        .filter((c) => c.original.transfer_id === t.id)
        .sort((a, b) => b.original.aggregate_version - a.original.aggregate_version),
      o = matches[0]?.original;
    if (
      !o ||
      o.transfer_state !== t.state ||
      o.selection.source.centre_id !== t.source.centre_id ||
      o.selection.source.room_id !== t.source.room_id ||
      o.selection.destination.centre_id !== t.destination.centre_id ||
      o.selection.destination.room_id !== t.destination.room_id
    )
      throw fail();
    transfers.push({
      id: t.id,
      member_ids: ids,
      state: t.state,
      source: await label(o.selection.source),
      destination: await label(o.selection.destination),
    });
  }
  bounded(history.length, 1000);
  history.sort((a, b) => b.version - a.version || b.id.localeCompare(a.id));
  return OwnStay3.parse({ ...base, contract: 'S06-OWN-STAY-3', transfers, history });
}
