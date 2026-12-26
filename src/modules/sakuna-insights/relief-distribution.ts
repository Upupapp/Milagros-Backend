import type { FastifyRequest } from 'fastify';
import { C } from '../../data/collections.ts';
import { manilaDays } from '../../lib/time.ts';
import { inScope } from '../access/engine.ts';
import { requireStaff } from '../access/service.ts';
import { ANALYTICS_BOUND, ANALYTICS_LIMIT, testData } from '../overview/envelope.ts';
import { tooManyRecords } from '../../lib/row-limits.ts';
import { rangeOf } from './analytics.ts';
import { filterBarangay } from './register.ts';
import { releaseLinks, scopedWarehouses, sum } from './summary.ts';

/** How many of the newest releases the report lists. */
const NEWEST_RELEASES = 25;
type Quantity = { quantity: string; precision: number };

/**
 * Relief distribution report (owner, 1 Dec 2026): the physical relief releases recorded in the period (the stock_release
 * movements in the caller's relief warehouses, as the Sakuna overview's relief block counts them), by the barangay each
 * release was authorised for and by item, with the newest releases. The gate is the overview's relief block: Relief &
 * logistics View with a relief office (none: 403 RELIEF_OFFICE_UNASSIGNED), and only barangays in the caller's Sakuna
 * scope are named. `barangay_ids` narrows the report to those barangays (each must be in scope). Families are counted
 * from the relief intake each release served; no family or person is named. Quantities are exact decimal strings.
 */
