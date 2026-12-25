import { C, type OutboxEventRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import type { Phase, ReviewOutcome } from '../command/schemas.ts';
import type { DecisionOriginal } from '../relief-coverage/schemas.ts';
import type { Kind as PhysicalKind } from '../relief-physical/schemas.ts';
import type { Original as ArrivalOriginal } from '../normal-arrival/schemas.ts';
import type { Kind as TransferKind } from '../normal-transfer/schemas.ts';
import type { Original as CheckoutOriginal } from '../normal-checkout/schemas.ts';
import type { z } from 'zod';
import type { NewNotification } from './notifier.ts';
import { recordNoun } from '../../lib/display-words.ts';
import { COMMAND_PHASE_STATUS, STATUS } from '../../lib/status-labels.ts';

/**
 * Resident "case update" notices (P1-PRE-04, IG-39): command incident stages, relief stages, family evacuation
 * changes and a Tulong fee being assessed. One registry and one handler pattern: the services emit a domain event
 * carrying the resident's `user_id`, and `wiring/domain-handlers.ts` turns it into an inbox row through the existing
 * Notifier, so push, preferences, quiet hours, templates and per-event dedupe all apply as for every other notice.
 *
 * A notice is sent only while its key is listed in the `resident_case_notices` system setting
 * (`{ "enabled": ["command.validated", ...] }`). A missing setting, or a key that is not in the registry, enables
 * nothing. Which notices are on is the owner's and the LGU's call (Q-06), recorded in `system_settings`, never a code
 * default:
 * - **The command (incident report) phase notices are ON by owner ruling of 18 Nov 2026** ("Yes, residents should get a
 *   notification when their incident report changes status"). `case-notice-rulings.ts` adds the `command.*` keys to
 *   the setting once per environment at boot (additive; an administrator can turn them off again afterwards).
 * - **The relief notices and the Tulong/Dokyu fee notice are ON by a second owner ruling of 18 Nov 2026**
 *   (`fee_and_relief_notices`, the same way).
 * - The family evacuation notices are not decided and stay **off**.
 * The check runs when the handler delivers the notice, not when the service emits the event: an event emitted while
 * its notice was off but delivered after it was turned on is sent (docs/resident-case-notices.md).
 *
 * Status words come only from the mobile app's `lib/theme/app_status.dart` labels (Q-05): a command phase uses the
 * mobile mapping (`commandPhaseStatus` in `lib/services/command_report_history.dart`, mirrored below) in the title, and
 * the stage line the app shows under the chip (`commandPhaseStep`) as the body. Relief and evacuation stages have no
 * label in that list, so their notices say what changed in plain words and carry no status word. The evacuation wording
 * is still a draft (Q-06).
 */
export const CASE_NOTICE_SETTING = 'resident_case_notices';

/** The domain events the services emit for resident case updates. Every payload carries the resident's `user_id`. */
export const CASE_EVENTS = {
  /** command/cases.ts `mutate`, when the phase changes. Payload: user_id, ref, phase, previous_phase, action. */
  command: 'command.phase_changed',
  /**
   * command/cases.ts `mutate` (E2E 10 Dec 2026), when a review newly finds the report not actionable or a duplicate, in
   * place of a phase notice (the report stays at, or goes back to, Submitted). Payload: user_id, ref, phase,
   * previous_phase, outcome.
   */
  commandReview: 'command.review_recorded',
  /**
   * command/cases.ts `mutate` (decided 11 Dec 2026 by the team on the owner's behalf): responders were recorded as arrived
   * (response action `arrived`), the first time for the current dispatch, in place of a phase notice when the arrival is
   * also the first response. Payload: user_id, ref, phase, previous_phase, message (when staff wrote one).
   */
  commandArrival: 'command.responders_arrived',
  /**
   * command/cases.ts `mutate` (asked for 14 Dec 2026 after the live Flow 2 test): staff wrote a message for the resident on
   * a change that sends no other notice (a later response update: en route, helping, ...; a re-recorded review); or, since
   * 25 Dec 2026, a check that newly finds the report needs more details. Payload: user_id, ref, phase, action, message or
   * needs_details.
   */
  commandUpdate: 'command.update_posted',
  /**
   * command/cases.ts `mutate` (asked for 14 Dec 2026): responders were recorded as en route, the first time for the current
   * dispatch, in place of a phase notice when it is also the first response. Payload: user_id, ref, phase, previous_phase,
   * message (when staff wrote one).
   */
  commandEnRoute: 'command.responders_en_route',
  /** relief-coverage decision and relief-physical writes. Payload: user_id, intake_id, change (the decision or physical kind). */
  relief: 'relief.tracking_changed',
  /**
   * Family registry (evacuees `register`, used by the staff registry route and normal-arrival), normal arrival,
   * transfer and checkout commands. Payload: user_id, aggregate_id, change (`registry`, `arrive`, `transfer_<kind>`,
   * `checkout`).
   */
  evacuation: 'evacuation.family_changed',
  /** An office sets (or corrects) an assessed fee: requests/staff.ts `assessFee` (E2E2-07). Payload: user_id, reference, type_name, kind, fee, corrected. */
  fee: 'request.fee_assessed',
} as const;

/**
 * Command phase → status label: the status module's `COMMAND_PHASE_STATUS` (a copy of mobile `commandPhaseStatus`, labels
 * from `app_status.dart`), so the notice and the app's chip say the same word. `legacy_closed` is never reached by a
 * command change, so it has no notice.
 */
const { legacy_closed: _legacy, ...phaseStatus } = COMMAND_PHASE_STATUS;
export const COMMAND_PHASE_LABEL: Record<Exclude<z.infer<typeof Phase>, 'legacy_closed'>, string> = phaseStatus;

/** The plain line the app shows under the status chip: a copy of mobile `commandPhaseStep`. Never a status itself. */
export const COMMAND_PHASE_STEP: Record<keyof typeof COMMAND_PHASE_LABEL, string> = {
  received: 'Report received. Staff have not checked it yet.',
  validated: 'The MDRRMO has checked your report and is reviewing it.',
  dispatched: 'A response team has been assigned to your report.',
  responding: 'Responders are working on your report.',
  closure_review: 'The response is finished. A second MDRRMO officer checks the proof before your report is closed.',
  closed: 'Your report is closed. Thank you for reporting.',
};

/**
 * The notice body for each phase (owner wording, 18 Nov 2026; BE-22): the same line the app shows under the chip, so the
 * notice and the report screen say the same thing. The one exception is Submitted: a notice is sent only when a report
 * goes back to it (a new report is not a phase change), so it says so, while the app's line also fits a new report.
 */
export const COMMAND_NOTICE_BODY: Record<keyof typeof COMMAND_PHASE_LABEL, string> = {
  ...COMMAND_PHASE_STEP,
  received: 'Your report is back in the MDRRMO queue for another look.',
};
/**
 * E2E 10 Dec 2026: the Under Verification body when closure was proposed straight from Submitted, which the server allows
 * only for a report staff reviewed as not actionable or a duplicate: no response happened, so "The response is finished"
 * would be wrong. The same words as the app's line for it (mobile `commandNoResponseStep`).
 */
const COMMAND_CLOSING_WITHOUT_RESPONSE = 'Staff reviewed your report and are closing it without sending a response team.';
/**
 * 25 Dec 2026: staff cancelled the dispatch before the team started, which puts the report back at Under Review. The stock
 * line for that status read as if nothing had happened, so a family told a team was assigned kept waiting for it. It
 * promises no other team: the report may also be closed next. The report's progress says the same (command/cases.ts
 * `mutate`).
 */
export const COMMAND_TEAM_CALLED_BACK =
  'The team assigned to your report was called back, so no team is on the way now. The MDRRMO is looking at your report again.';
/**
 * E2E 10 Dec 2026: the notice for a review that found the report not actionable or a duplicate. The title carries Under
 * Review (an app_status.dart label); the body says what staff found and what happens next, in plain words.
 */
const COMMAND_REVIEW_OUTCOME_BODY: Record<z.infer<typeof ReviewOutcome>, string> = {
  not_actionable: 'Staff reviewed your report and found nothing a response team can act on, so no team will be sent.',
  duplicate: 'Staff reviewed your report and found it is about an incident already reported. It is followed up with that report.',
};
/**
 * Decided 11 Dec 2026 by the team on the owner's behalf (E2E): the Completed notice for a report closed after a review
 * found it not actionable or a duplicate says why no team came, in the words of COMMAND_REVIEW_OUTCOME_BODY, instead of
 * the stock "Your report is closed. Thank you for reporting.".
 */
const COMMAND_CLOSED_AFTER_REVIEW: Record<z.infer<typeof ReviewOutcome>, string> = {
  not_actionable: 'Your report is closed. Staff found nothing a response team could act on, so no team was sent. Thank you for reporting.',
  duplicate:
    'Your report is closed. Staff found it is about an incident already reported, and it is followed up with that report. ' +
    'Thank you for reporting.',
};
/** Decided 11 Dec 2026 by the team on the owner's behalf: the notice when responders arrive (response action `arrived`). */
const COMMAND_ARRIVAL_BODY = 'Responders have arrived at the reported location.';
/** The staff's own message to the resident, added on its own line to the notice, at most this long (as stored). */
const COMMAND_NOTICE_MESSAGE_MAX = 500;
/**
 * Asked for 14 Dec 2026 after the live Flow 2 test (the closing message "Your report is closed. Stay safe." never reached
 * the resident's notifications): every command phase notice carries the message staff wrote for the resident, not only
 * Processing (BE-22) and Under Verification (11 Dec 2026). The notice for a message with no status change is
 * `command.update_posted`.
 */
const COMMAND_UPDATE_BODY = 'Staff posted an update on your report.';
/**
 * 25 Dec 2026: a check that finds the report needs more details leaves it at Submitted, so the resident was told nothing
 * and both sides waited. It names what to do and is true whether or not staff already wrote in the chat. The report's
 * progress says the same (command/cases.ts `mutate`).
 */
export const COMMAND_NEEDS_DETAILS = 'Staff need more details about your report. Open the report and tell them in the chat.';
/** The app's own line for an en route update (mobile `command_report_history.dart`, kind `en_route`). */
const COMMAND_EN_ROUTE_BODY = 'Responders are on the way.';

type Payload = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : '');
/** The review outcome an event names, or null for anything else. */
const reviewOutcomeOf = (p: Payload) => {
  const outcome = str(p['outcome']);
  return Object.hasOwn(COMMAND_REVIEW_OUTCOME_BODY, outcome) ? (outcome as z.infer<typeof ReviewOutcome>) : null;
};

