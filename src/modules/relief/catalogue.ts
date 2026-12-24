import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { CollectionSpec, Patch, RepositoryFactory } from '../../ports/repository.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, changedOnly, markNoChange } from '../audit/no-change.ts';
import { atoms } from './quantity.ts';
import { isDeepStrictEqual } from 'node:util';
import { can } from '../access/engine.ts';
import { assertInScope } from '../access/service.ts';
import { access, office, warehouseReference, provenance, replay, remember, item as reliefItem } from './service.ts';
import type { WarehouseData, ItemData, CycleData, WarehouseRow, ItemRow, CycleRow } from './schemas.ts';
import { assertWithin } from '../../lib/row-limits.ts';
import { liveDefinition } from '../catalog/service.ts';
import { planOnEdit, presentSite } from './plan.ts';
import { pendingDraft } from '../relief-rules/pending.ts';
import { RELEASED_STAGES } from '../relief-intake/stages.ts';

/**
 * Catalogue reference edits (warehouses, items, cycles). Same action and scope as create ("Manage relief catalogue"
 * plus explicit relief office scope), the same validation as create, an exact `expected_version`, a bound
 * `client_uuid` for safe retries and one audit row per real change.
 *
 * Conservative integrity rule, pending an owner/LGU decision (Q-26 stock and warehouses; Q-13 relief rules): once a
 * reference is in use, the fields that existing stock, drafts, coverage or published rules depend on stay fixed.
 * Item: unit, decimal places and office. Warehouse: office. Cycle: office and code. Everything else stays editable.
 */
type Context = Awaited<ReturnType<typeof access>>;
const LIMIT = 500;
const bounded = (n: number) => {
  assertWithin(n, LIMIT, 'relief records', {
    message: 'Narrow the local scope; no silent truncation',
    legacy: { code: 'RELIEF_LOCAL_LIMIT', status: 409 },
  });
};

async function publicationsReferencing(
  tx: RepositoryFactory,
  match: (m: { cycle_id: string; items: ReadonlyArray<{ item_id: string }> }) => boolean,
) {
  const rows = await tx.repo(C.reliefRulePublications).project({ limit: LIMIT + 1 }, ['material']);
  bounded(rows.length);
  return rows.filter((r) => !!r.material?.material && match(r.material.material)).length;
}
/** Kinds of record that reference the row; empty when it is not in use. */
async function itemReferences(tx: RepositoryFactory, id: string) {
  const counts: [string, number][] = [
    ['stock_batches', await tx.repo(C.reliefLots).count({ item_id: id })],
    ['stock_movements', await tx.repo(C.reliefStockMovements).count({ item_id: id })],
    ['relief_requests', await tx.repo(C.reliefRequests).count({ item_id: id })],
    ['coverage_entries', await tx.repo(C.reliefCoverageEntryMembers).count({ item_id: id })],
    ['coverage_claims', await tx.repo(C.reliefCoverageClaimMembers).count({ item_id: id })],
    ['rule_publications', await publicationsReferencing(tx, (m) => m.items.some((i) => i.item_id === id))],
  ];
  return counts.filter(([, n]) => n > 0).map(([k]) => k);
}
async function warehouseReferences(tx: RepositoryFactory, id: string) {
  const acl = await tx.repo(C.reliefAccess).project({ limit: LIMIT + 1 }, ['warehouse_ids']);
  bounded(acl.length);
  const counts: [string, number][] = [
    ['stock_batches', await tx.repo(C.reliefLots).count({ warehouse_id: id })],
    ['stock_movements', await tx.repo(C.reliefStockMovements).count({ warehouse_id: id })],
    ['relief_requests', await tx.repo(C.reliefRequests).count({ warehouse_id: id })],
    ['staff_assignments', acl.filter((a) => a.warehouse_ids.includes(id)).length],
  ];
  return counts.filter(([, n]) => n > 0).map(([k]) => k);
}
async function cycleReferences(tx: RepositoryFactory, id: string) {
  const counts: [string, number][] = [
    ['relief_requests', await tx.repo(C.reliefRequests).count({ cycle_id: id })],
    ['coverage_entries', await tx.repo(C.reliefCoverageEntryMembers).count({ cycle_id: id })],
    ['coverage_claims', await tx.repo(C.reliefCoverageClaimMembers).count({ cycle_id: id })],
    ['rule_publications', await publicationsReferencing(tx, (m) => m.cycle_id === id)],
  ];
  return counts.filter(([, n]) => n > 0).map(([k]) => k);
}

