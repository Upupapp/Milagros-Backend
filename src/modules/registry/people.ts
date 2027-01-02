/**
 * The whole registry as one list of people, as the Esperanza registry keeps it (Kim, 24 Nov 2026: "everyone, like
 * Esperanza"): every resident record (signed up or imported, with an MM-RES number) and every household member, each
 * marked as such. A member linked to a resident account is that resident, so it is listed once (as the resident).
 * Members take their household's barangay, purok and address. Read only: nothing here writes.
 */
import {
  C,
  type FamilyMemberRow,
  type FamilyRow,
  type HouseholdRow,
  type IndividualRow,
  type OtherFamilyRef,
  type ResidentAccountRow,
  type Sex,
} from '../../data/collections.ts';
import type { FindQuery, RepositoryFactory } from '../../ports/repository.ts';
import type { Person } from '../access/portal/types.ts';
import { scopeList } from '../access/service.ts';
import { keptAccount } from '../duplicates/kept.ts';
import { splitFullName } from '../imports/fields.ts';
import { OPEN_HOMES } from '../residents/households.ts';
import { portalStatus } from '../residents/service.ts';
import { hasWords } from '../../lib/fold-text.ts';
import { fullName } from '../../lib/format-name.ts';
import { optionLabel } from '../../lib/display-words.ts';

export const SECTORS = ['senior', 'pwd', 'solo_parent', 'voter', 'four_ps', 'farmer', 'fisherfolk'] as const;
export type Sector = (typeof SECTORS)[number];
export const SECTOR_LABELS: Record<Sector, string> = {
  senior: 'Senior citizens (60+)',
  pwd: 'Persons with disability',
  solo_parent: 'Solo parents',
  voter: 'Registered voters',
  four_ps: '4Ps beneficiaries',
  farmer: 'Farmers',
  fisherfolk: 'Fisherfolk',
};
const SECTOR_SHORT: Record<Sector, string> = {
  senior: 'Senior',
  pwd: 'PWD',
  solo_parent: 'Solo parent',
  voter: 'Voter',
  four_ps: '4Ps',
  farmer: 'Farmer',
  fisherfolk: 'Fisherfolk',
};

/** The age groups of Esperanza's Population Summary, in its order. */
export const AGE_GROUPS = [
  { key: '0-5', label: '0-5', min: 0, max: 5 },
  { key: '6-12', label: '6-12', min: 6, max: 12 },
  { key: '13-17', label: '13-17', min: 13, max: 17 },
  { key: '18-30', label: '18-30', min: 18, max: 30 },
  { key: '31-59', label: '31-59', min: 31, max: 59 },
  { key: '60+', label: '60 and over', min: 60, max: 200 },
] as const;
export type AgeGroup = (typeof AGE_GROUPS)[number]['key'] | 'unknown';

export type Life = 'living' | 'deceased' | 'moved_out';

export interface RegistryPerson {
  key: string;
  kind: 'resident' | 'member';
  account_id: string | null;
  member_id: string | null;
  resident_no: string | null;
  first_name: string;
  middle_name: string | null;
  last_name: string;
  suffix: string | null;
  name: string;
  sex: Sex | null;
  birthdate: string | null;
  age: number | null;
  age_group: AgeGroup;
  civil_status: string | null;
  barangay: string;
  purok: string | null;
  address: string | null;
  occupation: string | null;
  education: string | null;
  sectors: Sector[];
  rsbsa_no: string | null;
  fishr_no: string | null;
  /** 4Ps member since, "YYYY" or "YYYY-MM". */
  four_ps_since: string | null;
  household_id: string | null;
  household: string | null;
  head_name: string | null;
  relationship: string | null;
  status: string;
  /** The stored label (Pending Review, Resubmitted …) for a resident record; null for a member. */
  stored_status: string | null;
  life: Life;
  deceased_on: string | null;
  moved_out_on: string | null;
  moved_to: string | null;
  imported: boolean;
  created_at: string;
}

