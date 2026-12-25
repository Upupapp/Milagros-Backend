import { z } from 'zod';
import { AppError } from '../../lib/errors.ts';

/** S06 domain rules only. Not registered as an HTTP API until the S05 authority contract is available. */
const Id = z.uuid();
const Members = z
  .array(Id)
  .min(1)
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length, 'Duplicate member IDs');
const Text = z.string().trim().min(1).max(2000);
export const Placement = z.object({ centre_id: Id, room_id: Id }).strict();
export type Placement = z.infer<typeof Placement>;
export const Stay = z
  .object({
    member_id: Id,
    family_id: Id,
    placement: Placement.nullable(),
    state: z.enum(['present', 'in_transit', 'departed']),
  })
  .strict()
  .superRefine((s, ctx) => {
    if ((s.state === 'present') !== (s.placement !== null))
      ctx.addIssue({ code: 'custom', message: 'Only a present member has a physical placement' });
  });
export type Stay = z.infer<typeof Stay>;
export const Transfer = z
  .object({
    id: Id,
    family_id: Id,
    member_ids: Members,
    source: Placement,
    destination: Placement,
    state: z.enum(['reserved', 'in_transit', 'received', 'cancelled']),
    receiver_user_id: Id.nullable(),
  })
  .strict()
  .superRefine((t, ctx) => {
    if (t.source.centre_id === t.destination.centre_id) ctx.addIssue({ code: 'custom', message: 'Transfer requires a different center' });
    if ((t.state === 'received') !== (t.receiver_user_id !== null))
      ctx.addIssue({ code: 'custom', message: 'Only a received transfer has a receiving actor' });
  });
export type Transfer = z.infer<typeof Transfer>;
export interface State {
  stays: Stay[];
  transfers: Transfer[];
}
export interface Delta {
  placement: Placement;
  present: number;
  reserved: number;
}
export interface Transition {
  state: State;
  deltas: Delta[];
}
export const PhysicalConfirmation = z
  .object({
    token_id: Id,
    actor_user_id: Id,
    family_id: Id,
    member_ids: Members,
    draft_revision: z.number().int().positive(),
    expected_version: z.number().int().positive(),
    purpose: z.enum(['arrival', 'departure', 'receipt', 'checkout']),
    expires_at: z.iso.datetime(),
  })
  .strict();
export type PhysicalConfirmation = z.infer<typeof PhysicalConfirmation>;

const fail = (code: string, message: string): never => {
  throw new AppError(409, code, message);
};
const same = (a: Placement | null, b: Placement) => a?.centre_id === b.centre_id && a.room_id === b.room_id;
const sameMembers = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));
const delta = (placement: Placement, present: number, reserved = 0): Delta => ({ placement: { ...placement }, present, reserved });

/** Token must be server-issued and consumed atomically by the eventual service, never accepted directly from a client. */
export function assertPhysicalConfirmation(
  confirmation: PhysicalConfirmation,
  command: {
    actor_user_id: string;
    family_id: string;
    member_ids: string[];
    draft_revision: number;
    expected_version: number;
    purpose: PhysicalConfirmation['purpose'];
  },
  now: Date,
) {
  PhysicalConfirmation.parse(confirmation);
  Members.parse(command.member_ids);
  if (
    !Number.isFinite(now.getTime()) ||
    Date.parse(confirmation.expires_at) <= now.getTime() ||
    confirmation.actor_user_id !== command.actor_user_id ||
    confirmation.family_id !== command.family_id ||
    confirmation.draft_revision !== command.draft_revision ||
    confirmation.expected_version !== command.expected_version ||
    confirmation.purpose !== command.purpose ||
    !sameMembers(confirmation.member_ids, command.member_ids)
  ) {
    fail('EVAC_CONFIRMATION_STALE', 'Fresh physical confirmation required for this actor, selection and revision');
  }
}

