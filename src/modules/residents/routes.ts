import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C, type ResidentAccountRow } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { normalizeMobile } from '../../ports/auth.ts';
import { assertInScope, requireStaff, scopeList, staffGuard } from '../access/service.ts';
import { fullName } from '../identity/service.ts';
import { barangayFilter } from '../reference/barangay-ref.ts';
import { CLASS_LABELS, OPTIONS } from './options.ts';
import { completeness, emergencyDto, ensureIndividual, photoState, toMobileHousehold } from './profile.ts';
import {
  citizenProfile, findResident, patchCitizenProfile, portalStatus, residentRecord, setCitizenPhoto, staffPatchResident, transferResident,
} from './service.ts';

const bearer = [{ bearerAuth: [] }];
const opt = <T extends readonly [string, ...string[]]>(values: T) => z.enum(values).nullable().optional();
const text = (max = 200) => z.string().trim().max(max).nullable().optional();
const isoDate = z.iso.date().nullable().optional();
const phone = z.string().trim().transform((v, ctx) => {
  const m = normalizeMobile(v);
  if (!m) ctx.addIssue({ code: 'custom', message: 'must be a PH mobile number (09XXXXXXXXX)' });
  return m ?? v;
});

// ---- schemas (mobile casing for the citizen profile, portal casing for the staff registry)

const MobileIndividual = z.object({
  individualId: z.string(), firstName: z.string(), middleName: z.string(), lastName: z.string(), suffix: z.string(), sex: z.string(),
  birthdate: z.string().nullable(), civilStatus: z.string(), mobile: z.string(), email: z.string(), barangay: z.string(), barangayId: z.string(),
  sitioPurok: z.string(), completeAddress: z.string(), occupation: z.string(), educationalAttainment: z.string(), maidenName: z.string(),
  placeOfBirth: z.string(), schoolName: z.string(), yearOrGradeLevel: z.string(), degreeProgramOrCourse: z.string(), lastSchoolAverageGrade: z.string(),
  communityInvolvement: z.string(), postGraduationPlans: z.string(), isSeniorCitizen: z.boolean(), isPWD: z.boolean(), isSoloParent: z.boolean(),
  isVoter: z.boolean(), isFourPsBeneficiary: z.boolean(), photoPath: z.null(), photoBytesBase64: z.null(), photoFileId: z.string().nullable(),
  photoRemoved: z.boolean(), documentPaths: z.array(z.string()), relationshipToHead: z.string(), hasMilagrosMasbateAccount: z.boolean(),
  linkedCitizenAccountId: z.string().nullable(), familyId: z.string().nullable(), householdId: z.string().nullable(), source: z.string(),
}).meta({ id: 'MobileIndividual', description: 'The mobile Individual JSON (Individual.fromJson keys)' });

const MobileHousehold = z.object({
  barangay: z.string(), sitioPurok: z.string(), completeAddress: z.string(), housingOwnership: z.string(), housingType: z.string(),
  numberOfRooms: z.number().int(), waterSource: z.string(), toiletFacility: z.string(), electricitySource: z.string(),
  hasInternetAccess: z.boolean(), monthlyIncome: z.string(),
}).meta({ id: 'MobileHousehold' });

const Completeness = z.object({
  overall: z.number().int(), personal: z.number().int(), family: z.number().int(), household: z.number().int(),
  sections: z.object({ personal: z.string(), family: z.string(), household: z.string() }),
}).meta({ id: 'ProfileCompleteness', description: 'Server-computed (mobile overallCompletionPercent: personal 40, family 30, household 30)' });

const PhotoState = z.object({ file_id: z.string().nullable(), next_change_allowed_at: z.string().nullable(), on_cooldown: z.boolean() });

