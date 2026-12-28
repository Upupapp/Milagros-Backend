import type { z } from 'zod';
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { DAY_MS, manilaDate } from '../../lib/time.ts';
import { assertWithin } from '../../lib/row-limits.ts';
import { amountWords } from '../relief/quantity.ts';
import type { Allowance, Material } from '../relief-rules/schemas.ts';

type Policy = z.infer<typeof Material>;
export type AllowanceRule = z.infer<typeof Allowance>;
export type AllowanceReason =
  | 'OK'
  | 'RELIEF_NOT_YET_ELIGIBLE'
  | 'RELIEF_PENDING_PACK'
  | 'RELIEF_OPERATION_CAP_REACHED'
  | 'RELIEF_OPERATION_CLOSED'
  | 'COVERAGE_ALREADY_ALLOCATED';
export interface AllowanceResult {
  can_get_now: boolean;
  /** The first Manila day the family (or person) can get its next pack; null when it can now, or never in this operation. */
  next_pack_date: string | null;
  /**
   * NS-1 (25 Dec 2026): the day after the last pack when the family is in an evacuation center, and when it is not. For the
   * waiting list only (never sent). Null without a last pack, or when the rule has no shorter period in a center.
   */
  next_pack_days: { in_centre: string; elsewhere: string } | null;
  last_pack: { date: string; quantity: string; unit_code: string; intake_id: string } | null;
  pending: { intake_id: string; stage: string } | null;
  used_in_operation: number;
  cap: number | null;
  reason_code: AllowanceReason;
  /**
   * "Each family gets 1 pack of Family food pack every 7 days". For a family in an evacuation center whose rule has a shorter
   * period there, the days that count for it now: "Your family gets … every 3 days while you stay in an evacuation center".
   */
  allowance_text: string;
  period: AllowanceRule['period'];
  period_days: number | null;
  in_evacuation_centre: boolean;
  /** The extra amount a large family gets on top of the rule's amount (D5), or null. */
  extra_amount: string | null;
  make_up_this_period: number;
}

/**
 * The allowance a rule gives (relief plan 4.3). Rules published before allowances read as "once per operation", which
 * is what "once per round" meant (the operation is the rule's cycle).
 */
export function effectiveAllowance(policy: Policy): AllowanceRule {
  return (
    policy.coverage.allowance ?? {
      period: 'once_per_operation',
      days: null,
      evacuation_centre_days: null,
      count_from: 'received',
      operation_cap: policy.coverage.repeat === 'once_per_cycle' ? 1 : null,
      large_family: null,
    }
  );
}

const addDays = (day: string, n: number) => new Date(Date.parse(day + 'T00:00:00Z') + n * DAY_MS).toISOString().slice(0, 10);
/** Monday of the week after `day` (weeks run Monday to Sunday). */
const nextMonday = (day: string) => {
  const dow = new Date(day + 'T00:00:00Z').getUTCDay(); // 0 Sunday … 6 Saturday
  return addDays(day, dow === 0 ? 1 : 8 - dow);
};
const nextMonthStart = (day: string) => {
  const [y, m] = day.split('-').map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
};

/** The first Manila day after a pack on `last` from which the next pack can be given. */
export function nextPackDay(rule: AllowanceRule, last: string, days: number | null): string | null {
  switch (rule.period) {
    case 'rolling_days':
      return addDays(last, days ?? rule.days ?? 1);
    case 'calendar_week':
      return nextMonday(last);
    case 'calendar_month':
      return nextMonthStart(last);
    case 'once_per_operation':
      return null;
  }
}

const everyDays = (days: number | null) => `every ${days} ${days === 1 ? 'day' : 'days'}`;
/**
 * "Each family gets 1 pack of Family food pack every 7 days" (or "once in this operation"). `stay` (28 Dec 2026): the family
 * is in an evacuation center now, where the rule's own shorter period counts. Until then the app told it "every 7 days"
 * beside a next pack after 3. The family reads "you"; staff read both numbers of the rule.
 */
export function allowanceText(
  rule: AllowanceRule,
  policy: Policy,
  itemLabel: string,
  stay: { days: number; reader: 'resident' | 'staff' } | null = null,
) {
  const line = policy.items[0],
    person = policy.coverage.unit === 'canonical_person',
    who = person ? 'person' : 'family',
    what = `${line.quantity_rule.kind === 'maximum' ? 'up to ' : ''}${amountWords(line.quantity_rule.amount, line.unit.unit_code)} of ${itemLabel}`;
  if (stay && rule.period === 'rolling_days')
    return stay.reader === 'resident'
      ? `${person ? 'Each person' : 'Your family'} gets ${what} ${everyDays(stay.days)} while you stay in an evacuation center`
      : `${person ? 'Each person' : 'This family'} gets ${what} ${everyDays(stay.days)} while ${person ? 'the family' : 'it'} stays in an evacuation center (${everyDays(rule.days)} elsewhere)`;
  const often =
    rule.period === 'rolling_days'
      ? everyDays(rule.days)
      : rule.period === 'calendar_week'
        ? 'once a week (Monday to Sunday)'
        : rule.period === 'calendar_month'
          ? 'once a month'
          : 'once in this operation';
  return `Each ${who} gets ${what} ${often}`;
}

