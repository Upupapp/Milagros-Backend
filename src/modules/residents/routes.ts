import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { C, type ResidentAccountRow } from '../../data/collections.ts';
import { LatestVerificationStatus, residentFlags } from './flags.ts';
import { hasWords } from '../../lib/fold-text.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { normalizeMobile } from '../../ports/auth.ts';
import { assertInScope, requireStaff, scopeList, staffGuard } from '../access/service.ts';
import { fullName } from '../../lib/format-name.ts';
import { visibleBarangays, tabByKey } from '../access/engine.ts';
import { barangayFilter } from '../reference/barangay-ref.ts';
import { householdsOnPaper } from '../registry/people.ts';
import { CLASS_LABELS, fourPsSince, OPTIONS } from './options.ts';
import { InfoRequest, ProfileMobile, ResidentRecord } from './schemas.ts';
import { completeness, emergencyDto, ensureIndividual, photoState, toMobileHousehold } from './profile.ts';
import {
  citizenProfile,
  closedAtRequest,
  findResident,
  patchCitizenProfile,
  portalStatus,
  removeResidentMobile,
  residentRecord,
  saveVerifiedMobile,
  setCitizenPhoto,
  staffPatchResident,
  transferResident,
} from './service.ts';

const bearer = [{ bearerAuth: [] }];
const opt = <T extends readonly [string, ...string[]]>(values: T) => z.enum(values).nullable().optional();
const text = (max = 200) => z.string().trim().max(max).nullable().optional();
const isoDate = z.iso.date().nullable().optional();
const phone = z
  .string()
  .trim()
  .transform((v, ctx) => {
    const m = normalizeMobile(v);
    if (!m) ctx.addIssue({ code: 'custom', message: 'must be a PH mobile number (09XXXXXXXXX)' });
    return m ?? v;
  });

// ---- schemas (mobile casing for the citizen profile, portal casing for the staff registry)

const MobileIndividual = z
  .object({
    individualId: z.string(),
    firstName: z.string(),
    middleName: z.string(),
    lastName: z.string(),
    suffix: z.string(),
    sex: z.string(),
    birthdate: z.string().nullable(),
    civilStatus: z.string(),
    mobile: z.string(),
    email: z.string(),
    barangay: z.string(),
    barangayId: z.string(),
    sitioPurok: z.string(),
    completeAddress: z.string(),
    occupation: z.string(),
    educationalAttainment: z.string(),
    maidenName: z.string(),
    placeOfBirth: z.string(),
    schoolName: z.string(),
    yearOrGradeLevel: z.string(),
    degreeProgramOrCourse: z.string(),
    lastSchoolAverageGrade: z.string(),
    communityInvolvement: z.string(),
    postGraduationPlans: z.string(),
    isSeniorCitizen: z.boolean(),
    isPWD: z.boolean(),
    isSoloParent: z.boolean(),
    isVoter: z.boolean(),
    isFourPsBeneficiary: z.boolean(),
    isFarmer: z.boolean(),
    isFisherfolk: z.boolean(),
    rsbsaNo: z.string().nullable(),
    fishrNo: z.string().nullable(),
    fourPsSince: z
      .string()
      .nullable()
      .meta({ description: '4Ps member since: "YYYY" or "YYYY-MM" (the month is optional); null when not recorded' }),
    photoPath: z.null(),
    photoBytesBase64: z.null(),
    photoFileId: z.string().nullable(),
    photoRemoved: z.boolean(),
    documentPaths: z.array(z.string()),
    relationshipToHead: z.string(),
    hasMilagrosMasbateAccount: z.boolean(),
    linkedCitizenAccountId: z.string().nullable(),
    familyId: z.string().nullable(),
    householdId: z.string().nullable(),
    source: z.string(),
  })
  .meta({ id: 'MobileIndividual', description: 'The mobile Individual JSON (Individual.fromJson keys)' });

const MobileHousehold = z
  .object({
    barangay: z.string(),
    sitioPurok: z.string(),
    completeAddress: z.string(),
    housingOwnership: z.string(),
    housingType: z.string(),
    numberOfRooms: z.number().int(),
    waterSource: z.string(),
    toiletFacility: z.string(),
    electricitySource: z.string(),
    hasInternetAccess: z.boolean(),
    monthlyIncome: z.string(),
  })
  .meta({ id: 'MobileHousehold' });

