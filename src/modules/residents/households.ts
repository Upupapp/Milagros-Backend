import { isDeepStrictEqual } from 'node:util';
import {
  C,
  type FamilyMemberRow,
  type FamilyRow,
  type HouseholdRow,
  type IndividualRow,
  type ResidentAccountRow,
} from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { foldText } from '../../lib/fold-text.ts';
import { fullName } from '../../lib/format-name.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { ensureIndividual, toMobileHousehold } from './profile.ts';

/** The app caps nothing; a sane bound keeps one household from growing without limit (documented). */
export const MAX_MEMBERS = 30;
/** Families of the house listed by name only. */
export const MAX_OTHER_FAMILIES = 10;
/** A member's relationship to the head (the app's own list). */
export const RELATIONSHIPS = [
  'Spouse',
  'Son',
  'Daughter',
  'Father',
  'Mother',
  'Parent',
  'Sibling',
  'Grandchild',
  'Other Relative',
  'Non-Relative',
] as const;

/**
 * Households and families (Sprint 10). The resident who encodes the household heads its family; the household row is
 * the record staff open, while the profile keeps a mirror of the household facts (completeness, Sprint 8 DTOs).
 * The mirror and the row are kept in step in both directions by `syncHousehold`.
 */
export async function ensureHousehold(tx: RepositoryFactory, account: ResidentAccountRow, known?: IndividualRow) {
  const ind = known ?? (await ensureIndividual(tx, account));
  let household = await tx.repo(C.households).findOne({ owner_account_id: account.id });
  if (!household) {
    household = await tx.repo(C.households).insert({
      owner_account_id: account.id,
      barangay: ind.barangay,
      barangay_id: ind.barangay_id,
      info: { ...ind.household },
      other_families: [],
      source: ind.source,
    });
  }
  let family = await tx.repo(C.families).findOne({ owner_account_id: account.id });
  if (!family) {
    family = await tx.repo(C.families).insert({
      owner_account_id: account.id,
      household_id: household.id,
      barangay: ind.barangay,
      barangay_id: ind.barangay_id,
      family_name: ind.family_name ?? ind.last_name,
      head_individual_id: ind.id,
      source: ind.source,
    });
  }
  return syncHousehold(tx, ind, household, family);
}

/** Brings the household and family rows in line with the head's profile (barangay, household facts, family name). */
export async function syncHousehold(tx: RepositoryFactory, ind: IndividualRow, h?: HouseholdRow | null, f?: FamilyRow | null) {
  let household = h ?? (await tx.repo(C.households).findOne({ owner_account_id: ind.account_id }));
  let family = f ?? (await tx.repo(C.families).findOne({ owner_account_id: ind.account_id }));
  if (household && (household.barangay !== ind.barangay || !isDeepStrictEqual(household.info, ind.household))) {
    household = await tx
      .repo(C.households)
      .update(household.id, { barangay: ind.barangay, barangay_id: ind.barangay_id, info: { ...ind.household } });
  }
  const name = ind.family_name ?? ind.last_name;
  if (family && (family.barangay !== ind.barangay || family.family_name !== name)) {
    family = await tx.repo(C.families).update(family.id, { barangay: ind.barangay, barangay_id: ind.barangay_id, family_name: name });
  }
  return { household: household!, family: family!, ind };
}

export async function membersOf(tx: RepositoryFactory, familyId: string): Promise<FamilyMemberRow[]> {
  return (await tx.repo(C.familyMembers).all({ family_id: familyId })).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
}

export async function myMember(tx: RepositoryFactory, accountId: string, id: string): Promise<FamilyMemberRow> {
  const m = await tx.repo(C.familyMembers).get(id);
  if (!m || m.owner_account_id !== accountId) throw new AppError(404, 'NOT_FOUND', 'No such family member');
  return m;
}

export const nextPosition = (members: FamilyMemberRow[]) => members.reduce((n, m) => Math.max(n, m.position), 0) + 1;

export function assertMemberRoom(count: number) {
  if (count >= MAX_MEMBERS) throw new AppError(409, 'MEMBER_LIMIT', `A family can list up to ${MAX_MEMBERS} members`, { max: MAX_MEMBERS });
}

export function assertNotDuplicate(members: FamilyMemberRow[], fullName: string, birthdate: string | null, exceptId?: string) {
  const key = (n: string) => n.trim().toLowerCase().replace(/\s+/g, ' ');
  const dup = members.find((m) => m.id !== exceptId && key(m.full_name) === key(fullName) && (m.birthdate ?? null) === (birthdate ?? null));
  if (dup) throw new AppError(409, 'MEMBER_EXISTS', `${dup.full_name} is already listed in this family`, { id: dup.id });
}

