import type { FastifyRequest } from 'fastify';
import { C, type DuplicateCandidateRow, type OtherFamilyRef, type ResidentAccountRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { optionalPageAfterId } from '../../lib/pagination.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { appendAudit } from '../audit/audit.ts';
import { inScope } from '../access/engine.ts';
import type { Person } from '../access/portal/types.ts';
import { assertCan, assertInScope, requireStaff, scopeList } from '../access/service.ts';
import { accessLevelOf } from '../identity/access-level.ts';
import { foldText, hasWords } from '../../lib/fold-text.ts';
import { fullName } from '../../lib/format-name.ts';
import { maskMobile } from '../../lib/mask-mobile.ts';
import { STATUS } from '../reference/data.ts';
import { ensureIndividual } from '../residents/profile.ts';
import { blank, currentHome, missing, moveLink, openWithoutRow } from '../residents/households.ts';
import { forgetSameAccounts } from '../residents/identity-aliases.ts';
import { nothingKnown, takeOverNeeds } from '../residents/vulnerability.ts';
import { closedAtTheirRequest } from '../support/erasure.ts';
import { isOpen, VERIFY_REJECTIONS } from '../verification/service.ts';
import { formatDate } from '../../lib/format-date.ts';
import { NOT_RECORDED } from '../../lib/display-words.ts';
import { keepPlace } from './combined.ts';
import { heldBy, keptAccount } from './kept.ts';
import { matchOf } from './matcher.ts';

const SUB = 'Duplicate accounts';
const DUPLICATE_REASON = VERIFY_REJECTIONS.find((r) => r.reason.startsWith('Duplicate'))!;
const inWords = (parts: string[]) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);

/**
 * Same person (portal settleDuplicate): the second sign-up is kept but blocked, so it can never be verified; an open
 * verification is rejected with the standard duplicate reason. Nothing is deleted or suspended.
 */
async function markSame(tx: RepositoryFactory, b: ResidentAccountRow, at: string, by: { id: string | null; name: string }) {
  for (const s of await tx.repo(C.verificationSubmissions).all({ account_id: b.id })) {
    if (isOpen(s))
      await tx.repo(C.verificationSubmissions).update(s.id, {
        status: 'Rejected',
        rejection: { ...DUPLICATE_REASON },
        decided_at: at,
        decided_by_user_id: by.id,
        decided_by_name: by.name,
      });
  }
  const verified = accessLevelOf(b.status) === 'Verified';
  return tx.repo(C.residentAccounts).update(b.id, { blocked: true, ...(verified ? {} : { status: STATUS.rejected! }) });
}

/**
 * Settling a pair as the same person blocks the second account, and a blocked account's family can't be checked out of a
 * center. So the pair waits while any of them is inside or on the way to one (25 Dec 2026). The resident's own "Yes, this
 * is me" is not held back: the center counts them all the same, and Reopen lifts the block.
 */
async function refuseWhileInside(tx: RepositoryFactory, b: ResidentAccountRow) {
  const family = await tx.repo(C.families).findOne({ owner_account_id: b.id });
  if (!family) return;
  const inside = await tx
    .repo(C.evacuationMembers)
    .find({ where: { family_id: family.id }, in: { state: ['present', 'in_transit'] }, limit: 1 });
  if (inside.length)
    throw new AppError(
      409,
      'DUPLICATE_STILL_INSIDE',
      "The second account's family is inside an evacuation center, or on the way to one. They have to be checked out first, then this pair can be settled. Nothing was changed.",
    );
}

const staysBlocked = (held: DuplicateCandidateRow) =>
  `The second account stays blocked: ${held.ref} settled it as the same person as another account.`;

/** Whether one of these household members is inside a center, or on the way to one. */
const insideNow = async (tx: RepositoryFactory, member_id: string[]): Promise<boolean> =>
  (await tx.repo(C.evacuationMembers).find({ in: { member_id, state: ['present', 'in_transit'] }, limit: 1 })).length > 0;

