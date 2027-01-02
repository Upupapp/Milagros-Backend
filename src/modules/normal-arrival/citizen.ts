import type { FastifyRequest } from 'fastify';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { NotFoundError } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { canonicalFamily } from '../evacuees/identity.ts';
import { validateState } from '../evacuees/transitions.ts';
import { bounded } from '../centre-readiness/basis.ts';
import { isSessionRevoked } from '../identity/sessions.ts';
import type { z } from 'zod';
import { OwnStatus } from './schemas.ts';
import { OwnStay } from '../normal-checkout/schemas.ts';
export function ownStatus(
  req: FastifyRequest,
  tx: RepositoryFactory,
  stayVersion: true,
  allowTransfer?: boolean,
): Promise<z.infer<typeof OwnStay>>;
export function ownStatus(req: FastifyRequest, tx: RepositoryFactory, stayVersion?: false): Promise<z.infer<typeof OwnStatus>>;
export async function ownStatus(req: FastifyRequest, tx: RepositoryFactory, stayVersion = false, allowTransfer = false) {
  if (
    req.server.deps.evacuationAuthority.kind === 'test_only' ||
    req.server.config.SYNTHETIC_ARRIVAL ||
    req.server.config.SYNTHETIC_CHECKOUT ||
    req.server.config.EVAC_PLANNING_SYNTHETIC ||
    req.server.config.CENTRE_REVIEW_SYNTHETIC
  )
    throw new AppError(503, 'ARRIVAL_NORMAL_ENV_REQUIRED', 'Arrival details are not available for sample records.');
  const who = await requireCitizen(req),
    user = await tx.repo(C.users).require(who.user.id),
    account = await tx.repo(C.residentAccounts).require(who.account.id);
  if (user.disabled_at || account.blocked) throw new AppError(403, 'ACCOUNT_BLOCKED', 'Active own account required');
  const family = await tx.repo(C.families).findOne({ owner_account_id: account.id });
  if (!family) throw new AppError(404, 'EVAC_FAMILY_UNAVAILABLE', 'No family is recorded for your account yet.');
  const session = req.auth?.session;
  if (
    user.token_version !== who.user.token_version ||
    (session && (session.expiresAt <= req.server.deps.clock.now() || (session.key && (await isSessionRevoked(tx, session.key)))))
  )
    throw new AppError(401, 'SESSION_REVOKED', 'Current own session required');
  const identity = await canonicalFamily(tx, family.id),
    row = await tx.repo(C.evacuationFamilies).findOne({ family_id: family.id });
  if (row && (row.owner_user_id !== user.id || row.owner_account_id !== account.id || row.household_id !== identity.household_id))
    throw new AppError(404, 'EVAC_FAMILY_UNAVAILABLE', 'No current own evacuation record');
  if (row) validateState(row.state);
  if (!allowTransfer && row?.state.transfers.length)
    throw new AppError(426, 'EVAC_CLIENT_UPDATE_REQUIRED', 'Update this client to view complete own transfer history');
  if (
    !stayVersion &&
    row &&
    ((await tx.repo(C.normalCheckoutCommands).findOne({ aggregate_id: row.id, kind: 'checkout' })) ||
      (await tx.repo(C.evacuationHistory).findOne({ aggregate_id: row.id, action: 'checkout' })))
  )
    throw new AppError(426, 'EVAC_CLIENT_UPDATE_REQUIRED', 'Update this client to view complete own stay and checkout history');
  const centre = async (id: string) => {
    const c = await tx.repo(C.evacuationCentres).require(id);
    if (!c.managed_profile || !c.profile_state || (await tx.repo(C.arrivalSources).findOne({ centre_id: id })))
      throw new AppError(409, 'ARRIVAL_CENTRE_UNAVAILABLE', "The center's name is not available right now. Try again shortly.");
    return { id: c.id, label: c.profile_state.profile.name };
  };
  const historyCentre = async (id: string, version: number) => {
    try {
      return { centre: await centre(id), centre_label_source: 'current_lookup' as const };
    } catch (e) {
      if (!stayVersion || !(e instanceof NotFoundError || (e instanceof AppError && e.code === 'ARRIVAL_CENTRE_UNAVAILABLE'))) throw e;
      if (await tx.repo(C.arrivalSources).findOne({ centre_id: id })) throw e;
      const commands = row
        ? await tx.repo(C.normalArrivalCommands).find({ where: { aggregate_id: row.id, kind: 'arrive' }, limit: 501 })
        : [];
      bounded(commands.length);
      const matches = commands.filter(
        (c) =>
          c.original.aggregate_version === version &&
          c.original.family_id === family.id &&
          c.original.selection?.placement.centre_id === id,
      );
      if (matches.length !== 1 || !matches[0]!.original.selection)
        throw new AppError(409, 'ARRIVAL_HISTORY_UNAVAILABLE', 'Where this arrival was recorded cannot be confirmed, so it is not shown.');
      return { centre: { id, label: matches[0]!.original.selection.centre_label }, centre_label_source: 'recorded_snapshot' as const };
    }
  };
  if (row && (row.state.stays.some((s) => s.family_id !== family.id) || row.state.transfers.some((t) => t.family_id !== family.id)))
    throw new AppError(409, 'ARRIVAL_IDENTITY_CHANGED', "The family's records do not agree. Correct the family record first.");
  // Somebody whose household was combined into another one (2 Jan 2027) is checked in with that family. Their own stay there is
  // found by their account, or the phone would say that they are not inside. Nothing else of that family is answered.
  const mine = family.combined_into ? await tx.repo(C.evacuationMembers).findOne({ identity_key: `account:${account.id}` }) : null,
    joined = mine && mine.family_id !== family.id ? mine : null,
    joinedRow = joined ? await tx.repo(C.evacuationFamilies).require(joined.aggregate_id) : null;
  const members = [];
  for (const member of identity.display.members) {
    if (joined && member.is_head) {
      members.push({
        member_id: member.member_id,
        display_name: member.name,
        record_present: true,
        recorded_state: joined.state,
        centre: joined.state === 'present' && joined.centre_id ? await centre(joined.centre_id) : null,
      });
      continue;
    }
    const stay = row?.state.stays.find((s) => s.member_id === member.member_id);
    members.push({
      member_id: member.member_id,
      display_name: member.name,
      record_present: !!stay,
      recorded_state: stay?.state ?? null,
      centre: stay?.state === 'present' && stay.placement ? await centre(stay.placement.centre_id) : null,
    });
  }
  const history: z.infer<typeof OwnStay>['history'] = [];
  if (row) {
    const events = await tx.repo(C.evacuationHistory).find({ where: { aggregate_id: row.id, action: 'arrive' }, limit: 501 });
    bounded(events.length);
    events.sort((a, b) => b.snapshot.version - a.snapshot.version || b.id.localeCompare(a.id));
    for (const event of events) {
      if (
        event.snapshot.owner_user_id !== user.id ||
        event.snapshot.owner_account_id !== account.id ||
        event.snapshot.family_id !== family.id
      )
        throw new AppError(403, 'ARRIVAL_HISTORY_SCOPE', 'Historical own event authorization unavailable');
      const ownIds = (event.detail?.member_ids ?? []).filter((id) => identity.member_ids.includes(id));
      if (!ownIds.length) continue;
      if (new Set(ownIds).size !== ownIds.length) throw new AppError(409, 'ARRIVAL_HISTORY_UNAVAILABLE', 'Duplicate selected event member');
      const placements = ownIds.map((id) => event.snapshot.state.stays.find((s) => s.member_id === id && s.state === 'present')?.placement);
      if (placements.some((p) => !p) || new Set(placements.map((p) => p!.centre_id)).size !== 1)
        throw new AppError(409, 'ARRIVAL_HISTORY_UNAVAILABLE', 'The arrival records do not agree. Contact the system administrator.');
      history.push({
        id: event.id,
        version: event.snapshot.version,
        kind: 'arrive' as const,
        recorded_at: event.created_at,
        member_ids: ownIds,
        ...(await historyCentre(placements[0]!.centre_id, event.snapshot.version)),
        centre_role: 'arrival_centre' as const,
      });
    }
  }
  const result = {
    contract: 'S06-OWN-ARRIVAL-1' as const,
    freshness: 'server_rechecked' as const,
    server_as_of: req.server.deps.clock.now().toISOString(),
    family_id: family.id,
    version: Math.max(row?.version ?? 0, joinedRow?.version ?? 0),
    availability: 'available' as const,
    registered: !!row || !!joinedRow,
    membership_complete: true as const,
    canonical_member_count: identity.member_ids.length,
    history_complete: true as const,
    members,
    history,
  };
  if (!stayVersion) return OwnStatus.parse(result);
  const timeline: {
    id: string;
    version: number;
    kind: 'arrive' | 'checkout';
    recorded_at: string;
    member_ids: string[];
    centre: { id: string; label: string };
    centre_role: 'arrival_centre' | 'checked_out_from';
    centre_label_source: 'current_lookup' | 'recorded_snapshot';
  }[] = history;
  if (row) {
    const events = await tx.repo(C.evacuationHistory).find({ where: { aggregate_id: row.id, action: 'checkout' }, limit: 501 });
    bounded(events.length);
    const commands = await tx.repo(C.normalCheckoutCommands).find({ where: { aggregate_id: row.id, kind: 'checkout' }, limit: 501 });
    bounded(commands.length);
    for (const event of events) {
      if (
        event.snapshot.owner_user_id !== user.id ||
        event.snapshot.owner_account_id !== account.id ||
        event.snapshot.family_id !== family.id
      )
        throw new AppError(403, 'CHECKOUT_HISTORY_SCOPE', 'Historical own event authorization unavailable');
      const matches = commands.filter((c) => c.original.aggregate_version === event.snapshot.version);
      if (matches.length !== 1) throw new AppError(409, 'CHECKOUT_HISTORY_UNAVAILABLE', 'Typed historical checkout source required');
      const o = matches[0]!.original;
      if (
        o.family_id !== family.id ||
        o.aggregate_id !== row.id ||
        JSON.stringify([...(event.detail?.member_ids ?? [])].sort()) !== JSON.stringify([...o.selection.member_ids].sort())
      )
        throw new AppError(409, 'CHECKOUT_HISTORY_UNAVAILABLE', 'Historical typed checkout binding inconsistent');
      const ids = o.selection.member_ids.filter((id) => identity.member_ids.includes(id));
      if (!ids.length) continue;
      if (ids.some((id) => event.snapshot.state.stays.find((s) => s.member_id === id)?.state !== 'departed'))
        throw new AppError(409, 'CHECKOUT_HISTORY_UNAVAILABLE', 'Historical checkout state inconsistent');
      const c = await tx.repo(C.evacuationCentres).get(o.selection.source.centre_id);
      if (c && (await tx.repo(C.arrivalSources).findOne({ centre_id: c.id })))
        throw new AppError(409, 'CHECKOUT_HISTORY_UNAVAILABLE', 'Normal historical source unavailable');
      const label =
        c?.managed_profile && c.profile_state
          ? { id: c.id, label: c.profile_state.profile.name }
          : { id: o.selection.source.centre_id, label: o.selection.source.centre_label };
      if (!label.label) throw new AppError(409, 'CHECKOUT_HISTORY_UNAVAILABLE', 'Trustworthy historical center label required');
      timeline.push({
        id: event.id,
        version: event.snapshot.version,
        kind: 'checkout',
        recorded_at: event.created_at,
        member_ids: ids,
        centre: label,
        centre_role: 'checked_out_from',
        centre_label_source: c?.managed_profile && c.profile_state ? 'current_lookup' : 'recorded_snapshot',
      });
    }
  }
  bounded(timeline.length);
  timeline.sort((a, b) => b.version - a.version || b.id.localeCompare(a.id));
  return OwnStay.parse({ ...result, contract: 'S06-OWN-STAY-2' as const, history: timeline });
}
