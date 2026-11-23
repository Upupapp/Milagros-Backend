import type { FastifyRequest } from 'fastify';
import { C, type DamageRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { manilaDate, manilaDays } from '../../lib/time.ts';
import { canOpenSub, inScope } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { requireStaff, scopeIn } from '../access/service.ts';
import { permissions as damagePermissions } from '../damage/access.ts';
import { access as reliefAccess } from '../relief/service.ts';
import { stockContext, stockLot } from '../relief/stock.ts';
import { reviewQueue } from '../relief/review.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import {
  ANALYTICS_BOUND,
  ANALYTICS_LIMIT,
  available,
  compareHead,
  comparedBlock,
  denied,
  guarded,
  previousRange,
  testData,
  type Compared,
  type Range,
} from '../overview/envelope.ts';
import { rangeOf } from './analytics.ts';
import { filterBarangay } from './register.ts';
import { canExportOverview } from '../overview/policy.ts';
import { assessmentGroup } from '../preparedness/service.ts';
import { item as REPORTS_ITEM, reportAccess } from '../executive/access.ts';
import { can } from '../access/engine.ts';
import { assertWithin, tooManyRecords } from '../../lib/row-limits.ts';

/**
 * DB-12 (API-DASHBOARDS §1.4): the Sakuna overview's damage, stock and relief counts, each under its own sub. A block
 * the caller cannot read is denied with the reason; stock is always test data (authority test_only, Q-26).
 */
const tooMany = (what: string) =>
  tooManyRecords(ANALYTICS_LIMIT, what, { legacy: ANALYTICS_BOUND, message: `Too many ${what}; narrow the range` });

/** Barangays with a submitted (or since validated) assessment whose latest submission falls in the range. */
export async function damageSummary(req: FastifyRequest, tx: RepositoryFactory, barangay: string | undefined, range: Range) {
  req.staffCtx = undefined;
  const ctx = await damagePermissions(req, tx);
  if (ctx.offices && ctx.offices.length === 0) throw new AppError(403, 'DAMAGE_OFFICE_UNASSIGNED', 'No damage office is assigned to you');
  // QA1-11: scope, office and barangay are in the query, before the bound.
  const rows = await tx.repo(C.damageAssessments).find({
    in: {
      status: ['submitted', 'validated'],
      ...scopeIn<DamageRow>(ctx.person, 'sakuna'),
      ...(barangay ? { barangay: [barangay] } : {}),
      ...(ctx.offices ? { office_id: ctx.offices } : {}),
    } as never,
    limit: ANALYTICS_LIMIT + 1,
  });
  if (rows.length > ANALYTICS_LIMIT) throw tooMany('damage assessments');
  const submits = rows.length
    ? await tx
        .repo(C.damageHistory)
        .project({ in: { assessment_id: rows.map((r) => r.id), action: ['submit'] } }, ['assessment_id', 'recorded_at'])
    : [];
  const last = new Map<string, string>();
  for (const s of submits) if ((last.get(s.assessment_id) ?? '') < s.recorded_at) last.set(s.assessment_id, s.recorded_at);
  const inRange = rows.filter((r) => {
    const t = last.get(r.id);
    if (!t) return false;
    const d = manilaDate(new Date(t));
    return d >= range.from && d <= range.to;
  });
  const by = new Map<string, { barangay_id: string; barangay: string; submitted: number }>();
  for (const r of inRange) {
    const b = by.get(r.barangay_id) ?? { barangay_id: r.barangay_id, barangay: r.barangay, submitted: 0 };
    b.submitted++;
    by.set(r.barangay_id, b);
  }
  const all = await tx.repo(C.barangays).find({});
  return {
    basis: 'latest_submission_recorded_at' as const,
    barangays_assessed: by.size,
    assessments_submitted: inRange.length,
    barangays_in_scope: all.filter((b) => inScope(ctx.person, 'sakuna', b.name) && (!barangay || b.name === barangay)).length,
    by_barangay: [...by.values()].sort((a, b) => a.barangay.localeCompare(b.barangay)),
  };
}

