import { hasWords } from '../../lib/fold-text.ts';
import { definedOnly } from '../../lib/objects.ts';
import { pageAfterId } from '../../lib/pagination.ts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { C, type FamilyMemberRow, type HouseholdRow, type OtherFamilyRef } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { normalizeAnswerKeys } from '../../lib/casing.ts';
import { assertCan, assertInScope, atCheckInDesk, requireStaff, scopeList, staffGuard, staffGuardOrDesk } from '../access/service.ts';
import { can, canOpenSub, canOpenTab } from '../access/engine.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange } from '../audit/no-change.ts';
import { markResidentChanged } from '../audit/personal.ts';
import { fullName } from '../../lib/format-name.ts';
import { manilaDate, manilaDays } from '../../lib/time.ts';
import { householdsOnPaper, SECTORS, sectorMembers } from '../registry/people.ts';
import { CombineAnswer, CombineBody, CombineQuery, combineHouseholds, previewCombine } from './combine.ts';
import {
  assertMemberRoom,
  assertNotDuplicate,
  assertOpenHousehold,
  assertOwnHouseholdOpen,
  combinedAlready,
  currentHousehold,
  ensureHousehold,
  homeOf,
  houseOfAnother,
  householdBundle,
  membersOf,
  myMember,
  nextPosition,
  OPEN_HOMES,
  RELATIONSHIPS,
  toMobileMember,
} from './households.ts';
import { STATUS } from '../reference/data.ts';
import { fourPsSince, keepFourPsSince, OPTIONS } from './options.ts';
import { ageOn, ensureIndividual } from './profile.ts';
import { applyIndividualPatch, findResident } from './service.ts';

const bearer = [{ bearerAuth: [] }];
const opt = <T extends readonly [string, ...string[]]>(values: T) => z.enum(values).nullable().optional();
const text = (max = 200) => z.string().trim().max(max).nullable().optional();
/** Nested objects: camelCase keys are accepted and normalized to snake_case (decision 4). */
const snakeObject = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v && typeof v === 'object' && !Array.isArray(v) ? normalizeAnswerKeys(v as Record<string, unknown>) : v), schema);

const HouseholdFields = z.object({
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
});
const OtherFamily = snakeObject(
  z.object({
    family_id: z.string().max(64).optional(),
    family_name: z.string().trim().min(1).max(80),
    head_name: z.string().trim().max(160).default(''),
    members: z
      .array(z.object({ name: z.string().trim().min(1).max(160), relationship: z.string().trim().max(60).default('') }))
      .max(30)
      .default([]),
  }),
);
const HouseholdPut = z.object({
  family_name: z.string().trim().min(1).max(80).optional(),
  household: snakeObject(HouseholdFields).optional(),
  other_families: z.array(OtherFamily).max(10).optional(),
  expected_version: z
    .number()
    .int()
    .min(1)
    .optional()
    .meta({ description: 'The household bundle `version` you last read (409 VERSION_CONFLICT if it moved)' }),
});

const memberFields = {
  full_name: z.string().trim().min(1).max(160),
  relationship_to_head: z.enum(RELATIONSHIPS),
  sex: opt(OPTIONS.sex),
  birthdate: z.iso.date().nullable().optional(),
  civil_status: opt(OPTIONS.civilStatus),
  occupation: text(100),
  educational_attainment: opt(OPTIONS.educationalAttainment),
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
};
const MemberCreate = z.object(memberFields);
const MemberPatch = z.object({
  ...Object.fromEntries(Object.entries(memberFields).map(([k, v]) => [k, (v as z.ZodType).optional()])),
  expected_version: z.number().int().min(1).optional(),
}) as unknown as z.ZodObject<
  {
    [K in keyof typeof memberFields]: z.ZodOptional<(typeof memberFields)[K]>;
  } & { expected_version: z.ZodOptional<z.ZodNumber> }
>;

const MobileMember = z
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
    sitioPurok: z.string(),
    completeAddress: z.string(),
    occupation: z.string(),
    educationalAttainment: z.string(),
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
      .meta({ description: '4Ps member since: "YYYY" or "YYYY-MM"; null when not recorded or without the 4Ps mark' }),
    relationshipToHead: z.string(),
    hasMilagrosMasbateAccount: z.boolean(),
    linkedCitizenAccountId: z.string().nullable(),
    familyId: z.string(),
    householdId: z.string(),
    source: z.string(),
    version: z.number().int(),
    deceasedOn: z.string().nullable().meta({ description: 'Set by an approved barangay update (died): the date of death; null otherwise' }),
    movedOutOn: z.string().nullable().meta({ description: 'Set by an approved barangay update (moved out): the date; null otherwise' }),
    movedTo: z.string().nullable().meta({ description: 'Where the person moved to (with movedOutOn); null otherwise' }),
  })
  .meta({ id: 'MobileFamilyMember', description: 'A family member in the mobile Individual JSON (full name in firstName, as the app)' });

const HouseholdBundle = z
  .object({
    household: z.object({
      householdId: z.string(),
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
      familyIds: z.array(z.string()),
      otherFamilies: z.array(
        z.object({
          familyId: z.string(),
          familyName: z.string(),
          headName: z.string(),
          members: z.array(z.object({ name: z.string(), relationship: z.string() })),
        }),
      ),
      source: z.string(),
    }),
    family: z.object({
      familyId: z.string(),
      familyName: z.string(),
      headIndividualId: z.string(),
      memberIndividualIds: z.array(z.string()),
      householdId: z.string(),
      barangay: z.string(),
      source: z.string(),
    }),
    members: z.array(MobileMember),
    counts: z.object({ families: z.number().int(), residents: z.number().int() }),
    options: z.object({
      relationshipToHead: z.array(z.string()),
      housingOwnership: z.array(z.string()),
      housingType: z.array(z.string()),
      waterSource: z.array(z.string()),
      toiletFacility: z.array(z.string()),
      electricitySource: z.array(z.string()),
    }),
    version: z.number().int(),
  })
  .meta({ id: 'CitizenHousehold', description: 'The mobile Household + Family + member Individuals, with the option lists' });