const KINDS = {
  warehouse: { entity: 'relief_warehouse', code: 'RELIEF_WAREHOUSE_IN_USE', locked: ['office_id'], references: warehouseReferences },
  item: { entity: 'relief_item', code: 'RELIEF_ITEM_IN_USE', locked: ['office_id', 'unit_code', 'precision'], references: itemReferences },
  cycle: { entity: 'relief_cycle', code: 'RELIEF_CYCLE_IN_USE', locked: ['office_id', 'code'], references: cycleReferences },
} as const;
type Kind = keyof typeof KINDS;
type Rows = { warehouse: WarehouseRow; item: ItemRow; cycle: CycleRow };
type Data = { warehouse: z.infer<typeof WarehouseData>; item: z.infer<typeof ItemData>; cycle: z.infer<typeof CycleData> };
const COLLECTIONS = { warehouse: C.reliefWarehouses, item: C.reliefItems, cycle: C.reliefCycles };
const repoOf = <K extends Kind>(tx: RepositoryFactory, kind: K) => tx.repo(COLLECTIONS[kind] as unknown as CollectionSpec<Rows[K]>);

/** A warehouse as the API answers it: address and description null when not set (21 Dec 2026). */
export const presentWarehouse = (row: WarehouseRow) => ({ ...row, address: row.address ?? null, description: row.description ?? null });
/** An item as the API answers it: category null when not set (21 Dec 2026). */
export const presentItem = (row: ItemRow) => ({ ...row, category: row.category ?? null });
/**
 * A relief operation as the API answers it (21 Dec 2026). `status` is worked out on every read, never stored:
 * archived when it was archived (22 Dec 2026); closed when it was closed, made inactive or its closing time has passed
 * (relief-rules/holds.ts takes no requests after `closes_at` either); scheduled while `opens_at` is ahead; open otherwise.
 */
export function presentCycle(row: CycleRow, at: string) {
  const t = Date.parse(at),
    // Stage C (21 Dec 2026): a draft reads draft first, unless it was closed (closing a draft puts it away).
    status = row.archived_at
      ? ('archived' as const)
      : row.closed_at
        ? ('closed' as const)
        : row.draft
          ? ('draft' as const)
          : !row.active || Date.parse(row.closes_at) < t
            ? ('closed' as const)
            : Date.parse(row.opens_at) > t
              ? ('scheduled' as const)
              : ('open' as const);
  return {
    ...row,
    barangay_ids: row.barangay_ids ?? [],
    draft: row.draft ?? false,
    sites: (row.sites ?? []).map(presentSite),
    archived_at: row.archived_at ?? null,
    status,
  };
}
/** Archive (22 Dec 2026): an archived operation is not edited or closed, and no rule is saved or published for it. */
function assertNotArchived(row: Pick<CycleRow, 'id' | 'archived_at'>) {
  if (row.archived_at)
    throw new AppError(409, 'RELIEF_OPERATION_ARCHIVED', 'This relief operation is archived. Unarchive it first.', { cycle_id: row.id });
}
/** The barangays an operation serves: each once, and each one a barangay on record. */
export async function servedBarangays(tx: RepositoryFactory, ids: readonly string[] | undefined) {
  if (!ids) return;
  const invalid = (message: string) =>
    new AppError(400, 'VALIDATION_FAILED', message, [{ path: '/data/barangay_ids', message, field: 'barangay_ids' }]);
  if (new Set(ids).size !== ids.length) throw invalid('Choose each barangay once');
  for (const id of ids) if (!(await tx.repo(C.barangays).get(id))) throw invalid(`No barangay "${id}"`);
}
/** Optional fields where null, an empty list and "not set" mean the same, so sending one of them for another is no change. */
const UNSET_ALIKE = ['address', 'description', 'category', 'barangay_ids'];
const unset = (v: unknown) => v === undefined || v === null || (Array.isArray(v) && v.length === 0);

