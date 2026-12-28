import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { assertCan, assertInScope, requireStaff } from '../access/service.ts';
import { access, scoped, register, createDraft, editDraft, confirmDraft, commitVerifiedArrival } from '../evacuees/service.ts';
import { evacuationFamily } from '../evacuees/identity.ts';
import { activeOutsideFamily, assertPhysicalConfirmation, familyView } from '../evacuees/transitions.ts';
import { centreScope, bounded } from '../centre-readiness/basis.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { hash } from '../damage/service.ts';
import { pageAfterId } from '../../lib/pagination.ts';
import { selection, selectionHash, refreshCounters, centreAuthority } from './authority.ts';
import {
  CONTRACT,
  Original,
  RejectionProof,
  type SelectionType,
  type RejectionType,
  type RegistryBody,
  type SaveBody,
  type ConfirmBody,
  type ArriveBody,
} from './schemas.ts';
const time = (req: FastifyRequest) => req.server.deps.clock.now().toISOString();
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value !== null && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, v]) => [k, canonical(v)]),
        )
      : value;
const requestHash = (value: unknown) => hash(canonical(value));
type Context = Awaited<ReturnType<typeof access>>;
declare module 'fastify' {
  interface FastifyRequest {
    normalArrivalRejection?: RejectionType;
  }
}
export async function actual(req: FastifyRequest, tx: RepositoryFactory, action = 'View') {
  if (
    req.server.deps.evacuationAuthority.kind === 'test_only' ||
    req.server.config.SYNTHETIC_ARRIVAL ||
    req.server.config.SYNTHETIC_CHECKOUT ||
    req.server.config.EVAC_PLANNING_SYNTHETIC ||
    req.server.config.CENTRE_REVIEW_SYNTHETIC
  )
    throw new AppError(503, 'ARRIVAL_NORMAL_ENV_REQUIRED', 'Real arrivals cannot be recorded for sample records.');
  const ctx = await access(req, tx, action);
  if (ctx.viewingAs) throw new AppError(403, 'ARRIVAL_ACTUAL_ACTOR', 'Use actual authenticated staff');
  assertCan(ctx.person, 'sakuna', 'Evacuee monitoring', 'View evacuee needs');
  return ctx;
}
/** Request identity proof only; no action/private data access and no claim of global UUID nonexecution. */
export async function firstAttempt(req: FastifyRequest, tx: RepositoryFactory, kind: RejectionType['kind']) {
  const b = req.body as Record<string, unknown> | null;
  if (
    !b ||
    typeof b !== 'object' ||
    b.contract !== CONTRACT ||
    !/^[-0-9a-f]{36}$/i.test(String(b.client_uuid)) ||
    !/^[-0-9a-f]{36}$/i.test(String(b.attempt_id))
  )
    return;
  req.staffCtx = undefined;
  const ctx = await requireStaff(req);
  if (ctx.viewingAs) return;
  const user = await tx.repo(C.users).require(ctx.user.id);
  if (user.disabled_at || user.token_version !== ctx.user.token_version) return;
  if (
    (await tx.repo(C.normalArrivalCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: String(b.client_uuid) })) ||
    (await tx.repo(C.normalTransferCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: String(b.client_uuid) })) ||
    (await tx.repo(C.evacuationCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: String(b.client_uuid) }))
  )
    return;
  const parsed = RejectionProof.safeParse({
    namespace: CONTRACT,
    client_uuid: b.client_uuid,
    attempt_id: b.attempt_id,
    kind,
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    request_hash: requestHash(b),
    invocation: 'rejected_no_commit',
    original_uuid: 'not_resolved_by_this_proof',
    first_dispatch_only: true,
  });
  return parsed.success ? parsed.data : undefined;
}
async function originalScope(tx: RepositoryFactory, ctx: Context, s: SelectionType) {
  const identity = await evacuationFamily(tx, s.family_id);
  if (s.member_ids.some((id) => !identity.member_ids.includes(id)))
    throw new AppError(403, 'ARRIVAL_SELECTION_SCOPE', 'Original selected membership no longer currently authorized');
  assertInScope(ctx.person, 'sakuna', (await tx.repo(C.barangays).require(s.family_barangay_id)).name);
  for (const source of s.sources) await centreScope(tx, ctx, source.centre_id);
}
function draftView(d: Awaited<ReturnType<typeof createDraft>>, meta: { selection: SelectionType; selection_hash: string }) {
  return {
    id: d.id,
    version: d.version,
    created_at: d.created_at,
    updated_at: d.updated_at,
    aggregate_id: d.aggregate_id,
    actor_user_id: d.actor_user_id,
    purpose: 'arrival' as const,
    member_ids: d.member_ids,
    placement: meta.selection.placement,
    aggregate_version: d.aggregate_version,
    selection_revision: d.selection_revision,
    confirmation: d.confirmation ? { token_id: d.confirmation.token_id, expires_at: d.confirmation.expires_at } : null,
    consumed_at: d.consumed_at,
    selection: meta.selection,
    selection_hash: meta.selection_hash,
  };
}
export async function current(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const ctx = await actual(req, tx),
    { row } = await scoped(req, tx, id),
    identity = await evacuationFamily(tx, row.family_id),
    metas = await tx.repo(C.normalArrivalDrafts).find({ where: { aggregate_id: id, actor_user_id: ctx.user.id }, limit: 501 });
  bounded(metas.length);
  const drafts = [],
    draft_conflicts = [];
  if (
    identity.owner_user_id !== row.owner_user_id ||
    identity.owner_account_id !== row.owner_account_id ||
    identity.household_id !== row.household_id ||
    activeOutsideFamily(row.state, row.family_id, identity.member_ids)
  )
    throw new AppError(409, 'ARRIVAL_IDENTITY_CHANGED', "The family's members changed. Reload the family and check the members again.");
  for (const meta of metas) {
    const d = await tx.repo(C.evacuationDrafts).require(meta.draft_id);
    // This person's own earlier save may name someone removed from the household since. A finished one is history and is
    // left out; an unused one can't be used any more. Neither stops the rest of the family from being checked in.
    const former = meta.selection.member_ids.some((m) => !identity.member_ids.includes(m));
    if (former && d.consumed_at) continue;
    if (!former) await originalScope(tx, ctx, meta.selection);
    if (former || d.version !== meta.draft_version) {
      draft_conflicts.push({ draft_id: d.id, draft_version: d.version, reason: 'EXTERNAL_CHANGE' as const });
      continue;
    }
    drafts.push(draftView(d, meta));
  }
  const centreIds = [...new Set(row.state.stays.flatMap((s) => (s.placement ? [s.placement.centre_id] : [])))].sort(),
    counters = [];
  for (const centre_id of centreIds) {
    await centreScope(tx, ctx, centre_id);
    const c = await tx.repo(C.readinessCounters).findOne({ centre_id });
    if (c) counters.push({ centre_id, opening_generation: c.generation, counter_version: c.version, counts: c.counts });
  }
  const reasons: string[] = [];
  if (!centreIds.length) reasons.push('ARRIVAL_OPTIONS_REQUIRED');
  for (const centreId of centreIds) {
    try {
      await centreAuthority(req, tx, ctx, centreId);
    } catch (e) {
      if (e instanceof AppError && [409, 503].includes(e.statusCode)) reasons.push(e.code);
      else throw e;
    }
  }
  return {
    contract: CONTRACT,
    actor: { user_id: ctx.user.id, person_id: ctx.person.id },
    aggregate: { ...row, state: familyView(row.state, identity.member_ids) },
    display: identity.display,
    drafts,
    draft_conflicts,
    counters,
    authority: { available: !reasons.length, reasons: [...new Set(reasons)] },
    capabilities: {
      arrival: ctx.person.superAdmin || !!ctx.person.tabs.sakuna?.items['Evacuee monitoring']?.includes('Manage evacuation'),
      transfer: false as const,
      checkout: false as const,
    },
    server_time: time(req),
  };
}
export async function options(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  q: { member_ids: string[]; limit: number; cursor?: string },
) {
  const ctx = await actual(req, tx, 'Manage evacuation'),
    { row } = await scoped(req, tx, id, 'Manage evacuation'),
    identity = await evacuationFamily(tx, row.family_id),
    bars = await tx.repo(C.barangays).find({}),
    allowed = bars
      .filter((b) => ctx.person.superAdmin || ctx.person.scope === 'lgu' || ctx.person.scope.includes(b.name))
      .map((b) => b.name);
  if (q.member_ids.some((id) => !identity.member_ids.includes(id)))
    throw new AppError(400, 'ARRIVAL_SELECTION_INVALID', 'Choose current members of this family.');
  const needs = await tx.repo(C.vulnerability).findOne({ family_id: row.family_id });
  if (needs && (needs.owner_account_id !== identity.owner_account_id || needs.household_id !== identity.household_id))
    throw new AppError(409, 'ARRIVAL_NEEDS_CHANGED', "The family's needs changed. Reload the family and check them again.");
  const selected_needs = q.member_ids.map((member_id) => {
    const matches = needs?.members.filter((n) => n.individual_id === member_id) ?? [];
    if (matches.length > 1) throw new AppError(409, 'ARRIVAL_NEEDS_CHANGED', 'Duplicate selected needs binding');
    const m = matches[0];
    return {
      member_id,
      mobility: m?.mobility.status ?? ('unknown' as const),
      medical: m?.medical.status ?? ('unknown' as const),
      assisted: m?.assisted.status ?? ('unknown' as const),
    };
  });
  const candidates = await tx.repo(C.evacuationCentres).find({ where: { managed_profile: true }, in: { barangay: allowed }, limit: 501 });
  bounded(candidates.length);
  const visible = [];
  for (const c of candidates) {
    try {
      await centreScope(tx, ctx, c.id);
      visible.push(c);
    } catch (e) {
      if (e instanceof AppError && e.statusCode === 403) continue;
      throw e;
    }
  }
  visible.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const page = pageAfterId(
      visible,
      q.cursor,
      q.limit,
      hash({ user: ctx.user.id, scope: ctx.person.scope, id, members: [...q.member_ids].sort() }) + ':',
    ),
    items = [];
  for (const c of page.items) {
    const config = await tx.repo(C.centreConfigurations).findOne({ centre_id: c.id }),
      counter = await tx.repo(C.readinessCounters).findOne({ centre_id: c.id });
    const rooms = [];
    const reasons: string[] = [];
    // Its numbers are those of the approval in force, never of a newer version that still waits.
    let source: Awaited<ReturnType<typeof centreAuthority>> | null = null;
    try {
      source = await centreAuthority(req, tx, ctx, c.id);
    } catch (e) {
      if (e instanceof AppError && [409, 503].includes(e.statusCode)) reasons.push(e.code);
      else throw e;
    }
    for (const room of config?.inventory.rooms.filter(
      (r) => !r.archived && config.inventory.zones.some((z) => z.id === r.zone_id && !z.archived),
    ) ?? []) {
      let selected: SelectionType | null = null;
      const why: string[] = [];
      try {
        selected = await selection(req, tx, ctx, row, q.member_ids, { centre_id: c.id, room_id: room.id });
      } catch (e) {
        if (e instanceof AppError && [409, 503].includes(e.statusCode)) why.push(e.code);
        else throw e;
      }
      const counts = counter?.counts.rooms.find((r) => r.room_id === room.id);
      rooms.push({
        room_id: room.id,
        label: room.name,
        ready: source?.declaration.material.rooms.find((r) => r.room_id === room.id)?.ready ?? null,
        accessible: source?.declaration.material.rooms.find((r) => r.room_id === room.id)?.accessible ?? null,
        medical: source?.declaration.material.rooms.find((r) => r.room_id === room.id)?.medical ?? null,
        assisted: source?.declaration.material.rooms.find((r) => r.room_id === room.id)?.assisted ?? null,
        available: !!selected,
        reasons: why,
        person_limit: source?.declaration.material.rooms.find((r) => r.room_id === room.id)?.limit ?? null,
        present: counts?.present ?? null,
        reserved: counts?.reserved ?? null,
        present_families: counts?.present_families ?? null,
        reserved_families: counts?.reserved_families ?? null,
        selection: selected,
        selection_hash: selected ? selectionHash(selected) : null,
      });
    }
    items.push({
      centre_id: c.id,
      label: c.profile_state!.profile.name,
      available: rooms.some((r) => r.available),
      reasons,
      person_limit: source?.declaration.material.centre_limit ?? null,
      counts: source?.counter.counts ?? null,
      rooms: rooms.map((r) =>
        source ? r : { ...r, person_limit: null, present: null, reserved: null, present_families: null, reserved_families: null },
      ),
    });
  }
  return {
    contract: CONTRACT,
    aggregate_id: row.id,
    aggregate_version: row.version,
    identity_fingerprint: identity.fingerprint,
    needs_revision: needs?.dependency_revision ?? 0,
    selected_needs,
    members: identity.display.members,
    items,
    next_cursor: page.next_cursor,
    complete_page: true as const,
    server_time: time(req),
  };
}
async function prior(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  kind: z.infer<typeof Original>['kind'],
  body: { client_uuid: string },
) {
  const digest = hash({ path: req.routeOptions.url, actor: ctx.person.id, body }),
    cmd = await tx.repo(C.normalArrivalCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid });
  if (cmd && (cmd.kind !== kind || cmd.digest !== digest || cmd.acting_person_id !== ctx.person.id))
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for another arrival. Start again from the page.');
  if (
    !cmd &&
    ((await tx.repo(C.normalTransferCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid })) ||
      (await tx.repo(C.evacuationCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid })))
  )
    throw new AppError(409, 'ARRIVAL_LEGACY_COMMAND', 'Existing unclassified command is not a typed normal receipt');
  return { digest, cmd };
}
async function replay(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  cmd: NonNullable<Awaited<ReturnType<typeof prior>>['cmd']>,
) {
  await scoped(req, tx, cmd.aggregate_id, cmd.kind === 'registry' ? 'Register evacuees' : 'Manage evacuation');
  if (cmd.original.selection) await originalScope(tx, ctx, cmd.original.selection);
  markNoChange(req);
  return { original: cmd.original, current: await current(req, tx, cmd.aggregate_id) };
}
async function remember(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  kind: z.infer<typeof Original>['kind'],
  body: { client_uuid: string; attempt_id: string },
  digest: string,
  aggregateId: string,
  draftId: string | null = null,
  s: SelectionType | null = null,
  counters: z.infer<typeof Original>['counter_results'] = [],
) {
  const row = await tx.repo(C.evacuationFamilies).require(aggregateId),
    draft = draftId ? await tx.repo(C.evacuationDrafts).require(draftId) : null;
  const original = Original.parse({
    namespace: CONTRACT,
    client_uuid: body.client_uuid,
    attempt_id: body.attempt_id,
    kind,
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    aggregate_id: row.id,
    aggregate_version: row.version,
    family_id: row.family_id,
    office_id: row.office_id,
    draft_id: draftId,
    draft_version: draft?.version ?? 0,
    confirmation_id: draft?.confirmation?.token_id ?? null,
    selection: s,
    selection_hash: s ? selectionHash(s) : null,
    counter_results: counters,
    recorded_at: time(req),
  });
  await tx.repo(C.normalArrivalCommands).insert({
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    client_uuid: body.client_uuid,
    aggregate_id: row.id,
    kind,
    digest,
    original,
  });
  // Resident case update (P1-MSW-03): arrival changes the family's record (the registry emits in evacuees `register`); notices are off by default (Q-06).
  if (kind === 'arrive')
    await req.server.deps.events.emit(
      tx,
      {
        type: 'evacuation.family_changed',
        entity: 'evacuation_family',
        entity_id: row.id,
        payload: { user_id: row.owner_user_id, aggregate_id: row.id, change: kind },
      },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
  return { original, current: await current(req, tx, row.id) };
}
export async function registry(req: FastifyRequest, tx: RepositoryFactory, body: z.infer<typeof RegistryBody>) {
  const ctx = await actual(req, tx, 'Register evacuees'),
    p = await prior(req, tx, ctx, 'registry', body);
  if (p.cmd) return replay(req, tx, ctx, p.cmd);
  const r = await register(req, tx, { client_uuid: body.client_uuid, family_id: body.family_id, office_id: body.office_id });
  return remember(req, tx, ctx, 'registry', body, p.digest, r.snapshot.id);
}
export async function save(req: FastifyRequest, tx: RepositoryFactory, body: z.infer<typeof SaveBody>) {
  const ctx = await actual(req, tx, 'Manage evacuation'),
    p = await prior(req, tx, ctx, 'draft', body);
  if (p.cmd) return replay(req, tx, ctx, p.cmd);
  const { row } = await scoped(req, tx, body.aggregate_id, 'Manage evacuation');
  assertVersion('evacuation_families', row, body.expected_version);
  const fresh = await selection(req, tx, ctx, row, body.selection.member_ids, body.selection.placement);
  if (!isDeepStrictEqual(fresh, body.selection))
    throw new AppError(409, 'ARRIVAL_SELECTION_CHANGED', 'Refresh and deliberately review current selection/source');
  const fields = {
    purpose: 'arrival' as const,
    member_ids: fresh.member_ids,
    placement: fresh.placement,
    transfer_id: null,
    destination: '',
    follow_up: '',
  };
  let draft;
  if (body.draft_id) {
    const meta = await tx.repo(C.normalArrivalDrafts).findOne({ draft_id: body.draft_id });
    if (!meta || meta.aggregate_id !== row.id || meta.actor_user_id !== ctx.user.id)
      throw new AppError(404, 'NOT_FOUND', 'No own normal draft');
    draft = await editDraft(req, tx, body.draft_id, {
      client_uuid: body.client_uuid,
      expected_version: body.expected_draft_version,
      fields,
    });
    await tx
      .repo(C.normalArrivalDrafts)
      .update(meta.id, { draft_version: draft.version, selection: fresh, selection_hash: selectionHash(fresh) }, meta.version);
  } else {
    if (body.expected_draft_version !== 0) throw new AppError(409, 'VERSION_CONFLICT', 'New draft requires version zero');
    draft = await createDraft(req, tx, row.id, { client_uuid: body.client_uuid, expected_version: row.version, fields });
    await tx.repo(C.normalArrivalDrafts).insert({
      draft_id: draft.id,
      aggregate_id: row.id,
      actor_user_id: ctx.user.id,
      acting_person_id: ctx.person.id,
      draft_version: draft.version,
      selection: fresh,
      selection_hash: selectionHash(fresh),
    });
  }
  return remember(req, tx, ctx, 'draft', body, p.digest, row.id, draft.id, fresh);
}
async function checkedDraft(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  b: { aggregate_id: string; draft_id: string; expected_draft_version: number; selection_hash: string },
) {
  const { row } = await scoped(req, tx, b.aggregate_id, 'Manage evacuation'),
    meta = await tx.repo(C.normalArrivalDrafts).findOne({ draft_id: b.draft_id }),
    draft = await tx.repo(C.evacuationDrafts).require(b.draft_id);
  if (
    !meta ||
    meta.aggregate_id !== row.id ||
    meta.actor_user_id !== ctx.user.id ||
    meta.acting_person_id !== ctx.person.id ||
    draft.actor_user_id !== ctx.user.id ||
    draft.aggregate_id !== row.id ||
    draft.purpose !== 'arrival' ||
    draft.consumed_at
  )
    throw new AppError(409, 'ARRIVAL_DRAFT_REQUIRED', 'Current own unconsumed normal arrival draft required');
  assertVersion('evacuation_drafts', draft, b.expected_draft_version);
  if (meta.draft_version !== draft.version || meta.selection_hash !== b.selection_hash)
    throw new AppError(409, 'ARRIVAL_DRAFT_CHANGED', 'Exact reviewed draft/selection required');
  const fresh = await selection(req, tx, ctx, row, meta.selection.member_ids, meta.selection.placement);
  if (selectionHash(fresh) !== meta.selection_hash)
    throw new AppError(409, 'ARRIVAL_SELECTION_CHANGED', 'Source/needs/identity/counter changed; edit and reconfirm');
  return { row, meta, draft };
}
export async function confirm(req: FastifyRequest, tx: RepositoryFactory, body: z.infer<typeof ConfirmBody>) {
  const ctx = await actual(req, tx, 'Manage evacuation'),
    p = await prior(req, tx, ctx, 'confirm', body);
  if (p.cmd) return replay(req, tx, ctx, p.cmd);
  const { row, meta, draft } = await checkedDraft(req, tx, ctx, body);
  const confirmed = await confirmDraft(req, tx, draft.id, {
    client_uuid: body.client_uuid,
    expected_version: draft.version,
    physical_confirmed: true,
    identity: { kind: 'manual', source: body.manual_source },
  });
  await tx.repo(C.normalArrivalDrafts).update(meta.id, { draft_version: confirmed.version }, meta.version);
  return remember(req, tx, ctx, 'confirm', body, p.digest, row.id, draft.id, meta.selection);
}
export async function execute(req: FastifyRequest, tx: RepositoryFactory, body: z.infer<typeof ArriveBody>) {
  const ctx = await actual(req, tx, 'Manage evacuation'),
    p = await prior(req, tx, ctx, 'arrive', body);
  if (p.cmd) return replay(req, tx, ctx, p.cmd);
  const { row, meta, draft } = await checkedDraft(req, tx, ctx, body);
  assertVersion('evacuation_families', row, body.expected_version);
  if (!draft.confirmation || draft.confirmation.token_id !== body.confirmation_id)
    throw new AppError(409, 'EVAC_CONFIRMATION_REQUIRED', 'Exact physical confirmation required');
  assertPhysicalConfirmation(
    draft.confirmation,
    {
      actor_user_id: ctx.user.id,
      family_id: row.family_id,
      member_ids: meta.selection.member_ids,
      draft_revision: draft.selection_revision,
      expected_version: row.version,
      purpose: 'arrival',
    },
    req.server.deps.clock.now(),
  );
  let counters: z.infer<typeof Original>['counter_results'] = [];
  await commitVerifiedArrival(
    req,
    tx,
    row,
    ctx,
    meta.selection.member_ids,
    meta.selection.placement,
    meta.selection.needs_revision,
    async () => {
      counters = await refreshCounters(req, tx, ctx, meta.selection);
    },
  );
  const consumed = await tx.repo(C.evacuationDrafts).update(draft.id, { consumed_at: time(req) }, draft.version);
  await tx.repo(C.normalArrivalDrafts).update(meta.id, { draft_version: consumed.version }, meta.version);
  return remember(req, tx, ctx, 'arrive', body, p.digest, row.id, draft.id, meta.selection, counters);
}
export async function recover(req: FastifyRequest, tx: RepositoryFactory, uuid: string) {
  const ctx = await actual(req, tx),
    cmd = await tx.repo(C.normalArrivalCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid });
  if (!cmd || cmd.acting_person_id !== ctx.person.id)
    throw new AppError(404, 'ARRIVAL_COMMAND_UNRESOLVED', 'No known own typed receipt; absence is unresolved');
  await actual(req, tx, cmd.kind === 'registry' ? 'Register evacuees' : 'Manage evacuation');
  if (cmd.original.selection) await originalScope(tx, ctx, cmd.original.selection);
  return { original: cmd.original, current: await current(req, tx, cmd.aggregate_id) };
}
