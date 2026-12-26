import type { FastifyRequest } from 'fastify';
import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { manilaDate } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { atoms, decimal, positive, sameUnit } from './quantity.ts';
import { access, office } from './service.ts';
import { giveableAtoms } from './stock.ts';
import { APPROVED_STAGES, GIVEN_OUT_STAGES, inStages, RELEASED_STAGES } from '../relief-intake/stages.ts';
import type { CycleData, CycleRow, ItemRow, Site, SiteView } from './schemas.ts';

/**
 * Relief redesign stage C (owner's decisions, 21 Dec 2026): draft operations and the distribution plan.
 *
 * A plan is a list of sites (one item handed out in one barangay, from one warehouse, with a planned quantity). It
 * reserves nothing: stock is held for a family on hand-out day. It is checked against stock when its sites change or
 * when a draft operation is started, so an unrelated edit of an old operation never fails because stock has moved, and
 * it is shown against stock when read.
 */
type SiteInput = z.infer<typeof Site>;
type StoredSite = z.infer<typeof SiteView>;
type Data = z.infer<typeof CycleData>;

/** A site as stored and answered: the optional fields present, null when not set. */
export const presentSite = (s: SiteInput): StoredSite => ({
  ...s,
  starts_at: s.starts_at ?? null,
  ends_at: s.ends_at ?? null,
  note: s.note ?? null,
});

const invalid = (i: number, field: string, siteId: string, message: string) =>
  new AppError(400, 'VALIDATION_FAILED', message, [{ path: `/data/sites/${i}/${field}`, message, field, site_id: siteId }]);

/** `read` for these ids, `size` of them at a time, its answers together: one lookup never names a whole typhoon's requests. */
async function inBatches<R>(ids: readonly string[], size: number, read: (some: string[]) => Promise<R[]>) {
  const all: R[] = [];
  for (let from = 0; from < ids.length; from += size) all.push(...(await read(ids.slice(from, from + size))));
  return all;
}

/** The sites as they will be stored: optional fields null and the quantity at the item's decimal places when it reads. */
async function storedSites(tx: RepositoryFactory, sites: readonly SiteInput[]) {
  const items = new Map<string, ItemRow | null>();
  for (const s of sites) if (!items.has(s.item_id)) items.set(s.item_id, await tx.repo(C.reliefItems).get(s.item_id));
  return sites.map((s) => {
    const item = items.get(s.item_id);
    let planned = s.planned_quantity;
    if (item)
      try {
        planned = decimal(atoms(planned, item.precision), item.precision);
      } catch (e) {
        // Reported with the site's path by checkSites.
        if (!(e instanceof AppError)) throw e;
      }
    return { ...presentSite(s), planned_quantity: planned };
  });
}

/** Requests whose operation and release are looked up at once. */
const REQUESTS_AT_ONCE = 2000;
/**
 * What an operation has approved, put on hold, released and handed out so far, by `barangay:item` of these sites. A request
 * is the operation's when step 2 mapped it to it, and its barangay is the request's own.
 */
