import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  C,
  type DuplicateCandidateRow,
  type FamilyMemberRow,
  type FamilyRow,
  type IndividualRow,
  type OtherFamilyRef,
} from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { foldText } from '../../lib/fold-text.ts';
import { fullName } from '../../lib/format-name.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { assertCan, assertInScope, requireStaff, type StaffContext } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange } from '../audit/no-change.ts';
import { matchOf } from '../duplicates/matcher.ts';
import { accessLevelOf } from '../identity/access-level.ts';
import { splitFullName } from '../imports/fields.ts';
import { OPEN_STAGES } from '../relief-intake/service.ts';
import { operationEnded } from '../relief-rules/holds.ts';
import { keptAccount } from '../duplicates/kept.ts';
import { closedAtTheirRequest } from '../support/erasure.ts';
import {
  bareName,
  callThem,
  combinedAlready,
  homeName,
  homeOf,
  MAX_MEMBERS,
  MAX_OTHER_FAMILIES,
  membersOf,
  missing,
  moveLink,
  nextPosition,
  pointTo,
  RELATIONSHIPS,
  type Home,
} from './households.ts';
import { rememberMemberAlias, rememberSameAccounts, rememberSamePerson } from './identity-aliases.ts';
import { ageOn } from './profile.ts';
import { applyIndividualPatch } from './service.ts';
import { nothingKnown, takeOverNeeds } from './vulnerability.ts';

/**
 * Combine two households into one (2 Jan 2027). Both heads are real people on record; staff choose which of them stays the head.
 * The household of that head stays, everybody of the other one moves into it with the id they have, and its former head joins as a
 * member linked to their own account: that link is what stops a second pack and a second evacuation center for one person. The
 * other household is closed, not deleted (HouseholdRow.combined_into). The preview writes nothing and names everything that stops
 * it; the save looks again at all of it and then writes in one unit of work, or not at all.
 */

const HEAD = 'head';
const State = z.enum(['deceased', 'moved_out']).nullable();
const NoteOut = z.object({ code: z.string(), message: z.string() });
export const CombineQuery = z.object({
  with: z.string().min(1).meta({ description: 'The id of the other household' }),
  head: z
    .string()
    .min(1)
    .optional()
    .meta({ description: 'The account id of the head who stays; left out, the server proposes the one who is verified and uses the app' }),
});
export const CombineAnswer = z
  .object({
    households: z.array(
      z.object({
        id: z.string(),
        family_name: z.string(),
        head: z.object({
          account_id: z.string(),
          name: z.string(),
          resident_no: z.string(),
          uses_app: z.boolean(),
          verified: z.boolean(),
          available: z.boolean().meta({
            description:
              'False when this person cannot be the head now: deceased, moved out, blocked, or the account is closed (or asked to be closed)',
          }),
        }),
        barangay: z.string(),
        purok: z.string(),
        address: z.string(),
        people: z.number().int(),
      }),
    ),
    head: z.string().meta({ description: 'The account id of the head: the one asked for, or the proposal' }),
    staying_id: z.string(),
    staying: z.array(z.object({ id: z.string(), name: z.string(), relationship: z.string(), state: State })),
    joining: z.array(
      z.object({
        person: z.string().meta({ description: 'The member id, or "head" for the head of the household that closes' }),
        name: z.string(),
        age: z.number().int().nullable(),
        sex: z.string().nullable(),
        relationship_now: z.string().nullable().meta({ description: 'To the head of the household that closes; null for that head' }),
        state: State,
        already_listed: z.boolean().meta({ description: 'The head who joins is already a member of the household that stays' }),
        match: z
          .object({ id: z.string(), name: z.string(), kind: z.enum(['same', 'maybe']) })
          .nullable()
          .meta({ description: '`same`: certain, counted once. `maybe`: send the answer as `same_as` (this id, or null for two people)' }),
      }),
    ),
    named_only: z.array(
      z.object({
        family_id: z.string(),
        family_name: z.string(),
        head_name: z.string(),
        people: z.number().int(),
        looks_like_joining: z.boolean(),
      }),
    ),
    people_after: z.number().int().meta({ description: 'Each `same` counted once and each `maybe` as two people' }),
    blocks: z.array(NoteOut).meta({ description: 'Everything that stops it, in the order in which the save looks' }),
    warnings: z.array(NoteOut).meta({ description: 'What staff should know; it can go on' }),
    seen: z.string().meta({ description: 'Send it back with the save: a change made in between is then 409 VERSION_CONFLICT' }),
  })
  .meta({ id: 'HouseholdCombinePreview', description: 'What combining two households would do; nothing is changed' });
export const CombineBody = z
  .object({
    other_id: z.string().min(1),
    head_account_id: z.string().min(1),
    seen: z.string().min(1).max(200),
    people: z
      .array(
        z
          .object({
            person: z.string().min(1),
            relationship_to_head: z.enum(RELATIONSHIPS).optional(),
            same_as: z.string().min(1).nullable().optional(),
          })
          .strict(),
      )
      .max(MAX_MEMBERS * 2),
    remove_named: z.array(z.string().min(1).max(64)).max(MAX_OTHER_FAMILIES * 2),
  })
  .strict();
type Answer = z.infer<typeof CombineBody>['people'][number];
type Note = z.infer<typeof NoteOut>;

