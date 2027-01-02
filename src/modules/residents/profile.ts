import type { EmergencyContactRow, HouseholdInfo, IndividualRow, ResidentAccountRow } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { C } from '../../data/collections.ts';
import { manilaDate } from '../../lib/time.ts';
import { CLASSES, CLASS_LABELS, type ClassLabel } from './options.ts';

const EMPTY_HOUSEHOLD: HouseholdInfo = {
  sitio_purok: null,
  complete_address: null,
  housing_ownership: null,
  housing_type: null,
  number_of_rooms: null,
  water_source: null,
  toilet_facility: null,
  electricity_source: null,
  has_internet_access: null,
  monthly_income: null,
};

const filled = (v: unknown) => v !== null && v !== undefined && String(v).trim() !== '' && v !== '—';

/**
 * Server-computed completeness, ported from the mobile ResidentProfile (overallCompletionPercent): personal 40 %
 * (10 required fields), family 30 % (family name), household 30 % (barangay + 7 household fields).
 */
export function completeness(ind: IndividualRow) {
  const personalFlags = [
    ind.first_name,
    ind.last_name,
    ind.sex,
    ind.birthdate,
    ind.civil_status,
    ind.mobile,
    ind.barangay,
    ind.sitio_purok,
    ind.complete_address,
    ind.occupation,
  ].map(filled);
  const h = ind.household;
  const householdFlags = [
    ind.barangay,
    h.sitio_purok,
    h.complete_address,
    h.housing_ownership,
    h.housing_type,
    h.water_source,
    h.toilet_facility,
    h.electricity_source,
  ].map(filled);
  const personal = personalFlags.filter(Boolean).length / personalFlags.length;
  const family = filled(ind.family_name) ? 1 : 0;
  const household = householdFlags.filter(Boolean).length / householdFlags.length;
  const overall = Math.max(0, Math.min(100, Math.round((personal * 0.4 + family * 0.3 + household * 0.3) * 100)));
  const section = (x: number) => (x >= 1 ? 'Complete' : x > 0 ? 'In Progress' : 'Not Started');
  return {
    overall,
    personal: Math.round(personal * 100),
    family: Math.round(family * 100),
    household: Math.round(household * 100),
    sections: { personal: section(personal), family: section(family), household: section(household) },
  };
}

/** Calendar-month arithmetic like the mobile app (Aug 31 + 6 months normalises forward). */
export function addMonths(iso: string, months: number): Date {
  const d = new Date(iso);
  const out = new Date(d.getTime());
  out.setUTCMonth(out.getUTCMonth() + months);
  return out;
}
export const PHOTO_COOLDOWN_MONTHS = 6;

export function photoState(ind: IndividualRow, now: Date) {
  const next = ind.last_photo_change_at ? addMonths(ind.last_photo_change_at, PHOTO_COOLDOWN_MONTHS) : null;
  return { file_id: ind.photo_file_id, next_change_allowed_at: next ? next.toISOString() : null, on_cooldown: !!next && now < next };
}

export const classesOf = (ind: IndividualRow): ClassLabel[] => CLASS_LABELS.filter((c) => ind[CLASSES[c]]);

const s = (v: string | null | undefined) => v ?? '';

/** The mobile Individual JSON (Individual.fromJson keys). Strings are '' rather than null, as in the app. */
export function toMobileIndividual(ind: IndividualRow) {
  return {
    individualId: ind.id,
    firstName: ind.first_name,
    middleName: s(ind.middle_name),
    lastName: ind.last_name,
    suffix: s(ind.suffix),
    sex: s(ind.sex),
    birthdate: ind.birthdate,
    civilStatus: s(ind.civil_status),
    mobile: s(ind.mobile),
    email: s(ind.email),
    barangay: ind.barangay,
    barangayId: ind.barangay_id,
    sitioPurok: s(ind.sitio_purok),
    completeAddress: s(ind.complete_address),
    occupation: s(ind.occupation),
    educationalAttainment: s(ind.educational_attainment),
    maidenName: s(ind.maiden_name),
    placeOfBirth: s(ind.place_of_birth),
    schoolName: s(ind.school_name),
    yearOrGradeLevel: s(ind.year_or_grade_level),
    degreeProgramOrCourse: s(ind.degree_program_or_course),
    lastSchoolAverageGrade: s(ind.last_school_average_grade),
    communityInvolvement: s(ind.community_involvement),
    postGraduationPlans: s(ind.post_graduation_plans),
    isSeniorCitizen: ind.is_senior_citizen,
    isPWD: ind.is_pwd,
    isSoloParent: ind.is_solo_parent,
    isVoter: ind.is_voter,
    isFourPsBeneficiary: ind.is_four_ps_beneficiary,
    isFarmer: ind.is_farmer ?? false,
    isFisherfolk: ind.is_fisherfolk ?? false,
    rsbsaNo: ind.rsbsa_no ?? null,
    fishrNo: ind.fishr_no ?? null,
    fourPsSince: ind.four_ps_since ?? null,
    photoPath: null,
    photoBytesBase64: null,
    photoFileId: ind.photo_file_id,
    photoRemoved: false,
    documentPaths: [] as string[],
    relationshipToHead: '',
    hasMilagrosMasbateAccount: ind.user_id !== null,
    linkedCitizenAccountId: ind.account_id,
    familyId: null,
    householdId: null,
    source: ind.source,
  };
}

