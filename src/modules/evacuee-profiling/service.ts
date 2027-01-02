import { readFileSync } from 'node:fs';
import type { FastifyRequest } from 'fastify';
import { C, type EvacuationRow, type FamilyMemberRow, type IndividualRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { manilaDate } from '../../lib/time.ts';
import { exportFileName, fileSlug } from '../../lib/file-names.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { can, inScope } from '../access/engine.ts';
import { appendAudit } from '../audit/audit.ts';
import { centreScope, type Context as ReadinessContext } from '../centre-readiness/basis.ts';
import { access as evacuationAccess, item as EVACUEES } from '../evacuees/service.ts';
import { splitFullName } from '../imports/fields.ts';
import {
  buildWorkbook,
  headerClass,
  isMaleOrFemale,
  PREFER_NOT,
  sha256,
  templateDifferences,
  TEMPLATE_ROWS,
  type PersonRow,
  type Sex,
} from './workbook.ts';
import { findWithin } from '../../lib/row-limits.ts';

/**
 * Sakuna v2 §5: the LGU's Pre-DisasterProfile template filled with the people currently recorded present in one
 * managed evacuation centre. The most sensitive export: actual actor only; Evacuee monitoring View + View evacuee needs
 * + Export reports; evacuation office and barangay scope on every family; the centre in scope. Every export and every
 * refused attempt is audited (who, centre, counts; never personal values). Nothing is invented: fields Sakuna does not
 * store, and columns that wait on the LGU (Q-25), stay blank (FIELD-MAPPING.md).
 */
export const TEMPLATE_FILE = new URL('./template/Pre-DisasterProfile-template.xlsx', import.meta.url);
/** SHA-256 of the committed asset (the LGU file with only author, last-modified-by and the local path blanked). */
export const TEMPLATE_SHA256 = 'a323370bb82fdff4206970505f7f87f0a1dd04c65b3a87bf41e969ab5fd1860a';
const MAX_PEOPLE = 2000;
let template: Buffer | null = null;
export function templateBytes() {
  template ??= readFileSync(TEMPLATE_FILE);
  if (sha256(template) !== TEMPLATE_SHA256)
    throw new AppError(503, 'PROFILING_TEMPLATE_CHANGED', 'The family-profiling template asset does not match its pinned checksum');
  return template;
}

const SEX: Record<string, Sex> = { Male: 'MALE', Female: 'FEMALE', 'Prefer not': PREFER_NOT };
const join = (parts: Array<string | null | undefined>) =>
  parts
    .map((p) => p?.trim())
    .filter(Boolean)
    .join(', ') || null;
const norm = (x: string) =>
  x
    .toLowerCase()
    .replace(/[^a-z0-9ñ]+/g, ' ')
    .trim();
/** True when `text` already holds `part` as whole words, ignoring case, spacing and punctuation around it. */
function holds(text: string, part: string) {
  return ` ${norm(text)} `.includes(` ${norm(part)} `);
}
/** True when a whole comma-separated segment of `text` is `name`, or (for a barangay) "Barangay/Brgy./Brgy name". */
function hasSegment(text: string, name: string, barangay = false) {
  const n = norm(name);
  return text
    .split(',')
    .map(norm)
    .some((seg) => seg === n || (barangay && (seg === `barangay ${n}` || seg === `brgy ${n}`)));
}
/**
 * Column V (QA m4): never duplicate a part, never drop one. With a stored full address, it is written as entered (it
 * holds the house, block, lot and street the template asks for), followed only by the parts it does not already
 * contain. The sitio/purok counts as present when its words appear; the barangay only as a whole comma-separated
 * segment "X", "Barangay X", "Brgy. X" or "Brgy X" (so "12 Bacolod St." does not hide barangay Bacolod); the
 * municipality and province only as whole segments. Matching ignores case and punctuation. With no full address, the
 * parts are joined.
 */
export function permanentAddress(sitio: string | null | undefined, barangay: string | null | undefined, full: string | null | undefined) {
  const s = sitio?.trim(),
    b = barangay?.trim();
  const base = full?.trim();
  if (!base) return b || s ? join([s, b, 'Milagros', 'Masbate']) : null;
  const missing = [
    s && !holds(base, s) ? s : null,
    b && !hasSegment(base, b, true) ? b : null,
    hasSegment(base, 'Milagros') ? null : 'Milagros',
    hasSegment(base, 'Masbate') ? null : 'Masbate',
  ];
  return join([base.replace(/[\s,]+$/, ''), ...missing]);
}
/** A stored address of one's own: a full address or a sitio/purok (the barangay alone does not count). */
const hasOwnAddress = (i: Pick<IndividualRow, 'complete_address' | 'sitio_purok'>) =>
  !!(i.complete_address?.trim() || i.sitio_purok?.trim());
/**
 * Column V for one person (E2E1-20): their own stored address if they have one; otherwise the family address, for the
 * head and for any member whose own record names no barangay or the family's barangay; a member whose own record names a
 * different barangay is left blank (their address is not known).
 */
export function addressCell(
  isHead: boolean,
  own: Pick<IndividualRow, 'complete_address' | 'sitio_purok' | 'barangay'> | null,
  familyAddress: string | null,
  familyBarangay: string | null | undefined,
) {
  if (own && hasOwnAddress(own)) return permanentAddress(own.sitio_purok, own.barangay, own.complete_address);
  const b = own?.barangay?.trim();
  return isHead || !b || b.toLowerCase() === (familyBarangay ?? '').trim().toLowerCase() ? familyAddress : null;
}
/**
 * The family address and the barangay it was built from (E2E1-20; QA on fe14a4a): the head's stored address with the
 * head's barangay; else the household form's stored address with the family record's barangay; else that barangay alone
 * (it is stored on the family record) with the municipality. Members are compared against this same barangay.
 */
export function familyAddressOf(
  head: Pick<IndividualRow, 'complete_address' | 'sitio_purok' | 'barangay'> | null,
  household: { complete_address: string | null; sitio_purok: string | null } | null,
  familyRecordBarangay: string,
): { address: string | null; barangay: string } {
  if (head && hasOwnAddress(head))
    return { address: permanentAddress(head.sitio_purok, head.barangay, head.complete_address), barangay: head.barangay };
  if (household && (household.complete_address?.trim() || household.sitio_purok?.trim()))
    return {
      address: permanentAddress(household.sitio_purok, familyRecordBarangay, household.complete_address),
      barangay: familyRecordBarangay,
    };
  return { address: permanentAddress(null, familyRecordBarangay, null), barangay: familyRecordBarangay };
}
/**
 * A family member is stored under one full name, so it is split as the resident registry splits it ("Dela Cruz, Juan M."
 * or "Juan M. dela Cruz Jr."). Live tests FI-25 and D10.5 (25 Dec 2026): these cells were left blank, so people added at
 * the desk had a row with no name. One word alone is written as the first name; the last name stays blank.
 */
export function memberName(full: string) {
  const n = splitFullName(full);
  const oneWord = !n.first && !full.includes(',');
  return {
    last: oneWord ? null : n.last || null,
    first: oneWord ? n.last || null : n.first || null,
    middle: n.middle,
    suffix: n.suffix,
  };
}
const validDate = (d: string | null | undefined, today: string) =>
  d && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && d <= today ? d : null;

type Ctx = Awaited<ReturnType<typeof evacuationAccess>>;
/** The gate shared by the summary (needs, no export) and the export (needs + Export reports + actual actor). */
async function gate(req: FastifyRequest, tx: RepositoryFactory, centreId: string, exporting: boolean) {
  const ctx = await evacuationAccess(req, tx);
  if (!can(ctx.person, 'sakuna', EVACUEES, 'View evacuee needs'))
    throw new AppError(403, 'NEEDS_FIELD_REQUIRED', 'Family profiling needs View evacuee needs');
  if (exporting) {
    if (ctx.viewingAs) throw new AppError(403, 'ACTUAL_ACTOR_REQUIRED', 'Export as yourself, not while viewing as someone else');
    if (!can(ctx.person, 'sakuna', EVACUEES, 'Export reports'))
      throw new AppError(403, 'EXPORT_NOT_GRANTED', 'Exporting family profiles needs Export reports on Evacuee monitoring (Q-17)');
  }
  if (ctx.offices && ctx.offices.length === 0) throw new AppError(403, 'EVAC_OFFICE_UNASSIGNED', 'No evacuation office is assigned to you');
  const centre = await tx.repo(C.evacuationCentres).get(centreId);
  if (!centre || !centre.managed_profile || !centre.profile_state)
    throw new AppError(404, 'NOT_FOUND', 'No managed evacuation center with that id');
  await centreScope(tx, ctx as unknown as ReadinessContext, centreId);
  if (await tx.repo(C.arrivalSources).findOne({ centre_id: centreId }))
    throw new AppError(409, 'SYNTHETIC_SOURCE', 'This is a sample center for arrival tests, not a real center.');
  return { ctx, centre };
}

/**
 * Whether the person may see a family today, as the evacuee screens decide it: its office, the barangay it was registered
 * from and the one it lives in now (edge check X2, 25 Dec 2026: a family that moved away was still named in the file).
 */
async function maySee(tx: RepositoryFactory, ctx: Ctx, barangays: ReadonlyMap<string, string>, a: EvacuationRow) {
  const covers = (id: string | undefined) => inScope(ctx.person, 'sakuna', id && barangays.get(id));
  return (
    barangays.has(a.barangay_id) &&
    covers(a.barangay_id) &&
    (!ctx.offices || ctx.offices.includes(a.office_id)) &&
    // A family record that is missing leaves only staff who cover the whole municipality.
    covers((await tx.repo(C.families).get(a.family_id))?.barangay_id)
  );
}

interface Person {
  row: PersonRow;
  family_id: string;
  room: string;
  room_id: string | null;
  member_name_unplaced: boolean;
  name_split: boolean;
  flags_without_sex: boolean;
  birthdate_invalid: boolean;
}

/** The people present in the centre that the caller may see, in template order, plus what was withheld. */
async function roster(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Ctx,
  centreId: string,
  centreName: string,
  roomId: string | undefined,
) {
  const today = manilaDate(req.server.deps.clock.now());
  const present = await tx
    .repo(C.evacuationMembers)
    .find({ where: { centre_id: centreId, state: 'present', ...(roomId ? { room_id: roomId } : {}) }, limit: MAX_PEOPLE + 1 });
  if (present.length > MAX_PEOPLE)
    throw new AppError(409, 'PROFILING_TOO_LARGE', `More than ${MAX_PEOPLE} people are present; export one room at a time.`, {
      max: MAX_PEOPLE,
    });
  const cfg = await tx.repo(C.centreConfigurations).findOne({ centre_id: centreId });
  const roomName = new Map((cfg?.inventory.rooms ?? []).map((r) => [r.id, r.name]));
  const barangays = new Map((await tx.repo(C.barangays).find({})).map((b) => [b.id, b.name]));
  const aggregates = new Map<string, Awaited<ReturnType<typeof getAggregate>>>();
  async function getAggregate(id: string) {
    return tx.repo(C.evacuationFamilies).get(id);
  }
  for (const id of new Set(present.map((m) => m.aggregate_id))) aggregates.set(id, await getAggregate(id));
  const shown = new Set<string>();
  for (const [id, a] of aggregates) if (a && (await maySee(tx, ctx, barangays, a))) shown.add(id);
  const visible = (id: string) => shown.has(id);
  const withheld = [...aggregates.keys()].filter((id) => !visible(id));
  const people: Person[] = [];
  for (const [aggregateId, a] of aggregates) {
    if (!a || !visible(aggregateId)) continue;
    const here = present.filter((m) => m.aggregate_id === aggregateId);
    const family = await tx.repo(C.families).require(a.family_id);
    const household = await tx.repo(C.households).get(family.household_id);
    const needs = await tx.repo(C.vulnerability).findOne({ family_id: family.id });
    const needPwd = (id: string) => needs?.members.find((m) => m.individual_id === id)?.pwd === 'yes';
    const barangay = barangays.get(family.barangay_id) ?? family.barangay;
    const head = await tx.repo(C.individuals).get(family.head_individual_id);
    // E2E1-20 (and QA's two notes): one family reads one way. The family address is the head's stored address, else the
    // household form's, else the household's stored barangay with the municipality. The head and every member without an
    // address of their own share it, unless that member's own record names a different barangay: then the cell is blank.
    const { address: familyAddress, barangay: familyBarangay } = familyAddressOf(head, household?.info ?? null, barangay);
    const members = await tx.repo(C.familyMembers).find({ where: { family_id: family.id } });
    const order = [family.head_individual_id, ...members.sort((x, y) => x.position - y.position).map((m) => m.id)];
    for (const memberId of order) {
      const stay = here.find((m) => m.member_id === memberId);
      if (!stay) continue;
      const room = (stay.room_id && roomName.get(stay.room_id)) || null;
      const A = room ? `${centreName} / ${room}` : centreName;
      let ind: IndividualRow | null = null,
        member: FamilyMemberRow | null = null;
      if (memberId === family.head_individual_id) ind = head;
      else {
        member = members.find((m) => m.id === memberId) ?? null;
        if (member?.linked_account_id) ind = await tx.repo(C.individuals).findOne({ account_id: member.linked_account_id });
      }
      const rawDate = ind?.birthdate ?? member?.birthdate ?? null;
      const H = validDate(rawDate, today);
      const sexText = ind?.sex ?? member?.sex ?? null;
      const K = (sexText && SEX[sexText]) || null;
      const pwd = !!(ind?.is_pwd || member?.is_pwd || needPwd(memberId));
      const solo = !!(ind?.is_solo_parent || member?.is_solo_parent);
      const name = ind
        ? { last: ind.last_name, first: ind.first_name, middle: ind.middle_name, suffix: ind.suffix }
        : memberName(member?.full_name ?? '');
      const row: PersonRow = {
        A,
        C: name.last,
        D: name.first,
        E: name.middle,
        F: name.suffix,
        G: memberId === family.head_individual_id ? 'Head' : (member?.relationship_to_head ?? null),
        H,
        J: ind?.place_of_birth ?? null,
        K,
        L: ind?.civil_status ?? member?.civil_status ?? null,
        O: ind?.educational_attainment ?? member?.educational_attainment ?? null,
        P: ind?.occupation ?? member?.occupation ?? null,
        T: ind?.mobile ?? null,
        V: addressCell(memberId === family.head_individual_id, ind, familyAddress, familyBarangay),
        pwd,
        solo_parent: solo,
        four_ps: !!(ind?.is_four_ps_beneficiary || member?.is_four_ps_beneficiary),
      };
      people.push({
        row,
        family_id: family.id,
        room: room ?? '',
        room_id: stay.room_id ?? null,
        member_name_unplaced: !ind && !(name.last && name.first),
        name_split: !ind && !!(name.last && name.first),
        flags_without_sex: !isMaleOrFemale(K) && (pwd || solo),
        birthdate_invalid: !!rawDate && !H,
      });
    }
  }
  // Grouped by room, then family, keeping each family's head-first order.
  const firstRoom = new Map<string, string>();
  for (const p of people) if (!firstRoom.has(p.family_id) || p.room < firstRoom.get(p.family_id)!) firstRoom.set(p.family_id, p.room);
  const famOrder = [...new Set(people.map((p) => p.family_id))].sort(
    (x, y) => firstRoom.get(x)!.localeCompare(firstRoom.get(y)!) || x.localeCompare(y),
  );
  people.sort((x, y) => famOrder.indexOf(x.family_id) - famOrder.indexOf(y.family_id));
  return {
    people,
    withheld_families: withheld.length,
    withheld_people: present.filter((m) => withheld.includes(m.aggregate_id)).length,
    rooms: roomName,
    today,
    present,
  };
}

export async function profilingSummary(req: FastifyRequest, centreId: string, roomId?: string) {
  const { store } = req.server.deps;
  return store.run(async (tx) => {
    const { ctx, centre } = await gate(req, tx, centreId, false);
    const name = centre.profile_state!.profile.name;
    const r = await roster(req, tx, ctx, centreId, name, roomId);
    const today = r.today;
    const mf = () => ({ male: 0, female: 0 });
    const dist = {
      infant_0_6m: mf(),
      toddler_7m_2y: mf(),
      preschool_3_5: mf(),
      school_6_12: mf(),
      teen_13_17: mf(),
      adult_18_59: mf(),
      senior_60_plus: mf(),
    };
    // 2 Jan 2027: people who prefer not to say stand with the ones not recorded yet, never in the female column.
    let unknownDate = 0,
      unknownSex = 0,
      preferNot = 0;
    for (const p of r.people) {
      const cls = headerClass(p.row.H, today);
      if (!cls) {
        unknownDate++;
        continue;
      }
      if (!isMaleOrFemale(p.row.K)) {
        unknownSex++;
        if (p.row.K === PREFER_NOT) preferNot++;
        continue;
      }
      dist[cls][p.row.K === 'MALE' ? 'male' : 'female']++;
    }
    // Rooms of the people the caller may see (scoped like the rest): room_id lets the page offer the room choice.
    const rooms = new Map<string, { room_id: string | null; label: string | null; people: number }>();
    for (const p of r.people) {
      const k = p.room_id ?? '';
      const x = rooms.get(k) ?? { room_id: p.room_id, label: p.room || null, people: 0 };
      x.people++;
      rooms.set(k, x);
    }
    const rowsNeeded = r.people.length;
    const reasons: string[] = [];
    if (!can(ctx.person, 'sakuna', EVACUEES, 'Export reports')) reasons.push('EXPORT_NOT_GRANTED');
    if (ctx.viewingAs) reasons.push('ACTUAL_ACTOR_REQUIRED');
    if (!rowsNeeded) reasons.push('PROFILING_EMPTY');
    if (r.withheld_families) reasons.push('PROFILING_SCOPE_INCOMPLETE');
    return {
      centre: { id: centre.id, name, barangay: centre.barangay },
      as_of: today,
      timezone: 'Asia/Manila' as const,
      families: new Set(r.people.map((p) => p.family_id)).size,
      people: rowsNeeded,
      names_split: r.people.filter((p) => p.name_split).length,
      withheld_families: r.withheld_families,
      withheld_people: r.withheld_people,
      rows: { template_rows: TEMPLATE_ROWS, rows_needed: rowsNeeded, rows_added: Math.max(0, rowsNeeded - TEMPLATE_ROWS) },
      rooms: [...rooms.values()].sort((a, b) => (a.label ?? '').localeCompare(b.label ?? '')),
      distribution: {
        ...dist,
        not_classified: { unknown_birthdate: unknownDate, unknown_sex: unknownSex, prefer_not_to_say: preferNot },
      },
      template_differences: templateDifferences(
        r.people.map((p) => p.row),
        today,
      ),
      data_gaps: {
        member_name_unplaced: r.people.filter((p) => p.member_name_unplaced).length,
        missing_birthdate: r.people.filter((p) => !p.row.H).length,
        invalid_or_future_birthdate: r.people.filter((p) => p.birthdate_invalid).length,
        missing_sex: r.people.filter((p) => !p.row.K).length,
        flags_without_sex: r.people.filter((p) => p.flags_without_sex).length,
        missing_place_of_birth: r.people.filter((p) => !p.row.J).length,
      },
      export: {
        allowed: reasons.length === 0 || (reasons.length === 1 && reasons[0] === 'PROFILING_SCOPE_INCOMPLETE'),
        needs_partial_confirmation: r.withheld_families > 0,
        reasons,
      },
    };
  });
}

/** The filled workbook, or a refusal that is itself audited. */
export async function profilingExport(req: FastifyRequest, centreId: string, q: { accept_partial: boolean; room_id?: string | undefined }) {
  const { store, clock } = req.server.deps;
  try {
    return await store.run(async (tx) => {
      const { ctx, centre } = await gate(req, tx, centreId, true);
      const name = centre.profile_state!.profile.name;
      const r = await roster(req, tx, ctx, centreId, name, q.room_id);
      if (!r.people.length)
        throw new AppError(409, 'PROFILING_EMPTY', 'Nobody in your scope is recorded present in this center; no file is made');
      if (r.withheld_families && !q.accept_partial)
        throw new AppError(
          409,
          'PROFILING_SCOPE_INCOMPLETE',
          'Some families present here are outside your scope; confirm a partial export',
          { withheld_families: r.withheld_families, withheld_people: r.withheld_people },
        );
      const partial = r.withheld_families ? { withheld_families: r.withheld_families } : null;
      const bytes = buildWorkbook(
        templateBytes(),
        r.people.map((p) => p.row),
        { today: r.today, partial },
        clock.now(),
      );
      const families = new Set(r.people.map((p) => p.family_id)).size;
      await appendAudit(tx, req, {
        action: 'evacuee_profiling.export',
        entity: 'evacuation_centre',
        entity_id: centre.id,
        after: {
          centre_name: name,
          families,
          people: r.people.length,
          partial: !!partial,
          withheld_families: r.withheld_families,
          room_id: q.room_id ?? null,
          template_sha256: TEMPLATE_SHA256,
        },
      });
      const slug = fileSlug(name).slice(0, 60).replace(/-+$/, '') || 'center';
      return {
        bytes,
        families,
        people: r.people.length,
        partial: !!partial,
        filename: exportFileName(`pre-disaster-profile-${slug}${partial ? '-partial' : ''}`, 'xlsx', { date: r.today }),
      };
    });
  } catch (e) {
    // Refused attempts by signed-in staff are audited too (code only), in their own unit of work.
    if (e instanceof AppError && [403, 404, 409].includes(e.statusCode) && req.staffCtx) {
      await store.run((tx) =>
        appendAudit(tx, req, {
          action: 'evacuee_profiling.export_refused',
          entity: 'evacuation_centre',
          entity_id: centreId,
          after: { code: e.code },
        }),
      );
    }
    throw e;
  }
}

export async function profilingCentres(req: FastifyRequest) {
  const { store } = req.server.deps;
  return store.run(async (tx) => {
    const ctx = await evacuationAccess(req, tx);
    if (ctx.offices && ctx.offices.length === 0)
      throw new AppError(403, 'EVAC_OFFICE_UNASSIGNED', 'No evacuation office is assigned to you');
    // Round 2 item 8: every centre or 409 TOO_MANY_RECORDS (these read the first 1,001 and dropped the rest).
    const synthetic = new Set((await findWithin(tx.repo(C.arrivalSources), {}, 1000, 'sample arrival sources')).map((s) => s.centre_id));
    const centres = (await findWithin(tx.repo(C.evacuationCentres), { where: { managed_profile: true } }, 1000, 'center profiles')).filter(
      (c) => c.profile_state && inScope(ctx.person, 'sakuna', c.barangay) && !synthetic.has(c.id),
    );
    const canExport =
      can(ctx.person, 'sakuna', EVACUEES, 'Export reports') && can(ctx.person, 'sakuna', EVACUEES, 'View evacuee needs') && !ctx.viewingAs;
    const barangays = new Map((await tx.repo(C.barangays).find({})).map((b) => [b.id, b.name]));
    const visible = new Map<string, boolean>();
    const inMyScope = async (aggregateId: string) => {
      if (!visible.has(aggregateId)) {
        const a = await tx.repo(C.evacuationFamilies).get(aggregateId);
        visible.set(aggregateId, !!a && (await maySee(tx, ctx, barangays, a)));
      }
      return visible.get(aggregateId)!;
    };
    const items = [];
    for (const c of centres) {
      // Only people the caller may see are counted (QA m4): families outside their office or barangay scope are not.
      const present = [];
      for (const m of await tx.repo(C.evacuationMembers).project({ where: { centre_id: c.id, state: 'present' } }, ['aggregate_id']))
        if (await inMyScope(m.aggregate_id)) present.push(m);
      if (!present.length) continue;
      const reasons = [
        ...(can(ctx.person, 'sakuna', EVACUEES, 'View evacuee needs') ? [] : ['NEEDS_FIELD_REQUIRED']),
        ...(can(ctx.person, 'sakuna', EVACUEES, 'Export reports') ? [] : ['EXPORT_NOT_GRANTED']),
        ...(ctx.viewingAs ? ['ACTUAL_ACTOR_REQUIRED'] : []),
      ];
      items.push({
        centre_id: c.id,
        name: c.profile_state!.profile.name,
        barangay: c.barangay,
        present_people: present.length,
        present_families: new Set(present.map((p) => p.aggregate_id)).size,
        can_export: canExport,
        reasons,
      });
    }
    return { items: items.sort((a, b) => a.name.localeCompare(b.name)) };
  });
}