/** One of the two households, with all that a check or a save needs. */
interface Side extends Home {
  family: FamilyRow;
  ind: IndividualRow;
  members: FamilyMemberRow[];
  /**
   * The head's own request to delete the account: it waits for an answer, or it was done and the account is closed for good.
   * `settled`: Duplicate accounts settled this account as a second one of somebody in the other household, so it is closed too.
   */
  leaving: 'asked' | 'closed' | 'settled' | null;
  /** With `settled`: the account that was kept. */
  kept?: string;
}
interface Person {
  name: string;
  birthdate: string | null;
  account: string | null;
}
/** Somebody as their household lists them. `row` is null for the head, whose details are on their own record. */
interface Listed {
  id: string;
  row: FamilyMemberRow | null;
  who: Person;
}
interface Match {
  kind: 'same' | 'maybe';
  there: Listed;
}
type Joining = Listed & { match: Match | null };
/** Who is counted once, who comes in as a person of their own, and who still has to be answered. */
interface Plan {
  once: (Listed & { match: Match })[];
  join: { person: Listed; relationship: string | null }[];
  open: Joining[];
}

const personOf = (m: FamilyMemberRow): Person => ({ name: m.full_name, birthdate: m.birthdate, account: m.linked_account_id });
const listed = (side: Side): Listed[] => [
  { id: side.ind.id, row: null, who: { name: fullName(side.ind), birthdate: side.ind.birthdate, account: side.head.id } },
  ...side.members.map((row) => ({ id: row.id, row, who: personOf(row) })),
];
const stateOf = (r: { deceased_on?: string | null; moved_out_on?: string | null }) =>
  r.deceased_on ? ('deceased' as const) : r.moved_out_on ? ('moved_out' as const) : null;
const available = (side: Side) => !side.head.blocked && !side.leaving && !stateOf(side.ind);
const verified = (side: Side) => accessLevelOf(side.head.status) === 'Verified';
/** An account that was closed for good can't be opened in the app any more. */
const closedForGood = (side: Side) => side.leaving === 'closed' || side.leaving === 'settled';
const usesApp = (side: Side) => side.head.user_id !== null && !closedForGood(side);
async function leavingOf(tx: RepositoryFactory, { head }: Home): Promise<Side['leaving']> {
  if (!head.user_id) return null;
  if (await closedAtTheirRequest(tx, head)) return 'closed';
  const asked = await tx.repo(C.privacyRequests).find({ where: { user_id: head.user_id, type: 'delete' } });
  // Approved a moment ago: the account is closed in the background.
  return asked.some((r) => r.status !== 'Rejected' && !r.erasure) ? 'asked' : null;
}

/** Both households. Nothing of them is shown, or refused with a name, before the person may change both. */
async function bothSides(tx: RepositoryFactory, ctx: StaffContext, id: string, otherId: string): Promise<[Side, Side]> {
  const sides: Side[] = [];
  for (const one of [id, otherId]) {
    const gone = () => new AppError(404, 'NOT_FOUND', 'This household is not on record. Search for it again.');
    const household = await tx.repo(C.households).get(one);
    if (!household) throw gone();
    assertInScope(ctx.person, 'residents', household.barangay);
    assertCan(ctx.person, 'residents', 'Households', 'Edit');
    const home = await homeOf(tx, household);
    const ind = await tx.repo(C.individuals).findOne({ account_id: home.head.id });
    if (!home.family || !ind) throw gone();
    const members = await membersOf(tx, home.family.id);
    sides.push({ ...home, family: home.family, ind, members, leaving: await leavingOf(tx, home) });
  }
  if (id === otherId) throw new AppError(409, 'COMBINE_SAME_HOUSEHOLD', 'Choose another household. This is the one you have open.');
  const [one, two] = [sides[0]!, sides[1]!];
  for (const [side, other] of [
    [one, two],
    [two, one],
  ] as const) {
    if (!side.head.blocked || side.leaving) continue;
    const kept = (await keptAccount(tx, side.head)).id;
    if (kept !== side.head.id && listed(other).some((p) => p.who.account === kept)) Object.assign(side, { leaving: 'settled', kept });
  }
  return [one, two];
}

/** The household of the chosen head stays, the other one closes. */
function stayingAndClosing([a, b]: [Side, Side], head: string | undefined): [Side, Side] {
  if (head !== undefined) {
    if (head !== a.head.id && head !== b.head.id)
      throw new AppError(400, 'VALIDATION_FAILED', 'Choose one of the two heads as the head.', { field: 'head_account_id' });
    return head === a.head.id ? [a, b] : [b, a];
  }
  if (available(a) !== available(b)) return available(a) ? [a, b] : [b, a];
  const strong = (side: Side) => usesApp(side) && verified(side);
  return strong(b) && !strong(a) ? [b, a] : [a, b];
}

/**
 * Changes when anything of the two households does. A member added in the app does not raise the household's own version, so every
 * row counts.
 */
function seenOf(sides: readonly Side[]): string {
  const rows = sides.flatMap((side) => [side.household, side.family, side.ind, ...side.members].map((r) => `${r.id}:${r.version}`));
  return createHash('sha256').update(rows.sort().join('|')).digest('hex');
}

// ---------------------------------------------------------------- the same person?

