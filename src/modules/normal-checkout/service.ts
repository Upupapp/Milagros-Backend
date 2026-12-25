import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { actual } from '../normal-arrival/service.ts';
import { scoped, createDraft, editDraft, confirmDraft, commitVerifiedCheckout } from '../evacuees/service.ts';
import { assertPhysicalConfirmation, familyView } from '../evacuees/transitions.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { requireStaff } from '../access/service.ts';
import { can } from '../access/engine.ts';
import { centreScope, bounded } from '../centre-readiness/basis.ts';
import { selection, selectionHash, requestHash, refresh, reads, identity, reason, asReasons, recordedSource } from './authority.ts';
import {
  CONTRACT,
  Original,
  RejectionProof,
  type SelectionType,
  type OriginalType,
  type RejectionType,
  type ReasonType,
  type SaveBody,
  type ConfirmBody,
  type ExecuteBody,
} from './schemas.ts';
declare module 'fastify' {
  interface FastifyRequest {
    normalCheckoutRejection?: RejectionType;
  }
}
const time = (req: FastifyRequest) => req.server.deps.clock.now().toISOString();
type Context = Awaited<ReturnType<typeof actual>>;
export async function firstAttempt(req: FastifyRequest, tx: RepositoryFactory, kind: OriginalType['kind']) {
  const b = req.body as Record<string, unknown> | null;
  if (!b || b.contract !== CONTRACT) return;
  req.staffCtx = undefined;
  const ctx = await requireStaff(req);
  if (ctx.viewingAs) return;
  const user = await tx.repo(C.users).require(ctx.user.id);
  if (user.disabled_at || user.token_version !== ctx.user.token_version) return;
  const query = { actor_user_id: ctx.user.id, client_uuid: String(b.client_uuid) };
  if (
    (await tx.repo(C.normalCheckoutCommands).findOne(query)) ||
    (await tx.repo(C.normalArrivalCommands).findOne(query)) ||
    (await tx.repo(C.normalTransferCommands).findOne(query)) ||
    (await tx.repo(C.evacuationCommands).findOne(query))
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
  const row = await tx.repo(C.evacuationFamilies).require(s.aggregate_id),
    i = await identity(tx, row);
  if (s.member_ids.some((id) => !i.member_ids.includes(id)))
    throw new AppError(403, 'CHECKOUT_SELECTION_SCOPE', 'Original membership is no longer authorized');
  for (const b of s.sources) await centreScope(tx, ctx, b.centre_id);
}
export async function current(req: FastifyRequest, tx: RepositoryFactory, id: string, roomNames = false) {
  const ctx = await actual(req, tx),
    { row } = await scoped(req, tx, id),
    i = await identity(tx, row),
    metas = await tx.repo(C.normalCheckoutDrafts).find({ where: { aggregate_id: id, actor_user_id: ctx.user.id }, limit: 501 });
  bounded(metas.length);
  const drafts = [],
    draft_conflicts = [];
  for (const meta of metas) {
    if (meta.acting_person_id !== ctx.person.id) continue;
    const d = await tx.repo(C.evacuationDrafts).require(meta.draft_id);
    // As on the check-in page: an earlier save that names someone removed from the household since is history once it was
    // used, and can't be used any more if it wasn't. It never stops the others from being checked out.
    const former = meta.selection.member_ids.some((m) => !i.member_ids.includes(m));
    if (former && d.consumed_at) continue;
    if (!former) await originalScope(tx, ctx, meta.selection);
    if (former || d.version !== meta.draft_version || d.purpose !== 'checkout') {
      draft_conflicts.push({ draft_id: d.id, draft_version: d.version, reason: 'EXTERNAL_CHANGE' as const });
      continue;
    }
    drafts.push({
      id: d.id,
      version: d.version,
      aggregate_id: id,
      actor_user_id: d.actor_user_id,
      purpose: 'checkout' as const,
      aggregate_version: d.aggregate_version,
      selection_revision: d.selection_revision,
      selection: meta.selection,
      departure: meta.departure,
      selection_hash: meta.selection_hash,
      confirmation: d.confirmation ? { token_id: d.confirmation.token_id, expires_at: d.confirmation.expires_at } : null,
      consumed_at: d.consumed_at,
    });
  }
  const counts = await reads(req, tx, ctx, row, roomNames),
    present = row.state.stays.some((s) => s.state === 'present'),
    manage = can(ctx.person, 'sakuna', 'Evacuee monitoring', 'Manage evacuation');
  const reasons = counts.counter_reads.flatMap((r) => r.reasons);
  if (!present) reasons.push(reason('MEMBER_NOT_PRESENT', 'stay', 'No members are currently recorded present for checkout.'));
  if (!manage) reasons.push(reason('PERMISSION_REQUIRED', 'actor', 'Manage evacuation permission required.'));
  return {
    contract: CONTRACT,
    actor: { user_id: ctx.user.id, person_id: ctx.person.id },
    aggregate: { ...row, state: familyView(row.state, i.member_ids) },
    display: i.display,
    drafts,
    draft_conflicts,
    ...counts,
    authority: {
      status: !reasons.length
        ? ('available' as const)
        : !counts.counters_complete
          ? ('needs_reconciliation' as const)
          : ('unavailable' as const),
      reasons,
    },
    capabilities: { checkout: manage && present && counts.counters_complete, transfer: false as const },
    server_time: time(req),
  };
}
export async function options(req: FastifyRequest, tx: RepositoryFactory, id: string, ids: string[]) {
  const ctx = await actual(req, tx, 'Manage evacuation'),
    { row } = await scoped(req, tx, id, 'Manage evacuation'),
    counts = await reads(req, tx, ctx, row),
    source = await recordedSource(tx, ctx, row, ids);
  let selected: SelectionType | null = null,
    reasons: ReasonType[] = [];
  try {
    selected = await selection(req, tx, ctx, row, ids);
  } catch (e) {
    if (!(e instanceof AppError) || ![409, 503].includes(e.statusCode)) throw e;
    const detail = e.details as { reasons?: typeof reasons } | undefined;
    reasons = detail?.reasons ?? asReasons(e);
  }
  return {
    contract: CONTRACT,
    aggregate_id: id,
    aggregate_version: row.version,
    member_ids: [...ids].sort(),
    source: selected?.source ?? source,
    authority: {
      status: selected
        ? ('available' as const)
        : reasons.some((r) => r.code === 'POPULATION_RECONCILIATION_REQUIRED')
          ? ('needs_reconciliation' as const)
          : ('unavailable' as const),
      reasons,
    },
    selection: selected,
    ...counts,
    complete: true as const,
    server_time: time(req),
  };
}
async function prior(req: FastifyRequest, tx: RepositoryFactory, ctx: Context, kind: OriginalType['kind'], body: { client_uuid: string }) {
  const digest = requestHash({ path: req.routeOptions.url, actor: ctx.person.id, body }),
    cmd = await tx.repo(C.normalCheckoutCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid });
  if (cmd && (cmd.kind !== kind || cmd.digest !== digest || cmd.acting_person_id !== ctx.person.id))
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a different action. Start again from the page.');
  if (
    !cmd &&
    ((await tx.repo(C.normalArrivalCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid })) ||
      (await tx.repo(C.normalTransferCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid })) ||
      (await tx.repo(C.evacuationCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid })))
  )
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used. Start again from the page.');
  return { digest, cmd };
}
async function replay(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  cmd: NonNullable<Awaited<ReturnType<typeof prior>>['cmd']>,
) {
  await scoped(req, tx, cmd.aggregate_id, 'Manage evacuation');
  await originalScope(tx, ctx, cmd.original.selection);
  markNoChange(req);
  return { original: cmd.original, current: await current(req, tx, cmd.aggregate_id) };
}
async function remember(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  kind: OriginalType['kind'],
  body: { client_uuid: string; attempt_id: string },
  digest: string,
  draftId: string,
  counters: OriginalType['counter_results'] = [],
) {
  const meta = await tx.repo(C.normalCheckoutDrafts).findOne({ draft_id: draftId });
  if (!meta) throw new AppError(409, 'CHECKOUT_DRAFT_CHANGED', 'Typed checkout draft required');
  const d = await tx.repo(C.evacuationDrafts).require(draftId),
    row = await tx.repo(C.evacuationFamilies).require(d.aggregate_id),
    original = Original.parse({
      namespace: CONTRACT,
      ...body,
      kind,
      actor_user_id: ctx.user.id,
      acting_person_id: ctx.person.id,
      aggregate_id: row.id,
      aggregate_version: row.version,
      family_id: row.family_id,
      office_id: row.office_id,
      draft_id: d.id,
      draft_version: d.version,
      confirmation_id: d.confirmation?.token_id ?? null,
      selection: meta.selection,
      departure: meta.departure,
      selection_hash: meta.selection_hash,
      counter_results: counters,
      recorded_at: time(req),
    });
  await tx.repo(C.normalCheckoutCommands).insert({
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    client_uuid: body.client_uuid,
    aggregate_id: row.id,
    kind,
    digest,
    original,
  });
  // Resident case update (P1-MSW-03); notices are off by default (Q-06).
  if (kind === 'checkout')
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
export async function save(req: FastifyRequest, tx: RepositoryFactory, b: z.infer<typeof SaveBody>) {
  const ctx = await actual(req, tx, 'Manage evacuation'),
    p = await prior(req, tx, ctx, 'draft', b);
  if (p.cmd) return replay(req, tx, ctx, p.cmd);
  const { row } = await scoped(req, tx, b.aggregate_id, 'Manage evacuation');
  assertVersion('evacuation_families', row, b.expected_version);
  const s = await selection(req, tx, ctx, row, b.selection.member_ids);
  if (!isDeepStrictEqual(s, b.selection))
    throw new AppError(409, 'CHECKOUT_SELECTION_CHANGED', 'Refresh and deliberately review source again');
  const fields = {
    purpose: 'checkout' as const,
    member_ids: s.member_ids,
    placement: null,
    transfer_id: null,
    destination: 'See private normal checkout record',
    follow_up: 'See private normal checkout record',
  };
  let d;
  if (b.draft_id) {
    const m = await tx.repo(C.normalCheckoutDrafts).findOne({ draft_id: b.draft_id });
    if (!m || m.aggregate_id !== row.id || m.actor_user_id !== ctx.user.id || m.acting_person_id !== ctx.person.id)
      throw new AppError(404, 'NOT_FOUND', 'No own checkout draft');
    d = await editDraft(req, tx, b.draft_id, { client_uuid: b.client_uuid, expected_version: b.expected_draft_version, fields });
    await tx
      .repo(C.normalCheckoutDrafts)
      .update(
        m.id,
        { draft_version: d.version, selection: s, departure: b.departure, selection_hash: selectionHash(s, b.departure) },
        m.version,
      );
  } else {
    if (b.expected_draft_version !== 0) throw new AppError(409, 'CHECKOUT_DRAFT_CHANGED', 'New draft requires version zero');
    d = await createDraft(req, tx, row.id, { client_uuid: b.client_uuid, expected_version: row.version, fields });
    await tx.repo(C.normalCheckoutDrafts).insert({
      draft_id: d.id,
      aggregate_id: row.id,
      actor_user_id: ctx.user.id,
      acting_person_id: ctx.person.id,
      draft_version: d.version,
      selection: s,
      departure: b.departure,
      selection_hash: selectionHash(s, b.departure),
    });
  }
  return remember(req, tx, ctx, 'draft', b, p.digest, d.id);
}
async function checked(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  b: { aggregate_id: string; draft_id: string; expected_draft_version: number; selection_hash: string },
) {
  const { row } = await scoped(req, tx, b.aggregate_id, 'Manage evacuation'),
    m = await tx.repo(C.normalCheckoutDrafts).findOne({ draft_id: b.draft_id }),
    d = await tx.repo(C.evacuationDrafts).require(b.draft_id);
  if (
    !m ||
    m.aggregate_id !== row.id ||
    m.actor_user_id !== ctx.user.id ||
    m.acting_person_id !== ctx.person.id ||
    d.actor_user_id !== ctx.user.id ||
    d.aggregate_id !== row.id ||
    d.purpose !== 'checkout' ||
    d.consumed_at
  )
    throw new AppError(409, 'CHECKOUT_DRAFT_CHANGED', 'Current own unconsumed checkout draft required');
  assertVersion('evacuation_drafts', d, b.expected_draft_version);
  if (m.draft_version !== d.version || m.selection_hash !== b.selection_hash)
    throw new AppError(409, 'CHECKOUT_DRAFT_CHANGED', 'Exact reviewed draft required');
  const fresh = await selection(req, tx, ctx, row, m.selection.member_ids);
  if (selectionHash(fresh, m.departure) !== m.selection_hash)
    throw new AppError(409, 'CHECKOUT_SELECTION_CHANGED', 'Source changed; edit and reconfirm');
  return { row, m, d };
}
export async function confirm(req: FastifyRequest, tx: RepositoryFactory, b: z.infer<typeof ConfirmBody>) {
  const ctx = await actual(req, tx, 'Manage evacuation'),
    p = await prior(req, tx, ctx, 'confirm', b);
  if (p.cmd) return replay(req, tx, ctx, p.cmd);
  const { m, d } = await checked(req, tx, ctx, b),
    out = await confirmDraft(req, tx, d.id, {
      client_uuid: b.client_uuid,
      expected_version: d.version,
      physical_confirmed: true,
      identity: { kind: 'manual', source: b.manual_source },
    });
  await tx.repo(C.normalCheckoutDrafts).update(m.id, { draft_version: out.version }, m.version);
  return remember(req, tx, ctx, 'confirm', b, p.digest, d.id);
}
export async function execute(req: FastifyRequest, tx: RepositoryFactory, b: z.infer<typeof ExecuteBody>) {
  const ctx = await actual(req, tx, 'Manage evacuation'),
    p = await prior(req, tx, ctx, 'checkout', b);
  if (p.cmd) return replay(req, tx, ctx, p.cmd);
  const { row, m, d } = await checked(req, tx, ctx, b);
  assertVersion('evacuation_families', row, b.expected_version);
  if (!d.confirmation || d.confirmation.token_id !== b.confirmation_id)
    throw new AppError(409, 'CHECKOUT_CONFIRMATION_REQUIRED', 'Exact departure attestation required');
  try {
    assertPhysicalConfirmation(
      d.confirmation,
      {
        actor_user_id: ctx.user.id,
        family_id: row.family_id,
        member_ids: m.selection.member_ids,
        draft_revision: d.selection_revision,
        expected_version: row.version,
        purpose: 'checkout',
      },
      req.server.deps.clock.now(),
    );
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    throw new AppError(
      409,
      Date.parse(d.confirmation.expires_at) <= req.server.deps.clock.now().getTime()
        ? 'CHECKOUT_CONFIRMATION_EXPIRED'
        : 'CHECKOUT_CONFIRMATION_REQUIRED',
      'Current exact departure attestation required',
    );
  }
  let counters: OriginalType['counter_results'] = [];
  await commitVerifiedCheckout(
    req,
    tx,
    row,
    ctx,
    {
      member_ids: m.selection.member_ids,
      destination: m.departure.reported_destination.detail ?? '',
      follow_up: m.departure.follow_up_note.detail ?? '',
    },
    d.needs_revision,
    async () => {
      counters = await refresh(req, tx, ctx, m.selection);
    },
  );
  const consumed = await tx.repo(C.evacuationDrafts).update(d.id, { consumed_at: time(req) }, d.version);
  await tx.repo(C.normalCheckoutDrafts).update(m.id, { draft_version: consumed.version }, m.version);
  return remember(req, tx, ctx, 'checkout', b, p.digest, d.id, counters);
}
export async function recover(req: FastifyRequest, tx: RepositoryFactory, uuid: string) {
  const ctx = await actual(req, tx, 'Manage evacuation'),
    cmd = await tx.repo(C.normalCheckoutCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid });
  if (!cmd || cmd.acting_person_id !== ctx.person.id)
    throw new AppError(404, 'CHECKOUT_COMMAND_UNRESOLVED', 'No known own typed receipt; absence is unresolved');
  return replay(req, tx, ctx, cmd);
}
