/**
 * Relief by list (S9, decided 26 Dec 2026 on the owner's behalf): in a disaster, families on one approved list get their pack at a
 * counter, without a request in the app and its five steps.
 *
 * - A list belongs to a relief operation of a disaster and to one program's published allowance: the same item, amount and period as a
 *   request. Its families come from the centers (who is inside now), from the approved damage reports, or are added by hand.
 * - Whoever approves relief approves the list once.
 * - A hand-out is one press. It takes the stock out of a batch and is written down as the family's pack of that program
 *   (relief_coverage_claims), which every other check reads: a family that got it by list gets no second one by request, and the
 *   other way round.
 * - A hand-out made by mistake is undone on the same day: the stock goes back and the family is on the list again.
 *
 * No name is kept in a list: names are read from the household records, so a deleted or corrected record needs nothing here.
 */
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C, type ReliefListFamilyRow, type ReliefListHandoutRow, type ReliefListRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { formatDate } from '../../lib/format-date.ts';
import { fullName } from '../../lib/format-name.ts';
import { findWithin, projectWithin } from '../../lib/row-limits.ts';
import { manilaDate } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { can, canOpenSub, inScope } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { assertInScope, scopeList } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { liveDefinition } from '../catalog/service.ts';
import { evacuationFamily, searchFamilies } from '../evacuees/identity.ts';
import { tellNext, type Waits } from '../next-person/people.ts';
import { resolveOfficeLabel } from '../reference/offices.ts';
import { allowanceFor, allowanceText, effectiveAllowance } from '../relief-coverage/allowance.ts';
import { Claim } from '../relief-coverage/schemas.ts';
import { lotNow, lotReasons, lotView } from '../relief-physical/authority.ts';
import { bodyHash } from '../relief-intake/service.ts';
import { operationOpen, publicationHolds } from '../relief-rules/holds.ts';
import { program, reliefDeciders } from '../relief-rules/service.ts';
import { access, office } from '../relief/service.ts';
import { atoms, decimal, sameUnit } from '../relief/quantity.ts';
import { assertOpenFamily, OPEN_HOMES } from '../residents/households.ts';
import { recipientAliases } from '../residents/identity-aliases.ts';
import { activeStaff, notifyStaff } from '../staff-notices/service.ts';
import type * as S from './schemas.ts';

const ITEM = 'Relief & logistics';
/** Families on one list; past it 409 TOO_MANY_RECORDS, with fewer barangays as the way out. */
const MAX = 1000;
/** The families found by the sources, read at once to see whose barangay the person covers. */
const MAX_FOUND = 5000;
type Access = Awaited<ReturnType<typeof access>>;
type Source = z.infer<typeof S.Source>;

const nowOf = (req: FastifyRequest) => req.server.deps.clock.now();
const own = (ctx: Access) => {
  if (ctx.viewingAs) throw new AppError(403, 'ACTUAL_ACTOR_REQUIRED', 'Return to your own account to do this');
};