/** A person's sector marks: the same on a resident's own record and on a member's row. */
const MARKS = [
  'is_senior_citizen',
  'is_pwd',
  'is_solo_parent',
  'is_voter',
  'is_four_ps_beneficiary',
  'is_farmer',
  'is_fisherfolk',
] as const;
export const blank = (x: unknown) => x === null || x === undefined || x === '';
/** What the kept record leaves blank and the other one knows. Sector marks are added, never removed. */
export function missing<T extends Partial<Record<(typeof MARKS)[number], boolean>>>(
  kept: T,
  other: T,
  details: readonly (keyof T)[],
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const k of details) if (blank(kept[k]) && !blank(other[k])) patch[k as string] = other[k];
  for (const k of MARKS) if (!kept[k] && other[k]) patch[k] = true;
  return patch;
}

// ---- Combined households (2 Jan 2027, combine.ts). Staff can put two households together. The one that closes keeps its rows
// with a mark; everybody who reads households or families leaves closed ones out, opens the new one, or refuses the change.

/** The open households, or families, in a filter's `in`. `where: { combined_into: null }` would miss the rows without the field. */
export const OPEN_HOMES: { combined_into: Array<null | undefined> } = { combined_into: [null, undefined] };
/** A combine points every older mark straight to the household that stays, so this is never reached. It only ends a loop. */
const MAX_STEPS = 10;

/** The household, or the one it was combined into. */
export async function currentHousehold(tx: RepositoryFactory, household: HouseholdRow): Promise<HouseholdRow> {
  let at = household;
  for (let step = 0; at.combined_into && step < MAX_STEPS; step++) {
    const next = await tx.repo(C.households).get(at.combined_into);
    if (!next) break;
    at = next;
  }
  return at;
}
/** The family, or the one it was combined into; null when it is not on record. */
export async function currentFamily(tx: RepositoryFactory, familyId: string): Promise<FamilyRow | null> {
  let at = await tx.repo(C.families).get(familyId);
  for (let step = 0; at?.combined_into && step < MAX_STEPS; step++) {
    const next = await tx.repo(C.families).get(at.combined_into);
    if (!next) break;
    at = next;
  }
  return at;
}
/** Where a resident lives now: their own household, or the one it was combined into, and the id they have in that family. */
export async function currentHome(tx: RepositoryFactory, account: ResidentAccountRow, known?: IndividualRow) {
  const own = await ensureHousehold(tx, account, known);
  if (!own.household.combined_into) return { household: own.household, family: own.family, person_id: own.ind.id };
  const household = await currentHousehold(tx, own.household);
  const family = (await currentFamily(tx, own.family.id)) ?? own.family;
  const row = await tx.repo(C.familyMembers).findOne({ family_id: family.id, linked_account_id: account.id });
  return { household, family, person_id: row?.id ?? own.ind.id };
}

/** A household with its family and its head, as sentences name it. */
export interface Home {
  household: HouseholdRow;
  family: FamilyRow | null;
  head: ResidentAccountRow;
}
export async function homeOf(tx: RepositoryFactory, household: HouseholdRow): Promise<Home> {
  return {
    household,
    family: await tx.repo(C.families).findOne({ household_id: household.id, owner_account_id: household.owner_account_id }),
    head: await tx.repo(C.residentAccounts).require(household.owner_account_id),
  };
}
/** A family name without a last word "Family" or "Household": "Cruz Family" is "Cruz". */
export const bareName = (name: string): string =>
  name
    .trim()
    .replace(/(^|\s+)(family|household)$/i, '')
    .trim();
/** "Cruz" in "the Cruz household": the family name, or the head's last name when there is none. */
export function homeName({ family, head }: Pick<Home, 'family' | 'head'>): string {
  return bareName(family?.family_name ?? '') || head.last_name.trim() || fullName(head);
}
type Called = (what: 'household' | 'family') => string;
/** What two households are called in a sentence: "Cruz household". With the same name, the head is added: "Santos household (Maria Santos)". */
export function callThem(a: Pick<Home, 'family' | 'head'>, b: Pick<Home, 'family' | 'head'>): [Called, Called] {
  const same = foldText(homeName(a)) === foldText(homeName(b));
  const called =
    (home: Pick<Home, 'family' | 'head'>): Called =>
    (what) =>
      `${homeName(home)} ${what}${same ? ` (${fullName(home.head)})` : ''}`;
  return [called(a), called(b)];
}