const STAFF_MEMBER = z.object({
  id: z.string(),
  full_name: z.string(),
  relationship_to_head: z.string(),
  sex: z.string().nullable(),
  birthdate: z.string().nullable(),
  age: z.number().int().nullable(),
  civil_status: z.string().nullable(),
  occupation: z.string().nullable(),
  educational_attainment: z.string().nullable(),
  classes: z.array(z.string()),
  rsbsa_no: z.string().nullable(),
  fishr_no: z.string().nullable(),
  four_ps_since: z
    .string()
    .nullable()
    .meta({ description: '4Ps member since: "YYYY" or "YYYY-MM"; null when not recorded or without the 4Ps mark' }),
  linked_account_id: z.string().nullable(),
  uses_app: z.boolean().meta({ description: 'Whether the linked account signs in to the app; false without one, or when staff made it' }),
  registration_channel: z
    .enum(['walk_in', 'outreach'])
    .nullable()
    .meta({ description: 'Dashboards (Q-53): how staff met a person they entered; null when not recorded or not staff-entered' }),
  version: z.number().int(),
  deceased_on: z.string().nullable().meta({ description: 'Set by an approved barangay update (died): the date of death; null otherwise' }),
  moved_out_on: z.string().nullable().meta({ description: 'Set by an approved barangay update (moved out): the date; null otherwise' }),
  moved_to: z.string().nullable().meta({ description: 'Where the person moved to (with moved_out_on); null otherwise' }),
});
const StaffHousehold = z
  .object({
    id: z.string(),
    barangay: z.string(),
    barangay_id: z.string(),
    address: z.string(),
    purok: z.string(),
    head: z.object({
      account_id: z.string(),
      resident_no: z.string(),
      name: z.string(),
      uses_app: z.boolean().meta({ description: 'Whether this person signs in to the app; false for a record that staff made' }),
    }),
    info: z.object({
      housing_ownership: z.string().nullable(),
      housing_type: z.string().nullable(),
      number_of_rooms: z.number().int().nullable(),
      water_source: z.string().nullable(),
      toilet_facility: z.string().nullable(),
      electricity_source: z.string().nullable(),
      has_internet_access: z.boolean().nullable(),
      monthly_income: z.string().nullable(),
    }),
    families: z.array(z.object({ id: z.string(), family_name: z.string(), head_name: z.string(), members: z.array(STAFF_MEMBER) })),
    other_families: z.array(
      z.object({
        family_id: z.string(),
        family_name: z.string(),
        head_name: z.string(),
        members: z.array(z.object({ name: z.string(), relationship: z.string() })),
      }),
    ),
    counts: z.object({ families: z.number().int(), residents: z.number().int() }),
    combined: z
      .array(
        z.object({
          household_id: z.string(),
          family_name: z.string(),
          head_name: z.string(),
          head_account_id: z.string(),
          at: z.string().nullable(),
        }),
      )
      .optional()
      .meta({ description: 'Households that were combined into this one; left out when there are none' }),
    updated_at: z.string(),
    version: z.number().int().meta({ description: 'v1.1.1: send back as `expected_version` on the staff household writes' }),
  })
  .meta({
    id: 'StaffHousehold',
    description: 'Household page (portal Residents → Households); staff with Edit on Households can change it (v1.1.1)',
  });

// v1.1.1 staff writes (portal A2): the same relationship list, member limit and duplicate rule as the citizen side.
const StaffHouseholdCreate = z.object({
  head: z
    .string()
    .min(1)
    .meta({ description: 'Account id or resident number of the resident who heads the household (as a resident heads their own)' }),
  family_name: z.string().trim().min(1).max(80).optional(),
  household: snakeObject(HouseholdFields).optional(),
});
const StaffHouseholdPatch = HouseholdPut.extend({
  expected_version: z
    .number()
    .int()
    .min(1)
    .optional()
    .meta({ description: 'The household `version` you last read (409 VERSION_CONFLICT if it moved)' }),
});
const linkedRef = z.string().min(1).meta({
  description: 'Account id or resident number of a resident to link to this member (same scope; not the head; one household per resident)',
});
const StaffMemberCreate = z.object({
  ...memberFields,
  full_name: memberFields.full_name
    .optional()
    .meta({ description: "Required unless `linked_account_id` is given (then it defaults to that resident's name)" }),
  linked_account_id: linkedRef.optional(),
  registration_channel: z.enum(['walk_in', 'outreach']).optional().meta({
    description:
      'Dashboards (Q-53): how staff met this person, Walk-in or Outreach. The portal form requires it; older clients that omit it are recorded as "not recorded"',
  }),
  expected_version: z.number().int().min(1).optional().meta({ description: 'The household `version` you last read' }),
});
const StaffMemberPatch = MemberPatch.extend({
  linked_account_id: linkedRef
    .nullable()
    .optional()
    .meta({ description: 'Link a resident account; null unlinks it (the member stays listed)' }),
  registration_channel: z
    .enum(['walk_in', 'outreach'])
    .optional()
    .meta({ description: 'Dashboards (QA1-13): correct how staff met a person they entered (staff-entered members only; audited)' }),
  expected_version: z
    .number()
    .int()
    .min(1)
    .optional()
    .meta({ description: 'The member `version` you last read (StaffHousehold.families[].members[].version)' }),
});
const HouseholdMemberParams = z.object({ id: z.string().min(1), memberId: z.string().min(1) });

const CLASS_OF: [keyof FamilyMemberRow, string][] = [
  ['is_senior_citizen', 'Senior Citizen'],
  ['is_pwd', 'Person with Disability (PWD)'],
  ['is_solo_parent', 'Solo Parent'],
  ['is_voter', 'Registered Voter'],
  ['is_four_ps_beneficiary', '4Ps Beneficiary'],
  ['is_farmer', 'Farmer'],
  ['is_fisherfolk', 'Fisherfolk'],
];
const OPTION_LISTS = {
  relationshipToHead: [...RELATIONSHIPS],
  housingOwnership: [...OPTIONS.housingOwnership],
  housingType: [...OPTIONS.housingType],
  waterSource: [...OPTIONS.waterSource],
  toiletFacility: [...OPTIONS.toiletFacility],
  electricitySource: [...OPTIONS.electricitySource],
};