/**
 * "Same person": the account that is kept. The first account of the pair can itself have been settled as somebody's second one;
 * then everything goes to the account that was kept there, not to the closed copy, where no list shows it (26 Dec 2026).
 */
async function keptFor(tx: RepositoryFactory, person: Person, a: ResidentAccountRow, b: ResidentAccountRow): Promise<ResidentAccountRow> {
  const kept = await keptAccount(tx, a);
  if (await closedAtTheirRequest(tx, kept))
    throw new AppError(
      409,
      'FIRST_ACCOUNT_DELETED',
      'The account that would be kept was deleted at the resident’s request, so it can’t be kept. Choose Different people: the second account then goes on as usual.',
    );
  if (kept.id === b.id)
    throw new AppError(
      409,
      'SECOND_ACCOUNT_KEPT',
      'The first account was already settled as a copy of the second one, so the second one is the account that is kept. Choose Different people to close this pair: nothing changes for either account.',
    );
  // What a record made by staff hands over stays with the account it went to once somebody signs in to that one. So a pair that
  // still asks whether that account is itself a second one is settled first.
  const first = !b.user_id && kept.user_id ? await tx.repo(C.duplicateCandidates).findOne({ b_account_id: kept.id, status: 'open' }) : null;
  if (first)
    throw new AppError(
      409,
      'FIRST_PAIR_OPEN',
      `${first.ref} has to be settled first: it asks whether the account that would be kept here is itself a second one. ${
        inScope(person, 'residents', first.barangay)
          ? `Open ${first.ref} and settle it`
          : `That pair belongs to ${first.barangay}: ask somebody who handles that barangay to settle it`
      }, then come back to this pair. Nothing was changed.`,
      { ref: first.ref },
    );
  return kept;
}

/**
 * Kim, 24 Nov 2026 (the registry "works flawlessly with other features"): when the second record has no sign-in (it was
 * imported or added by staff) and it is the same person as the one who signed up, the registry record joins the
 * sign-up, as Esperanza confirms a sign-up onto its registry record: its household members move to the kept account's
 * family, and the kept profile takes the details it is missing (sector marks are added, never removed). What is known of their
 * needs goes along. Returns what moved, in words, for the pair's history, and whether their needs stayed behind.
 * When the kept person's household was combined into another one (2 Jan 2027), everybody goes to that one, where the lists show them.
 */