/** Presence/reservation state must also pass these invariants after loading persisted data. */
export function validateState(input: State): State {
  const state = { stays: input.stays.map((s) => Stay.parse(s)), transfers: input.transfers.map((t) => Transfer.parse(t)) };
  if (new Set(state.stays.map((s) => s.member_id)).size !== state.stays.length)
    fail('EVAC_DUPLICATE_MEMBER', 'A member has multiple current states');
  if (new Set(state.transfers.map((t) => t.id)).size !== state.transfers.length)
    fail('EVAC_DUPLICATE_TRANSFER', 'Duplicate transfer identifier');
  const active = state.transfers.filter((t) => t.state === 'reserved' || t.state === 'in_transit');
  const locked = new Set<string>();
  for (const t of active)
    for (const id of t.member_ids) {
      if (locked.has(id)) fail('EVAC_MEMBER_LOCKED', 'A member belongs to multiple active transfers');
      locked.add(id);
      const s = state.stays.find((s) => s.member_id === id && s.family_id === t.family_id);
      if (!s || (t.state === 'reserved' ? s.state !== 'present' || !same(s.placement, t.source) : s.state !== 'in_transit')) {
        fail('EVAC_TRANSFER_STATE', 'Transfer and physical member state disagree');
      }
    }
  for (const s of state.stays)
    if (s.state === 'in_transit' && !locked.has(s.member_id)) fail('EVAC_TRANSFER_STATE', 'Transit member has no active transfer');
  return state;
}

function selected(state: State, family: string, ids: string[]) {
  Id.parse(family);
  Members.parse(ids);
  return ids.map(
    (id) =>
      state.stays.find((s) => s.member_id === id && s.family_id === family) ??
      fail('EVAC_MEMBER_NOT_PRESENT', 'Selected family member has no stay'),
  );
}
function unlocked(state: State, ids: string[]) {
  if (state.transfers.some((t) => ['reserved', 'in_transit'].includes(t.state) && t.member_ids.some((id) => ids.includes(id)))) {
    fail('EVAC_MEMBER_LOCKED', 'Resolve the active transfer before another placement or checkout');
  }
}
function finish(state: State, deltas: Delta[]): Transition {
  return { state: validateState(state), deltas };
}

/** Caller resolves canonical members and verifies identity/physical arrival before this pure transition. */
export function arrive(input: State, family: string, ids: string[], placement: Placement): Transition {
  const state = validateState(input);
  Id.parse(family);
  Members.parse(ids);
  Placement.parse(placement);
  unlocked(state, ids);
  for (const id of ids)
    if (state.stays.some((s) => s.member_id === id && s.state !== 'departed'))
      fail('EVAC_ALREADY_ACTIVE', 'Member is already present or in transit');
  const stays = state.stays.filter((s) => !ids.includes(s.member_id));
  stays.push(...ids.map((member_id) => ({ member_id, family_id: family, placement: { ...placement }, state: 'present' as const })));
  return finish({ ...state, stays }, [delta(placement, ids.length)]);
}

export function reserveTransfer(input: State, id: string, family: string, ids: string[], destination: Placement): Transition {
  const state = validateState(input);
  Id.parse(id);
  Placement.parse(destination);
  if (state.transfers.some((t) => t.id === id))
    fail('EVAC_TRANSFER_EXISTS', 'Transfer ID is already recorded; replay must be resolved by the command ledger');
  const members = selected(state, family, ids);
  unlocked(state, ids);
  const source = members[0]!.placement;
  if (!source) return fail('EVAC_PLACEMENT_MISMATCH', 'Selected members must be present in the same source room');
  if (members.some((s) => s.state !== 'present' || !same(s.placement, source)))
    fail('EVAC_PLACEMENT_MISMATCH', 'Selected members must be present in the same source room');
  if (source.centre_id === destination.centre_id) fail('EVAC_SAME_CENTRE', 'Use an approved room move for the same center');
  return finish(
    {
      ...state,
      transfers: [
        ...state.transfers,
        {
          id,
          family_id: family,
          member_ids: [...ids],
          source: { ...source },
          destination: { ...destination },
          state: 'reserved',
          receiver_user_id: null,
        },
      ],
    },
    [delta(destination, 0, ids.length)],
  );
}

