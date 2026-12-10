import { createHash } from 'node:crypto';
import { z } from 'zod';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { manilaDate } from '../../lib/time.ts';
import { QrInvalidError, type IdSigner } from '../../ports/id-signer.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { accessLevelOf } from '../identity/access-level.ts';
import { cardStatus } from '../residentid/service.ts';
import { fullName } from '../../lib/format-name.ts';

/** Internal resolver. Caller must establish current staff scope or exact citizen ownership BEFORE returning data.
 * It performs no writes/household creation, issues no arrival pass, and never confers admission authority.
 * Needs a resident app sign-in: relief, QR and resident-facing paths use this one.
 */
export async function canonicalFamily(tx: RepositoryFactory, familyId: string) {
  const family = await evacuationFamily(tx, familyId);
  const owner = family.owner_user_id;
  if (owner === null) throw new AppError(403, 'EVAC_ACCOUNT_BLOCKED', 'Current resident identity is unavailable');
  return { ...family, owner_user_id: owner };
}

/** As canonicalFamily, for the staff evacuation paths (registry, arrival, departure, transfer, coverage, planning).
 * Owner decision (10 Dec 2026): a family that is in the household records but whose account has no resident app
 * sign-in (added by staff at a desk, or imported) can still be registered and served as evacuees. Such a family
 * has owner_user_id null and app_sign_in false; staff confirm who they are in person, and no app notice goes out.
 * A blocked account, a turned-off sign-in and an inconsistent household are still refused.
 */
export async function evacuationFamily(tx: RepositoryFactory, familyId: string) {
  z.uuid().parse(familyId);
  const family = await tx.repo(C.families).require(familyId);
  const [household, head, account, members] = await Promise.all([
    tx.repo(C.households).require(family.household_id),
    tx.repo(C.individuals).require(family.head_individual_id),
    tx.repo(C.residentAccounts).require(family.owner_account_id),
    tx.repo(C.familyMembers).find({ where: { family_id: family.id } }),
  ]);
  if (
    household.owner_account_id !== account.id ||
    head.account_id !== account.id ||
    family.barangay_id !== account.barangay_id ||
    household.barangay_id !== account.barangay_id ||
    head.barangay_id !== account.barangay_id ||
    members.some((m) => m.owner_account_id !== account.id || m.household_id !== household.id)
  ) {
    throw new AppError(
      409,
      'EVAC_IDENTITY_INCONSISTENT',
      'The household and its members need to be corrected first. Fix the household record, then try again.',
    );
  }
  if (account.blocked) throw new AppError(403, 'EVAC_ACCOUNT_BLOCKED', 'Current account is blocked');
  const user = account.user_id ? await tx.repo(C.users).require(account.user_id) : null;
  if (user && (user.kind !== 'citizen' || user.disabled_at))
    throw new AppError(403, 'EVAC_ACCOUNT_BLOCKED', 'Current resident identity is unavailable');
  const ids = [head.id, ...members.sort((a, b) => a.id.localeCompare(b.id)).map((m) => m.id)];
  if (new Set(ids).size !== ids.length)
    throw new AppError(409, 'EVAC_IDENTITY_INCONSISTENT', 'This person is listed twice. Correct the household record first.');
  const memberKeys: Record<string, string> = { [head.id]: `account:${account.id}` };
  for (const member of members) {
    if (member.linked_account_id && !(await tx.repo(C.residentAccounts).get(member.linked_account_id)))
      throw new AppError(
        409,
        'EVAC_IDENTITY_INCONSISTENT',
        'The resident account linked to this person is no longer available. Correct the household record first.',
      );
    memberKeys[member.id] = member.linked_account_id ? `account:${member.linked_account_id}` : `member:${member.id}`;
  }
  if (new Set(Object.values(memberKeys)).size !== ids.length)
    throw new AppError(409, 'EVAC_IDENTITY_INCONSISTENT', 'The same linked person is listed more than once');
  // Fingerprint changes on edits and reversions because repository versions are monotonic.
  const fingerprint = createHash('sha256').update(JSON.stringify({ family, household, head, account, members })).digest('hex');
  return {
    family_id: family.id,
    household_id: household.id,
    owner_account_id: account.id,
    owner_user_id: user?.id ?? null,
    /** False for a family in the household records with no resident app sign-in (see evacuationFamily). */
    app_sign_in: user !== null,
    barangay_id: account.barangay_id,
    member_ids: ids,
    member_keys: memberKeys,
    fingerprint,
    display: {
      family_name: family.family_name,
      members: [
        {
          member_id: head.id,
          name: fullName(head),
          is_head: true,
        },
        ...members.map((m) => ({ member_id: m.id, name: m.full_name, is_head: false })),
      ],
    },
    identity: accessLevelOf(account.status) === 'Verified' ? ('verified_account' as const) : ('manual_confirmation_required' as const),
  };
}

/** Verified Resident ID lookup only. Explicit demo/unapproved QR remains unavailable for S06 identity claims. */
export async function qrFamily(tx: RepositoryFactory, signer: IdSigner, token: string, now: Date, qrApproved: boolean) {
  if (!qrApproved)
    throw new AppError(
      503,
      'EVAC_QR_UNAVAILABLE',
      'Approved resident QR verification is unavailable; use explicit staff manual identity workflow',
    );
  let payload;
  try {
    payload = signer.verify(token);
  } catch (e) {
    if (!(e instanceof QrInvalidError)) throw e;
    throw new AppError(422, 'EVAC_QR_INVALID', 'Resident QR signature is invalid');
  }
  const card = await tx.repo(C.residentIds).findOne({ number: payload.n });
  if (!card || card.generation !== payload.g || card.valid_until !== payload.exp || cardStatus(card, manilaDate(now)) !== 'Active') {
    throw new AppError(422, 'EVAC_QR_NOT_CURRENT', 'Resident QR is unknown, replaced, suspended or expired');
  }
  const account = await tx.repo(C.residentAccounts).require(card.account_id);
  if (account.blocked || accessLevelOf(account.status) !== 'Verified')
    throw new AppError(422, 'EVAC_QR_NOT_CURRENT', 'Resident account is not currently verified and active');
  const family = await tx.repo(C.families).findOne({ owner_account_id: account.id });
  if (!family)
    throw new AppError(
      409,
      'EVAC_FAMILY_UNAVAILABLE',
      'No family is recorded for this person, and a search cannot create one. Add the family in the household record first.',
    );
  return {
    ...(await canonicalFamily(tx, family.id)),
    identity: 'verified_resident_qr' as const,
    resident_id: card.id,
    resident_id_version: card.version,
    arrival_confirmed: false as const,
    admission_authorized: false as const,
  };
}
