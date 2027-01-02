import type { FastifyRequest } from 'fastify';
import { isDeepStrictEqual } from 'node:util';
import type { Deps } from '../../container.ts';
import { C, type IndividualRow, type ResidentAccountRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { AuthError, normalizeMobile } from '../../ports/auth.ts';
import type { Clock } from '../../ports/clock.ts';
import type { Patch, RepositoryFactory } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange } from '../audit/no-change.ts';
import { assertCan, assertInScope, requireStaff } from '../access/service.ts';
import { visibleBarangays, tabByKey } from '../access/engine.ts';
import { attachFile } from '../files/service.ts';
import { accessLevelOf } from '../identity/access-level.ts';
import { fullName } from '../../lib/format-name.ts';
import { resolveBarangayRef } from '../reference/barangay-ref.ts';
import { CLASSES, keepFourPsSince, type ClassLabel } from './options.ts';
import { houseOfAnother, syncHousehold } from './households.ts';
import {
  accountMirror,
  addMonths,
  ageOn,
  classesOf,
  completeness,
  emergencyDto,
  ensureIndividual,
  photoState,
  PHOTO_COOLDOWN_MONTHS,
  toMobileHousehold,
  toMobileIndividual,
} from './profile.ts';
import { formatDate } from '../../lib/format-date.ts';
import { manilaDate } from '../../lib/time.ts';

const NAME_FIELDS = ['first_name', 'middle_name', 'last_name', 'suffix'] as const;
/** BE-23: bookkeeping that moves with `mobile`; the history shows the number change, not these. */
const UNLOGGED = new Set<string>(['mobile_source', 'mobile_verified_at']);

type IndividualPatch = Partial<
  Omit<IndividualRow, 'id' | 'version' | 'created_at' | 'updated_at' | 'account_id' | 'user_id' | 'household'>
> & {
  household?: Partial<IndividualRow['household']>;
};

/**
 * 2 Jan 2027: "4Ps member since" follows the 4Ps mark as this save leaves it. A mark that is taken away clears it, also
 * when an older app sends only the mark. Only a value that really changes goes into the patch, so it adds one history line.
 */
function followFourPs(ind: IndividualRow, patch: IndividualPatch, sent: string | null | undefined, clock: Clock): void {
  const stored = ind.four_ps_since ?? null;
  const marked = patch.is_four_ps_beneficiary ?? ind.is_four_ps_beneficiary;
  const next = sent !== undefined ? keepFourPsSince(marked, sent, clock) : marked ? stored : null;
  delete patch.four_ps_since;
  if (next !== stored) patch.four_ps_since = next;
}

/** Applies a patch to the individual, mirrors the account, logs one profile_changes row per changed field. */
export async function applyIndividualPatch(
  tx: RepositoryFactory,
  account: ResidentAccountRow,
  ind: IndividualRow,
  patch: IndividualPatch,
  by: { source: 'citizen' | 'staff'; user_id: string | null; label: string },
  expectedVersion?: number,
): Promise<{ ind: IndividualRow; changed: string[] }> {
  const next: Patch<IndividualRow> = {};
  const changed: string[] = [];
  for (const [k, v] of Object.entries(patch) as Array<[keyof IndividualPatch, unknown]>) {
    if (v === undefined) continue;
    if (k === 'household') {
      const merged = { ...ind.household, ...(v as object) };
      if (!isDeepStrictEqual(merged, ind.household)) {
        next.household = merged;
        for (const [hk, hv] of Object.entries(v as object)) {
          if (!isDeepStrictEqual((ind.household as unknown as Record<string, unknown>)[hk], hv)) changed.push(`household.${hk}`);
        }
      }
      continue;
    }
    if (!isDeepStrictEqual((ind as unknown as Record<string, unknown>)[k], v)) {
      (next as Record<string, unknown>)[k] = v;
      changed.push(k);
    }
  }
  if (changed.length === 0) {
    if (expectedVersion !== undefined && expectedVersion !== ind.version) await tx.repo(C.individuals).update(ind.id, {}, expectedVersion);
    return { ind, changed };
  }
  const updated = await tx.repo(C.individuals).update(ind.id, next, expectedVersion);
  await tx.repo(C.residentAccounts).update(account.id, accountMirror(updated));
  // Households (Sprint 10): the household/family rows follow the head's profile.
  await syncHousehold(tx, updated);
  const get = (row: IndividualRow, f: string) =>
    f.startsWith('household.')
      ? ((row.household as unknown as Record<string, unknown>)[f.slice(10)] ?? null)
      : ((row as unknown as Record<string, unknown>)[f] ?? null);
  for (const f of changed) {
    if (UNLOGGED.has(f)) continue;
    await tx.repo(C.profileChanges).insert({
      account_id: account.id,
      field: f,
      old_value: get(ind, f),
      new_value: get(updated, f),
      source: by.source,
      by_user_id: by.user_id,
      by_label: by.label,
    });
  }
  return { ind: updated, changed };
}