export interface RegistryHousehold {
  id: string;
  label: string;
  head_name: string;
  head_account_id: string;
  head_resident_no: string;
  barangay: string;
  purok: string | null;
  address: string | null;
  /** Living people: the head and the members, plus other families' heads and members named on the household. */
  members: number;
  /** The same people by name, head first: "Name (Relationship)". As many as `members`. */
  names: string[];
  families: number;
  housing_ownership: string | null;
  housing_type: string | null;
  rooms: number | null;
  water: string | null;
  toilet: string | null;
  electricity: string | null;
  internet: boolean | null;
  monthly_income: string | null;
  profiled: boolean;
  imported: boolean;
  updated_at: string;
}

/** Whole years from a birthdate to a Manila day (YYYY-MM-DD); null for no or a future date. */
export function ageOn(birthdate: string | null | undefined, day: string): number | null {
  if (!birthdate || !/^\d{4}-\d{2}-\d{2}/.test(birthdate) || birthdate.slice(0, 10) > day) return null;
  const [by, bm, bd] = birthdate.slice(0, 10).split('-').map(Number) as [number, number, number];
  const [ty, tm, td] = day.split('-').map(Number) as [number, number, number];
  return ty - by - (tm < bm || (tm === bm && td < bd) ? 1 : 0);
}
export const ageGroupOf = (age: number | null): AgeGroup =>
  age === null ? 'unknown' : (AGE_GROUPS.find((g) => age >= g.min && age <= g.max)?.key ?? 'unknown');
/** The sex on record; "Prefer not" is an answer too, and only an empty one is null. */
const sexOf = (s: string | null | undefined): Sex | null => {
  const c = (s ?? '').trim().toLowerCase()[0];
  return c === 'm' || c === 'l' ? 'Male' : c === 'f' || c === 'b' ? 'Female' : c === 'p' ? 'Prefer not' : null;
};
const lifeOf = (r: { deceased_on?: string | null; moved_out_on?: string | null }): Life =>
  r.deceased_on ? 'deceased' : r.moved_out_on ? 'moved_out' : 'living';
export const sectorText = (s: readonly Sector[]) => s.map((k) => SECTOR_SHORT[k]).join(', ');

/**
 * The registry's sector rule: the record's flags, and senior also by age (60 or older on the day). The Residents
 * overview's sector filter and the verification queue's `sectors` use the same rule (owner, 7 Dec 2026).
 */
export function sectorsOf(r: Partial<IndividualRow & FamilyMemberRow>, age: number | null): Sector[] {
  const on: Record<Sector, boolean> = {
    senior: !!r.is_senior_citizen || (age !== null && age >= 60),
    pwd: !!r.is_pwd,
    solo_parent: !!r.is_solo_parent,
    voter: !!r.is_voter,
    four_ps: !!r.is_four_ps_beneficiary,
    farmer: !!r.is_farmer,
    fisherfolk: !!r.is_fisherfolk,
  };
  return SECTORS.filter((k) => on[k]);
}

/**
 * Sectors filter (owner, 7 Dec 2026): whether a record is in a sector on a Manila day, as the registry lists people: by
 * `sectorsOf`, for living people who have not moved out. Used by the Residents overview, the verification queue and the
 * households list, so all three count the same people.
 */
export function isInSector(
  r: Partial<IndividualRow & FamilyMemberRow>,
  birthdate: string | null | undefined,
  sector: Sector,
  day: string,
): boolean {
  return lifeOf(r) === 'living' && sectorsOf(r, ageOn(birthdate, day)).includes(sector);
}
/** The record fields `isInSector` reads (for a projected read). */
export const SECTOR_FIELDS = [
  'is_senior_citizen',
  'is_pwd',
  'is_solo_parent',
  'is_voter',
  'is_four_ps_beneficiary',
  'is_farmer',
  'is_fisherfolk',
  'birthdate',
  'deceased_on',
  'moved_out_on',
] as const;
type SectorRecord = Partial<Pick<IndividualRow & FamilyMemberRow, (typeof SECTOR_FIELDS)[number]>>;

/**
 * Who is in a sector among some resident accounts (with their records), households and those households' members. A
 * member linked to one of `accounts` is that resident (the account's record decides); another member is judged on its
 * own record. A household is in the sector when its head (owner account) or any member is.
 */