async function mergeRegistryRecord(
  tx: RepositoryFactory,
  a: ResidentAccountRow,
  b: ResidentAccountRow,
  req: FastifyRequest,
): Promise<{ done: string[]; needsLeft: boolean }> {
  const done: string[] = [];
  if (b.user_id) return { done, needsLeft: false };
  const ia = await ensureIndividual(tx, a);
  const ib = await tx.repo(C.individuals).findOne({ account_id: b.id });
  if (ib) {
    const patch = missing(ia, ib, [
      'civil_status',
      'sitio_purok',
      'complete_address',
      'occupation',
      'educational_attainment',
      'family_name',
      'rsbsa_no',
      'fishr_no',
      'four_ps_since',
    ]);
    const info = { ...ia.household };
    let infoChanged = false;
    for (const [k, v] of Object.entries(ib.household ?? {}))
      if (blank((info as Record<string, unknown>)[k]) && !blank(v)) {
        (info as Record<string, unknown>)[k] = v;
        infoChanged = true;
      }
    if (infoChanged) patch['household'] = info;
    if (Object.keys(patch).length) {
      await tx.repo(C.individuals).update(ia.id, patch);
      done.push('the details the profile was missing');
    }
  }
  const hb = await tx.repo(C.households).findOne({ owner_account_id: b.id });
  const fb = hb ? await tx.repo(C.families).findOne({ household_id: hb.id }) : null;
  const members = fb ? await tx.repo(C.familyMembers).find({ where: { family_id: fb.id } }) : [];
  // Read before anybody moves: a family's needs hold only who is still in it.
  // What was known of a household that was combined into another one went along then (residents/combine.ts).
  const needs = fb && !hb?.combined_into ? await tx.repo(C.vulnerability).findOne({ family_id: fb.id }) : null;
  const same = new Map<string, string>();
  if (hb && (members.length || hb.other_families.length)) {
    const { household, family } = await currentHome(tx, a, await ensureIndividual(tx, a));
    const owner = household.owner_account_id === a.id ? null : await tx.repo(C.residentAccounts).require(household.owner_account_id);
    const head = owner ? await ensureIndividual(tx, owner) : null;
    const theirs = await tx.repo(C.familyMembers).find({ where: { family_id: family.id } });
    let position = Math.max(0, ...theirs.map((m) => m.position));
    let moved = 0;
    let filled = 0;
    // The resident may have typed their family in again after signing up: nobody is listed twice (26 Dec 2026).
    const who = (m: { full_name: string; birthdate: string | null }) => `${foldText(m.full_name)}|${m.birthdate ?? ''}`;
    const listed = new Map(theirs.map((m) => [who(m), m]));
    for (const m of members.sort((x, y) => x.position - y.position)) {
      if (m.linked_account_id === a.id) continue; // the kept account itself
      if (head && (m.linked_account_id === head.account_id || who(m) === who({ full_name: fullName(head), birthdate: head.birthdate }))) {
        same.set(family.head_individual_id, m.id); // the head of the household the kept person is in now
        continue;
      }
      const there = listed.get(who(m));
      same.set(there?.id ?? m.id, m.id);
      if (there) {
        // Listed on both: what staff recorded about them is kept, as for the profile above.
        const more = missing(there, m, [
          'sex',
          'civil_status',
          'occupation',
          'educational_attainment',
          'rsbsa_no',
          'fishr_no',
          'four_ps_since',
        ]);
        // An account of their own is linked to one row only, and not to somebody who is inside a center just now.
        if (m.linked_account_id && !there.linked_account_id && !(await insideNow(tx, [m.id, there.id]))) {
          await moveLink(tx, m, there, more);
          filled++;
        } else if (Object.keys(more).length) {
          await tx.repo(C.familyMembers).update(there.id, more);
          filled++;
        }
        continue;
      }
      if (theirs.length + moved >= 30) break;
      await tx.repo(C.familyMembers).update(m.id, {
        family_id: family.id,
        household_id: household.id,
        owner_account_id: household.owner_account_id,
        position: ++position,
        // How they are related was said of the kept person, and somebody else is the head there.
        ...(head ? { relationship_to_head: 'Other Relative' } : {}),
      });
      moved++;
    }
    // Nor is another family of the house, also when a pair is settled, reopened and settled again.
    const house = (o: OtherFamilyRef) => foldText(`${o.family_name}|${o.head_name}`);
    const others = hb.other_families.filter(
      (o) => !household.other_families.some((k) => k.family_id === o.family_id || house(k) === house(o)),
    );
    if (others.length)
      await tx.repo(C.households).update(household.id, { other_families: [...household.other_families, ...others].slice(0, 10) });
    if (moved) done.push(`${moved} household ${moved === 1 ? 'member' : 'members'}`);
    if (filled) done.push(`the details missing for ${filled} ${filled === 1 ? 'member' : 'members'} listed on both`);
    if (others.length) done.push(`${others.length} other ${others.length === 1 ? 'family' : 'families'} of the house`);
  }
  if (!fb || !needs || nothingKnown(needs)) return { done, needsLeft: false };
  // Health notes go only to somebody with the same name and birth date. One mobile number can stand beside several neighbors on a
  // barangay's list, and the wrong button would show one family what the other one needs.
  if (!['name', 'birthdate'].every((f) => matchOf(a, b)?.fields.includes(f))) return { done, needsLeft: true };
  const { family, person_id } = await currentHome(tx, a, await ensureIndividual(tx, a));
  same.set(person_id, fb.head_individual_id);
  if (await takeOverNeeds(tx, needs, family, same, req)) done.push('what was known of their needs');
  return { done, needsLeft: false };
}