const Completeness = z
  .object({
    overall: z.number().int(),
    personal: z.number().int(),
    family: z.number().int(),
    household: z.number().int(),
    sections: z.object({ personal: z.string(), family: z.string(), household: z.string() }),
  })
  .meta({
    id: 'ProfileCompleteness',
    description: 'Server-computed (mobile overallCompletionPercent: personal 40, family 30, household 30)',
  });

const PhotoState = z.object({ file_id: z.string().nullable(), next_change_allowed_at: z.string().nullable(), on_cooldown: z.boolean() });

const CitizenProfile = z
  .object({
    account: z.object({
      id: z.string(),
      resident_no: z.string(),
      status: z.string(),
      access_level: z.enum(['Verified', 'Unverified']),
      barangay: z.string(),
      barangay_id: z.string(),
    }),
    profile: z.object({
      citizenAccountId: z.string(),
      personal: MobileIndividual,
      familyName: z.string(),
      household: MobileHousehold,
      emergencyContactName: z.string(),
      emergencyContactRelationship: z.string(),
      emergencyContactNumber: z.string(),
      lastProfilePhotoChangeAt: z.string().nullable(),
    }),
    completeness: Completeness,
    mobile: ProfileMobile,
    locks: z.object({ name: z.boolean(), barangay: z.boolean() }),
    photo: PhotoState,
    version: z.number().int(),
  })
  .meta({ id: 'CitizenProfile' });

/*
 * v1.1.1: the profile PATCH body is snake_case (the documented standard); the mobile camelCase keys are still accepted
 * at every level and renamed by plugins/input-keys.ts. When both forms of one field are sent (`first_name` and
 * `firstName`), **snake_case wins** and the camelCase value is ignored, the same rule as every other route.
 */
const PersonalPatch = z
  .object({
    first_name: z.string().trim().min(1).max(80).optional(),
    middle_name: text(80),
    last_name: z.string().trim().min(1).max(80).optional(),
    suffix: text(10),
    sex: opt(OPTIONS.sex),
    birthdate: isoDate,
    civil_status: opt(OPTIONS.civilStatus),
    barangay: z.string().optional(),
    barangay_id: z.uuid().optional(),
    sitio_purok: text(100),
    complete_address: text(300),
    occupation: text(100),
    educational_attainment: opt(OPTIONS.educationalAttainment),
    maiden_name: text(80),
    place_of_birth: text(120),
    school_name: text(160),
    year_or_grade_level: text(60),
    degree_program_or_course: text(120),
    last_school_average_grade: text(20),
    community_involvement: text(500),
    post_graduation_plans: text(500),
    is_senior_citizen: z.boolean().optional(),
    is_pwd: z.boolean().optional(),
    is_solo_parent: z.boolean().optional(),
    is_voter: z.boolean().optional(),
    is_four_ps_beneficiary: z.boolean().optional(),
    is_farmer: z.boolean().optional(),
    is_fisherfolk: z.boolean().optional(),
    rsbsa_no: text(40),
    fishr_no: text(40),
    four_ps_since: fourPsSince,
  })
  .meta({
    id: 'ProfilePersonalPatch',
    description:
      'Editable Individual fields, snake_case (camelCase such as `firstName`, `isPWD` is accepted; snake_case wins if both are sent). mobile/email are account identifiers and are not edited here.',
  });

const HouseholdPatch = z
  .object({
    sitio_purok: text(100),
    complete_address: text(300),
    housing_ownership: opt(OPTIONS.housingOwnership),
    housing_type: opt(OPTIONS.housingType),
    number_of_rooms: z.number().int().min(0).max(100).nullable().optional(),
    water_source: opt(OPTIONS.waterSource),
    toilet_facility: opt(OPTIONS.toiletFacility),
    electricity_source: opt(OPTIONS.electricitySource),
    has_internet_access: z.boolean().nullable().optional(),
    monthly_income: text(40),
  })
  .meta({ id: 'ProfileHouseholdPatch' });

