import { stockRoutes } from './stock-routes.ts';
import { noticeOfficeAccess } from '../staff-notices/service.ts';
import { stockContext, stockLot } from './stock.ts';
import { InventoryContext, LotBalance } from './stock-schemas.ts';
import { reviewRoutes } from './review-routes.ts';
import {
  editReference,
  closeCycle,
  archiveCycle,
  closeImpact,
  listCycles,
  scopedOffices,
  catalogueWarehouse,
  resentWarehouse,
  presentWarehouse,
  presentItem,
  presentCycle,
  servedBarangays,
} from './catalogue.ts';
import { cyclePlan, planOnCreate } from './plan.ts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { C } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import {
  OfficeAccessItem,
  OfficeAccessPaging,
  addsOffice,
  assertNoGrantToDisabled,
  listOfficeAccess,
  scopeTarget,
  officeAccessList,
} from '../access/office-access.ts';
import { requireStaff } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { atoms } from './quantity.ts';
import {
  access,
  office,
  warehouse,
  warehouseReference,
  provenance,
  createRequest,
  editRequest,
  scoped,
  projectStaff,
  createOwn,
  editOwn,
  owned,
  projectOwn,
  own,
  submit,
  reliefAccessTarget,
  remember,
  replay,
} from './service.ts';
import {
  WarehouseView,
  WarehouseData,
  ItemView,
  ItemData,
  CycleView,
  CycleInput,
  CloseCycle,
  ArchiveCycle,
  ArchivedFilter,
  CloseImpact,
  CyclePlan,
  Lot,
  LotInput,
  Request,
  RequestCreate,
  RequestEdit,
  OwnEdit,
  RequestHistory,
  Receipt,
  Own,
  Key,
} from './schemas.ts';

const base = { tags: ['sakuna'], security: [{ bearerAuth: [] }] };
const errors = errorResponses(400, 401, 403, 404, 409, 422, 429, 503);
const params = z.object({ id: z.uuid() });
const paging = z.object({ limit: z.coerce.number().int().min(1).max(50).default(25), cursor: z.string().optional() });
const LotReference = Lot.omit({ on_hand_atoms: true, reserved_atoms: true, quarantined_atoms: true }).extend({
  authority: z.literal('unavailable'),
});
const referenceBody = <T extends z.ZodRawShape>(data: z.ZodObject<T>) => z.object({ client_uuid: z.uuid(), data }).strict();
// Full replacement of the record's data: the client sends back every field it read, with its changes.
const referenceEdit = <T extends z.ZodRawShape>(data: z.ZodObject<T>) =>
  z.object({ client_uuid: z.uuid(), expected_version: z.number().int().nonnegative(), data }).strict();
const OfficeName = z.object({ id: z.uuid(), name: z.string() });