const pairOf = (x: string, y: string) => (x < y ? `${x}|${y}` : `${y}|${x}`);
/** What Duplicate accounts knows of these people: the pairs settled as two people, and the open ones that name a head. */
interface Pairs {
  different: Set<string>;
  /** Settled as one person: that is certain, whatever the two records say. */
  same: Set<string>;
  open: DuplicateCandidateRow[];
  /** Each account of the two households with the one that was kept for that person: itself, unless it was settled as a second one. */
  kept: Map<string, string>;
}
async function pairsOf(tx: RepositoryFactory, sides: readonly Side[]): Promise<Pairs> {
  const heads = sides.map((side) => side.head.id);
  const accounts = [...new Set([...heads, ...sides.flatMap((side) => side.members.flatMap((m) => m.linked_account_id ?? []))])];
  const repo = tx.repo(C.duplicateCandidates);
  const found = [...(await repo.find({ in: { a_account_id: accounts } })), ...(await repo.find({ in: { b_account_id: accounts } }))];
  const rows = [...new Map(found.map((d) => [d.id, d])).values()];
  const kept = new Map<string, string>();
  for (const a of await tx.repo(C.residentAccounts).find({ in: { id: accounts } })) kept.set(a.id, (await keptAccount(tx, a)).id);
  return {
    different: new Set(rows.filter((d) => d.resolution === 'different').map((d) => pairOf(d.a_account_id, d.b_account_id))),
    same: new Set(accounts.flatMap((a) => accounts.filter((b) => a < b && kept.get(a) === kept.get(b)).map((b) => pairOf(a, b)))),
    open: rows.filter((d) => d.status === 'open' && (heads.includes(d.a_account_id) || heads.includes(d.b_account_id))),
    kept,
  };
}

const givenNames = (p: ReturnType<typeof splitFullName>) =>
  foldText(`${p.first} ${p.middle ?? ''}`.replace(/\./g, ' '))
    .split(' ')
    .filter(Boolean);
/** "Juan M." is in "Juan Mendoza": a single letter stands for a name that starts with it. */
const within = (few: string[], many: string[]) =>
  few.every((w) => many.some((m) => m === w || (w.length === 1 && m.startsWith(w)) || (m.length === 1 && w.startsWith(m))));
/**
 * `same` is certain: one account, or the same full name and date of birth. `maybe` is for staff to answer: the same last and first
 * name while a date of birth is missing, or the middle name differs. Two dates of birth that differ are two people, and so is a
 * pair that Duplicate accounts settled as different people.
 */
function samePerson(a: Person, b: Person, known: Pick<Pairs, 'different' | 'same'>): Match['kind'] | null {
  if (a.account && a.account === b.account) return 'same';
  if (a.account && b.account && known.same.has(pairOf(a.account, b.account))) return 'same';
  if (a.account && b.account && known.different.has(pairOf(a.account, b.account))) return null;
  if (a.birthdate && b.birthdate && a.birthdate !== b.birthdate) return null;
  const sameDay = !!a.birthdate && a.birthdate === b.birthdate;
  if (foldText(a.name) === foldText(b.name)) return sameDay ? 'same' : 'maybe';
  const x = splitFullName(a.name);
  const y = splitFullName(b.name);
  if (foldText(x.last) !== foldText(y.last)) return null;
  if (x.suffix && y.suffix && foldText(x.suffix) !== foldText(y.suffix)) return null;
  const mine = givenNames(x);
  const theirs = givenNames(y);
  if (!mine[0] || mine[0] !== theirs[0]) return null;
  return sameDay || foldText(x.first) === foldText(y.first) || within(mine, theirs) || within(theirs, mine) ? 'maybe' : null;
}
/** Everybody of the household that closes, its head first, each with the person they are in the other household. */
function joiningOf(closing: Side, staying: Side, known: Pick<Pairs, 'different' | 'same'>): Joining[] {
  const there = listed(staying);
  const here = listed(closing);
  const taken = new Set<string>();
  const found = new Map<string, Match>();
  for (const kind of ['same', 'maybe'] as const)
    for (const p of here) {
      if (found.has(p.id)) continue;
      const match = there.find((t) => !taken.has(t.id) && samePerson(p.who, t.who, known) === kind);
      if (!match) continue;
      found.set(p.id, { kind, there: match });
      taken.add(match.id);
    }
  return here.map((p) => ({ ...p, match: found.get(p.id) ?? null }));
}
const keyOf = (p: Listed) => (p.row ? p.row.id : HEAD);
/** `answers` is null for the preview: nobody was asked yet. */
function planOf(joining: Joining[], answers: readonly Answer[] | null): Plan {
  const plan: Plan = { once: [], join: [], open: [] };
  for (const p of joining) {
    const answer = answers?.find((x) => x.person === keyOf(p));
    if (p.match && (p.match.kind === 'same' || answer?.same_as === p.match.there.id)) plan.once.push({ ...p, match: p.match });
    else if (!p.match || answer?.same_as === null) plan.join.push({ person: p, relationship: answer?.relationship_to_head ?? null });
    else plan.open.push(p);
  }
  return plan;
}

// ---------------------------------------------------------------- families listed by name only

const NOTHING = { different: new Set<string>(), same: new Set<string>() };
const sizeOf = (o: OtherFamilyRef) => o.members.length + (o.head_name ? 1 : 0);
const sameHouse = (o: OtherFamilyRef) => foldText(`${o.family_name}|${o.head_name}`);
const sameName = (o: OtherFamilyRef, home: Side) => foldText(bareName(o.family_name)) === foldText(homeName(home));
/** Both lists in one. `itself`: a line that is the other household, which is here with its people now. */
function namedOf(staying: Side, closing: Side) {
  const kept: { line: OtherFamilyRef; looks: boolean }[] = [];
  const itself: string[] = [];
  const add = (o: OtherFamilyRef, other: Side) => {
    const head = { name: fullName(other.ind), birthdate: null, account: null };
    if (o.family_id === other.family.id || (sameName(o, other) && foldText(o.head_name) === foldText(head.name))) itself.push(o.family_id);
    else {
      const sameHead = !!o.head_name && samePerson({ name: o.head_name, birthdate: null, account: null }, head, NOTHING) !== null;
      kept.push({ line: o, looks: sameHead || sameName(o, other) });
    }
  };
  for (const o of staying.household.other_families) add(o, closing);
  for (const o of closing.household.other_families)
    if (!kept.some((k) => k.line.family_id === o.family_id || sameHouse(k.line) === sameHouse(o))) add(o, staying);
  return { kept, itself };
}