export function sectorMembers(
  sector: Sector,
  day: string,
  accounts: ReadonlyArray<{ id: string; birthdate: string | null }>,
  records: ReadonlyArray<SectorRecord & { account_id: string }>,
  homes: ReadonlyArray<{ id: string; owner_account_id: string }>,
  members: ReadonlyArray<SectorRecord & { id: string; household_id: string; linked_account_id: string | null }>,
) {
  const recordOf = new Map(records.map((r) => [r.account_id, r]));
  const inAccounts = new Set(
    accounts
      .filter((a) => isInSector(recordOf.get(a.id) ?? {}, recordOf.get(a.id)?.birthdate ?? a.birthdate, sector, day))
      .map((a) => a.id),
  );
  const known = new Set(accounts.map((a) => a.id));
  const inMembers = members.filter((m) =>
    m.linked_account_id && known.has(m.linked_account_id) ? inAccounts.has(m.linked_account_id) : isInSector(m, m.birthdate, sector, day),
  );
  const withMember = new Set(inMembers.map((m) => m.household_id));
  return {
    accounts: inAccounts,
    members: inMembers.map((m) => m.id),
    households: new Set(homes.filter((h) => inAccounts.has(h.owner_account_id) || withMember.has(h.id)).map((h) => h.id)),
  };
}

/**
 * Households that are only on paper (2 Jan 2027). Everybody who is added to the registry, or opens the household page in the app,
 * gets a household of their own, and it stays when staff list them as a member of another one. While it is empty (nobody listed in
 * it, no other family), they live in the other household and are counted there, once. Every list and count of households leaves it
 * out, so they all agree.
 * It counts as before when somebody is listed in it, when the two households are in different barangays (each barangay has its own
 * list), and when the person moved out of the other household. Nothing is stored: take the link away, and it is back in the lists.
 * The same for the empty household of an account that Duplicate accounts settled as somebody's second one: that person is counted
 * in the household of the account that was kept.
 * `accounts`: only the households of these people. Answers each one with its barangay and the household its owner lives in.
 */
export async function householdsOnPaper(
  tx: RepositoryFactory,
  accounts?: string[],
): Promise<Map<string, { barangay: string; lives_in: string }>> {
  const out = new Map<string, { barangay: string; lives_in: string }>();
  const members = tx.repo(C.familyMembers);
  const homes = tx.repo(C.households);
  const linked: FindQuery<FamilyMemberRow> = accounts
    ? { in: { linked_account_id: accounts } }
    : { range: { field: 'linked_account_id', gte: '' } };
  const links = await members.project(linked, ['household_id', 'linked_account_id', 'deceased_on', 'moved_out_on']);
  // Somebody who died or left the town is marked so in both records and stays listed where they lived. Marked in the other
  // household only, they left just that one.
  const left = links.filter((m) => lifeOf(m) !== 'living').map((m) => m.linked_account_id!);
  const records = left.length
    ? await tx.repo(C.individuals).project({ in: { account_id: left } }, ['account_id', 'deceased_on', 'moved_out_on'])
    : [];
  const gone = new Set(records.filter((i) => lifeOf(i) !== 'living').map((i) => i.account_id));
  const there = links.filter((m) => lifeOf(m) === 'living' || gone.has(m.linked_account_id!));
  const second = await secondAccounts(tx, accounts);
  if (!there.length && !second.size) return out;
  const joined = await homes.project({ in: { id: there.map((m) => m.household_id), ...OPEN_HOMES } }, ['id', 'barangay']);
  const barangayOf = new Map(joined.map((h) => [h.id, h.barangay]));
  const livesIn = new Map(there.map((m) => [`${m.linked_account_id} ${barangayOf.get(m.household_id)}`, m.household_id]));
  // The household of the kept account may have been combined into another one since: then they live in that one.
  const kept = second.size
    ? await homes.project({ in: { owner_account_id: [...new Set(second.values())] } }, ['id', 'owner_account_id', 'combined_into'])
    : [];
  const homeOfKept = new Map(kept.map((h) => [h.owner_account_id, h.combined_into ?? h.id]));
  const owners = new Set([...there.map((m) => m.linked_account_id!), ...second.keys()]);
  const own = await homes.find({ in: { owner_account_id: [...owners], ...OPEN_HOMES } });
  const listed = await members.project({ in: { household_id: own.map((h) => h.id) } }, ['household_id']);
  const withPeople = new Set(listed.map((m) => m.household_id));
  for (const h of own) {
    const lives_in = livesIn.get(`${h.owner_account_id} ${h.barangay}`) ?? homeOfKept.get(second.get(h.owner_account_id) ?? '');
    if (lives_in && !withPeople.has(h.id) && !(h.other_families ?? []).length) out.set(h.id, { barangay: h.barangay, lives_in });
  }
  return out;
}