/**
 * Moves the second account's requests onto the kept account, each with its payout (one unit of work with the decision). By
 * account, so a record that staff made hands its imported past records to the resident's own account: whether somebody had this
 * help before is read from the requests of that one account. A past record keeps the barangay where the help was given, as when
 * staff link it by hand (imports/link.ts).
 */
async function mergeRequests(tx: RepositoryFactory, a: ResidentAccountRow, b: ResidentAccountRow, at: string): Promise<string[]> {
  const moved: string[] = [];
  for (const r of await tx.repo(C.requests).all({ applicant_account_id: b.id })) {
    const clash =
      a.user_id && r.client_uuid ? await tx.repo(C.requests).findOne({ applicant_user_id: a.user_id, client_uuid: r.client_uuid }) : null;
    await tx.repo(C.requests).update(r.id, {
      applicant_user_id: a.user_id,
      applicant_account_id: a.id,
      applicant_name: fullName(a),
      ...(r.source === 'Imported' ? {} : { barangay: a.barangay, barangay_id: a.barangay_id }),
      link_key: null,
      ...(clash ? { client_uuid: `${r.client_uuid}-merged` } : {}),
      status_history: [
        ...r.status_history,
        {
          status: r.status,
          at,
          remarks: `Moved from duplicate account ${b.resident_no} to ${a.resident_no}.`,
          actor: 'System',
          by_user_id: null,
          kind: 'note',
        },
      ],
    });
    const payout = await tx.repo(C.tulongPayouts).findOne({ request_id: r.id });
    if (payout) await tx.repo(C.tulongPayouts).update(payout.id, { account_id: a.id, user_id: a.user_id });
    moved.push(r.id);
  }
  return moved;
}

/**
 * E2E 11 Dec 2026: the pair's `match` is what the matcher found when it flagged the pair and is never re-scored (a
 * resident must not dodge the duplicate check by renaming). Next to it, the accounts as they are now: `match_now` is
 * matchOf() on the current accounts (null when no rule matches any more) and `details_changed` says it is not the
 * stored match (another rule, other fields or another score), so a page never shows "Same name" beside two names.
 */
function currentMatch(d: DuplicateCandidateRow, a: ResidentAccountRow, b: ResidentAccountRow) {
  const now = matchOf(a, b);
  const sameFields = (x: string[], y: string[]) => x.length === y.length && [...x].sort().join('|') === [...y].sort().join('|');
  const details_changed = !now || now.rule !== d.match.rule || now.score !== d.match.score || !sameFields(now.fields, d.match.fields);
  return { match_now: now, details_changed };
}

// ---------------------------------------------------------------- citizen (the verified owner answers)

/** `self` is the owner's account (side a), `other` the second sign-up (side b). */
function citizenDto(d: DuplicateCandidateRow, self: ResidentAccountRow, other: ResidentAccountRow) {
  const { match_now, details_changed } = currentMatch(d, self, other);
  return {
    id: d.id,
    ref: d.ref,
    detected_at: d.created_at,
    status: d.status,
    resolution: d.resolution,
    citizen_response: d.citizen_response,
    can_respond: d.status === 'open' && d.citizen_response === null,
    other: {
      barangay: other.barangay,
      registered_at: other.created_at,
      mobile: maskMobile(other.mobile),
      verified: accessLevelOf(other.status) === 'Verified',
    },
    matched: d.match.fields,
    matched_now: match_now?.fields ?? null,
    details_changed,
  };
}

export async function myDuplicates(req: FastifyRequest) {
  const { account } = await requireCitizen(req);
  const { store } = req.server.deps;
  const rows = (await store.repo(C.duplicateCandidates).all({ a_account_id: account.id })).sort((x, y) =>
    y.created_at.localeCompare(x.created_at),
  );
  const items = [];
  for (const d of rows) {
    const other = await store.repo(C.residentAccounts).get(d.b_account_id);
    if (other) items.push(citizenDto(d, account, other));
  }
  return { items };
}