/** 409 HOUSEHOLD_COMBINED: says where the people of a closed household are now. `next`: what this person does about it. */
export async function combinedAlready(tx: RepositoryFactory, closed: HouseholdRow, next = ''): Promise<AppError> {
  const from = await homeOf(tx, closed);
  const to = await homeOf(tx, await currentHousehold(tx, closed));
  const [was, is] = callThem(from, to);
  const head = fullName(to.head);
  return new AppError(
    409,
    'HOUSEHOLD_COMBINED',
    `The ${was('household')} was already combined with the ${is('household')}. ${head} is the head.${next && ` ${next}`}`,
    { household_id: to.household.id, family_id: to.family?.id ?? null },
  );
}
/** Staff change nothing in a household that was combined into another one. */
export async function assertOpenHousehold(tx: RepositoryFactory, household: HouseholdRow): Promise<void> {
  if (household.combined_into) throw await combinedAlready(tx, household, 'Open that household to make the change there.');
}
export async function assertOpenFamily(tx: RepositoryFactory, family: FamilyRow): Promise<void> {
  if (family.combined_into) await assertOpenHousehold(tx, await tx.repo(C.households).require(family.household_id));
}
/** The same, said to the former head in the app: the head of the household keeps the family list now. */
export async function assertOwnHouseholdOpen(tx: RepositoryFactory, household: HouseholdRow): Promise<void> {
  if (!household.combined_into) return;
  const to = await homeOf(tx, await currentHousehold(tx, household));
  throw new AppError(
    409,
    'HOUSEHOLD_COMBINED',
    `Your household was combined with the household of ${fullName(to.head)}, who is now the head. Ask the head to make this change. If this is wrong, tell your barangay hall.`,
    { household_id: to.household.id, family_id: to.family?.id ?? null },
  );
}

/** What the app shows for a house detail that was never filled in: an empty text, 0 rooms, no internet. */
const unfilled = (x: unknown) => blank(x) || x === 0 || x === false;
/**
 * Whether the house and the family name are the new head's to change: the own household of this person was combined into another
 * one. The app always sends every detail of the house, so what comes back as it was shown is simply left out; a real change is
 * refused with 409 HOUSEHOLD_COMBINED (2 Jan 2027). It used to be saved in the closed household, where nobody reads it.
 */
export async function houseOfAnother(
  tx: RepositoryFactory,
  own: HouseholdRow | null,
  ind: IndividualRow,
  sent: { household?: object | undefined; family_name?: string | undefined },
): Promise<boolean> {
  if (!own?.combined_into) return false;
  const now = ind.household as unknown as Record<string, unknown>;
  const same = (a: unknown, b: unknown) => a === undefined || (unfilled(a) && unfilled(b)) || isDeepStrictEqual(a, b);
  const house = Object.entries(sent.household ?? {}).every(([k, v]) => same(v, now[k]));
  const name = same(sent.family_name, ind.family_name) || sent.family_name === (ind.family_name ?? ind.last_name);
  if (!house || !name) await assertOwnHouseholdOpen(tx, own);
  return true;
}

const OPEN_AGAIN = { combined_into: null, combined_at: null, combined_by_user_id: null, combined_by: null };
/** Points a closed household and its family to the household that has its people now. */
export async function pointTo(
  tx: RepositoryFactory,
  closedId: string,
  to: { household_id: string; family_id: string },
  by: Pick<HouseholdRow, 'combined_at' | 'combined_by_user_id' | 'combined_by'> = {},
): Promise<void> {
  await tx.repo(C.households).update(closedId, { ...by, combined_into: to.household_id });
  for (const f of await tx.repo(C.families).find({ where: { household_id: closedId } }))
    await tx.repo(C.families).update(f.id, { combined_into: to.family_id });
}
/**
 * The mark belongs to the former head's row in the household that stayed. Called on every change of a member's row
 * (wiring/vulnerability-store.ts): when that row is removed or unlinked, the former head's own household opens again, with nobody
 * else in it; when it moves to another household, the mark goes along.
 */
