import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C, type EvacuationRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { cursorAfter, type RepositoryFactory } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { can, inScope } from '../access/engine.ts';
import { assertCan, assertInScope, assertSub, requireStaff } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { hash } from '../damage/service.ts';
import { barangayFilter } from '../reference/barangay-ref.ts';
import {
  canonicalFamily,
  evacuationFamily,
  familyIdsNamed,
  familyRecordFault,
  qrFamily,
  recordBarangays,
  refuseCombined,
} from './identity.ts';
import {
  activeOutsideFamily,
  arrive,
  assertPhysicalConfirmation,
  checkout,
  moveTransfer,
  reserveTransfer,
  validateState,
  type Transition,
} from './transitions.ts';
import type {
  AssistanceInput,
  Cancel,
  ConfirmInput,
  DraftCreate,
  DraftEdit,
  DraftRow,
  FamilyListQuery,
  Operate,
  RegistryInput,
  RequestInput,
  Reserve,
} from './schemas.ts';
import { Assistance, AssistanceRequest, type CompleteInput, type HistoryDetail } from './schemas.ts';
import { indexEvacuationCentres } from './centre-index.ts';
import { recordCoverageLineage } from './coverage-index.ts';
import { isSessionRevoked } from '../identity/sessions.ts';
import { scanPage } from '../../lib/pagination.ts';
import { assertWithin } from '../../lib/row-limits.ts';

export const item = 'Evacuee monitoring';
const now = (req: FastifyRequest) => req.server.deps.clock.now();
const bound = (count: number, max = 500) => {
  assertWithin(count, max, 'evacuation records', { message: 'Narrow the local scope; no records silently truncated' });
};
export async function access(req: FastifyRequest, tx: RepositoryFactory, action = 'View') {
  // Re-resolve inside each unit of work, including UUID replay. A preHandler snapshot is not current authority.
  req.staffCtx = undefined;
  const ctx = await requireStaff(req);
  const user = await tx.repo(C.users).require(ctx.user.id);
  const session = req.auth?.session;
  if (
    user.disabled_at ||
    user.token_version !== ctx.user.token_version ||
    (session && (session.expiresAt <= now(req) || (session.key && (await isSessionRevoked(tx, session.key)))))
  )
    throw new AppError(401, 'SESSION_REVOKED', 'Current active staff session required');
  assertSub(ctx.person, 'sakuna', item);
  assertCan(ctx.person, 'sakuna', item, 'View');
  assertCan(ctx.person, 'sakuna', item, action);
  const acl = await tx.repo(C.evacuationAccess).findOne({ person_id: ctx.person.id });
  return {
    ...ctx,
    offices: ctx.person.superAdmin ? null : (acl?.office_ids ?? []),
    receiving: ctx.person.superAdmin ? null : (acl?.receiving_centre_ids ?? []),
  };
}
type Context = Awaited<ReturnType<typeof access>>;
export function office(ctx: Context, id: string) {
  if (ctx.offices && !ctx.offices.includes(id))
    throw new AppError(403, 'EVAC_OFFICE_OUT_OF_SCOPE', 'Explicit evacuation office assignment required');
}
async function sourceScope(tx: RepositoryFactory, ctx: Context, familyId: string) {
  const family = await tx.repo(C.families).require(familyId);
  const b = await tx.repo(C.barangays).require(family.barangay_id);
  assertInScope(ctx.person, 'sakuna', b.name);
  return family;
}
export async function scoped(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'View') {
  const ctx = await access(req, tx, action);
  const row = await tx.repo(C.evacuationFamilies).require(id);
  office(ctx, row.office_id);
  const oldBar = await tx.repo(C.barangays).require(row.barangay_id);
  assertInScope(ctx.person, 'sakuna', oldBar.name);
  await sourceScope(tx, ctx, row.family_id);
  const history = await tx.repo(C.evacuationHistory).find({ where: { aggregate_id: id }, limit: 1001 });
  bound(history.length, 1000);
  for (const h of history) {
    const bar = await tx.repo(C.barangays).require(h.snapshot.barangay_id);
    assertInScope(ctx.person, 'sakuna', bar.name);
  }
  const states = [row.state, ...history.map((h) => h.snapshot.state)];
  const placements = states.flatMap((s) => [
    ...s.stays.flatMap((m) => (m.placement ? [m.placement] : [])),
    ...s.transfers.flatMap((t) => [t.source, t.destination]),
  ]);
  const unique = [...new Map(placements.map((p) => [p.centre_id + ':' + p.room_id, p])).values()];
  await req.server.deps.evacuationAuthority.assertScope(tx, {
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    placements: unique,
  });
  return { ctx, row };
}
export async function bundle(req: FastifyRequest, tx: RepositoryFactory, row: EvacuationRow) {
  const { ctx } = await scoped(req, tx, row.id);
  return describe(req, tx, ctx, row, await evacuationFamily(tx, row.family_id));
}
/** What the staff screens show of a family whose scope was just checked (`scoped`). */
async function describe(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  row: EvacuationRow,
  current: Pick<Awaited<ReturnType<typeof evacuationFamily>>, 'display' | 'household_id' | 'owner_account_id' | 'member_ids'>,
) {
  const needs = can(ctx.person, 'sakuna', item, 'View evacuee needs')
    ? await tx.repo(C.vulnerability).findOne({ family_id: row.family_id })
    : null;
  const officeRow = await tx.repo(C.offices).require(row.office_id);
  return {
    aggregate: row,
    display: current.display,
    office: { id: officeRow.id, name: officeRow.name },
    server_time: now(req).toISOString(),
    freshness: 'server_rechecked' as const,
    dependencies: { admission: req.server.deps.evacuationAuthority.kind, relief: 'unavailable' as const },
    private_needs: needs,
    identity_current:
      current.owner_account_id === row.owner_account_id &&
      current.household_id === row.household_id &&
      !activeOutsideFamily(row.state, row.family_id, current.member_ids),
  };
}