interface CaseNoticeDef {
  /** When it would fire, in words, for the owner's Q-06 answer. */
  when: string;
  /** The command notices name the report in it (BE-22); the others are fixed. */
  title: (p: Payload) => string;
  body: (p: Payload) => string;
  deepLink: (p: Payload, entityId: string) => string;
  data: (p: Payload, entityId: string) => Record<string, string>;
}

/** The notice body with the message staff wrote for the resident (`message`, the citizen-facing public update) on a new line. */
const withMessage = (body: string, p: Payload) => {
  const message = str(p['message']).trim().slice(0, COMMAND_NOTICE_MESSAGE_MAX);
  return message ? `${body}\n${message}` : body;
};

// ---- Keep status words to app_status.dart labels (Q-05). Command wording (owner, 18 Nov 2026; BE-22): the title names the
// report and the app's chip label ("Incident report IR-… · Under Review"); the body is the app's stage line. A Processing
// notice adds the message the staff wrote for the resident, if any, on a new line (14 Dec 2026: every phase).
const commandNotice = (phase: keyof typeof COMMAND_PHASE_LABEL, when: string): CaseNoticeDef => ({
  when,
  title: (p) => `Incident report ${str(p['ref'])} · ${COMMAND_PHASE_LABEL[phase]}`,
  body: (p) => {
    const outcome = reviewOutcomeOf(p);
    const body =
      phase === 'closure_review' && str(p['previous_phase']) === 'received'
        ? COMMAND_CLOSING_WITHOUT_RESPONSE
        : phase === 'validated' && str(p['previous_phase']) === 'dispatched'
          ? COMMAND_TEAM_CALLED_BACK
          : phase === 'closed' && outcome
            ? COMMAND_CLOSED_AFTER_REVIEW[outcome]
            : COMMAND_NOTICE_BODY[phase];
    return withMessage(body, p);
  },
  deepLink: (_p, id) => `milagros://command-reports/${id}`,
  data: (p, id) => ({ case_id: id, ref: str(p['ref']), phase, status: COMMAND_PHASE_LABEL[phase] }),
});
/**
 * Relief wording (owner turned these on, 18 Nov 2026; BE-22). Relief stages have no app_status label (Q-05), so a notice
 * says what changed in plain words and carries no status word. The title names the request by its relief program (the
 * request has no reference number); the body says briefly what it means and what to do, in the words the app's relief
 * tracking uses ("supplies", "held", "being handed out"). Nothing is said that the record does not hold: no claim time or
 * place, which a relief request does not record, and no delivery unless staff recorded one.
 */
