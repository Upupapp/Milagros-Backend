import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { C, type FamilyMemberRow, type HouseholdRow, type OtherFamilyRef } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { normalizeAnswerKeys } from '../../lib/casing.ts';
import { assertInScope, requireStaff, scopeList, staffGuard } from '../access/service.ts';
import { fullName } from '../identity/service.ts';
import {
  assertMemberRoom, assertNotDuplicate, ensureHousehold, householdBundle, membersOf, myMember, nextPosition, toMobileMember,
} from './households.ts';
import { OPTIONS } from './options.ts';
import { ageOn, ensureIndividual } from './profile.ts';
import { applyIndividualPatch, findResident } from './service.ts';

const bearer = [{ bearerAuth: [] }];
const opt = <T extends readonly [string, ...string[]]>(values: T) => z.enum(values).nullable().optional();
const text = (max = 200) => z.string().trim().max(max).nullable().optional();
/** Nested objects: camelCase keys are accepted and normalized to snake_case (decision 4). */
const snakeObject = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v && typeof v === 'object' && !Array.isArray(v) ? normalizeAnswerKeys(v as Record<string, unknown>) : v), schema);

const RELATIONSHIPS = ['Spouse', 'Son', 'Daughter', 'Father', 'Mother', 'Parent', 'Sibling', 'Grandchild', 'Other Relative', 'Non-Relative'] as const;

const HouseholdFields = z.object({
  sitio_purok: text(100), complete_address: text(300), housing_ownership: opt(OPTIONS.housingOwnership), housing_type: opt(OPTIONS.housingType),
  number_of_rooms: z.number().int().min(0).max(100).nullable().optional(), water_source: opt(OPTIONS.waterSource), toilet_facility: opt(OPTIONS.toiletFacility),
  electricity_source: opt(OPTIONS.electricitySource), has_internet_access: z.boolean().nullable().optional(), monthly_income: text(40),
});
const OtherFamily = snakeObject(z.object({
  family_id: z.string().max(64).optional(), family_name: z.string().trim().min(1).max(80), head_name: z.string().trim().max(160).default(''),
  members: z.array(z.object({ name: z.string().trim().min(1).max(160), relationship: z.string().trim().max(60).default('') })).max(30).default([]),
}));
const HouseholdPut = z.object({
  family_name: z.string().trim().min(1).max(80).optional(),
  household: snakeObject(HouseholdFields).optional(),
  other_families: z.array(OtherFamily).max(10).optional(),
  expected_version: z.number().int().min(1).optional().meta({ description: 'The household bundle `version` you last read (409 VERSION_CONFLICT if it moved)' }),
});

const memberFields = {
  full_name: z.string().trim().min(1).max(160), relationship_to_head: z.enum(RELATIONSHIPS), sex: opt(OPTIONS.sex), birthdate: z.iso.date().nullable().optional(),
  civil_status: opt(OPTIONS.civilStatus), occupation: text(100), educational_attainment: opt(OPTIONS.educationalAttainment),
  is_senior_citizen: z.boolean().optional(), is_pwd: z.boolean().optional(), is_solo_parent: z.boolean().optional(), is_voter: z.boolean().optional(), is_four_ps_beneficiary: z.boolean().optional(),
};
const MemberCreate = z.object(memberFields);
const MemberPatch = z.object({ ...Object.fromEntries(Object.entries(memberFields).map(([k, v]) => [k, (v as z.ZodType).optional()])), expected_version: z.number().int().min(1).optional() }) as unknown as z.ZodObject<{
  [K in keyof typeof memberFields]: z.ZodOptional<(typeof memberFields)[K]>
} & { expected_version: z.ZodOptional<z.ZodNumber> }>;