export const householdRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store, clock, ids } = app.deps;
  const today = () => manilaDate(clock.now());
  const assertBirthdate = (b: string | null | undefined) => {
    if (b && b > today()) throw new AppError(400, 'INVALID_BIRTHDATE', 'A date of birth cannot be in the future', { field: 'birthdate' });
  };
  const logChange = async (
    tx: Parameters<Parameters<typeof store.run>[0]>[0],
    accountId: string,
    field: string,
    oldV: unknown,
    newV: unknown,
    by: { id: string; label: string },
  ) =>
    tx
      .repo(C.profileChanges)
      .insert({ account_id: accountId, field, old_value: oldV, new_value: newV, source: 'citizen', by_user_id: by.id, by_label: by.label });

  async function bundleFor(accountId: string) {
    return store.run(async (tx) => {
      const account = await tx.repo(C.residentAccounts).require(accountId);
      const { household, family, ind } = await ensureHousehold(tx, account);
      const shown = { ...household, other_families: await shownFamilies(tx, household) };
      return { ...householdBundle(shown, family, ind, await membersOf(tx, family.id)), options: OPTION_LISTS };
    });
  }
  /**
   * The families sharing the house, as the app lists them. The former head of a household that was combined into another one
   * (2 Jan 2027) still reads their OWN household here, with one line about the family they are part of now. It is never answered
   * with the other household: the app copies the head's name into the signed-in person's own profile.
   */
  async function shownFamilies(tx: Tx, h: HouseholdRow): Promise<OtherFamilyRef[]> {
    if (!h.combined_into) return h.other_families;
    const to = await homeOf(tx, await currentHousehold(tx, h));
    return to.family
      ? [{ family_id: to.family.id, family_name: to.family.family_name, head_name: fullName(to.head), members: [] }]
      : h.other_families;
  }
  /**
   * 2 Jan 2027: "4Ps member since" follows the 4Ps mark as this save leaves it: a mark that is taken away clears it, also when an
   * older app sends only the mark. Only a value that really changes stays in the patch.
   */
  const followFourPs = (m: FamilyMemberRow, patch: Partial<FamilyMemberRow>) => {
    const stored = m.four_ps_since ?? null;
    const marked = patch.is_four_ps_beneficiary ?? m.is_four_ps_beneficiary;
    const next = patch.four_ps_since !== undefined ? keepFourPsSince(marked, patch.four_ps_since, clock) : marked ? stored : null;
    delete patch.four_ps_since;
    if (next !== stored) patch.four_ps_since = next;
  };

  // ---------------------------------------------------------------- citizen

  app.get(
    '/citizen/household',
    {
      schema: {
        tags: ['residents'],
        operationId: 'getCitizenHousehold',
        summary: 'My household, family and family members',
        description:
          "Created from the profile on first read (the resident heads the family). Option lists are the app's ResidentProfileOptions.",
        security: bearer,
        response: { 200: HouseholdBundle, ...errorResponses(401, 403) },
      },
    },
    async (req) => bundleFor((await requireCitizen(req)).account.id),
  );

  app.put(
    '/citizen/household',
    {
      schema: {
        tags: ['residents'],
        operationId: 'updateCitizenHousehold',
        summary: 'Update my household facts, family name and the other families sharing it',
        description:
          'Partial: omitted parts are unchanged. `other_families` replaces the list (name-only acknowledgments, as in the app). Every change is kept in the profile history. ' +
          'A stale `expected_version` is 409 VERSION_CONFLICT only when the save would change something: the same save sent again after a lost reply answers 200 with the saved household.',
        security: bearer,
        body: HouseholdPut,
        response: { 200: HouseholdBundle, ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req) => {
      const { account, user } = await requireCitizen(req);
      const b = req.body;
      // The app has no box for the income: an older one sends it empty with every save, and what the barangay wrote would be gone.
      if (b.household && !b.household.monthly_income) delete b.household.monthly_income;
      await store.run(async (tx) => {
        const { household, ind } = await ensureHousehold(tx, account);
        // E2E 10 Dec 2026: a save whose reply was lost, sent again with the version read before it, used to be refused
        // although it had gone through. A stale version is now refused only when the save would change something; a save
        // that matches what is stored answers as saved. Throwing below undoes this unit of work's writes.
        const stale = b.expected_version !== undefined && b.expected_version !== household.version;
        const conflict = () =>
          new AppError(409, 'VERSION_CONFLICT', 'Your household changed since you opened it. Reload and try again.', {
            expected: b.expected_version,
            actual: household.version,
          });
        const by = { source: 'citizen' as const, user_id: user.id, label: fullName(account) };
        const patch: Parameters<typeof applyIndividualPatch>[3] = {};
        // Combined into another household: the house is that head's to change now.
        const another = await houseOfAnother(tx, household, ind, b);
        if (b.family_name !== undefined && !another) patch.family_name = b.family_name;
        if (b.household && !another)
          patch.household = Object.fromEntries(
            Object.entries(b.household)
              .filter(([, v]) => v !== undefined)
              .map(([k, v]) => [k, v === '' ? null : v]),
          );
        const { changed } = await applyIndividualPatch(tx, account, ind, patch, by);
        if (stale && changed.length) throw conflict();
        const different = [...changed];
        if (b.other_families !== undefined) {
          const fresh = await tx.repo(C.households).require(household.id);
          const shown = await shownFamilies(tx, fresh);
          const unchanged =
            b.other_families.length === shown.length &&
            b.other_families.every((o, i) => {
              const f = shown[i]!;
              return (
                (!o.family_id || o.family_id === f.family_id) &&
                o.family_name === f.family_name &&
                o.head_name === f.head_name &&
                isDeepStrictEqual(o.members, f.members)
              );
            });
          if (stale && !unchanged) throw conflict();
          if (stale) return markNoChange(req);
          // Combined into another household: the list is that household's now. Sent back as it was shown, it changes nothing.
          if (!unchanged) await assertOwnHouseholdOpen(tx, fresh);
          const known = new Set(fresh.other_families.map((o) => o.family_id));
          const next: OtherFamilyRef[] = fresh.combined_into
            ? fresh.other_families
            : b.other_families.map((o) => ({
                family_id: o.family_id && known.has(o.family_id) ? o.family_id : ids.uuid(),
                family_name: o.family_name,
                head_name: o.head_name,
                members: o.members,
              }));
          if (!isDeepStrictEqual(next, fresh.other_families)) {
            await tx.repo(C.households).update(fresh.id, { other_families: next });
            await logChange(tx, account.id, 'household.other_families', fresh.other_families, next, { id: user.id, label: by.label });
            different.push('other_families');
          }
        }
        if (different.length) markResidentChanged(req, different);
        else markNoChange(req);
      });
      return bundleFor(account.id);
    },
  );

  app.post(
    '/citizen/family-members',
    {
      schema: {
        tags: ['residents'],
        operationId: 'addFamilyMember',
        summary: 'Add a member to my family',
        description: `Members need no account of their own. Up to 30 members (409 MEMBER_LIMIT); the same name and date of birth twice → 409 MEMBER_EXISTS.`,
        security: bearer,
        body: MemberCreate,
        response: { 201: MobileMember, ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req, reply) => {
      const { account, user } = await requireCitizen(req);
      const b = req.body;
      assertBirthdate(b.birthdate);
      const out = await store.run(async (tx) => {
        const { household, family } = await ensureHousehold(tx, account);
        await assertOwnHouseholdOpen(tx, household);
        const members = await membersOf(tx, family.id);
        assertMemberRoom(members.length);
        assertNotDuplicate(members, b.full_name, b.birthdate ?? null);
        const m = await tx.repo(C.familyMembers).insert({
          owner_account_id: account.id,
          family_id: family.id,
          household_id: household.id,
          position: nextPosition(members),
          full_name: b.full_name,
          relationship_to_head: b.relationship_to_head,
          sex: b.sex ?? null,
          birthdate: b.birthdate ?? null,
          civil_status: b.civil_status ?? null,
          occupation: b.occupation ?? null,
          educational_attainment: b.educational_attainment ?? null,
          is_senior_citizen: b.is_senior_citizen ?? false,
          is_pwd: b.is_pwd ?? false,
          is_solo_parent: b.is_solo_parent ?? false,
          is_voter: b.is_voter ?? false,
          is_four_ps_beneficiary: b.is_four_ps_beneficiary ?? false,
          is_farmer: b.is_farmer ?? false,
          is_fisherfolk: b.is_fisherfolk ?? false,
          rsbsa_no: b.rsbsa_no ?? null,
          fishr_no: b.fishr_no ?? null,
          four_ps_since: keepFourPsSince(b.is_four_ps_beneficiary, b.four_ps_since, clock),
          linked_account_id: null,
          source: 'Mobile App',
        });
        await logChange(
          tx,
          account.id,
          'family_member.added',
          null,
          { id: m.id, full_name: m.full_name, relationship_to_head: m.relationship_to_head },
          { id: user.id, label: fullName(account) },
        );
        return { m, household };
      });
      return reply.code(201).send(toMobileMember(out.m, out.household));
    },
  );

  app.patch(
    '/citizen/family-members/:id',
    {
      schema: {
        tags: ['residents'],
        operationId: 'updateFamilyMember',
        summary: 'Edit a member of my family',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        body: MemberPatch,
        response: { 200: MobileMember, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => {
      const { account, user } = await requireCitizen(req);
      const { expected_version, ...b } = req.body;
      assertBirthdate(b.birthdate);
      return store.run(async (tx) => {
        const m = await myMember(tx, account.id, req.params.id);
        const patch = definedOnly(b) as Partial<FamilyMemberRow>;
        followFourPs(m, patch);
        if (patch.registration_channel !== undefined && m.source !== 'Admin Portal')
          throw new AppError(400, 'VALIDATION_FAILED', 'Only a person entered by staff has a registration channel', {
            field: 'registration_channel',
          });
        if (patch.full_name !== undefined || patch.birthdate !== undefined) {
          assertNotDuplicate(
            await membersOf(tx, m.family_id),
            patch.full_name ?? m.full_name,
            patch.birthdate !== undefined ? patch.birthdate : m.birthdate,
            m.id,
          );
        }
        const changed = Object.keys(patch).filter(
          (k) => !isDeepStrictEqual((m as unknown as Record<string, unknown>)[k], (patch as Record<string, unknown>)[k]),
        );
        let updated = m;
        if (changed.length || expected_version !== undefined)
          updated = await tx.repo(C.familyMembers).update(m.id, changed.length ? patch : {}, expected_version);
        if (changed.length) {
          await logChange(
            tx,
            account.id,
            'family_member.updated',
            Object.fromEntries(changed.map((k) => [k, (m as unknown as Record<string, unknown>)[k]])),
            { id: m.id, ...Object.fromEntries(changed.map((k) => [k, (patch as Record<string, unknown>)[k]])) },
            { id: user.id, label: fullName(account) },
          );
        }
        if (changed.length) markResidentChanged(req, changed);
        else markNoChange(req);
        const household = await tx.repo(C.households).require(m.household_id);
        return toMobileMember(updated, household);
      });
    },
  );

  app.delete(
    '/citizen/family-members/:id',
    {
      schema: {
        tags: ['residents'],
        operationId: 'removeFamilyMember',
        summary: 'Remove a member from my family',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        response: { 200: z.object({ id: z.string(), deleted: z.literal(true) }), ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => {
      const { account, user } = await requireCitizen(req);
      return store.run(async (tx) => {
        const m = await myMember(tx, account.id, req.params.id);
        await tx.repo(C.familyMembers).delete(m.id);
        await logChange(
          tx,
          account.id,
          'family_member.removed',
          { id: m.id, full_name: m.full_name, relationship_to_head: m.relationship_to_head },
          null,
          { id: user.id, label: fullName(account) },
        );
        return { id: m.id, deleted: true as const };
      });
    },
  );

  // ---------------------------------------------------------------- staff (read-only)

  async function staffView(h: HouseholdRow) {
    const now = clock.now();
    return store.run(async (tx) => {
      const account = await tx.repo(C.residentAccounts).require(h.owner_account_id);
      const ind = await ensureIndividual(tx, account);
      const families = await tx.repo(C.families).all({ household_id: h.id });
      const out = [];
      let residents = 0;
      for (const f of families) {
        const members = await membersOf(tx, f.id);
        const linked = members.flatMap((m) => m.linked_account_id ?? []);
        const signsIn = new Set(
          (linked.length ? await tx.repo(C.residentAccounts).find({ in: { id: linked } }) : [])
            .filter((a) => a.user_id !== null)
            .map((a) => a.id),
        );
        residents += 1 + members.length;
        out.push({
          id: f.id,
          family_name: f.family_name,
          head_name: fullName(account),
          members: members.map((m) => ({
            id: m.id,
            full_name: m.full_name,
            relationship_to_head: m.relationship_to_head,
            sex: m.sex,
            birthdate: m.birthdate,
            age: ageOn(m.birthdate, now),
            civil_status: m.civil_status,
            occupation: m.occupation,
            educational_attainment: m.educational_attainment,
            classes: CLASS_OF.filter(([k]) => m[k] === true).map(([, l]) => l),
            rsbsa_no: m.rsbsa_no ?? null,
            fishr_no: m.fishr_no ?? null,
            four_ps_since: m.four_ps_since ?? null,
            linked_account_id: m.linked_account_id,
            uses_app: !!m.linked_account_id && signsIn.has(m.linked_account_id),
            registration_channel: m.registration_channel ?? null,
            version: m.version,
            deceased_on: m.deceased_on ?? null,
            moved_out_on: m.moved_out_on ?? null,
            moved_to: m.moved_to ?? null,
          })),
        });
      }
      residents += h.other_families.reduce((n, o) => n + o.members.length + (o.head_name ? 1 : 0), 0);
      const combined = [];
      for (const closed of await tx.repo(C.households).find({ where: { combined_into: h.id } })) {
        const was = await homeOf(tx, closed);
        combined.push({
          household_id: closed.id,
          family_name: was.family?.family_name ?? '',
          head_name: fullName(was.head),
          head_account_id: was.head.id,
          at: closed.combined_at ?? null,
        });
      }
      const { sitio_purok, complete_address, ...info } = h.info;
      return {
        id: h.id,
        barangay: h.barangay,
        barangay_id: h.barangay_id,
        address: complete_address ?? ind.complete_address ?? '',
        purok: sitio_purok ?? ind.sitio_purok ?? '',
        head: { account_id: account.id, resident_no: account.resident_no, name: fullName(account), uses_app: account.user_id !== null },
        info,
        families: out,
        other_families: h.other_families,
        counts: { families: families.length + h.other_families.length, residents },
        ...(combined.length ? { combined } : {}),
        updated_at: h.updated_at,
        version: h.version,
      };
    });
  }

  app.get(
    '/staff/households',
    {
      preHandler: staffGuard({ tab: 'residents', sub: 'Households' }),
      schema: {
        tags: ['residents'],
        operationId: 'listHouseholds',
        summary: 'Households (limited to your barangays)',
        security: bearer,
        description:
          "Sorted by family name. v1.1.1: `cursor` paging (pass the reply's `next_cursor` back; the first page is unchanged). Optional `sector` (owner, 7 Dec 2026): only households with at least one member (the head included) in that sector, as GET /staff/resident-analytics counts them.",
        querystring: z.object({
          barangay: z.string().optional(),
          q: z.string().trim().max(100).optional(),
          sector: z.enum(SECTORS).optional().meta({
            description:
              "Sectors filter (owner, 7 Dec 2026): only households with at least one member (the head included) in this sector, by the registry's rule (the record's flags; senior also by age 60+; living people who have not moved out). Any other value is 400 VALIDATION_FAILED",
          }),
          cursor: z.string().optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string(),
                barangay: z.string(),
                family_name: z.string(),
                head_name: z.string(),
                resident_no: z.string(),
                purok: z.string().meta({ description: 'Purok or sitio; empty when not recorded' }),
                members: z.number().int(),
                found_member: z.string().nullable().meta({
                  description: 'With `q`: the member who has the searched name or resident number, when it is not the head; null otherwise',
                }),
                updated_at: z.string(),
              }),
            ),
            total: z.number().int(),
            next_cursor: z.string().nullable(),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => {
      const ctx = await requireStaff(req);
      // A household that was combined into another one is listed there.
      const where = req.query.barangay ? { barangay: req.query.barangay } : {};
      let rows = await store.repo(C.households).find({ where, in: OPEN_HOMES });
      rows = scopeList(ctx.person, 'residents', rows, (h) => h.barangay);
      // The empty household of somebody who is listed in another one is left out, as in the counts and the files (2 Jan 2027).
      const onPaper = await householdsOnPaper(store);
      rows = rows.filter((h) => !onPaper.has(h.id));
      if (req.query.sector && rows.length) {
        // Sectors filter: the heads, the residents linked as members (within the person's barangays) and the members.
        const members = await store.repo(C.familyMembers).find({ in: { household_id: rows.map((h) => h.id) } });
        const ids = [...new Set([...rows.map((h) => h.owner_account_id), ...members.flatMap((m) => m.linked_account_id ?? [])])];
        const accounts = scopeList(
          ctx.person,
          'residents',
          await store.repo(C.residentAccounts).find({ in: { id: ids } }),
          (a) => a.barangay,
        );
        const records = accounts.length ? await store.repo(C.individuals).find({ in: { account_id: accounts.map((a) => a.id) } }) : [];
        const inSector = sectorMembers(req.query.sector, manilaDate(clock.now()), accounts, records, rows, members).households;
        rows = rows.filter((h) => inSector.has(h.id));
      }
      const items = [];
      for (const h of rows) {
        const f = await store.repo(C.families).findOne({ household_id: h.id });
        const a = await store.repo(C.residentAccounts).get(h.owner_account_id);
        if (!f || !a) continue;
        items.push({
          id: h.id,
          barangay: h.barangay,
          family_name: f.family_name,
          head_name: fullName(a),
          resident_no: a.resident_no,
          purok: h.info.sitio_purok || a.purok || '',
          members: (await store.repo(C.familyMembers).count({ family_id: f.id })) + 1,
          found_member: null as string | null,
          updated_at: h.updated_at,
        });
      }
      const needle = req.query.q?.toLowerCase();
      let filtered = items;
      if (needle) {
        // Anybody who lives there is found too, not only the head (2 Jan 2027: after two households are combined, the former head is a member).
        const living = new Map<string, Array<{ name: string; no: string }>>();
        const listed = items.length ? await store.repo(C.familyMembers).find({ in: { household_id: items.map((i) => i.id) } }) : [];
        const linked = [...new Set(listed.flatMap((m) => m.linked_account_id ?? []))];
        const numbers = new Map(
          (linked.length ? await store.repo(C.residentAccounts).find({ in: { id: linked } }) : []).map((a) => [a.id, a.resident_no]),
        );
        for (const m of listed) {
          if (m.deceased_on || m.moved_out_on) continue;
          const own = living.get(m.household_id) ?? [];
          own.push({ name: m.full_name, no: numbers.get(m.linked_account_id ?? '') ?? '' });
          living.set(m.household_id, own);
        }
        filtered = items.flatMap((i) => {
          if (hasWords(i.family_name, needle) || hasWords(i.head_name, needle) || i.resident_no.toLowerCase().includes(needle)) return [i];
          const who = living.get(i.id)?.find((m) => hasWords(m.name, needle) || m.no.toLowerCase().includes(needle));
          return who ? [{ ...i, found_member: who.name }] : [];
        });
      }
      filtered.sort((x, y) => x.family_name.localeCompare(y.family_name) || x.id.localeCompare(y.id));
      return { ...pageAfterId(filtered, req.query.cursor, req.query.limit), total: filtered.length };
    },
  );

  app.get(
    '/staff/households/:id',
    {
      preHandler: staffGuardOrDesk({ tab: 'residents', sub: 'Households' }),
      schema: {
        tags: ['residents'],
        operationId: 'getHousehold',
        summary: 'One household (read-only page)',
        description:
          "Scoped by the household's barangay. The check-in desk opens only a family staff added in the last 24 hours. `id` is the household id, or the head's account id / resident number. A household that was combined into another one opens that one.",
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        response: { 200: StaffHousehold, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => {
      const ctx = await requireStaff(req);
      let h = await store.repo(C.households).get(req.params.id);
      if (!h) {
        const account = await findResident(store, req.params.id).catch((err: unknown) => {
          if (err instanceof AppError && err.statusCode === 404) return null;
          throw err;
        });
        if (account) {
          assertInScope(ctx.person, 'residents', account.barangay);
          h = (await store.run((tx) => ensureHousehold(tx, account))).household;
        }
      }
      if (!h) throw new AppError(404, 'NOT_FOUND', `No household "${req.params.id}"`);
      h = await currentHousehold(store, h);
      assertInScope(ctx.person, 'residents', h.barangay);
      if (!canOpenSub(ctx.person, 'residents', 'households')) await assertJustAdded(store, h);
      return staffView(h);
    },
  );

  // Household page charts (owner, 7 Dec 2026): the Dokyu requests and Tulong applications of the household's people who
  // have an account (the head, and members linked to a resident account), as GET /staff/residents/{id}/requests
  // attributes them to each person, over the last `months` calendar months.
  app.get(
    '/staff/households/:id/applications',
    {
      preHandler: staffGuard({ tab: 'residents', sub: 'Households' }),
      schema: {
        tags: ['residents'],
        operationId: 'getHouseholdApplications',
        summary: "The Dokyu requests and Tulong applications of a household's members (household page charts)",
        description:
          "Scoped by the household's barangay, as GET /staff/households/{id}. `id` is the household id, or the head's account id / " +
          'resident number. The people read are the head and each member linked to a resident account whose barangay is in your ' +
          'scope; their requests are the ones GET /staff/residents/{id}/requests lists for each of them (filed by them, and past ' +
          'imported records linked to them; unlinked possible matches are not included). Only requests submitted in the last ' +
          '`months` calendar months (Manila time, the current month included; default 12) are counted, newest first. As on the ' +
          'resident: Dokyu needs the Dokyu tab and Tulong the Tulong tab; a kind you cannot open is left out of `items`, its ' +
          '`counts` entry is null and it is named in `withheld`. `released_centavos`: the cash released (payouts and imported ' +
          'releases) on the Tulong items counted; null when Tulong is withheld. Statuses are the stored request statuses.',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        querystring: z.object({ months: z.coerce.number().int().min(1).max(36).default(12) }),
        response: {
          200: z.object({
            household_id: z.string(),
            months: z.number().int(),
            from: z.string().meta({ description: 'First Manila date counted (YYYY-MM-DD): the 1st of the month `months - 1` months ago' }),
            as_of: z.string().meta({ description: 'When the reply was made (ISO timestamp)' }),
            accounts: z.number().int().meta({ description: 'How many of the household’s people with an account were read' }),
            items: z.array(
              z.object({
                id: z.string(),
                reference_no: z.string(),
                kind: z.enum(['dokyu', 'tulong']),
                service: z.string(),
                status: z.string(),
                submitted_at: z.string(),
                closed_at: z.string().nullable(),
                source: z.string(),
                amount_centavos: z.number().int().nullable(),
                member: z.object({
                  member_id: z.string().nullable().meta({ description: 'The family member id; null for the head of household' }),
                  account_id: z.string(),
                  name: z.string(),
                  relationship: z.string().meta({ description: '"Head", or the member’s relationship to the head' }),
                }),
              }),
            ),
            counts: z.object({
              dokyu: z.record(z.string(), z.number().int()).nullable(),
              tulong: z.record(z.string(), z.number().int()).nullable(),
            }),
            released_centavos: z.number().int().nullable(),
            withheld: z.array(z.enum(['dokyu', 'tulong'])),
          }),
          ...errorResponses(400, 401, 403, 404),
        },
      },
    },
    async (req) => {
      const ctx = await requireStaff(req);
      let h = await store.repo(C.households).get(req.params.id);
      if (!h) {
        const account = await findResident(store, req.params.id).catch((err: unknown) => {
          if (err instanceof AppError && err.statusCode === 404) return null;
          throw err;
        });
        if (account) h = await store.repo(C.households).findOne({ owner_account_id: account.id });
      }
      if (!h) throw new AppError(404, 'NOT_FOUND', `No household "${req.params.id}"`);
      h = await currentHousehold(store, h);
      assertInScope(ctx.person, 'residents', h.barangay);
      const now = clock.now();
      const kinds = (['dokyu', 'tulong'] as const).filter((k) => canOpenTab(ctx.person, k));
      const withheld = (['dokyu', 'tulong'] as const).filter((k) => !kinds.includes(k));
      const months = req.query.months;
      const [y, m] = manilaDate(now).split('-').map(Number) as [number, number];
      const start = new Date(Date.UTC(y, m - 1 - (months - 1), 1)).toISOString().slice(0, 10);
      const since = manilaDays(start).gte!;

      // Who: the head, then the members linked to an account (within the person's barangays).
      const members = await store.repo(C.familyMembers).all({ household_id: h.id });
      const who = new Map<string, { member_id: string | null; name: string; relationship: string }>();
      const accounts = scopeList(
        ctx.person,
        'residents',
        await store.repo(C.residentAccounts).find({
          in: { id: [h.owner_account_id, ...members.flatMap((x) => x.linked_account_id ?? [])] },
        }),
        (a) => a.barangay,
      );
      for (const a of accounts)
        if (a.id === h.owner_account_id) who.set(a.id, { member_id: null, name: fullName(a), relationship: 'Head' });
      for (const x of members)
        if (x.linked_account_id && accounts.some((a) => a.id === x.linked_account_id) && !who.has(x.linked_account_id))
          who.set(x.linked_account_id, { member_id: x.id, name: x.full_name, relationship: x.relationship_to_head });

      const rows =
        who.size && kinds.length
          ? (await store.repo(C.requests).find({ in: { applicant_account_id: [...who.keys()] } }))
              .filter((r) => (kinds as readonly string[]).includes(r.kind) && r.submitted_at >= since)
              .sort((a, b) => b.submitted_at.localeCompare(a.submitted_at) || a.id.localeCompare(b.id))
          : [];
      const payouts = rows.length
        ? new Map((await store.repo(C.tulongPayouts).find({ in: { request_id: rows.map((r) => r.id) } })).map((p) => [p.request_id, p]))
        : new Map<string, { amount_centavos: number | null }>();
      const items = rows.map((r) => ({
        id: r.id,
        reference_no: r.reference_no,
        kind: r.kind,
        service: r.type_name,
        status: r.status,
        submitted_at: r.submitted_at,
        closed_at: r.closed_at,
        source: r.source,
        amount_centavos: payouts.get(r.id)?.amount_centavos ?? r.imported?.amount_centavos ?? null,
        member: { account_id: r.applicant_account_id!, ...who.get(r.applicant_account_id!)! },
      }));
      const countOf = (k: 'dokyu' | 'tulong') =>
        kinds.includes(k)
          ? items.filter((i) => i.kind === k).reduce<Record<string, number>>((o, i) => ({ ...o, [i.status]: (o[i.status] ?? 0) + 1 }), {})
          : null;
      return {
        household_id: h.id,
        months,
        from: start,
        as_of: now.toISOString(),
        accounts: who.size,
        items,
        counts: { dokyu: countOf('dokyu'), tulong: countOf('tulong') },
        released_centavos: kinds.includes('tulong')
          ? items
              .filter((i) => i.kind === 'tulong' && ([STATUS.released, STATUS.completed] as string[]).includes(i.status))
              .reduce((sum, i) => sum + (i.amount_centavos ?? 0), 0)
          : null,
        withheld,
      };
    },
  );

  // ---------------------------------------------------------------- staff writes (v1.1.1, portal A2)

  type Tx = Parameters<Parameters<typeof store.run>[0]>[0];
  const HH = { tab: 'residents', sub: 'Households' } as const;
  const staffLog = (tx: Tx, accountId: string, field: string, oldV: unknown, newV: unknown, by: { id: string; label: string }) =>
    tx
      .repo(C.profileChanges)
      .insert({ account_id: accountId, field, old_value: oldV, new_value: newV, source: 'staff', by_user_id: by.id, by_label: by.label });

  /**
   * What the check-in desk may open and add members to (decided 26 Dec 2026): the household of someone staff added in the last
   * 24 hours, who has no sign-in. Everyone else's household stays with whoever edits Households.
   */
  async function assertJustAdded(tx: Tx, h: HouseholdRow) {
    const head = await tx.repo(C.residentAccounts).require(h.owner_account_id);
    if (head.user_id !== null || clock.now().getTime() - Date.parse(head.created_at) > 24 * 60 * 60 * 1000)
      throw new AppError(403, 'NO_ACCESS', 'Only a family added at the check-in desk today opens here. Ask whoever edits Households.', {
        tab: 'residents',
        sub: 'Households',
      });
  }
  /** Scope + the Edit action on Households (a View-only grant cannot write). */
  async function editor(req: Parameters<typeof requireStaff>[0], barangay: string) {
    const ctx = await requireStaff(req);
    assertInScope(ctx.person, 'residents', barangay);
    assertCan(ctx.person, 'residents', 'Households', 'Edit');
    return ctx;
  }
  async function householdOf(tx: Tx, id: string): Promise<HouseholdRow> {
    const h = await tx.repo(C.households).get(id);
    if (!h) throw new AppError(404, 'NOT_FOUND', `No household "${id}"`);
    return h;
  }
  /** The household a save changes: one that was combined into another is changed there (409 HOUSEHOLD_COMBINED). */
  async function openHousehold(tx: Tx, id: string): Promise<HouseholdRow> {
    const h = await householdOf(tx, id);
    await assertOpenHousehold(tx, h);
    return h;
  }
  const assertVersion = (expected: number | undefined, actual: number, what: string) => {
    if (expected !== undefined && expected !== actual)
      throw new AppError(409, 'VERSION_CONFLICT', `The ${what} changed since you opened it. Reload and try again.`, { expected, actual });
  };
  /** A resident linked as a member: in scope, not the head, and not already in a household (theirs or as a member). */
  async function linkable(tx: Tx, ctx: Awaited<ReturnType<typeof requireStaff>>, ref: string, h: HouseholdRow, exceptMemberId?: string) {
    const acc = await findResident(tx, ref);
    assertInScope(ctx.person, 'residents', acc.barangay);
    if (acc.id === h.owner_account_id)
      throw new AppError(409, 'HEAD_CANNOT_BE_MEMBER', 'The head of the household is not listed as a member of it');
    const linked = (await tx.repo(C.familyMembers).all({ linked_account_id: acc.id })).filter((m) => m.id !== exceptMemberId);
    if (linked.length)
      throw new AppError(409, 'ALREADY_LINKED', `${fullName(acc)} is already a member of a household`, {
        member_id: linked[0]!.id,
        household_id: linked[0]!.household_id,
      });
    const own = await tx.repo(C.households).findOne({ owner_account_id: acc.id });
    if (own && (await tx.repo(C.familyMembers).count({ household_id: own.id })) > 0)
      throw new AppError(409, 'HEADS_HOUSEHOLD', `${fullName(acc)} heads a household with members`, { household_id: own.id });
    return acc;
  }

  app.post(
    '/staff/households',
    {
      preHandler: staffGuard(HH),
      schema: {
        tags: ['residents'],
        operationId: 'createHousehold',
        summary: 'Create a household headed by a resident (v1.1.1)',
        description:
          "Needs Edit on Households and the head's barangay in scope. The head's profile household facts and family name are set from the body (kept in the profile history). " +
          '409 HOUSEHOLD_EXISTS if the resident already heads one, ALREADY_LINKED if they are a member of another. Audited.',
        security: bearer,
        body: StaffHouseholdCreate,
        response: { 201: StaffHousehold, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      const b = req.body;
      const account = await findResident(store, b.head);
      const ctx = await editor(req, account.barangay);
      const h = await store.run(async (tx) => {
        const existing = await tx.repo(C.households).findOne({ owner_account_id: account.id });
        // Somebody whose own household was combined into another one is a member there: removed there first, theirs opens again.
        if (existing && !existing.combined_into)
          throw new AppError(409, 'HOUSEHOLD_EXISTS', `${fullName(account)} already heads a household`, { id: existing.id });
        const asMember = await tx.repo(C.familyMembers).findOne({ linked_account_id: account.id });
        if (asMember)
          throw new AppError(409, 'ALREADY_LINKED', `${fullName(account)} is already a member of a household`, {
            member_id: asMember.id,
            household_id: asMember.household_id,
          });
        if (existing) throw await combinedAlready(tx, existing);
        const { ind } = await ensureHousehold(tx, account);
        const patch: Parameters<typeof applyIndividualPatch>[3] = {};
        if (b.family_name !== undefined) patch.family_name = b.family_name;
        if (b.household)
          patch.household = Object.fromEntries(
            Object.entries(b.household)
              .filter(([, v]) => v !== undefined)
              .map(([k, v]) => [k, v === '' ? null : v]),
          );
        await applyIndividualPatch(tx, account, ind, patch, { source: 'staff', user_id: ctx.user.id, label: ctx.actor.name });
        const created = (await tx.repo(C.households).findOne({ owner_account_id: account.id }))!;
        await appendAudit(tx, req, {
          action: 'household.create',
          entity: 'household',
          entity_id: created.id,
          before: null,
          after: { head: account.id, family_name: b.family_name ?? null, household: b.household ?? null },
        });
        return created;
      });
      return reply.code(201).send(await staffView(await store.repo(C.households).require(h.id)));
    },
  );

  app.patch(
    '/staff/households/:id',
    {
      preHandler: staffGuard(HH),
      schema: {
        tags: ['residents'],
        operationId: 'updateHousehold',
        summary: 'Edit a household: facts, family name, other families (v1.1.1)',
        description:
          "Same fields and rules as PUT /citizen/household, partial. Needs Edit on Households; scoped by the household's barangay. Kept in the head's profile history and audited.",
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        body: StaffHouseholdPatch,
        response: { 200: StaffHousehold, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => {
      const b = req.body;
      const h0 = await householdOf(store, req.params.id);
      const ctx = await editor(req, h0.barangay);
      await store.run(async (tx) => {
        const h = await openHousehold(tx, req.params.id);
        assertVersion(b.expected_version, h.version, 'household');
        const account = await tx.repo(C.residentAccounts).require(h.owner_account_id);
        const before = { info: h.info, other_families: h.other_families };
        const { household, ind } = await ensureHousehold(tx, account);
        const by = { source: 'staff' as const, user_id: ctx.user.id, label: ctx.actor.name };
        const patch: Parameters<typeof applyIndividualPatch>[3] = {};
        if (b.family_name !== undefined) patch.family_name = b.family_name;
        if (b.household)
          patch.household = Object.fromEntries(
            Object.entries(b.household)
              .filter(([, v]) => v !== undefined)
              .map(([k, v]) => [k, v === '' ? null : v]),
          );
        const { changed } = await applyIndividualPatch(tx, account, ind, patch, by);
        let othersChanged = false;
        if (b.other_families !== undefined) {
          const fresh = await tx.repo(C.households).require(household.id);
          const known = new Set(fresh.other_families.map((o) => o.family_id));
          const next: OtherFamilyRef[] = b.other_families.map((o) => ({
            family_id: o.family_id && known.has(o.family_id) ? o.family_id : ids.uuid(),
            family_name: o.family_name,
            head_name: o.head_name,
            members: o.members,
          }));
          if (!isDeepStrictEqual(next, fresh.other_families)) {
            await tx.repo(C.households).update(fresh.id, { other_families: next });
            othersChanged = true;
            await staffLog(tx, account.id, 'household.other_families', fresh.other_families, next, {
              id: ctx.user.id,
              label: ctx.actor.name,
            });
          }
        }
        // v1.1.2: nothing changed → no-op (no version bump, no audit row).
        if (!changed.length && !othersChanged) {
          markNoChange(req);
          return;
        }
        const after = await tx.repo(C.households).require(h.id);
        await appendAudit(tx, req, {
          action: 'household.update',
          entity: 'household',
          entity_id: h.id,
          before: { ...before, family_name: b.family_name === undefined ? null : (ind.family_name ?? ind.last_name) },
          after: { info: after.info, other_families: after.other_families, family_name: b.family_name ?? null },
        });
      });
      return staffView(await store.repo(C.households).require(req.params.id));
    },
  );

  app.post(
    '/staff/households/:id/members',
    {
      preHandler: staffGuardOrDesk(HH),
      schema: {
        tags: ['residents'],
        operationId: 'addHouseholdMember',
        summary: 'Add a member, optionally linked to a resident account (v1.1.1)',
        description:
          'Same rules as POST /citizen/family-members (relationship list, 30 members → 409 MEMBER_LIMIT, same name and date of birth → 409 MEMBER_EXISTS, no future date of birth). ' +
          '`linked_account_id` links a resident (in scope; 409 HEAD_CANNOT_BE_MEMBER, ALREADY_LINKED, HEADS_HOUSEHOLD); name, sex and date of birth default from them. Needs Edit on Households; the check-in desk may add members, not linked ones, to a family staff added in the last 24 hours. Audited.',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        body: StaffMemberCreate,
        response: { 201: StaffHousehold, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      const { expected_version, linked_account_id, registration_channel, ...b } = req.body;
      const h0 = await householdOf(store, req.params.id);
      const staff = await requireStaff(req);
      const desk = !can(staff.person, 'residents', 'Households', 'Edit') && atCheckInDesk(staff) && !linked_account_id;
      if (desk) {
        assertInScope(staff.person, 'residents', h0.barangay);
        await assertJustAdded(store, h0);
      }
      const ctx = desk ? staff : await editor(req, h0.barangay);
      assertBirthdate(b.birthdate);
      await store.run(async (tx) => {
        const h = await openHousehold(tx, req.params.id);
        assertVersion(expected_version, h.version, 'household');
        const family = await tx.repo(C.families).findOne({ household_id: h.id, owner_account_id: h.owner_account_id });
        if (!family) throw new AppError(404, 'NOT_FOUND', 'The household has no family yet');
        const linked = linked_account_id ? await linkable(tx, ctx, linked_account_id, h) : null;
        const full_name = b.full_name ?? (linked ? fullName(linked) : undefined);
        if (!full_name)
          throw new AppError(400, 'VALIDATION_FAILED', "Enter the person's full name, or link them to a resident account.", {
            field: 'full_name',
          });
        const birthdate = b.birthdate !== undefined ? b.birthdate : (linked?.birthdate ?? null);
        const members = await membersOf(tx, family.id);
        assertMemberRoom(members.length);
        assertNotDuplicate(members, full_name, birthdate ?? null);
        const m = await tx.repo(C.familyMembers).insert({
          owner_account_id: h.owner_account_id,
          family_id: family.id,
          household_id: h.id,
          position: nextPosition(members),
          full_name,
          relationship_to_head: b.relationship_to_head,
          sex: b.sex !== undefined ? b.sex : (linked?.sex ?? null),
          birthdate: birthdate ?? null,
          civil_status: b.civil_status ?? null,
          occupation: b.occupation ?? null,
          educational_attainment: b.educational_attainment ?? null,
          is_senior_citizen: b.is_senior_citizen ?? false,
          is_pwd: b.is_pwd ?? false,
          is_solo_parent: b.is_solo_parent ?? false,
          is_voter: b.is_voter ?? false,
          is_four_ps_beneficiary: b.is_four_ps_beneficiary ?? false,
          is_farmer: b.is_farmer ?? false,
          is_fisherfolk: b.is_fisherfolk ?? false,
          rsbsa_no: b.rsbsa_no ?? null,
          fishr_no: b.fishr_no ?? null,
          four_ps_since: keepFourPsSince(b.is_four_ps_beneficiary, b.four_ps_since, clock),
          linked_account_id: linked?.id ?? null,
          source: 'Admin Portal',
          registration_channel: registration_channel ?? null,
        });
        await tx.repo(C.households).update(h.id, {});
        const summary = {
          id: m.id,
          full_name: m.full_name,
          relationship_to_head: m.relationship_to_head,
          linked_account_id: m.linked_account_id,
          registration_channel: m.registration_channel ?? null,
        };
        await staffLog(tx, h.owner_account_id, 'family_member.added', null, summary, { id: ctx.user.id, label: ctx.actor.name });
        await appendAudit(tx, req, { action: 'household.member_add', entity: 'household', entity_id: h.id, before: null, after: summary });
      });
      return reply.code(201).send(await staffView(await store.repo(C.households).require(req.params.id)));
    },
  );

  app.patch(
    '/staff/households/:id/members/:memberId',
    {
      preHandler: staffGuard(HH),
      schema: {
        tags: ['residents'],
        operationId: 'updateHouseholdMember',
        summary: 'Edit a member; link or unlink a resident account (v1.1.1)',
        description:
          "Same fields and rules as PATCH /citizen/family-members/{id}, plus `linked_account_id` (null unlinks). `expected_version` is the member's version. Needs Edit on Households. Audited.",
        security: bearer,
        params: HouseholdMemberParams,
        body: StaffMemberPatch,
        response: { 200: StaffHousehold, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => {
      const { expected_version, linked_account_id, ...b } = req.body;
      const h0 = await householdOf(store, req.params.id);
      const ctx = await editor(req, h0.barangay);
      assertBirthdate(b.birthdate);
      await store.run(async (tx) => {
        const h = await openHousehold(tx, req.params.id);
        const m = await tx.repo(C.familyMembers).get(req.params.memberId);
        if (!m || m.household_id !== h.id) throw new AppError(404, 'NOT_FOUND', 'No such member in this household');
        assertVersion(expected_version, m.version, 'member');
        const patch = definedOnly(b) as Partial<FamilyMemberRow>;
        followFourPs(m, patch);
        if (patch.registration_channel !== undefined && m.source !== 'Admin Portal')
          throw new AppError(400, 'VALIDATION_FAILED', 'Only a person entered by staff has a registration channel', {
            field: 'registration_channel',
          });
        if (linked_account_id !== undefined)
          patch.linked_account_id = linked_account_id === null ? null : (await linkable(tx, ctx, linked_account_id, h, m.id)).id;
        if (patch.full_name !== undefined || patch.birthdate !== undefined) {
          assertNotDuplicate(
            await membersOf(tx, m.family_id),
            patch.full_name ?? m.full_name,
            patch.birthdate !== undefined ? patch.birthdate : m.birthdate,
            m.id,
          );
        }
        const changed = Object.keys(patch).filter(
          (k) => !isDeepStrictEqual((m as unknown as Record<string, unknown>)[k], (patch as Record<string, unknown>)[k]),
        );
        // v1.1.2: nothing changed → 200 no-op (no version bump, no audit row); was a 500 from the audit invariant.
        if (!changed.length) {
          markNoChange(req);
          return;
        }
        await tx.repo(C.familyMembers).update(m.id, patch, m.version);
        await tx.repo(C.households).update(h.id, {});
        const before = Object.fromEntries(changed.map((k) => [k, (m as unknown as Record<string, unknown>)[k]]));
        const after = { id: m.id, ...Object.fromEntries(changed.map((k) => [k, (patch as Record<string, unknown>)[k]])) };
        await staffLog(tx, h.owner_account_id, 'family_member.updated', before, after, { id: ctx.user.id, label: ctx.actor.name });
        await appendAudit(tx, req, {
          action: 'household.member_update',
          entity: 'household',
          entity_id: h.id,
          before: { id: m.id, ...before },
          after,
        });
      });
      return staffView(await store.repo(C.households).require(req.params.id));
    },
  );

  app.delete(
    '/staff/households/:id/members/:memberId',
    {
      preHandler: staffGuard(HH),
      schema: {
        tags: ['residents'],
        operationId: 'removeHouseholdMember',
        summary: 'Remove (unlink) a member from a household (v1.1.1)',
        description:
          "The member leaves the household; a linked resident account is not touched. `expected_version` is the member's version. Needs Edit on Households. Audited.",
        security: bearer,
        params: HouseholdMemberParams,
        querystring: z.object({ expected_version: z.coerce.number().int().min(1).optional() }),
        response: { 200: StaffHousehold, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => {
      const h0 = await householdOf(store, req.params.id);
      const ctx = await editor(req, h0.barangay);
      await store.run(async (tx) => {
        const h = await openHousehold(tx, req.params.id);
        const m = await tx.repo(C.familyMembers).get(req.params.memberId);
        if (!m || m.household_id !== h.id) throw new AppError(404, 'NOT_FOUND', 'No such member in this household');
        assertVersion(req.query.expected_version, m.version, 'member');
        await tx.repo(C.familyMembers).delete(m.id, m.version);
        await tx.repo(C.households).update(h.id, {});
        const summary = {
          id: m.id,
          full_name: m.full_name,
          relationship_to_head: m.relationship_to_head,
          linked_account_id: m.linked_account_id,
          registration_channel: m.registration_channel ?? null,
        };
        await staffLog(tx, h.owner_account_id, 'family_member.removed', summary, null, { id: ctx.user.id, label: ctx.actor.name });
        await appendAudit(tx, req, {
          action: 'household.member_remove',
          entity: 'household',
          entity_id: h.id,
          before: summary,
          after: null,
        });
      });
      return staffView(await store.repo(C.households).require(req.params.id));
    },
  );

  // ---------------------------------------------------------------- two households into one (2 Jan 2027, combine.ts)

  app.get(
    '/staff/households/:id/combine',
    {
      preHandler: staffGuard(HH),
      schema: {
        tags: ['residents'],
        operationId: 'previewHouseholdCombine',
        summary: 'What combining two households into one would do',
        description:
          'Changes nothing. Needs Edit on Households and both barangays in scope. `with` is the other household; the household of `head` stays. ' +
          '`blocks` lists everything that stops it, each with what has to happen first; `joining[].match` says who is listed in both households. ' +
          '409 COMBINE_SAME_HOUSEHOLD, or HOUSEHOLD_COMBINED when one of the two was already combined with another one.',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        querystring: CombineQuery,
        response: { 200: CombineAnswer, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => previewCombine(req, req.params.id, req.query),
  );

  app.post(
    '/staff/households/:id/combine',
    {
      preHandler: staffGuard(HH),
      schema: {
        tags: ['residents'],
        operationId: 'combineHouseholds',
        summary: 'Combine two households into one',
        description:
          'The household of `head_account_id` stays and answers (its id can differ from `:id`). Everybody of the other one moves into it with the id they have, and its head joins as a member linked to their own account. ' +
          'The other household is closed: it leaves the lists and counts, opens the one that stays, and its records are kept. It opens again when its former head is removed from the household. ' +
          'Send `seen` from the preview, one `people` entry for everybody in `joining` without a `same` match, and in `remove_named` the name-only families to take away. ' +
          '409 COMBINE_OTHER_BARANGAY, COMBINE_HEAD_UNAVAILABLE, COMBINE_HEAD_LEAVING, COMBINE_DUPLICATE, ALREADY_LINKED, COMBINE_INSIDE_CENTER, COMBINE_RELIEF_OPEN, COMBINE_RELIEF_LIST, COMBINE_UPDATE_WAITING, MEMBER_LIMIT, OTHER_FAMILIES_LIMIT, MEMBER_EXISTS or VERSION_CONFLICT; nothing is written then. ' +
          'The same save sent again by the same person answers 200 and writes nothing; by anybody else, or with the other head, it is 409 HOUSEHOLD_COMBINED. Needs Edit on Households for both barangays. Audited.',
        security: bearer,
        params: z.object({ id: z.string().min(1) }),
        body: CombineBody,
        response: { 200: StaffHousehold, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => {
      const staying = await combineHouseholds(req, req.params.id, req.body);
      return staffView(await store.repo(C.households).require(staying));
    },
  );
};