/** The relief office scope; a person holding the View but no relief office reads nothing, so it is denied. */
async function reliefScope(req: FastifyRequest, tx: RepositoryFactory) {
  const ctx = await reliefAccess(req, tx);
  if (ctx.offices && ctx.offices.length === 0) throw new AppError(403, 'RELIEF_OFFICE_UNASSIGNED', 'No relief office is assigned to you');
  return ctx;
}
async function scopedWarehouses(req: FastifyRequest, tx: RepositoryFactory, barangay: string | undefined) {
  await reliefScope(req, tx);
  const context = await stockContext(req, tx);
  const ids = barangay ? new Set((await tx.repo(C.barangays).find({ where: { name: barangay } })).map((b) => b.id)) : null;
  return context.warehouses.filter((w) => !ids || ids.has(w.barangay_id));
}

/** Lots at or below their item's low-stock line, from the same balance the stock pages read. Test stock only (Q-26). */
export async function stockSummary(req: FastifyRequest, tx: RepositoryFactory, barangay: string | undefined) {
  const warehouses = await scopedWarehouses(req, tx, barangay);
  const lots = warehouses.length
    ? await tx.repo(C.reliefLots).find({ in: { warehouse_id: warehouses.map((w) => w.id) }, limit: ANALYTICS_LIMIT + 1 })
    : [];
  if (lots.length > ANALYTICS_LIMIT) throw tooMany('stock lots');
  const low: Array<{
    lot_id: string;
    lot_code: string;
    item_id: string;
    item: string;
    warehouse_id: string;
    warehouse: string;
    available: string | null;
    line: string;
    unit_code: string;
  }> = [];
  let unknown = 0;
  for (const l of lots) {
    const s = await stockLot(req, tx, l.id);
    if (s.balance.low_stock === null) {
      unknown++;
      continue;
    }
    if (!s.balance.low_stock) continue;
    const item = await tx.repo(C.reliefItems).require(l.item_id);
    low.push({
      lot_id: l.id,
      lot_code: l.lot_code,
      item_id: item.id,
      item: item.name,
      warehouse_id: s.warehouse.id,
      warehouse: s.warehouse.name,
      available: s.balance.available,
      line: item.low_buffer,
      unit_code: l.unit_code,
    });
  }
  low.sort((a, b) => a.item.localeCompare(b.item) || a.warehouse.localeCompare(b.warehouse));
  return { authority: 'test_only' as const, lots: lots.length, low_stock_lots: low.length, unknown_lots: unknown, items_low: low };
}

/** Physical relief releases recorded in the range (stock_release movements) in the caller's relief warehouses. */
export async function reliefSummary(req: FastifyRequest, tx: RepositoryFactory, barangay: string | undefined, range: Range) {
  const warehouses = await scopedWarehouses(req, tx, barangay);
  const rows = warehouses.length
    ? await tx.repo(C.reliefStockMovements).project(
        {
          in: { kind: ['stock_release'], warehouse_id: warehouses.map((w) => w.id) },
          range: { field: 'created_at', ...manilaDays(range.from, range.to) },
          limit: ANALYTICS_LIMIT + 1,
        },
        ['warehouse_id', 'recorded_at'],
      )
    : [];
  if (rows.length > ANALYTICS_LIMIT) throw tooMany('relief releases');
  const name = new Map(warehouses.map((w) => [w.id, w.name]));
  const by = new Map<string, number>();
  for (const r of rows) by.set(r.warehouse_id, (by.get(r.warehouse_id) ?? 0) + 1);
  // Pending relief requests: the review queue's own read, so the total equals the queue page. Now, not range-based.
  let pending: number | null = null,
    pendingReason: 'ANALYTICS_LOCAL_LIMIT' | 'NOT_BY_BARANGAY' | null = null;
  if (!barangay) {
    try {
      req.staffCtx = undefined;
      pending = (await reviewQueue(req, tx, { review_status: 'all', limit: 500 })).items.length;
    } catch (e) {
      if (!(e instanceof AppError && [409, 503].includes(e.statusCode))) throw e;
      pendingReason = 'ANALYTICS_LOCAL_LIMIT';
    }
  } else pendingReason = 'NOT_BY_BARANGAY';
  return {
    basis: 'server_recorded_at' as const,
    authority: 'test_only' as const,
    releases_in_range: rows.length,
    pending_review: pending,
    pending_review_reason: pendingReason,
    by_warehouse: [...by]
      .map(([warehouse_id, releases]) => ({ warehouse_id, warehouse: name.get(warehouse_id) ?? '', releases }))
      .sort((a, b) => a.warehouse.localeCompare(b.warehouse)),
  };
}