export async function respondToDuplicate(req: FastifyRequest, id: string, response: 'confirmed' | 'reported') {
  const { account, user } = await requireCitizen(req);
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const d = await tx.repo(C.duplicateCandidates).get(id);
    if (!d || d.a_account_id !== account.id) throw new AppError(404, 'NOT_FOUND', 'No such duplicate alert');
    if (accessLevelOf(account.status) !== 'Verified')
      throw new AppError(403, 'VERIFIED_ONLY', 'Only the verified account can answer a duplicate alert');
    if (d.citizen_response)
      throw new AppError(409, 'ALREADY_ANSWERED', 'You already answered this alert', { citizen_response: d.citizen_response });
    if (d.status !== 'open') throw new AppError(409, 'ALREADY_SETTLED', 'The LGU already settled this pair', { resolution: d.resolution });
    const at = clock.now().toISOString();
    const who = fullName(account);
    let patch: Partial<DuplicateCandidateRow>;
    let b = await tx.repo(C.residentAccounts).require(d.b_account_id);
    // A record that staff made (nobody signs in with it) waits for staff's "Same person", also after a "Yes, this is me": only
    // that brings its household members over. Blocked here, they dropped out of the registry with it (26 Dec 2026).
    // The same when the second account is the former head of a combined household: its line there has to go to the kept account.
    const lived = await tx.repo(C.households).findOne({ owner_account_id: b.id });
    const forStaff = response === 'confirmed' && (!b.user_id || !!lived?.combined_into);
    if (response === 'confirmed' && !forStaff) {
      // "Yes, this is me": the duplicate stays unverified and can't be upgraded (mobile _ResolvedCard).
      b = await markSame(tx, b, at, { id: user.id, name: who });
      patch = { status: 'settled', resolution: 'same', decided_by_user_id: user.id, decided_by: `${who} (resident)`, decided_at: at };
    } else {
      // "No, this is not me": flagged for administrative investigation; nothing is suspended automatically.
      patch = {};
    }
    const updated = await tx.repo(C.duplicateCandidates).update(
      d.id,
      {
        ...patch,
        citizen_response: response,
        citizen_responded_at: at,
        history: [
          ...d.history,
          {
            what: !forStaff
              ? response === 'confirmed'
                ? 'The verified resident confirmed the second account is theirs. It stays unverified.'
                : 'The verified resident reported the second account is not theirs. Flagged for investigation.'
              : lived?.combined_into
                ? 'The verified resident confirmed the second account is theirs. Settle it as Same person, so that their place in the combined household goes to the account that is kept.'
                : 'The verified resident confirmed the second record is theirs. Settle it as Same person to bring its household members over.',
            by: who,
            at,
          },
        ],
      },
      d.version,
    );
    await events.emit(
      tx,
      {
        type: 'duplicate.answered',
        entity: 'duplicate_candidate',
        entity_id: d.id,
        payload: { response, ref: d.ref, b_user_id: b.user_id },
      },
      { actor_user_id: user.id, request_id: req.id },
    );
    return citizenDto(updated, account, b);
  });
}

// ---------------------------------------------------------------- staff