async function siteTally(
  tx: RepositoryFactory,
  cycle: Pick<CycleRow, 'id' | 'created_at'>,
  sites: readonly StoredSite[],
  items: ReadonlyMap<string, ItemRow>,
) {
  const tally = new Map<
    string,
    { approved: number; heldAtoms: bigint; released: number; releasedAtoms: bigint; out: number; outAtoms: bigint }
  >();
  if (!sites.length) return tally;
  // Only requests touched since the operation was made can have been mapped to it (and moved on since).
  const rows = await tx.repo(C.reliefIntakes).project(
    {
      in: { barangay_id: [...new Set(sites.map((s) => s.barangay_id))], stage: [...APPROVED_STAGES, ...GIVEN_OUT_STAGES] },
      range: { field: 'updated_at', gte: cycle.created_at },
    },
    ['id', 'stage', 'barangay_id'],
  );
  // Of each request, only which operation and item it was mapped to is kept: a mapping is a whole saved plan.
  const ops = await inBatches(
    rows.map((r) => r.id),
    REQUESTS_AT_ONCE,
    async (some) =>
      (await tx.repo(C.reliefOperations).project({ in: { intake_id: some } }, ['intake_id', 'mapping'])).map((o) => ({
        intake_id: o.intake_id,
        mapping: o.mapping && { cycle: { id: o.mapping.cycle.id }, line: { item: { id: o.mapping.line.item.id } } },
      })),
  );
  const mapped = new Map(ops.filter((o) => o.mapping?.cycle.id === cycle.id).map((o) => [o.intake_id, o.mapping]));
  // Packs that took stock: on hold for a family, or already out of the warehouse.
  const stocked = ['reserved', ...RELEASED_STAGES, ...GIVEN_OUT_STAGES] as const;
  const took = rows.filter((r) => mapped.has(r.id) && inStages(stocked, r.stage)).map((r) => r.id);
  const states = new Map(
    await inBatches(took, REQUESTS_AT_ONCE, async (some) =>
      (await tx.repo(C.reliefPhysicalStates).project({ in: { intake_id: some } }, ['intake_id', 'data'])).map(
        (s) => [s.intake_id, { hold: s.data.reservation, release: s.data.release }] as const,
      ),
    ),
  );
  for (const r of rows) {
    const m = mapped.get(r.id);
    if (!m) continue;
    const key = `${r.barangay_id}:${m.line.item.id}`,
      t = tally.get(key) ?? { approved: 0, heldAtoms: 0n, released: 0, releasedAtoms: 0n, out: 0, outAtoms: 0n },
      item = items.get(m.line.item.id),
      given = inStages(GIVEN_OUT_STAGES, r.stage);
    if (given) t.out++;
    else t.approved++;
    if (r.stage === 'reserved') {
      const hold = states.get(r.id)?.hold;
      if (hold?.state === 'active' && item && sameUnit(hold.lot.unit, item)) t.heldAtoms += atoms(hold.quantity, item.precision);
    } else if (given || inStages(RELEASED_STAGES, r.stage)) {
      if (!given) t.released++;
      const release = states.get(r.id)?.release;
      if (release && item && release.unit.unit_code === item.unit_code && release.unit.precision === item.precision)
        t[given ? 'outAtoms' : 'releasedAtoms'] += atoms(release.quantity, item.precision);
    }
    tally.set(key, t);
  }
  // Packs handed out by list (S9, 27 Dec 2026) have no request behind them: they count for the barangay of the family.
  const lists = new Map((await tx.repo(C.reliefLists).find({ where: { cycle_id: cycle.id } })).map((l) => [l.id, l]));
  if (lists.size)
    for (const h of await tx
      .repo(C.reliefListHandouts)
      .project({ where: { cycle_id: cycle.id, undone_at: null } }, ['list_id', 'barangay_id', 'quantity'])) {
      const list = lists.get(h.list_id)!,
        item = items.get(list.item.id),
        key = `${h.barangay_id}:${list.item.id}`,
        t = tally.get(key) ?? { approved: 0, heldAtoms: 0n, released: 0, releasedAtoms: 0n, out: 0, outAtoms: 0n };
      t.out++;
      if (item && sameUnit(list.unit, item)) t.outAtoms += atoms(h.quantity, item.precision);
      tally.set(key, t);
    }
  return tally;
}

/**
 * The plan's checks. Every site: its own id, one per barangay and item, an end after its start, a barangay on record
 * (and one the operation serves when it names its barangays), an active warehouse and item of the operation's office,
 * and a positive quantity exact for the item. With `stock`, for each warehouse and item the planned total must not be
 * more than the warehouse can give now (giveableAtoms): else 409 RELIEF_SITE_SHORT. For an operation that has `started`,
 * what already left a warehouse for a site, or is on hold there for a family, is taken off first (25 Dec 2026): neither is
 * in the stock free to give any more, and any change of a half-done plan was refused.
 */