const ProfilePatchBody = z
  .object({
    personal: PersonalPatch.optional(),
    family_name: z.string().trim().max(80).optional(),
    household: HouseholdPatch.optional().meta({ description: 'Kept on the profile until the households entity (Sprint 10)' }),
    emergency_contact: z
      .object({ name: z.string().trim().min(1).max(120), relationship: z.string().trim().min(1).max(60), number: phone })
      .nullable()
      .optional(),
    expected_version: z.number().int().min(1).optional(),
  })
  .meta({
    id: 'ProfilePatchRequest',
    description:
      'snake_case; camelCase keys (`familyName`, `emergencyContact`, `personal.firstName`, …) are accepted and renamed. If both forms of a field are sent, the snake_case value wins.',
  });

const HistoryEntry = z
  .object({ what: z.string(), by: z.string(), at: z.string(), field: z.string(), old: z.unknown(), new: z.unknown() })
  .meta({ id: 'ResidentHistoryEntry', description: 'One profile change, newest first' });
const ResidentSaveResult = ResidentRecord.extend({ history: z.array(HistoryEntry) }).meta({ id: 'ResidentSaveResult' });

/** v1.1.2: compact flags on registry rows (and on the detail). */
const RowFlags = {
  info_requested: z.boolean().meta({
    description:
      'v1.1.2: staff asked this resident for more information and the resident has not answered yet (the detail has the full `info_request`)',
  }),
  has_open_duplicate: z
    .boolean()
    .meta({ description: 'v1.1.2: the account is in an open duplicate-accounts pair (GET /staff/duplicates)' }),
  latest_verification_status: LatestVerificationStatus,
};
const ResidentListItem = ResidentRecord.extend(RowFlags).meta({
  id: 'ResidentListItem',
  description: 'A registry row: ResidentRecord plus the v1.1.2 flags',
});

const ResidentDetail = ResidentRecord.extend({
  ...RowFlags,
  info_request: InfoRequest.nullable().meta({
    description: 'v1.1.2: the open request for more information (null when none is waiting; same shape as the resident side)',
  }),
  duplicate_status: z.enum(['open', 'settled']).nullable().meta({
    description:
      'v1.1.2: `open` if the account is in an open duplicate pair, `settled` if its pairs were all decided, null if it was never flagged',
  }),
  duplicate_id: z
    .string()
    .nullable()
    .meta({ description: 'v1.1.2: the open pair (else the latest settled one); open it with GET /staff/duplicates/{id}' }),
  closed_at_request: z.string().nullable().optional().meta({
    description: 'When the account was closed because the resident asked for deletion (a completed privacy request); null otherwise',
  }),
  completenessSections: Completeness,
  emergency: z.object({ name: z.string(), relationship: z.string(), phone: z.string() }),
  household: MobileHousehold.extend({ familyName: z.string() }),
  householdId: z
    .string()
    .nullable()
    .meta({ description: 'Open with GET /staff/households/{id} (null until the resident has encoded a household)' }),
  photo: PhotoState,
  history: z.array(HistoryEntry),
  latest_verification_id: z
    .string()
    .nullable()
    .meta({ description: 'v1.1.1: the newest verification submission (open it with GET /staff/verification/{id}); null if none' }),
}).meta({ id: 'ResidentDetail' });

const LABELS: Record<string, string> = {
  first_name: 'First name',
  middle_name: 'Middle name',
  last_name: 'Last name',
  suffix: 'Suffix',
  sex: 'Sex',
  birthdate: 'Date of birth',
  civil_status: 'Civil status',
  mobile: 'Mobile',
  email: 'Email',
  barangay: 'Barangay',
  barangay_id: 'Barangay',
  sitio_purok: 'Sitio / Purok',
  complete_address: 'Address',
  occupation: 'Occupation',
  educational_attainment: 'Education',
  family_name: 'Family name',
  photo_file_id: 'Profile photo',
  emergency_contact: 'Emergency contact',
  last_photo_change_at: 'Photo change date',
  // Sakuna step 5 (Kim, 19 Nov 2026): the sector flags and the DA/BFAR numbers read as words in the history.
  is_senior_citizen: 'Senior citizen sector',
  is_pwd: 'PWD sector',
  is_solo_parent: 'Solo parent sector',
  is_voter: 'Registered voter',
  is_four_ps_beneficiary: '4Ps sector',
  is_farmer: 'Farmer sector',
  is_fisherfolk: 'Fisherfolk sector',
  rsbsa_no: 'RSBSA number',
  fishr_no: 'FishR number',
  four_ps_since: '4Ps member since',
};