export function toMobileHousehold(ind: IndividualRow) {
  const h = ind.household;
  return {
    barangay: ind.barangay,
    sitioPurok: s(h.sitio_purok),
    completeAddress: s(h.complete_address),
    housingOwnership: s(h.housing_ownership),
    housingType: s(h.housing_type),
    numberOfRooms: h.number_of_rooms ?? 0,
    waterSource: s(h.water_source),
    toiletFacility: s(h.toilet_facility),
    electricitySource: s(h.electricity_source),
    hasInternetAccess: h.has_internet_access ?? false,
    monthlyIncome: s(h.monthly_income),
  };
}

/** A new individual from the account (registration, demo seed, or a pre-Sprint-8 account on first read). */
export function individualFromAccount(
  a: ResidentAccountRow,
  source = 'Mobile App',
): Omit<IndividualRow, 'id' | 'version' | 'created_at' | 'updated_at'> {
  return {
    account_id: a.id,
    user_id: a.user_id,
    first_name: a.first_name,
    middle_name: a.middle_name,
    last_name: a.last_name,
    suffix: a.suffix,
    sex: a.sex,
    birthdate: a.birthdate,
    civil_status: a.civil_status,
    mobile: a.mobile,
    email: a.email,
    barangay: a.barangay,
    barangay_id: a.barangay_id,
    sitio_purok: a.purok,
    complete_address: a.address,
    occupation: a.occupation,
    educational_attainment: null,
    maiden_name: null,
    place_of_birth: null,
    school_name: null,
    year_or_grade_level: null,
    degree_program_or_course: null,
    last_school_average_grade: null,
    community_involvement: null,
    post_graduation_plans: null,
    is_senior_citizen: false,
    is_pwd: false,
    is_solo_parent: false,
    is_voter: false,
    is_four_ps_beneficiary: false,
    is_farmer: false,
    is_fisherfolk: false,
    rsbsa_no: null,
    fishr_no: null,
    four_ps_since: null,
    photo_file_id: null,
    last_photo_change_at: null,
    family_name: a.last_name,
    household: { ...EMPTY_HOUSEHOLD },
    source,
  };
}

/** Loads (or lazily creates) the individual for an account. */
export async function ensureIndividual(tx: RepositoryFactory, account: ResidentAccountRow): Promise<IndividualRow> {
  const repo = tx.repo(C.individuals);
  return (await repo.findOne({ account_id: account.id })) ?? (await repo.insert(individualFromAccount(account)));
}

/** Fields mirrored onto resident_accounts (the account summary /auth/me and lists read). */
export function accountMirror(ind: IndividualRow) {
  return {
    first_name: ind.first_name,
    middle_name: ind.middle_name,
    last_name: ind.last_name,
    suffix: ind.suffix,
    sex: ind.sex as ResidentAccountRow['sex'],
    birthdate: ind.birthdate,
    civil_status: ind.civil_status,
    occupation: ind.occupation,
    barangay: ind.barangay,
    barangay_id: ind.barangay_id,
    purok: ind.sitio_purok,
    address: ind.complete_address,
    mobile: ind.mobile,
    mobile_source: ind.mobile_source ?? null,
    mobile_verified_at: ind.mobile_verified_at ?? null,
    email: ind.email,
    profile_completeness: completeness(ind).overall,
  };
}

export function emergencyDto(e: EmergencyContactRow | null) {
  return { name: e?.name ?? '', relationship: e?.relationship ?? '', number: e?.number ?? '' };
}

/** Age in whole years on the Manila day of `now`: a birthday counts from midnight in Milagros, not from 8 AM (UTC). */
export function ageOn(birthdate: string | null, now: Date): number | null {
  if (!birthdate) return null;
  const b = new Date(birthdate + (birthdate.length === 10 ? 'T00:00:00Z' : ''));
  if (Number.isNaN(b.getTime())) return null;
  const day = manilaDate(now),
    born = b.toISOString().slice(0, 10);
  return Number(day.slice(0, 4)) - b.getUTCFullYear() - (day.slice(5) < born.slice(5) ? 1 : 0);
}