async function checkSites(
  req: FastifyRequest,
  tx: RepositoryFactory,
  cycle: { office_id: string; barangay_ids?: readonly string[] | undefined; sites: readonly StoredSite[] },
  stock: boolean,
  started: CycleRow | null = null,
) {
  const ids = new Set<string>(),
    pairs = new Set<string>();
  cycle.sites.forEach((s, i) => {
    if (ids.has(s.id)) throw invalid(i, 'id', s.id, 'Each site needs its own id');
    ids.add(s.id);
    const pair = `${s.barangay_id}:${s.item_id}`;
    if (pairs.has(pair)) throw invalid(i, 'item_id', s.id, 'This barangay already has a site for this item');
    pairs.add(pair);
    if (s.starts_at && s.ends_at && Date.parse(s.ends_at) <= Date.parse(s.starts_at))
      throw invalid(i, 'ends_at', s.id, 'The end must come after the start');
  });
  const served = cycle.barangay_ids?.length ? new Set(cycle.barangay_ids) : null;
  const refused = (code: string, s: StoredSite, field: string, reason: string, message: string) =>
    new AppError(422, code, message, { site_id: s.id, field, [field]: (s as Record<string, unknown>)[field], reason });
  const items = new Map<string, ItemRow>();
  for (const [i, s] of cycle.sites.entries()) {
    if (!(await tx.repo(C.barangays).get(s.barangay_id)))
      throw refused('RELIEF_SITE_BARANGAY', s, 'barangay_id', 'NOT_FOUND', 'No such barangay');
    if (served && !served.has(s.barangay_id))
      throw refused('RELIEF_SITE_BARANGAY', s, 'barangay_id', 'NOT_SERVED', 'This barangay is not one the operation serves');
    const w = await tx.repo(C.reliefWarehouses).get(s.warehouse_id);
    if (!w) throw refused('RELIEF_SITE_WAREHOUSE', s, 'warehouse_id', 'NOT_FOUND', 'No such warehouse');
    if (!w.active) throw refused('RELIEF_SITE_WAREHOUSE', s, 'warehouse_id', 'INACTIVE', 'This warehouse is archived');
    if (w.office_id !== cycle.office_id)
      throw refused(
        'RELIEF_SITE_WAREHOUSE',
        s,
        'warehouse_id',
        'OTHER_OFFICE',
        "This warehouse belongs to another office than the operation's",
      );
    const item = await tx.repo(C.reliefItems).get(s.item_id);
    if (!item) throw refused('RELIEF_SITE_ITEM', s, 'item_id', 'NOT_FOUND', 'No such item');
    if (!item.active) throw refused('RELIEF_SITE_ITEM', s, 'item_id', 'INACTIVE', 'This item is archived');
    if (item.office_id !== cycle.office_id)
      throw refused('RELIEF_SITE_ITEM', s, 'item_id', 'OTHER_OFFICE', "This item belongs to another office than the operation's");
    try {
      positive(atoms(s.planned_quantity, item.precision));
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      throw invalid(i, 'planned_quantity', s.id, `Enter a quantity above zero with at most ${item.precision} decimal places`);
    }
    items.set(item.id, item);
  }
  if (!stock) return;
  const tally = started && (await siteTally(tx, started, cycle.sites, items)),
    planned = new Map<string, { warehouse_id: string; item: ItemRow; atoms: bigint; site_ids: string[] }>();
  for (const s of cycle.sites) {
    const key = `${s.warehouse_id}:${s.item_id}`,
      item = items.get(s.item_id)!,
      p = planned.get(key) ?? { warehouse_id: s.warehouse_id, item, atoms: 0n, site_ids: [] },
      gone = tally?.get(`${s.barangay_id}:${s.item_id}`),
      left = atoms(s.planned_quantity, item.precision) - (gone ? gone.heldAtoms + gone.releasedAtoms + gone.outAtoms : 0n);
    if (left > 0n) p.atoms += left;
    p.site_ids.push(s.id);
    planned.set(key, p);
  }
  const today = manilaDate(req.server.deps.clock.now());
  for (const p of planned.values()) {
    const giveable = await giveableAtoms(tx, p.warehouse_id, p.item, today);
    if (p.atoms > giveable)
      throw new AppError(409, 'RELIEF_SITE_SHORT', 'The plan needs more of this item than the warehouse can give now', {
        warehouse_id: p.warehouse_id,
        item_id: p.item.id,
        planned: decimal(p.atoms, p.item.precision),
        giveable: decimal(giveable, p.item.precision),
        site_ids: p.site_ids,
      });
  }
}