export async function followCombined(
  tx: RepositoryFactory,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): Promise<void> {
  const was = before as unknown as FamilyMemberRow | null;
  const is = after as unknown as FamilyMemberRow | null;
  if (!was?.linked_account_id) return;
  const linked = is?.linked_account_id === was.linked_account_id ? is : null;
  if (linked && linked.household_id === was.household_id) return;
  const own = await tx.repo(C.households).findOne({ owner_account_id: was.linked_account_id });
  if (!own || own.combined_into !== was.household_id) return;
  if (linked) return pointTo(tx, own.id, linked);
  await openAgain(tx, own.id);
}
async function openAgain(tx: RepositoryFactory, closedId: string): Promise<void> {
  await tx.repo(C.households).update(closedId, OPEN_AGAIN);
  for (const f of await tx.repo(C.families).find({ where: { household_id: closedId } }))
    await tx.repo(C.families).update(f.id, { combined_into: null });
}
/** Opens the closed household of an account that has no row in the one that stays any more. Answers whether it was closed. */
export async function openWithoutRow(tx: RepositoryFactory, accountId: string): Promise<boolean> {
  const own = await tx.repo(C.households).findOne({ owner_account_id: accountId });
  if (!own?.combined_into) return false;
  if (await tx.repo(C.familyMembers).findOne({ linked_account_id: accountId, household_id: own.combined_into })) return false;
  await openAgain(tx, own.id);
  return true;
}
/**
 * One person has two rows: the account link goes to the row that is kept, with the details in `more`. An account is linked to one
 * row at a time, so it is taken off first, and a household that was combined through that link stays closed.
 */
export async function moveLink(
  tx: RepositoryFactory,
  from: FamilyMemberRow,
  kept: FamilyMemberRow,
  more: Record<string, unknown> = {},
): Promise<FamilyMemberRow> {
  const own = from.linked_account_id ? await tx.repo(C.households).findOne({ owner_account_id: from.linked_account_id }) : null;
  const mark = own?.combined_into === from.household_id ? own : null;
  await tx.repo(C.familyMembers).update(from.id, { linked_account_id: null });
  const row = await tx.repo(C.familyMembers).update(kept.id, { ...more, linked_account_id: from.linked_account_id });
  if (mark)
    await pointTo(tx, mark.id, row, {
      combined_at: mark.combined_at ?? null,
      combined_by_user_id: mark.combined_by_user_id ?? null,
      combined_by: mark.combined_by ?? null,
    });
  return row;
}

const s = (v: string | null | undefined) => v ?? '';

/** A member in the mobile Individual JSON (family members keep the full name in firstName, as the app's single "Full Name" field). */
export function toMobileMember(m: FamilyMemberRow, h: HouseholdRow) {
  return {
    individualId: m.id,
    firstName: m.full_name,
    middleName: '',
    lastName: '',
    suffix: '',
    sex: s(m.sex),
    birthdate: m.birthdate,
    civilStatus: s(m.civil_status),
    mobile: '',
    email: '',
    barangay: h.barangay,
    sitioPurok: s(h.info.sitio_purok),
    completeAddress: s(h.info.complete_address),
    occupation: s(m.occupation),
    educationalAttainment: s(m.educational_attainment),
    isSeniorCitizen: m.is_senior_citizen,
    isPWD: m.is_pwd,
    isSoloParent: m.is_solo_parent,
    isVoter: m.is_voter,
    isFourPsBeneficiary: m.is_four_ps_beneficiary,
    isFarmer: m.is_farmer ?? false,
    isFisherfolk: m.is_fisherfolk ?? false,
    rsbsaNo: m.rsbsa_no ?? null,
    fishrNo: m.fishr_no ?? null,
    fourPsSince: m.four_ps_since ?? null,
    relationshipToHead: m.relationship_to_head,
    hasMilagrosMasbateAccount: m.linked_account_id !== null,
    linkedCitizenAccountId: m.linked_account_id,
    familyId: m.family_id,
    householdId: m.household_id,
    source: m.source,
    version: m.version,
    deceasedOn: m.deceased_on ?? null,
    movedOutOn: m.moved_out_on ?? null,
    movedTo: m.moved_to ?? null,
  };
}

/** GET /citizen/household: the mobile Household + Family + member Individuals. */
export function householdBundle(h: HouseholdRow, f: FamilyRow, ind: IndividualRow, members: FamilyMemberRow[]) {
  return {
    household: {
      householdId: h.id,
      ...toMobileHousehold(ind),
      familyIds: [f.id],
      otherFamilies: h.other_families.map((o) => ({
        familyId: o.family_id,
        familyName: o.family_name,
        headName: o.head_name,
        members: o.members,
      })),
      source: h.source,
    },
    family: {
      familyId: f.id,
      familyName: f.family_name,
      headIndividualId: f.head_individual_id,
      memberIndividualIds: members.map((m) => m.id),
      householdId: h.id,
      barangay: f.barangay,
      source: f.source,
    },
    members: members.map((m) => toMobileMember(m, h)),
    counts: {
      families: 1 + h.other_families.length,
      residents: 1 + members.length + h.other_families.reduce((n, o) => n + o.members.length + (o.head_name ? 1 : 0), 0),
    },
    version: h.version,
  };
}
