import type { Deps } from '../../container.ts';
import { formatDate } from '../../lib/format-date.ts';
import { DAY_MS, manilaDate, nextManilaMidnight } from '../../lib/time.ts';
import type { JobQueue } from '../../ports/jobs.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { can, canOpenSub } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import type { Person } from '../access/portal/types.ts';
import { activeStaff, notifyStaff } from '../staff-notices/service.ts';
import { countDue, isSwept, savedRules } from './records.ts';
import { RETENTION_RECORDS, ruleState, type SavedRules } from './rules.ts';

/**
 * Staff notices about a Delete rule that is going to start (26 Dec 2026): one when it gets its day, and one the day before.
 * The 7 days are for stopping it, so everyone who may stop it has to hear of it.
 */

export const RULE_NOTICE_JOB = 'retention.notice';

/** The Super Admins, and everyone who may change how long records are kept. */
const mayStopIt = (p: Person) =>
  p.superAdmin || (canOpenSub(p, 'settings', subSlug('Data retention')) && can(p, 'settings', 'Data retention', 'Edit'));

/** As the settings page says it: that page sends 3 years as 1,096 days, so that no period is ever too short. */
const inWords = (days: number) => {
  const y = Math.round(days / 365.25);
  const years = y > 0 && (days === y * 365 || days === Math.ceil(y * 365.25));
  const n = years ? y : days;
  return `${n.toLocaleString('en-US')} ${years ? 'year' : 'day'}${n === 1 ? '' : 's'}`;
};

/**
 * Puts the notice that is due now in the queue, for one record type or for all: the first one, or from the day before the
 * start on the reminder instead. Each is one job per rule and day, so it goes out once, also after a restart. `except`:
 * the person who saves the rule right now, who reads it on the page.
 */
export async function queueRuleNotices(
  jobs: JobQueue,
  tx: RepositoryFactory,
  rules: SavedRules,
  now: Date,
  only: { record?: string; except?: string } = {},
): Promise<void> {
  for (const record of only.record ? [only.record] : Object.keys(RETENTION_RECORDS)) {
    const { next } = ruleState(rules, record, now);
    if (!next) continue;
    const { starts_at, keep_days } = next;
    const reminder = manilaDate(new Date(starts_at)) <= manilaDate(new Date(now.getTime() + DAY_MS));
    const key = [RULE_NOTICE_JOB, record, starts_at, keep_days, reminder ? 'reminder' : 'set'].join(':');
    await jobs.enqueue(RULE_NOTICE_JOB, { record, starts_at, keep_days, reminder, except: only.except ?? null }, { tx, key });
  }
}

/** The job: says which records, how many as of now, and from which day. Nothing when the rule was stopped or changed. */
export async function sendRuleNotice({ store, clock }: Pick<Deps, 'store' | 'clock'>, about: Record<string, unknown>): Promise<void> {
  const now = clock.now();
  const record = String(about['record']);
  const { next } = ruleState(await savedRules(store), record, now);
  if (!next || next.starts_at !== about['starts_at'] || next.keep_days !== about['keep_days']) return;
  const what = `${RETENTION_RECORDS[record]!.toLowerCase()} older than ${inWords(next.keep_days!)}`;
  const day = formatDate(next.starts_at);
  const reminder = about['reminder'] === true;
  const { count } = isSwept(record) ? await countDue(store, record, next, nextManilaMidnight(new Date(next.starts_at))) : { count: null };
  const number =
    count === null
      ? 'Only of residents who asked to have their account deleted, once nothing else about them is kept.'
      : count
        ? `As of today that is ${count.toLocaleString('en-US')}, and later each one when its time is over.`
        : 'As of today that is none yet. Later it is each one when its time is over.';
  await store.run(async (tx) => {
    const people = (await activeStaff(tx, mayStopIt)).map((m) => m.user_id).filter((id) => id !== about['except']);
    await notifyStaff(tx, people, {
      category: 'system',
      level: 'warning',
      title: `${reminder ? 'Reminder: from' : 'From'} ${day} on, ${what} are deleted`,
      detail: `${number} Until it starts, it can be stopped on the page Data retention. What is deleted can’t be brought back.`,
      link: '/settings/data-retention',
      link_label: 'Open Data retention',
      key: `retention:${record}:${next.starts_at}:${next.keep_days}:${reminder ? 'reminder' : 'set'}`,
    });
  });
}