/** The accounts that were settled as a second one of the same person, each with the account that was kept. */
async function secondAccounts(tx: RepositoryFactory, accounts?: string[]): Promise<Map<string, string>> {
  const pairs = await tx.repo(C.duplicateCandidates).find({ where: { status: 'settled', resolution: 'same' } });
  const asked = accounts && new Set(accounts);
  const ids = [...new Set(pairs.map((d) => d.b_account_id))].filter((id) => !asked || asked.has(id));
  const out = new Map<string, string>();
  for (const account of ids.length ? await tx.repo(C.residentAccounts).find({ in: { id: ids } }) : []) {
    const kept = await keptAccount(tx, account);
    if (kept.id !== account.id) out.set(account.id, kept.id);
  }
  return out;
}

/** One person in a household's list of names: "Ana Cruz (Spouse)"; the name alone when nothing says how they are related. */
const named = (name: string, relationship: string | null | undefined) => {
  const who = name.replace(/\s+/g, ' ').trim() || 'Name not recorded';
  const as = (relationship ?? '').trim();
  return as ? `${who} (${as})` : who;
};
/** Another family of the household, known by name only: its head, then the people named with it. */
function otherNames(f: OtherFamilyRef): string[] {
  const family = (f.family_name ?? '').trim();
  const head = !family ? 'Head of another family' : `Head of the ${/\bfamily$/i.test(family) ? family : `${family} family`}`;
  return [named(f.head_name ?? '', head), ...(f.members ?? []).map((m) => named(m.name, m.relationship))];
}

export interface Registry {
  people: RegistryPerson[];
  households: RegistryHousehold[];
}

/**
 * Everyone the staff member may see (their barangays on the Residents tab), as of a Manila day (ages, and seniors by
 * age). `barangay`: one barangay only.
 */