// ---------------------------------------------------------------- what stops it

interface Case {
  staying: Side;
  closing: Side;
  plan: Plan;
  pairs: Pairs;
  named: ReturnType<typeof namedOf>;
  at: string;
}
const ACTIVE: Array<'present' | 'in_transit'> = ['present', 'in_transit'];
export const them = (sex: string | null) => (sex === 'Female' ? 'her' : sex === 'Male' ? 'him' : 'them');

/** All that stops it, in the order in which the save looks, each with what has to happen first. */
async function stops(tx: RepositoryFactory, c: Case): Promise<Note[]> {
  const { staying, closing, plan, pairs } = c;
  const notes: Note[] = [];
  const stop = (code: string, message: string) => {
    notes.push({ code, message });
  };
  const [was, is] = callThem(closing, staying);
  const head = fullName(staying.head);
  const former = fullName(closing.head);

  if (closing.household.barangay_id !== staying.household.barangay_id)
    stop(
      'COMBINE_OTHER_BARANGAY',
      `The ${was('household')} is recorded in Barangay ${closing.household.barangay}. Somebody whose access covers all barangays has to move ${former} to Barangay ${staying.household.barangay} first.`,
    );

  const asMember = plan.once.find((p) => !p.match.there.row)?.row;
  // "Moved out" on their line in the household that closes doesn't count: their own record says where they live.
  const state = stateOf(staying.ind) ?? (asMember?.deceased_on ? ('deceased' as const) : null);
  const other = available(closing)
    ? `. Choose ${former} as the head.`
    : closing.leaving === 'asked'
      ? `, and ${former} has asked to close the account. Settle that request first.`
      : closedForGood(closing)
        ? `, and the account of ${former} is closed. These two households have to stay as they are for now.`
        : `, and ${former} can’t be the head either. Correct their records first.`;
  if (state) stop('COMBINE_HEAD_UNAVAILABLE', `${head} is recorded as ${state === 'deceased' ? 'deceased' : 'moved out'}${other}`);
  if (staying.leaving === 'closed') stop('COMBINE_HEAD_UNAVAILABLE', `The account of ${head} was closed on request${other}`);
  if (staying.leaving === 'settled')
    stop('COMBINE_HEAD_UNAVAILABLE', `This record of ${head} was settled as a second one of somebody in the other household${other}`);
  if (staying.leaving === 'asked')
    stop(
      'COMBINE_HEAD_LEAVING',
      `${head} has asked to close the account. ${available(closing) ? 'Choose the other head, or settle' : 'Settle'} that request first.`,
    );
  // Closed at their own request, or settled as a second account of somebody in the other household: it never keeps the rest waiting.
  for (const side of [staying, closing]) {
    if (!side.head.blocked || closedForGood(side)) continue;
    const kept = await keptAccount(tx, side.head);
    stop(
      'COMBINE_HEAD_UNAVAILABLE',
      kept.id === side.head.id
        ? `The account of ${fullName(side.head)} is blocked. Settle that first.`
        : `This record of ${fullName(side.head)} was settled as a second one of ${fullName(kept)} (${kept.resident_no}). Combine it with the household ${fullName(kept)} is in.`,
    );
  }

  for (const d of pairs.open) {
    const named = [staying, closing].find((side) => side.head.id === d.a_account_id || side.head.id === d.b_account_id)!;
    stop('COMBINE_DUPLICATE', `Duplicate accounts still asks if ${fullName(named.head)} has two accounts (${d.ref}). Settle that first.`);
  }
  const asked = new Set(pairs.open.map((d) => pairOf(d.a_account_id, d.b_account_id)));
  const twice = plan.once.map((p) => [p.who, p.match.there.who] as const);
  const alike = matchOf(closing.head, staying.head)?.fields ?? [];
  if (alike.includes('name') && alike.includes('birthdate') && !pairs.different.has(pairOf(closing.head.id, staying.head.id)))
    twice.push([listed(closing)[0]!.who, listed(staying)[0]!.who]);
  // An account that was closed for good is never listed there, so a new sign-up of the same person isn't asked about it.
  const gone = [staying, closing].flatMap((side) => (closedForGood(side) ? [side.head.id] : []));
  for (const [a, b] of twice) {
    if (!a.account || !b.account || a.account === b.account || asked.has(pairOf(a.account, b.account))) continue;
    if (gone.includes(a.account) || gone.includes(b.account)) continue;
    asked.add(pairOf(a.account, b.account));
    // Settled already, so it is never listed there again. What is left is the line with the record that was not kept.
    const kept = pairs.kept.get(a.account);
    if (kept && kept === pairs.kept.get(b.account)) {
      const [old, called, side] = kept === a.account ? ([b, is, staying] as const) : ([a, was, closing] as const);
      const sex = side.members.find((m) => m.linked_account_id === old.account)?.sex ?? null;
      stop(
        'ALREADY_LINKED',
        `${old.name} is listed in the ${called('household')} with a record that was already settled as a second one. Remove ${them(sex)} there first, then combine.`,
      );
      continue;
    }
    const listedBy =
      a.birthdate && a.birthdate === b.birthdate
        ? 'A new pair is listed there by the next morning.'
        : 'They are listed there by the next morning once both records have the same name and date of birth.';
    stop('COMBINE_DUPLICATE', `${a.name} has two accounts. Settle them in Duplicate accounts first. ${listedBy}`);
  }

  for (const side of [closing, staying]) {
    const rows = await tx.repo(C.familyMembers).find({ where: { linked_account_id: side.head.id } });
    const elsewhere = rows.find((m) => m.household_id !== closing.household.id && m.household_id !== staying.household.id);
    if (!elsewhere) continue;
    const third = await homeOf(tx, await tx.repo(C.households).require(elsewhere.household_id));
    stop(
      'ALREADY_LINKED',
      `${fullName(side.head)} is also listed in the ${homeName(third)} household. Remove ${them(side.ind.sex)} there first.`,
    );
  }

  const inside = await insideNow(tx, c);
  if (inside) stop('COMBINE_INSIDE_CENTER', inside);

  for (const side of [closing, staying]) {
    if (!(await reliefOpen(tx, side.family.id, side === closing))) continue;
    stop('COMBINE_RELIEF_OPEN', `The ${(side === closing ? was : is)('family')} has an open relief request. Finish or decline it first.`);
  }
  // A list gives one pack per family and was made for the people each of the two has now.
  for (const side of [closing, staying])
    for (const name of await listsWaiting(tx, side.family.id, c.at))
      stop(
        'COMBINE_RELIEF_LIST',
        `The ${(side === closing ? was : is)('family')} is on the relief list “${name}”. Hand out their pack, or ask somebody who approves relief to take them off the list.`,
      );

  const { barangay_id } = closing.household;
  const updates = await tx.repo(C.barangayUpdates).find({ where: { status: 'Pending Review', barangay_id } });
  if (updates.some((u) => u.kind === 'born' && u.family_id === closing.family.id))
    stop('COMBINE_UPDATE_WAITING', `A birth in the ${was('family')} waits for review. Settle it in Barangay updates first.`);
  for (const p of plan.once)
    if (p.row && updates.some((u) => u.person?.kind === 'member' && u.person.id === p.row?.id))
      stop('COMBINE_UPDATE_WAITING', `An update about ${p.who.name} waits for review. Settle it in Barangay updates first.`);
  return notes;
}