// ---------------------------------------------------------------- citizen

export async function citizenProfile(req: FastifyRequest) {
  const { account } = await requireCitizen(req);
  const { store, clock } = req.server.deps;
  const ind = await store.run((tx) => ensureIndividual(tx, account));
  const fresh = (await store.repo(C.residentAccounts).get(account.id)) ?? account;
  return profileDto(fresh, ind, await store.repo(C.emergencyContacts).findOne({ account_id: account.id }), clock.now());
}

/** BE-23: the mobile number and how it reached the server (citizen profile). */
function mobileDto(ind: IndividualRow) {
  const source = ind.mobile ? (ind.mobile_source ?? null) : null;
  return {
    number: ind.mobile ?? null,
    verified: source === 'verified',
    source,
    verified_at: source === 'verified' ? (ind.mobile_verified_at ?? null) : null,
  };
}

function profileDto(account: ResidentAccountRow, ind: IndividualRow, emergency: Parameters<typeof emergencyDto>[0], now: Date) {
  const verified = accessLevelOf(account.status) === 'Verified';
  const e = emergencyDto(emergency);
  return {
    account: {
      id: account.id,
      resident_no: account.resident_no,
      status: account.status,
      access_level: accessLevelOf(account.status),
      barangay: account.barangay,
      barangay_id: account.barangay_id,
    },
    profile: {
      citizenAccountId: account.id,
      personal: toMobileIndividual(ind),
      familyName: ind.family_name ?? '',
      household: toMobileHousehold(ind),
      emergencyContactName: e.name,
      emergencyContactRelationship: e.relationship,
      emergencyContactNumber: e.number,
      lastProfilePhotoChangeAt: ind.last_photo_change_at,
    },
    completeness: completeness(ind),
    mobile: mobileDto(ind),
    locks: { name: verified, barangay: verified },
    photo: photoState(ind, now),
    version: ind.version,
  };
}

interface CitizenProfilePatch {
  personal?: IndividualPatch & { barangay_id?: string };
  familyName?: string;
  household?: IndividualPatch['household'];
  emergencyContact?: { name: string; relationship: string; number: string } | null;
  expected_version?: number;
}