export const reliefRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;
  const now = () => app.deps.clock.now().toISOString();
  await app.register(stockRoutes);
  await app.register(reviewRoutes);
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'private, no-store');
    return payload;
  });
  app.get(
    '/staff/relief-access-targets/:person_id',
    {
      schema: {
        ...base,
        operationId: 'getReliefAccessTarget',
        summary: 'Actual controller discovers target profile UUID and current explicit relief scope without writes',
        params: z.object({ person_id: z.string().min(1).max(120) }),
        response: {
          200: z.object({
            contract: z.literal('S07-RELIEF-ACCESS-1'),
            actor: z.object({ user_id: z.uuid(), person_id: z.string() }),
            target: z.object({ user_id: z.uuid(), person_id: z.string(), profile_id: z.uuid(), disabled: z.boolean() }),
            access: z.object({
              id: z.uuid().nullable(),
              version: z.number().int().nonnegative(),
              office_ids: z.array(z.uuid()),
              warehouse_ids: z.array(z.uuid()),
            }),
            capabilities: z.object({
              assign: z.object({ allowed: z.boolean(), reasons: z.array(z.object({ code: z.string(), detail: z.string() })) }),
            }),
          }),
          ...errors,
        },
      },
    },
    (req) => store.read((tx) => reliefAccessTarget(req, tx, req.params.person_id)),
  );
  app.get(
    '/staff/relief-context',
    {
      schema: {
        ...base,
        operationId: 'getReliefContext',
        summary: 'Explicit relief scope and unavailable operational policy; references are proposals',
        response: {
          200: z.object({
            inventory: InventoryContext,
            office_ids: z.array(z.uuid()).nullable(),
            offices: z.array(OfficeName).meta({
              description: 'Names of the offices the caller holds relief scope for (every office for Super Admin); no other offices',
            }),
            warehouse_ids: z.array(z.uuid()).nullable(),
            policy: z.literal('unavailable'),
            submission: z.literal('unavailable'),
            stock: z.literal('unavailable'),
            centre_dependency: z.literal('unavailable'),
            server_time: z.string(),
          }),
          ...errors,
        },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const ctx = await access(req, tx);
        return {
          inventory: await stockContext(req, tx),
          office_ids: ctx.offices,
          offices: await scopedOffices(tx, ctx),
          warehouse_ids: ctx.warehouses,
          policy: 'unavailable' as const,
          submission: 'unavailable' as const,
          stock: 'unavailable' as const,
          centre_dependency: 'unavailable' as const,
          server_time: app.deps.clock.now().toISOString(),
        };
      }),
  );
  app.get(
    '/staff/relief-access',
    {
      schema: {
        ...base,
        operationId: 'listReliefAccess',
        summary:
          'Actual Super Admin reads current explicit relief office/warehouse scopes with versions, and the office catalog; no writes',
        querystring: OfficeAccessPaging,
        response: { 200: officeAccessList(OfficeAccessItem.extend({ warehouse_ids: z.array(z.uuid()) })), ...errors },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const ctx = await requireStaff(req);
        if (!ctx.actor.superAdmin || ctx.viewingAs) throw new AppError(403, 'SUPER_ADMIN_ONLY', 'Actual Super Admin required');
        return listOfficeAccess(tx, C.reliefAccess, req.query, (r) => ({ warehouse_ids: [...r.warehouse_ids].sort() }));
      }),
  );
  app.put(
    '/staff/relief-access/:id',
    {
      schema: {
        ...base,
        operationId: 'assignReliefScope',
        summary: 'Actual Super Admin assigns explicit relief offices and warehouses; no action grants',
        params,
        body: z
          .object({
            expected_version: z.number().int().nonnegative(),
            office_ids: z.array(z.uuid()).max(100),
            warehouse_ids: z.array(z.uuid()).max(100),
          })
          .strict(),
        response: { 200: z.object({ id: z.uuid(), version: z.number().int() }), ...errors },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const ctx = await access(req, tx);
        if (!ctx.actor.superAdmin || ctx.viewingAs) throw new AppError(403, 'SUPER_ADMIN_ONLY', 'Actual Super Admin required');
        // Never more for a turned-off account; taking scope away stays allowed.
        const profile = await tx.repo(C.staffProfiles).require(req.params.id),
          target = await scopeTarget(tx, profile);
        for (const id of req.body.office_ids) await tx.repo(C.offices).require(id);
        for (const id of req.body.warehouse_ids) {
          const w = await tx.repo(C.reliefWarehouses).require(id);
          if (!req.body.office_ids.includes(w.office_id))
            throw new AppError(422, 'RELIEF_ACCESS_PARENT', 'Warehouse office must be assigned');
        }
        const old = await tx.repo(C.reliefAccess).findOne({ person_id: profile.person_id });
        if (old) assertVersion('relief_access', old, req.body.expected_version);
        else if (req.body.expected_version !== 0) throw new AppError(409, 'VERSION_CONFLICT', 'No existing scope');
        const data = {
          person_id: profile.person_id,
          office_ids: [...new Set(req.body.office_ids)].sort(),
          warehouse_ids: [...new Set(req.body.warehouse_ids)].sort(),
        };
        assertNoGrantToDisabled(
          target,
          addsOffice(old?.office_ids ?? [], data.office_ids) || addsOffice(old?.warehouse_ids ?? [], data.warehouse_ids),
        );
        if (old && isDeepStrictEqual(old.office_ids, data.office_ids) && isDeepStrictEqual(old.warehouse_ids, data.warehouse_ids)) {
          markNoChange(req);
          return { id: old.id, version: old.version };
        }
        const row = old ? await tx.repo(C.reliefAccess).update(old.id, data, old.version) : await tx.repo(C.reliefAccess).insert(data);
        await appendAudit(tx, req, { action: 'relief.assign_scope', entity: 'relief_access', entity_id: row.id, after: data });
        await noticeOfficeAccess(tx, {
          user_id: target.user.id,
          by: { user_id: ctx.user.id, role: ctx.actor.role },
          area: 'Relief & logistics',
          before: old?.office_ids ?? [],
          after: data.office_ids,
          ...(isDeepStrictEqual(old?.warehouse_ids ?? [], data.warehouse_ids) ? {} : { also: `Warehouses: ${data.warehouse_ids.length}.` }),
          key: `relief-offices:${row.id}:${row.version}`,
        });
        return { id: row.id, version: row.version };
      }),
  );
  app.post(
    '/staff/relief-warehouses',
    {
      schema: {
        ...base,
        operationId: 'createReliefWarehouseReference',
        summary:
          'Proposed local warehouse reference; not operational custody approval. Same client_uuid and data again answers the stored record; otherwise 409 RELIEF_REFERENCE_EXISTS with the current record',
        body: referenceBody(WarehouseData),
        response: { 200: WarehouseView, ...errors },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const ctx = await access(req, tx, 'Manage relief catalogue');
        await warehouseReference(req, tx, ctx, req.body.data);
        // Caller-generated reference IDs make retries deterministic without private response snapshots.
        const old = await resentWarehouse(req, tx, ctx, req.body.client_uuid, req.body.data);
        if (old) return presentWarehouse(old);
        const row = await tx.repo(C.reliefWarehouses).insert({ ...req.body.data, id: req.body.client_uuid });
        await appendAudit(tx, req, {
          action: 'relief.warehouse_reference',
          entity: 'relief_warehouse',
          entity_id: row.id,
          after: { version: row.version },
        });
        return presentWarehouse(row);
      }),
  );
  app.get(
    '/staff/relief-warehouses/:id',
    {
      schema: {
        ...base,
        operationId: 'getReliefWarehouseReference',
        summary:
          'Current office, warehouse and barangay scope; Manage relief catalog also reads unassigned warehouses in own relief offices',
        params,
        response: { 200: WarehouseView, ...errors },
      },
    },
    (req) => store.read(async (tx) => presentWarehouse(await catalogueWarehouse(tx, await access(req, tx), req.params.id))),
  );
  app.patch(
    '/staff/relief-warehouses/:id',
    {
      schema: {
        ...base,
        operationId: 'editReliefWarehouseReference',
        summary: 'Edit a proposed warehouse reference; office fixed while stock, drafts or staff assignments use it',
        params,
        body: referenceEdit(WarehouseData),
        response: { 200: WarehouseView, ...errors },
      },
    },
    (req) => store.run(async (tx) => presentWarehouse(await editReference(req, tx, 'warehouse', req.params.id, req.body))),
  );
  app.post(
    '/staff/relief-items',
    {
      schema: {
        ...base,
        operationId: 'createReliefItemReference',
        summary: 'Proposed unit and precision metadata; never accepted stock policy',
        body: referenceBody(ItemData),
        response: { 200: ItemView, ...errors },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const ctx = await access(req, tx, 'Manage relief catalogue');
        office(ctx, req.body.data.office_id);
        await tx.repo(C.offices).require(req.body.data.office_id);
        if (atoms(req.body.data.low_buffer, req.body.data.precision) < 0n)
          throw new AppError(422, 'RELIEF_NEGATIVE_BUFFER', 'Buffer cannot be negative');
        provenance(req, req.body.data.provenance);
        const row = await tx.repo(C.reliefItems).insert({ ...req.body.data, id: req.body.client_uuid });
        await appendAudit(tx, req, {
          action: 'relief.item_reference',
          entity: 'relief_item',
          entity_id: row.id,
          after: { version: row.version },
        });
        return presentItem(row);
      }),
  );
  app.get(
    '/staff/relief-items/:id',
    {
      schema: {
        ...base,
        operationId: 'getReliefItemReference',
        summary: 'Current explicit office scope; precision is proposed only',
        params,
        response: { 200: ItemView, ...errors },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const ctx = await access(req, tx);
        const row = await tx.repo(C.reliefItems).require(req.params.id);
        office(ctx, row.office_id);
        return presentItem(row);
      }),
  );
  app.patch(
    '/staff/relief-items/:id',
    {
      schema: {
        ...base,
        operationId: 'editReliefItemReference',
        summary: 'Edit a proposed item reference; unit, decimal places and office fixed once stock batches or other records use it',
        params,
        body: referenceEdit(ItemData),
        response: { 200: ItemView, ...errors },
      },
    },
    (req) => store.run(async (tx) => presentItem(await editReference(req, tx, 'item', req.params.id, req.body))),
  );
  app.post(
    '/staff/relief-cycles',
    {
      schema: {
        ...base,
        operationId: 'createReliefCycleReference',
        summary:
          'Proposed cycle metadata; no eligibility or exception approval. The same client_uuid and data again from the same person answers with the ' +
          'cycle it made, as it is now; other data is 409 IDEMPOTENCY_CONFLICT',
        body: referenceBody(CycleInput),
        response: { 200: CycleView, ...errors },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const ctx = await access(req, tx, 'Manage relief catalogue');
        office(ctx, req.body.data.office_id);
        // Edge test X3 (25 Dec 2026): Start pressed again after a lost answer gets the operation it made, not a second one.
        const cmd = await replay(req, tx, ctx.user.id, req.body.client_uuid, req.body);
        if (cmd.prior) {
          const made = await tx.repo(C.reliefCycles).require(cmd.prior.resource_id);
          office(ctx, made.office_id);
          markNoChange(req);
          return presentCycle(made, now());
        }
        await tx.repo(C.offices).require(req.body.data.office_id);
        if (Date.parse(req.body.data.opens_at) >= Date.parse(req.body.data.closes_at))
          throw new AppError(422, 'RELIEF_CYCLE_WINDOW', 'Cycle closing must follow opening');
        provenance(req, req.body.data.provenance);
        if (req.body.data.event_id) await tx.repo(C.damageEvents).require(req.body.data.event_id);
        if (req.body.data.kind === 'disaster' && !req.body.data.event_id)
          throw new AppError(422, 'RELIEF_OPERATION_EVENT_REQUIRED', 'Choose the disaster this relief operation is for');
        await servedBarangays(tx, req.body.data.barangay_ids);
        const { status: _status, archived_at: _archived, ...data } = req.body.data;
        const row = await tx.repo(C.reliefCycles).insert({ ...(await planOnCreate(req, tx, data)), id: req.body.client_uuid });
        await appendAudit(tx, req, {
          action: 'relief.cycle_reference',
          entity: 'relief_cycle',
          entity_id: row.id,
          after: { version: row.version },
        });
        await remember(req, tx, ctx.user.id, req.body.client_uuid, cmd.digest, row, 'cycle');
        return presentCycle(row, now());
      }),
  );
  app.get(
    '/staff/relief-cycles/:id',
    {
      schema: {
        ...base,
        operationId: 'getReliefCycleReference',
        summary: 'Current explicit office scope; cycle is proposed only',
        params,
        response: { 200: CycleView, ...errors },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const ctx = await access(req, tx);
        const row = await tx.repo(C.reliefCycles).require(req.params.id);
        office(ctx, row.office_id);
        return presentCycle(row, now());
      }),
  );
  app.patch(
    '/staff/relief-cycles/:id',
    {
      schema: {
        ...base,
        operationId: 'editReliefCycleReference',
        summary:
          'Edit a proposed cycle reference; office and code fixed once drafts, coverage or published rules use it. 409 RELIEF_OPERATION_ARCHIVED while archived',
        params,
        body: referenceEdit(CycleInput),
        response: { 200: CycleView, ...errors },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const { status: _status, archived_at: _archived, ...data } = req.body.data;
        return presentCycle(await editReference(req, tx, 'cycle', req.params.id, { ...req.body, data }), now());
      }),
  );
  app.get(
    '/staff/relief-cycles/:id/close-impact',
    {
      schema: {
        ...base,
        operationId: 'getReliefOperationCloseImpact',
        summary:
          'Relief plan 4.1 (owner, 18 Dec 2026): before closing a relief operation, its programs and the requests it affects: approved and not yet received (still valid until their hold ends; released of them already out of the warehouse), under review and waiting',
        params,
        response: { 200: CloseImpact, ...errors },
      },
    },
    (req) => store.read((tx) => closeImpact(req, tx, req.params.id)),
  );
  app.get(
    '/staff/relief-cycles/:id/plan',
    {
      schema: {
        ...base,
        operationId: 'getReliefOperationPlan',
        summary:
          "Relief redesign stage C (21 Dec 2026): the operation's distribution sites against stock now (giveable_now), with the operation's requests from each site's barangay for its item approved and not yet received (approved_waiting; released_waiting of them already out of the warehouse) and received (handed_out, handed_out_quantity). A plan reserves nothing. Bounded: 409 TOO_MANY_RECORDS over 2000 requests",
        params,
        response: { 200: CyclePlan, ...errors },
      },
    },
    (req) => store.read((tx) => cyclePlan(req, tx, req.params.id)),
  );
  app.post(
    '/staff/relief-cycles/:id/close',
    {
      schema: {
        ...base,
        operationId: 'closeReliefOperation',
        summary:
          'Relief plan 4.1 (owner, 18 Dec 2026): close a relief operation with a reason (Manage relief catalogue). It takes no new requests; approved packs stay valid until their hold ends. 409 RELIEF_OPERATION_CLOSED when already closed, RELIEF_OPERATION_ARCHIVED while archived, RELIEF_ALLOWANCE_DRAFT_PENDING while a program giving in it has an allowance change saved and not published (details.programs; S7.11, 25 Dec 2026)',
        params,
        body: CloseCycle,
        response: { 200: CycleView, ...errors },
      },
    },
    (req) => store.run(async (tx) => presentCycle(await closeCycle(req, tx, req.params.id, req.body), now())),
  );
  app.post(
    '/staff/relief-cycles/:id/archive',
    {
      schema: {
        ...base,
        operationId: 'archiveReliefOperation',
        summary:
          'Archive (22 Dec 2026): put a closed relief operation away (Manage relief catalogue); status reads archived. While archived it is not edited or closed and no rule is saved or published for it. 409 RELIEF_OPERATION_NOT_CLOSED when not closed (closed_at, or inactive once started), RELIEF_OPERATION_ARCHIVED when already archived',
        params,
        body: ArchiveCycle,
        response: { 200: CycleView, ...errors },
      },
    },
    (req) => store.run(async (tx) => presentCycle(await archiveCycle(req, tx, req.params.id, req.body, true), now())),
  );
  app.post(
    '/staff/relief-cycles/:id/unarchive',
    {
      schema: {
        ...base,
        operationId: 'unarchiveReliefOperation',
        summary:
          'Archive (22 Dec 2026): bring an archived relief operation back (Manage relief catalogue); archived_at is cleared and it reads closed again. 409 RELIEF_OPERATION_NOT_ARCHIVED when not archived',
        params,
        body: ArchiveCycle,
        response: { 200: CycleView, ...errors },
      },
    },
    (req) => store.run(async (tx) => presentCycle(await archiveCycle(req, tx, req.params.id, req.body, false), now())),
  );
  app.get(
    '/staff/relief-cycles',
    {
      schema: {
        ...base,
        operationId: 'listReliefCycleReferences',
        summary:
          'Cycles in the caller relief offices, optionally one office or one disaster; cursor paged. archived: include (default), exclude or only archived operations',
        querystring: paging.extend({
          office_id: z.uuid().optional(),
          archived: ArchivedFilter.optional(),
          event_id: z
            .union([z.uuid(), z.literal('none')])
            .optional()
            .meta({ description: 'Sakuna review (23 Dec 2026): only operations for this disaster; "none": operations for no disaster' }),
        }),
        response: { 200: z.object({ items: z.array(CycleView), next_cursor: z.string().nullable(), server_time: z.string() }), ...errors },
      },
    },
    (req) => store.read((tx) => listCycles(req, tx, req.query)),
  );
  app.post(
    '/staff/relief-lots',
    {
      schema: {
        ...base,
        operationId: 'createReliefLotReference',
        summary: 'Empty local lot metadata; creates no observed stock or available balance',
        body: z.object({ client_uuid: z.uuid(), data: LotInput }).strict(),
        response: { 200: LotReference, ...errors },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const ctx = await access(req, tx, 'Manage relief catalogue');
        if (ctx.viewingAs) throw new AppError(403, 'RELIEF_ACTUAL_ACTOR_REQUIRED', 'Use the actual staff identity to create a batch');
        const w = await warehouse(tx, ctx, req.body.data.warehouse_id);
        const i = await tx.repo(C.reliefItems).require(req.body.data.item_id);
        office(ctx, i.office_id);
        if (i.office_id !== w.office_id) throw new AppError(409, 'RELIEF_REFERENCE_OFFICE', 'Item belongs to another office');
        if ((req.body.data.expiry_kind === 'known') !== !!req.body.data.expires_on)
          throw new AppError(422, 'RELIEF_EXPIRY_REQUIRED', 'Known expiry requires date; unknown/not applicable must omit it');
        const row = await tx.repo(C.reliefLots).insert({
          ...req.body.data,
          id: req.body.client_uuid,
          unit_code: i.unit_code,
          precision: i.precision,
          on_hand_atoms: '0',
          reserved_atoms: '0',
          quarantined_atoms: '0',
        });
        await appendAudit(tx, req, {
          action: 'relief.lot_reference',
          entity: 'relief_lot',
          entity_id: row.id,
          after: { version: row.version },
        });
        return { ...row, authority: 'unavailable' as const };
      }),
  );
  app.get(
    '/staff/relief-lots/:id',
    {
      schema: {
        ...base,
        operationId: 'getReliefLotReference',
        summary: 'Scoped lot reference recovery; no internal counters or physical stock assertion',
        params,
        response: { 200: LotReference, ...errors },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const ctx = await access(req, tx);
        const row = await tx.repo(C.reliefLots).require(req.params.id);
        await warehouse(tx, ctx, row.warehouse_id);
        office(ctx, (await tx.repo(C.reliefItems).require(row.item_id)).office_id);
        return { ...row, authority: 'unavailable' as const };
      }),
  );
  app.get(
    '/staff/relief-lots/:id/balance',
    {
      schema: {
        ...base,
        operationId: 'getReliefLotAvailability',
        summary: 'Unavailable authority returns null availability, never fabricated zero stock',
        params,
        response: { 200: LotBalance, ...errors },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const ctx = await access(req, tx);
        const row = await tx.repo(C.reliefLots).require(req.params.id);
        await warehouse(tx, ctx, row.warehouse_id);
        office(ctx, (await tx.repo(C.reliefItems).require(row.item_id)).office_id);
        return {
          inventory: await stockLot(req, tx, row.id),
          lot_id: row.id,
          lot_version: row.version,
          warehouse_id: row.warehouse_id,
          item_id: row.item_id,
          unit_code: row.unit_code,
          precision: row.precision,
          expiry_kind: row.expiry_kind,
          expires_on: row.expires_on,
          authority: 'unavailable' as const,
          availability: 'unavailable' as const,
          on_hand: null,
          reserved: null,
          quarantined: null,
          available: null,
          low_stock: null,
          server_time: app.deps.clock.now().toISOString(),
        };
      }),
  );
  app.post(
    '/staff/relief-requests',
    {
      schema: {
        ...base,
        operationId: 'createReliefRequestDraft',
        summary: 'Durable local-reference draft only; UUID receipt is not submission or entitlement',
        body: RequestCreate,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => createRequest(req, tx, req.body)),
  );
  app.patch(
    '/staff/relief-requests/:id',
    {
      schema: {
        ...base,
        operationId: 'editReliefRequestDraft',
        summary: 'Explicit version and UUID; rechecks every historical scope before replay',
        params,
        body: RequestEdit,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => editRequest(req, tx, req.params.id, req.body)),
  );
  app.get(
    '/staff/relief-requests/:id',
    {
      schema: {
        ...base,
        operationId: 'getReliefRequestDraft',
        summary: 'Current and historical recipient scope; private notes require separate field permission',
        params,
        response: { 200: Request, ...errors },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const { ctx, row } = await scoped(req, tx, req.params.id);
        return projectStaff(ctx, row);
      }),
  );
  app.get(
    '/staff/relief-requests/:id/history',
    {
      schema: {
        ...base,
        operationId: 'getReliefRequestHistory',
        summary: 'Historical scope and current private-field permission before cursor pagination',
        params,
        querystring: paging,
        response: { 200: z.object({ items: z.array(RequestHistory), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const { ctx } = await scoped(req, tx, req.params.id);
        const page = await tx.repo(C.reliefHistory).list({ ...req.query, where: { request_id: req.params.id } });
        return { ...page, items: page.items.map((h) => ({ ...h, snapshot: projectStaff(ctx, h.snapshot) })) };
      }),
  );
  app.post(
    '/staff/relief-requests/:id/submit',
    {
      schema: {
        ...base,
        operationId: 'submitReliefRequestUnavailable',
        summary: 'Unavailable operational approval; preserves draft without submission or reservation',
        params,
        body: Key,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => submit(req, tx, req.params.id, req.body)),
  );
  app.post(
    '/citizen/own-relief-drafts',
    {
      schema: {
        ...base,
        operationId: 'saveOwnReliefDraft',
        summary: 'Own family durable server draft only; no remote relief submission or stock claim',
        body: RequestCreate.omit({ private_note: true }),
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => createOwn(req, tx, req.body)),
  );
  app.get(
    '/citizen/own-relief-drafts/:id',
    {
      schema: {
        ...base,
        operationId: 'getOwnReliefDraft',
        summary: 'Current canonical own-family allowlist; no private notes, warehouse balance or other recipients',
        params,
        response: { 200: Own, ...errors },
      },
    },
    (req) => store.read(async (tx) => projectOwn(req, (await owned(req, tx, req.params.id)).row)),
  );
  app.patch(
    '/citizen/own-relief-drafts/:id',
    {
      schema: {
        ...base,
        operationId: 'editOwnReliefDraft',
        summary: 'Own draft quantity, need and resident note; protected references retained server-side; version and UUID required',
        params,
        body: OwnEdit,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => editOwn(req, tx, req.params.id, req.body)),
  );
  app.get(
    '/citizen/own-relief-drafts',
    {
      schema: {
        ...base,
        operationId: 'listOwnReliefDrafts',
        summary: 'Own account drafts only; not operational relief history',
        querystring: paging,
        response: { 200: z.object({ items: z.array(Own), next_cursor: z.string().nullable() }), ...errors },
      },
    },
    (req) =>
      store.read(async (tx) => {
        const who = await own(req, tx);
        const page = await tx
          .repo(C.reliefRequests)
          .list({ ...req.query, where: { owner_user_id: who.user.id, owner_account_id: who.account.id }, in: { phase: ['draft'] } });
        const rows = page.items.filter((r) => r.target.kind === 'family' && r.target.family_id === who.identity.family_id);
        return { ...page, items: rows.map((r) => projectOwn(req, r)) };
      }),
  );
  app.post(
    '/citizen/own-relief-drafts/:id/submit',
    {
      schema: {
        ...base,
        operationId: 'submitOwnReliefUnavailable',
        summary: 'Explicit unavailable dependency; saved draft is not a submitted or approved request',
        params,
        body: Key,
        response: { 200: Receipt, ...errors },
      },
    },
    (req) => store.run((tx) => submit(req, tx, req.params.id, req.body, true)),
  );
};