/**
 * Nobody is moved while they are inside an evacuation center, or on the way to one: their place there is kept under the family they
 * came with. The family that stays may be inside, except for somebody whose row would get an account now.
 */
async function insideNow(tx: RepositoryFactory, { staying, closing, plan }: Case): Promise<string | null> {
  const repo = tx.repo(C.evacuationMembers);
  const [was] = callThem(closing, staying);
  const linked = plan.once.filter((p) => p.who.account && p.match.there.row && !p.match.there.row.linked_account_id);
  const theirs = [
    ...(await repo.find({ where: { family_id: closing.family.id }, in: { state: ACTIVE } })),
    ...(await repo.find({ in: { member_id: listed(closing).map((p) => p.id), state: ACTIVE } })),
    ...(await repo.find({ where: { identity_key: `account:${closing.head.id}` }, in: { state: ACTIVE } })),
  ].filter((m) => m.family_id !== staying.family.id);
  const ours = linked.length ? await repo.find({ in: { member_id: linked.map((p) => p.match.there.id), state: ACTIVE } }) : [];
  const row = theirs[0] ?? ours[0];
  if (!row) return null;
  const who = theirs[0] ? `The ${was('family')}` : linked.find((p) => p.match.there.id === row.member_id)!.match.there.who.name;
  if (row.state === 'in_transit') return `${who} is on the way to an evacuation center. Combine after they check out.`;
  const centre = row.centre_id ? await tx.repo(C.evacuationCentres).get(row.centre_id) : null;
  const place = centre ? (centre.profile_state?.profile.name ?? centre.name) : 'an evacuation center';
  return `${who} is inside ${place}. Combine after they check out.`;
}

/** The family that stays may have a request that staff still look at; an approved pack was worked out for the people it has now. */
export async function reliefOpen(tx: RepositoryFactory, familyId: string, closes: boolean): Promise<boolean> {
  const stages = closes
    ? OPEN_STAGES
    : OPEN_STAGES.filter((s) => ['make_up_pending', 'approved', 'reserved', 'released', 'delivery_recorded'].includes(s));
  const open = await tx.repo(C.reliefIntakes).find({ where: { family_id: familyId }, in: { stage: stages }, limit: 1 });
  if (open.length) return true;
  // Requests from before the relief page had steps.
  const older = await tx.repo(C.reliefRequests).find({ in: { phase: ['submitted', 'approved', 'reserved', 'in_transit'] } });
  return older.some((r) => r.target.kind === 'family' && r.target.family_id === familyId && (closes || r.phase !== 'submitted'));
}

/** The relief lists that still have a pack for this family: made or approved, for an operation and a disaster that go on. */
export async function listsWaiting(tx: RepositoryFactory, familyId: string, at: string): Promise<string[]> {
  const names: string[] = [];
  for (const row of await tx.repo(C.reliefListFamilies).find({ where: { family_id: familyId } })) {
    const list = await tx.repo(C.reliefLists).get(row.list_id);
    if (!list || list.status === 'discarded') continue;
    const cycle = await tx.repo(C.reliefCycles).get(list.cycle_id);
    const event = await tx.repo(C.damageEvents).get(list.event_id);
    if (!cycle || operationEnded(cycle, at) || (event?.state ?? 'active') === 'completed') continue;
    if (!(await tx.repo(C.reliefListHandouts).count({ row_id: row.id, undone_at: null }))) names.push(list.name);
  }
  return names;
}

/**
 * What one household can't hold. `removed`: the name-only lines that are taken away. Null for the preview, which counts only who
 * comes in for certain and leaves out the lines that can still be taken away.
 */