/**
 * GF-26 (S-s5): barangays with a current preparedness assessment, now: validated and within its assessed-on to
 * expires-on dates (the list group "validated" of GET /staff/barangay-preparedness). A barangay with no record yet
 * counts as unassessed, as the list shows it; nothing is written here.
 */
async function preparednessSummary(req: FastifyRequest, tx: RepositoryFactory, barangay: string | undefined) {
  const { person } = await requireStaff(req);
  const today = manilaDate(req.server.deps.clock.now());
  const names = (await tx.repo(C.barangays).find({ in: scopeIn(person, 'sakuna', { barangay: 'name' }) }))
    .map((b) => b.name)
    .filter((n) => !barangay || n === barangay);
  const rows = names.length ? await tx.repo(C.preparednessAssessments).find({ in: { barangay: names } }) : [];
  const by = { validated: 0, pending: 0, stale: 0, unassessed: 0 };
  const seen = new Set<string>();
  for (const a of rows) {
    seen.add(a.barangay);
    by[assessmentGroup(a, today)]++;
  }
  by.unassessed += names.filter((n) => !seen.has(n)).length;
  return { basis: 'validated_and_current_today' as const, barangays_in_scope: names.length, current: by.validated, by_group: by };
}

/**
 * GF-26 (S-s8): saved situation reports per day of the range, of the reports this person may open (the Reports &
 * executive library's own access check, report by report).
 */
async function situationReports(req: FastifyRequest, tx: RepositoryFactory, range: Range) {
  const rows = await tx
    .repo(C.disasterReports)
    .find({ range: { field: 'created_at', ...manilaDays(range.from, range.to) }, limit: ANALYTICS_LIMIT + 1 });
  assertWithin(rows.length, ANALYTICS_LIMIT, 'records', {
    message: 'Too many saved reports in range; narrow it',
    legacy: { code: 'ANALYTICS_LOCAL_LIMIT', status: 409 },
  });
  const mine: string[] = [];
  for (const r of rows.filter((x) => x.manifest.kind === 'situation')) {
    req.staffCtx = undefined;
    try {
      await reportAccess(req, tx, r.id);
      mine.push(r.created_at);
    } catch (e) {
      if (!(e instanceof AppError && [403, 404].includes(e.statusCode))) throw e;
    }
  }
  req.staffCtx = undefined;
  const days = new Map<string, number>();
  for (let t = Date.parse(`${range.from}T00:00:00Z`); t <= Date.parse(`${range.to}T00:00:00Z`); t += 86_400_000)
    days.set(new Date(t).toISOString().slice(0, 10), 0);
  for (const at of mine) {
    const d = manilaDate(new Date(at));
    if (days.has(d)) days.set(d, days.get(d)! + 1);
  }
  return {
    basis: 'created_at' as const,
    kind: 'situation' as const,
    total: mine.length,
    bucket: 'day' as const,
    points: [...days].map(([start, count]) => ({ start, count })),
  };
}