async function staffDto(tx: RepositoryFactory, d: DuplicateCandidateRow) {
  const a = await tx.repo(C.residentAccounts).require(d.a_account_id);
  const b = await tx.repo(C.residentAccounts).require(d.b_account_id);
  const side = async (r: ResidentAccountRow, kind: string) => {
    const ind = await ensureIndividual(tx, r);
    const v = (await tx.repo(C.verificationSubmissions).all({ account_id: r.id })).sort((x, y) =>
      y.created_at.localeCompare(x.created_at),
    )[0];
    return {
      account_id: r.id,
      resident_no: r.resident_no,
      name: fullName(r),
      kind,
      verified: accessLevelOf(r.status) === 'Verified',
      status: r.status,
      blocked: r.blocked,
      fields: [
        ['Date of birth', r.birthdate ?? NOT_RECORDED],
        ['Address', [ind.sitio_purok, r.barangay].filter(Boolean).join(', ') || NOT_RECORDED],
        ['Mobile', maskMobile(r.mobile) || NOT_RECORDED],
        ['ID shown', v?.id_type ?? NOT_RECORDED],
      ] as [string, string][],
    };
  };
  // Historical imports: a registry record staff imported has no sign-in of its own.
  const imported = (r: ResidentAccountRow, label: string) => (r.user_id ? label : `Imported registry record, ${formatDate(r.created_at)}`);
  const sides = [
    await side(
      a,
      imported(
        a,
        accessLevelOf(a.status) === 'Verified' ? `Verified since ${formatDate(a.created_at)}` : `Signed up ${formatDate(a.created_at)}`,
      ),
    ),
    await side(b, imported(b, `Second sign-up, ${formatDate(b.created_at)}`)),
  ];
  const outcome = d.resolution === 'same' ? 'Same person: verified account kept' : d.resolution === 'different' ? 'Different people' : '';
  return {
    id: d.id,
    ref: d.ref,
    barangay: d.barangay,
    status: d.status,
    resolution: d.resolution,
    outcome,
    match: d.match,
    ...currentMatch(d, a, b),
    detected_by: d.detected_by,
    detected_at: d.created_at,
    citizen_response: d.citizen_response,
    sides,
    same: sides[0]!.fields.map((f, i) => f[1] !== '' && f[1] === sides[1]!.fields[i]![1]),
    can_reopen: d.status === 'settled' && accessLevelOf(b.status) !== 'Verified',
    merged_request_ids: d.merged_request_ids,
    history: d.history,
    version: d.version,
  };
}

/**
 * v1.1.1 filters, all optional (none → the whole scoped list, as before): `barangay` (403 outside my scope), `q`
 * (pair ref, either side's name or resident number) and `limit`/`cursor` (the standard `next_cursor` paging).
 */
export async function staffDuplicates(
  req: FastifyRequest,
  q: {
    status?: 'open' | 'settled' | undefined;
    barangay?: string | undefined;
    q?: string | undefined;
    cursor?: string | undefined;
    limit?: number | undefined;
  },
) {
  const ctx = await requireStaff(req);
  const { store } = req.server.deps;
  if (q.barangay) assertInScope(ctx.person, 'residents', q.barangay);
  let rows = await store
    .repo(C.duplicateCandidates)
    .all({ ...(q.status ? { status: q.status } : {}), ...(q.barangay ? { barangay: q.barangay } : {}) });
  rows = scopeList(ctx.person, 'residents', rows, (d) => d.barangay);
  if (q.q) {
    const needle = q.q.toLowerCase();
    const ids = [...new Set(rows.flatMap((d) => [d.a_account_id, d.b_account_id]))];
    const accounts = new Map((await store.repo(C.residentAccounts).find({ in: { id: ids } })).map((a) => [a.id, a]));
    const hit = (id: string) => {
      const a = accounts.get(id);
      return !!a && (hasWords(fullName(a), needle) || a.resident_no.toLowerCase().includes(needle));
    };
    rows = rows.filter((d) => d.ref.toLowerCase().includes(needle) || hit(d.a_account_id) || hit(d.b_account_id));
  }
  // Reported by the verified resident first, then open, then newest.
  rows.sort(
    (x, y) =>
      Number(y.citizen_response === 'reported' && y.status === 'open') - Number(x.citizen_response === 'reported' && x.status === 'open') ||
      Number(y.status === 'open') - Number(x.status === 'open') ||
      y.created_at.localeCompare(x.created_at) ||
      y.id.localeCompare(x.id),
  );
  const page = optionalPageAfterId(rows, q.cursor, q.limit);
  return store.run(async (tx) => ({
    items: await Promise.all(page.items.map((d) => staffDto(tx, d))),
    total: rows.length,
    next_cursor: page.next_cursor,
  }));
}

