import { C, type OutboxEventRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import type { NewNotification } from './notifier.ts';

/**
 * Resident "case update" notices (P1-PRE-04, IG-39): command incident stages, relief stages, family evacuation
 * changes and a Tulong fee being assessed. One registry and one handler pattern: the services emit a domain event
 * carrying the resident's `user_id`, and `wiring/domain-handlers.ts` turns it into an inbox row through the existing
 * Notifier, so push, preferences, quiet hours, templates and per-event dedupe all apply as for every other notice.
 *
 * POLICY IS OPEN (Q-06). Which events notify, on which channel and with what wording is the owner's and the LGU's
 * call, so **every notice here is off** until its key is listed in the `resident_case_notices` system setting
 * (`{ "enabled": ["command.validated", ...] }`). A missing setting, or a key that is not in the registry, enables
 * nothing. Turning one on is a deployment decision recorded in `system_settings`, never a code default.
 *
 * WORDING IS A DRAFT pending Q-06 (titles, bodies and the `requests` channel alike). Status words come only from the
 * mobile app's `lib/theme/app_status.dart` labels (Q-05): a command phase uses the shipped mobile mapping
 * (`commandPhaseStatus` in `lib/services/command_report_history.dart`, mirrored below). Relief and evacuation stages
 * have no label in that list, so their notices say only that the record was updated and carry no status word.
 */
export const CASE_NOTICE_SETTING = 'resident_case_notices';

/** The domain events the services emit for resident case updates. Every payload carries the resident's `user_id`. */
export const CASE_EVENTS = {
  /** command/cases.ts `mutate`, when the phase changes. Payload: user_id, ref, phase, previous_phase, action. */
  command: 'command.phase_changed',
  /** relief-coverage decision and relief-physical writes. Payload: user_id, intake_id, change. */
  relief: 'relief.tracking_changed',
  /** normal-arrival, normal-transfer and normal-checkout commands. Payload: user_id, aggregate_id, change. */
  evacuation: 'evacuation.family_changed',
  /** Tulong fee assessed. No emitter yet: it lands with P2-TUL-08 (requests/staff.ts). Payload: user_id, reference, type_name. */
  fee: 'request.fee_assessed',
} as const;

/**
 * Command phase → status label. A copy of mobile `commandPhaseStatus` (labels from `app_status.dart`), so the notice
 * and the app's chip say the same word. `legacy_closed` is never reached by a command change, so it has no notice.
 */
export const COMMAND_PHASE_LABEL = {
  received: 'Submitted',
  validated: 'Under Review',
  dispatched: 'Assigned',
  responding: 'Processing',
  closure_review: 'Under Review',
  closed: 'Completed',
} as const;

type Payload = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : '');

interface CaseNoticeDef {
  /** When it would fire, in words, for the owner's Q-06 answer. */
  when: string;
  title: string;
  body: (p: Payload) => string;
  deepLink: (p: Payload, entityId: string) => string;
  data: (p: Payload, entityId: string) => Record<string, string>;
}

// ---- DRAFT wording (Q-06). Keep status words to app_status.dart labels (Q-05).
const commandNotice = (phase: keyof typeof COMMAND_PHASE_LABEL, when: string): CaseNoticeDef => ({
  when,
  title: 'Incident report update',
  body: (p) => `${str(p['ref'])}: your report is now ${COMMAND_PHASE_LABEL[phase]}.`,
  deepLink: (_p, id) => `milagros://command-reports/${id}`,
  data: (p, id) => ({ case_id: id, ref: str(p['ref']), phase, status: COMMAND_PHASE_LABEL[phase] }),
});
const reliefNotice = (when: string): CaseNoticeDef => ({
  when,
  title: 'Relief request update',
  // Relief stages have no app_status label (Q-05): no status word.
  body: () => 'Your relief request was updated. Open it to see the latest.',
  deepLink: (p, id) => `milagros://relief/${str(p['intake_id']) || id}`,
  data: (p, id) => ({ intake_id: str(p['intake_id']) || id }),
});
const evacuationNotice = (when: string): CaseNoticeDef => ({
  when,
  title: 'Family evacuation update',
  // Evacuation states have no app_status label (Q-05): no status word.
  body: () => 'Your family’s evacuation record was updated. Open it to see the latest.',
  deepLink: () => 'milagros://family-evacuation',
  data: () => ({}),
});