export async function patchCitizenProfile(req: FastifyRequest, body: CitizenProfilePatch) {
  const { account, user } = await requireCitizen(req);
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const ind = await ensureIndividual(tx, account);
    const verified = accessLevelOf(account.status) === 'Verified';
    if (req.server.deps.onboarding && body.personal?.birthdate && body.personal.birthdate > manilaDate(clock.now()))
      throw new AppError(400, 'INVALID_BIRTHDATE', 'Date of birth cannot be in the future');
    const personal = { ...(body.personal ?? {}) };
    // Name fields are locked once the account is verified (mobile and portal: a name change means registering again with an ID).
    if (verified) {
      const touched = NAME_FIELDS.filter((f) => personal[f] !== undefined && (personal[f] ?? null) !== (ind[f] ?? null));
      if (touched.length)
        throw new AppError(
          409,
          'NAME_LOCKED',
          'Your name is locked after verification. To change it, visit your barangay hall with a valid ID.',
          { fields: touched },
        );
    }
    const wantsBarangay = personal.barangay !== undefined || personal.barangay_id !== undefined;
    let patch: IndividualPatch = { ...personal };
    delete (patch as { barangay_id?: string }).barangay_id;
    if (wantsBarangay) {
      const b = await resolveBarangayRef(tx, { barangay: personal.barangay, barangay_id: personal.barangay_id });
      if (b.name !== ind.barangay) {
        if (verified)
          throw new AppError(409, 'BARANGAY_LOCKED', 'A verified resident moves barangay through the LGU (transfer).', {
            field: 'barangay',
          });
        patch = { ...patch, barangay: b.name, barangay_id: b.id };
      } else {
        delete patch.barangay;
      }
    }
    // Of somebody whose household was combined into another one, only their own personal information is saved here.
    const own = body.familyName !== undefined || body.household !== undefined;
    const home = own ? await tx.repo(C.households).findOne({ owner_account_id: account.id }) : null;
    const another = await houseOfAnother(tx, home, ind, { household: body.household, family_name: body.familyName });
    if (body.familyName !== undefined && !another) patch.family_name = body.familyName;
    if (body.household !== undefined && !another) patch.household = body.household;
    followFourPs(ind, patch, personal.four_ps_since, clock);
    const by = { source: 'citizen' as const, user_id: user.id, label: fullName(account) };
    const applied = await applyIndividualPatch(tx, account, ind, patch, by, body.expected_version);
    let updated = applied.ind;
    const changed = applied.changed;
    if (patch.barangay) await moveFiles(tx, account.user_id, updated.barangay, updated.barangay_id);
    let emergency = await tx.repo(C.emergencyContacts).findOne({ account_id: account.id });
    if (body.emergencyContact !== undefined) {
      const before = emergencyDto(emergency);
      if (body.emergencyContact === null) {
        if (emergency) await tx.repo(C.emergencyContacts).delete(emergency.id);
        emergency = null;
      } else if (emergency) emergency = await tx.repo(C.emergencyContacts).update(emergency.id, body.emergencyContact);
      else emergency = await tx.repo(C.emergencyContacts).insert({ account_id: account.id, ...body.emergencyContact });
      if (!isDeepStrictEqual(before, emergencyDto(emergency))) {
        await tx.repo(C.profileChanges).insert({
          account_id: account.id,
          field: 'emergency_contact',
          old_value: before,
          new_value: emergencyDto(emergency),
          source: by.source,
          by_user_id: by.user_id,
          by_label: by.label,
        });
        changed.push('emergency_contact');
        // v1.1.1: the emergency contact is part of the profile, so changing it moves the profile version (and ETag) on.
        if (updated.version === ind.version) updated = await tx.repo(C.individuals).update(updated.id, {});
      }
    }
    const fresh = await tx.repo(C.residentAccounts).require(account.id);
    return { ...profileDto(fresh, updated, emergency, clock.now()), changed };
  });
}

/**
 * BE-23: store the number a phone proof carries (POST /citizen/profile/mobile/verified). The body never names the
 * number: the auth provider verifies the token and gives it. One verified number per account: if another active
 * resident already holds it verified, 409 MOBILE_IN_USE (no detail about who).
 */
export async function saveVerifiedMobile(req: FastifyRequest, phoneToken: string) {
  const { account, user } = await requireCitizen(req);
  const { store, clock, auth } = req.server.deps;
  let phone: string | null;
  try {
    phone = (await auth.verifyPhoneProof(phoneToken)).phone;
  } catch (err) {
    if (!(err instanceof AuthError)) throw err;
    if (err.code === 'NOT_SUPPORTED') throw new AppError(501, 'NOT_SUPPORTED', 'Phone verification is not available on this server.');
    // 400, not 401: the resident's own session is fine; only the proof is not.
    throw new AppError(
      400,
      'PHONE_TOKEN_INVALID',
      err.code === 'TOKEN_EXPIRED'
        ? 'The code was confirmed too long ago. Verify the number again.'
        : 'The phone verification could not be checked. Verify the number again.',
    );
  }
  if (!phone)
    throw new AppError(400, 'MOBILE_NOT_IN_TOKEN', 'This sign-in did not verify a phone number. Verify the number with a code first.');
  const mobile = normalizeMobile(phone);
  if (!mobile) throw new AppError(400, 'MOBILE_NOT_PH', 'Use a Philippine mobile number (09XX XXX XXXX or +63 9XX XXX XXXX).');
  return storeVerifiedMobile({ store, clock }, account, user.id, mobile);
}

/**
 * Records [mobile] as the account's verified number: BE-23 above, and a sign-up whose mobile was proven with a code
 * (POST /citizen/register with a phone contact_token, Kim 15 Dec 2026). 409 MOBILE_IN_USE when another active
 * resident already holds it verified.
 */
