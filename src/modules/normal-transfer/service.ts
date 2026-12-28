import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C, type EvacuationRow } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { pageAfterId } from '../../lib/pagination.ts';
import { actual } from '../normal-arrival/service.ts';
import { centreAuthority } from '../normal-arrival/authority.ts';
import { can } from '../access/engine.ts';
import { requireStaff } from '../access/service.ts';
import { scoped, createDraft, editDraft, confirmDraft, commitVerifiedTransfer } from '../evacuees/service.ts';
import { familyRecordFault } from '../evacuees/identity.ts';
import { reserveTransfer, moveTransfer, assertPhysicalConfirmation, familyView } from '../evacuees/transitions.ts';
import { centreScope, bounded } from '../centre-readiness/basis.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import {
  select,
  selectionHash,
  refresh,
  recheck,
  reads,
  sourceLabel,
  receiving,
  restrictedIncoming,
  identity,
  requestHash,
  failure,
  reasons,
  type ActorContext,
} from './authority.ts';
import {
  CONTRACT,
  Original,
  RejectionProof,
  type Options,
  type OriginalType,
  type SelectionType,
  type PhaseType,
  type ReasonType,
  type ReserveBody,
  type CancelBody,
  type DraftBody,
  type ConfirmBody,
  type PhysicalBody,
  type InboxQuery,
} from './schemas.ts';
declare module 'fastify' {
  interface FastifyRequest {
    normalTransferRejection?: z.infer<typeof RejectionProof>;
  }
}
const time = (req: FastifyRequest) => req.server.deps.clock.now().toISOString();
const actor = (c: ActorContext) => ({ user_id: c.user.id, person_id: c.person.id });
const action = (phase: PhaseType) => (phase === 'receive' ? 'Receive evacuation' : 'Manage evacuation');
const capability = (allowed: boolean, why: ReasonType[] = []) => ({ allowed, reasons: why });
const denied = (detail: string): ReasonType[] => [{ code: 'PERMISSION_REQUIRED', source: 'actor', detail }];
export async function firstAttempt(req: FastifyRequest, tx: RepositoryFactory, kind: OriginalType['kind']) {
  const b = req.body as Record<string, unknown> | null;
  if (!b || b.contract !== CONTRACT) return;
  req.staffCtx = undefined;
  const c = await requireStaff(req);
  if (c.viewingAs) return;
  const user = await tx.repo(C.users).require(c.user.id);
  if (user.disabled_at || user.token_version !== c.user.token_version) return;
  const q = { actor_user_id: c.user.id, client_uuid: String(b.client_uuid) };
  if (
    (await tx.repo(C.normalTransferCommands).findOne(q)) ||
    (await tx.repo(C.normalCheckoutCommands).findOne(q)) ||
    (await tx.repo(C.normalArrivalCommands).findOne(q)) ||
    (await tx.repo(C.evacuationCommands).findOne(q))
  )
    return;
  const p = RejectionProof.safeParse({
    namespace: CONTRACT,
    ...b,
    kind,
    actor_user_id: c.user.id,
    acting_person_id: c.person.id,
    request_hash: requestHash(b),
    invocation: 'rejected_no_commit',
    original_uuid: 'not_resolved_by_this_proof',
    first_dispatch_only: true,
  });
  return p.success ? p.data : undefined;
}
export async function context(req: FastifyRequest, tx: RepositoryFactory) {
  const c = await actual(req, tx),
    acl = await tx.repo(C.evacuationAccess).findOne({ person_id: c.person.id }),
    ids = [...new Set(acl?.receiving_centre_ids ?? [])].sort(),
    centres = [];
  for (const id of ids) {
    const row = await centreScope(tx, c, id);
    if (!row.managed_profile || !row.profile_state)
      throw failure('DEPENDENCY_UNAVAILABLE', 'dependency', 'Current receiving center label unavailable', 503);
    centres.push({ id, label: row.profile_state.profile.name });
  }
  const manage = can(c.person, 'sakuna', 'Evacuee monitoring', 'Manage evacuation'),
    receive = can(c.person, 'sakuna', 'Evacuee monitoring', 'Receive evacuation');
  return {
    contract: CONTRACT,
    actor: actor(c),
    office_ids: c.offices,
    receiving_centre_ids: ids,
    receiving_centres: centres,
    capabilities: {
      view: capability(true),
      reserve: capability(manage, manage ? [] : denied('Manage evacuation required')),
      depart: capability(manage, manage ? [] : denied('Manage evacuation required')),
      cancel: capability(manage, manage ? [] : denied('Manage evacuation required')),
      receive: capability(
        receive && !!ids.length,
        receive && ids.length ? [] : denied('Receive evacuation and an explicit receiving assignment required'),
      ),
    },
    server_time: time(req),
  };
}
async function viewTransfer(
  req: FastifyRequest,
  tx: RepositoryFactory,
  c: ActorContext,
  row: EvacuationRow,
  t: EvacuationRow['state']['transfers'][number],
) {
  const src = await sourceLabel(tx, c, row, t.source),
    dst = await sourceLabel(tx, c, row, t.destination),
    capabilities = {} as Record<'depart' | 'receive' | 'cancel', ReturnType<typeof capability>>;
  for (const phase of ['depart', 'receive', 'cancel'] as const) {
    if (!can(c.person, 'sakuna', 'Evacuee monitoring', action(phase))) {
      capabilities[phase] = capability(false, denied(action(phase) + ' required'));
      continue;
    }
    try {
      await select(req, tx, c, row, phase, t.member_ids, t.destination, t.id);
      capabilities[phase] = capability(true);
    } catch (e) {
      if (!(e instanceof AppError) || ![403, 409, 503].includes(e.statusCode)) throw e;
      capabilities[phase] = capability(false, reasons(e));
    }
  }
  return {
    id: t.id,
    family_id: t.family_id,
    member_ids: t.member_ids,
    state: t.state,
    source: src,
    destination: {
      centre_id: dst.centre_id,
      room_id: dst.room_id,
      centre_label: dst.centre_label,
      room_label: dst.room_label,
      label_source: dst.label_source,
    },
    capabilities,
  };
}
export async function current(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const c = await actual(req, tx),
    { row } = await scoped(req, tx, id),
    i = await identity(tx, row),
    counts = await reads(req, tx, c, row),
    metas = await tx.repo(C.normalTransferDrafts).find({ where: { aggregate_id: id, actor_user_id: c.user.id }, limit: 501 });
  bounded(metas.length);
  const drafts = [],
    draft_conflicts = [];
  for (const m of metas) {
    if (m.acting_person_id !== c.person.id) continue;
    const d = await tx.repo(C.evacuationDrafts).require(m.draft_id);
    // As on the check-in page: an earlier save that names someone removed from the household since.
    const former = m.selection.member_ids.some((id) => !i.member_ids.includes(id));
    if (former && d.consumed_at) continue;
    if (former || d.version !== m.draft_version || !['departure', 'receipt'].includes(d.purpose)) {
      draft_conflicts.push({ draft_id: d.id, draft_version: d.version, reason: 'EXTERNAL_CHANGE' as const });
      continue;
    }
    drafts.push({
      id: d.id,
      version: d.version,
      aggregate_id: id,
      actor_user_id: c.user.id,
      purpose: d.purpose === 'receipt' ? ('receipt' as const) : ('departure' as const),
      aggregate_version: d.aggregate_version,
      selection_revision: d.selection_revision,
      selection: m.selection,
      selection_hash: m.selection_hash,
      confirmation: d.confirmation ? { token_id: d.confirmation.token_id, expires_at: d.confirmation.expires_at } : null,
      consumed_at: d.consumed_at,
    });
  }
  const transfers = [],
    state = familyView(row.state, i.member_ids);
  for (const t of state.transfers) transfers.push(await viewTransfer(req, tx, c, row, t));
  const manage = can(c.person, 'sakuna', 'Evacuee monitoring', 'Manage evacuation'),
    present = row.state.stays.some(
      (s) =>
        s.state === 'present' &&
        !row.state.transfers.some((t) => ['reserved', 'in_transit'].includes(t.state) && t.member_ids.includes(s.member_id)),
    ),
    why: ReasonType[] = counts.counter_reads.flatMap((r) => r.reasons);
  if (!manage) why.push(...denied('Manage evacuation required'));
  return {
    contract: CONTRACT,
    actor: actor(c),
    aggregate: { ...row, state },
    display: i.display,
    transfers,
    drafts,
    draft_conflicts,
    ...counts,
    authority: {
      status: !why.length
        ? ('available' as const)
        : counts.counters_complete
          ? ('unavailable' as const)
          : ('needs_reconciliation' as const),
      reasons: why,
    },
    capabilities: { reserve: capability(manage && present && counts.counters_complete, why) },
    server_time: time(req),
  };
}
export async function options(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  q: { phase: PhaseType; member_ids?: string; transfer_id?: string; limit?: number; cursor?: string },
) {
  const c = await actual(req, tx, action(q.phase)),
    { row } = await scoped(req, tx, id, action(q.phase)),
    counts = await reads(req, tx, c, row),
    t = row.state.transfers.find((t) => t.id === q.transfer_id),
    ids = q.phase === 'reserve' ? (q.member_ids ?? '').split(',') : (t?.member_ids ?? []);
  const items: z.infer<typeof Options>['items'] = [];
  let selected: SelectionType | null = null,
    source = null,
    why: ReasonType[] = [];
  if (q.phase !== 'reserve') {
    try {
      selected = await select(req, tx, c, row, q.phase, ids, t?.destination, q.transfer_id);
      source = selected.source;
    } catch (e) {
      if (!(e instanceof AppError) || ![409, 503].includes(e.statusCode)) throw e;
      why = reasons(e);
    }
  } else {
    const stays = ids.map((id) => row.state.stays.find((s) => s.member_id === id));
    if (stays[0]?.placement) source = await sourceLabel(tx, c, row, stays[0].placement);
    const all = await tx.repo(C.evacuationCentres).find({ where: { managed_profile: true }, limit: 101 });
    bounded(all.length, 100);
    const visible = [];
    for (const centre of all) {
      if (centre.id === source?.centre_id) continue;
      try {
        await centreScope(tx, c, centre.id);
        visible.push(centre);
      } catch (e) {
        if (!(e instanceof AppError) || e.statusCode !== 403) throw e;
      }
    }
    visible.sort((a, b) => a.id.localeCompare(b.id));
    const page = pageAfterId(
      visible,
      q.cursor,
      q.limit ?? 10,
      requestHash({ actor: c.user.id, scope: c.person.scope, id, members: ids }) + ':',
    );
    for (const centre of page.items) {
      const cfg = await tx.repo(C.centreConfigurations).findOne({ centre_id: centre.id }),
        counter = await tx.repo(C.readinessCounters).findOne({ centre_id: centre.id }),
        rooms = [];
      // The numbers of the approval in force; of a center that takes nobody, those on record.
      let material = (await tx.repo(C.readinessDeclarations).findOne({ centre_id: centre.id }))?.material;
      try {
        material = (await centreAuthority(req, tx, c, centre.id)).declaration.material;
      } catch (e) {
        if (!(e instanceof AppError) || ![409, 503].includes(e.statusCode)) throw e;
      }
      for (const room of cfg?.inventory.rooms.filter(
        (r) => !r.archived && cfg.inventory.zones.some((z) => z.id === r.zone_id && !z.archived),
      ) ?? []) {
        let s: SelectionType | null = null;
        let rs: ReasonType[] = [];
        try {
          s = await select(req, tx, c, row, 'reserve', ids, { centre_id: centre.id, room_id: room.id });
        } catch (e) {
          if (!(e instanceof AppError) || ![409, 503].includes(e.statusCode)) throw e;
          rs = reasons(e);
        }
        const facts = material?.rooms.find((r) => r.room_id === room.id),
          count = counter?.counts.rooms.find((r) => r.room_id === room.id);
        rooms.push({
          room_id: room.id,
          label: room.name,
          available: !!s,
          reasons: rs,
          ready: facts?.ready ?? null,
          accessible: facts?.accessible ?? null,
          medical: facts?.medical ?? null,
          assisted: facts?.assisted ?? null,
          person_limit: facts?.limit ?? null,
          present: count?.present ?? null,
          reserved: count?.reserved ?? null,
          present_families: count?.present_families ?? null,
          reserved_families: count?.reserved_families ?? null,
          selection: s,
          selection_hash: s ? selectionHash(s) : null,
        });
      }
      items.push({
        centre_id: centre.id,
        label: centre.profile_state!.profile.name,
        available: rooms.some((r) => r.available),
        reasons: rooms.flatMap((r) => r.reasons),
        person_limit: material?.centre_limit ?? null,
        counts: counter?.counts ?? null,
        rooms,
      });
    }
    return {
      contract: CONTRACT,
      aggregate_id: id,
      aggregate_version: row.version,
      phase: q.phase,
      member_ids: ids,
      source,
      authority: {
        status: items.some((i) => i.available) ? ('available' as const) : ('unavailable' as const),
        reasons: items.flatMap((i) => i.reasons),
      },
      items,
      selection: null,
      selection_hash: null,
      next_cursor: page.next_cursor,
      complete_page: true as const,
      server_time: time(req),
      ...counts,
    };
  }
  return {
    contract: CONTRACT,
    aggregate_id: id,
    aggregate_version: row.version,
    phase: q.phase,
    member_ids: ids,
    source,
    authority: { status: selected ? ('available' as const) : ('unavailable' as const), reasons: why },
    items,
    selection: selected,
    selection_hash: selected ? selectionHash(selected) : null,
    next_cursor: null,
    complete_page: true as const,
    server_time: time(req),
    ...counts,
  };
}
async function prior(req: FastifyRequest, tx: RepositoryFactory, c: ActorContext, kind: OriginalType['kind'], b: { client_uuid: string }) {
  const digest = requestHash({ path: req.routeOptions.url, actor: c.person.id, body: b }),
    q = { actor_user_id: c.user.id, client_uuid: b.client_uuid },
    cmd = await tx.repo(C.normalTransferCommands).findOne(q);
  if (cmd && (cmd.kind !== kind || cmd.digest !== digest || cmd.acting_person_id !== c.person.id))
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a different action. Start again from the page.');
  if (
    !cmd &&
    ((await tx.repo(C.normalArrivalCommands).findOne(q)) ||
      (await tx.repo(C.normalCheckoutCommands).findOne(q)) ||
      (await tx.repo(C.evacuationCommands).findOne(q)))
  )
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used. Start again from the page.');
  return { digest, cmd };
}
async function replay(
  req: FastifyRequest,
  tx: RepositoryFactory,
  c: ActorContext,
  cmd: NonNullable<Awaited<ReturnType<typeof prior>>['cmd']>,
) {
  const s = cmd.original.selection;
  await actual(req, tx, action(s.phase));
  const { row } = await scoped(req, tx, cmd.aggregate_id, action(s.phase)),
    i = await identity(tx, row);
  if (s.member_ids.some((id) => !i.member_ids.includes(id)))
    throw failure('IDENTITY_CHANGED', 'identity', 'Original membership no longer authorized', 403);
  for (const b of s.sources) await centreScope(tx, c, b.centre_id);
  if (s.phase === 'receive') await receiving(tx, c, s.destination.centre_id);
  markNoChange(req);
  return { original: cmd.original, current: await current(req, tx, row.id) };
}
async function remember(
  req: FastifyRequest,
  tx: RepositoryFactory,
  c: ActorContext,
  kind: OriginalType['kind'],
  b: { client_uuid: string; attempt_id: string },
  digest: string,
  s: SelectionType,
  transferId: string,
  draftId: string | null = null,
  counters: OriginalType['counter_results'] = [],
) {
  const row = await tx.repo(C.evacuationFamilies).require(s.aggregate_id),
    d = draftId ? await tx.repo(C.evacuationDrafts).require(draftId) : null,
    t = row.state.transfers.find((t) => t.id === transferId);
  if (!t) throw failure('TRANSFER_STATE_CHANGED', 'transfer', 'Durable transfer required');
  const original = Original.parse({
    namespace: CONTRACT,
    client_uuid: b.client_uuid,
    attempt_id: b.attempt_id,
    kind,
    actor_user_id: c.user.id,
    acting_person_id: c.person.id,
    aggregate_id: row.id,
    aggregate_version: row.version,
    family_id: row.family_id,
    office_id: row.office_id,
    transfer_id: transferId,
    transfer_state: t.state,
    draft_id: draftId,
    draft_version: d?.version ?? 0,
    confirmation_id: d?.confirmation?.token_id ?? null,
    selection: s,
    selection_hash: selectionHash(s),
    counter_results: counters,
    recorded_at: time(req),
  });
  await tx.repo(C.normalTransferCommands).insert({
    actor_user_id: c.user.id,
    acting_person_id: c.person.id,
    client_uuid: b.client_uuid,
    aggregate_id: row.id,
    kind,
    digest,
    original,
  });
  // Resident case update (P1-MSW-03): drafts and confirmations are staff-only steps; notices are off by default (Q-06).
  if (kind !== 'draft' && kind !== 'confirm')
    await req.server.deps.events.emit(
      tx,
      {
        type: 'evacuation.family_changed',
        entity: 'evacuation_family',
        entity_id: row.id,
        payload: { user_id: row.owner_user_id, aggregate_id: row.id, change: 'transfer_' + kind },
      },
      { actor_user_id: c.user.id, request_id: req.id },
    );
  return { original, current: await current(req, tx, row.id) };
}
export async function reserveOrCancel(
  req: FastifyRequest,
  tx: RepositoryFactory,
  b: z.infer<typeof ReserveBody> | z.infer<typeof CancelBody>,
  cancel = false,
) {
  const c = await actual(req, tx, 'Manage evacuation'),
    kind = cancel ? 'cancel' : 'reserve',
    p = await prior(req, tx, c, kind, b);
  if (p.cmd) return replay(req, tx, c, p.cmd);
  if (
    b.selection.phase !== (cancel ? 'cancel' : 'reserve') ||
    (cancel && b.selection.transfer_id !== b.transfer_id) ||
    selectionHash(b.selection) !== b.selection_hash
  )
    throw failure('TRANSFER_STATE_CHANGED', 'transfer', 'Exact reviewed transfer selection required');
  const { row } = await scoped(req, tx, b.aggregate_id, 'Manage evacuation');
  assertVersion('evacuation_families', row, b.expected_version);
  if (b.selection.aggregate_id !== row.id) throw failure('IDENTITY_CHANGED', 'identity', 'Selected family mismatch');
  await recheck(req, tx, c, b.selection);
  const transition = cancel
    ? moveTransfer(row.state, b.transfer_id, 'cancel')
    : reserveTransfer(row.state, b.transfer_id, row.family_id, b.selection.member_ids, {
        centre_id: b.selection.destination.centre_id,
        room_id: b.selection.destination.room_id,
      });
  let counters: OriginalType['counter_results'] = [];
  await commitVerifiedTransfer(
    req,
    tx,
    row,
    c,
    transition,
    kind,
    b.selection.member_ids,
    b.transfer_id,
    b.selection.needs_revision,
    async () => {
      counters = await refresh(req, tx, c, b.selection);
    },
  );
  return remember(req, tx, c, kind, b, p.digest, b.selection, b.transfer_id, null, counters);
}
export async function save(req: FastifyRequest, tx: RepositoryFactory, b: z.infer<typeof DraftBody>) {
  const s = b.selection;
  if (!['depart', 'receive'].includes(s.phase) || !s.transfer_id)
    throw failure('DRAFT_CHANGED', 'draft', 'Departure or receipt selection required');
  const c = await actual(req, tx, action(s.phase)),
    p = await prior(req, tx, c, 'draft', b);
  if (p.cmd) return replay(req, tx, c, p.cmd);
  const { row } = await scoped(req, tx, b.aggregate_id, action(s.phase));
  assertVersion('evacuation_families', row, b.expected_version);
  if (s.aggregate_id !== row.id || selectionHash(s) !== b.selection_hash)
    throw failure('DRAFT_CHANGED', 'draft', 'Exact selected family/hash required');
  await recheck(req, tx, c, s);
  const fields = {
    purpose: s.phase === 'receive' ? ('receipt' as const) : ('departure' as const),
    member_ids: s.member_ids,
    placement: s.phase === 'receive' ? { centre_id: s.destination.centre_id, room_id: s.destination.room_id } : null,
    transfer_id: s.transfer_id,
    destination: '',
    follow_up: '',
  };
  let d;
  if (b.draft_id) {
    const m = await tx.repo(C.normalTransferDrafts).findOne({ draft_id: b.draft_id });
    if (!m || m.actor_user_id !== c.user.id || m.acting_person_id !== c.person.id || m.aggregate_id !== row.id)
      throw new AppError(404, 'NOT_FOUND', 'No own transfer draft');
    d = await editDraft(req, tx, b.draft_id, { client_uuid: b.client_uuid, expected_version: b.expected_draft_version, fields });
    await tx
      .repo(C.normalTransferDrafts)
      .update(m.id, { draft_version: d.version, selection: s, selection_hash: b.selection_hash }, m.version);
  } else {
    if (b.expected_draft_version !== 0) throw failure('DRAFT_CHANGED', 'draft', 'New draft version zero required');
    d = await createDraft(req, tx, row.id, { client_uuid: b.client_uuid, expected_version: row.version, fields });
    await tx.repo(C.normalTransferDrafts).insert({
      draft_id: d.id,
      aggregate_id: row.id,
      actor_user_id: c.user.id,
      acting_person_id: c.person.id,
      draft_version: d.version,
      selection: s,
      selection_hash: b.selection_hash,
    });
  }
  return remember(req, tx, c, 'draft', b, p.digest, s, s.transfer_id, d.id);
}
async function checked(
  req: FastifyRequest,
  tx: RepositoryFactory,
  b: { aggregate_id: string; draft_id: string; expected_draft_version: number; selection_hash: string },
) {
  const m = await tx.repo(C.normalTransferDrafts).findOne({ draft_id: b.draft_id });
  if (!m || !['depart', 'receive'].includes(m.selection.phase) || !m.selection.transfer_id)
    throw failure('DRAFT_CHANGED', 'draft', 'Typed physical draft required');
  const s = m.selection,
    c = await actual(req, tx, action(s.phase)),
    { row } = await scoped(req, tx, b.aggregate_id, action(s.phase)),
    d = await tx.repo(C.evacuationDrafts).require(b.draft_id);
  if (
    m.actor_user_id !== c.user.id ||
    m.acting_person_id !== c.person.id ||
    m.aggregate_id !== row.id ||
    d.actor_user_id !== c.user.id ||
    d.aggregate_id !== row.id ||
    d.purpose !== (s.phase === 'receive' ? 'receipt' : 'departure') ||
    d.consumed_at ||
    m.draft_version !== d.version ||
    m.selection_hash !== b.selection_hash
  )
    throw failure('DRAFT_CHANGED', 'draft', 'Exact current own unconsumed draft required');
  assertVersion('evacuation_drafts', d, b.expected_draft_version);
  await recheck(req, tx, c, s);
  return { m, s, c, row, d };
}
export async function confirm(req: FastifyRequest, tx: RepositoryFactory, b: z.infer<typeof ConfirmBody>) {
  const c = await actual(req, tx),
    p = await prior(req, tx, c, 'confirm', b);
  if (p.cmd) return replay(req, tx, c, p.cmd);
  const x = await checked(req, tx, b),
    d = await confirmDraft(req, tx, x.d.id, {
      client_uuid: b.client_uuid,
      expected_version: x.d.version,
      physical_confirmed: true,
      identity: { kind: 'manual', source: b.manual_source },
    });
  await tx.repo(C.normalTransferDrafts).update(x.m.id, { draft_version: d.version }, x.m.version);
  return remember(req, tx, x.c, 'confirm', b, p.digest, x.s, x.s.transfer_id!, d.id);
}
export async function execute(req: FastifyRequest, tx: RepositoryFactory, b: z.infer<typeof PhysicalBody>, phase: 'depart' | 'receive') {
  const c = await actual(req, tx, action(phase)),
    p = await prior(req, tx, c, phase, b);
  if (p.cmd) return replay(req, tx, c, p.cmd);
  const x = await checked(req, tx, b);
  if (x.s.phase !== phase || x.s.transfer_id !== b.transfer_id || x.d.confirmation?.token_id !== b.confirmation_id)
    throw failure('CONFIRMATION_REQUIRED', 'draft', 'Exact transfer and own physical confirmation required');
  assertVersion('evacuation_families', x.row, b.expected_version);
  try {
    assertPhysicalConfirmation(
      x.d.confirmation,
      {
        actor_user_id: x.c.user.id,
        family_id: x.row.family_id,
        member_ids: x.s.member_ids,
        draft_revision: x.d.selection_revision,
        expected_version: x.row.version,
        purpose: x.d.purpose,
      },
      req.server.deps.clock.now(),
    );
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    throw failure(
      Date.parse(x.d.confirmation!.expires_at) <= req.server.deps.clock.now().getTime() ? 'CONFIRMATION_EXPIRED' : 'CONFIRMATION_REQUIRED',
      'draft',
      'Current physical confirmation required',
    );
  }
  const transition = moveTransfer(x.row.state, b.transfer_id, phase, phase === 'receive' ? x.c.user.id : undefined);
  let counters: OriginalType['counter_results'] = [];
  await commitVerifiedTransfer(req, tx, x.row, x.c, transition, phase, x.s.member_ids, b.transfer_id, x.s.needs_revision, async () => {
    counters = await refresh(req, tx, x.c, x.s);
  });
  const d = await tx.repo(C.evacuationDrafts).update(x.d.id, { consumed_at: time(req) }, x.d.version);
  await tx.repo(C.normalTransferDrafts).update(x.m.id, { draft_version: d.version }, x.m.version);
  return remember(req, tx, x.c, phase, b, p.digest, x.s, b.transfer_id, d.id, counters);
}
export async function recover(req: FastifyRequest, tx: RepositoryFactory, uuid: string) {
  const c = await actual(req, tx),
    cmd = await tx.repo(C.normalTransferCommands).findOne({ actor_user_id: c.user.id, client_uuid: uuid });
  if (!cmd || cmd.acting_person_id !== c.person.id)
    throw new AppError(
      404,
      'TRANSFER_COMMAND_UNRESOLVED',
      "This request's result is not known yet. It may still have been recorded; check the list before you send it again.",
    );
  return replay(req, tx, c, cmd);
}
/** Why one family's household record can't be read: it is then counted in the receiving inbox, not listed. */
const UNREADABLE = ['EVAC_IDENTITY_INCONSISTENT', 'EVAC_ACCOUNT_BLOCKED', 'CHECKOUT_RECONCILIATION_REQUIRED'];
export async function inbox(req: FastifyRequest, tx: RepositoryFactory, q: z.infer<typeof InboxQuery>) {
  const c = await actual(req, tx, 'Receive evacuation');
  await receiving(tx, c, q.centre_id);
  const refs = await tx.repo(C.evacuationCentreRefs).find({ where: { centre_id: q.centre_id }, limit: 501 });
  bounded(refs.length);
  const rows = [],
    restricted = { families: 0, transfers: 0 };
  for (const ref of refs) {
    let row: EvacuationRow;
    try {
      ({ row } = await scoped(req, tx, ref.aggregate_id, 'Receive evacuation'));
    } catch (e) {
      if (!(e instanceof AppError) || e.statusCode !== 403) throw e;
      const n = await restrictedIncoming(tx, ref.aggregate_id, q.centre_id, q.state);
      if (n) {
        restricted.families++;
        restricted.transfers += n;
      }
      continue;
    }
    const incoming = row.state.transfers.filter(
      (t) => t.destination.centre_id === q.centre_id && ['reserved', 'in_transit'].includes(t.state) && (!q.state || q.state === t.state),
    );
    // A family that only stays here has nothing to receive: its record must not stop the list of the ones on their way.
    if (!incoming.length) continue;
    await reads(req, tx, c, row);
    let family: Awaited<ReturnType<typeof identity>>;
    try {
      family = await identity(tx, row);
    } catch (e) {
      // Nor may one family on its way: it is counted, never left out in silence, and the others are listed.
      if (!familyRecordFault(e, UNREADABLE)) throw e;
      restricted.families++;
      restricted.transfers += incoming.length;
      continue;
    }
    for (const t of incoming)
      rows.push({
        id: t.id,
        aggregate_id: row.id,
        aggregate_version: row.version,
        family_id: row.family_id,
        display: family.display,
        transfer: await viewTransfer(req, tx, c, row, t),
      });
  }
  rows.sort((a, b) => a.id.localeCompare(b.id));
  const page = pageAfterId(
    rows,
    q.cursor,
    q.limit,
    requestHash({ actor: c.user.id, scope: c.person.scope, centre: q.centre_id, state: q.state ?? null }) + ':',
  );
  return {
    contract: CONTRACT,
    actor: actor(c),
    centre_id: q.centre_id,
    items: page.items.map(({ id: _, ...r }) => r),
    restricted_incoming: restricted,
    next_cursor: page.next_cursor,
    complete_page: true as const,
    server_time: time(req),
  };
}