const CitizenProfile = z.object({
  account: z.object({ id: z.string(), resident_no: z.string(), status: z.string(), access_level: z.enum(['Verified', 'Unverified']), barangay: z.string(), barangay_id: z.string() }),
  profile: z.object({
    citizenAccountId: z.string(), personal: MobileIndividual, familyName: z.string(), household: MobileHousehold,
    emergencyContactName: z.string(), emergencyContactRelationship: z.string(), emergencyContactNumber: z.string(), lastProfilePhotoChangeAt: z.string().nullable(),
  }),
  completeness: Completeness,
  locks: z.object({ name: z.boolean(), barangay: z.boolean() }),
  photo: PhotoState,
  version: z.number().int(),
}).meta({ id: 'CitizenProfile' });

const PersonalPatch = z.object({
  firstName: z.string().trim().min(1).max(80).optional(), middleName: text(80), lastName: z.string().trim().min(1).max(80).optional(), suffix: text(10),
  sex: opt(OPTIONS.sex), birthdate: isoDate, civilStatus: opt(OPTIONS.civilStatus),
  barangay: z.string().optional(), barangay_id: z.uuid().optional(),
  sitioPurok: text(100), completeAddress: text(300), occupation: text(100), educationalAttainment: opt(OPTIONS.educationalAttainment),
  maidenName: text(80), placeOfBirth: text(120), schoolName: text(160), yearOrGradeLevel: text(60), degreeProgramOrCourse: text(120),
  lastSchoolAverageGrade: text(20), communityInvolvement: text(500), postGraduationPlans: text(500),
  isSeniorCitizen: z.boolean().optional(), isPWD: z.boolean().optional(), isSoloParent: z.boolean().optional(), isVoter: z.boolean().optional(), isFourPsBeneficiary: z.boolean().optional(),
}).meta({ description: 'Editable Individual fields (mobile names). mobile/email are account identifiers and are not edited here.' });

const HouseholdPatch = z.object({
  sitioPurok: text(100), completeAddress: text(300), housingOwnership: opt(OPTIONS.housingOwnership), housingType: opt(OPTIONS.housingType),
  numberOfRooms: z.number().int().min(0).max(100).nullable().optional(), waterSource: opt(OPTIONS.waterSource), toiletFacility: opt(OPTIONS.toiletFacility),
  electricitySource: opt(OPTIONS.electricitySource), hasInternetAccess: z.boolean().nullable().optional(), monthlyIncome: text(40),
});

const ProfilePatchBody = z.object({
  personal: PersonalPatch.optional(),
  familyName: z.string().trim().max(80).optional(),
  household: HouseholdPatch.optional().meta({ description: 'Kept on the profile until the households entity (Sprint 10)' }),
  emergencyContact: z.object({ name: z.string().trim().min(1).max(120), relationship: z.string().trim().min(1).max(60), number: phone }).nullable().optional(),
  expected_version: z.number().int().min(1).optional(),
});

export const ResidentRecord = z.object({
  id: z.string(), residentNo: z.string(), name: z.string(), barangay: z.string(), barangayId: z.string(), purok: z.string(), address: z.string(),
  birthdate: z.string(), age: z.number().int().nullable(), sex: z.string(), civilStatus: z.string(), mobile: z.string(), email: z.string(),
  occupation: z.string(), education: z.string(), classes: z.array(z.string()), joined: z.string(), completeness: z.number().int(),
  status: z.enum(['Verified', 'Unverified', 'Rejected']), queue: z.string().meta({ description: 'Stored canonical status label' }),
  blocked: z.boolean(), source: z.string(), version: z.number().int(),
}).meta({ id: 'ResidentRecord', description: "The portal's ResidentRecord (core/resident-store.ts), from live data" });

const ResidentDetail = ResidentRecord.extend({
  completenessSections: Completeness,
  emergency: z.object({ name: z.string(), relationship: z.string(), phone: z.string() }),
  household: MobileHousehold.extend({ familyName: z.string() }),
  householdId: z.string().nullable().meta({ description: 'Open with GET /staff/households/{id} (null until the resident has encoded a household)' }),
  photo: PhotoState,
  history: z.array(z.object({ what: z.string(), by: z.string(), at: z.string(), field: z.string(), old: z.unknown(), new: z.unknown() })),
}).meta({ id: 'ResidentDetail' });