const RELIEF_WORDING: Record<ReliefChange, [string, string]> = {
  approve: ['accepted', 'Staff accepted your relief request. Open it to see the item and quantity.'],
  decline: ['not accepted', 'Your relief request was not accepted. Open it to see why, if staff gave a reason.'],
  reserve: ['supplies held for you', 'Supplies are being held for your request. Open it to follow it; this is not yet the handover.'],
  cancel: ['supplies no longer held', 'The supplies held for your request are no longer held for it. Open it to see the latest.'],
  expire: [
    'hold on supplies ran out',
    'The hold on supplies for your request ran out; your request is still accepted. Open it to see the latest.',
  ],
  // The app's own words for this step (25 Dec 2026): a released pack is one the family fetches, not one on its way.
  release: [
    'pack being handed out',
    'Staff are handing out your pack. It is not yet recorded as collected. Open your request to see the quantity.',
  ],
  deliver: ['delivery recorded', 'A delivery for your request was recorded. Open it to check what was delivered.'],
  receive: ['receipt recorded', 'Staff recorded that your family received the supplies. Open it to check the quantity.'],
  resolve_variance: [
    'follow-up finished',
    'The follow-up on damaged or missing supplies is finished. Open your request to read the result.',
  ],
  // Relief plan 4.5 and 6.8 (18 Dec 2026); the body names the date (reliefNotice).
  waiting: ['waiting for your next pack', 'You can get your next pack soon. Staff will look at your request then.'],
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "17 Dec 2026" for a Manila day (YYYY-MM-DD), or '' when it isn't one. */
const dayWords = (v: unknown) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof v === 'string' ? v : '');
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : '';
};
const reliefNotice = (change: ReliefChange, when: string): CaseNoticeDef => ({
  when,
  title: (p) =>
    `${str(p['program']).trim() ? `Relief request, ${str(p['program']).trim()}` : 'Relief request'}: ${RELIEF_WORDING[change][0]}`,
  body: (p) =>
    change === 'waiting' && dayWords(p['date'])
      ? `You can get your next pack from ${dayWords(p['date'])}. Staff will look at your request then.`
      : RELIEF_WORDING[change][1],
  deepLink: (p, id) => `milagros://relief/${str(p['intake_id']) || id}`,
  data: (p, id) => ({ intake_id: str(p['intake_id']) || id }),
});
const evacuationNotice = (when: string): CaseNoticeDef => ({
  when,
  title: () => 'Family evacuation update',
  // Evacuation states have no app_status label (Q-05): no status word.
  body: () => 'Your family’s evacuation record was updated. Open it to see the latest.',
  deepLink: () => 'milagros://family-evacuation',
  data: () => ({}),
});