export async function loadRegistry(tx: RepositoryFactory, person: Person, day: string, barangay?: string): Promise<Registry> {
  let accounts: ResidentAccountRow[] = await tx.repo(C.residentAccounts).all(barangay ? { barangay } : {});
  accounts = scopeList(person, 'residents', accounts, (a) => a.barangay);
  // A record settled as the same person as another (Duplicate accounts) is that person: listed and counted once, as the
  // kept account (its household moved there when it had no sign-in).
  // E2E 10 Dec 2026: each table is read for the accounts in view only (IN on the owner), not whole; same rows, same order.
  const merged = new Set(
    (await tx.repo(C.duplicateCandidates).find({ where: { status: 'settled', resolution: 'same' } })).map((d) => d.b_account_id),
  );
  accounts = accounts.filter((x) => !merged.has(x.id));
  const ids = new Set(accounts.map((a) => a.id));
  const idList = [...ids];
  const individuals = new Map<string, IndividualRow>();
  for (const i of await tx.repo(C.individuals).find({ in: { account_id: idList } })) individuals.set(i.account_id, i);
  // A household that was combined into another one (2 Jan 2027) is left out: its people, the former head too, are members there.
  const open: HouseholdRow[] = await tx.repo(C.households).find({ in: { owner_account_id: idList, ...OPEN_HOMES } });
  const families = new Map<string, FamilyRow>();
  for (const f of await tx.repo(C.families).find({ in: { owner_account_id: idList } })) families.set(f.household_id, f);
  const members: FamilyMemberRow[] = await tx.repo(C.familyMembers).find({ in: { household_id: open.map((h) => h.id) } });
  const byAccount = new Map(accounts.map((a) => [a.id, a]));
  const memberOfLinked = new Map<string, FamilyMemberRow>();
  for (const m of members) if (m.linked_account_id) memberOfLinked.set(m.linked_account_id, m);
  // So is the empty one of somebody who is listed in another household of this list: they are a member there, not a second head.
  const onPaper = await householdsOnPaper(tx, idList);
  const households = open.filter((h) => !(onPaper.has(h.id) && memberOfLinked.has(h.owner_account_id)));
  const hhByOwner = new Map(households.map((h) => [h.owner_account_id, h]));
  const hhById = new Map(households.map((h) => [h.id, h]));

  const label = (h: HouseholdRow) => {
    const fam = families.get(h.id)?.family_name || byAccount.get(h.owner_account_id)?.last_name || 'Unnamed';
    return `${fam} household`;
  };
  const headName = (h: HouseholdRow) => {
    const a = byAccount.get(h.owner_account_id);
    return a ? fullName(a) : '';
  };

  const people: RegistryPerson[] = [];
  for (const a of accounts) {
    const ind = individuals.get(a.id);
    const age = ageOn(ind?.birthdate ?? a.birthdate, day);
    const own = hhByOwner.get(a.id);
    const linked = memberOfLinked.get(a.id);
    const hh = own ?? (linked ? hhById.get(linked.household_id) : undefined);
    people.push({
      key: `r:${a.id}`,
      kind: 'resident',
      account_id: a.id,
      member_id: null,
      resident_no: a.resident_no,
      first_name: a.first_name,
      middle_name: a.middle_name ?? null,
      last_name: a.last_name,
      suffix: a.suffix ?? null,
      name: fullName(a),
      sex: sexOf(ind?.sex ?? a.sex),
      birthdate: ind?.birthdate ?? a.birthdate ?? null,
      age,
      age_group: ageGroupOf(age),
      civil_status: ind?.civil_status ?? a.civil_status ?? null,
      barangay: a.barangay,
      purok: ind?.sitio_purok ?? a.purok ?? null,
      address: ind?.complete_address ?? a.address ?? null,
      occupation: ind?.occupation ?? a.occupation ?? null,
      education: ind?.educational_attainment ?? null,
      sectors: ind ? sectorsOf(ind, age) : sectorsOf({}, age),
      rsbsa_no: ind?.rsbsa_no ?? null,
      fishr_no: ind?.fishr_no ?? null,
      four_ps_since: ind?.four_ps_since ?? null,
      household_id: hh?.id ?? null,
      household: hh ? label(hh) : null,
      head_name: hh ? headName(hh) : null,
      relationship: own ? 'Head' : linked ? linked.relationship_to_head : null,
      status: a.blocked ? 'Blocked' : portalStatus(a.status),
      stored_status: a.status,
      life: lifeOf(ind ?? {}),
      deceased_on: ind?.deceased_on ?? null,
      moved_out_on: ind?.moved_out_on ?? null,
      moved_to: ind?.moved_to ?? null,
      imported: !!a.import_id,
      created_at: a.created_at,
    });
  }
  for (const m of members) {
    if (m.linked_account_id && ids.has(m.linked_account_id)) continue; // listed as the resident
    const h = hhById.get(m.household_id)!;
    const owner = byAccount.get(h.owner_account_id);
    const ownerInd = owner ? individuals.get(owner.id) : undefined;
    const n = splitFullName(m.full_name);
    const age = ageOn(m.birthdate, day);
    people.push({
      key: `m:${m.id}`,
      kind: 'member',
      account_id: null,
      member_id: m.id,
      resident_no: null,
      first_name: n.first,
      middle_name: n.middle,
      last_name: n.last,
      suffix: n.suffix,
      name: m.full_name.replace(/\s+/g, ' ').trim(),
      sex: sexOf(m.sex),
      birthdate: m.birthdate,
      age,
      age_group: ageGroupOf(age),
      civil_status: m.civil_status,
      barangay: h.barangay,
      purok: h.info?.sitio_purok ?? ownerInd?.sitio_purok ?? null,
      address: h.info?.complete_address ?? ownerInd?.complete_address ?? null,
      occupation: m.occupation,
      education: m.educational_attainment,
      sectors: sectorsOf(m, age),
      rsbsa_no: m.rsbsa_no ?? null,
      fishr_no: m.fishr_no ?? null,
      four_ps_since: m.four_ps_since ?? null,
      household_id: h.id,
      household: label(h),
      head_name: headName(h),
      relationship: m.relationship_to_head,
      status: 'Household member',
      stored_status: null,
      life: lifeOf(m),
      deceased_on: m.deceased_on ?? null,
      moved_out_on: m.moved_out_on ?? null,
      moved_to: m.moved_to ?? null,
      imported: m.source === 'Imported',
      created_at: m.created_at,
    });
  }
  const livingBy = new Map<string, RegistryPerson[]>();
  for (const p of people)
    if (p.household_id && p.life === 'living') {
      const list = livingBy.get(p.household_id);
      if (list) list.push(p);
      else livingBy.set(p.household_id, [p]);
    }
  // The order of the household's own page: the head, then the members as they were added.
  const memberPosition = new Map(members.map((m) => [m.id, m.position]));
  const placeOf = (p: RegistryPerson) =>
    p.relationship === 'Head'
      ? -1
      : ((p.account_id ? memberOfLinked.get(p.account_id)?.position : p.member_id ? memberPosition.get(p.member_id) : undefined) ?? 0);
  const living = (hid: string) => (livingBy.get(hid) ?? []).sort((a, b) => placeOf(a) - placeOf(b));
  const hhRows: RegistryHousehold[] = households.map((h) => {
    const a = byAccount.get(h.owner_account_id)!;
    const others = h.other_families ?? [];
    const info = h.info ?? ({} as HouseholdRow['info']);
    const names = [...living(h.id).map((p) => named(p.name, optionLabel(p.relationship))), ...others.flatMap(otherNames)];
    return {
      id: h.id,
      label: label(h),
      head_name: headName(h),
      head_account_id: a.id,
      head_resident_no: a.resident_no,
      barangay: h.barangay,
      purok: info.sitio_purok ?? null,
      address: info.complete_address ?? null,
      members: names.length,
      names,
      families: 1 + others.length,
      housing_ownership: info.housing_ownership ?? null,
      housing_type: info.housing_type ?? null,
      rooms: info.number_of_rooms ?? null,
      water: info.water_source ?? null,
      toilet: info.toilet_facility ?? null,
      electricity: info.electricity_source ?? null,
      internet: info.has_internet_access ?? null,
      monthly_income: info.monthly_income ?? null,
      profiled: !!(info.housing_ownership && info.housing_type),
      imported: h.source === 'Imported',
      updated_at: h.updated_at,
    };
  });
  return { people, households: hhRows };
}