const LABELS: Record<string, string> = {
  first_name: 'First name', middle_name: 'Middle name', last_name: 'Last name', suffix: 'Suffix', sex: 'Sex', birthdate: 'Birth date',
  civil_status: 'Civil status', mobile: 'Mobile', email: 'Email', barangay: 'Barangay', barangay_id: 'Barangay', sitio_purok: 'Sitio / Purok',
  complete_address: 'Address', occupation: 'Occupation', educational_attainment: 'Education', family_name: 'Family name', photo_file_id: 'Profile photo',
  emergency_contact: 'Emergency contact', last_photo_change_at: 'Photo change date',
};

function mobileToRow(p: z.output<typeof PersonalPatch>) {
  const map: Record<string, string> = {
    firstName: 'first_name', middleName: 'middle_name', lastName: 'last_name', suffix: 'suffix', sex: 'sex', birthdate: 'birthdate',
    civilStatus: 'civil_status', barangay: 'barangay', barangay_id: 'barangay_id', sitioPurok: 'sitio_purok', completeAddress: 'complete_address',
    occupation: 'occupation', educationalAttainment: 'educational_attainment', maidenName: 'maiden_name', placeOfBirth: 'place_of_birth',
    schoolName: 'school_name', yearOrGradeLevel: 'year_or_grade_level', degreeProgramOrCourse: 'degree_program_or_course',
    lastSchoolAverageGrade: 'last_school_average_grade', communityInvolvement: 'community_involvement', postGraduationPlans: 'post_graduation_plans',
    isSeniorCitizen: 'is_senior_citizen', isPWD: 'is_pwd', isSoloParent: 'is_solo_parent', isVoter: 'is_voter', isFourPsBeneficiary: 'is_four_ps_beneficiary',
  };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) if (v !== undefined) out[map[k]!] = typeof v === 'string' && v === '' && k !== 'barangay' ? null : v;
  return out;
}
function householdToRow(h: z.output<typeof HouseholdPatch>) {
  const map: Record<string, string> = {
    sitioPurok: 'sitio_purok', completeAddress: 'complete_address', housingOwnership: 'housing_ownership', housingType: 'housing_type',
    numberOfRooms: 'number_of_rooms', waterSource: 'water_source', toiletFacility: 'toilet_facility', electricitySource: 'electricity_source',
    hasInternetAccess: 'has_internet_access', monthlyIncome: 'monthly_income',
  };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined) out[map[k]!] = v === '' ? null : v;
  return out;
}