/*
 * The `change` values the services emit, typed against their own schemas, so the registry cannot drift from them:
 * adding a kind to a schema fails the typecheck here until it has a "when" line (and so a notice, off until enabled).
 * Staff-only steps (drafts and confirmations) are excluded because the services do not emit them.
 */
type ReliefChange = z.infer<typeof DecisionOriginal>['kind'] | z.infer<typeof PhysicalKind> | 'waiting';
type EvacuationChange =
  | Exclude<z.infer<typeof ArrivalOriginal>['kind'], 'draft' | 'confirm'>
  | `transfer_${Exclude<z.infer<typeof TransferKind>, 'draft' | 'confirm'>}`
  | Exclude<z.infer<typeof CheckoutOriginal>['kind'], 'draft' | 'confirm'>;

const COMMAND_WHEN: Record<keyof typeof COMMAND_PHASE_LABEL, string> = {
  received: 'A command report goes back to Submitted (edited, returned or reopened by staff)',
  validated: 'Staff validate a command report (or cancel its dispatch)',
  dispatched: 'Staff dispatch response resources',
  responding: 'Staff record the first response update (or a closure proposal is returned, or an admission confirmed)',
  closure_review: 'Staff propose closure for independent review (with the message staff wrote for the resident, if any)',
  closed: 'An independent reviewer approves the closure (for a report reviewed as not actionable or a duplicate, it says so)',
};
const RELIEF_WHEN: Record<ReliefChange, string> = {
  approve: 'A relief request is approved',
  decline: 'A relief request is declined',
  reserve: 'Stock is reserved for an approved relief request',
  cancel: 'An approved relief allocation is cancelled before release',
  expire: 'A relief stock hold expires (the approval stays)',
  release: 'Relief goods are released',
  deliver: 'A relief delivery is recorded',
  receive: 'Receipt of relief goods is recorded',
  resolve_variance: 'A receipt variance follow-up is resolved',
  waiting: 'A relief request is put on the waiting list until the family can get its next pack',
};
const EVACUATION_WHEN: Record<EvacuationChange, string> = {
  registry: 'The family is registered at an evacuation office',
  arrive: 'Family members are checked in at a center',
  transfer_reserve: 'A transfer to another center is reserved',
  transfer_cancel: 'A reserved transfer is cancelled',
  transfer_depart: 'Family members depart for the receiving center',
  transfer_receive: 'The receiving center confirms their arrival',
  checkout: 'Family members are checked out of a center',
};