export async function storeVerifiedMobile(
  { store, clock }: Pick<Deps, 'store' | 'clock'>,
  account: ResidentAccountRow,
  userId: string,
  mobile: string,
) {
  return store.run(async (tx) => {
    const holders = await tx.repo(C.residentAccounts).all({ mobile });
    if (holders.some((h) => h.id !== account.id && !h.blocked && h.mobile_source === 'verified')) {
      throw new AppError(
        409,
        'MOBILE_IN_USE',
        'This number is already verified on another account. Use a different number, or ask your barangay hall for help.',
      );
    }
    const ind = await ensureIndividual(tx, account);
    const { ind: updated } = await applyIndividualPatch(
      tx,
      account,
      ind,
      { mobile, mobile_source: 'verified', mobile_verified_at: clock.now().toISOString() },
      { source: 'citizen', user_id: userId, label: fullName(account) },
    );
    const fresh = await tx.repo(C.residentAccounts).require(account.id);
    return profileDto(fresh, updated, await tx.repo(C.emergencyContacts).findOne({ account_id: account.id }), clock.now());
  });
}

/** Staff and citizens see a resident's files under the resident's current barangay. */
async function moveFiles(tx: RepositoryFactory, userId: string | null, barangay: string, barangayId: string) {
  if (!userId) return;
  for (const f of await tx.repo(C.files).all({ subject_user_id: userId }))
    await tx.repo(C.files).update(f.id, { barangay, barangay_id: barangayId });
  // An open verification follows the resident to the new barangay's queue (Sprint 9).
  for (const v of await tx.repo(C.verificationSubmissions).all({ user_id: userId })) {
    if (v.status === 'Pending Review' || v.status === 'Resubmitted')
      await tx.repo(C.verificationSubmissions).update(v.id, { barangay, barangay_id: barangayId });
  }
}

export async function setCitizenPhoto(req: FastifyRequest, fileId: string | null) {
  const { account, user } = await requireCitizen(req);
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const ind = await ensureIndividual(tx, account);
    const now = clock.now();
    let patch: IndividualPatch;
    if (fileId === null) {
      // Removing the photo does not start (or reset) the cooldown, as in the app.
      patch = { photo_file_id: null };
    } else {
      const state = photoState(ind, now);
      if (state.on_cooldown) {
        throw new AppError(
          409,
          'PHOTO_COOLDOWN',
          `You can change your profile photo again on ${formatDate(state.next_change_allowed_at!)}.`,
          { next_change_allowed_at: state.next_change_allowed_at, cooldown_months: PHOTO_COOLDOWN_MONTHS },
        );
      }
      await attachFile(
        tx,
        fileId,
        { entity: 'individual_photo', entity_id: ind.id },
        { purposes: ['profile_photo'], ownerUserId: user.id },
      );
      patch = { photo_file_id: fileId, last_photo_change_at: now.toISOString() };
    }
    const { ind: updated } = await applyIndividualPatch(tx, account, ind, patch, {
      source: 'citizen',
      user_id: user.id,
      label: fullName(account),
    });
    return {
      photo: photoState(updated, now),
      next_change_allowed_at: updated.last_photo_change_at
        ? addMonths(updated.last_photo_change_at, PHOTO_COOLDOWN_MONTHS).toISOString()
        : null,
    };
  });
}

// ---------------------------------------------------------------- staff

/** Account status as the portal shows it (ResidentRecord.status). */
export function portalStatus(status: string): 'Verified' | 'Unverified' | 'Rejected' {
  if (accessLevelOf(status) === 'Verified') return 'Verified';
  return status === 'Rejected' ? 'Rejected' : 'Unverified';
}

/** The portal's ResidentRecord shape (core/resident-store.ts), from live data. */
export function residentRecord(a: ResidentAccountRow, ind: IndividualRow, now: Date) {
  return {
    id: a.id,
    residentNo: a.resident_no,
    name: fullName(a),
    barangay: a.barangay,
    barangayId: a.barangay_id,
    purok: ind.sitio_purok ?? '',
    address: ind.complete_address ?? '',
    birthdate: ind.birthdate ?? '',
    age: ageOn(ind.birthdate, now),
    sex: ind.sex ?? '',
    civilStatus: ind.civil_status ?? '',
    mobile: ind.mobile ?? '',
    mobileSource: mobileDto(ind).source,
    email: ind.email ?? '',
    occupation: ind.occupation ?? '',
    education: ind.educational_attainment ?? '',
    classes: classesOf(ind),
    rsbsaNo: ind.rsbsa_no ?? null,
    fishrNo: ind.fishr_no ?? null,
    fourPsSince: ind.four_ps_since ?? null,
    deceasedOn: ind.deceased_on ?? null,
    movedOutOn: ind.moved_out_on ?? null,
    movedTo: ind.moved_to ?? null,
    joined: a.created_at,
    completeness: completeness(ind).overall,
    status: portalStatus(a.status),
    queue: a.status,
    blocked: a.blocked,
    source: ind.source,
    version: ind.version,
  };
}