/** Esperanza's "profiled" rule, on Milagros fields: birth date, sex, civil status, barangay and a household. */
export const isProfiled = (p: RegistryPerson) => !!(p.birthdate && p.sex && p.civil_status && p.barangay && p.household_id);

export interface PeopleFilter {
  q?: string;
  kind?: 'resident' | 'member';
  status?: string;
  sector?: Sector;
  sex?: Sex | 'not_recorded';
  age?: AgeGroup;
  life?: Life | 'all';
  imported?: boolean;
}

export function filterPeople(people: RegistryPerson[], f: PeopleFilter): RegistryPerson[] {
  const needle = f.q?.trim().toLowerCase();
  const life = f.life ?? 'living';
  return people.filter(
    (p) =>
      (life === 'all' || p.life === life) &&
      (!f.kind || p.kind === f.kind) &&
      (!f.status || p.status === f.status) &&
      (!f.sector || p.sectors.includes(f.sector)) &&
      (!f.sex || (f.sex === 'not_recorded' ? p.sex === null : p.sex === f.sex)) &&
      (!f.age || p.age_group === f.age) &&
      (f.imported === undefined || p.imported === f.imported) &&
      (!needle || hasWords(p.name, needle) || (p.resident_no ?? '').toLowerCase().includes(needle)),
  );
}

/** Registry order: barangay, then surname, first name. */
export const byName = (a: RegistryPerson, b: RegistryPerson) =>
  a.barangay.localeCompare(b.barangay) ||
  a.last_name.localeCompare(b.last_name) ||
  a.first_name.localeCompare(b.first_name) ||
  a.key.localeCompare(b.key);