/** Every resident case notice the server can send, by key. Each is off unless enabled (see the file comment). */
export const CASE_NOTICES: Record<string, CaseNoticeDef> = {
  ...Object.fromEntries(
    Object.entries(COMMAND_WHEN).map(([phase, when]) => [
      `command.${phase}`,
      commandNotice(phase as keyof typeof COMMAND_PHASE_LABEL, when),
    ]),
  ),
  'command.review_outcome': {
    when: 'Staff review a command report and find it not actionable or a duplicate (it stays Submitted; no team is sent)',
    title: (p) => `Incident report ${str(p['ref'])} · ${STATUS.underReview}`,
    body: (p) => COMMAND_REVIEW_OUTCOME_BODY[reviewOutcomeOf(p) ?? 'not_actionable'],
    deepLink: (_p, id) => `milagros://command-reports/${id}`,
    data: (p, id) => ({
      case_id: id,
      ref: str(p['ref']),
      phase: str(p['phase']) || 'received',
      status: STATUS.underReview,
      outcome: reviewOutcomeOf(p) ?? '',
    }),
  },
  'command.responders_arrived': {
    when:
      'Staff record that responders arrived at an SOS or incident report (once per dispatch; in place of the Processing notice ' +
      'when it is the first response). Other response updates send no notice',
    title: (p) => `Incident report ${str(p['ref'])} · ${COMMAND_PHASE_LABEL.responding}`,
    body: (p) => withMessage(COMMAND_ARRIVAL_BODY, p),
    deepLink: (_p, id) => `milagros://command-reports/${id}`,
    data: (p, id) => ({
      case_id: id,
      ref: str(p['ref']),
      phase: str(p['phase']) || 'responding',
      status: COMMAND_PHASE_LABEL.responding,
      kind: 'arrived',
    }),
  },
  'command.responders_en_route': {
    when:
      'Staff record that responders are on the way to an SOS or incident report (once per dispatch; in place of the ' +
      'Processing notice when it is the first response)',
    title: (p) => `Incident report ${str(p['ref'])} · ${COMMAND_PHASE_LABEL.responding}`,
    body: (p) => withMessage(COMMAND_EN_ROUTE_BODY, p),
    deepLink: (_p, id) => `milagros://command-reports/${id}`,
    data: (p, id) => ({
      case_id: id,
      ref: str(p['ref']),
      phase: str(p['phase']) || 'responding',
      status: COMMAND_PHASE_LABEL.responding,
      kind: 'en_route',
    }),
  },
  'command.update_posted': {
    when:
      'Staff write a message for the resident on an SOS or incident report without changing its status (a later response ' +
      'update such as en route or helping, or a re-recorded review), or newly record that the report needs more details. ' +
      'An update without a message sends nothing',
    title: (p) => {
      const phase = str(p['phase']);
      return `Incident report ${str(p['ref'])} · ${Object.hasOwn(COMMAND_PHASE_LABEL, phase) ? COMMAND_PHASE_LABEL[phase as keyof typeof COMMAND_PHASE_LABEL] : COMMAND_PHASE_LABEL.responding}`;
    },
    body: (p) => withMessage(p['needs_details'] === true ? COMMAND_NEEDS_DETAILS : COMMAND_UPDATE_BODY, p),
    deepLink: (_p, id) => `milagros://command-reports/${id}`,
    data: (p, id) => {
      const phase = str(p['phase']);
      const known = Object.hasOwn(COMMAND_PHASE_LABEL, phase);
      return {
        case_id: id,
        ref: str(p['ref']),
        phase: known ? phase : 'responding',
        status: known ? COMMAND_PHASE_LABEL[phase as keyof typeof COMMAND_PHASE_LABEL] : COMMAND_PHASE_LABEL.responding,
        kind: 'update',
      };
    },
  },
  ...Object.fromEntries(
    Object.entries(RELIEF_WHEN).map(([change, when]) => [`relief.${change}`, reliefNotice(change as ReliefChange, when)]),
  ),
  ...Object.fromEntries(Object.entries(EVACUATION_WHEN).map(([change, when]) => [`evacuation.${change}`, evacuationNotice(when)])),
  'request.fee_assessed': {
    when: 'An office sets or corrects the assessed fee on a Dokyu request or Tulong application',
    // Owner turned it on, 18 Nov 2026 (BE-22). The title names the request and what changed; the body the service, the
    // amount and what to do. No deadline: a request records none.
    title: (p) => `${p['corrected'] === true ? 'Fee changed' : 'Fee to pay'} · ${str(p['reference'])}`,
    body: (p) => {
      const fee = str(p['fee']).trim();
      const amount = fee
        ? p['corrected'] === true
          ? `the fee is now ${fee}`
          : `the fee is ${fee}`
        : p['corrected'] === true
          ? 'the fee was changed'
          : 'a fee was added';
      return `${str(p['type_name'])}: ${amount}. Open the ${recordNoun(str(p['kind']))} to see how to pay.`;
    },
    deepLink: (_p, id) => `milagros://requests/${id}`,
    data: (p, id) => ({ request_id: id, reference: str(p['reference']), service: str(p['kind']) }),
  },
};

