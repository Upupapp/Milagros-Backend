/**
 * Owner rulings that turn resident case notices on (Q-06, part by part). The on/off list stays the
 * `resident_case_notices` system setting (case-notices.ts); a ruling adds its keys to that list once per environment, at
 * boot after the reference seed, so a staging or fresh backend follows the owner without a manual step.
 *
 * Additive only: the keys an administrator already listed stay, and nothing is removed. The setting row
 * `case_notice_ruling_<id>` records that the ruling ran, so a later boot changes nothing and a notice turned off
 * afterwards (`scripts/case-notices.ts --off`) stays off. Same pattern as access/role-rulings.ts.
 */
import { C } from '../../data/collections.ts';
import type { Clock } from '../../ports/clock.ts';
import type { DataStore } from '../../ports/repository.ts';
import { CASE_NOTICES, enabledCaseNotices, setEnabledCaseNotices } from './case-notices.ts';

interface CaseNoticeRuling {
  /** Stable id; the setting `case_notice_ruling_<id>` records that it ran. */
  id: string;
  /** The day the owner decided (YYYY-MM-DD). */
  decided: string;
  /** The decision, as recorded. */
  decision: string;
  /** The registry keys it turns on. */
  enables: readonly string[];
}

/**
 * Every command (incident report) notice: one per status change the resident can see, the review outcome (E2E 10 Dec 2026)
 * and the responders' arrival (11 Dec 2026).
 */
const COMMAND_NOTICE_KEYS = Object.keys(CASE_NOTICES).filter((k) => k.startsWith('command.'));
/** Every relief request notice (the manual decision and each physical step), and the Tulong/Dokyu fee notice. */
export const FEE_AND_RELIEF_NOTICE_KEYS = Object.keys(CASE_NOTICES).filter((k) => k.startsWith('relief.') || k === 'request.fee_assessed');

export const CASE_NOTICE_RULINGS: readonly CaseNoticeRuling[] = [
  {
    id: 'command_phase_notices',
    decided: '2026-11-18',
    decision:
      'Owner, 18 Nov 2026: "Yes, residents should get a notification when their incident report changes status." ' +
      'The command (incident report) phase notices are on for residents. Relief, family evacuation and Tulong fee ' +
      'notices are not decided and stay off.',
    enables: COMMAND_NOTICE_KEYS,
  },
  {
    id: 'fee_and_relief_notices',
    decided: '2026-11-18',
    decision:
      'Owner, 18 Nov 2026: turn on the Tulong fee notice and the relief notices too; keep the family evacuation notices off. ' +
      "The fee notice (request.fee_assessed, a fee an office sets or corrects on a resident's request) and every relief " +
      'request notice (relief.*) are on for residents. A separate ruling, so an environment where command_phase_notices ' +
      'already ran gets these once too.',
    enables: FEE_AND_RELIEF_NOTICE_KEYS,
  },
  {
    id: 'command_review_outcome_notice',
    decided: '2026-11-18',
    decision:
      'Owner, 18 Nov 2026: "Yes, residents should get a notification when their incident report changes status." ' +
      'Applied (E2E 10 Dec 2026) to a review that finds the report not actionable or a duplicate: the resident is told ' +
      '(command.review_outcome, Under Review, with what staff found). Before, the report stayed Submitted with no notice. ' +
      'A separate ruling, so an environment where command_phase_notices already ran gets it once; a fresh one already has ' +
      'it from that ruling, which turns on every command notice.',
    enables: ['command.review_outcome'],
  },
  {
    id: 'command_arrival_notice',
    decided: '2026-12-11',
    decision:
      "Decided 11 Dec 2026 by the team on the owner's behalf (the owner delegated the E2E follow-ups): a resident who sent " +
      'an SOS or incident report gets a notification when responders arrive (command.responders_arrived, "Responders have ' +
      'arrived at the reported location.", Processing; once per dispatch, in place of the Processing notice when the arrival ' +
      'is also the first response). No new notification for the other response updates (en route, helping, ...), to avoid ' +
      'noise. A separate ruling, so an environment where command_phase_notices already ran gets it once; a fresh one ' +
      'already has it from that ruling, which turns on every command notice.',
    enables: ['command.responders_arrived'],
  },
  {
    id: 'command_staff_message_notice',
    decided: '2026-12-14',
    decision:
      'Asked for on 14 Dec 2026 by the team after the live Flow 2 test (the closing message to the resident never reached ' +
      'their notifications): the message staff write for the resident on an SOS or incident report reaches the resident. ' +
      'Every status notice carries it, and a message on a change that sends no other notice (a later response update such ' +
      'as helping) is its own notification (command.update_posted, "Staff posted an update on your report."). Responders ' +
      'en route ("help is on the way") is a notification of its own, once per dispatch, message or not ' +
      '(command.responders_en_route, "Responders are on the way."). ' +
      'An update without a message still sends nothing (11 Dec 2026: no noise). A separate ruling, so an environment where ' +
      'the earlier rulings already ran gets it once.',
    enables: ['command.responders_en_route', 'command.update_posted'],
  },
  {
    id: 'relief_waiting_notice',
    decided: '2026-12-18',
    decision:
      "Owner, 18 Dec 2026 (relief plan, decisions D1–D10): families who can't get their next pack yet go on a waiting list " +
      'instead of being declined, and the resident is told the date (relief.waiting, relief plan 6.8). A separate ruling, ' +
      'so an environment where fee_and_relief_notices already ran gets it once.',
    enables: ['relief.waiting'],
  },
];

export const caseNoticeRulingSetting = (r: Pick<CaseNoticeRuling, 'id'>) => `case_notice_ruling_${r.id}`;

/**
 * Applies each ruling not yet recorded: the enabled list becomes what it was plus the ruling's keys (one
 * `settings.resident_case_notices.update` audit row when that changes anything), then the ruling's own setting row and a
 * `settings.case_notice_ruling_<id>.apply` audit row. Returns the keys each ruling added now (null: already applied).
 */
export async function applyCaseNoticeRulings(store: DataStore, clock: Clock): Promise<Array<string[] | null>> {
  const out: Array<string[] | null> = [];
  for (const ruling of CASE_NOTICE_RULINGS) {
    out.push(
      await store.run(async (tx) => {
        const setting = caseNoticeRulingSetting(ruling);
        if (await tx.repo(C.systemSettings).findOne({ key: setting })) return null;
        const before = await enabledCaseNotices(tx);
        const added = ruling.enables.filter((k) => !before.has(k));
        await setEnabledCaseNotices(tx, [...before, ...ruling.enables], `system (owner ruling ${ruling.decided})`);
        const value = { applied_at: clock.now().toISOString(), decided: ruling.decided, decision: ruling.decision, added };
        await tx.repo(C.systemSettings).insert({ key: setting, value });
        await tx.repo(C.auditLog).insert({
          actor_user_id: null,
          actor_person_id: null,
          actor_name: 'system',
          viewing_as_person_id: null,
          viewing_as_name: null,
          action: `settings.${setting}.apply`,
          entity: 'system_setting',
          entity_id: setting,
          before: null,
          after: value,
          request_id: null,
          ip: null,
        });
        return added;
      }),
    );
  }
  return out;
}