export async function findResident(tx: RepositoryFactory, id: string): Promise<ResidentAccountRow> {
  const repo = tx.repo(C.residentAccounts);
  const a = (await repo.get(id)) ?? (await repo.findOne({ resident_no: id }));
  if (!a) throw new AppError(404, 'NOT_FOUND', `No resident "${id}"`);
  return a;
}

/** desk-X04: when a completed deletion request closed this account (the erasure ran), or null. */
export async function closedAtRequest(tx: RepositoryFactory, a: ResidentAccountRow): Promise<string | null> {
  if (!a.blocked || !a.user_id) return null;
  const asked = await tx.repo(C.privacyRequests).all({ user_id: a.user_id, account_id: a.id, type: 'delete', status: 'Released' });
  return asked.find((r) => r.erasure)?.completed_at ?? null;
}

interface StaffResidentPatch {
  rsbsa_no?: string | null;
  fishr_no?: string | null;
  four_ps_since?: string | null;
  birthdate?: string | null;
  sex?: string | null;
  civilStatus?: string | null;
  mobile?: string | null;
  email?: string | null;
  occupation?: string | null;
  education?: string | null;
  purok?: string | null;
  address?: string | null;
  classes?: ClassLabel[];
  expected_version?: number;
  name?: unknown;
  /** Standards batch 2: the portal's edit form sends the suffix too. It is part of the locked name: the same value is a no-op. */
  suffix?: string | null;
}

export async function staffPatchResident(req: FastifyRequest, id: string, body: StaffResidentPatch) {
  const ctx = await requireStaff(req);
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const account = await findResident(tx, id);
    assertInScope(ctx.person, 'residents', account.barangay);
    // Editing a row needs an action on that row's sub function (ACCESS_MODEL.md sweep rules).
    assertCan(ctx.person, 'residents', 'Resident registry', 'Edit');
    if (body.suffix !== undefined && (body.suffix || null) !== (account.suffix || null))
      throw new AppError(409, 'NAME_LOCKED', 'The name is locked. A change of name needs the resident to register again with their ID.', {
        field: 'suffix',
      });
    const ind = await ensureIndividual(tx, account);
    const patch: IndividualPatch = {};
    if (body.birthdate !== undefined) patch.birthdate = body.birthdate;
    if (body.sex !== undefined) patch.sex = body.sex;
    if (body.civilStatus !== undefined) patch.civil_status = body.civilStatus;
    // BE-23: a number staff enter (a walk-in resident) is marked as entered by staff, not verified.
    if (body.mobile !== undefined && (body.mobile ?? null) !== (ind.mobile ?? null)) {
      // BE-24 (owner, 19 Nov 2026): staff never overwrite or clear a number the resident verified; they remove it with
      // POST /staff/residents/{id}/mobile/remove and a reason, and the resident verifies a new one in the app.
      if (ind.mobile && ind.mobile_source === 'verified') {
        throw new AppError(
          409,
          'MOBILE_VERIFIED_BY_RESIDENT',
          'The resident verified this mobile number, so it cannot be changed here. Remove it with a reason; the resident then verifies a new number in the app.',
        );
      }
      patch.mobile = body.mobile;
      patch.mobile_source = body.mobile ? 'staff' : null;
      patch.mobile_verified_at = null;
    }
    if (body.email !== undefined) patch.email = body.email;
    if (body.occupation !== undefined) patch.occupation = body.occupation;
    if (body.education !== undefined) patch.educational_attainment = body.education;
    if (body.purok !== undefined) patch.sitio_purok = body.purok;
    if (body.address !== undefined) patch.complete_address = body.address;
    // Sakuna step 5: only a flag or number that really changes is written, so an unset flag going to "no" (or an empty
    // number staying empty) adds no history line.
    if (body.classes !== undefined)
      for (const [label, flag] of Object.entries(CLASSES)) {
        const want = body.classes.includes(label as ClassLabel);
        if ((ind[flag] ?? false) !== want) patch[flag] = want;
      }
    if (body.rsbsa_no !== undefined && (ind.rsbsa_no ?? null) !== (body.rsbsa_no || null)) patch.rsbsa_no = body.rsbsa_no || null;
    if (body.fishr_no !== undefined && (ind.fishr_no ?? null) !== (body.fishr_no || null)) patch.fishr_no = body.fishr_no || null;
    followFourPs(ind, patch, body.four_ps_since, clock);
    const before = residentRecord(account, ind, clock.now());
    const { ind: updated, changed } = await applyIndividualPatch(
      tx,
      account,
      ind,
      patch,
      { source: 'staff', user_id: ctx.user.id, label: ctx.actor.name },
      body.expected_version,
    );
    const fresh = await tx.repo(C.residentAccounts).require(account.id);
    const after = residentRecord(fresh, updated, clock.now());
    // v1.1.2: nothing changed → no-op (applyIndividualPatch kept the version; no audit row).
    if (changed.length)
      await appendAudit(tx, req, {
        action: 'resident.update',
        entity: 'resident',
        entity_id: account.id,
        before,
        after: { ...after, changed },
      });
    else markNoChange(req);
    return after;
  });
}