const MobileMember = z.object({
  individualId: z.string(), firstName: z.string(), middleName: z.string(), lastName: z.string(), suffix: z.string(), sex: z.string(), birthdate: z.string().nullable(),
  civilStatus: z.string(), mobile: z.string(), email: z.string(), barangay: z.string(), sitioPurok: z.string(), completeAddress: z.string(), occupation: z.string(),
  educationalAttainment: z.string(), isSeniorCitizen: z.boolean(), isPWD: z.boolean(), isSoloParent: z.boolean(), isVoter: z.boolean(), isFourPsBeneficiary: z.boolean(),
  relationshipToHead: z.string(), hasMilagrosMasbateAccount: z.boolean(), linkedCitizenAccountId: z.string().nullable(), familyId: z.string(), householdId: z.string(),
  source: z.string(), version: z.number().int(),
}).meta({ id: 'MobileFamilyMember', description: 'A family member in the mobile Individual JSON (full name in firstName, as the app)' });

const HouseholdBundle = z.object({
  household: z.object({
    householdId: z.string(), barangay: z.string(), sitioPurok: z.string(), completeAddress: z.string(), housingOwnership: z.string(), housingType: z.string(),
    numberOfRooms: z.number().int(), waterSource: z.string(), toiletFacility: z.string(), electricitySource: z.string(), hasInternetAccess: z.boolean(),
    monthlyIncome: z.string(), familyIds: z.array(z.string()),
    otherFamilies: z.array(z.object({ familyId: z.string(), familyName: z.string(), headName: z.string(), members: z.array(z.object({ name: z.string(), relationship: z.string() })) })),
    source: z.string(),
  }),
  family: z.object({ familyId: z.string(), familyName: z.string(), headIndividualId: z.string(), memberIndividualIds: z.array(z.string()), householdId: z.string(), barangay: z.string(), source: z.string() }),
  members: z.array(MobileMember),
  counts: z.object({ families: z.number().int(), residents: z.number().int() }),
  options: z.object({ relationshipToHead: z.array(z.string()), housingOwnership: z.array(z.string()), housingType: z.array(z.string()), waterSource: z.array(z.string()), toiletFacility: z.array(z.string()), electricitySource: z.array(z.string()) }),
  version: z.number().int(),
}).meta({ id: 'CitizenHousehold', description: 'The mobile Household + Family + member Individuals, with the option lists' });

const STAFF_MEMBER = z.object({
  id: z.string(), full_name: z.string(), relationship_to_head: z.string(), sex: z.string().nullable(), birthdate: z.string().nullable(), age: z.number().int().nullable(),
  civil_status: z.string().nullable(), occupation: z.string().nullable(), educational_attainment: z.string().nullable(), classes: z.array(z.string()), linked_account_id: z.string().nullable(),
});
const StaffHousehold = z.object({
  id: z.string(), barangay: z.string(), barangay_id: z.string(), address: z.string(), purok: z.string(),
  head: z.object({ account_id: z.string(), resident_no: z.string(), name: z.string() }),
  info: z.object({
    housing_ownership: z.string().nullable(), housing_type: z.string().nullable(), number_of_rooms: z.number().int().nullable(), water_source: z.string().nullable(),
    toilet_facility: z.string().nullable(), electricity_source: z.string().nullable(), has_internet_access: z.boolean().nullable(), monthly_income: z.string().nullable(),
  }),
  families: z.array(z.object({ id: z.string(), family_name: z.string(), head_name: z.string(), members: z.array(STAFF_MEMBER) })),
  other_families: z.array(z.object({ family_id: z.string(), family_name: z.string(), head_name: z.string(), members: z.array(z.object({ name: z.string(), relationship: z.string() })) })),
  counts: z.object({ families: z.number().int(), residents: z.number().int() }),
  updated_at: z.string(),
}).meta({ id: 'StaffHousehold', description: 'Read-only household page (portal Residents → Households)' });

const CLASS_OF: [keyof FamilyMemberRow, string][] = [['is_senior_citizen', 'Senior Citizen'], ['is_pwd', 'Person with Disability (PWD)'], ['is_solo_parent', 'Solo Parent'], ['is_voter', 'Registered Voter'], ['is_four_ps_beneficiary', '4Ps Beneficiary']];
const OPTION_LISTS = {
  relationshipToHead: [...RELATIONSHIPS], housingOwnership: [...OPTIONS.housingOwnership], housingType: [...OPTIONS.housingType], waterSource: [...OPTIONS.waterSource],
  toiletFacility: [...OPTIONS.toiletFacility], electricitySource: [...OPTIONS.electricitySource],
};