/** The operation, when lists can be made for it: of a disaster that has not ended, started, and open. */
async function operation(req: FastifyRequest, tx: RepositoryFactory, ctx: Access, id: string) {
  const cycle = await tx.repo(C.reliefCycles).require(id);
  office(ctx, cycle.office_id);
  const event = cycle.event_id ? await tx.repo(C.damageEvents).require(cycle.event_id) : null;
  const why: 'NO_DISASTER' | 'DISASTER_ENDED' | 'OPERATION_NOT_OPEN' | null = !event
    ? 'NO_DISASTER'
    : (event.state ?? 'active') === 'completed'
      ? 'DISASTER_ENDED'
      : !operationOpen(cycle, nowOf(req).toISOString())
        ? 'OPERATION_NOT_OPEN'
        : null;
  return { cycle, event, why };
}
/** The programs whose published allowance names this operation and is counted per family. */
async function programsOf(tx: RepositoryFactory, cycleId: string, officeId: string) {
  const heads = (await tx.repo(C.reliefRuleHeads).find({})).filter((h) => h.active?.material.cycle_id === cycleId),
    out = [];
  for (const h of heads) {
    const pub = h.active!,
      policy = pub.material,
      line = policy.items[0],
      svc = await tx.repo(C.services).findOne({ kind: 'tulong', key: h.program_key });
    if (!svc || svc.published_version === null || svc.status !== 'Published' || policy.coverage.unit !== 'canonical_family') continue;
    const def = await liveDefinition(tx, svc),
      owner = def ? await resolveOfficeLabel(tx, def.office) : null,
      item = await tx.repo(C.reliefItems).get(line.item_id);
    if (!def || owner?.id !== officeId || !item?.active) continue;
    out.push({
      key: h.program_key,
      label: def.name,
      item: { id: item.id, label: item.name },
      unit: line.unit,
      quantity: line.quantity_rule.amount,
      allowance: allowanceText(effectiveAllowance(policy), policy, item.name),
      publication: { id: pub.id, revision: pub.revision, material_hash: pub.material_hash },
      policy,
    });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

/** The people of these families from the household records, in two reads whatever the number. */
async function names(tx: RepositoryFactory, ids: string[]) {
  const families = ids.length ? await findWithin(tx.repo(C.families), { in: { id: ids } }, MAX, 'families') : [],
    heads = ids.length
      ? await findWithin(tx.repo(C.individuals), { in: { id: families.map((f) => f.head_individual_id) } }, MAX, 'family heads')
      : [],
    members = ids.length
      ? await projectWithin(tx.repo(C.familyMembers), { in: { family_id: ids } }, ['family_id'], MAX * 30, 'family members')
      : [];
  const head = new Map(heads.map((h) => [h.id, h])),
    people = new Map<string, number>();
  for (const m of members) people.set(m.family_id, (people.get(m.family_id) ?? 1) + 1);
  return new Map(
    families.map((f) => [
      f.id,
      {
        family: f.family_name,
        head: head.has(f.head_individual_id) ? fullName(head.get(f.head_individual_id)!) : '',
        people: people.get(f.id) ?? 1,
        barangay: f.barangay,
        barangay_id: f.barangay_id,
      },
    ]),
  );
}
/** The list's own hand-outs that stand, by the family's row. */
async function handouts(tx: RepositoryFactory, listId: string) {
  const rows = await findWithin(tx.repo(C.reliefListHandouts), { where: { list_id: listId } }, MAX * 5, 'hand-outs');
  return new Map(rows.filter((h) => !h.undone_at).map((h) => [h.row_id, h]));
}
const rights = (ctx: Access) => ({
  make: can(ctx.person, 'sakuna', ITEM, 'Request relief') || can(ctx.person, 'sakuna', ITEM, 'Approve relief'),
  approve: can(ctx.person, 'sakuna', ITEM, 'Approve relief'),
  hand_out: can(ctx.person, 'sakuna', ITEM, 'Distribute relief'),
});
/** Who works on requests of this program: their own assignments, to it or to every relief program. */
const assignedTo = async (tx: RepositoryFactory, program_key: string) =>
  new Set(
    (await tx.repo(C.reliefIntakeAssignments).find({ where: { active: true } }))
      .filter((a) => a.program_key === null || a.program_key === program_key)
      .map((a) => a.person_id),
  );
/** The buttons of one list. Approving asks for what approving one family's request asks for: the whole town and the program. */
async function rightsOn(tx: RepositoryFactory, ctx: Access, list: ReliefListRow) {
  const r = rights(ctx),
    approve_needs = !r.approve
      ? null
      : !ctx.person.superAdmin && ctx.person.scope !== 'lgu'
        ? ('WHOLE_TOWN' as const)
        : (await assignedTo(tx, list.program_key)).has(ctx.person.id)
          ? null
          : ('ASSIGNMENT' as const);
  return { ...r, approve: r.approve && !approve_needs, approve_needs };
}
function listOut(l: ReliefListRow, families: number, given: number): z.infer<typeof S.List> {
  return {
    id: l.id,
    version: l.version,
    cycle_id: l.cycle_id,
    name: l.name,
    status: l.status,
    program: { key: l.program_key, label: l.program_label },
    item: l.item,
    unit: l.unit,
    quantity: l.quantity,
    allowance: l.allowance,
    sources: l.sources,
    made_by: l.made_by,
    made_at: l.made_at,
    approved_by: l.approved_by,
    approved_at: l.approved_at,
    families,
    given,
  };
}
function handoutOut(h: ReliefListHandoutRow, member: string, today: string, mayUndo: boolean): z.infer<typeof S.Handout> {
  return {
    id: h.id,
    at: h.at,
    by: h.by_name,
    received_by: member,
    warehouse: h.warehouse_label,
    batch: h.lot_label,
    quantity: h.quantity,
    can_undo: mayUndo && manilaDate(new Date(h.at)) === today,
  };
}

export async function lists(req: FastifyRequest, tx: RepositoryFactory, cycleId: string): Promise<z.infer<typeof S.Lists>> {
  const ctx = await access(req, tx),
    op = await operation(req, tx, ctx, cycleId),
    rows = (await tx.repo(C.reliefLists).find({ where: { cycle_id: cycleId } })).filter((l) => l.status !== 'discarded'),
    items = [];
  for (const l of rows.sort((a, b) => b.made_at.localeCompare(a.made_at)))
    items.push(
      listOut(
        l,
        await tx.repo(C.reliefListFamilies).count({ list_id: l.id }),
        await tx.repo(C.reliefListHandouts).count({ list_id: l.id, undone_at: null }),
      ),
    );
  const programs = op.why ? [] : await programsOf(tx, cycleId, op.cycle.office_id),
    served = rows.length
      ? await tx.repo(C.reliefListHandouts).project({ where: { cycle_id: cycleId, undone_at: null } }, ['family_id', 'barangay_id'])
      : [],
    barangays = new Map(served.length ? (await tx.repo(C.barangays).find({})).map((b) => [b.id, b.name]) : []);
  return {
    items,
    can: rights(ctx),
    why_not: op.why ?? (programs.length ? null : 'NO_PROGRAM'),
    served_family_ids: [
      ...new Set(scopeList(ctx.person, 'sakuna', served, (h) => barangays.get(h.barangay_id) ?? '').map((h) => h.family_id)),
    ],
    programs: programs.map(({ publication: _p, policy: _m, ...p }) => (void _p, void _m, p)),
  };
}

/** Who is on the list by its sources: the families inside a center now, and those named in an approved damage report of the disaster. */
async function gather(tx: RepositoryFactory, eventId: string, sources: Source[]) {
  const found = new Map<string, Source>();
  if (sources.includes('centers'))
    for (const id of Object.keys(await tx.repo(C.evacuationMembers).countBy('family_id', { where: { state: 'present' } })))
      found.set(id, 'centers');
  if (sources.includes('damage'))
    for (const r of await tx.repo(C.damageAssessments).find({ where: { event_id: eventId, status: 'validated' } }))
      if (r.validated_revision === r.content_revision) for (const id of r.data.family_ids) if (!found.has(id)) found.set(id, 'damage');
  // A report keeps the family it was written with. The people of one that was combined into another family (2 Jan 2027) are in that
  // one now, so that one stands on the list, once.
  const named = found.size
    ? await projectWithin(tx.repo(C.families), { in: { id: [...found.keys()] } }, ['id', 'combined_into'], MAX_FOUND, 'families')
    : [];
  for (const { id, combined_into: now } of named) {
    if (!now) continue;
    const source = found.get(id)!;
    found.delete(id);
    if (source === 'centers' || !found.has(now)) found.set(now, source);
  }
  return found;
}

export async function make(req: FastifyRequest, tx: RepositoryFactory, cycleId: string, b: z.infer<typeof S.Make>) {
  const ctx = await access(req, tx);
  own(ctx);
  if (!rights(ctx).make) throw new AppError(403, 'MISSING_ACTION', 'Request relief or Approve relief is needed to make a list');
  const before = await tx.repo(C.reliefLists).findOne({ actor_user_id: ctx.user.id, client_uuid: b.client_uuid });
  if (before) {
    if (before.request_hash !== bodyHash(b) || before.cycle_id !== cycleId)
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This was already sent with different details. Start again from the page.');
    markNoChange(req);
    return one(req, tx, before.id);
  }
  const op = await operation(req, tx, ctx, cycleId);
  if (op.why)
    throw new AppError(409, 'RELIEF_LIST_OPERATION', 'A list needs an open relief operation of a disaster that has not ended.', {
      reason: op.why,
    });
  const p = (await programsOf(tx, cycleId, op.cycle.office_id)).find((x) => x.key === b.program_key);
  if (!p)
    throw new AppError(409, 'RELIEF_LIST_PROGRAM', 'This program gives nothing per family in this operation now. Choose another one.');
  const found = await gather(tx, op.event!.id, b.sources),
    // None that was combined into another one (`gather` followed it there).
    known = found.size
      ? await findWithin(tx.repo(C.families), { in: { id: [...found.keys()], ...OPEN_HOMES } }, MAX_FOUND, 'families')
      : [],
    mine = scopeList(ctx.person, 'sakuna', known, (f) => f.barangay).filter(
      (f) => !b.barangay_ids.length || b.barangay_ids.includes(f.barangay_id),
    );
  const { others, waiting } = await waitingOn(tx, cycleId, p.key),
    add = mine.filter((f) => !waiting.has(f.id));
  if (add.length > MAX)
    throw new AppError(409, 'TOO_MANY_RECORDS', `A list holds up to ${MAX} families. Choose fewer barangays and make a second list.`);
  if (!add.length && b.sources.length)
    throw new AppError(
      409,
      'RELIEF_LIST_EMPTY',
      mine.length ? 'All these families are on another list of this program already.' : 'No family was found there. Choose another source.',
      { already_listed: mine.length },
    );
  const at = nowOf(req).toISOString(),
    id = req.server.deps.ids.uuid();
  await tx.repo(C.reliefLists).insert({
    id,
    cycle_id: cycleId,
    event_id: op.event!.id,
    office_id: op.cycle.office_id,
    program_key: p.key,
    program_label: p.label,
    publication: p.publication,
    policy: p.policy,
    allowance: p.allowance,
    item: p.item,
    unit: p.unit,
    quantity: p.quantity,
    name: b.name || `List ${others.length + 1}`,
    sources: b.sources,
    status: 'draft',
    made_by: ctx.person.name,
    made_at: at,
    approved_by: null,
    approved_at: null,
    actor_user_id: ctx.user.id,
    client_uuid: b.client_uuid,
    request_hash: bodyHash(b),
  });
  for (const f of add) await insertFamily(tx, id, f, found.get(f.id)!, '', ctx.person.name, at);
  await appendAudit(tx, req, {
    action: 'relief_list.make',
    entity: 'relief_list',
    entity_id: id,
    after: {
      cycle_id: cycleId,
      program_key: p.key,
      sources: b.sources,
      families: add.length,
      left_out_on_another_list: mine.length - add.length,
    },
  });
  if (add.length) await askForApproval(req, tx, ctx, await tx.repo(C.reliefLists).require(id));
  return one(req, tx, id);
}
/** Who approves this list: whoever approves relief of its program for the whole town. Its maker too, with that right. */
async function listWaits(tx: RepositoryFactory, list: ReliefListRow): Promise<Waits> {
  const decides = await reliefDeciders(tx, list.program_key, list.office_id, ['Approve relief']);
  return {
    waiting: list.status === 'draft',
    needs: { item: ITEM, action: 'Approve relief' },
    may: (p) => decides(p) && (p.superAdmin || p.scope === 'lgu'),
    did: () => false,
  };
}
/** The same for a list somebody has open. */
export const openListWaits = async (req: FastifyRequest, tx: RepositoryFactory, id: string) =>
  listWaits(tx, (await load(req, tx, id)).list);
/**
 * Who hands out from an approved list, as `handOut` asks: the right, the list's office, and a warehouse of their own with a batch that
 * can still be handed out (not expired, enough for one family). A Super Admin needs all three too (28 Dec 2026).
 */
export async function handOutWaits(req: FastifyRequest, tx: RepositoryFactory, id: string): Promise<Waits> {
  const { list } = await load(req, tx, id),
    lots = (await tx.repo(C.reliefLots).find({ where: { item_id: list.item.id } })).filter((l) => BigInt(l.on_hand_atoms) > 0n),
    holding = [...new Set(lots.map((l) => l.warehouse_id))],
    stores = new Map((holding.length ? await tx.repo(C.reliefWarehouses).find({ in: { id: holding } }) : []).map((w) => [w.id, w])),
    ready = new Set<string>(),
    places = new Map((await tx.repo(C.barangays).find({})).map((b) => [b.id, b.name])),
    acl = new Map((await tx.repo(C.reliefAccess).find({})).map((a) => [a.person_id, a]));
  for (const lot of lots) {
    const w = stores.get(lot.warehouse_id);
    if (!w || ready.has(w.id)) continue;
    if (!lotReasons(await lotNow(tx, lot, w, list.unit), list.unit, list.quantity, nowOf(req).toISOString()).length) ready.add(w.id);
  }
  const warehouses = [...ready].map((x) => stores.get(x)!);
  return {
    waiting: list.status === 'approved',
    needs: { item: ITEM, action: 'Distribute relief' },
    may: (p) => {
      const a = acl.get(p.id);
      return (
        !!a?.office_ids.includes(list.office_id) &&
        canOpenSub(p, 'sakuna', subSlug(ITEM)) &&
        ['View', 'Distribute relief'].every((action) => can(p, 'sakuna', ITEM, action)) &&
        warehouses.some(
          (w) =>
            a.warehouse_ids.includes(w.id) && a.office_ids.includes(w.office_id) && inScope(p, 'sakuna', places.get(w.barangay_id) ?? ''),
        )
      );
    },
    did: () => false,
  };
}
/** A draft made by somebody who can't approve it: those who can are told, once per list. */
async function askForApproval(req: FastifyRequest, tx: RepositoryFactory, ctx: Access, list: ReliefListRow) {
  if ((await rightsOn(tx, ctx, list)).approve) return;
  await tellNext(
    tx,
    await listWaits(tx, list),
    { user_id: ctx.user.id },
    {
      category: 'sakuna',
      level: 'warning',
      title: `A relief list waits for approval: ${list.name}`,
      detail: `${list.program_label} · made by ${ctx.person.name}`,
      link: `/sakuna/relief-and-logistics/lists/${list.id}`,
      link_label: 'Open the list',
      key: `relief-list:${list.id}:to-approve`,
    },
  );
}
/**
 * The other lists of the same program in an operation, and the families that still wait for their pack on one of them: a family waits
 * on one list only, or two counters would each expect it. Once it got that pack it may stand on the list of the next hand-out day,
 * and a list that can't give anything any more, because staff stopped or changed its allowance, holds up nobody.
 */
async function waitingOn(tx: RepositoryFactory, cycle_id: string, program_key: string) {
  const others = (await tx.repo(C.reliefLists).find({ where: { cycle_id, program_key } })).filter((l) => l.status !== 'discarded'),
    active = (await tx.repo(C.reliefRuleHeads).findOne({ program_key }))?.active,
    giving = others.filter((l) => publicationHolds(active, l.publication, l.policy)),
    given = new Set(
      others.length
        ? (await tx.repo(C.reliefListHandouts).project({ where: { cycle_id, undone_at: null } }, ['row_id'])).map((h) => h.row_id)
        : [],
    ),
    rows = giving.length
      ? await tx.repo(C.reliefListFamilies).project({ in: { list_id: giving.map((l) => l.id) } }, ['id', 'family_id', 'list_id'])
      : [];
  return { others, waiting: new Map(rows.filter((r) => !given.has(r.id)).map((r) => [r.family_id, r.list_id])) };
}
const insertFamily = (
  tx: RepositoryFactory,
  list_id: string,
  f: { id: string; barangay: string; barangay_id: string },
  source: ReliefListFamilyRow['source'],
  reason: string,
  added_by: string,
  added_at: string,
) =>
  tx
    .repo(C.reliefListFamilies)
    .insert({ list_id, family_id: f.id, barangay: f.barangay, barangay_id: f.barangay_id, source, reason, added_by, added_at });

/** A list of the person's relief office; the families of the barangays they cover. */
async function load(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const ctx = await access(req, tx),
    list = await tx.repo(C.reliefLists).require(id);
  office(ctx, list.office_id);
  return { ctx, list };
}
/** The batches of the list's item in the person's own warehouses, the one that expires first at the top. */
async function batches(req: FastifyRequest, tx: RepositoryFactory, ctx: Access, list: ReliefListRow) {
  const acl = await tx.repo(C.reliefAccess).findOne({ person_id: ctx.person.id }),
    out = [];
  if (!rights(ctx).hand_out || !acl?.warehouse_ids.length) return [];
  for (const lot of await tx.repo(C.reliefLots).find({ where: { item_id: list.item.id }, in: { warehouse_id: acl.warehouse_ids } })) {
    try {
      const v = await lotView(req, tx, lot.id, list.office_id, list.unit),
        reasons = lotReasons(v, list.unit, list.quantity, nowOf(req).toISOString());
      if (BigInt(lot.on_hand_atoms) > 0n || !reasons.length)
        out.push({
          id: lot.id,
          label: v.lot_label,
          warehouse: v.warehouse.label,
          expires_on: v.expires_on,
          available: v.balance?.available ?? null,
          usable: reasons.length === 0,
        });
    } catch (e) {
      // A warehouse of another office or barangay: not this person's to hand out from.
      if (!(e instanceof AppError) || e.statusCode !== 403) throw e;
    }
  }
  return out.sort(
    (a, b) =>
      Number(b.usable) - Number(a.usable) ||
      (a.expires_on ?? '9999').localeCompare(b.expires_on ?? '9999') ||
      a.warehouse.localeCompare(b.warehouse) ||
      a.label.localeCompare(b.label),
  );
}
export async function one(req: FastifyRequest, tx: RepositoryFactory, id: string): Promise<z.infer<typeof S.ListPage>> {
  const { ctx, list } = await load(req, tx, id),
    all = await findWithin(tx.repo(C.reliefListFamilies), { where: { list_id: id } }, MAX * 2, 'families'),
    rows = scopeList(ctx.person, 'sakuna', all, (r) => r.barangay),
    who = await names(
      tx,
      rows.map((r) => r.family_id),
    ),
    given = await handouts(tx, id),
    today = manilaDate(nowOf(req)),
    received = await receivers(
      tx,
      rows.flatMap((r) => given.get(r.id) ?? []),
    ),
    op = await operation(req, tx, ctx, list.cycle_id);
  return {
    list: listOut(list, all.length, given.size),
    can: await rightsOn(tx, ctx, list),
    /** Why nothing can be handed out from it now, or null. */
    stopped: await stopped(req, tx, list, op.cycle),
    batches: await batches(req, tx, ctx, list),
    families: rows
      .map((r) => {
        const n = who.get(r.family_id),
          h = given.get(r.id);
        return {
          id: r.id,
          version: r.version,
          family_id: r.family_id,
          name: n?.family ?? null,
          head: n?.head ?? '',
          people: n?.people ?? 0,
          barangay: r.barangay,
          source: r.source,
          reason: r.reason,
          quantity: quantityFor(list, n?.people ?? 0),
          handout: h ? handoutOut(h, received.get(h.receiver_member_id) ?? '', today, rights(ctx).hand_out) : null,
        };
      })
      .sort((a, b) => a.barangay.localeCompare(b.barangay) || (a.name ?? '~').localeCompare(b.name ?? '~') || a.head.localeCompare(b.head)),
  };
}
/** The names of who took the packs: heads and members of the household records. */
async function receivers(tx: RepositoryFactory, rows: ReliefListHandoutRow[]) {
  const ids = [...new Set(rows.map((h) => h.receiver_member_id))],
    heads = ids.length ? await tx.repo(C.individuals).find({ in: { id: ids } }) : [],
    members = ids.length ? await tx.repo(C.familyMembers).find({ in: { id: ids } }) : [];
  return new Map([...heads.map((h) => [h.id, fullName(h)] as const), ...members.map((m) => [m.id, m.full_name] as const)]);
}
/** The amount for a family: the allowance's, and the large-family extra. */
function quantityFor(list: ReliefListRow, people: number) {
  const large = effectiveAllowance(list.policy).large_family,
    p = list.unit.precision;
  return large && people >= large.min_members ? decimal(atoms(list.quantity, p) + atoms(large.extra_amount, p), p) : list.quantity;
}
async function stopped(
  req: FastifyRequest,
  tx: RepositoryFactory,
  list: ReliefListRow,
  cycle: Awaited<ReturnType<typeof operation>>['cycle'],
) {
  if (list.status !== 'approved') return 'NOT_APPROVED' as const;
  if (!operationOpen(cycle, nowOf(req).toISOString())) return 'OPERATION_NOT_OPEN' as const;
  const svc = await tx.repo(C.services).findOne({ kind: 'tulong', key: list.program_key }),
    head = await tx.repo(C.reliefRuleHeads).findOne({ program_key: list.program_key });
  if (svc?.status !== 'Published') return 'PROGRAM_NOT_PUBLISHED' as const;
  if (!publicationHolds(head?.active, list.publication, list.policy)) return 'RELIEF_STOPPED' as const;
  return null;
}

export async function approve(req: FastifyRequest, tx: RepositoryFactory, id: string, b: z.infer<typeof S.Approve>) {
  const { ctx, list } = await load(req, tx, id);
  own(ctx);
  // The same right as approving one family's request: Approve relief, for this program and its office.
  await program(req, tx, list.program_key, 'relief');
  if (!ctx.person.superAdmin && ctx.person.scope !== 'lgu')
    throw new AppError(403, 'MUNICIPAL_REVIEW_REQUIRED', 'Only staff who cover the whole municipality can approve a list');
  assertVersion('relief_list', list, b.expected_version);
  if (list.status !== 'draft') throw new AppError(409, 'RELIEF_LIST_STATUS', 'This list isn’t waiting for approval any more.');
  const families = await tx.repo(C.reliefListFamilies).count({ list_id: id });
  if (families !== b.families)
    throw new AppError(409, 'RELIEF_LIST_CHANGED', 'The list changed after this page was opened. Read it again, then approve it.', {
      families,
    });
  if (!families) throw new AppError(409, 'RELIEF_LIST_EMPTY', 'There is no family on this list yet.', { already_listed: 0 });
  await tx
    .repo(C.reliefLists)
    .update(id, { status: 'approved', approved_by: ctx.person.name, approved_at: nowOf(req).toISOString() }, list.version);
  await appendAudit(tx, req, { action: 'relief_list.approve', entity: 'relief_list', entity_id: id, after: { families } });
  const counters = await activeStaff(
      tx,
      (p) => !p.superAdmin && can(p, 'sakuna', ITEM, 'View') && can(p, 'sakuna', ITEM, 'Distribute relief'),
    ),
    acl = new Map((await tx.repo(C.reliefAccess).find({})).map((a) => [a.person_id, a]));
  await notifyStaff(
    tx,
    counters.filter((s) => acl.get(s.person.id)?.office_ids.includes(list.office_id) && s.user_id !== ctx.user.id).map((s) => s.user_id),
    {
      category: 'sakuna',
      level: 'info',
      title: `${list.name} is approved: relief can be handed out`,
      detail: `${list.program_label} · ${families} ${families === 1 ? 'family' : 'families'}`,
      link: `/sakuna/relief-and-logistics/lists/${id}`,
      link_label: 'Open the list',
      key: `relief-list:${id}:approved`,
    },
  );
  return one(req, tx, id);
}
/** A list made by mistake: gone from the operation, unless something was handed out from it. */
export async function discard(req: FastifyRequest, tx: RepositoryFactory, id: string, b: z.infer<typeof S.Version>) {
  const { ctx, list } = await load(req, tx, id);
  own(ctx);
  if (!rights(ctx)[list.status === 'approved' ? 'approve' : 'make'])
    throw new AppError(403, 'MISSING_ACTION', 'Approve relief is needed to take away an approved list');
  assertVersion('relief_list', list, b.expected_version);
  if (await tx.repo(C.reliefListHandouts).count({ list_id: id, undone_at: null }))
    throw new AppError(409, 'RELIEF_LIST_USED', 'Relief was handed out from this list, so it stays.');
  await tx.repo(C.reliefLists).update(id, { status: 'discarded' }, list.version);
  await appendAudit(tx, req, { action: 'relief_list.discard', entity: 'relief_list', entity_id: id });
  return lists(req, tx, list.cycle_id);
}
/** One family more, with the reason. On an approved list this is an approval too. */
export async function addFamily(req: FastifyRequest, tx: RepositoryFactory, id: string, b: z.infer<typeof S.AddFamily>) {
  const { ctx, list } = await load(req, tx, id);
  own(ctx);
  if (list.status === 'approved') await program(req, tx, list.program_key, 'relief');
  else if (list.status !== 'draft') throw new AppError(409, 'RELIEF_LIST_STATUS', 'This list was taken away.');
  else if (!rights(ctx).make) throw new AppError(403, 'MISSING_ACTION', 'Request relief or Approve relief is needed to change a list');
  const f = await tx.repo(C.families).require(b.family_id);
  assertInScope(ctx.person, 'sakuna', f.barangay);
  await assertOpenFamily(tx, f);
  const { others, waiting } = await waitingOn(tx, list.cycle_id, list.program_key),
    there = (await tx.repo(C.reliefListFamilies).findOne({ list_id: id, family_id: f.id })) ? id : waiting.get(f.id);
  if (there)
    throw new AppError(409, 'RELIEF_LIST_FAMILY_LISTED', 'This family is on a list of this program already.', {
      list: others.find((l) => l.id === there)!.name,
    });
  if ((await tx.repo(C.reliefListFamilies).count({ list_id: id })) >= MAX)
    throw new AppError(409, 'TOO_MANY_RECORDS', `A list holds up to ${MAX} families. Make a second list.`);
  await insertFamily(tx, id, f, 'hand', b.reason, ctx.person.name, nowOf(req).toISOString());
  if (list.status === 'draft') await askForApproval(req, tx, ctx, list);
  // The number of families is what the approver sees, so the list is a new version of itself.
  await tx.repo(C.reliefLists).update(id, { name: list.name }, list.version);
  await appendAudit(tx, req, {
    action: 'relief_list.add_family',
    entity: 'relief_list',
    entity_id: id,
    after: { family_id: f.id, reason: 'recorded' },
  });
  return one(req, tx, id);
}
export async function removeFamily(req: FastifyRequest, tx: RepositoryFactory, rowId: string, b: z.infer<typeof S.Version>) {
  const row = await tx.repo(C.reliefListFamilies).require(rowId),
    { ctx, list } = await load(req, tx, row.list_id);
  own(ctx);
  assertInScope(ctx.person, 'sakuna', row.barangay);
  if (!rights(ctx)[list.status === 'approved' ? 'approve' : 'make'])
    throw new AppError(403, 'MISSING_ACTION', 'Approve relief is needed to change an approved list');
  assertVersion('relief_list_family', row, b.expected_version);
  if (await tx.repo(C.reliefListHandouts).count({ row_id: rowId, undone_at: null }))
    throw new AppError(409, 'RELIEF_LIST_USED', 'This family got its relief from this list, so it stays.');
  await tx.repo(C.reliefListFamilies).delete(rowId);
  await tx.repo(C.reliefLists).update(list.id, { name: list.name }, list.version);
  await appendAudit(tx, req, {
    action: 'relief_list.remove_family',
    entity: 'relief_list',
    entity_id: list.id,
    after: { family_id: row.family_id },
  });
  return one(req, tx, list.id);
}

/** What a family can get now under the list's allowance, from its whole history, and who may take it. */
async function entitlement(req: FastifyRequest, tx: RepositoryFactory, list: ReliefListRow, familyId: string) {
  const family = await evacuationFamily(tx, familyId),
    aliases = await recipientAliases(tx, Object.values(family.member_keys)),
    cycle = await tx.repo(C.reliefCycles).require(list.cycle_id);
  if (aliases.ambiguous)
    throw new AppError(
      409,
      'IDENTITY_ALIAS_AMBIGUOUS',
      'Somebody in this family is recorded more than once. Correct the resident records first.',
    );
  const allowance = await allowanceFor(tx, {
    policy: list.policy,
    programKey: list.program_key,
    cycle,
    memberKeys: aliases.keys,
    familyId,
    memberCount: family.member_ids.length,
    itemLabel: list.item.label,
    at: nowOf(req),
  });
  return { family, keys: aliases.keys, cycle, allowance };
}
export async function counter(req: FastifyRequest, tx: RepositoryFactory, rowId: string): Promise<z.infer<typeof S.Counter>> {
  const row = await tx.repo(C.reliefListFamilies).require(rowId),
    { ctx, list } = await load(req, tx, row.list_id);
  assertInScope(ctx.person, 'sakuna', row.barangay);
  const e = await entitlement(req, tx, list, row.family_id);
  return {
    id: row.id,
    members: e.family.display.members.map((m) => ({ id: m.member_id, name: m.name, is_head: m.is_head })),
    quantity: quantityFor(list, e.family.member_ids.length),
    can_get_now: e.allowance.can_get_now,
    reason: e.allowance.can_get_now ? null : e.allowance.reason_code,
    next_pack_date: e.allowance.next_pack_date,
    last_pack: e.allowance.last_pack ? { date: e.allowance.last_pack.date, quantity: e.allowance.last_pack.quantity } : null,
  };
}
const WHY: Record<string, string> = {
  RELIEF_PENDING_PACK: 'This family has an approved pack waiting under its own request. Hand out that one.',
  RELIEF_OPERATION_CAP_REACHED: 'This family got all it can get in this operation.',
  COVERAGE_ALREADY_ALLOCATED: 'This family got its pack of this operation already.',
  RELIEF_OPERATION_CLOSED: 'This relief operation isn’t open.',
};

export async function handOut(req: FastifyRequest, tx: RepositoryFactory, rowId: string, b: z.infer<typeof S.HandOut>) {
  const row = await tx.repo(C.reliefListFamilies).require(rowId),
    { ctx, list } = await load(req, tx, row.list_id);
  own(ctx);
  if (!rights(ctx).hand_out) throw new AppError(403, 'MISSING_ACTION', 'Distribute relief is needed to hand out relief');
  assertInScope(ctx.person, 'sakuna', row.barangay);
  const sent = await tx.repo(C.reliefListHandouts).findOne({ actor_user_id: ctx.user.id, client_uuid: b.client_uuid });
  if (sent) {
    if (sent.row_id !== rowId || sent.receiver_member_id !== b.receiver_member_id || sent.lot_id !== b.lot_id)
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This was already sent with different details. Start again from the page.');
    markNoChange(req);
    return one(req, tx, list.id);
  }
  const earlier = (await handouts(tx, list.id)).get(rowId);
  if (earlier)
    throw new AppError(409, 'RELIEF_LIST_GIVEN', `This family got its relief already, from ${earlier.by_name}.`, {
      at: earlier.at,
      by: earlier.by_name,
    });
  const cycle = await tx.repo(C.reliefCycles).require(list.cycle_id),
    why = await stopped(req, tx, list, cycle);
  if (why) throw new AppError(409, 'RELIEF_LIST_STOPPED', 'Nothing can be handed out from this list now.', { reason: why });
  const e = await entitlement(req, tx, list, row.family_id);
  if (!e.allowance.can_get_now)
    throw new AppError(
      409,
      'RELIEF_LIST_NOT_NOW',
      e.allowance.next_pack_date
        ? `This family had a pack lately. It can get the next one from ${formatDate(e.allowance.next_pack_date)}.`
        : (WHY[e.allowance.reason_code] ?? 'This family can’t get a pack now.'),
      { reason: e.allowance.reason_code, next_pack_date: e.allowance.next_pack_date },
    );
  if (!e.family.member_ids.includes(b.receiver_member_id))
    throw new AppError(422, 'PHYSICAL_RECIPIENT_MISMATCH', 'Choose somebody of this family.');
  const quantity = quantityFor(list, e.family.member_ids.length),
    at = nowOf(req).toISOString(),
    lot = await lotView(req, tx, b.lot_id, list.office_id, list.unit),
    bad = lot.item_id === list.item.id ? lotReasons(lot, list.unit, quantity, at) : ['ITEM_CHANGED'];
  if (bad.length)
    throw new AppError(409, 'RELIEF_LIST_BATCH', 'This batch can’t be used for this pack. Choose another one.', { reasons: bad });
  const id = req.server.deps.ids.uuid(),
    claimId = req.server.deps.ids.uuid(),
    movement = await stockMove(req, tx, ctx, list, b.lot_id, 'stock_release', quantity, b.client_uuid, 'Handed out by list'),
    claim = Claim.parse({
      id: claimId,
      version: 1,
      scope_id: list.id,
      target: {
        kind: 'canonical_family',
        id: row.family_id,
        label: e.family.display.family_name,
        identity_fingerprint: e.family.fingerprint,
      },
      program_key: list.program_key,
      cycle_id: list.cycle_id,
      item_id: list.item.id,
      unit: list.unit,
      quantity,
      state: 'received',
      decision_id: list.id,
      recorded_at: at,
    });
  // `intake_id` is the hand-out's own number: there is no request behind it, which `list_id` says.
  await tx
    .repo(C.reliefCoverageClaims)
    .insert({ id: claimId, scope_id: list.id, intake_id: id, program_key: list.program_key, claim, list_id: list.id });
  for (const member_key of e.keys)
    await tx
      .repo(C.reliefCoverageClaimMembers)
      .insert({ claim_id: claimId, member_key, program_key: list.program_key, cycle_id: list.cycle_id, item_id: list.item.id });
  await tx.repo(C.reliefListHandouts).insert({
    id,
    list_id: list.id,
    row_id: rowId,
    family_id: row.family_id,
    barangay_id: row.barangay_id,
    cycle_id: list.cycle_id,
    event_id: list.event_id,
    actor_user_id: ctx.user.id,
    client_uuid: b.client_uuid,
    by_name: ctx.person.name,
    at,
    receiver_member_id: b.receiver_member_id,
    lot_id: b.lot_id,
    lot_label: lot.lot_label,
    warehouse_label: lot.warehouse.label,
    quantity,
    movement_id: movement,
    claim_id: claimId,
    undone_at: null,
    undone_by: null,
    undo_reason: null,
  });
  await appendAudit(tx, req, {
    action: 'relief_list.hand_out',
    entity: 'relief_list',
    entity_id: list.id,
    after: { family_id: row.family_id, quantity, lot_id: b.lot_id, movement_id: movement },
  });
  return one(req, tx, list.id);
}
/** The wrong family was pressed: on the same day the stock goes back and the family is on the list again. */
export async function undo(req: FastifyRequest, tx: RepositoryFactory, handoutId: string, b: z.infer<typeof S.Undo>) {
  const h = await tx.repo(C.reliefListHandouts).require(handoutId),
    row = await tx.repo(C.reliefListFamilies).require(h.row_id),
    { ctx, list } = await load(req, tx, h.list_id);
  own(ctx);
  if (!rights(ctx).hand_out) throw new AppError(403, 'MISSING_ACTION', 'Distribute relief is needed to undo a hand-out');
  assertInScope(ctx.person, 'sakuna', row.barangay);
  if (h.undone_at) {
    markNoChange(req);
    return one(req, tx, list.id);
  }
  const at = nowOf(req);
  if (manilaDate(new Date(h.at)) !== manilaDate(at))
    throw new AppError(
      409,
      'RELIEF_LIST_UNDO_LATE',
      'A hand-out can be undone on its own day only. Correct the stock with a count instead.',
    );
  await stockMove(req, tx, ctx, list, h.lot_id, 'stock_adjustment', h.quantity, req.server.deps.ids.uuid(), 'Hand-out by list undone');
  const claim = await tx.repo(C.reliefCoverageClaims).require(h.claim_id);
  await tx.repo(C.reliefCoverageClaims).update(claim.id, { claim: { ...claim.claim, state: 'cancelled' } }, claim.version);
  await tx
    .repo(C.reliefListHandouts)
    .update(h.id, { undone_at: at.toISOString(), undone_by: ctx.person.name, undo_reason: b.reason }, h.version);
  await appendAudit(tx, req, {
    action: 'relief_list.undo',
    entity: 'relief_list',
    entity_id: list.id,
    after: { family_id: h.family_id, quantity: h.quantity, reason: 'recorded' },
  });
  return one(req, tx, list.id);
}
/** Stock out of a batch for a pack, or back into it when the hand-out is undone, with its line in the stock history. */
async function stockMove(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Access,
  list: ReliefListRow,
  lotId: string,
  kind: 'stock_release' | 'stock_adjustment',
  quantity: string,
  command_uuid: string,
  reason: string,
) {
  const lot = await lotView(req, tx, lotId, list.office_id, list.unit),
    row = await tx.repo(C.reliefLots).require(lotId),
    p = lot.unit.precision;
  if (!lot.balance || !sameUnit(lot.unit, list.unit))
    throw new AppError(409, 'PHYSICAL_STOCK_AUTHORITY', 'Declared compatible normal stock required');
  const on = BigInt(row.on_hand_atoms) + (kind === 'stock_release' ? -atoms(quantity, p) : atoms(quantity, p)),
    held = BigInt(row.reserved_atoms),
    aside = BigInt(row.quarantined_atoms);
  if (on - held - aside < 0n) throw new AppError(409, 'PHYSICAL_STOCK_INSUFFICIENT', 'There isn’t enough free stock in this batch.');
  const updated = await tx.repo(C.reliefLots).update(lotId, { on_hand_atoms: on.toString() }, row.version),
    movement_id = req.server.deps.ids.uuid(),
    at = nowOf(req).toISOString(),
    { on_hand, reserved, quarantined } = lot.balance;
  await tx.repo(C.reliefStockMovements).insert({
    id: movement_id,
    command_uuid,
    kind,
    movement_id,
    lot_id: lotId,
    warehouse_id: lot.warehouse.id,
    item_id: lot.item_id,
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    quantity,
    unit: list.unit,
    lot_before_version: row.version,
    lot_after_version: updated.version,
    before: { on_hand, reserved, quarantined },
    after: { on_hand: decimal(on, p), reserved, quarantined },
    occurred_at: at,
    recorded_at: at,
    source: list.name,
    reason,
    provider: null,
  });
  return movement_id;
}
/** The row of the family a scanned Resident ID names, or null when it is not on this list. */
export async function findByFamily(
  req: FastifyRequest,
  tx: RepositoryFactory,
  listId: string,
  f: { family_id: string; barangay_id: string },
) {
  const { ctx } = await load(req, tx, listId);
  assertInScope(ctx.person, 'sakuna', (await tx.repo(C.barangays).require(f.barangay_id)).name);
  await appendAudit(tx, req, { action: 'relief_list.family_lookup', entity: 'family', entity_id: f.family_id, after: { list_id: listId } });
  return (await tx.repo(C.reliefListFamilies).findOne({ list_id: listId, family_id: f.family_id }))?.id ?? null;
}
/** Families by name, to add one by hand. Those already waiting on a list are told when they are added. */
export async function search(req: FastifyRequest, tx: RepositoryFactory, listId: string, q: string, cursor?: string) {
  const { ctx, list } = await load(req, tx, listId);
  if (!rights(ctx)[list.status === 'approved' ? 'approve' : 'make'])
    throw new AppError(403, 'MISSING_ACTION', 'Approve relief is needed to add a family to an approved list');
  const mine = scopeList(ctx.person, 'sakuna', await tx.repo(C.barangays).find({}), (b) => b.name),
    page = await searchFamilies(
      tx,
      mine.map((b) => b.id),
      q,
      20,
      cursor,
    ),
    who = await names(
      tx,
      page.families.map((f) => f.id),
    );
  return {
    items: page.families.map((f) => {
      const n = who.get(f.id)!;
      return { family_id: f.id, name: n.family, head: n.head, people: n.people, barangay: n.barangay };
    }),
    next_cursor: page.next_cursor,
  };
}