/**
 * Catalogue read of one warehouse. Stock use still needs the explicit warehouse assignment (`warehouse()` in
 * service.ts); a caller with Manage relief catalogue may also read, and edit the catalogue fields of, an unassigned
 * warehouse in one of its own relief offices, so a create whose reply was lost can be confirmed. Never another office.
 */
export async function catalogueWarehouse(tx: RepositoryFactory, ctx: Context, id: string) {
  const row = await tx.repo(C.reliefWarehouses).require(id);
  office(ctx, row.office_id);
  if (ctx.warehouses && !ctx.warehouses.includes(id) && !can(ctx.person, 'sakuna', reliefItem, 'Manage relief catalogue'))
    throw new AppError(403, 'RELIEF_WAREHOUSE_OUT_OF_SCOPE', 'Explicit warehouse assignment required');
  assertInScope(ctx.person, 'sakuna', (await tx.repo(C.barangays).require(row.barangay_id)).name);
  return row;
}
/**
 * Resend of a warehouse create with the same client_uuid (the row id). Identical data answers 200 with the stored
 * record and no audit row; anything else is 409 RELIEF_REFERENCE_EXISTS with the current record to compare against.
 */
export async function resentWarehouse(req: FastifyRequest, tx: RepositoryFactory, ctx: Context, id: string, data: Data['warehouse']) {
  if (!(await tx.repo(C.reliefWarehouses).get(id))) return null;
  const row = await catalogueWarehouse(tx, ctx, id);
  const { id: _i, version: _v, created_at: _c, updated_at: _u, ...stored } = row;
  if (row.version === 1 && isDeepStrictEqual(stored, data)) {
    markNoChange(req);
    return row;
  }
  throw new AppError(
    409,
    'RELIEF_REFERENCE_EXISTS',
    'Reference already exists with different data or a later version; compare with current',
    { current: presentWarehouse(row) },
  );
}
/** Current-row scope: the caller must be able to read the record it edits. */
async function current<K extends Kind>(tx: RepositoryFactory, ctx: Context, kind: K, id: string): Promise<Rows[K]> {
  if (kind === 'warehouse') return (await catalogueWarehouse(tx, ctx, id)) as Rows[K];
  const row = await repoOf(tx, kind).require(id);
  office(ctx, row.office_id);
  return row;
}
/** The same checks as the matching create. */
async function validate<K extends Kind>(req: FastifyRequest, tx: RepositoryFactory, ctx: Context, kind: K, data: Data[K]) {
  if (kind === 'warehouse') {
    await warehouseReference(req, tx, ctx, data as Data['warehouse']);
    return;
  }
  office(ctx, data.office_id);
  await tx.repo(C.offices).require(data.office_id);
  if (kind === 'item') {
    const d = data as Data['item'];
    if (atoms(d.low_buffer, d.precision) < 0n) throw new AppError(422, 'RELIEF_NEGATIVE_BUFFER', 'Buffer cannot be negative');
  }
  if (kind === 'cycle') {
    const d = data as Data['cycle'];
    if (Date.parse(d.opens_at) >= Date.parse(d.closes_at))
      throw new AppError(422, 'RELIEF_CYCLE_WINDOW', 'Cycle closing must follow opening');
    if (d.event_id) await tx.repo(C.damageEvents).require(d.event_id);
    if (d.kind === 'disaster' && !d.event_id)
      throw new AppError(422, 'RELIEF_OPERATION_EVENT_REQUIRED', 'Choose the disaster this relief operation is for');
    await servedBarangays(tx, d.barangay_ids);
  }
  provenance(req, data.provenance);
}