/** The registry key an emitted event maps to, or null when it is not a case update the registry knows. */
export function caseNoticeKey(type: string, payload: Payload): string | null {
  const key =
    type === CASE_EVENTS.command
      ? `command.${str(payload['phase'])}`
      : type === CASE_EVENTS.commandReview
        ? reviewOutcomeOf(payload)
          ? 'command.review_outcome'
          : null
        : type === CASE_EVENTS.commandArrival
          ? 'command.responders_arrived'
          : type === CASE_EVENTS.commandUpdate
            ? 'command.update_posted'
            : type === CASE_EVENTS.commandEnRoute
              ? 'command.responders_en_route'
              : type === CASE_EVENTS.relief
                ? `relief.${str(payload['change'])}`
                : type === CASE_EVENTS.evacuation
                  ? `evacuation.${str(payload['change'])}`
                  : type === CASE_EVENTS.fee
                    ? 'request.fee_assessed'
                    : null;
  return key && Object.hasOwn(CASE_NOTICES, key) ? key : null;
}

/** The inbox notice for a committed case event, before the on/off check. Null when it has no resident or no notice. */
export function caseNotice(
  e: Pick<OutboxEventRow, 'id' | 'type' | 'entity_id' | 'payload'>,
): { key: string; notice: NewNotification } | null {
  const userId = e.payload['user_id'];
  const key = caseNoticeKey(e.type, e.payload);
  if (typeof userId !== 'string' || !userId || !key || !e.entity_id) return null;
  const def = CASE_NOTICES[key]!;
  return {
    key,
    notice: {
      user_id: userId,
      category: 'requests',
      kind: `case.${key}`,
      level: 'info',
      event_id: e.id,
      title: def.title(e.payload),
      body: def.body(e.payload),
      deep_link: def.deepLink(e.payload, e.entity_id),
      data: { notice: key, ...def.data(e.payload, e.entity_id) },
    },
  };
}