/** Evacuation records one page of the list reads at most (all the families of a town are registered over the years). */
export const FAMILY_LIST_READS = 2000;
const STATUS: Record<NonNullable<z.infer<typeof FamilyListQuery>['status']>, (state: EvacuationRow['state']) => boolean> = {
  inside: (s) => s.stays.some((m) => m.state === 'present'),
  transit: (s) => s.stays.some((m) => m.state === 'in_transit'),
  left: (s) => s.stays.length > 0 && s.stays.every((m) => m.state === 'departed'),
  none: (s) => !s.stays.length && !s.transfers.length,
};
/**
 * The registered families the person may see, oldest first, a page at a time at any size (edge check X3, 25 Dec 2026:
 * it read every family first and refused past 500, which a typhoon passes on its first night). Filters come before the
 * page; each family on it still passes the full scope check (`scoped`: its barangays then and now, its office, and every
 * center it has been in). One whose household record can't be read is marked for checking, for a person who covers every
 * barangay that record names.
 */
export async function listFamilies(req: FastifyRequest, tx: RepositoryFactory, q: z.infer<typeof FamilyListQuery>) {
  const ctx = await access(req, tx);
  const barangay = await barangayFilter(tx, { barangay: q.barangay, barangay_id: q.barangay_id });
  if (barangay !== undefined) assertInScope(ctx.person, 'sakuna', barangay);
  const names = new Map((await tx.repo(C.barangays).find({})).map((b) => [b.id, b.name]));
  const mine = [...names].filter(([, name]) => inScope(ctx.person, 'sakuna', name)).map(([id, name]) => ({ id, name }));
  const allowed = new Set(mine.map((b) => b.id));
  const page = await scanPage(
    tx.repo(C.evacuationFamilies),
    {
      in: {
        barangay_id: mine.filter((b) => barangay === undefined || b.name === barangay).map((b) => b.id),
        ...(ctx.offices ? { office_id: ctx.offices } : {}),
      },
    },
    { limit: q.limit, cursor: q.cursor ?? null, budget: FAMILY_LIST_READS },
    async (rows) => {
      const left = rows.filter(
        ({ state }) =>
          (!q.centre_id || state.stays.some((m) => m.state === 'present' && m.placement?.centre_id === q.centre_id)) &&
          (!q.status || STATUS[q.status](state)),
      );
      if (!left.length) return left;
      const ids = left.map((r) => r.family_id);
      // A family that was combined into another one is checked in there. Its own registration stays in the history, and is listed
      // only while somebody of it is still inside or on the way.
      const home = new Map(
        (await tx.repo(C.families).project({ in: { id: ids } }, ['id', 'barangay_id', 'combined_into'])).map((f) => [f.id, f]),
      );
      const named = q.q ? await familyIdsNamed(tx, ids, q.q) : null;
      return left.filter((r) => {
        const family = home.get(r.family_id);
        if (!family || !allowed.has(family.barangay_id) || (named && !named.has(r.family_id))) return false;
        return !family.combined_into || STATUS.inside(r.state) || STATUS.transit(r.state);
      });
    },
    async (row) => {
      try {
        await scoped(req, tx, row.id);
      } catch (error) {
        if (error instanceof AppError && error.statusCode === 403) return null;
        throw error;
      }
      try {
        return await describe(req, tx, ctx, row, await evacuationFamily(tx, row.family_id));
      } catch (error) {
        const fault = familyRecordFault(error, ['EVAC_IDENTITY_INCONSISTENT', 'EVAC_ACCOUNT_BLOCKED']);
        if (!fault) throw error;
        // As in the relief request list: not listed for a person who doesn't cover every barangay that record names.
        if (!(await recordBarangays(tx, row)).every((id) => inScope(ctx.person, 'sakuna', names.get(id)))) return null;
        const family = await tx.repo(C.families).require(row.family_id);
        const unread = { ...row, member_ids: [], display: { family_name: family.family_name, members: [] } };
        return { ...(await describe(req, tx, ctx, row, unread)), private_needs: null, identity_current: false, family_check: fault };
      }
    },
  );
  return { items: page.items, next_cursor: page.after && cursorAfter(page.after) };
}
/** How long a request stays listed after its family went home, so somebody can still call them (25 Dec 2026). */
const LISTED_AFTER_LEAVING = 3 * 86_400_000;
/**
 * The help families asked for in the app that nobody answered yet, oldest first, a page at a time (C10, 25 Dec 2026: a
 * request showed only on that one family's page, so no one was told). No field says a request is open: it is answered once
 * help was given to its family in or after the minute it was sent (the form gives whole minutes); help given before that is
 * no answer, however late it was typed in, and neither is help already on record when it was sent, also in that same minute
 * (26 Dec 2026). A family that went home after asking leaves the list 3 days after its last
 * check-out, and is back on it when it returns: only this list lets go, nothing is closed. A family is here only for a
 * person who can open its page.
 */