async function loadForStaff(tx: RepositoryFactory, req: FastifyRequest, id: string) {
  const ctx = await requireStaff(req);
  const d = (await tx.repo(C.duplicateCandidates).get(id)) ?? (await tx.repo(C.duplicateCandidates).findOne({ ref: id }));
  if (!d) throw new AppError(404, 'NOT_FOUND', `No duplicate pair "${id}"`);
  assertInScope(ctx.person, 'residents', d.barangay);
  return { ctx, d };
}

export async function staffDuplicate(req: FastifyRequest, id: string) {
  const { store } = req.server.deps;
  return store.run(async (tx) => staffDto(tx, (await loadForStaff(tx, req, id)).d));
}

export async function settleDuplicate(
  req: FastifyRequest,
  id: string,
  body: { decision: 'same' | 'different'; merge_requests?: boolean | undefined; expected_version?: number | undefined },
) {
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const { ctx, d } = await loadForStaff(tx, req, id);
    assertCan(ctx.person, 'residents', SUB, 'Verify');
    if (d.status !== 'open') throw new AppError(409, 'ALREADY_SETTLED', `${d.ref} is already settled`, { resolution: d.resolution });
    let b = await tx.repo(C.residentAccounts).require(d.b_account_id);
    const a = await tx.repo(C.residentAccounts).require(d.a_account_id);
    const closed = await closedAtTheirRequest(tx, b);
    const held = b.blocked ? await heldBy(tx, b.id, d.id) : null;
    const kept = body.decision === 'same' ? await keptFor(tx, ctx.person, a, b) : a;
    if (body.decision === 'same' && accessLevelOf(b.status) === 'Verified')
      throw new AppError(409, 'SECOND_VERIFIED', 'The second sign-up is already verified. Revoke its verification first.');
    if (body.merge_requests && body.decision !== 'same')
      throw new AppError(400, 'MERGE_NEEDS_SAME', 'Requests can only be moved when both accounts are the same person');
    const at = clock.now().toISOString();
    const before = await staffDto(tx, d);
    let merged: string[] = [];
    let joined: string[] = [];
    let needsLeft = false;
    let place: string | null = null;
    if (body.decision === 'same') {
      // An account that is blocked already changes nothing for the center.
      if (!b.blocked) await refuseWhileInside(tx, b);
      place = await keepPlace(tx, req, { kept, second: b, at, by: { id: ctx.user.id, name: ctx.actor.name } });
      b = await markSame(tx, b, at, { id: ctx.user.id, name: ctx.actor.name });
      // What a second sign-up sent itself moves only when asked. Past help on a record that staff made always comes along (26 Dec
      // 2026): left on the closed record, nobody saw it, and the same help could be given again.
      if (body.merge_requests || !b.user_id) merged = await mergeRequests(tx, kept, b, at);
      ({ done: joined, needsLeft } = await mergeRegistryRecord(tx, kept, b, req));
      if (!b.user_id && merged.length) joined.unshift(`${merged.length} past Tulong ${merged.length === 1 ? 'record' : 'records'}`);
    } else {
      const was = held ? null : await tx.repo(C.individuals).findOne({ account_id: b.id });
      if (was) await forgetSameAccounts(tx, was.id);
      if (b.blocked && !closed && !held) b = await tx.repo(C.residentAccounts).update(b.id, { blocked: false });
    }
    const to = kept.id === a.id ? a.resident_no : `${kept.resident_no}, the account that is kept for ${a.resident_no}`;
    const what =
      body.decision === 'same'
        ? `Settled as the same person. The second sign-up cannot be verified.${merged.length && b.user_id ? ` ${merged.length} request(s) moved to ${to}.` : ''}${joined.length ? ` From the registry record ${b.resident_no}: ${inWords(joined)} joined ${to}.` : ''}${place ? ` ${place}` : ''}${needsLeft ? ` What ${b.resident_no} says of the family’s care needs was not copied, because the name or the date of birth is not the same: ask the family again.` : ''}`
        : closed
          ? 'Settled as different people. The second account was deleted at the resident’s request and stays closed.'
          : held
            ? `Settled as different people. ${staysBlocked(held)}`
            : 'Settled as different people. The second sign-up goes on to verification.';
    const updated = await tx.repo(C.duplicateCandidates).update(
      d.id,
      {
        status: 'settled',
        resolution: body.decision,
        merged_request_ids: [...d.merged_request_ids, ...merged],
        decided_by_user_id: ctx.user.id,
        decided_by: ctx.actor.name,
        decided_at: at,
        history: [...d.history, { what, by: ctx.actor.name, at }],
      },
      body.expected_version ?? d.version,
    );
    const after = await staffDto(tx, updated);
    await appendAudit(tx, req, {
      action: 'duplicate.settle',
      entity: 'duplicate_candidate',
      entity_id: d.id,
      before,
      after: { ...after, merged },
    });
    await events.emit(
      tx,
      {
        type: 'duplicate.settled',
        entity: 'duplicate_candidate',
        entity_id: d.id,
        payload: { ref: d.ref, decision: body.decision, b_user_id: b.user_id, a_user_id: a.user_id, merged: merged.length },
      },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
    return after;
  });
}