function limits({ staying, plan, named, pairs }: Case, removed: readonly string[] | null): Note[] {
  const notes: Note[] = [];
  const people = staying.members.length + plan.join.length;
  if (people > MAX_MEMBERS)
    notes.push({
      code: 'MEMBER_LIMIT',
      message: `Together there would be ${people} people besides the head. A household can list up to ${MAX_MEMBERS}.`,
    });
  const families = named.kept.filter((k) => (removed ? !removed.includes(k.line.family_id) : !k.looks)).length;
  if (families > MAX_OTHER_FAMILIES)
    notes.push({
      code: 'OTHER_FAMILIES_LIMIT',
      message: `Together there would be ${families} families listed by name only. A household can list up to ${MAX_OTHER_FAMILIES}. Take some of them off first.`,
    });
  const together = staying.members.map(personOf);
  for (const { person } of plan.join) {
    const { who } = person;
    const twin = together.find(
      (x) =>
        foldText(x.name) === foldText(who.name) &&
        (x.birthdate ?? '') === (who.birthdate ?? '') &&
        !(x.account && who.account && pairs.different.has(pairOf(x.account, who.account))),
    );
    if (twin)
      notes.push({
        code: 'MEMBER_EXISTS',
        message: who.birthdate
          ? `${who.name} is listed twice with the same date of birth. Remove one of the two first.`
          : `Two people are named ${who.name}. Add the date of birth of one of them first.`,
      });
    together.push(who);
  }
  return notes;
}

/** What staff should know; the combine may go on. */
async function warningsOf(tx: RepositoryFactory, { staying, closing }: Case): Promise<Note[]> {
  const notes: Note[] = [];
  const [was, is] = callThem(closing, staying);
  const reports = await tx
    .repo(C.damageAssessments)
    .find({ where: { barangay_id: staying.household.barangay_id }, in: { status: ['submitted', 'validated'] } });
  for (const r of reports) {
    const old = r.data.family_ids.includes(closing.family.id);
    const own = r.data.family_ids.includes(staying.family.id);
    if (!old && !own) continue;
    const event = await tx.repo(C.damageEvents).get(r.event_id);
    if (!event || (event.state ?? 'active') === 'completed') continue;
    const names = [old && `the ${was('family')}`, own && `the ${is('family')}`].filter(Boolean).join(' and ');
    const change = !old ? '' : own ? `, takes the ${was('family')} off it` : `, chooses the ${is('family')}`;
    notes.push({
      code: 'COMBINE_DAMAGE',
      message: `The damage report of Barangay ${r.barangay} for ${event.name} names ${names}. It drops out of the disaster’s totals until somebody opens it${change} and has it checked again.`,
    });
  }
  notes.push({ code: 'COMBINE_NEEDS', message: 'Their care needs have to be checked once more before the next check-in.' });
  if (!usesApp(staying) && usesApp(closing))
    notes.push({
      code: 'COMBINE_HEAD_NO_APP',
      message: `${fullName(staying.head)} has no app account, but ${fullName(closing.head)} has one. Nobody in this household could then ask for relief in the app.`,
    });
  return notes;
}

// ---------------------------------------------------------------- the two addresses

/** GET /staff/households/{id}/combine: what it would do, with everything that stops it. Writes nothing. */
export async function previewCombine(
  req: FastifyRequest,
  id: string,
  query: z.infer<typeof CombineQuery>,
): Promise<z.infer<typeof CombineAnswer>> {
  const ctx = await requireStaff(req);
  const { store, clock } = req.server.deps;
  const now = clock.now();
  return store.read(async (tx) => {
    const sides = await bothSides(tx, ctx, id, query.with);
    const closed = sides.find((side) => side.household.combined_into);
    if (closed) throw await combinedAlready(tx, closed.household);
    const [staying, closing] = stayingAndClosing(sides, query.head);
    const pairs = await pairsOf(tx, sides);
    const joining = joiningOf(closing, staying, pairs);
    const named = namedOf(staying, closing);
    const c: Case = { staying, closing, plan: planOf(joining, null), pairs, named, at: now.toISOString() };
    return {
      households: sides.map((side) => ({
        id: side.household.id,
        family_name: side.family.family_name,
        head: {
          account_id: side.head.id,
          name: fullName(side.head),
          resident_no: side.head.resident_no,
          uses_app: usesApp(side),
          verified: verified(side),
          available: available(side),
        },
        barangay: side.household.barangay,
        purok: side.household.info.sitio_purok ?? side.ind.sitio_purok ?? '',
        address: side.household.info.complete_address ?? side.ind.complete_address ?? '',
        people: 1 + side.members.length,
      })),
      head: staying.head.id,
      staying_id: staying.household.id,
      staying: listed(staying).map((p) => ({
        id: p.id,
        name: p.who.name,
        relationship: p.row?.relationship_to_head ?? 'Head',
        state: stateOf(p.row ?? staying.ind),
      })),
      joining: joining.map((p) => ({
        person: keyOf(p),
        name: p.who.name,
        age: ageOn(p.who.birthdate, now),
        sex: p.row ? p.row.sex : closing.ind.sex,
        relationship_now: p.row?.relationship_to_head ?? null,
        state: stateOf(p.row ?? closing.ind),
        already_listed: !p.row && p.match?.kind === 'same',
        match: p.match ? { id: p.match.there.id, name: p.match.there.who.name, kind: p.match.kind } : null,
      })),
      named_only: named.kept.map(({ line, looks }) => ({
        family_id: line.family_id,
        family_name: line.family_name,
        head_name: line.head_name,
        people: sizeOf(line),
        looks_like_joining: looks,
      })),
      people_after:
        1 + staying.members.length + c.plan.join.length + c.plan.open.length + named.kept.reduce((n, k) => n + sizeOf(k.line), 0),
      blocks: [...(await stops(tx, c)), ...limits(c, null)],
      warnings: await warningsOf(tx, c),
      seen: seenOf(sides),
    };
  });
}