/** Which of these families have a member staying in an evacuation centre now (D3: a shorter period may apply). One read. */
export async function inEvacuationCentre(tx: RepositoryFactory, familyIds: string[]) {
  const rows = await tx.repo(C.evacuationFamilies).project({ in: { family_id: familyIds } }, ['family_id', 'state']);
  return new Set(rows.filter((r) => r.state.stays.some((s) => s.state === 'present' && s.placement !== null)).map((r) => r.family_id));
}

/**
 * What a family (or person) can get now under a program's allowance, from its own history (relief plan 4.3).
 *
 * - The clock follows the people (member keys and their aliases), across every operation of the program, so a new
 *   operation never resets a family's clock (R1). The operation cap counts only this operation.
 * - An approved pack not yet collected is pending and blocks a second one (D2).
 * - The period counts from the day the pack was received (D2; the request's Collected entry), or approved.
 * - Make-up packs (D6) sit outside the allowance: they never move the clock.
 */
export async function allowanceFor(
  tx: RepositoryFactory,
  o: {
    policy: Policy;
    programKey: string;
    cycle: { id: string; active: boolean; opens_at: string; closes_at: string; draft?: boolean | undefined };
    memberKeys: string[];
    familyId: string;
    memberCount: number;
    itemLabel: string;
    excludeIntakeId?: string | null;
    /** For the family itself: a make-up pack still waiting for its second approval is no pack to collect yet (NS-2). */
    forResident?: boolean;
    at: Date;
  },
): Promise<AllowanceResult> {
  const rule = effectiveAllowance(o.policy),
    today = manilaDate(o.at),
    links = o.memberKeys.length
      ? await tx
          .repo(C.reliefCoverageClaimMembers)
          .find({ where: { program_key: o.programKey }, in: { member_key: o.memberKeys }, limit: 501 })
      : [];
  assertWithin(links.length, 500, 'relief claims', { message: 'Too much relief history to check here' });
  const ids = [...new Set(links.map((l) => l.claim_id))].sort();
  let pending: AllowanceResult['pending'] = null,
    last: AllowanceResult['last_pack'] = null,
    lastDay: string | null = null,
    used = 0,
    makeUp: string[] = [];
  for (const id of ids) {
    const row = await tx.repo(C.reliefCoverageClaims).findOne({ id });
    if (!row || row.claim.state === 'cancelled' || row.intake_id === o.excludeIntakeId) continue;
    const claim = row.claim as typeof row.claim & { make_up?: { reason_code: string } | null };
    if (['approved', 'reserved', 'released'].includes(claim.state)) {
      const intake = await tx.repo(C.reliefIntakes).findOne({ id: row.intake_id });
      if (o.forResident && intake?.stage === 'make_up_pending') continue;
      if (!pending) pending = { intake_id: row.intake_id, stage: intake?.stage ?? claim.state };
    }
    let day = manilaDate(new Date(claim.recorded_at));
    if (rule.count_from === 'received') {
      if (claim.state !== 'received') {
        if (claim.make_up) makeUp.push(day);
        else if (claim.cycle_id === o.cycle.id) used++;
        continue;
      }
      const history = await tx.repo(C.reliefIntakeHistory).find({ where: { intake_id: row.intake_id }, limit: 501 }),
        received = history.filter((h) => h.stage === 'received').sort((a, b) => a.recorded_at.localeCompare(b.recorded_at))[0];
      if (received) day = manilaDate(new Date(received.recorded_at));
    }
    if (claim.make_up) {
      makeUp.push(day);
      continue;
    }
    if (claim.cycle_id === o.cycle.id) used++;
    if (!lastDay || day > lastDay) {
      lastDay = day;
      last = { date: day, quantity: claim.quantity, unit_code: claim.unit.unit_code, intake_id: row.intake_id };
    }
  }
  const centreDays = rule.period === 'rolling_days' ? rule.evacuation_centre_days : null,
    evacuation = centreDays ? (await inEvacuationCentre(tx, [o.familyId])).has(o.familyId) : false,
    days = rule.period === 'rolling_days' ? (evacuation ? centreDays : rule.days) : null,
    next = lastDay ? nextPackDay(rule, lastDay, days) : null,
    cap = rule.period === 'once_per_operation' ? 1 : rule.operation_cap,
    open =
      !o.cycle.draft && o.cycle.active && o.at.getTime() >= Date.parse(o.cycle.opens_at) && o.at.getTime() <= Date.parse(o.cycle.closes_at),
    // The make-up packs given in the current period: since the start of the period the last pack opened.
    periodStart = lastDay ?? '0000-01-01';
  makeUp = makeUp.filter((d) => d >= periodStart);
  let reason: AllowanceReason = 'OK';
  if (!open) reason = 'RELIEF_OPERATION_CLOSED';
  else if (pending) reason = 'RELIEF_PENDING_PACK';
  else if (rule.period === 'once_per_operation' && used > 0) reason = 'COVERAGE_ALREADY_ALLOCATED';
  else if (cap !== null && used >= cap) reason = 'RELIEF_OPERATION_CAP_REACHED';
  else if (next && today < next) reason = 'RELIEF_NOT_YET_ELIGIBLE';
  const large = rule.large_family && o.memberCount >= rule.large_family.min_members ? rule.large_family.extra_amount : null;
  return {
    can_get_now: reason === 'OK',
    next_pack_date: reason === 'RELIEF_NOT_YET_ELIGIBLE' ? next : null,
    next_pack_days:
      lastDay && centreDays
        ? { in_centre: nextPackDay(rule, lastDay, centreDays)!, elsewhere: nextPackDay(rule, lastDay, rule.days)! }
        : null,
    last_pack: last,
    pending,
    used_in_operation: used,
    cap,
    reason_code: reason,
    allowance_text: allowanceText(
      rule,
      o.policy,
      o.itemLabel,
      evacuation && centreDays ? { days: centreDays, reader: o.forResident ? 'resident' : 'staff' } : null,
    ),
    period: rule.period,
    period_days: days,
    in_evacuation_centre: evacuation,
    extra_amount: large,
    make_up_this_period: makeUp.length,
  };
}

