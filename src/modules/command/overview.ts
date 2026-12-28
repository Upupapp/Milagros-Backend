import type { FastifyRequest } from 'fastify';
import { C } from '../../data/collections.ts';
import type { RepositoryFactory, Row } from '../../ports/repository.ts';
import { NotFoundError } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { manilaDate } from '../../lib/time.ts';
import { access as readinessAccess } from '../centre-readiness/basis.ts';
import { centres, view } from '../centre-readiness/service.ts';
import { lotsAhead, stockContext, stockLot } from '../relief/stock.ts';
import { atoms, decimal } from '../relief/quantity.ts';
import { access as alertAccess, visibleAdvisories, visibleCommunityIds, snapshotScope } from '../alerts/access.ts';
import { currentProvenance, standing } from '../alerts/audience.ts';
import { filters } from './access.ts';
import type { CentreOverview, StockOverview, AdvisoryOverview, OverviewSource } from './overview-schemas.ts';
import { ReadAhead } from '../../lib/read-ahead.ts';

// A request-local view of the clock: source services share one evaluation cutoff,
// without moving the application clock or changing another request's time.
function atCutoff(req: FastifyRequest, at: string): FastifyRequest {
  const deps = { ...req.server.deps, clock: { now: () => new Date(at) } };
  const server = new Proxy(req.server, { get: (target, key, receiver) => (key === 'deps' ? deps : Reflect.get(target, key, receiver)) });
  return new Proxy(req, { get: (target, key, receiver) => (key === 'server' ? server : Reflect.get(target, key, receiver)) });
}
function times() {
  const updated: string[] = [],
    expires: string[] = [];
  return {
    add: (row: Pick<Row, 'updated_at'> | null | undefined, expiry?: string | null) => {
      if (row) updated.push(row.updated_at);
      if (expiry) expires.push(expiry);
    },
    value: () => ({
      oldest_source_updated_at: updated.length ? updated.slice().sort()[0]! : null,
      newest_source_updated_at: updated.length ? updated.slice().sort().at(-1)! : null,
      earliest_source_expires_at: expires.length ? expires.slice().sort()[0]! : null,
    }),
  };
}
const sourceError = (e: unknown): e is AppError => e instanceof AppError && [409, 503].includes(e.statusCode);
async function source<T>(at: string, kind: string, read: () => Promise<{ data: T; reasons: string[] }>): Promise<OverviewSource<T>> {
  try {
    const { data, reasons } = await read();
    return {
      status: reasons.length ? 'partial' : 'available',
      checked_at: at,
      scope: { kind, event_association: 'not_available' },
      complete: !reasons.length,
      reasons: [...new Set(reasons)],
      can_drilldown: true,
      data,
    };
  } catch (e) {
    if (e instanceof NotFoundError)
      return {
        status: 'unavailable',
        checked_at: at,
        scope: { kind, event_association: 'not_available' },
        complete: false,
        reasons: ['SOURCE_REFERENCE_UNAVAILABLE'],
        can_drilldown: true,
        data: null,
      };
    if (e instanceof AppError && e.statusCode === 403)
      return { status: 'denied', checked_at: at, scope: null, complete: false, reasons: [e.code], can_drilldown: false, data: null };
    if (sourceError(e))
      return {
        status: 'unavailable',
        checked_at: at,
        scope: { kind, event_association: 'not_available' },
        complete: false,
        reasons: [e.code],
        can_drilldown: true,
        data: null,
      };
    throw e;
  }
}
async function centreData(req: FastifyRequest, tx: RepositoryFactory) {
  await readinessAccess(req, tx, 'View readiness private');
  // LGU-wide staff read every managed center, as on the Evacuation centers page (owner, 1 Dec 2026); others the assigned.
  const list = await centres(req, tx, { limit: 500 }, true),
    stamp = times(),
    reasons: string[] = [];
  const data: CentreOverview = {
    assigned_centres: list.items.length,
    evaluated_centres: 0,
    current_approved_centres: 0,
    reported_open_centres: 0,
    comparable_centres: 0,
    unknown_centres: 0,
    recorded_present_people: null,
    recorded_reserved_people: null,
    approved_capacity_people: null,
    capacity_residual_people: null,
    excluded: [],
    source_times: stamp.value(),
  };
  for (const c of list.items) {
    try {
      const v = await view(req, tx, c.id),
        row = await tx.repo(C.evacuationCentres).require(c.id);
      data.evaluated_centres++;
      stamp.add(row);
      stamp.add(v.declaration, v.in_force?.expires ?? v.declaration?.material?.expires);
      stamp.add(v.counter);
      stamp.add(v.assignment);
      if (v.basis) stamp.add(await tx.repo(C.centreConfigurations).require(v.basis.configuration_id));
      if (row.profile_state?.profile.reported_status === 'Open') data.reported_open_centres++;
      if (v.basis) for (const e of v.basis.evidence) if (e.expires) stamp.add(null, e.expires);
      // The approval in force: a newer version that waits doesn't count yet.
      const limit = v.in_force?.centre_limit,
        counts = v.counter?.counts;
      if (v.applicability.available && limit != null && counts) {
        const residual = limit - counts.present - counts.reserved;
        if (residual < 0) throw new AppError(503, 'OVERVIEW_CAPACITY_INCONSISTENT', 'Current approved capacity/counter mismatch');
        data.current_approved_centres++;
        data.comparable_centres++;
        data.recorded_present_people = (data.recorded_present_people ?? 0) + counts.present;
        data.recorded_reserved_people = (data.recorded_reserved_people ?? 0) + counts.reserved;
        data.approved_capacity_people = (data.approved_capacity_people ?? 0) + limit;
        data.capacity_residual_people = (data.capacity_residual_people ?? 0) + residual;
        if (
          [data.recorded_present_people, data.recorded_reserved_people, data.approved_capacity_people, data.capacity_residual_people].some(
            (n) => !Number.isSafeInteger(n),
          )
        )
          throw new AppError(503, 'OVERVIEW_COUNT_OUT_OF_RANGE', 'Aggregate count exceeds exact safe integer range');
      } else {
        data.unknown_centres++;
        const why = v.applicability.reasons.length ? v.applicability.reasons : ['READINESS_SOURCE_UNAVAILABLE'];
        data.excluded.push({ centre_id: c.id, label: c.name, reasons: why });
        reasons.push(...why);
      }
    } catch (e) {
      if (e instanceof AppError && e.code === 'OVERVIEW_COUNT_OUT_OF_RANGE') throw e;
      if (sourceError(e) || (e instanceof AppError && e.statusCode === 403)) {
        data.unknown_centres++;
        data.excluded.push({ centre_id: c.id, label: c.name, reasons: [e.code] });
        reasons.push(e.code);
      } else throw e;
    }
  }
  data.source_times = stamp.value();
  return { data, reasons };
}
async function stockData(req: FastifyRequest, tx: RepositoryFactory, at: string) {
  req.staffCtx = undefined;
  const context = await stockContext(req, tx),
    stamp = times(),
    reasons: string[] = [];
  // Every batch, whatever their number, with what each one's balance reads read together (edge check, 25 Dec 2026: the
  // whole card was unavailable past 500 batches; OVERVIEW_STOCK_LOCAL_LIMIT, still a valid reason, is no longer given).
  const candidates = await tx.repo(C.reliefLots).find({ in: { warehouse_id: context.warehouses.map((w) => w.id) } });
  const ahead = await lotsAhead(tx, candidates),
    stockReq = ahead.request(req);
  await ahead.byId(
    C.reliefWarehouses,
    context.warehouses.map((w) => w.id),
  );
  const data: StockOverview = {
      scoped_warehouses: context.warehouses.length,
      evaluated_warehouses: 0,
      evaluated_lots: 0,
      groups: [],
      source_times: stamp.value(),
    },
    failed = new Set<string>();
  for (const w of context.warehouses) {
    const row = await ahead.repo(C.reliefWarehouses).require(w.id);
    stamp.add(row, row.provenance.expires_at);
  }
  for (const row of candidates) {
    try {
      const i = await ahead.repo(C.reliefItems).require(row.item_id);
      if (i.unit_code === row.unit_code && i.precision === row.precision) {
        try {
          atoms(i.low_buffer, row.precision);
        } catch (e) {
          if (e instanceof AppError && ['RELIEF_QUANTITY', 'RELIEF_UNIT_PRECISION'].includes(e.code))
            throw new AppError(503, 'RELIEF_THRESHOLD_UNAVAILABLE', 'Current item threshold cannot be interpreted; no default');
          throw e;
        }
      }
      const v = await stockLot(stockReq, ahead, row.id),
        w = await ahead.repo(C.reliefWarehouses).require(row.warehouse_id),
        op = await ahead.repo(C.reliefStockMovements).findOne({ lot_id: row.id, kind: 'stock_opening' });
      stamp.add(row);
      stamp.add(i, i.provenance.expires_at);
      stamp.add(op);
      data.evaluated_lots++;
      const matches = i.unit_code === v.unit.unit_code && i.precision === v.unit.precision;
      const why: string[] = v.receive.reasons.filter((r) => r !== 'ACTION_REQUIRED');
      if (v.expiry_kind === 'unknown') why.push('EXPIRY_UNKNOWN');
      if (!currentProvenance(i.provenance, at) || !currentProvenance(w.provenance, at)) why.push('REFERENCE_SOURCE_EXPIRED');
      if (
        v.opening.state === 'unknown' ||
        v.expiry_kind === 'unknown' ||
        !matches ||
        !currentProvenance(i.provenance, at) ||
        !currentProvenance(w.provenance, at)
      )
        reasons.push(...why);
      let g = data.groups.find(
        (g) => g.warehouse_id === w.id && g.item_id === i.id && g.unit_code === v.unit.unit_code && g.precision === v.unit.precision,
      );
      if (!g) {
        g = {
          warehouse_id: w.id,
          warehouse_label: w.name,
          item_id: i.id,
          item_label: i.name,
          unit_code: v.unit.unit_code,
          precision: v.unit.precision,
          lot_count: 0,
          known_opening_lots: 0,
          unknown_opening_lots: 0,
          on_hand: null,
          reserved: null,
          quarantined: null,
          ledger_unheld: null,
          lots: [],
        };
        data.groups.push(g);
      }
      g.lot_count++;
      if (v.opening.state === 'declared') g.known_opening_lots++;
      else g.unknown_opening_lots++;
      const lot = {
        lot_id: row.id,
        lot_code: v.lot_code,
        opening_known: v.opening.state === 'declared',
        expiry_kind: v.expiry_kind,
        expires_on: v.expires_on,
        expired: v.expiry_kind === 'known' && v.expires_on! < manilaDate(new Date(at)),
        unit_matches_current_item: matches,
        references_active: i.active && w.active,
        low_buffer: matches ? i.low_buffer : null,
        low_stock: v.balance.low_stock,
        reasons: why,
        on_hand: v.balance.on_hand,
        reserved: v.balance.reserved,
        quarantined: v.balance.quarantined,
        ledger_unheld: v.balance.available,
      };
      g.lots.push(lot);
      // Subtotals may exceed one lot's input bound; preserve arbitrary exact atoms.
      for (const key of ['on_hand', 'reserved', 'quarantined', 'ledger_unheld'] as const)
        if (lot[key] !== null) g[key] = decimal(BigInt(g[key]?.replace('.', '') ?? '0') + atoms(lot[key]!, g.precision), g.precision);
    } catch (e) {
      if (sourceError(e)) {
        failed.add(row.warehouse_id);
        reasons.push(e.code);
      } else throw e;
    }
  }
  data.evaluated_warehouses = context.warehouses.filter((w) => !failed.has(w.id)).length;
  data.source_times = stamp.value();
  return { data, reasons };
}
async function advisoryData(req: FastifyRequest, tx: RepositoryFactory, at: string) {
  req.staffCtx = undefined;
  const ctx = await alertAccess(req, tx),
    ids = await visibleCommunityIds(req, tx),
    stamp = times(),
    reasons: string[] = [],
    current = new Set<string>(),
    targeted = new Set<string>(),
    ahead = new ReadAhead(tx);
  // Each community is read once, whatever the number of advisories that name it.
  await ahead.byId(C.alertCommunities, ids);
  for (const id of ids) {
    const c = await ahead.repo(C.alertCommunities).require(id);
    stamp.add(c, c.provenance.expires_at);
    if (c.active && currentProvenance(c.provenance, at)) current.add(id);
  }
  const data: AdvisoryOverview = {
    visible_canonical_communities: ids.length,
    current_canonical_communities: current.size,
    current_published_advisories: 0,
    current_municipality_public_advisories: 0,
    targeted_current_communities: 0,
    untargeted_current_communities: 0,
    unknown_source_communities: ids.length - current.size,
    source_times: stamp.value(),
  };
  if (data.unknown_source_communities) reasons.push('COMMUNITY_SOURCE_UNAVAILABLE_OR_EXPIRED');
  for (const a of await visibleAdvisories(req, tx, { state: 'Published' })) {
    try {
      await snapshotScope(ctx, ahead, a);
      stamp.add(a, a.content.expires_at);
      const result = await standing(tx, a, at);
      if (result.approved) {
        data.current_published_advisories++;
        if (a.content.audience === 'municipality_public') data.current_municipality_public_advisories++;
        else for (const cid of a.content.community_ids) if (current.has(cid)) targeted.add(cid);
      }
    } catch (e) {
      if (sourceError(e)) reasons.push(e.code);
      else throw e;
    }
  }
  data.targeted_current_communities = targeted.size;
  data.untargeted_current_communities = current.size - targeted.size;
  data.source_times = stamp.value();
  return { data, reasons };
}
export async function operationalOverview(original: FastifyRequest, tx: RepositoryFactory, at: string) {
  const req = atCutoff(original, at);
  // Round 2 item 8: counted in the database (one grouped count), so every active case counts; the totals used to be
  // withheld past 5,000 (COMMAND_ACTIVE_LOCAL_LIMIT, still a valid reason for clients, no longer given).
  const byBarangay = await tx.repo(C.commandCases).countBy('barangay_id', {
    in: { ...(await filters(req, tx)), phase: ['received', 'validated', 'dispatched', 'responding', 'closure_review'] },
  });
  const active = Object.values(byBarangay).reduce((n, v) => n + v, 0),
    complete = true;
  // Sequential services deliberately clear/reload their own current staff context.
  const centres = await source(at, 'assigned_visible_readiness_centres', () => centreData(req, tx));
  const stock = await source(at, 'scoped_warehouse_inventory', () => stockData(req, tx, at));
  const advisory_coverage = await source(at, 'visible_canonical_communities', () => advisoryData(req, tx, at));
  return {
    contract: 'command-operational-overview-v1' as const,
    checked_at: at,
    active_incidents: active,
    affected_barangays: Object.keys(byBarangay).length,
    command_counts_complete: complete,
    command_counts_reasons: [] as string[],
    centres,
    stock,
    advisory_coverage,
  };
}
