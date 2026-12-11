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
import type { RepositoryFactory } from '../../ports/repository.ts';
import { ensureIndividual, toMobileHousehold } from './profile.ts';

/** The app caps nothing; a sane bound keeps one household from growing without limit (documented). */
const MAX_MEMBERS = 30;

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