/** The case notices this deployment has turned on: the keys the setting lists (case-notice-rulings.ts, Q-06). */
export async function enabledCaseNotices(tx: RepositoryFactory): Promise<Set<string>> {
  const value = (await tx.repo(C.systemSettings).findOne({ key: CASE_NOTICE_SETTING }))?.value as { enabled?: unknown } | null | undefined;
  const list = Array.isArray(value?.enabled) ? value.enabled : [];
  return new Set(list.filter((k): k is string => typeof k === 'string' && Object.hasOwn(CASE_NOTICES, k)));
}

/**
 * Records which case notices are on (replacing the list). Only registry keys are accepted. For setup scripts and tests.
 * Every real change leaves one audit row (`settings.resident_case_notices.update`, before and after), in the same unit
 * of work. There is no HTTP request here, so the row is written directly with the system as actor: `appendAudit`
 * needs a request for its actor and request id. A call that changes nothing writes nothing.
 */
export async function setEnabledCaseNotices(tx: RepositoryFactory, keys: string[], actorName = 'system'): Promise<string[]> {
  const unknown = keys.filter((k) => !Object.hasOwn(CASE_NOTICES, k));
  if (unknown.length) throw new AppError(400, 'VALIDATION_FAILED', `Unknown case notice: ${unknown.join(', ')}`, { field: 'enabled' });
  const enabled = [...new Set(keys)].sort();
  const repo = tx.repo(C.systemSettings);
  const cur = await repo.findOne({ key: CASE_NOTICE_SETTING });
  const before = (cur?.value as { enabled?: unknown } | undefined) ?? null;
  if (cur && JSON.stringify(before) === JSON.stringify({ enabled })) return enabled;
  if (cur) await repo.update(cur.id, { value: { enabled } });
  else await repo.insert({ key: CASE_NOTICE_SETTING, value: { enabled } });
  await tx.repo(C.auditLog).insert({
    actor_user_id: null,
    actor_person_id: null,
    actor_name: actorName,
    viewing_as_person_id: null,
    viewing_as_name: null,
    action: `settings.${CASE_NOTICE_SETTING}.update`,
    entity: 'system_setting',
    entity_id: CASE_NOTICE_SETTING,
    before,
    after: { enabled },
    request_id: null,
    ip: null,
  });
  return enabled;
}