export async function editReference<K extends Kind>(
  req: FastifyRequest,
  tx: RepositoryFactory,
  kind: K,
  id: string,
  body: { client_uuid: string; expected_version: number; data: Data[K] },
): Promise<Rows[K]> {
  const ctx = await access(req, tx, 'Manage relief catalogue'),
    spec = KINDS[kind],
    repo = repoOf(tx, kind);
  const row = await current(tx, ctx, kind, id);
  await validate(req, tx, ctx, kind, body.data);
  const cmd = await replay(req, tx, ctx.user.id, body.client_uuid, body);
  // An exact retry of an applied edit answers with the current record, never a stale-version 409.
  if (cmd.prior) {
    if (cmd.prior.resource_kind !== kind || cmd.prior.resource_id !== id)
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a different action. Start again from the page.');
    markNoChange(req);
    return row;
  }
  assertVersion(spec.entity, row, body.expected_version);
  if (kind === 'cycle') assertNotArchived(row as CycleRow);
  const diff = changedOnly(row as Record<string, unknown>, body.data as Record<string, unknown>);
  for (const k of UNSET_ALIKE) if (k in diff && unset(diff[k]) && unset((row as Record<string, unknown>)[k])) delete diff[k];
  if (kind === 'cycle') await planOnEdit(req, tx, row as CycleRow, body.data as Data['cycle'], diff as Record<string, unknown>);
  if (!Object.keys(diff).length) {
    markNoChange(req);
    await remember(req, tx, ctx.user.id, body.client_uuid, cmd.digest, row, kind);
    return row;
  }
  const locked = spec.locked.filter((f) => f in diff);
  if (locked.length) {
    const refs = await spec.references(tx, id);
    if (refs.length)
      throw new AppError(409, spec.code, `In use: ${locked.join(', ')} cannot change while other records reference this ${kind}`, {
        fields: locked,
        referenced_by: refs,
      });
  }
  if (kind === 'cycle' && ('code' in diff || 'office_id' in diff)) {
    const d = body.data as Data['cycle'];
    const other = await tx.repo(C.reliefCycles).findOne({ office_id: d.office_id, code: d.code });
    if (other && other.id !== id)
      throw new AppError(409, 'RELIEF_CYCLE_CODE_EXISTS', 'Another cycle in this office already uses this code');
  }
  const saved = await repo.update(id, diff as Patch<Rows[K]>, row.version);
  await appendAudit(tx, req, {
    action: `relief.${kind}_reference_edit`,
    entity: spec.entity,
    entity_id: id,
    before: { version: row.version },
    after: { version: saved.version, fields: Object.keys(diff).sort() },
  });
  await remember(req, tx, ctx.user.id, body.client_uuid, cmd.digest, saved, kind);
  return saved;
}