/** What is known of a person, the same on a resident's own record and on a member's row. */
type Facts = Pick<
  FamilyMemberRow,
  | 'sex'
  | 'birthdate'
  | 'civil_status'
  | 'occupation'
  | 'educational_attainment'
  | 'is_senior_citizen'
  | 'is_pwd'
  | 'is_solo_parent'
  | 'is_voter'
  | 'is_four_ps_beneficiary'
  | 'is_farmer'
  | 'is_fisherfolk'
  | 'rsbsa_no'
  | 'fishr_no'
  | 'four_ps_since'
  | 'deceased_on'
  | 'moved_out_on'
  | 'moved_to'
>;
const factsOf = (ind: IndividualRow): Facts => ({
  sex: ind.sex,
  birthdate: ind.birthdate,
  civil_status: ind.civil_status,
  occupation: ind.occupation,
  educational_attainment: ind.educational_attainment,
  is_senior_citizen: ind.is_senior_citizen,
  is_pwd: ind.is_pwd,
  is_solo_parent: ind.is_solo_parent,
  is_voter: ind.is_voter,
  is_four_ps_beneficiary: ind.is_four_ps_beneficiary,
  is_farmer: ind.is_farmer ?? false,
  is_fisherfolk: ind.is_fisherfolk ?? false,
  rsbsa_no: ind.rsbsa_no ?? null,
  fishr_no: ind.fishr_no ?? null,
  four_ps_since: ind.four_ps_since ?? null,
  deceased_on: ind.deceased_on ?? null,
  moved_out_on: ind.moved_out_on ?? null,
  moved_to: ind.moved_to ?? null,
});
const DETAILS: readonly (keyof Facts)[] = [
  'sex',
  'birthdate',
  'civil_status',
  'occupation',
  'educational_attainment',
  'rsbsa_no',
  'fishr_no',
  'four_ps_since',
];
const WHEREABOUTS: readonly (keyof Facts)[] = ['deceased_on', 'moved_out_on', 'moved_to'];

/**
 * POST /staff/households/{id}/combine. Answers the id of the household that stays. Pressed again by the same person in the same
 * direction (a lost answer), it answers the same and writes nothing; anybody else is told that it was already combined.
 */