export async function reliefDistribution(
  req: FastifyRequest,
  q: { from?: string | undefined; to?: string | undefined; barangay_ids?: string | undefined; event_id?: string | undefined },
) {
  const { person } = await requireStaff(req);
  const { store, clock } = req.server.deps;
  const range = rangeOf(req, q, 'server_recorded_at');
  const ids = [...new Set((q.barangay_ids ?? '').split(',').filter(Boolean))];
  const chosen = new Set<string>();
  for (const id of ids) chosen.add((await filterBarangay(store, person, id))!);
  req.staffCtx = undefined;
  const warehouses = await scopedWarehouses(req, store, undefined);
  const read = warehouses.length
    ? await store.repo(C.reliefStockMovements).project(
        {
          in: { kind: ['stock_release'], warehouse_id: warehouses.map((w) => w.id) },
          range: { field: 'created_at', ...manilaDays(range.from, range.to) },
          limit: ANALYTICS_LIMIT + 1,
        },
        ['warehouse_id', 'recorded_at', 'command_uuid', 'actor_user_id', 'item_id', 'quantity', 'unit'],
      )
    : [];
  if (read.length > ANALYTICS_LIMIT)
    throw tooManyRecords(ANALYTICS_LIMIT, 'relief releases', {
      legacy: ANALYTICS_BOUND,
      message: 'Too many relief releases; narrow the range',
    });
  const link = await releaseLinks(store, read);
  const names = new Map((await store.repo(C.barangays).find({})).map((b) => [b.id, b.name]));
  let noBarangay = 0,
    outsideScope = 0;
  const rows: Array<{ r: (typeof read)[number]; barangay_id: string; barangay: string; family_id: string | null }> = [];
  for (const r of read) {
    const l = link(r);
    if (l?.undone) continue;
    // event_id "none": releases whose relief cycle is linked to no disaster.
    if (q.event_id && (l?.event_id ?? null) !== (q.event_id === 'none' ? null : q.event_id)) continue;
    const name = l ? names.get(l.barangay_id) : undefined;
    if (!l || !name) {
      if (!chosen.size) noBarangay++;
      continue;
    }
    if (!inScope(person, 'sakuna', name)) {
      if (!chosen.size) outsideScope++;
      continue;
    }
    if (chosen.size && !chosen.has(name)) continue;
    rows.push({ r, barangay_id: l.barangay_id, barangay: name, family_id: l.family_id });
  }
  const itemIds = [...new Set(rows.map((x) => x.r.item_id))];
  const itemName = new Map(
    (itemIds.length ? await store.repo(C.reliefItems).project({ in: { id: itemIds } }, ['id', 'name']) : []).map((i) => [i.id, i.name]),
  );
  const warehouseName = new Map(warehouses.map((w) => [w.id, w.name]));
  type Group = { item_id: string; unit: string; values: Quantity[]; releases: number; families: Set<string>; barangays: Set<string> };
  const group = (m: Map<string, Group>, x: (typeof rows)[number]) => {
    const k = `${x.r.item_id}:${x.r.unit.unit_code}`;
    const g = m.get(k) ?? {
      item_id: x.r.item_id,
      unit: x.r.unit.unit_code,
      values: [],
      releases: 0,
      families: new Set(),
      barangays: new Set(),
    };
    g.values.push({ quantity: x.r.quantity, precision: x.r.unit.precision });
    g.releases++;
    if (x.family_id) g.families.add(x.family_id);
    g.barangays.add(x.barangay_id);
    m.set(k, g);
  };
  const itemRow = (g: Group) => ({
    item_id: g.item_id,
    item: itemName.get(g.item_id) ?? '',
    unit: g.unit,
    quantity: sum(g.values),
    releases: g.releases,
  });
  const byItem = new Map<string, Group>();
  const byBarangay = new Map<
    string,
    { barangay_id: string; barangay: string; releases: number; families: Set<string>; items: Map<string, Group> }
  >();
  for (const x of rows) {
    group(byItem, x);
    const b = byBarangay.get(x.barangay_id) ?? {
      barangay_id: x.barangay_id,
      barangay: x.barangay,
      releases: 0,
      families: new Set<string>(),
      items: new Map(),
    };
    b.releases++;
    if (x.family_id) b.families.add(x.family_id);
    group(b.items, x);
    byBarangay.set(x.barangay_id, b);
  }
  const order = (a: { item: string; unit: string }, b: { item: string; unit: string }) =>
    a.item.localeCompare(b.item) || a.unit.localeCompare(b.unit);
  const families = new Set(rows.flatMap((x) => (x.family_id ? [x.family_id] : [])));
  return {
    contract: 'sakuna-relief-distribution-v1' as const,
    generated_at: clock.now().toISOString(),
    timezone: 'Asia/Manila' as const,
    range,
    filters: { barangay_ids: ids, event_id: q.event_id ?? null },
    authority: 'test_only' as const,
    ...testData(req, ['TEST_STOCK']),
    totals: {
      releases: rows.length,
      families: families.size,
      releases_without_family: rows.filter((x) => !x.family_id).length,
      barangays: byBarangay.size,
    },
    by_barangay: [...byBarangay.values()]
      .map((b) => ({
        barangay_id: b.barangay_id,
        barangay: b.barangay,
        releases: b.releases,
        families: b.families.size,
        items: [...b.items.values()].map(itemRow).sort(order),
      }))
      .sort((a, b) => b.releases - a.releases || b.families - a.families || a.barangay.localeCompare(b.barangay)),
    by_item: [...byItem.values()].map((g) => ({ ...itemRow(g), families: g.families.size, barangays: g.barangays.size })).sort(order),
    newest: rows
      .sort((a, b) => b.r.recorded_at.localeCompare(a.r.recorded_at) || a.r.command_uuid.localeCompare(b.r.command_uuid))
      .slice(0, NEWEST_RELEASES)
      .map((x) => ({
        recorded_at: x.r.recorded_at,
        barangay: x.barangay,
        item: itemName.get(x.r.item_id) ?? '',
        quantity: x.r.quantity,
        unit: x.r.unit.unit_code,
        warehouse: warehouseName.get(x.r.warehouse_id) ?? '',
      })),
    left_out: { no_barangay_recorded: noBarangay, outside_your_barangays: outsideScope },
    not_available: [
      {
        metric: 'people_served',
        reason: 'Releases are counted per recorded release and family; people reached per release are not recorded',
      },
    ],
  };
}