/** Offices the caller holds relief scope for (every office for Super Admin), with names. */
export async function scopedOffices(tx: RepositoryFactory, ctx: Context) {
  if (ctx.offices && !ctx.offices.length) return [];
  const rows = await tx.repo(C.offices).find({ ...(ctx.offices ? { in: { id: ctx.offices } } : {}), limit: LIMIT + 1 });
  bounded(rows.length);
  return rows.map((o) => ({ id: o.id, name: o.name })).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export async function listCycles(
  req: FastifyRequest,
  tx: RepositoryFactory,
  query: {
    office_id?: string | undefined;
    archived?: 'include' | 'exclude' | 'only' | undefined;
    event_id?: string | undefined;
    limit: number;
    cursor?: string | undefined;
  },
) {
  const ctx = await access(req, tx);
  const { office_id, archived = 'include', event_id, ...paging } = query;
  if (office_id) {
    office(ctx, office_id);
    await tx.repo(C.offices).require(office_id);
  }
  // Archive (22 Dec 2026): the filter is part of the query, so the cursor pages over the filtered rows only.
  const scope = !office_id && ctx.offices ? { office_id: ctx.offices } : {},
    unarchived = archived === 'exclude' ? { archived_at: [null, undefined] } : {},
    // Sakuna review (23 Dec 2026): one disaster's operations, or ("none") those linked to no disaster.
    disaster = event_id ? { event_id: event_id === 'none' ? [null] : [event_id] } : {},
    filters = { ...scope, ...unarchived, ...disaster };
  const page = await tx.repo(C.reliefCycles).list({
    ...paging,
    ...(office_id ? { where: { office_id } } : {}),
    ...(Object.keys(filters).length ? { in: filters } : {}),
    ...(archived === 'only' ? { range: { field: 'archived_at' as const, gte: '' } } : {}),
  });
  const at = req.server.deps.clock.now().toISOString();
  return { ...page, items: page.items.map((c) => presentCycle(c, at)), server_time: at };
}

/**
 * Relief plan 4.1 (owner's decisions, 18 Dec 2026): who closing a relief operation affects, counted before it is closed.
 * Approved packs stay valid until their hold ends; requests in review or waiting need another open operation.
 */
/**
 * The programs whose published allowance is for this operation, each with its unfinished allowance draft (S7.11), and
 * the programs being moved into it whose move was not published (`incoming`).
 */
async function operationPrograms(tx: RepositoryFactory, id: string) {
  const heads = await tx.repo(C.reliefRuleHeads).find({ limit: 201 });
  assertWithin(heads.length, 200, 'relief programs', { message: 'Too many relief programs to count here' });
  const label = async (key: string) => {
    const svc = await tx.repo(C.services).findOne({ kind: 'tulong', key }),
      def = svc ? await liveDefinition(tx, svc) : null;
    return def?.name ?? key;
  };
  const programs = [],
    incoming = [];
  for (const h of heads) {
    const inHere = h.active?.material.cycle_id === id,
      pending = inHere || h.draft?.form.cycle_id === id ? await pendingDraft(tx, h) : null;
    if (inHere)
      programs.push({
        key: h.program_key,
        label: await label(h.program_key),
        draft_pending: !!pending,
        draft_cycle_id: pending?.cycle_id ?? null,
      });
    else if (pending?.cycle_id === id)
      incoming.push({ key: h.program_key, label: await label(h.program_key), draft_version: pending.draft_version });
  }
  return { programs, incoming };
}
/** The operation's packs that left the warehouse and are not recorded as received. Read in batches, never cut short. */
async function releasedIn(tx: RepositoryFactory, id: string) {
  const rows = await tx.repo(C.reliefIntakes).project({ in: { stage: [...RELEASED_STAGES] } }, ['id']);
  let n = 0;
  for (let from = 0; from < rows.length; from += 1000) {
    const ids = rows.slice(from, from + 1000).map((r) => r.id);
    const ops = await tx.repo(C.reliefOperations).project({ in: { intake_id: ids } }, ['mapping']);
    n += ops.filter((o) => o.mapping?.cycle.id === id).length;
  }
  return n;
}
export async function closeImpact(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const ctx = await access(req, tx);
  const row = await current(tx, ctx, 'cycle', id);
  const { programs, incoming } = await operationPrograms(tx, id);
  const open = await tx
    .repo(C.reliefIntakes)
    .project({ in: { stage: ['under_review', 'waiting', 'make_up_pending', 'appeal_under_review', 'approved', 'reserved'] }, limit: 501 }, [
      'id',
      'stage',
    ]);
  assertWithin(open.length, 500, 'relief requests', { message: 'Too many open relief requests to count here' });
  const count = { approved: 0, under_review: 0, waiting: 0 };
  for (const r of open) {
    const op = await tx.repo(C.reliefOperations).findOne({ intake_id: r.id });
    if (op?.mapping.cycle.id !== id) continue;
    if (r.stage === 'approved' || r.stage === 'reserved') count.approved++;
    else if (r.stage === 'waiting') count.waiting++;
    else count.under_review++;
  }
  // Sakuna live test (25 Dec 2026): a pack handed over and not recorded as received is still an approved request.
  const released = await releasedIn(tx, id);
  return {
    cycle_id: id,
    open: row.active && !row.closed_at && !row.draft,
    programs,
    incoming,
    ...count,
    approved: count.approved + released,
    released,
    server_time: req.server.deps.clock.now().toISOString(),
  };
}

/** Relief plan 4.1: close a relief operation, with a reason. It takes no new requests; approved packs stay valid. */
export async function closeCycle(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  body: { client_uuid: string; expected_version: number; reason: string },
) {
  const ctx = await access(req, tx, 'Manage relief catalogue');
  const row = await current(tx, ctx, 'cycle', id);
  const cmd = await replay(req, tx, ctx.user.id, body.client_uuid, body);
  if (cmd.prior) {
    if (cmd.prior.resource_kind !== 'cycle' || cmd.prior.resource_id !== id)
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a different action. Start again from the page.');
    markNoChange(req);
    return row;
  }
  assertVersion('relief_cycle', row, body.expected_version);
  assertNotArchived(row);
  if (!row.active || row.closed_at) throw new AppError(409, 'RELIEF_OPERATION_CLOSED', 'This relief operation is already closed');
  // Sakuna live test S7.11 (25 Dec 2026): a program that gives in this operation with an allowance change saved and not
  // published (a move to the next round left half done) would leave families no open operation to ask in once this
  // closes. Finish or undo the change first.
  const unfinished = (await operationPrograms(tx, id)).programs.filter((p) => p.draft_pending);
  if (unfinished.length)
    throw new AppError(
      409,
      'RELIEF_ALLOWANCE_DRAFT_PENDING',
      `${unfinished.map((p) => p.label).join(', ')} ${unfinished.length === 1 ? 'has' : 'have'} an allowance change that was saved but not published. Publish it, or put back the published allowance, before closing this operation.`,
      { programs: unfinished.map((p) => ({ key: p.key, label: p.label, draft_cycle_id: p.draft_cycle_id })) },
    );
  const at = req.server.deps.clock.now().toISOString();
  const saved = await tx
    .repo(C.reliefCycles)
    .update(id, { active: false, closed_at: at, closed_by_user_id: ctx.user.id, close_reason: body.reason }, row.version);
  await appendAudit(tx, req, {
    action: 'relief.cycle_closed',
    entity: 'relief_cycle',
    entity_id: id,
    before: { version: row.version, active: true },
    after: { version: saved.version, active: false, closed_at: at },
  });
  await remember(req, tx, ctx.user.id, body.client_uuid, cmd.digest, saved, 'cycle');
  return saved;
}

/**
 * Archive (22 Dec 2026): put a closed relief operation away from the working lists, or bring it back (unarchive clears
 * `archived_at`, and it reads closed again). Same action and conventions as close. Closed means what close calls
 * already closed: `closed_at` set (a closed draft counts), or made inactive once started. One that reads closed only
 * because `closes_at` has passed is closed first.
 */
export async function archiveCycle(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  body: { client_uuid: string; expected_version: number },
  archive: boolean,
) {
  const ctx = await access(req, tx, 'Manage relief catalogue');
  const row = await current(tx, ctx, 'cycle', id);
  const cmd = await replay(req, tx, ctx.user.id, body.client_uuid, body);
  if (cmd.prior) {
    if (cmd.prior.resource_kind !== 'cycle' || cmd.prior.resource_id !== id)
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a different action. Start again from the page.');
    markNoChange(req);
    return row;
  }
  assertVersion('relief_cycle', row, body.expected_version);
  if (archive) {
    assertNotArchived(row);
    if (!row.closed_at && (row.active || row.draft))
      throw new AppError(409, 'RELIEF_OPERATION_NOT_CLOSED', 'Close this relief operation before archiving it');
  } else if (!row.archived_at) throw new AppError(409, 'RELIEF_OPERATION_NOT_ARCHIVED', 'This relief operation is not archived');
  const at = archive ? req.server.deps.clock.now().toISOString() : null;
  const saved = await tx.repo(C.reliefCycles).update(id, { archived_at: at }, row.version);
  await appendAudit(tx, req, {
    action: archive ? 'relief.cycle_archived' : 'relief.cycle_unarchived',
    entity: 'relief_cycle',
    entity_id: id,
    before: { version: row.version, archived_at: row.archived_at ?? null },
    after: { version: saved.version, archived_at: at },
  });
  await remember(req, tx, ctx.user.id, body.client_uuid, cmd.digest, saved, 'cycle');
  return saved;
}