/** v1.1.1: the profile version is mirrored in an ETag so HTTP caches and clients agree with `expected_version`. */
function withProfileEtag<T extends { version: number }>(reply: FastifyReply, body: T): T {
  reply.header('etag', `"v${body.version}"`);
  return body;
}

/** Body keys are already the row's snake_case names; an empty string clears a field (except barangay). */
function personalToRow(p: z.output<typeof PersonalPatch>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) if (v !== undefined) out[k] = typeof v === 'string' && v === '' && k !== 'barangay' ? null : v;
  return out;
}
function householdToRow(h: z.output<typeof HouseholdPatch>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined) out[k] = v === '' ? null : v;
  return out;
}

export const residentRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store, clock } = app.deps;

  // ---------------------------------------------------------------- citizen

  /** The profile history staff see (detail and save reply), newest first. */
  async function historyOf(accountId: string) {
    const changes = (await store.repo(C.profileChanges).all({ account_id: accountId })).sort(
      (x, y) => y.created_at.localeCompare(x.created_at) || y.id.localeCompare(x.id),
    );
    return changes.map((c) => ({
      what: `${LABELS[c.field] ?? c.field} changed`,
      by: c.by_label,
      at: c.created_at,
      field: c.field,
      old: c.old_value,
      new: c.new_value,
    }));
  }

  app.get(
    '/citizen/profile',
    {
      schema: {
        tags: ['residents'],
        operationId: 'getCitizenProfile',
        summary: 'My resident profile (mobile ResidentProfile fields)',
        description: 'The personal record uses the mobile Individual JSON keys. Completeness is computed by the server.',
        security: bearer,
        response: { 200: CitizenProfile, ...errorResponses(401, 403, 409, 503) },
      },
    },
    async (req, reply) => withProfileEtag(reply, await citizenProfile(req)),
  );

  app.patch(
    '/citizen/profile',
    {
      schema: {
        tags: ['residents'],
        operationId: 'updateCitizenProfile',
        summary: 'Update my profile (partial)',
        description:
          'Name fields are locked after verification (409 NAME_LOCKED); a verified resident cannot change barangay (409 BARANGAY_LOCKED; the LGU transfers). Every change is kept in the profile history. `version` (also sent as the `ETag` header, `"v<version>"`) moves on any change, including the emergency contact; send it back as `expected_version` (409 VERSION_CONFLICT if stale). Body keys are snake_case; camelCase is accepted, and snake_case wins if both forms of a field are sent.',
        security: bearer,
        body: ProfilePatchBody,
        response: { 200: CitizenProfile.extend({ changed: z.array(z.string()) }), ...errorResponses(400, 401, 403, 409, 503) },
      },
    },
    async (req, reply) => {
      const b = req.body;
      return withProfileEtag(
        reply,
        await patchCitizenProfile(req, {
          ...(b.personal ? { personal: personalToRow(b.personal) } : {}),
          ...(b.family_name !== undefined ? { familyName: b.family_name } : {}),
          ...(b.household ? { household: householdToRow(b.household) } : {}),
          ...(b.emergency_contact !== undefined ? { emergencyContact: b.emergency_contact } : {}),
          ...(b.expected_version !== undefined ? { expected_version: b.expected_version } : {}),
        }),
      );
    },
  );

  app.post(
    '/citizen/profile/mobile/verified',
    {
      schema: {
        tags: ['residents'],
        operationId: 'saveVerifiedMobile',
        summary: 'Save my mobile number after verifying it with a code (BE-23)',
        description:
          'The body never carries the number. `phone_token` proves it: with Firebase auth, the ID token of a Firebase **phone** sign-in on the device ' +
          '(the app signs in with the phone credential, sends the token, then signs out of Firebase); with mock auth, the access token from POST /auth/sign-in with `method: "otp"`. ' +
          'The server reads the verified number from the token (`phone_number`), and stores it as the profile mobile with source `verified`. ' +
          'The code must have been entered in the last 10 minutes. 400 codes: `PHONE_TOKEN_INVALID` (bad or old token), `MOBILE_NOT_IN_TOKEN` (no verified number in it), ' +
          '`MOBILE_NOT_PH` (not a PH mobile). 409 `MOBILE_IN_USE`: another account already has this number verified. Advisory SMS goes to the profile mobile.',
        security: bearer,
        body: z
          .object({
            phone_token: z
              .string()
              .trim()
              .min(16)
              .max(8192)
              .meta({ description: 'Firebase ID token from phone sign-in (mock: an OTP sign-in access token)' }),
          })
          .meta({ id: 'VerifiedMobileRequest' }),
        response: { 200: CitizenProfile, ...errorResponses(400, 401, 403, 409, 501) },
      },
    },
    async (req, reply) => withProfileEtag(reply, await saveVerifiedMobile(req, req.body.phone_token)),
  );

  app.put(
    '/citizen/profile/photo',
    {
      schema: {
        tags: ['residents'],
        operationId: 'setCitizenPhoto',
        summary: 'Set my profile photo (upload with purpose profile_photo first)',
        description: 'Starts a 6-month cooldown (calendar months, as in the app); changing again sooner → 409 PHOTO_COOLDOWN.',
        security: bearer,
        body: z.object({ file_id: z.uuid() }),
        response: {
          200: z.object({ photo: PhotoState, next_change_allowed_at: z.string().nullable() }),
          ...errorResponses(400, 401, 403, 409),
        },
      },
    },
    async (req) => setCitizenPhoto(req, req.body.file_id),
  );

  app.delete(
    '/citizen/profile/photo',
    {
      schema: {
        tags: ['residents'],
        operationId: 'removeCitizenPhoto',
        summary: 'Remove my profile photo (does not start the cooldown)',
        security: bearer,
        response: { 200: z.object({ photo: PhotoState, next_change_allowed_at: z.string().nullable() }), ...errorResponses(401, 403) },
      },
    },
    async (req) => setCitizenPhoto(req, null),
  );

  // ---------------------------------------------------------------- staff

  app.get(
    '/staff/residents',
    {
      preHandler: staffGuard({ tab: 'residents', sub: 'Resident registry' }),
      schema: {
        tags: ['residents'],
        operationId: 'listResidents',
        summary: 'Resident registry (limited to your barangays)',
        description:
          '`status` matches the portal status (Verified, Unverified, Rejected) or a stored label (e.g. Pending Review). `q` matches name, resident number or mobile. ' +
          'Historical imports: `imported=true` lists only registry records staff imported from a file (source Imported, no sign-in), `imported=false` only residents who signed up; `import_id` one import.',
        security: bearer,
        querystring: z.object({
          barangay: z.string().optional(),
          barangay_id: z.uuid().optional(),
          status: z.string().optional(),
          q: z.string().trim().max(100).optional(),
          imported: z.stringbool().optional(),
          import_id: z.uuid().optional(),
          cursor: z.string().optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: {
          200: z.object({ items: z.array(ResidentListItem), total: z.number().int(), next_cursor: z.string().nullable() }),
          ...errorResponses(400, 401, 403, 409, 503),
        },
      },
    },
    async (req) => {
      const ctx = await requireStaff(req);
      if (app.deps.onboarding)
        await app.deps.onboarding.refreshRegistry(
          visibleBarangays(ctx.person, tabByKey('residents')) ?? (await store.repo(C.barangays).all()).map((b) => b.name),
        );
      const q = req.query;
      const brgy = await barangayFilter(store, { barangay: q.barangay, barangay_id: q.barangay_id });
      let accounts: ResidentAccountRow[] = await store.repo(C.residentAccounts).all(brgy ? { barangay: brgy } : {});
      accounts = scopeList(ctx.person, 'residents', accounts, (a) => a.barangay);
      if (q.status) accounts = accounts.filter((a) => a.status === q.status || portalStatus(a.status) === q.status);
      if (q.imported !== undefined) accounts = accounts.filter((a) => !!a.import_id === q.imported);
      if (q.import_id) accounts = accounts.filter((a) => a.import_id === q.import_id);
      if (q.q) {
        const needle = q.q.toLowerCase();
        const digits = needle.replace(/\D/g, '');
        accounts = accounts.filter(
          (a) =>
            hasWords(fullName(a), needle) ||
            a.resident_no.toLowerCase().includes(needle) ||
            (digits.length >= 4 && (a.mobile ?? '').includes(digits)),
        );
      }
      accounts.sort((x, y) => x.created_at.localeCompare(y.created_at) || x.id.localeCompare(y.id));
      let start = 0;
      if (q.cursor) {
        const after = Buffer.from(q.cursor, 'base64url').toString();
        start = accounts.findIndex((a) => a.id === after) + 1;
        if (start === 0) throw new AppError(400, 'INVALID_CURSOR', 'The list changed since it was loaded. Reload it and try again.');
      }
      const page = accounts.slice(start, start + q.limit);
      const items = [];
      const flags = await residentFlags(store, page);
      // E2E 10 Dec 2026 (a ~17 s first load on staging): the page's individuals in one read, not one write unit per row;
      // only an account without one yet (rare) still goes through ensureIndividual.
      const inds = new Map(
        (page.length ? await store.repo(C.individuals).find({ in: { account_id: page.map((a) => a.id) } }) : []).map((i) => [
          i.account_id,
          i,
        ]),
      );
      for (const a of page) {
        const f = flags.get(a.id)!;
        items.push({
          ...residentRecord(a, inds.get(a.id) ?? (await store.run((tx) => ensureIndividual(tx, a))), clock.now()),
          info_requested: f.info_request !== null,
          has_open_duplicate: f.duplicate_status === 'open',
          latest_verification_status: f.latest_verification_status,
        });
      }
      const more = start + q.limit < accounts.length;
      return {
        items,
        total: accounts.length,
        next_cursor: more && page.length ? Buffer.from(page[page.length - 1]!.id).toString('base64url') : null,
      };
    },
  );

  app.get(
    '/staff/residents/:id',
    {
      preHandler: staffGuard({ tab: 'residents', sub: 'Resident registry' }),
      schema: {
        tags: ['residents'],
        operationId: 'getResident',
        summary: 'One resident (record page)',
        security: bearer,
        params: z.object({ id: z.string().min(1).meta({ description: 'Account id or resident number' }) }),
        response: { 200: ResidentDetail, ...errorResponses(401, 403, 404, 409, 503) },
      },
    },
    async (req) => {
      const ctx = await requireStaff(req);
      if (app.deps.onboarding)
        await app.deps.onboarding.refreshResident(
          req.params.id,
          visibleBarangays(ctx.person, tabByKey('residents')) ?? (await store.repo(C.barangays).all()).map((b) => b.name),
        );
      const a = await findResident(store, req.params.id);
      assertInScope(ctx.person, 'residents', a.barangay);
      const ind = await store.run((tx) => ensureIndividual(tx, a));
      const e = emergencyDto(await store.repo(C.emergencyContacts).findOne({ account_id: a.id }));
      const f = (await residentFlags(store, [a])).get(a.id)!;
      const latest = (await store.repo(C.verificationSubmissions).all({ account_id: a.id })).sort(
        (x, y) => y.attempt - x.attempt || y.created_at.localeCompare(x.created_at),
      )[0];
      // The household they live in: the one they are listed in while their own is empty, as in the registry's list (2 Jan 2027).
      const own = await store.repo(C.households).findOne({ owner_account_id: a.id });
      const onPaper = own && (await householdsOnPaper(store, [a.id])).get(own.id);
      return {
        ...residentRecord(a, ind, clock.now()),
        completenessSections: completeness(ind),
        emergency: { name: e.name, relationship: e.relationship, phone: e.number },
        household: { ...toMobileHousehold(ind), familyName: ind.family_name ?? '' },
        householdId: onPaper?.lives_in ?? own?.id ?? null,
        photo: photoState(ind, clock.now()),
        history: await historyOf(a.id),
        latest_verification_id: latest?.id ?? null,
        info_requested: f.info_request !== null,
        has_open_duplicate: f.duplicate_status === 'open',
        latest_verification_status: f.latest_verification_status,
        info_request: f.info_request,
        duplicate_status: f.duplicate_status,
        duplicate_id: f.duplicate_id,
        closed_at_request: await closedAtRequest(store, a),
      };
    },
  );

  app.patch(
    '/staff/residents/:id',
    {
      preHandler: staffGuard({ tab: 'residents', sub: 'Resident registry' }),
      schema: {
        tags: ['residents'],
        operationId: 'updateResident',
        summary: 'Correct a resident’s details (needs Edit; name locked)',
        description:
          'Portal "Correct details": the name is locked (409 NAME_LOCKED); moving barangay is `POST …/transfer`. mobile/email here are contact details on the profile, not the sign-in identity. ' +
          'BE-23: a mobile number set here (a walk-in resident) is stored with source `staff` (not verified); advisory SMS uses it. ' +
          'BE-24: a number the resident verified (`mobileSource: verified`) cannot be changed or cleared here (409 `MOBILE_VERIFIED_BY_RESIDENT`); remove it with POST …/mobile/remove and a reason. ' +
          'v1.1.1: the reply also carries `history`, the same list (and shape) as GET /staff/residents/{id}, including the entries this save added.',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        body: z.object({
          birthdate: isoDate,
          sex: opt(OPTIONS.sex),
          civilStatus: opt(OPTIONS.civilStatus),
          mobile: phone.nullable().optional(),
          email: z.email().nullable().optional(),
          occupation: text(100),
          education: opt(OPTIONS.educationalAttainment),
          purok: text(100),
          address: text(300),
          classes: z.array(z.enum(CLASS_LABELS as [string, ...string[]])).optional(),
          // Sakuna step 5 (Kim, 19 Nov 2026): the RSBSA (DA) and FishR (BFAR) numbers of a farmer or fisherfolk.
          rsbsa_no: text(40),
          fishr_no: text(40),
          four_ps_since: fourPsSince,
          suffix: z.string().trim().max(10).nullable().optional().meta({
            description:
              'Standards batch 2 (optional): the suffix (Jr., Sr., III …), part of the locked name. The stored value (or empty for none) is accepted and changes nothing; any other value is 409 NAME_LOCKED.',
          }),
          name: z.unknown().optional(),
          firstName: z.unknown().optional(),
          lastName: z.unknown().optional(),
          barangay: z.unknown().optional(),
          expected_version: z.number().int().min(1).optional(),
        }),
        response: { 200: ResidentSaveResult, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => {
      const b = req.body;
      if (b.name !== undefined || b.firstName !== undefined || b.lastName !== undefined)
        throw new AppError(409, 'NAME_LOCKED', 'The name is locked. A change of name needs the resident to register again with their ID.');
      if (b.barangay !== undefined) throw new AppError(400, 'USE_TRANSFER', 'Move a resident with POST /staff/residents/{id}/transfer');
      const saved = await staffPatchResident(req, req.params.id, b as Parameters<typeof staffPatchResident>[2]);
      return { ...saved, history: await historyOf(saved.id) };
    },
  );

  app.post(
    '/staff/residents/:id/mobile/remove',
    {
      preHandler: staffGuard({ tab: 'residents', sub: 'Resident registry' }),
      schema: {
        tags: ['residents'],
        operationId: 'removeResidentMobile',
        summary: 'Remove a resident’s mobile number, with a reason (BE-24)',
        description:
          'Owner, 19 Nov 2026: staff may not overwrite a number the resident verified, but may remove it here with a reason (for example a lost or given-away SIM, or the resident asked). ' +
          'Works for any source. The number, its source and verification time are cleared; the profile history shows the change, and the audit row `resident.mobile_remove` keeps the reason. ' +
          'The resident then verifies a new number in the app (POST /citizen/profile/mobile/verified). 409 `NO_MOBILE` when there is no number; 409 `VERSION_CONFLICT` with a stale `expected_version`.',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        body: z
          .object({
            reason: z
              .string({ error: 'Give the reason for removing the number' })
              .trim()
              .min(3, { error: 'Give the reason for removing the number' })
              .max(300, { error: 'The reason must be at most 300 characters' }),
            expected_version: z.number().int().min(1).optional(),
          })
          .meta({ id: 'RemoveResidentMobileRequest' }),
        response: { 200: ResidentSaveResult, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => {
      const saved = await removeResidentMobile(req, req.params.id, req.body);
      return { ...saved, history: await historyOf(saved.id) };
    },
  );

  app.post(
    '/staff/residents/:id/transfer',
    {
      preHandler: staffGuard({ tab: 'residents', sub: 'Resident registry' }),
      schema: {
        tags: ['residents'],
        operationId: 'transferResident',
        summary: 'Move a resident to another barangay (Edit + whole-LGU scope)',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        body: z
          .object({ barangay: z.string().optional(), barangay_id: z.uuid().optional(), reason: z.string().trim().min(3).max(300) })
          .refine((b) => b.barangay !== undefined || b.barangay_id !== undefined, { message: 'barangay or barangay_id is required' }),
        response: { 200: ResidentRecord, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => transferResident(req, req.params.id, req.body),
  );
};