const SUBS = { damage: 'Damage & needs', relief: 'Relief & logistics' } as const;
export async function sakunaSummary(
  req: FastifyRequest,
  q: { from?: string | undefined; to?: string | undefined; barangay_id?: string | undefined; compare?: 'previous' | undefined },
) {
  const { person } = await requireStaff(req);
  const may = { damage: canOpenSub(person, 'sakuna', subSlug(SUBS.damage)), relief: canOpenSub(person, 'sakuna', subSlug(SUBS.relief)) };
  // BE-27: the summary also carries Barangay preparedness and the saved situation reports, each under its own page, so
  // a holder of either is answered too (the MDRRMO head opens Reports & executive without Damage or Relief); blocks
  // outside their pages read as denied, never 0.
  const other = canOpenSub(person, 'sakuna', subSlug('Barangay preparedness')) || canOpenSub(person, 'sakuna', subSlug(REPORTS_ITEM));
  if (!may.damage && !may.relief && !other)
    throw new AppError(403, 'NO_ACCESS', 'No access to Damage & needs, Relief & logistics, Barangay preparedness or Reports & executive');
  const range = rangeOf(req, q, 'server_recorded_at');
  const { store, clock } = req.server.deps;
  const at = clock.now().toISOString();
  const barangay = await filterBarangay(store, person, q.barangay_id);
  const blocks = async (r: Range) => {
    const damage = may.damage
      ? await guarded(at, async () => available(at, await damageSummary(req, store, barangay, r)))
      : denied<Awaited<ReturnType<typeof damageSummary>>>(at);
    req.staffCtx = undefined;
    const relief = may.relief
      ? await guarded(at, async () => available(at, await reliefSummary(req, store, barangay, r)))
      : denied<Awaited<ReturnType<typeof reliefSummary>>>(at);
    req.staffCtx = undefined;
    return { damage, relief };
  };
  const now = await blocks(range);
  const stock = may.relief
    ? await guarded(at, async () => {
        const d = await stockSummary(req, store, barangay);
        return available(at, d, d.unknown_lots ? ['SOME_LOTS_UNKNOWN'] : []);
      })
    : denied<Awaited<ReturnType<typeof stockSummary>>>(at);
  req.staffCtx = undefined;
  let compare: Compared | null = null;
  if (q.compare === 'previous') {
    const prev = previousRange(range);
    const p = await blocks(prev);
    compare = compareHead(prev, {
      damage: comparedBlock(p.damage, (d) => ({
        barangays_assessed: d.barangays_assessed,
        assessments_submitted: d.assessments_submitted,
      })),
      relief: comparedBlock(p.relief, (d) => ({ releases_in_range: d.releases_in_range })),
    });
  }
  const stockShown = stock.status === 'available' || stock.status === 'partial';
  return {
    contract: 'sakuna-analytics-summary-v1' as const,
    generated_at: at,
    timezone: 'Asia/Manila' as const,
    range,
    filters: { barangay_id: q.barangay_id ?? null },
    can_export: await canExportOverview(store, person, 'sakuna'),
    ...testData(req, stockShown || now.relief.data ? ['TEST_STOCK'] : []),
    compare,
    damage: now.damage,
    stock,
    relief: now.relief,
    // GF-26: S-s5 and S-s8, each under its own page (Barangay preparedness; Reports & executive).
    preparedness: canOpenSub(person, 'sakuna', subSlug('Barangay preparedness'))
      ? await guarded(at, async () => available(at, await preparednessSummary(req, store, barangay)))
      : denied<Awaited<ReturnType<typeof preparednessSummary>>>(at),
    situation_reports:
      canOpenSub(person, 'sakuna', subSlug(REPORTS_ITEM)) && can(person, 'sakuna', REPORTS_ITEM, 'View')
        ? await guarded(at, async () => available(at, await situationReports(req, store, range)))
        : denied<Awaited<ReturnType<typeof situationReports>>>(at),
    not_available: [
      { metric: 'stock_authority', reason: 'Relief stock is test data until the LGU confirms the stock records' },
      { metric: 'people_served', reason: 'Releases are counted per recorded release; people reached per release are not summed here' },
    ],
  };
}
