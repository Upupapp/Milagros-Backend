import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { assertCan, assertSub, assertInScope, requireStaff, loadPerson } from '../access/service.ts';
import { can, inScope } from '../access/engine.ts';
import { isSessionRevoked } from '../identity/sessions.ts';
import { scoped as configurationScope } from '../centre-config/service.ts';
import { canonicalFamily } from '../evacuees/identity.ts';
import { access as evacuationAccess, office } from '../evacuees/service.ts';
import {
  boundary,
  actions,
  item,
  SourceData,
  Source,
  type Compare,
  type Proof,
  type Identity,
  type FamilyView,
  type Comparison,
} from './schemas.ts';
import { assertWithin } from '../../lib/row-limits.ts';
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const time = (req: FastifyRequest) => req.server.deps.clock.now().toISOString();
const denied = (m: string) => new AppError(403, 'PLANNING_ACCESS', m);
function enabled(req: Pick<FastifyRequest, 'server'>) {
  if (
    !req.server.config.EVAC_PLANNING_SYNTHETIC ||
    req.server.config.NODE_ENV === 'production' ||
    req.server.config.AUTH_PROVIDER !== 'mock'
  )
    throw new AppError(
      503,
      'PLANNING_UNCONFIGURED',
      'Planning is not available: the planning rules are not set and sample planning is switched off.',
    );
}
export async function access(req: FastifyRequest, tx: RepositoryFactory, action = 'View', privateRequired = false) {
  req.staffCtx = undefined;
  const ctx = await requireStaff(req),
    u = await tx.repo(C.users).require(ctx.user.id),
    session = req.auth?.session;
  if (
    u.disabled_at ||
    u.token_version !== ctx.user.token_version ||
    (session && (session.expiresAt <= req.server.deps.clock.now() || (session.key && (await isSessionRevoked(tx, session.key)))))
  )
    throw new AppError(401, 'SESSION_REVOKED', 'Current actual session required');
  if (ctx.viewingAs || ctx.person.superAdmin || ctx.actor.id !== ctx.person.id || u.person_id !== ctx.person.id)
    throw denied('Actual ordinary user/person required; no Super Admin or view-as');
  assertSub(ctx.person, 'sakuna', item);
  assertCan(ctx.person, 'sakuna', item, 'View');
  assertCan(ctx.person, 'sakuna', item, action);
  if (privateRequired) assertCan(ctx.person, 'sakuna', item, 'View planning private');
  return ctx;
}
export async function context(req: FastifyRequest, tx: RepositoryFactory) {
  const ctx = await access(req, tx);
  return {
    ...boundary,
    user_id: ctx.user.id,
    person_id: ctx.person.id,
    actions: actions.filter((a) => can(ctx.person, 'sakuna', item, a)),
    sources: req.server.config.EVAC_PLANNING_SYNTHETIC ? ('synthetic_only' as const) : ('unconfigured' as const),
    max_selected: 31 as const,
    server_time: time(req),
  };
}
function proofCurrent(req: FastifyRequest, p: z.infer<typeof Proof>, purpose: z.infer<typeof Proof>['purpose']) {
  const now = Date.parse(time(req));
  return (
    p.purpose === purpose &&
    p.configured &&
    !p.revoked &&
    p.qualification === 'synthetic_only' &&
    p.effective !== null &&
    p.expires !== null &&
    Date.parse(p.effective) < Date.parse(p.expires) &&
    Date.parse(p.effective) <= now &&
    now < Date.parse(p.expires)
  );
}
async function resolve(req: FastifyRequest, tx: RepositoryFactory, id: string, familyId?: string) {
  enabled(req);
  const ctx = await access(req, tx, 'View', true),
    source = await tx.repo(C.planningSources).require(id);
  if (!Source.safeParse(source).success)
    throw new AppError(503, 'PLANNING_SOURCE_UNAVAILABLE', 'The saved sample source cannot be used. Start a new sample set.');
  if (familyId && familyId !== source.family_id) throw denied('Source belongs to another canonical family');
  const evac = await evacuationAccess(req, tx);
  assertCan(evac.person, 'sakuna', 'Evacuee monitoring', 'View evacuee needs');
  office(evac, source.office_id);
  await tx.repo(C.offices).require(source.office_id);
  const family = await tx.repo(C.families).require(source.family_id),
    currentBar = await tx.repo(C.barangays).require(family.barangay_id),
    originalBar = await tx.repo(C.barangays).require(source.family_barangay_id);
  assertInScope(ctx.person, 'sakuna', currentBar.name);
  assertInScope(ctx.person, 'sakuna', originalBar.name);
  const identity = await canonicalFamily(tx, family.id),
    needs = await tx.repo(C.vulnerability).findOne({ family_id: family.id });
  if (needs && (needs.owner_account_id !== identity.owner_account_id || needs.household_id !== identity.household_id))
    throw new AppError(409, 'PLANNING_NEEDS_CHANGED', "The family's needs changed. Reload the family and check them again.");
  const centres = [];
  for (const c of source.centres) {
    const a = await configurationScope(req, tx, c.configuration_id, 'View', true);
    assertCan(a.ctx.person, 'sakuna', 'Centre configuration', 'View private configuration evidence');
    if (a.row.centre_id !== c.centre_id)
      throw new AppError(409, 'PLANNING_SOURCE_CHANGED', "The centre's setup changed. Reload the centre and check it again.");
    centres.push(a);
  }
  req.staffCtx = ctx;
  const receiverUser = await tx.repo(C.users).get(source.receiver.user_id),
    receiverProfile = await tx.repo(C.staffProfiles).findOne({ user_id: source.receiver.user_id }),
    receiverPerson = receiverProfile ? await loadPerson(tx, receiverProfile) : null,
    receiverAssignment = receiverProfile ? await tx.repo(C.evacuationAccess).findOne({ person_id: receiverProfile.person_id }) : null,
    receiverGrants = receiverProfile ? await tx.repo(C.staffGrants).find({ where: { staff_id: receiverProfile.id } }) : [];
  const receiverValid =
    !!receiverUser &&
    !receiverUser.disabled_at &&
    receiverUser.kind === 'staff' &&
    !!receiverProfile &&
    !receiverProfile.super_admin &&
    receiverProfile.person_id === source.receiver.person_id &&
    receiverUser.person_id === source.receiver.person_id &&
    !!receiverPerson &&
    can(receiverPerson, 'sakuna', 'Evacuee monitoring', 'Receive evacuation') &&
    !!receiverAssignment &&
    receiverAssignment.office_ids.includes(source.office_id) &&
    receiverAssignment.receiving_centre_ids.includes(source.receiver.centre_id) &&
    centres.filter((c) => c.row.centre_id === source.receiver.centre_id).every((c) => inScope(receiverPerson, 'sakuna', c.centre.barangay));
  let receiverHistoryScope = true;
  for (const c of centres.filter((c) => c.row.centre_id === source.receiver.centre_id)) {
    const historic = await tx.repo(C.centreHistory).find({ where: { centre_id: c.row.centre_id }, limit: 501 });
    assertWithin(historic.length, 500, 'planning records', { message: 'Narrow receiver historical scope' });
    if (!receiverPerson || historic.some((h) => !inScope(receiverPerson, 'sakuna', h.snapshot.barangay))) receiverHistoryScope = false;
  }
  const bindings = centres.map((c) => ({
    centre_id: c.row.centre_id,
    configuration_id: c.row.id,
    profile_revision: c.profile.content_revision,
    configuration_version: c.row.version,
    dependency_revision: c.row.dependency_revision,
    profile_sha256: sha(c.profile.profile),
    configuration_sha256: sha(c.row),
  }));
  const sourceHash = sha({
    source,
    identity_fingerprint: identity.fingerprint,
    needs: needs ?? null,
    bindings,
    receiverUser: receiverUser
      ? {
          id: receiverUser.id,
          version: receiverUser.version,
          token_version: receiverUser.token_version,
          disabled_at: receiverUser.disabled_at,
        }
      : null,
    receiverProfile,
    receiverAssignment,
    receiverGrants,
  });
  const identityView: z.infer<typeof Identity> = {
    source_id: source.id,
    source_version: source.version,
    source_sha256: sourceHash,
    family_id: identity.family_id,
    identity_kind: identity.identity,
    identity_fingerprint: identity.fingerprint,
    needs_revision: needs?.dependency_revision ?? 0,
    needs_row_version: needs?.version ?? 0,
    needs_sha256: needs ? sha(needs) : null,
    canonical_centres: bindings,
  };
  return { ctx, evac, source, identity, needs, centres, receiverValid: receiverValid && receiverHistoryScope, identityView };
}
function members(r: Awaited<ReturnType<typeof resolve>>) {
  return r.identity.display.members.map((m) => {
    const n = r.needs?.members.find((n) => n.individual_id === m.member_id),
      state = r.source.member_states.find((s) => s.member_id === m.member_id);
    return {
      member_id: m.member_id,
      label: m.name,
      mobility: n?.mobility.status ?? ('unknown' as const),
      medical: n?.medical.status ?? ('unknown' as const),
      assisted: n?.assisted.status ?? ('unknown' as const),
      current_state: state?.state ?? ('unknown' as const),
    };
  });
}
export async function family(req: FastifyRequest, tx: RepositoryFactory, id: string): Promise<z.infer<typeof FamilyView>> {
  const r = await resolve(req, tx, id);
  return { ...boundary, source: r.source, identity: r.identityView, members: members(r), server_time: time(req) };
}
export async function sources(req: FastifyRequest, tx: RepositoryFactory, q: { office_id: string; limit?: number; cursor?: string }) {
  const ctx = await access(req, tx);
  const evac = await evacuationAccess(req, tx);
  office(evac, q.office_id);
  if (!can(ctx.person, 'sakuna', item, 'View planning private') || !can(evac.person, 'sakuna', 'Evacuee monitoring', 'View evacuee needs'))
    return { ...boundary, private_fields: 'withheld' as const, items: null, next_cursor: null };
  if (!req.server.config.EVAC_PLANNING_SYNTHETIC) return { ...boundary, private_fields: 'included' as const, items: [], next_cursor: null };
  const candidates = await tx.repo(C.planningSources).find({ where: { office_id: q.office_id }, limit: 65 });
  assertWithin(candidates.length, 64, 'planning records', { message: 'Narrow planning sources' });
  const ids = [];
  for (const s of candidates) {
    try {
      await resolve(req, tx, s.id);
      ids.push(s.id);
    } catch (e) {
      if (e instanceof AppError && e.statusCode === 403) continue;
      throw e;
    }
  }
  const page = await tx.repo(C.planningSources).list({ ...q, in: { id: ids } });
  return {
    ...boundary,
    private_fields: 'included' as const,
    ...page,
    items: page.items.map((s) => ({
      id: s.id,
      version: s.version,
      label: s.label,
      family_id: s.family_id,
      office_id: s.office_id,
      fixture_key: s.fixture_key,
    })),
  };
}
/** Insert-only non-HTTP fixture setup, never real policy or runtime physical authority. */
export async function bootstrap(req: Pick<FastifyRequest, 'server'>, tx: RepositoryFactory, input: z.infer<typeof SourceData>) {
  enabled(req);
  const source = SourceData.parse(input);
  assertWithin((await tx.repo(C.planningSources).count()) + 1, 64, 'planning records', {
    message: 'There are too many sample sources. Remove some before adding more.',
  });
  if (new Set(source.centres.map((c) => c.centre_id)).size !== 2)
    throw new AppError(400, 'PLANNING_SOURCE', 'Choose two different centres.');
  await tx.repo(C.families).require(source.family_id);
  await tx.repo(C.offices).require(source.office_id);
  for (const c of source.centres) {
    const row = await tx.repo(C.centreConfigurations).require(c.configuration_id);
    if (row.centre_id !== c.centre_id || c.rooms.some((r) => !row.inventory.rooms.some((i) => i.id === r.room_id)))
      throw new AppError(400, 'PLANNING_SOURCE', 'Choose a room that belongs to this centre.');
  }
  return tx.repo(C.planningSources).insert(source);
}
export async function compare(req: FastifyRequest, tx: RepositoryFactory, b: z.infer<typeof Compare>): Promise<z.infer<typeof Comparison>> {
  await access(req, tx, 'Compare evacuation plans', true);
  const r = await resolve(req, tx, b.source_id, b.family_id),
    s = r.source,
    reasons: string[] = [],
    warnings: string[] = [],
    negative = b.intent === 'cancel' || b.intent === 'checkout',
    positive = ['arrival', 'reserve', 'receive'].includes(b.intent),
    now = Date.parse(time(req)),
    canonical = members(r);
  const selected = b.mappings.map((mapping) => {
    const m = canonical.find((m) => m.member_id === mapping.member_id);
    if (!m) throw denied('Selected member is not in the current canonical family');
    return { ...m, mapping };
  });
  if (b.expected_source_sha256 && b.expected_source_sha256 !== r.identityView.source_sha256) reasons.push('source_identity_changed');
  if (s.identity_fingerprint !== r.identity.fingerprint) reasons.push('canonical_identity_revision_changed');
  if (s.needs_revision !== r.identityView.needs_revision) reasons.push('needs_revision_changed');
  if (!proofCurrent(req, s.baseline_provenance, 'synthetic_planning_baseline')) reasons.push('baseline_provenance_unavailable');
  if (!negative && !proofCurrent(req, s.capacity, 'synthetic_planning_capacity')) reasons.push('capacity_qualification_unavailable');
  if (!negative && !proofCurrent(req, s.eligibility, 'synthetic_planning_eligibility')) reasons.push('eligibility_policy_unavailable');
  if (!negative && !r.identityView.needs_revision) reasons.push('needs_revision_zero_unknown');
  for (const c of s.centres) {
    const current = r.centres.find((a) => a.row.centre_id === c.centre_id)!;
    if (
      c.profile_revision !== current.profile.content_revision ||
      c.configuration_version !== current.row.version ||
      c.dependency_revision !== current.row.dependency_revision
    )
      reasons.push('canonical_centre_revision_changed');
    if (c.rooms.some((room) => !current.row.inventory.rooms.some((v) => v.id === room.room_id && !v.archived)))
      reasons.push('canonical_room_archived_or_changed');
    const vals = [c.baseline.present, c.baseline.reserved, ...c.rooms.flatMap((v) => [v.baseline.present, v.baseline.reserved])];
    if (vals.some((v) => v === null)) reasons.push('baseline_unknown');
    else if (
      c.rooms.reduce((n, v) => n + v.baseline.present!, 0) !== c.baseline.present ||
      c.rooms.reduce((n, v) => n + v.baseline.reserved!, 0) !== c.baseline.reserved
    )
      reasons.push('baseline_inconsistent');
  }
  for (const c of s.centres)
    for (const room of c.rooms) {
      const present = s.member_states.filter(
        (m) => m.state === 'present' && m.placement?.centre_id === c.centre_id && m.placement.room_id === room.room_id,
      ).length;
      if (room.baseline.present !== null && room.baseline.present < present) reasons.push('baseline_selected_presence_inconsistent');
    }
  if (s.reservation) {
    const reservation = s.reservation,
      centre = s.centres.find((c) => c.centre_id === reservation.destination.centre_id),
      room = centre?.rooms.find((v) => v.room_id === reservation.destination.room_id);
    if (!room || (room.baseline.reserved !== null && room.baseline.reserved < reservation.member_ids.length))
      reasons.push('baseline_reservation_inconsistent');
    if (
      reservation.member_ids.some((id) => {
        const m = s.member_states.find((v) => v.member_id === id);
        return (
          !m ||
          (reservation.state === 'reserved'
            ? m.state !== 'present' || !isDeepStrictEqual(m.placement, reservation.source)
            : m.state !== 'in_transit' || m.placement !== null)
        );
      })
    )
      reasons.push('reservation_member_state_inconsistent');
  }
  const reservation = s.reservation,
    from = s.centres[0]!,
    to = s.centres[1]!,
    same = (a: unknown, b: unknown) => isDeepStrictEqual(a, b);
  for (const m of selected) {
    const state = s.member_states.find((x) => x.member_id === m.member_id),
      active = !!reservation?.member_ids.includes(m.member_id);
    if (!state) reasons.push('selected_state_unknown');
    if (state && (state.state === 'present' ? !state.placement : state.placement !== null))
      reasons.push('selected_state_mapping_inconsistent');
    const expectedSource = state?.placement ?? (state?.state === 'in_transit' ? (reservation?.source ?? null) : null);
    if (!same(m.mapping.source, expectedSource)) reasons.push('selected_source_mapping_mismatch');
    if (b.intent === 'arrival' && (state?.state !== 'not_present' || active)) reasons.push('arrival_already_present_or_reserved');
    if (b.intent === 'reserve' && (state?.state !== 'present' || active)) reasons.push('reserve_requires_unlocked_source_presence');
    if (['depart', 'cancel', 'checkout'].includes(b.intent) && state?.state !== 'present') reasons.push('source_presence_required');
    if (b.intent === 'receive' && state?.state !== 'in_transit') reasons.push('receipt_requires_in_transit');
    if (b.intent === 'checkout' && active) reasons.push('active_transfer_blocks_checkout');
    const dest = m.mapping.destination,
      room = dest && to.rooms.find((x) => x.room_id === dest.room_id);
    if (b.intent !== 'checkout' && (!dest || dest.centre_id !== to.centre_id || !room)) reasons.push('destination_room_mapping_required');
    if (m.mapping.source && m.mapping.source.centre_id !== from.centre_id) reasons.push('source_centre_mismatch');
    if (m.mapping.source && dest && m.mapping.source.centre_id === dest.centre_id) reasons.push('same_centre_move_unavailable');
    if (!negative) {
      if ([m.mobility, m.medical, m.assisted].includes('unknown')) reasons.push('selected_needs_unknown');
      if (
        room &&
        ((m.mobility === 'required' && room.accessible !== true) ||
          (m.medical === 'required' && room.medical_support !== true) ||
          (m.assisted === 'required' && room.assisted_support !== true))
      )
        reasons.push('selected_room_support_unavailable');
    } else if ([m.mobility, m.medical, m.assisted].includes('unknown')) warnings.push('negative_preview_does_not_assert_eligibility');
    if (
      ['depart', 'receive', 'cancel'].includes(b.intent) &&
      (!reservation || !same(m.mapping.source, reservation.source) || !same(dest, reservation.destination))
    )
      reasons.push('reservation_mapping_mismatch');
    const lock = await tx.repo(C.evacuationMembers).findOne({ identity_key: r.identity.member_keys[m.member_id]! });
    if (lock && lock.state !== 'departed') reasons.push('real_placement_requires_separate_authority');
  }
  if (['depart', 'receive', 'cancel'].includes(b.intent)) {
    if (!reservation || !same([...selected.map((x) => x.member_id)].sort(), [...reservation.member_ids].sort()))
      reasons.push('reservation_selection_mismatch');
    if (!reservation || reservation.state !== (b.intent === 'receive' ? 'in_transit' : 'reserved'))
      reasons.push('reservation_state_unresolved');
    if (reservation && now >= Date.parse(reservation.expires_at)) reasons.push('expired_hold_unresolved_no_release_or_return');
  }
  if (['reserve', 'receive'].includes(b.intent)) {
    if (!proofCurrent(req, s.receiver.proof, 'synthetic_planning_receiver') || !r.receiverValid || s.receiver.centre_id !== to.centre_id)
      reasons.push('receiver_designation_or_assignment_unavailable');
  }
  if (
    b.intent === 'receive' &&
    (r.ctx.user.id !== s.receiver.user_id ||
      r.ctx.person.id !== s.receiver.person_id ||
      !can(r.evac.person, 'sakuna', 'Evacuee monitoring', 'Receive evacuation'))
  )
    reasons.push('actual_designated_receiver_and_receive_action_required');
  const deltas: { placement: { centre_id: string; room_id: string }; present: number; reserved: number }[] = [];
  const add = (placement: { centre_id: string; room_id: string } | null, present: number, reserved: number) => {
    if (!placement) return;
    const d = deltas.find((d) => same(d.placement, placement));
    if (d) {
      d.present += present;
      d.reserved += reserved;
    } else deltas.push({ placement: { ...placement }, present, reserved });
  };
  for (const m of selected) {
    if (b.intent === 'arrival') add(m.mapping.destination, 1, 0);
    else if (b.intent === 'reserve') add(m.mapping.destination, 0, 1);
    else if (b.intent === 'depart' || b.intent === 'checkout') add(m.mapping.source, -1, 0);
    else add(m.mapping.destination, b.intent === 'receive' ? 1 : 0, -1);
  }
  let proposed: z.infer<typeof Comparison>['proposed'] = null;
  if (!reasons.length) {
    proposed = s.centres.map((c) => ({
      centre_id: c.centre_id,
      present: c.baseline.present!,
      reserved: c.baseline.reserved!,
      rooms: c.rooms.map((v) => ({ room_id: v.room_id, present: v.baseline.present!, reserved: v.baseline.reserved! })),
    }));
    for (const d of deltas) {
      const centre = proposed.find((c) => c.centre_id === d.placement.centre_id),
        room = centre?.rooms.find((x) => x.room_id === d.placement.room_id);
      if (!centre || !room) {
        reasons.push('delta_room_unavailable');
        continue;
      }
      centre.present += d.present;
      centre.reserved += d.reserved;
      room.present += d.present;
      room.reserved += d.reserved;
    }
    for (const c of proposed) {
      if (
        !Number.isSafeInteger(c.present) ||
        !Number.isSafeInteger(c.reserved) ||
        !Number.isSafeInteger(c.present + c.reserved) ||
        c.rooms.some(
          (v) => !Number.isSafeInteger(v.present) || !Number.isSafeInteger(v.reserved) || !Number.isSafeInteger(v.present + v.reserved),
        )
      )
        reasons.push('count_out_of_range');
      if (c.present < 0 || c.reserved < 0 || c.rooms.some((v) => v.present < 0 || v.reserved < 0)) reasons.push('baseline_underflow');
      if (positive && c.centre_id === to.centre_id) {
        if (to.limit === null) reasons.push('shared_limit_unknown');
        else if (c.present + c.reserved > to.limit) reasons.push('shared_capacity_exceeded');
        for (const room of c.rooms.filter((room) => selected.some((m) => m.mapping.destination?.room_id === room.room_id))) {
          const limit = to.rooms.find((v) => v.room_id === room.room_id)!.limit;
          if (limit === null) reasons.push('room_limit_unknown');
          else if (room.present + room.reserved > limit) reasons.push('room_capacity_exceeded');
        }
      }
    }
    if (reasons.length) proposed = null;
  }
  await access(req, tx, 'Compare evacuation plans', true);
  const fresh = await resolve(req, tx, s.id, b.family_id);
  if (fresh.identityView.source_sha256 !== r.identityView.source_sha256)
    throw new AppError(409, 'PLANNING_SOURCE_CHANGED', 'Inputs changed during pure comparison');
  const finalCtx = await access(req, tx, 'Compare evacuation plans', true);
  assertCan(finalCtx.person, 'sakuna', 'Evacuee monitoring', 'View evacuee needs');
  assertCan(finalCtx.person, 'sakuna', 'Centre configuration', 'View private configuration evidence');
  const pass = reasons.length === 0,
    result = {
      ...boundary,
      identity: r.identityView,
      intent: b.intent,
      selected,
      source: s,
      pass,
      reasons: [...new Set(reasons)],
      warnings: [...new Set(warnings)],
      proposed: pass ? proposed : null,
      deltas: pass ? deltas : null,
      proposed_selected_state: pass
        ? b.intent === 'depart'
          ? 'in_transit'
          : b.intent === 'checkout'
            ? 'departed'
            : b.intent === 'arrival' || b.intent === 'receive'
              ? 'present'
              : 'unchanged'
        : null,
      proposed_reservation_state: pass
        ? b.intent === 'reserve'
          ? 'reserved'
          : b.intent === 'depart'
            ? 'in_transit'
            : b.intent === 'receive'
              ? 'received'
              : b.intent === 'cancel'
                ? 'cancelled'
                : 'unchanged'
        : null,
      selected_persons: selected.length,
      selected_families: 1,
      comparison_sha256: '',
      server_time: time(req),
    };
  result.comparison_sha256 = sha({ ...result, comparison_sha256: undefined });
  return result;
}