/**
 * BE-24 (owner, 19 Nov 2026): remove a resident's mobile number with a reason (for example a lost or given-away SIM, or
 * the resident asked). The only way staff take away a number the resident verified; the resident then verifies a new
 * one in the app. The profile history records the change and the audit row (`resident.mobile_remove`) the reason.
 */
export async function removeResidentMobile(req: FastifyRequest, id: string, body: { reason: string; expected_version?: number }) {
  const ctx = await requireStaff(req);
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const account = await findResident(tx, id);
    assertInScope(ctx.person, 'residents', account.barangay);
    assertCan(ctx.person, 'residents', 'Resident registry', 'Edit');
    const ind = await ensureIndividual(tx, account);
    if (!ind.mobile) throw new AppError(409, 'NO_MOBILE', 'This resident has no mobile number to remove.');
    const before = residentRecord(account, ind, clock.now());
    const { ind: updated } = await applyIndividualPatch(
      tx,
      account,
      ind,
      { mobile: null, mobile_source: null, mobile_verified_at: null },
      { source: 'staff', user_id: ctx.user.id, label: ctx.actor.name },
      body.expected_version,
    );
    const fresh = await tx.repo(C.residentAccounts).require(account.id);
    const after = residentRecord(fresh, updated, clock.now());
    await appendAudit(tx, req, {
      action: 'resident.mobile_remove',
      entity: 'resident',
      entity_id: account.id,
      before,
      after: { ...after, reason: body.reason, removed_source: before.mobileSource },
    });
    return after;
  });
}

export async function transferResident(req: FastifyRequest, id: string, body: { barangay?: string; barangay_id?: string; reason: string }) {
  const ctx = await requireStaff(req);
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const account = await findResident(tx, id);
    assertCan(ctx.person, 'residents', 'Resident registry', 'Edit');
    // Moving a resident between barangays needs LGU-wide scope on Residents (portal resident-page canMove).
    if (visibleBarangays(ctx.person, tabByKey('residents')) !== null)
      throw new AppError(403, 'LGU_SCOPE_REQUIRED', 'Only staff with whole-LGU scope can transfer a resident between barangays');
    const to = await resolveBarangayRef(tx, { barangay: body.barangay, barangay_id: body.barangay_id });
    if (to.name === account.barangay) throw new AppError(409, 'SAME_BARANGAY', `The resident already lives in ${to.name}`);
    const ind = await ensureIndividual(tx, account);
    const before = residentRecord(account, ind, clock.now());
    const { ind: updated } = await applyIndividualPatch(
      tx,
      account,
      ind,
      { barangay: to.name, barangay_id: to.id },
      { source: 'staff', user_id: ctx.user.id, label: ctx.actor.name },
    );
    await moveFiles(tx, account.user_id, to.name, to.id);
    const fresh = await tx.repo(C.residentAccounts).require(account.id);
    const after = residentRecord(fresh, updated, clock.now());
    await events.emit(
      tx,
      {
        type: 'resident.transferred',
        entity: 'resident',
        entity_id: account.id,
        payload: { user_id: account.user_id, from: account.barangay, to: to.name, reason: body.reason },
      },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
    await appendAudit(tx, req, {
      action: 'resident.transfer',
      entity: 'resident',
      entity_id: account.id,
      before,
      after: { ...after, reason: body.reason },
    });
    return after;
  });
}