export const householdRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store, clock, ids } = app.deps;
  const today = () => clock.now().toISOString().slice(0, 10);
  const assertBirthdate = (b: string | null | undefined) => {
    if (b && b > today()) throw new AppError(400, 'INVALID_BIRTHDATE', 'A birthdate cannot be in the future', { field: 'birthdate' });
  };
  const logChange = async (tx: Parameters<Parameters<typeof store.run>[0]>[0], accountId: string, field: string, oldV: unknown, newV: unknown, by: { id: string; label: string }) =>
    tx.repo(C.profileChanges).insert({ account_id: accountId, field, old_value: oldV, new_value: newV, source: 'citizen', by_user_id: by.id, by_label: by.label });

  async function bundleFor(accountId: string) {
    return store.run(async (tx) => {
      const account = await tx.repo(C.residentAccounts).require(accountId);
      const { household, family, ind } = await ensureHousehold(tx, account);
      return { ...householdBundle(household, family, ind, await membersOf(tx, family.id)), options: OPTION_LISTS };
    });
  }

  // ---------------------------------------------------------------- citizen

  app.get('/citizen/household', {
    schema: {
      tags: ['residents'], operationId: 'getCitizenHousehold', summary: 'My household, family and family members',
      description: 'Created from the profile on first read (the resident heads the family). Option lists are the app\'s ResidentProfileOptions.',
      security: bearer, response: { 200: HouseholdBundle, ...errorResponses(401, 403) },
    },
  }, async (req) => bundleFor((await requireCitizen(req)).account.id));

  app.put('/citizen/household', {
    schema: {
      tags: ['residents'], operationId: 'updateCitizenHousehold', summary: 'Update my household facts, family name and the other families sharing it',
      description: 'Partial: omitted parts are unchanged. `other_families` replaces the list (name-only acknowledgements, as in the app). Every change is kept in the profile history.',
      security: bearer, body: HouseholdPut, response: { 200: HouseholdBundle, ...errorResponses(400, 401, 403, 409) },
    },
  }, async (req) => {
    const { account, user } = await requireCitizen(req);
    const b = req.body;
    await store.run(async (tx) => {
      const { household, ind } = await ensureHousehold(tx, account);
      if (b.expected_version !== undefined && b.expected_version !== household.version) {
        throw new AppError(409, 'VERSION_CONFLICT', 'Your household changed since you opened it. Reload and try again.', { expected: b.expected_version, actual: household.version });
      }
      const by = { source: 'citizen' as const, user_id: user.id, label: fullName(account) };
      const patch: Parameters<typeof applyIndividualPatch>[3] = {};
      if (b.family_name !== undefined) patch.family_name = b.family_name;
      if (b.household) patch.household = Object.fromEntries(Object.entries(b.household).filter(([, v]) => v !== undefined).map(([k, v]) => [k, v === '' ? null : v]));
      await applyIndividualPatch(tx, account, ind, patch, by);
      if (b.other_families !== undefined) {
        const fresh = await tx.repo(C.households).require(household.id);
        const known = new Set(fresh.other_families.map((o) => o.family_id));
        const next: OtherFamilyRef[] = b.other_families.map((o) => ({
          family_id: o.family_id && known.has(o.family_id) ? o.family_id : ids.uuid(), family_name: o.family_name, head_name: o.head_name, members: o.members,
        }));
        if (!isDeepStrictEqual(next, fresh.other_families)) {
          await tx.repo(C.households).update(fresh.id, { other_families: next });
          await logChange(tx, account.id, 'household.other_families', fresh.other_families, next, { id: user.id, label: by.label });
        }
      }
    });
    return bundleFor(account.id);
  });

  app.post('/citizen/family-members', {
    schema: {
      tags: ['residents'], operationId: 'addFamilyMember', summary: 'Add a member to my family',
      description: `Members need no account of their own. Up to 30 members (409 MEMBER_LIMIT); the same name and birthdate twice → 409 MEMBER_EXISTS.`,
      security: bearer, body: MemberCreate, response: { 201: MobileMember, ...errorResponses(400, 401, 403, 409) },
    },
  }, async (req, reply) => {
    const { account, user } = await requireCitizen(req);
    const b = req.body;
    assertBirthdate(b.birthdate);
    const out = await store.run(async (tx) => {
      const { household, family } = await ensureHousehold(tx, account);
      const members = await membersOf(tx, family.id);
      assertMemberRoom(members.length);
      assertNotDuplicate(members, b.full_name, b.birthdate ?? null);
      const m = await tx.repo(C.familyMembers).insert({
        owner_account_id: account.id, family_id: family.id, household_id: household.id, position: nextPosition(members), full_name: b.full_name, relationship_to_head: b.relationship_to_head,
        sex: b.sex ?? null, birthdate: b.birthdate ?? null, civil_status: b.civil_status ?? null, occupation: b.occupation ?? null, educational_attainment: b.educational_attainment ?? null,
        is_senior_citizen: b.is_senior_citizen ?? false, is_pwd: b.is_pwd ?? false, is_solo_parent: b.is_solo_parent ?? false, is_voter: b.is_voter ?? false,
        is_four_ps_beneficiary: b.is_four_ps_beneficiary ?? false, linked_account_id: null, source: 'Mobile App',
      });
      await logChange(tx, account.id, 'family_member.added', null, { id: m.id, full_name: m.full_name, relationship_to_head: m.relationship_to_head }, { id: user.id, label: fullName(account) });
      return { m, household };
    });
    return reply.code(201).send(toMobileMember(out.m, out.household));
  });

  app.patch('/citizen/family-members/:id', {
    schema: {
      tags: ['residents'], operationId: 'updateFamilyMember', summary: 'Edit a member of my family', security: bearer,
      params: z.object({ id: z.string().min(1) }), body: MemberPatch, response: { 200: MobileMember, ...errorResponses(400, 401, 403, 404, 409) },
    },
  }, async (req) => {
    const { account, user } = await requireCitizen(req);
    const { expected_version, ...b } = req.body;
    assertBirthdate(b.birthdate);
    return store.run(async (tx) => {
      const m = await myMember(tx, account.id, req.params.id);
      const patch = Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) as Partial<FamilyMemberRow>;
      if (patch.full_name !== undefined || patch.birthdate !== undefined) {
        assertNotDuplicate(await membersOf(tx, m.family_id), patch.full_name ?? m.full_name, patch.birthdate !== undefined ? patch.birthdate : m.birthdate, m.id);
      }
      const changed = Object.keys(patch).filter((k) => !isDeepStrictEqual((m as unknown as Record<string, unknown>)[k], (patch as Record<string, unknown>)[k]));
      let updated = m;
      if (changed.length || expected_version !== undefined) updated = await tx.repo(C.familyMembers).update(m.id, changed.length ? patch : {}, expected_version);
      if (changed.length) {
        await logChange(tx, account.id, 'family_member.updated', Object.fromEntries(changed.map((k) => [k, (m as unknown as Record<string, unknown>)[k]])), { id: m.id, ...Object.fromEntries(changed.map((k) => [k, (patch as Record<string, unknown>)[k]])) }, { id: user.id, label: fullName(account) });
      }
      const household = await tx.repo(C.households).require(m.household_id);
        return toMobileMember(updated, household);
    });
  });

  app.delete('/citizen/family-members/:id', {
    schema: {
      tags: ['residents'], operationId: 'removeFamilyMember', summary: 'Remove a member from my family', security: bearer,
      params: z.object({ id: z.string().min(1) }), response: { 200: z.object({ id: z.string(), deleted: z.literal(true) }), ...errorResponses(401, 403, 404) },
    },
  }, async (req) => {
    const { account, user } = await requireCitizen(req);
    return store.run(async (tx) => {
      const m = await myMember(tx, account.id, req.params.id);
      await tx.repo(C.familyMembers).delete(m.id);
      await logChange(tx, account.id, 'family_member.removed', { id: m.id, full_name: m.full_name, relationship_to_head: m.relationship_to_head }, null, { id: user.id, label: fullName(account) });
      return { id: m.id, deleted: true as const };
    });
  });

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
        residents += 1 + members.length;
        out.push({
          id: f.id, family_name: f.family_name, head_name: fullName(account),
          members: members.map((m) => ({
            id: m.id, full_name: m.full_name, relationship_to_head: m.relationship_to_head, sex: m.sex, birthdate: m.birthdate, age: ageOn(m.birthdate, now),
            civil_status: m.civil_status, occupation: m.occupation, educational_attainment: m.educational_attainment,
            classes: CLASS_OF.filter(([k]) => m[k] === true).map(([, l]) => l), linked_account_id: m.linked_account_id,
          })),
        });
      }
      residents += h.other_families.reduce((n, o) => n + o.members.length + (o.head_name ? 1 : 0), 0);
      const { sitio_purok, complete_address, ...info } = h.info;
      return {
        id: h.id, barangay: h.barangay, barangay_id: h.barangay_id, address: complete_address ?? ind.complete_address ?? '', purok: sitio_purok ?? ind.sitio_purok ?? '',
        head: { account_id: account.id, resident_no: account.resident_no, name: fullName(account) }, info, families: out, other_families: h.other_families,
        counts: { families: families.length + h.other_families.length, residents }, updated_at: h.updated_at,
      };
    });
  }

  app.get('/staff/households', {
    preHandler: staffGuard({ tab: 'residents', sub: 'Households' }),
    schema: {
      tags: ['residents'], operationId: 'listHouseholds', summary: 'Households (limited to your barangays)', security: bearer,
      querystring: z.object({ barangay: z.string().optional(), q: z.string().trim().max(100).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }),
      response: { 200: z.object({ items: z.array(z.object({ id: z.string(), barangay: z.string(), family_name: z.string(), head_name: z.string(), resident_no: z.string(), members: z.number().int(), updated_at: z.string() })), total: z.number().int() }), ...errorResponses(400, 401, 403) },
    },
  }, async (req) => {
    const ctx = await requireStaff(req);
    let rows = await store.repo(C.households).all(req.query.barangay ? { barangay: req.query.barangay } : {});
    rows = scopeList(ctx.person, 'residents', rows, (h) => h.barangay);
    const items = [];
    for (const h of rows) {
      const f = await store.repo(C.families).findOne({ household_id: h.id });
      const a = await store.repo(C.residentAccounts).get(h.owner_account_id);
      if (!f || !a) continue;
      items.push({ id: h.id, barangay: h.barangay, family_name: f.family_name, head_name: fullName(a), resident_no: a.resident_no, members: (await store.repo(C.familyMembers).count({ family_id: f.id })) + 1, updated_at: h.updated_at });
    }
    const needle = req.query.q?.toLowerCase();
    const filtered = needle ? items.filter((i) => i.family_name.toLowerCase().includes(needle) || i.head_name.toLowerCase().includes(needle) || i.resident_no.toLowerCase().includes(needle)) : items;
    filtered.sort((x, y) => x.family_name.localeCompare(y.family_name) || x.id.localeCompare(y.id));
    return { items: filtered.slice(0, req.query.limit), total: filtered.length };
  });

  app.get('/staff/households/:id', {
    preHandler: staffGuard({ tab: 'residents', sub: 'Households' }),
    schema: {
      tags: ['residents'], operationId: 'getHousehold', summary: 'One household (read-only page)',
      description: 'Scoped by the household\'s barangay. `id` is the household id, or the head\'s account id / resident number.',
      security: bearer, params: z.object({ id: z.string().min(1) }), response: { 200: StaffHousehold, ...errorResponses(401, 403, 404) },
    },
  }, async (req) => {
    const ctx = await requireStaff(req);
    let h = await store.repo(C.households).get(req.params.id);
    if (!h) {
      const account = await findResident(store, req.params.id).catch((err: unknown) => { if (err instanceof AppError && err.statusCode === 404) return null; throw err; });
      if (account) {
        assertInScope(ctx.person, 'residents', account.barangay);
        h = (await store.run((tx) => ensureHousehold(tx, account))).household;
      }
    }
    if (!h) throw new AppError(404, 'NOT_FOUND', `No household "${req.params.id}"`);
    assertInScope(ctx.person, 'residents', h.barangay);
    return staffView(h);
  });
};