export async function reopenDuplicate(req: FastifyRequest, id: string, reason: string) {
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const { ctx, d } = await loadForStaff(tx, req, id);
    assertCan(ctx.person, 'residents', SUB, 'Verify');
    if (d.status !== 'settled') throw new AppError(409, 'NOT_SETTLED', `${d.ref} is still open`);
    const a = await tx.repo(C.residentAccounts).require(d.a_account_id);
    const b = await tx.repo(C.residentAccounts).require(d.b_account_id);
    if (accessLevelOf(b.status) === 'Verified')
      throw new AppError(409, 'SECOND_VERIFIED', 'A second sign-up that is already verified stays verified; this pair cannot be reopened');
    const at = clock.now().toISOString();
    const before = await staffDto(tx, d);
    // Back on hold: the block this pair set is lifted (moved requests stay where they are). An account that was deleted at the
    // resident's request since then stays closed, and one that another pair settled as somebody's second one stays blocked.
    const held = d.resolution === 'same' && b.blocked ? await heldBy(tx, b.id, d.id) : null;
    const lifted = d.resolution === 'same' && b.blocked && !held && !(await closedAtTheirRequest(tx, b));
    if (lifted) await tx.repo(C.residentAccounts).update(b.id, { blocked: false });
    const stays: string[] = [];
    // Their line in a combined household went to the kept account, so their own household would stay closed with nobody to open it.
    if (lifted && (await openWithoutRow(tx, b.id)))
      stays.push(
        `The own household of ${b.resident_no} is open again, with nobody else in it. Their line in the combined household stays with the account that was kept: check both households.`,
      );
    // What a record made by staff handed over is not taken back, so the history says it. Nothing went over when the resident
    // settled the pair ("Yes, this is me", before 26 Dec 2026).
    if (d.resolution === 'same' && !b.user_id && d.decided_by_user_id !== a.user_id)
      stays.push(
        `Household members, care needs and past records that went over from ${b.resident_no} stay with the account that was kept: check both households.`,
      );
    if (held) stays.push(staysBlocked(held));
    const what = [`Reopened: ${reason}${stays.length && !/[.!?]$/.test(reason) ? '.' : ''}`, ...stays].join(' ');
    const updated = await tx.repo(C.duplicateCandidates).update(
      d.id,
      {
        status: 'open',
        resolution: null,
        decided_by_user_id: null,
        decided_by: null,
        decided_at: null,
        history: [...d.history, { what, by: ctx.actor.name, at }],
      },
      d.version,
    );
    const after = await staffDto(tx, updated);
    await appendAudit(tx, req, {
      action: 'duplicate.reopen',
      entity: 'duplicate_candidate',
      entity_id: d.id,
      before,
      after: { ...after, reason },
    });
    return after;
  });
}