/** One pack a family (or person) got, or was approved for, from a program: for staff to see before they choose. */
export interface FamilyPack {
  cycle_id: string;
  /** Manila day: the day it was received, or approved when not received yet. */
  date: string;
  quantity: string;
  unit_code: string;
  stage: 'approved' | 'received';
  make_up: boolean;
  intake_id: string;
  /** Handed out from a list (S9): there is no request to open. */
  by_list?: boolean;
}

/**
 * Ella (20 Dec 2026): step 2 says when the family last got relief, in each relief operation, before staff choose one.
 * The same history the allowance reads (relief plan 4.3), across every operation of the program: cancelled claims and
 * the request being decided are left out. Newest first.
 */
export async function familyPacks(
  tx: RepositoryFactory,
  o: { programKey: string; memberKeys: string[]; excludeIntakeId?: string | null },
): Promise<FamilyPack[]> {
  const links = o.memberKeys.length
    ? await tx
        .repo(C.reliefCoverageClaimMembers)
        .find({ where: { program_key: o.programKey }, in: { member_key: o.memberKeys }, limit: 501 })
    : [];
  assertWithin(links.length, 500, 'relief claims', { message: 'Too much relief history to check here' });
  // Each pack with the exact moment it happened, so two packs on the same Manila day come out in the order they were
  // given (22 Dec 2026: the day and then the request id put an older pack first).
  const out: { pack: FamilyPack; at: string }[] = [];
  for (const id of [...new Set(links.map((l) => l.claim_id))].sort()) {
    const row = await tx.repo(C.reliefCoverageClaims).findOne({ id });
    if (!row || row.claim.state === 'cancelled' || row.intake_id === o.excludeIntakeId) continue;
    const claim = row.claim as typeof row.claim & { make_up?: { reason_code: string } | null };
    let at = claim.recorded_at;
    if (claim.state === 'received') {
      const history = await tx.repo(C.reliefIntakeHistory).find({ where: { intake_id: row.intake_id }, limit: 501 }),
        received = history.filter((h) => h.stage === 'received').sort((a, b) => a.recorded_at.localeCompare(b.recorded_at))[0];
      if (received) at = received.recorded_at;
    }
    out.push({
      at: new Date(at).toISOString(),
      pack: {
        cycle_id: claim.cycle_id,
        date: manilaDate(new Date(at)),
        quantity: claim.quantity,
        unit_code: claim.unit.unit_code,
        stage: claim.state === 'received' ? 'received' : 'approved',
        make_up: !!claim.make_up,
        intake_id: row.intake_id,
        ...(row.list_id ? { by_list: true } : {}),
      },
    });
  }
  return out.sort((a, b) => b.at.localeCompare(a.at) || b.pack.intake_id.localeCompare(a.pack.intake_id)).map((o) => o.pack);
}
