import type { FastifyRequest } from 'fastify';
import { C, type FamilyMemberRow, type FamilyRow, type HouseholdRow, type ResidentAccountRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { fullName } from '../../lib/format-name.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { listsWaiting, reliefOpen, them } from '../residents/combine.ts';
import { currentHousehold, ensureHousehold, homeName, homeOf, missing, pointTo, type Home } from '../residents/households.ts';
import { rememberSameAccounts } from '../residents/identity-aliases.ts';
import { nothingKnown, takeOverNeeds } from '../residents/vulnerability.ts';

const ACTIVE: Array<'present' | 'in_transit'> = ['present', 'in_transit'];
/** Something about the two households has to be done before the pair can be settled. The sentence says what, and who is meant. */
const first = (stays: Home, why: string) =>
  new AppError(409, 'KEPT_HOUSEHOLD_FIRST', `${why} Nothing was changed.`, { household_id: stays.household.id });

/** What is open in the kept account's own household, as a sentence that says what to do first; null when it stands empty. */
async function inUse(
  tx: RepositoryFactory,
  own: { household: HouseholdRow; family: FamilyRow },
  stays: Home,
  line: FamilyMemberRow,
  at: string,
): Promise<string | null> {
  const { household, family } = own;
  const listed = `${line.full_name} is listed in the ${homeName(stays)} household`;
  const { barangay, barangay_id } = stays.household;
  if (household.barangay_id !== barangay_id)
    return `${listed} in Barangay ${barangay}, but the account that is kept is recorded in Barangay ${household.barangay}. Somebody whose access covers all barangays has to move that account to Barangay ${barangay} first, then settle this pair.`;
  if (household.other_families.length || (await tx.repo(C.familyMembers).count({ family_id: family.id })))
    return `${listed}, but the account that is kept has a household of its own with other people in it. Take ${line.full_name} off the ${homeName(stays)} household first, settle this pair, and then combine the two households.`;
  if (await reliefOpen(tx, family.id, true))
    return 'The account that is kept has an open relief request. Finish or decline it first, then settle this pair.';
  const [list] = await listsWaiting(tx, family.id, at);
  if (list !== undefined)
    return `The household of the account that is kept is on the relief list “${list}”. Hand out their pack, or ask somebody who approves relief to take them off the list. Then settle this pair.`;
  const births = await tx.repo(C.barangayUpdates).find({ where: { status: 'Pending Review', family_id: family.id } });
  if (births.some((u) => u.kind === 'born'))
    return 'A birth in the household of the account that is kept waits for review. Settle it in Barangay updates first, then this pair.';
  return null;
}

/**
 * The second account of a pair can be the former head of a household that was combined into another one (2 Jan 2027, residents/
 * combine.ts): their line in the household that stays is linked to that account. "Same person" gives the line to the account that
 * is kept, and the kept account's own household, where nobody else is, is marked as combined into the same one. Otherwise one
 * person would be the head of one household and a member of another one. What has to happen first is refused in plain words.
 * Answers what was done, for the pair's history, or null when there was nothing to do.
 */
export async function keepPlace(
  tx: RepositoryFactory,
  req: FastifyRequest,
  { kept, second, at, by }: { kept: ResidentAccountRow; second: ResidentAccountRow; at: string; by: { id: string; name: string } },
): Promise<string | null> {
  const members = tx.repo(C.familyMembers);
  const households = tx.repo(C.households);
  const old = await households.findOne({ owner_account_id: second.id });
  if (!old) return null;
  const mine = await members.findOne({ linked_account_id: kept.id });
  if (!old.combined_into) {
    const closed = mine?.household_id === old.id ? await households.findOne({ owner_account_id: kept.id }) : null;
    if (!mine || closed?.combined_into !== old.id) return null;
    const home = await homeOf(tx, old);
    throw first(
      home,
      `${mine.full_name} is a member of the ${homeName(home)} household, and the second account is the head there. Take ${them(mine.sex)} off that household first, then settle this pair.`,
    );
  }
  const stays = await homeOf(tx, await currentHousehold(tx, old));
  const line = await members.findOne({ linked_account_id: second.id });
  const { family } = stays;
  if (!family || !line || line.family_id !== family.id) return null;

  const people = await tx.repo(C.individuals).find({ in: { account_id: [kept.id, second.id] } });
  const places = tx.repo(C.evacuationMembers);
  const ids = [line.id, ...(mine ? [mine.id] : []), ...people.map((p) => p.id)];
  const keys = [kept.id, second.id].map((id) => `account:${id}`);
  const inside = [
    ...(await places.find({ in: { member_id: ids, state: ACTIVE }, limit: 1 })),
    ...(await places.find({ in: { identity_key: keys, state: ACTIVE }, limit: 1 })),
  ];
  if (inside.length)
    throw new AppError(
      409,
      'DUPLICATE_STILL_INSIDE',
      `${line.full_name} is inside an evacuation center, or on the way to one, and has to be checked out first. Then this pair can be settled. Nothing was changed.`,
    );

  const isHead = stays.head.id === kept.id;
  if (!isHead && mine && mine.family_id !== family.id) {
    const third = await homeOf(tx, await households.require(mine.household_id));
    throw first(
      stays,
      `${line.full_name} is listed in the ${homeName(stays)} household and, with the account that is kept, in the ${homeName(third)} household too. Take ${them(line.sex)} off one of the two first, then settle this pair.`,
    );
  }
  const own = isHead ? null : await ensureHousehold(tx, kept);
  const open = own && !own.household.combined_into ? own : null;
  const why = open ? await inUse(tx, open, stays, line, at) : null;
  if (why && !mine) throw first(stays, why);

  const to = { household_id: stays.household.id, family_id: family.id };
  const log = (account_id: string, field: string, old_value: unknown, new_value: unknown) =>
    tx.repo(C.profileChanges).insert({ account_id, field, old_value, new_value, source: 'staff', by_user_id: by.id, by_label: by.name });
  /** The place the kept account has there already: as the head, or on a line of its own. */
  const here = isHead ? family.head_individual_id : (mine?.id ?? null);
  const person = own?.ind ?? people.find((p) => p.account_id === kept.id);
  const gone = people.find((p) => p.account_id === second.id);

  if (here) {
    const { barangay_id } = stays.household;
    const updates = await tx.repo(C.barangayUpdates).find({ where: { status: 'Pending Review', barangay_id } });
    if (updates.some((u) => u.person?.kind === 'member' && u.person.id === line.id))
      throw first(stays, `An update about ${line.full_name} waits for review. Settle it in Barangay updates first, then this pair.`);
    // Nobody stands there twice: the line of the second account goes, with what the other one did not say yet.
    const needs = await tx.repo(C.vulnerability).findOne({ family_id: family.id });
    if (!isHead && mine) {
      const more = missing(mine, line, [
        'sex',
        'birthdate',
        'civil_status',
        'occupation',
        'educational_attainment',
        'rsbsa_no',
        'fishr_no',
        'four_ps_since',
      ]);
      if (Object.keys(more).length) await members.update(mine.id, more);
    }
    await members.delete(line.id);
    const { id, full_name, relationship_to_head, linked_account_id } = line;
    await log(stays.head.id, 'family_member.removed', { id, full_name, relationship_to_head, linked_account_id }, null);
    if (needs && !nothingKnown(needs)) await takeOverNeeds(tx, needs, family, new Map([[here, line.id]]), req, { helpWins: true });
  } else {
    const needs = own ? await tx.repo(C.vulnerability).findOne({ family_id: own.family.id }) : null;
    await members.update(line.id, { linked_account_id: kept.id });
    await log(stays.head.id, 'family_member.updated', { linked_account_id: second.id }, { id: line.id, linked_account_id: kept.id });
    if (own && needs && !nothingKnown(needs))
      await takeOverNeeds(tx, needs, family, new Map([[line.id, own.ind.id]]), req, { helpWins: true });
  }
  // What the second account was given still counts, and no line stands beside two accounts.
  if (person && gone) await rememberSameAccounts(tx, person, gone, line.id);

  // The mark went with the line (followCombined). The second account's old household stays closed, as it was.
  await pointTo(tx, old.id, to, {
    combined_at: old.combined_at ?? null,
    combined_by_user_id: old.combined_by_user_id ?? null,
    combined_by: old.combined_by ?? null,
  });
  if (open && !why) {
    const older = await households.find({ where: { combined_into: open.household.id } });
    await pointTo(tx, open.household.id, to, { combined_at: at, combined_by_user_id: by.id, combined_by: by.name });
    for (const h of older) await pointTo(tx, h.id, to);
    await log(kept.id, 'household.combined', null, {
      household_id: to.household_id,
      family_name: family.family_name,
      head_name: fullName(stays.head),
    });
    // The resident reads in the app who keeps the family list now (wiring/domain-handlers.ts).
    await req.server.deps.events.emit(
      tx,
      {
        type: 'household.combined',
        entity: 'household',
        entity_id: to.household_id,
        payload: {
          head_account_id: stays.head.id,
          former_head_account_id: kept.id,
          barangay: stays.household.barangay,
          head_joins: false,
          others: 0,
        },
      },
      { actor_user_id: by.id, request_id: req.id },
    );
  }
  return here
    ? `They are listed once in the ${homeName(stays)} household now.`
    : `Their line in the ${homeName(stays)} household is linked to ${kept.resident_no} now.`;
}