export function moveTransfer(input: State, id: string, action: 'depart' | 'receive' | 'cancel', receiverUserId?: string): Transition {
  const state = validateState(input);
  const t = state.transfers.find((t) => t.id === id) ?? fail('EVAC_TRANSFER_NOT_FOUND', 'No transfer');
  const n = t.member_ids.length;
  let next: Transfer;
  let stays = state.stays;
  let deltas: Delta[];
  if (action === 'depart' && t.state === 'reserved') {
    next = { ...t, state: 'in_transit' };
    stays = stays.map((s) => (t.member_ids.includes(s.member_id) ? { ...s, state: 'in_transit', placement: null } : s));
    deltas = [delta(t.source, -n)];
  } else if (action === 'receive' && t.state === 'in_transit') {
    if (!receiverUserId) return fail('EVAC_RECEIVER_REQUIRED', 'Actual authorized receiving actor required');
    Id.parse(receiverUserId);
    next = { ...t, state: 'received', receiver_user_id: receiverUserId };
    stays = stays.map((s) => (t.member_ids.includes(s.member_id) ? { ...s, state: 'present', placement: { ...t.destination } } : s));
    deltas = [delta(t.destination, n, -n)];
  } else if (action === 'cancel' && t.state === 'reserved') {
    next = { ...t, state: 'cancelled' };
    deltas = [delta(t.destination, 0, -n)];
  } else
    return fail(
      'EVAC_TRANSFER_TRANSITION',
      'Departure cannot be cancelled into fabricated return; receive or use an explicit recovery workflow',
    );
  return finish({ stays, transfers: state.transfers.map((v) => (v.id === id ? next : v)) }, deltas);
}

export const Checkout = z.object({ member_ids: Members, destination: Text, follow_up: Text }).strict();
export function checkout(input: State, family: string, body: z.infer<typeof Checkout>, normalExit = false): Transition {
  (normalExit ? Checkout.extend({ destination: z.string().max(4000), follow_up: z.string().max(4000) }) : Checkout).parse(body);
  const state = validateState(input);
  const members = selected(state, family, body.member_ids);
  unlocked(state, body.member_ids);
  if (members.some((s) => s.state !== 'present')) fail('EVAC_MEMBER_NOT_PRESENT', 'Only physically present members may be checked out');
  const deltas: Delta[] = [];
  for (const s of members) {
    const existing = deltas.find((d) => same(d.placement, s.placement!));
    if (existing) existing.present--;
    else deltas.push(delta(s.placement!, -1));
  }
  return finish(
    { ...state, stays: state.stays.map((s) => (body.member_ids.includes(s.member_id) ? { ...s, state: 'departed', placement: null } : s)) },
    deltas,
  );
}

/**
 * Whether someone still inside or on the way is not in the family (any more): the record and the household disagree, so
 * nothing more may be recorded. A stay that ended is history: whoever left and was then removed from the household must not
 * stop the rest of the family (25 Dec 2026).
 */
export function activeOutsideFamily(state: State, familyId: string, memberIds: readonly string[]) {
  return state.stays.some((s) => s.family_id !== familyId || (s.state !== 'departed' && !memberIds.includes(s.member_id)));
}

/**
 * The record as the check-in, check-out and move pages read it: ended stays and finished moves of people who are no longer
 * in the family are left out, so everyone it names is in the family shown beside it. Whoever is still inside or on the way
 * stays in it. Only for an answer: counts, the placement index and the history use the whole record.
 */
export function familyView(state: State, memberIds: readonly string[]): State {
  return {
    stays: state.stays.filter((s) => s.state !== 'departed' || memberIds.includes(s.member_id)),
    transfers: state.transfers.flatMap((t): Transfer[] => {
      if (t.state === 'reserved' || t.state === 'in_transit') return [t];
      const member_ids = t.member_ids.filter((id) => memberIds.includes(id));
      return member_ids.length ? [{ ...t, member_ids }] : [];
    }),
  };
}

/** Family counts derive from present members per centre; reservation/transit is not occupancy. */
export function counts(input: State, centreId: string) {
  const state = validateState(input);
  Id.parse(centreId);
  const present = state.stays.filter((s) => s.state === 'present' && s.placement?.centre_id === centreId);
  return {
    present_persons: present.length,
    present_families: new Set(present.map((s) => s.family_id)).size,
    reserved_persons: state.transfers
      .filter((t) => ['reserved', 'in_transit'].includes(t.state) && t.destination.centre_id === centreId)
      .reduce((n, t) => n + t.member_ids.length, 0),
  };
}