/** A new operation's draft flag and sites as stored (a draft only when true; sites checked, against stock too). */
export async function planOnCreate(req: FastifyRequest, tx: RepositoryFactory, data: Data) {
  const { draft, sites, ...rest } = data;
  const out: Data = { ...rest, ...(draft ? { draft: true } : {}) };
  if (!sites?.length) return out;
  const stored = await storedSites(tx, sites);
  await checkSites(req, tx, { office_id: data.office_id, barangay_ids: data.barangay_ids, sites: stored }, true);
  return { ...out, sites: stored };
}

/**
 * An edit's draft flag and sites (`diff` is the edit's change list, changed in place). Left out, both stay as they
 * were; `draft: false` on an operation that is not a draft is no change. A started operation never goes back to draft
 * (409 RELIEF_OPERATION_NOT_DRAFT). The sites are checked when they change, when the barangays served or the office
 * change, or when the draft is started; the stock only when the sites change or the draft is started, and for a started
 * operation only for what is still to be handed out.
 */
export async function planOnEdit(req: FastifyRequest, tx: RepositoryFactory, row: CycleRow, data: Data, diff: Record<string, unknown>) {
  if ('draft' in diff) {
    if (!!diff.draft === !!row.draft) delete diff.draft;
    else if (diff.draft)
      throw new AppError(409, 'RELIEF_OPERATION_NOT_DRAFT', 'This relief operation has started, so it cannot go back to draft');
  }
  const starting = !!row.draft && diff.draft === false;
  delete diff.sites;
  let sites = (row.sites ?? []).map(presentSite),
    changed = false;
  if (data.sites) {
    const next = await storedSites(tx, data.sites);
    if (!isDeepStrictEqual(next, sites)) {
      diff.sites = next;
      sites = next;
      changed = true;
    }
  }
  if (changed || starting || 'barangay_ids' in diff || 'office_id' in diff)
    await checkSites(
      req,
      tx,
      { office_id: data.office_id, barangay_ids: data.barangay_ids ?? row.barangay_ids, sites },
      changed || starting,
      row.draft ? null : row,
    );
}

/**
 * GET /staff/relief-cycles/{id}/plan: each site against stock now, with this operation's requests from its barangay for
 * its item: approved (until the pack is received) and handed out (received, with the quantity released). Of the approved
 * ones, what needs no more free stock is given apart: the quantity on hold for families, and the packs that already left
 * the warehouse, with their quantity. They are the same groups as the request list. A request is the operation's when
 * step 2 mapped it to it, and its barangay is the request's own. Every such request is counted, however many there are
 * (edge check, 25 Dec 2026), REQUESTS_AT_ONCE looked up at a time.
 */
export async function cyclePlan(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const ctx = await access(req, tx);
  const row = await tx.repo(C.reliefCycles).require(id);
  office(ctx, row.office_id);
  const at = req.server.deps.clock.now(),
    sites = (row.sites ?? []).map(presentSite);
  const items = new Map<string, ItemRow>();
  for (const s of sites) if (!items.has(s.item_id)) items.set(s.item_id, await tx.repo(C.reliefItems).require(s.item_id));
  const tally = await siteTally(tx, row, sites, items);
  const today = manilaDate(at),
    giveable = new Map<string, bigint>();
  const result = [];
  for (const s of sites) {
    const item = items.get(s.item_id)!,
      stockKey = `${s.warehouse_id}:${s.item_id}`;
    if (!giveable.has(stockKey)) giveable.set(stockKey, await giveableAtoms(tx, s.warehouse_id, item, today));
    const t = tally.get(`${s.barangay_id}:${s.item_id}`);
    result.push({
      id: s.id,
      barangay_id: s.barangay_id,
      warehouse_id: s.warehouse_id,
      item_id: s.item_id,
      planned_quantity: s.planned_quantity,
      giveable_now: decimal(giveable.get(stockKey)!, item.precision),
      approved_waiting: t?.approved ?? 0,
      held_quantity: decimal(t?.heldAtoms ?? 0n, item.precision),
      released_waiting: t?.released ?? 0,
      released_waiting_quantity: decimal(t?.releasedAtoms ?? 0n, item.precision),
      handed_out: t?.out ?? 0,
      handed_out_quantity: decimal(t?.outAtoms ?? 0n, item.precision),
      unit_code: item.unit_code,
    });
  }
  return { cycle_id: id, sites: result, server_time: at.toISOString() };
}
