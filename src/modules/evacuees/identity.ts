import { createHash } from 'node:crypto';
import { z } from 'zod';
import { C, type FamilyRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { foldText, hasWords } from '../../lib/fold-text.ts';
import { manilaDate } from '../../lib/time.ts';
import { QrInvalidError, type IdSigner } from '../../ports/id-signer.ts';
import { NotFoundError, type RepositoryFactory } from '../../ports/repository.ts';
import { accessLevelOf } from '../identity/access-level.ts';
import { cardStatus } from '../residentid/service.ts';
import { callThem, currentFamily, currentHousehold, homeOf, OPEN_HOMES } from '../residents/households.ts';
import { fullName, sortedName } from '../../lib/format-name.ts';
import type { FamilyCheck } from './schemas.ts';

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
 *
 * `closedAccount` is for counting who is at a center, and nothing else: whoever is inside stays inside when their account
 * is blocked or turned off meanwhile (a pair settled as the same person, a deletion request), so the family is read like
 * any other there. One such family must not stop the center for everyone (25 Dec 2026).
 */
export async function evacuationFamily(tx: RepositoryFactory, familyId: string, opts: { closedAccount?: boolean } = {}) {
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
  if (account.blocked && !opts.closedAccount) throw new AppError(403, 'EVAC_ACCOUNT_BLOCKED', 'Current account is blocked');
  const user = account.user_id ? await tx.repo(C.users).require(account.user_id) : null;
  if (user && (user.kind !== 'citizen' || (user.disabled_at && !opts.closedAccount)))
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

/**
 * Nobody is checked in with a family that was combined into another one (2 Jan 2027): a check-in that was started before is
 * refused, and says which family it is now and whom to search for.
 */
export async function refuseCombined(tx: RepositoryFactory, familyId: string): Promise<void> {
  const family = await tx.repo(C.families).get(familyId);
  if (!family?.combined_into) return;
  const was = await homeOf(tx, await tx.repo(C.households).require(family.household_id));
  const now = await homeOf(tx, await currentHousehold(tx, was.household));
  const [before, after] = callThem(was, now);
  const head = fullName(now.head);
  throw new AppError(
    409,
    'HOUSEHOLD_COMBINED',
    `The ${before('family')} is now part of the ${after('family')}. Search for ${head} and check them in there.`,
    { household_id: now.household.id, family_id: now.family?.id ?? null },
  );
}

const FAMILY_RECORDS = new Set([C.families, C.households, C.individuals, C.residentAccounts, C.users].map((c) => c.name));
/**
 * Why a family's household record can't be read as it stands, or null when `error` is about something else. Lists use
 * it so one such family is marked for checking instead of stopping the list for everyone (edge check X5, 25 Dec 2026).
 * `codes`: the refusals the caller marks that way.
 */
export function familyRecordFault(error: unknown, codes: readonly string[]): z.infer<typeof FamilyCheck> | null {
  if (error instanceof AppError && codes.includes(error.code)) return { code: error.code, message: error.message };
  if (error instanceof NotFoundError && FAMILY_RECORDS.has(error.collection))
    return {
      code: 'EVAC_IDENTITY_INCONSISTENT',
      message: 'Part of the household record is missing. Correct the household record first.',
    };
  return null;
}

/**
 * Every barangay the parts of a family's household record name: the listed `row`, the family, its household and head, and
 * its account now and when the row was made. In a record that can't be read they can differ, so a list marks such a family
 * only for a person who covers them all.
 */
export async function recordBarangays(
  tx: RepositoryFactory,
  row: { family_id: string; owner_account_id: string; barangay_id: string },
): Promise<string[]> {
  const family = await tx.repo(C.families).get(row.family_id);
  const parts = [
    row,
    family,
    await tx.repo(C.residentAccounts).get(row.owner_account_id),
    family && (await tx.repo(C.residentAccounts).get(family.owner_account_id)),
    family && (await tx.repo(C.households).get(family.household_id)),
    family && (await tx.repo(C.individuals).get(family.head_individual_id)),
  ];
  return [...new Set(parts.flatMap((p) => (p ? [p.barangay_id] : [])))];
}

/**
 * A family's evacuation registration as the check-in search shows it (Kim, 16 Dec 2026): who is already checked in, and
 * the record to check the others in on. Null when the family isn't registered yet. `id` is null when another office
 * registered it and `offices` (the person's own; null for every office) doesn't include that one: they are told so, and
 * nothing about where the family is. One indexed read for the whole page.
 */
export async function registrations(tx: RepositoryFactory, familyIds: string[], offices: string[] | null) {
  const rows = familyIds.length ? await tx.repo(C.evacuationFamilies).find({ in: { family_id: familyIds } }) : [];
  return new Map(
    rows.map((r) => {
      const mine = !offices || offices.includes(r.office_id);
      return [
        r.family_id,
        {
          id: mine ? r.id : null,
          present_member_ids: mine ? r.state.stays.filter((s) => s.state === 'present').map((s) => s.member_id) : [],
        },
      ];
    }),
  );
}

/**
 * The families among `families` (in their order) whose family name, head (as "First Middle Last" or "Last, First") or
 * any member's name contains `needle` (already folded). Two indexed reads for the whole batch: the heads by id and the
 * members by family.
 */
async function familiesNamed(tx: RepositoryFactory, families: readonly FamilyRow[], needle: string): Promise<FamilyRow[]> {
  if (families.length === 0) return [];
  const [heads, members] = await Promise.all([
    tx
      .repo(C.individuals)
      .project({ in: { id: families.map((f) => f.head_individual_id) } }, ['id', 'first_name', 'middle_name', 'last_name', 'suffix']),
    tx.repo(C.familyMembers).project({ in: { family_id: families.map((f) => f.id) } }, ['family_id', 'full_name']),
  ]);
  const names = new Map<string, string[]>();
  for (const h of heads) names.set(h.id, [fullName(h), sortedName(h)]);
  const memberNames = new Map<string, string[]>();
  for (const m of members) memberNames.set(m.family_id, [...(memberNames.get(m.family_id) ?? []), m.full_name]);
  return families.filter((f) =>
    [f.family_name, ...(names.get(f.head_individual_id) ?? []), ...(memberNames.get(f.id) ?? [])].some((n) => hasWords(n, needle)),
  );
}

/** Of these families, the ids of those `q` names, by the picker's rule (family name, head or any member). */
export async function familyIdsNamed(tx: RepositoryFactory, familyIds: readonly string[], q: string): Promise<Set<string>> {
  const families = familyIds.length ? await tx.repo(C.families).find({ in: { id: familyIds } }) : [];
  return new Set((await familiesNamed(tx, families, foldText(q))).map((f) => f.id));
}

/** Families of the office a name search reads at most per request (E2E 11 Dec 2026), in pages of 50. */
export const NAME_SEARCH_BUDGET = 200;
const NAME_SEARCH_PAGE = 50;

/**
 * The picker's name search (E2E 11 Dec 2026). The portal paged through up to 2,000 families to find one name. This walks
 * the same office-scoped, indexed pages the plain picker reads (families by barangay, in created order), filters them by
 * name, and stops at `limit` matches or after NAME_SEARCH_BUDGET families: never the whole collection in one request.
 * `next_cursor` resumes right after the last family read (or the last match returned), so the client keeps following it
 * until it is null; a page can hold fewer than `limit` families, or none, before the end.
 */
export async function searchFamilies(
  tx: RepositoryFactory,
  barangayIds: string[],
  q: string,
  limit: number,
  cursor: string | undefined,
): Promise<{ families: FamilyRow[]; next_cursor: string | null }> {
  const needle = foldText(q);
  const repo = tx.repo(C.families);
  // A family that was combined into another one (2 Jan 2027) is found under that one, where its people are now.
  const scope = { barangay_id: barangayIds, ...OPEN_HOMES };
  const families: FamilyRow[] = [];
  let at = cursor ?? null;
  let read = 0;
  for (;;) {
    const page = await repo.list({ in: scope, limit: Math.min(NAME_SEARCH_PAGE, NAME_SEARCH_BUDGET - read), cursor: at });
    read += page.items.length;
    const hits = await familiesNamed(tx, page.items, needle);
    const room = limit - families.length;
    if (hits.length > room) {
      // More matches than the answer has room for: read the page again up to the last match that fits, so next_cursor
      // resumes right after it. A read unit keeps its snapshot, so these are the same rows.
      const cut = await repo.list({ in: scope, limit: page.items.indexOf(hits[room - 1]!) + 1, cursor: at });
      return { families: [...families, ...hits.slice(0, room)], next_cursor: cut.next_cursor };
    }
    families.push(...hits);
    at = page.next_cursor;
    if (!at || families.length === limit || read >= NAME_SEARCH_BUDGET) return { families, next_cursor: at };
  }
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
  const own = await tx.repo(C.families).findOne({ owner_account_id: account.id });
  if (!own)
    throw new AppError(
      409,
      'EVAC_FAMILY_UNAVAILABLE',
      'No family is recorded for this person, and a search cannot create one. Add the family in the household record first.',
    );
  // The ID of somebody whose household was combined into another one (2 Jan 2027) opens the family they are in now. Its head may
  // have no sign-in to the app.
  const family = own.combined_into
    ? await evacuationFamily(tx, ((await currentFamily(tx, own.id)) ?? own).id)
    : await canonicalFamily(tx, own.id);
  return {
    ...family,
    identity: 'verified_resident_qr' as const,
    resident_id: card.id,
    resident_id_version: card.version,
    arrival_confirmed: false as const,
    admission_authorized: false as const,
  };
}