/** Every resident case notice the server can send, by key. All are off unless enabled (see the file comment). */
export const CASE_NOTICES: Record<string, CaseNoticeDef> = {
  'command.received': commandNotice('received', 'A command report goes back to Submitted (edited, returned or reopened by staff)'),
  'command.validated': commandNotice('validated', 'Staff validate a command report (or cancel its dispatch)'),
  'command.dispatched': commandNotice('dispatched', 'Staff dispatch response resources'),
  'command.responding': commandNotice('responding', 'Staff record the first response update (or return a closure proposal)'),
  'command.closure_review': commandNotice('closure_review', 'Staff propose closure for independent review'),
  'command.closed': commandNotice('closed', 'An independent reviewer approves the closure'),
  'relief.approve': reliefNotice('A relief request is approved'),
  'relief.decline': reliefNotice('A relief request is declined'),
  'relief.reserve': reliefNotice('Stock is reserved for an approved relief request'),
  'relief.cancel': reliefNotice('An approved relief allocation is cancelled before release'),
  'relief.expire': reliefNotice('A relief stock hold expires (the approval stays)'),
  'relief.release': reliefNotice('Relief goods are released'),
  'relief.deliver': reliefNotice('A relief delivery is recorded'),
  'relief.receive': reliefNotice('Receipt of relief goods is recorded'),
  'relief.resolve': reliefNotice('A receipt variance follow-up is resolved'),
  'evacuation.registry': evacuationNotice('The family is registered at an evacuation office'),
  'evacuation.arrive': evacuationNotice('Family members are checked in at a centre'),
  'evacuation.transfer_reserve': evacuationNotice('A transfer to another centre is reserved'),
  'evacuation.transfer_cancel': evacuationNotice('A reserved transfer is cancelled'),
  'evacuation.transfer_depart': evacuationNotice('Family members depart for the receiving centre'),
  'evacuation.transfer_receive': evacuationNotice('The receiving centre confirms their arrival'),
  'evacuation.checkout': evacuationNotice('Family members are checked out of a centre'),
  'request.fee_assessed': {
    when: 'An office assesses a fee on a Dokyu or Tulong request (emitter pending P2-TUL-08)',
    title: 'Request update',
    body: (p) => `${str(p['type_name'])} · ${str(p['reference'])}: a fee was added. Open the request to see the amount.`,
    deepLink: (_p, id) => `milagros://requests/${id}`,
    data: (p, id) => ({ request_id: id, reference: str(p['reference']) }),
  },
};

/** The registry key an emitted event maps to, or null when it is not a case update the registry knows. */
export function caseNoticeKey(type: string, payload: Payload): string | null {
  const key =
    type === CASE_EVENTS.command ? `command.${str(payload['phase'])}`
    : type === CASE_EVENTS.relief ? `relief.${str(payload['change'])}`
    : type === CASE_EVENTS.evacuation ? `evacuation.${str(payload['change'])}`
    : type === CASE_EVENTS.fee ? 'request.fee_assessed'
    : null;
  return key && Object.hasOwn(CASE_NOTICES, key) ? key : null;
}

/** The inbox notice for a committed case event, before the on/off check. Null when it has no resident or no notice. */
export function caseNotice(e: Pick<OutboxEventRow, 'id' | 'type' | 'entity_id' | 'payload'>): { key: string; notice: NewNotification } | null {
  const userId = e.payload['user_id'];
  const key = caseNoticeKey(e.type, e.payload);
  if (typeof userId !== 'string' || !userId || !key || !e.entity_id) return null;
  const def = CASE_NOTICES[key]!;
  return {
    key,
    notice: {
      user_id: userId, category: 'requests', kind: `case.${key}`, level: 'info', event_id: e.id,
      title: def.title, body: def.body(e.payload), deep_link: def.deepLink(e.payload, e.entity_id), data: { notice: key, ...def.data(e.payload, e.entity_id) },
    },
  };
}

/** The case notices this deployment has turned on. Empty unless the setting lists them (off by default, Q-06). */
export async function enabledCaseNotices(tx: RepositoryFactory): Promise<Set<string>> {
  const value = (await tx.repo(C.systemSettings).findOne({ key: CASE_NOTICE_SETTING }))?.value as { enabled?: unknown } | null | undefined;
  const list = Array.isArray(value?.enabled) ? value.enabled : [];
  return new Set(list.filter((k): k is string => typeof k === 'string' && Object.hasOwn(CASE_NOTICES, k)));
}

/** Records which case notices are on (replacing the list). Only registry keys are accepted. For setup scripts and tests. */
export async function setEnabledCaseNotices(tx: RepositoryFactory, keys: string[]): Promise<string[]> {
  const unknown = keys.filter((k) => !Object.hasOwn(CASE_NOTICES, k));
  if (unknown.length) throw new AppError(400, 'VALIDATION_FAILED', `Unknown case notice: ${unknown.join(', ')}`, { field: 'enabled' });
  const enabled = [...new Set(keys)].sort();
  const repo = tx.repo(C.systemSettings);
  const cur = await repo.findOne({ key: CASE_NOTICE_SETTING });
  if (cur) await repo.update(cur.id, { value: { enabled } });
  else await repo.insert({ key: CASE_NOTICE_SETTING, value: { enabled } });
  return enabled;
}