export const residentRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store, clock } = app.deps;

  // ---------------------------------------------------------------- citizen

  app.get('/citizen/profile', {
    schema: {
      tags: ['residents'], operationId: 'getCitizenProfile', summary: 'My resident profile (mobile ResidentProfile fields)',
      description: 'The personal record uses the mobile Individual JSON keys. Completeness is computed by the server.',
      security: bearer, response: { 200: CitizenProfile, ...errorResponses(401, 403) },
    },
  }, async (req) => citizenProfile(req));

  app.patch('/citizen/profile', {
    schema: {
      tags: ['residents'], operationId: 'updateCitizenProfile', summary: 'Update my profile (partial)',
      description: 'Name fields are locked after verification (409 NAME_LOCKED); a verified resident cannot change barangay (409 BARANGAY_LOCKED; the LGU transfers). Every change is kept in the profile history.',
      security: bearer, body: ProfilePatchBody, response: { 200: CitizenProfile.extend({ changed: z.array(z.string()) }), ...errorResponses(400, 401, 403, 409) },
    },
  }, async (req) => {
    const b = req.body;
    return patchCitizenProfile(req, {
      ...(b.personal ? { personal: mobileToRow(b.personal) } : {}),
      ...(b.familyName !== undefined ? { familyName: b.familyName } : {}),
      ...(b.household ? { household: householdToRow(b.household) } : {}),
      ...(b.emergencyContact !== undefined ? { emergencyContact: b.emergencyContact } : {}),
      ...(b.expected_version !== undefined ? { expected_version: b.expected_version } : {}),
    });
  });

  app.put('/citizen/profile/photo', {
    schema: {
      tags: ['residents'], operationId: 'setCitizenPhoto', summary: 'Set my profile photo (upload with purpose profile_photo first)',
      description: 'Starts a 6-month cooldown (calendar months, as in the app); changing again sooner → 409 PHOTO_COOLDOWN.',
      security: bearer, body: z.object({ file_id: z.uuid() }),
      response: { 200: z.object({ photo: PhotoState, next_change_allowed_at: z.string().nullable() }), ...errorResponses(400, 401, 403, 409) },
    },
  }, async (req) => setCitizenPhoto(req, req.body.file_id));

  app.delete('/citizen/profile/photo', {
    schema: {
      tags: ['residents'], operationId: 'removeCitizenPhoto', summary: 'Remove my profile photo (does not start the cooldown)',
      security: bearer, response: { 200: z.object({ photo: PhotoState, next_change_allowed_at: z.string().nullable() }), ...errorResponses(401, 403) },
    },
  }, async (req) => setCitizenPhoto(req, null));

  // ---------------------------------------------------------------- staff

  app.get('/staff/residents', {
    preHandler: staffGuard({ tab: 'residents', sub: 'Resident registry' }),
    schema: {
      tags: ['residents'], operationId: 'listResidents', summary: 'Resident registry (limited to your barangays)',
      description: '`status` matches the portal status (Verified, Unverified, Rejected) or a stored label (e.g. Pending Review). `q` matches name, resident number or mobile.',
      security: bearer,
      querystring: z.object({
        barangay: z.string().optional(), barangay_id: z.uuid().optional(), status: z.string().optional(), q: z.string().trim().max(100).optional(),
        cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).default(50),
      }),
      response: { 200: z.object({ items: z.array(ResidentRecord), total: z.number().int(), next_cursor: z.string().nullable() }), ...errorResponses(400, 401, 403) },
    },
  }, async (req) => {
    const ctx = await requireStaff(req);
    const q = req.query;
    const brgy = await barangayFilter(store, { barangay: q.barangay, barangay_id: q.barangay_id });
    let accounts: ResidentAccountRow[] = await store.repo(C.residentAccounts).all(brgy ? { barangay: brgy } : {});
    accounts = scopeList(ctx.person, 'residents', accounts, (a) => a.barangay);
    if (q.status) accounts = accounts.filter((a) => a.status === q.status || portalStatus(a.status) === q.status);
    if (q.q) {
      const needle = q.q.toLowerCase();
      const digits = needle.replace(/\D/g, '');
      accounts = accounts.filter((a) => fullName(a).toLowerCase().includes(needle) || a.resident_no.toLowerCase().includes(needle) || (digits.length >= 4 && (a.mobile ?? '').includes(digits)));
    }
    accounts.sort((x, y) => x.created_at.localeCompare(y.created_at) || x.id.localeCompare(y.id));
    let start = 0;
    if (q.cursor) {
      const after = Buffer.from(q.cursor, 'base64url').toString();
      start = accounts.findIndex((a) => a.id === after) + 1;
      if (start === 0) throw new AppError(400, 'INVALID_CURSOR', 'Unknown cursor');
    }
    const page = accounts.slice(start, start + q.limit);
    const items = [];
    for (const a of page) items.push(residentRecord(a, await store.run((tx) => ensureIndividual(tx, a)), clock.now()));
    const more = start + q.limit < accounts.length;
    return { items, total: accounts.length, next_cursor: more && page.length ? Buffer.from(page[page.length - 1]!.id).toString('base64url') : null };
  });

  app.get('/staff/residents/:id', {
    preHandler: staffGuard({ tab: 'residents', sub: 'Resident registry' }),
    schema: {
      tags: ['residents'], operationId: 'getResident', summary: 'One resident (record page)', security: bearer,
      params: z.object({ id: z.string().min(1).meta({ description: 'Account id or resident number' }) }),
      response: { 200: ResidentDetail, ...errorResponses(401, 403, 404) },
    },
  }, async (req) => {
    const ctx = await requireStaff(req);
    const a = await findResident(store, req.params.id);
    assertInScope(ctx.person, 'residents', a.barangay);
    const ind = await store.run((tx) => ensureIndividual(tx, a));
    const e = emergencyDto(await store.repo(C.emergencyContacts).findOne({ account_id: a.id }));
    const changes = (await store.repo(C.profileChanges).all({ account_id: a.id })).sort((x, y) => y.created_at.localeCompare(x.created_at) || y.id.localeCompare(x.id));
    return {
      ...residentRecord(a, ind, clock.now()),
      completenessSections: completeness(ind),
      emergency: { name: e.name, relationship: e.relationship, phone: e.number },
      household: { ...toMobileHousehold(ind), familyName: ind.family_name ?? '' },
      householdId: (await store.repo(C.households).findOne({ owner_account_id: a.id }))?.id ?? null,
      photo: photoState(ind, clock.now()),
      history: changes.map((c) => ({ what: `${LABELS[c.field] ?? c.field} changed`, by: c.by_label, at: c.created_at, field: c.field, old: c.old_value, new: c.new_value })),
    };
  });

  app.patch('/staff/residents/:id', {
    preHandler: staffGuard({ tab: 'residents', sub: 'Resident registry' }),
    schema: {
      tags: ['residents'], operationId: 'updateResident', summary: 'Correct a resident’s details (needs Edit; name locked)',
      description: 'Portal "Correct details": the name is locked (409 NAME_LOCKED); moving barangay is `POST …/transfer`. mobile/email here are contact details on the profile, not the sign-in identity.',
      security: bearer, params: z.object({ id: z.string().min(1) }),
      body: z.object({
        birthdate: isoDate, sex: opt(OPTIONS.sex), civilStatus: opt(OPTIONS.civilStatus), mobile: phone.nullable().optional(), email: z.email().nullable().optional(),
        occupation: text(100), education: opt(OPTIONS.educationalAttainment), purok: text(100), address: text(300),
        classes: z.array(z.enum(CLASS_LABELS as [string, ...string[]])).optional(),
        name: z.unknown().optional(), firstName: z.unknown().optional(), lastName: z.unknown().optional(), barangay: z.unknown().optional(),
        expected_version: z.number().int().min(1).optional(),
      }),
      response: { 200: ResidentRecord, ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req) => {
    const b = req.body;
    if (b.name !== undefined || b.firstName !== undefined || b.lastName !== undefined) throw new AppError(409, 'NAME_LOCKED', 'The name is locked. A change of name needs the resident to register again with their ID.');
    if (b.barangay !== undefined) throw new AppError(400, 'USE_TRANSFER', 'Move a resident with POST /staff/residents/{id}/transfer');
    return staffPatchResident(req, req.params.id, b as Parameters<typeof staffPatchResident>[2]);
  });

  app.post('/staff/residents/:id/transfer', {
    preHandler: staffGuard({ tab: 'residents', sub: 'Resident registry' }),
    schema: {
      tags: ['residents'], operationId: 'transferResident', summary: 'Move a resident to another barangay (Edit + whole-LGU scope)',
      security: bearer, params: z.object({ id: z.string().min(1) }),
      body: z.object({ barangay: z.string().optional(), barangay_id: z.uuid().optional(), reason: z.string().trim().min(3).max(300) })
        .refine((b) => b.barangay !== undefined || b.barangay_id !== undefined, { message: 'barangay or barangay_id is required' }),
      response: { 200: ResidentRecord, ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req) => transferResident(req, req.params.id, req.body));

};