export async function combineHouseholds(req: FastifyRequest, id: string, body: z.infer<typeof CombineBody>): Promise<string> {
  const ctx = await requireStaff(req);
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const sides = await bothSides(tx, ctx, id, body.other_id);
    const [staying, closing] = stayingAndClosing(sides, body.head_account_id);
    const closed = [closing, staying].find((side) => side.household.combined_into);
    if (closed) {
      const mine = closing.household.combined_into === staying.household.id && closing.household.combined_by_user_id === ctx.user.id;
      if (!mine) throw await combinedAlready(tx, closed.household);
      markNoChange(req);
      return staying.household.id;
    }
    if (body.seen !== seenOf(sides))
      throw new AppError(409, 'VERSION_CONFLICT', 'One of these households changed since you opened this. Read the names again.');

    const at = clock.now().toISOString();
    const pairs = await pairsOf(tx, sides);
    const plan = planOf(joiningOf(closing, staying, pairs), body.people);
    const named = namedOf(staying, closing);
    const c: Case = { staying, closing, plan, pairs, named, at };
    const first = (await stops(tx, c))[0];
    if (first) throw new AppError(409, first.code, first.message);
    const unanswered = plan.open[0];
    if (unanswered)
      throw new AppError(
        400,
        'VALIDATION_FAILED',
        `Say if ${unanswered.who.name} is the same person as ${unanswered.match!.there.who.name} in the other household, or if they are two people.`,
        { field: 'same_as', person: keyOf(unanswered) },
      );
    const join = plan.join.map(({ person, relationship }) => {
      if (relationship === null)
        throw new AppError(400, 'VALIDATION_FAILED', `Choose how ${person.who.name} is related to ${fullName(staying.head)}.`, {
          field: 'relationship_to_head',
          person: keyOf(person),
        });
      return { person, relationship };
    });
    const over = limits(c, body.remove_named)[0];
    if (over) throw new AppError(409, over.code, over.message);

    // Every check has passed; from here on everything is written, or, when one write is refused, nothing.
    const rows = tx.repo(C.familyMembers);
    const by = { source: 'staff' as const, user_id: ctx.user.id, label: ctx.actor.name };
    const log = (account_id: string, field: string, old_value: unknown, new_value: unknown) =>
      tx
        .repo(C.profileChanges)
        .insert({ account_id, field, old_value, new_value, source: 'staff', by_user_id: ctx.user.id, by_label: ctx.actor.name });
    const summary = (m: FamilyMemberRow) => ({
      id: m.id,
      full_name: m.full_name,
      relationship_to_head: m.relationship_to_head,
      linked_account_id: m.linked_account_id,
    });
    // Read before anybody moves: a family's needs hold only who is still in it, and a mark follows the row it belongs to.
    const needs = await tx.repo(C.vulnerability).findOne({ family_id: closing.family.id });
    const older = await tx.repo(C.households).find({ where: { combined_into: closing.household.id } });
    const sameNeeds = new Map<string, string>();
    const removed: string[] = [];

    for (const p of plan.once) {
      const { there } = p.match;
      sameNeeds.set(there.id, p.id);
      if (p.who.account && there.who.account && p.who.account !== there.who.account) {
        // The former head closed that account for good and signed up again: what the old one was given still counts.
        const now = await tx.repo(C.individuals).findOne({ account_id: there.who.account });
        if (now) await rememberSameAccounts(tx, now, closing.ind);
      }
      if (p.row && !there.row) {
        // The head who stays was listed in the other household too: what it knew goes to their own record.
        await rememberMemberAlias(tx, { id: p.row.id, linked_account_id: staying.head.id });
        const more = missing<Facts>(factsOf(staying.ind), p.row, DETAILS);
        await applyIndividualPatch(tx, staying.head, staying.ind, more, by);
        await rows.delete(p.row.id);
        removed.push(p.row.id);
      } else if (there.row) {
        // Listed in both: the row of the household that stays is kept, with what it left blank. The account link goes there too.
        // Somebody with a record of their own lives here when that record says so: "moved out" on a line alone is from before they
        // came back. A death stays wherever it was written.
        const theirs = there.who.account ?? p.who.account;
        const own = theirs ? await tx.repo(C.individuals).findOne({ account_id: theirs }) : null;
        const livesHere = !!own && !stateOf(own) && !there.row.deceased_on && !p.row?.deceased_on;
        const more = missing<Facts>(there.row, p.row ?? factsOf(closing.ind), livesHere ? DETAILS : [...DETAILS, ...WHEREABOUTS]);
        if (livesHere && there.row.moved_out_on) Object.assign(more, { moved_out_on: null, moved_to: null });
        if (p.who.account && !there.row.linked_account_id) more['linked_account_id'] = p.who.account;
        const account = p.who.account ?? there.who.account;
        if (!account) await rememberSamePerson(tx, there.id, p.id);
        else if (p.row) {
          await rememberMemberAlias(tx, { id: there.id, linked_account_id: account });
          await rememberMemberAlias(tx, { id: p.row.id, linked_account_id: account });
        }
        if (Object.keys(more).length) {
          const old = there.row as unknown as Record<string, unknown>;
          const was = Object.fromEntries(Object.keys(more).map((k) => [k, old[k] ?? null]));
          await log(staying.head.id, 'family_member.updated', was, { id: there.id, ...more });
          if (p.row?.linked_account_id && !there.row.linked_account_id) await moveLink(tx, p.row, there.row, more);
          else await rows.update(there.id, more);
        }
        if (p.row) {
          await rows.delete(p.row.id);
          removed.push(p.row.id);
        }
      }
    }

    let position = nextPosition(staying.members);
    const moved: string[] = [];
    for (const { person, relationship } of join) {
      const place = {
        family_id: staying.family.id,
        household_id: staying.household.id,
        owner_account_id: staying.head.id,
        position: position++,
        relationship_to_head: relationship,
      };
      const row = person.row
        ? await rows.update(person.row.id, place)
        : await rows.insert({
            ...factsOf(closing.ind),
            ...place,
            full_name: person.who.name,
            linked_account_id: closing.head.id,
            source: 'Admin Portal',
            registration_channel: null,
          });
      sameNeeds.set(row.id, person.id);
      moved.push(row.id);
      await log(staying.head.id, 'family_member.added', null, summary(row));
    }
    for (const m of closing.members) await log(closing.head.id, 'family_member.removed', summary(m), null);

    const lines = named.kept.map((k) => k.line).filter((o) => !body.remove_named.includes(o.family_id));
    const before = staying.household.other_families;
    const changed = lines.length !== before.length || lines.some((o, i) => o.family_id !== before[i]?.family_id);
    if (changed) await log(staying.head.id, 'household.other_families', before, lines);
    if (closing.household.other_families.length) await tx.repo(C.households).update(closing.household.id, { other_families: [] });
    // Its version goes up in any case, so a form that a colleague has open is not saved over this.
    await tx.repo(C.households).update(staying.household.id, changed ? { other_families: lines } : {});

    if (needs && !nothingKnown(needs))
      await takeOverNeeds(tx, needs, await tx.repo(C.families).require(staying.family.id), sameNeeds, req, {
        reason: 'household:combined',
        helpWins: true,
      });

    const to = { household_id: staying.household.id, family_id: staying.family.id };
    await pointTo(tx, closing.household.id, to, { combined_at: at, combined_by_user_id: ctx.user.id, combined_by: ctx.actor.name });
    for (const h of older) await pointTo(tx, h.id, to);
    await log(closing.head.id, 'household.combined', null, {
      household_id: staying.household.id,
      family_name: staying.family.family_name,
      head_name: fullName(staying.head),
    });

    const headJoins = join.some((j) => !j.person.row);
    await events.emit(
      tx,
      {
        type: 'household.combined',
        entity: 'household',
        entity_id: staying.household.id,
        payload: {
          head_account_id: staying.head.id,
          former_head_account_id: closing.head.id,
          barangay: staying.household.barangay,
          head_joins: headJoins,
          others: join.length - (headJoins ? 1 : 0),
        },
      },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
    await appendAudit(tx, req, {
      action: 'household.combine',
      entity: 'household',
      entity_id: staying.household.id,
      before: {
        household_id: closing.household.id,
        family_id: closing.family.id,
        head_account_id: closing.head.id,
        member_ids: closing.members.map((m) => m.id),
      },
      after: {
        closed_household_id: closing.household.id,
        head_account_id: staying.head.id,
        moved_member_ids: moved,
        removed_member_ids: removed,
        removed_family_ids: [...named.itself, ...named.kept.map((k) => k.line.family_id).filter((x) => body.remove_named.includes(x))],
      },
    });
    return staying.household.id;
  });
}