export async function listOpenRequests(req: FastifyRequest, tx: RepositoryFactory, query: { limit: number; cursor?: string }) {
  const ctx = await access(req, tx);
  const mine = (await tx.repo(C.barangays).find({})).filter((b) => inScope(ctx.person, 'sakuna', b.name)).map((b) => b.id);
  if (!mine.length || ctx.offices?.length === 0) return { items: [], next_cursor: null };
  const open = async (id: string) => {
    const row = await tx.repo(C.evacuationFamilies).require(id);
    const inside = new Set(row.state.stays.flatMap((s) => (s.state === 'present' && s.placement ? [s.placement.centre_id] : [])));
    try {
      const { display } = await bundle(req, tx, row);
      const centres = await tx.repo(C.evacuationCentres).find({ in: { id: [...inside] } });
      return { family_name: display.family_name, centre_names: centres.map((c) => c.profile_state?.profile.name ?? c.name) };
    } catch (error) {
      // Its page doesn't open either: outside this person's scope, or the household record has to be corrected first.
      if (error instanceof AppError && error.statusCode === 403) return null;
      if (familyRecordFault(error, ['EVAC_IDENTITY_INCONSISTENT'])) return null;
      throw error;
    }
  };
  // Each family is opened once, however often it asked.
  const families = new Map<string, Awaited<ReturnType<typeof open>>>();
  const at = now(req).getTime();
  const page = await scanPage(
    tx.repo(C.evacuationRequests),
    {},
    { limit: query.limit, cursor: query.cursor ?? null, budget: FAMILY_LIST_READS },
    async (rows) => {
      const ids = [...new Set(rows.map((r) => r.aggregate_id))];
      const near = await tx
        .repo(C.evacuationFamilies)
        .project({ in: { id: ids, barangay_id: mine, ...(ctx.offices ? { office_id: ctx.offices } : {}) } }, ['id', 'state']);
      const given = await tx
        .repo(C.evacuationAssistance)
        .project({ in: { aggregate_id: near.map((f) => f.id) } }, ['aggregate_id', 'occurred_at', 'created_at']);
      const away = near.filter(({ state }) => !STATUS.inside(state) && !STATUS.transit(state)).map((f) => f.id);
      const exits = await tx
        .repo(C.evacuationHistory)
        .project({ where: { action: 'checkout' }, in: { aggregate_id: away } }, ['aggregate_id', 'created_at']);
      // Per family: when each help was given and typed in, and the last check-out of one with nobody inside or on the way (0: never).
      const helped = new Map(near.map((f) => [f.id, [] as { given: number; typed: number }[]])),
        left = new Map<string, number>();
      for (const a of given) helped.get(a.aggregate_id)!.push({ given: Date.parse(a.occurred_at), typed: Date.parse(a.created_at) });
      for (const e of exits) left.set(e.aggregate_id, Math.max(left.get(e.aggregate_id) ?? 0, Date.parse(e.created_at)));
      return rows.filter(({ aggregate_id, created_at }) => {
        const asked = Date.parse(created_at),
          home = left.get(aggregate_id) ?? 0,
          help = helped.get(aggregate_id);
        if (!help || help.some((h) => h.given >= asked - (asked % 60_000) && h.typed >= asked)) return false;
        return home <= asked || at - home <= LISTED_AFTER_LEAVING;
      });
    },
    async ({ id, aggregate_id, request, created_at }) => {
      if (!families.has(aggregate_id)) families.set(aggregate_id, await open(aggregate_id));
      const family = families.get(aggregate_id);
      return family ? { id, aggregate_id, ...family, request, created_at } : null;
    },
  );
  return { items: page.items, next_cursor: page.after && cursorAfter(page.after) };
}
async function replay(req: FastifyRequest, tx: RepositoryFactory, actorId: string, uuid: string, payload: unknown, aggregateId?: string) {
  const digest = hash({ path: req.routeOptions.url, actor_person: req.staffCtx?.person.id ?? null, payload });
  const prior = await tx.repo(C.evacuationCommands).findOne({ actor_user_id: actorId, client_uuid: uuid });
  if (!prior) {
    if (await tx.repo(C.normalTransferCommands).findOne({ actor_user_id: actorId, client_uuid: uuid }))
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a transfer. Start again from the page.');
    return { digest, prior: null };
  }
  if (aggregateId && prior.aggregate_id !== aggregateId)
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for another family. Start again from the page.');
  if (prior.digest !== digest)
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a different action. Start again from the page.');
  markNoChange(req);
  return { digest, prior };
}
async function remember(tx: RepositoryFactory, actorId: string, uuid: string, digest: string, aggregateId: string, result: unknown) {
  await tx.repo(C.evacuationCommands).insert({ actor_user_id: actorId, client_uuid: uuid, digest, aggregate_id: aggregateId, result });
}
async function record(
  req: FastifyRequest,
  tx: RepositoryFactory,
  row: EvacuationRow,
  ctx: Context,
  action: string,
  detail: z.infer<typeof HistoryDetail> | null = null,
) {
  bound(await tx.repo(C.evacuationHistory).count({ aggregate_id: row.id }), 999);
  await tx
    .repo(C.evacuationHistory)
    .insert({ aggregate_id: row.id, action, actor_user_id: ctx.user.id, acting_person_id: ctx.person.id, snapshot: row, detail });
  await recordCoverageLineage(tx, row, action === 'register_identity_only');
  // No private notes, QR bytes or medical fields in the common staff audit.
  await appendAudit(tx, req, {
    action: `evacuation.${action}`,
    entity: 'evacuation_family',
    entity_id: row.id,
    after: { version: row.version, family_id: row.family_id },
  });
}
export async function register(req: FastifyRequest, tx: RepositoryFactory, body: z.infer<typeof RegistryInput>) {
  const ctx = await access(req, tx, 'Register evacuees');
  office(ctx, body.office_id);
  await tx.repo(C.offices).require(body.office_id);
  await sourceScope(tx, ctx, body.family_id);
  const identity = await evacuationFamily(tx, body.family_id);
  const cmd = await replay(req, tx, ctx.user.id, body.client_uuid, body);
  if (cmd.prior) {
    await scoped(req, tx, cmd.prior.aggregate_id, 'Register evacuees');
    return {
      snapshot: cmd.prior.result as EvacuationRow,
      current: await bundle(req, tx, await tx.repo(C.evacuationFamilies).require(cmd.prior.aggregate_id)),
    };
  }
  await refuseCombined(tx, body.family_id);
  if (await tx.repo(C.evacuationFamilies).findOne({ family_id: body.family_id }))
    throw new AppError(409, 'EVAC_FAMILY_EXISTS', 'Family already has an evacuation registry record');
  const row = await tx.repo(C.evacuationFamilies).insert({
    family_id: identity.family_id,
    household_id: identity.household_id,
    owner_account_id: identity.owner_account_id,
    owner_user_id: identity.owner_user_id,
    barangay_id: identity.barangay_id,
    office_id: body.office_id,
    state: { stays: [], transfers: [] },
  });
  await indexEvacuationCentres(tx, row);
  await record(req, tx, row, ctx, 'register_identity_only');
  await remember(tx, ctx.user.id, body.client_uuid, cmd.digest, row.id, row);
  // Resident case update (P1-MSW-03): one emit for every registry path (staff route and normal-arrival), only for a
  // family with a resident owner; a replay returns above and emits nothing. Notices are off by default (Q-06).
  if (row.owner_user_id)
    await req.server.deps.events.emit(
      tx,
      {
        type: 'evacuation.family_changed',
        entity: 'evacuation_family',
        entity_id: row.id,
        payload: { user_id: row.owner_user_id, aggregate_id: row.id, change: 'registry' },
      },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
  return { snapshot: row, current: await bundle(req, tx, row) };
}
async function fingerprint(tx: RepositoryFactory, row: EvacuationRow, ids: string[]) {
  await refuseCombined(tx, row.family_id);
  const identity = await evacuationFamily(tx, row.family_id);
  if (
    identity.owner_account_id !== row.owner_account_id ||
    identity.household_id !== row.household_id ||
    ids.some((id) => !identity.member_ids.includes(id))
  )
    throw new AppError(
      409,
      'EVAC_MEMBER_IDENTITY_CHANGED',
      'The family or a member changed. Reload the family and check the members again.',
    );
  const needs = await tx.repo(C.vulnerability).findOne({ family_id: row.family_id });
  return { identity, needs_revision: needs?.dependency_revision ?? 0 };
}
async function ownedDraft(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'Manage evacuation') {
  const draft = await tx.repo(C.evacuationDrafts).require(id);
  const { ctx, row } = await scoped(req, tx, draft.aggregate_id, action);
  if (draft.actor_user_id !== ctx.user.id) throw new AppError(404, 'NOT_FOUND', 'No own evacuation draft');
  return { draft, ctx, row };
}
export async function createDraft(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof DraftCreate>) {
  const { ctx, row } = await scoped(req, tx, id, body.fields.purpose === 'receipt' ? 'Receive evacuation' : 'Manage evacuation');
  const cmd = await replay(req, tx, ctx.user.id, body.client_uuid, body, id);
  if (cmd.prior) return cmd.prior.result as DraftRow;
  assertVersion('evacuation_families', row, body.expected_version);
  const source = await fingerprint(tx, row, body.fields.member_ids);
  bound(await tx.repo(C.evacuationDrafts).count({ aggregate_id: id }), 499);
  const draft = await tx.repo(C.evacuationDrafts).insert({
    ...body.fields,
    aggregate_id: id,
    actor_user_id: ctx.user.id,
    aggregate_version: row.version,
    selection_revision: 1,
    identity_fingerprint: source.identity.fingerprint,
    needs_revision: source.needs_revision,
    confirmation: null,
    confirmation_evidence: null,
    consumed_at: null,
  });
  await record(req, tx, row, ctx, 'draft_create');
  await remember(tx, ctx.user.id, body.client_uuid, cmd.digest, id, draft);
  return draft;
}
export async function editDraft(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof DraftEdit>) {
  const existing = await tx.repo(C.evacuationDrafts).require(id);
  const { draft, ctx, row } = await ownedDraft(
    req,
    tx,
    id,
    existing.purpose === 'receipt' || body.fields.purpose === 'receipt' ? 'Receive evacuation' : 'Manage evacuation',
  );
  if (existing.purpose === 'receipt' && body.fields.purpose !== 'receipt') assertCan(ctx.person, 'sakuna', item, 'Manage evacuation');
  const cmd = await replay(req, tx, ctx.user.id, body.client_uuid, { id, ...body }, row.id);
  if (cmd.prior) return cmd.prior.result as DraftRow;
  assertVersion('evacuation_drafts', draft, body.expected_version);
  if (draft.consumed_at) throw new AppError(409, 'EVAC_DRAFT_CONSUMED', 'A consumed draft cannot be edited');
  const source = await fingerprint(tx, row, body.fields.member_ids);
  const result = await tx.repo(C.evacuationDrafts).update(
    id,
    {
      ...body.fields,
      aggregate_version: row.version,
      selection_revision: draft.selection_revision + 1,
      identity_fingerprint: source.identity.fingerprint,
      needs_revision: source.needs_revision,
      confirmation: null,
      confirmation_evidence: null,
    },
    draft.version,
  );
  await record(req, tx, row, ctx, 'draft_edit');
  await remember(tx, ctx.user.id, body.client_uuid, cmd.digest, row.id, result);
  return result;
}
export async function confirmDraft(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof ConfirmInput>) {
  const existing = await tx.repo(C.evacuationDrafts).require(id);
  const { draft, ctx, row } = await ownedDraft(req, tx, id, existing.purpose === 'receipt' ? 'Receive evacuation' : 'Manage evacuation');
  if (ctx.viewingAs) throw new AppError(403, 'EVAC_ACTUAL_ACTOR_REQUIRED', 'Physical attestation requires the actual signed-in staff role');
  const cmd = await replay(req, tx, ctx.user.id, body.client_uuid, { id, ...body }, row.id);
  if (cmd.prior) return cmd.prior.result as DraftRow;
  assertVersion('evacuation_drafts', draft, body.expected_version);
  assertVersion('evacuation_families', row, draft.aggregate_version);
  if (draft.consumed_at) throw new AppError(409, 'EVAC_DRAFT_CONSUMED', 'Draft is consumed');
  const source = await fingerprint(tx, row, draft.member_ids);
  if (source.identity.fingerprint !== draft.identity_fingerprint || source.needs_revision !== draft.needs_revision)
    throw new AppError(409, 'EVAC_SOURCE_CHANGED', 'Identity or needs changed; edit and reconfirm draft');
  if (body.identity.kind === 'resident_qr') {
    const resolved = await qrFamily(tx, req.server.deps.idSigner, body.identity.token, now(req), req.server.config.ID_QR_APPROVED);
    if (resolved.family_id !== row.family_id)
      throw new AppError(
        422,
        'EVAC_QR_WRONG_FAMILY',
        'This QR code belongs to a different family. Scan the QR of the family you are serving.',
      );
  }
  // Manual source is retained privately in confirmation evidence, never a verified-QR claim.
  const confirmation = {
    token_id: req.server.deps.ids.uuid(),
    actor_user_id: ctx.user.id,
    family_id: row.family_id,
    member_ids: [...draft.member_ids],
    draft_revision: draft.selection_revision,
    expected_version: row.version,
    purpose: draft.purpose,
    expires_at: new Date(now(req).getTime() + 120_000).toISOString(),
  };
  const evidence = {
    kind: body.identity.kind,
    source: body.identity.kind === 'manual' ? body.identity.source : 'Current server-verified resident card; QR bytes not retained',
  };
  const result = await tx.repo(C.evacuationDrafts).update(id, { confirmation, confirmation_evidence: evidence }, draft.version);
  await record(req, tx, row, ctx, `physical_${draft.purpose}_attested_${body.identity.kind}`);
  await remember(tx, ctx.user.id, body.client_uuid, cmd.digest, row.id, result);
  return result;
}
async function physical(
  req: FastifyRequest,
  tx: RepositoryFactory,
  row: EvacuationRow,
  draftId: string,
  purpose: DraftRow['purpose'],
  action: string,
) {
  const { ctx, draft } = await ownedDraft(req, tx, draftId, action);
  if (ctx.viewingAs) throw new AppError(403, 'EVAC_ACTUAL_ACTOR_REQUIRED', 'Physical transaction requires actual signed-in staff role');
  if (draft.aggregate_id !== row.id || draft.purpose !== purpose || draft.consumed_at || !draft.confirmation)
    throw new AppError(409, 'EVAC_CONFIRMATION_REQUIRED', 'Fresh own physical confirmation required');
  const source = await fingerprint(tx, row, draft.member_ids);
  if (source.identity.fingerprint !== draft.identity_fingerprint || source.needs_revision !== draft.needs_revision)
    throw new AppError(409, 'EVAC_SOURCE_CHANGED', 'Current identity or needs changed');
  assertPhysicalConfirmation(
    draft.confirmation,
    {
      actor_user_id: ctx.user.id,
      family_id: row.family_id,
      member_ids: draft.member_ids,
      draft_revision: draft.selection_revision,
      expected_version: row.version,
      purpose,
    },
    now(req),
  );
  return { ctx, draft, source };
}
async function applyTransition(
  req: FastifyRequest,
  tx: RepositoryFactory,
  row: EvacuationRow,
  ctx: Context,
  transition: Transition,
  versions: Record<string, number>,
  needsRevision: number,
  action: string,
  detail: z.infer<typeof HistoryDetail> | null = null,
  normalFinalize?: () => Promise<void>,
) {
  validateState(transition.state);
  const identity = await evacuationFamily(tx, row.family_id);
  for (const s of transition.state.stays) {
    const old = await tx.repo(C.evacuationMembers).findOne({ member_id: s.member_id });
    if (s.state === 'departed' && old?.state === 'departed') continue;
    const key = identity.member_keys[s.member_id];
    if (!key)
      throw new AppError(409, 'EVAC_MEMBER_IDENTITY_CHANGED', "A member's details changed. Reload the family and check the members again.");
    if (old && old.aggregate_id !== row.id && old.state !== 'departed')
      throw new AppError(409, 'EVAC_ALREADY_ACTIVE', 'Member has another active registration');
    const linked = await tx.repo(C.evacuationMembers).findOne({ identity_key: key });
    if (linked && linked.member_id !== s.member_id && linked.state !== 'departed')
      throw new AppError(409, 'EVAC_ALREADY_ACTIVE', 'The linked person already has another active registration');
    if (old && old.state !== 'departed' && old.identity_key !== key)
      throw new AppError(409, 'EVAC_MEMBER_IDENTITY_CHANGED', 'Active placement identity needs explicit reconciliation');
  }
  const placements = [
    ...transition.deltas.map((d) => d.placement),
    ...transition.state.stays.flatMap((s) => (s.placement ? [s.placement] : [])),
    ...transition.state.transfers
      .filter((t) => t.state === 'reserved' || t.state === 'in_transit')
      .flatMap((t) => [t.source, t.destination]),
  ];
  if (!normalFinalize)
    await req.server.deps.evacuationAuthority.apply(tx, {
      actor_user_id: ctx.user.id,
      acting_person_id: ctx.person.id,
      family_id: row.family_id,
      needs_revision: needsRevision,
      centre_versions: versions,
      destinations: placements,
      deltas: transition.deltas,
    });
  const result = await tx.repo(C.evacuationFamilies).update(row.id, { state: transition.state }, row.version);
  await indexEvacuationCentres(tx, result);
  for (const s of transition.state.stays) {
    const previous = await tx.repo(C.evacuationMembers).findOne({ member_id: s.member_id });
    if (s.state === 'departed' && previous?.state === 'departed') continue;
    const key = identity.member_keys[s.member_id]!;
    // A departed alias may yield its uniqueness key to the same canonical person under a new family reference.
    const alias = await tx.repo(C.evacuationMembers).findOne({ identity_key: key });
    if (alias && alias.member_id !== s.member_id)
      await tx.repo(C.evacuationMembers).update(alias.id, { identity_key: `departed-alias:${alias.member_id}` }, alias.version);
    const value = {
      member_id: s.member_id,
      identity_key: key,
      aggregate_id: row.id,
      family_id: row.family_id,
      state: s.state,
      centre_id: s.placement?.centre_id ?? null,
      room_id: s.placement?.room_id ?? null,
    };
    if (previous) await tx.repo(C.evacuationMembers).update(previous.id, value, previous.version);
    else await tx.repo(C.evacuationMembers).insert(value);
  }
  if (normalFinalize) await normalFinalize();
  await record(req, tx, result, ctx, action, detail);
  return result;
}
/** Only the versioned normal arrival service supplies its source-checked post-state finalization. */
export async function commitVerifiedArrival(
  req: FastifyRequest,
  tx: RepositoryFactory,
  row: EvacuationRow,
  ctx: Context,
  memberIds: string[],
  placement: DraftRow['placement'],
  needsRevision: number,
  finalize: () => Promise<void>,
) {
  if (ctx.viewingAs || !placement) throw new AppError(403, 'EVAC_ACTUAL_ACTOR_REQUIRED', 'Actual arrival actor and room required');
  assertCan(ctx.person, 'sakuna', item, 'Manage evacuation');
  office(ctx, row.office_id);
  return applyTransition(
    req,
    tx,
    row,
    ctx,
    arrive(row.state, row.family_id, memberIds, placement),
    {},
    needsRevision,
    'arrive',
    { member_ids: memberIds, destination: '', follow_up: '', transfer_id: null },
    finalize,
  );
}
/** Only normal-checkout supplies independently reconciled exit counters; generic authority remains unavailable. */
export async function commitVerifiedCheckout(
  req: FastifyRequest,
  tx: RepositoryFactory,
  row: EvacuationRow,
  ctx: Context,
  body: { member_ids: string[]; destination: string; follow_up: string },
  needsRevision: number,
  finalize: () => Promise<void>,
) {
  if (ctx.viewingAs) throw new AppError(403, 'EVAC_ACTUAL_ACTOR_REQUIRED', 'Actual checkout actor required');
  assertCan(ctx.person, 'sakuna', item, 'Manage evacuation');
  office(ctx, row.office_id);
  return applyTransition(
    req,
    tx,
    row,
    ctx,
    checkout(row.state, row.family_id, body, true),
    {},
    needsRevision,
    'checkout',
    { ...body, transfer_id: null },
    finalize,
  );
}
/** Normal transfer supplies reconciled full-population counters in this same transaction. */
export async function commitVerifiedTransfer(
  req: FastifyRequest,
  tx: RepositoryFactory,
  row: EvacuationRow,
  ctx: Context,
  transition: Transition,
  action: 'reserve' | 'cancel' | 'depart' | 'receive',
  memberIds: string[],
  transferId: string,
  needsRevision: number,
  finalize: () => Promise<void>,
) {
  if (ctx.viewingAs) throw new AppError(403, 'EVAC_ACTUAL_ACTOR_REQUIRED', 'Actual transfer actor required');
  assertCan(ctx.person, 'sakuna', item, action === 'receive' ? 'Receive evacuation' : 'Manage evacuation');
  office(ctx, row.office_id);
  return applyTransition(
    req,
    tx,
    row,
    ctx,
    transition,
    {},
    needsRevision,
    action === 'reserve' ? 'transfer_reserve' : action === 'cancel' ? 'transfer_cancel' : action,
    { member_ids: memberIds, destination: '', follow_up: '', transfer_id: transferId },
    finalize,
  );
}
export async function operate(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  action: 'arrive' | 'depart' | 'receive' | 'checkout',
  body: z.infer<typeof Operate>,
) {
  const permission = action === 'receive' ? 'Receive evacuation' : 'Manage evacuation';
  const { ctx, row } = await scoped(req, tx, id, permission);
  if (ctx.viewingAs) throw new AppError(403, 'EVAC_ACTUAL_ACTOR_REQUIRED', 'Physical transaction requires actual signed-in staff role');
  const cmd = await replay(req, tx, ctx.user.id, body.client_uuid, { id, action, ...body }, id);
  if (cmd.prior) return { snapshot: cmd.prior.result as EvacuationRow, current: await bundle(req, tx, row) };
  assertVersion('evacuation_families', row, body.expected_version);
  const purpose = action === 'arrive' ? 'arrival' : action === 'receive' ? 'receipt' : 'departure';
  const { draft, source } = await physical(req, tx, row, body.draft_id, purpose, permission);
  let transition: Transition;
  if (action === 'arrive') {
    if (!draft.placement || draft.transfer_id)
      throw new AppError(409, 'EVAC_PLACEMENT_REQUIRED', 'Arrival needs explicit room and no transfer');
    transition = arrive(row.state, row.family_id, draft.member_ids, draft.placement);
  } else if (action === 'checkout') {
    if (draft.transfer_id) throw new AppError(409, 'EVAC_TRANSFER_TRANSITION', 'Checkout draft cannot be a transfer departure');
    transition = checkout(row.state, row.family_id, {
      member_ids: draft.member_ids,
      destination: draft.destination,
      follow_up: draft.follow_up,
    });
  } else {
    const transfer = row.state.transfers.find((t) => t.id === draft.transfer_id);
    if (!transfer || hash([...transfer.member_ids].sort()) !== hash([...draft.member_ids].sort()))
      throw new AppError(409, 'EVAC_TRANSFER_SELECTION', 'Confirmation must match exact transfer members');
    if (action === 'receive' && ctx.receiving && !ctx.receiving.includes(transfer.destination.centre_id))
      throw new AppError(403, 'EVAC_RECEIVING_SCOPE', 'Actual receiving-center assignment required');
    transition = moveTransfer(row.state, transfer.id, action, action === 'receive' ? ctx.user.id : undefined);
  }
  const result = await applyTransition(req, tx, row, ctx, transition, body.centre_versions, source.needs_revision, action, {
    member_ids: draft.member_ids,
    destination: draft.destination,
    follow_up: draft.follow_up,
    transfer_id: draft.transfer_id,
  });
  await tx.repo(C.evacuationDrafts).update(draft.id, { consumed_at: now(req).toISOString() }, draft.version);
  await remember(tx, ctx.user.id, body.client_uuid, cmd.digest, id, result);
  return { snapshot: result, current: await bundle(req, tx, result) };
}
export async function transfer(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  body: z.infer<typeof Reserve> | z.infer<typeof Cancel>,
  cancel = false,
) {
  const { ctx, row } = await scoped(req, tx, id, 'Manage evacuation');
  const cmd = await replay(req, tx, ctx.user.id, body.client_uuid, { id, cancel, ...body }, id);
  if (cmd.prior) return { snapshot: cmd.prior.result as EvacuationRow, current: await bundle(req, tx, row) };
  assertVersion('evacuation_families', row, body.expected_version);
  const ids = 'member_ids' in body ? body.member_ids : (row.state.transfers.find((t) => t.id === body.transfer_id)?.member_ids ?? []);
  const source = await fingerprint(tx, row, ids);
  const transition =
    'member_ids' in body
      ? reserveTransfer(row.state, body.transfer_id, row.family_id, body.member_ids, body.destination)
      : moveTransfer(row.state, body.transfer_id, 'cancel');
  const result = await applyTransition(
    req,
    tx,
    row,
    ctx,
    transition,
    body.centre_versions,
    source.needs_revision,
    cancel ? 'transfer_cancel' : 'transfer_reserve',
  );
  await remember(tx, ctx.user.id, body.client_uuid, cmd.digest, id, result);
  return { snapshot: result, current: await bundle(req, tx, result) };
}
export async function assistance(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof AssistanceInput>) {
  const { ctx, row } = await scoped(req, tx, id, 'Record evacuee assistance');
  if (body.fields.private_note) assertCan(ctx.person, 'sakuna', item, 'View evacuee needs');
  const cmd = await replay(req, tx, ctx.user.id, body.client_uuid, body, id);
  if (cmd.prior) return Assistance.parse(cmd.prior.result);
  assertVersion('evacuation_families', row, body.expected_version);
  if (Date.parse(body.fields.occurred_at) > now(req).getTime())
    throw new AppError(400, 'EVAC_FUTURE_ASSISTANCE', 'Performed assistance cannot be future dated');
  bound(await tx.repo(C.evacuationAssistance).count({ aggregate_id: id }), 499);
  const result = await tx.repo(C.evacuationAssistance).insert({
    ...body.fields,
    aggregate_id: id,
    actor_user_id: ctx.user.id,
    state: 'follow_up_pending',
    completion_source: null,
    relief_dependency: 'unavailable',
  });
  await tx
    .repo(C.evacuationAssistanceHistory)
    .insert({ aggregate_id: id, assistance_id: result.id, snapshot: result, actor_user_id: ctx.user.id });
  const updated = await tx.repo(C.evacuationFamilies).update(id, { state: row.state }, row.version);
  await record(req, tx, updated, ctx, 'assistance_record');
  await remember(tx, ctx.user.id, body.client_uuid, cmd.digest, id, result);
  return result;
}
export async function completeAssistance(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof CompleteInput>) {
  const original = await tx.repo(C.evacuationAssistance).require(id);
  const { ctx, row } = await scoped(req, tx, original.aggregate_id, 'Record evacuee assistance');
  if (original.private_note) assertCan(ctx.person, 'sakuna', item, 'View evacuee needs');
  const cmd = await replay(req, tx, ctx.user.id, body.client_uuid, { id, ...body }, row.id);
  if (cmd.prior) return Assistance.parse(cmd.prior.result);
  assertVersion('evacuation_assistance', original, body.expected_version);
  if (original.state === 'completed') throw new AppError(409, 'EVAC_FOLLOWUP_COMPLETED', 'Follow-up already completed');
  const result = await tx.repo(C.evacuationAssistance).update(id, { state: 'completed', completion_source: body.source }, original.version);
  await tx
    .repo(C.evacuationAssistanceHistory)
    .insert({ aggregate_id: row.id, assistance_id: id, snapshot: result, actor_user_id: ctx.user.id });
  const updated = await tx.repo(C.evacuationFamilies).update(row.id, { state: row.state }, row.version);
  await record(req, tx, updated, ctx, 'assistance_followup_complete');
  await remember(tx, ctx.user.id, body.client_uuid, cmd.digest, row.id, result);
  return result;
}
async function own(req: FastifyRequest, tx: RepositoryFactory) {
  const who = await requireCitizen(req);
  const account = await tx.repo(C.residentAccounts).require(who.account.id);
  const user = await tx.repo(C.users).require(who.user.id);
  if (account.blocked || user.disabled_at) throw new AppError(403, 'ACCOUNT_BLOCKED', 'Account not currently available');
  const family = await tx.repo(C.families).findOne({ owner_account_id: account.id });
  if (!family) throw new AppError(404, 'NOT_FOUND', 'No family is recorded for your account yet.');
  const identity = await canonicalFamily(tx, family.id);
  const row = await tx.repo(C.evacuationFamilies).findOne({ family_id: family.id });
  if (row && (row.owner_account_id !== account.id || row.owner_user_id !== user.id))
    throw new AppError(404, 'NOT_FOUND', 'No own evacuation record');
  // Somebody whose household was combined into another one (2 Jan 2027) is inside with that family, and asks for help from there.
  const stay = family.combined_into ? await tx.repo(C.evacuationMembers).findOne({ identity_key: `account:${account.id}` }) : null;
  const joined = stay && stay.family_id === family.combined_into ? await tx.repo(C.evacuationFamilies).get(stay.aggregate_id) : null;
  return { ...who, family, identity, row, joined };
}
/** Own assistance remains readable independently of legacy physical-state compatibility. */
export async function ownAssistance(req: FastifyRequest, tx: RepositoryFactory) {
  const { user: authenticated, account, family, identity, row, joined } = await own(req, tx);
  const user = await tx.repo(C.users).require(authenticated.id),
    session = req.auth?.session;
  if (
    user.token_version !== authenticated.token_version ||
    (session && (session.expiresAt <= now(req) || (session.key && (await isSessionRevoked(tx, session.key)))))
  )
    throw new AppError(401, 'SESSION_REVOKED', 'Current own session required');
  if (family.owner_account_id !== account.id || (row && row.household_id !== identity.household_id))
    throw new AppError(404, 'NOT_FOUND', 'No current own evacuation record');
  const records = row ? await tx.repo(C.evacuationAssistance).find({ where: { aggregate_id: row.id }, limit: 501 }) : [];
  if (records.length > 500) throw new AppError(503, 'EVAC_ASSISTANCE_INCOMPLETE', 'Complete own assistance is unavailable');
  return {
    family_id: family.id,
    // Of the other family only that there is a record: what its people were given stays theirs to read.
    version: Math.max(row?.version ?? 0, joined?.version ?? 0),
    assistance: records
      .filter((r) => !!r.citizen_summary.trim())
      .map((r) => ({
        id: r.id,
        kind: r.kind,
        occurred_at: r.occurred_at,
        summary: r.citizen_summary,
        state: r.state,
        relief_dependency: 'unavailable' as const,
      })),
    server_time: now(req).toISOString(),
    freshness: 'server_rechecked' as const,
  };
}
export async function ownBundle(req: FastifyRequest, tx: RepositoryFactory) {
  const { family, identity, row, joined } = await own(req, tx);
  for (const r of [row, joined])
    if (r && (await tx.repo(C.normalArrivalCommands).findOne({ aggregate_id: r.id, kind: 'arrive' })))
      throw new AppError(426, 'EVAC_CLIENT_UPDATE_REQUIRED', 'Normal arrival records require the versioned family arrival view');
  const records = row ? await tx.repo(C.evacuationAssistance).find({ where: { aggregate_id: row.id }, limit: 501 }) : [];
  bound(records.length);
  return {
    family_id: family.id,
    version: Math.max(row?.version ?? 0, joined?.version ?? 0),
    member_states:
      row?.state.stays
        .filter((s) => identity.member_ids.includes(s.member_id))
        .map((s) => ({ member_id: s.member_id, state: s.state, centre_id: s.placement?.centre_id ?? null })) ?? [],
    assistance: records
      .filter((r) => !!r.citizen_summary)
      .map((r) => ({
        id: r.id,
        kind: r.kind,
        occurred_at: r.occurred_at,
        summary: r.citizen_summary,
        state: r.state,
        relief_dependency: 'unavailable' as const,
      })),
    server_time: now(req).toISOString(),
    freshness: 'server_rechecked' as const,
    admission_dependency: req.server.deps.evacuationAuthority.kind,
  };
}
export async function ownHistory(req: FastifyRequest, tx: RepositoryFactory, query: { limit: number; cursor?: string }) {
  const { identity, row } = await own(req, tx);
  if (!row) return { items: [], next_cursor: null };
  if (await tx.repo(C.normalArrivalCommands).findOne({ aggregate_id: row.id, kind: 'arrive' }))
    throw new AppError(426, 'EVAC_CLIENT_UPDATE_REQUIRED', 'Normal arrival records require the versioned family arrival view');
  const page = await tx.repo(C.evacuationHistory).list({
    ...query,
    where: { aggregate_id: row.id },
    in: { action: ['register_identity_only', 'arrive', 'depart', 'receive', 'checkout', 'transfer_reserve', 'transfer_cancel'] },
  });
  return {
    ...page,
    items: page.items.map((h) => ({
      version: h.snapshot.version,
      at: h.created_at,
      member_states: h.snapshot.state.stays
        .filter((s) => identity.member_ids.includes(s.member_id))
        .map((s) => ({ member_id: s.member_id, state: s.state, centre_id: s.placement?.centre_id ?? null })),
    })),
  };
}
/** Own current family and owner are established before paging. Never returns staff fields. */
export async function ownRequests(req: FastifyRequest, tx: RepositoryFactory, query: { limit: number; cursor?: string }) {
  const { user, row, joined } = await own(req, tx);
  const ids = [row, joined].flatMap((r) => (r ? [r.id] : []));
  if (!ids.length) return { items: [], next_cursor: null };
  const page = await tx.repo(C.evacuationRequests).list({ ...query, where: { owner_user_id: user.id }, in: { aggregate_id: ids } });
  return {
    ...page,
    items: page.items.map((r) => ({ id: r.id, version: r.version, request: r.request, state: r.state, created_at: r.created_at })),
  };
}
/** UUID-only reconciliation after private request payload is cleared; no replay or raw command result. */
export async function commandReceipt(req: FastifyRequest, tx: RepositoryFactory, uuid: string, citizen: boolean) {
  const actor = citizen ? await own(req, tx) : { ...(await access(req, tx, 'Record evacuee assistance')), row: null, joined: null };
  const command = await tx.repo(C.evacuationCommands).findOne({ actor_user_id: actor.user.id, client_uuid: uuid });
  const missing = () => new AppError(404, 'NOT_FOUND', 'No recoverable own assistance command');
  if (!command) throw missing();
  let result;
  if (citizen) {
    if (![actor.row?.id, actor.joined?.id].includes(command.aggregate_id)) throw missing();
    const parsed = AssistanceRequest.safeParse(command.result);
    if (!parsed.success || parsed.data.owner_user_id !== actor.user.id || parsed.data.aggregate_id !== command.aggregate_id)
      throw missing();
    result = parsed.data;
  } else {
    const parsed = Assistance.safeParse(command.result);
    if (!parsed.success || parsed.data.aggregate_id !== command.aggregate_id) throw missing();
    await scoped(req, tx, command.aggregate_id, 'Record evacuee assistance');
    result = parsed.data;
  }
  return {
    client_uuid: uuid,
    kind: citizen ? ('assistance_request' as const) : ('assistance' as const),
    result_id: result.id,
    result_version: result.version,
    aggregate_id: command.aggregate_id,
    server_time: now(req).toISOString(),
  };
}
/** Privacy export uses explicit own-family allowlists, never a raw aggregate/draft/command dump. */
export async function safeEvacuationExport(tx: RepositoryFactory, userId: string) {
  const account = await tx.repo(C.residentAccounts).findOne({ user_id: userId });
  const family = account ? await tx.repo(C.families).findOne({ owner_account_id: account.id }) : null;
  const row = family
    ? await tx.repo(C.evacuationFamilies).findOne({ family_id: family.id, owner_user_id: userId, owner_account_id: account!.id })
    : null;
  // Their own requests, also those sent while they were inside with the family that their household was combined into.
  const asked = await tx.repo(C.evacuationRequests).find({ where: { owner_user_id: userId }, limit: 501 });
  bound(asked.length);
  const requests = asked.map((r) => ({ id: r.id, request: r.request, state: r.state, created_at: r.created_at }));
  if (!family || !row) return { current: null, assistance: [], requests };
  const memberIds = [
    family.head_individual_id,
    ...(await tx.repo(C.familyMembers).find({ where: { family_id: family.id, owner_account_id: account!.id } })).map((m) => m.id),
  ];
  const records = await tx.repo(C.evacuationAssistance).find({ where: { aggregate_id: row.id }, limit: 501 });
  bound(records.length);
  return {
    current: {
      family_id: family.id,
      version: row.version,
      member_states: row.state.stays
        .filter((s) => memberIds.includes(s.member_id))
        .map((s) => ({ member_id: s.member_id, state: s.state, centre_id: s.placement?.centre_id ?? null })),
    },
    assistance: records
      .filter((r) => !!r.citizen_summary)
      .map((r) => ({
        id: r.id,
        kind: r.kind,
        occurred_at: r.occurred_at,
        summary: r.citizen_summary,
        state: r.state,
        relief_dependency: r.relief_dependency,
      })),
    requests,
  };
}
export async function requestAssistance(req: FastifyRequest, tx: RepositoryFactory, body: z.infer<typeof RequestInput>) {
  const mine = await own(req, tx);
  const { user } = mine;
  const row = mine.joined ?? mine.row;
  if (!row)
    throw new AppError(409, 'EVAC_REGISTRY_REQUIRED', 'Staff family registry is not yet available; request cannot create admission');
  const cmd = await replay(req, tx, user.id, body.client_uuid, body, row.id);
  if (cmd.prior) return AssistanceRequest.parse(cmd.prior.result);
  const records = await tx.repo(C.evacuationRequests).find({ where: { owner_user_id: user.id }, limit: 501 });
  bound(records.length, 499);
  const recent = records.filter((r) => Date.parse(r.created_at) > now(req).getTime() - 60_000);
  if (recent.length >= 3) throw new AppError(429, 'EVAC_REQUEST_RATE_LIMIT', 'Wait before another assistance request');
  const result = await tx
    .repo(C.evacuationRequests)
    .insert({ aggregate_id: row.id, owner_user_id: user.id, request: body.request, state: 'requested' });
  await remember(tx, user.id, body.client_uuid, cmd.digest, row.id, result);
  return result;
}
