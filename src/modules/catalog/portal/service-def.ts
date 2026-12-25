// VENDORED from Upupapp/Milagros-Admin-Portal src/app/core/service-def.ts and form-edit.ts (publishIssues) @ b1d66a5.
// Only the pure types and rules the server needs. Minimal edits for strict TS (non-null assertions, optional fields).
import { formatDate } from '../../../lib/format-date.ts';

/**
 * A service an admin adds in the portal. The shape follows the mobile app's
 * `CatalogItem` + `ServiceFormSpec` (lib/models/service_form_spec.dart), so the app's
 * request wizard can render it without new code: Applicant Info → each step here →
 * Requirements & Attachments → Review & Submit.
 */
export type FieldType = 'text' | 'textarea' | 'number' | 'date' | 'select' | 'multiselect' | 'checkbox' | 'derivedAge';

export interface FormField {
  key: string;
  label: string;
  type: FieldType;
  required: boolean;
  hint?: string;
  options?: string[];
  /** For derivedAge: the key of the date field the age comes from. */
  derivedFromKey?: string;
  /** Show this question only while another question holds one of these answers (the app's visibleWhen). */
  visibleWhenKey?: string;
  visibleWhenValueIn?: string[];
}

export interface FormStep {
  label: string;
  description?: string;
  fields: FormField[];
}

export interface ServiceDefinition {
  key: string;
  kind: 'dokyu' | 'tulong';
  name: string;
  /** Dokyu section or Tulong group, as shown in the app's catalogue. */
  group: string;
  office: string;
  description: string;
  /** "Free", an amount such as "₱50", or "Assessed by the office". */
  fee: string;
  payment: { required: boolean; amount: number | null; methods: string[] };
  days: string;
  requirements: string[];
  process: string[];
  /** Who handles requests: the resident's barangay, or the municipal office. */
  handledBy: 'barangay' | 'lgu';
  formSpec: { steps: FormStep[] };
  source: { fileName: string; readAs: string } | null;
  /** Draft: only its author sees it. Published: open. Paused: listed but closed to new requests. Archived: gone from the app, kept for the record. */
  status: 'Draft' | 'Published' | 'Paused' | 'Archived';
  createdBy: string;
  /** Goes up each time a published service is changed. Requests keep the version they started with. */
  version: number;
  /** Dokyu: what the resident receives and where. */
  output: { what: string; validity: string; pickup: string };
  /** Tulong: what help is given. Residents never pay for Tulong. */
  assistance: { form: 'Cash' | 'Goods' | 'Service'; amount: string };
  /** When requests are accepted. */
  window: { mode: 'always' | 'dates'; from: string; to: string; slots: number | null };
  /** Who may apply, beyond being a verified resident. */
  eligibility: { minAge: number | null; maxAge: number | null; barangays: string[]; oncePer: 'none' | 'year' | 'ever' };
  /** Reasons staff can pick when rejecting, each shown to the resident. */
  rejectionReasons: string[];
  /** Staff given this service when it is published, with what they may do. */
  staff: { personId: string; actions: string[] }[];
  /** People the last publish gave this service to, so a later publish can take it back from those dropped. */
  granted?: string[];
  history: { version: number; by: string; note: string }[];
}

export const STATUS_IN_CATALOGUE: Record<ServiceDefinition['status'], string> = {
  Draft: 'Draft',
  Published: 'Open',
  Paused: 'Closed',
  Archived: 'Archived',
};

/** The app's fallback rejection reason, and a common one, as starting points. */
export const DEFAULT_REJECTION_REASONS = [
  'The information you submitted did not match the information shown on your valid ID. Please review your details and submit the correct information.',
  'The stated purpose requires supporting documentation that was not included with your request. Please attach the required supporting document and resubmit.',
];

export function blankService(kind: 'dokyu' | 'tulong', by: string, group: string): ServiceDefinition {
  return {
    key: '',
    kind,
    name: '',
    group,
    office: kind === 'tulong' ? 'MSWDO' : 'Barangay hall',
    description: '',
    fee: 'Free',
    payment: { required: false, amount: null, methods: ['GCash', 'Maya', 'Onsite'] },
    days: '',
    requirements: [],
    process: ['Submit Request', 'Verification', 'Approval', 'Release'],
    handledBy: kind === 'tulong' ? 'lgu' : 'barangay',
    formSpec: { steps: [] },
    source: null,
    status: 'Draft',
    createdBy: by,
    version: 1,
    output: { what: '', validity: '', pickup: kind === 'dokyu' ? 'Barangay hall' : 'Municipal office' },
    assistance: { form: 'Cash', amount: '' },
    window: { mode: 'always', from: '', to: '', slots: null },
    eligibility: { minAge: null, maxAge: null, barangays: [], oncePer: 'none' },
    rejectionReasons: [...DEFAULT_REJECTION_REASONS],
    staff: [],
    history: [],
  };
}

/** What is wrong with a form's "show only when" and "age from a date" links, in plain words. Empty when all are sound. */
export function linkProblems(steps: FormStep[]): string[] {
  const out: string[] = [];
  const order = steps.flatMap((s) => s.fields);
  order.forEach((f, i) => {
    if (f.visibleWhenKey) {
      const j = order.findIndex((x) => x.key === f.visibleWhenKey);
      const on = order[j]!;
      if (j < 0) out.push('"' + f.label + '" is shown only for an answer to a question that is no longer in the form.');
      else if (j >= i)
        out.push('"' + f.label + '" depends on "' + on.label + '", which comes after it. Move it later, or change "Show only when".');
      else if (on.type !== 'select')
        out.push('"' + f.label + '" depends on "' + on.label + '", which is no longer a "choose one" question.');
      else if (!(f.visibleWhenValueIn ?? []).every((v) => on.options?.includes(v)))
        out.push('"' + f.label + '" is shown for a choice that "' + on.label + '" no longer has.');
    }
    if (f.type === 'derivedAge' && f.derivedFromKey && !order.some((x) => x.key === f.derivedFromKey && x.type === 'date'))
      out.push('"' + f.label + '" is worked out from a date question that is no longer in the form.');
  });
  return out;
}

/** Whether a question is shown, given the answers so far. */
export function isVisible(f: FormField, answers: Record<string, string>, all: FormField[] = []): boolean {
  if (!f.visibleWhenKey) return true;
  // The question it depends on must itself be showing: an answer left behind in a hidden question does not count.
  const on = all.find((x) => x.key === f.visibleWhenKey);
  if (
    on &&
    on !== f &&
    !isVisible(
      on,
      answers,
      all.filter((x) => x !== f),
    )
  )
    return false;
  return (f.visibleWhenValueIn ?? []).includes(answers[f.visibleWhenKey] ?? '');
}

/**
 * Why a service cannot take a new request right now, or '' if it can. `forResident` words it for the resident (server
 * change, 25 Dec 2026): staff read what they can do about it, a resident never does.
 */
export function closedReason(d: ServiceDefinition, today: string, openRequests: number, forResident = false): string {
  if (d.status === 'Draft') return 'This is still a draft.';
  if (d.status === 'Paused')
    return forResident ? 'This is paused for now. Please check again later.' : 'This is paused. Resume it to accept requests.';
  if (d.status === 'Archived') return forResident ? 'This is no longer offered.' : 'This is archived.';
  if (forResident && d.window.mode === 'dates') {
    const what = d.kind === 'dokyu' ? 'Requests' : 'Applications';
    if (d.window.from && today < d.window.from) return what + ' open on ' + formatDate(d.window.from) + '.';
    if (d.window.to && today > d.window.to) return what + ' closed on ' + formatDate(d.window.to) + '.';
  }
  if (d.window.mode === 'dates') {
    if (d.window.from && today < d.window.from) return 'The window opens on ' + formatDate(d.window.from) + '.';
    if (d.window.to && today > d.window.to) return 'The window closed on ' + formatDate(d.window.to) + '.';
  }
  if (d.window.slots !== null && openRequests >= d.window.slots) return slotsFull(d.window.slots);
  return '';
}

/** "All 10 slots are taken."; a program with one slot, or an older one saved with none, reads right too. */
export const slotsFull = (slots: number) =>
  slots > 1 ? 'All ' + slots + ' slots are taken.' : slots === 1 ? 'The only slot is taken.' : 'No slots are open right now.';

/** Why a resident may not apply, or '' if they may. Being a verified resident is always required. */
export function ineligibleReason(
  d: ServiceDefinition,
  r: { barangay: string; age: number | null; verified: boolean; already: boolean },
): string {
  if (!r.verified) return 'Only verified residents can apply.';
  const e = d.eligibility;
  if (e.barangays.length && !e.barangays.includes(r.barangay)) return 'This is only for residents of ' + e.barangays.join(', ') + '.';
  if (e.minAge !== null && r.age !== null && r.age < e.minAge) return 'Applicants must be at least ' + e.minAge + ' years old.';
  if (e.maxAge !== null && r.age !== null && r.age > e.maxAge) return 'Applicants must be ' + e.maxAge + ' years old or younger.';
  if (e.oncePer !== 'none' && r.already)
    return e.oncePer === 'year' ? 'This resident already applied this year.' : 'This resident already applied before.';
  return '';
}

export const toKey = (label: string) =>
  label
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 40) || 'field';

export function publishIssues(d: ServiceDefinition, nameTaken: boolean): string[] {
  const out: string[] = [];
  const fields = d.formSpec.steps.flatMap((s) => s.fields);
  if (d.name.trim().length < 3) out.push('Give it a name.');
  if (nameTaken) out.push('That name is already in use.');
  if (!fields.length && !d.requirements.length) out.push('Add at least one question or one document to attach.');
  if (fields.some((f) => (f.type === 'select' || f.type === 'multiselect') && (f.options?.length ?? 0) < 2))
    out.push('Every "choose" question needs at least two choices.');
  if (fields.some((f) => f.type === 'derivedAge' && !f.derivedFromKey))
    out.push('Every age question needs the date it is worked out from.');
  if (!d.days.trim()) out.push('Say how long processing takes.');
  if (!d.group.trim()) out.push('Choose its section or group.');
  if (d.kind === 'dokyu' && d.payment.required) {
    if (!d.payment.methods.length) out.push('Choose at least one way to pay.');
    // A fixed fee has an amount; an assessed one is set on each request.
    if (d.payment.amount !== null && !(d.payment.amount > 0)) out.push('Set the fee amount.');
  }
  if (d.window.slots !== null && d.window.slots < 1) out.push('Set at least 1 slot, or leave the slots empty for no limit.');
  if (!d.process.length) out.push('List the steps the resident sees.');
  if (!d.rejectionReasons.length) out.push('Give at least one reason staff can pick when rejecting.');
  const labels = fields.map((f) => f.label.trim().toLowerCase());
  if (new Set(labels).size !== labels.length) out.push('Two questions have the same wording. Give each its own.');
  if (new Set(d.requirements.map((r) => r.toLowerCase())).size !== d.requirements.length) out.push('A document is listed twice.');
  out.push(...linkProblems(d.formSpec.steps));
  if (d.eligibility.minAge !== null && d.eligibility.maxAge !== null && d.eligibility.minAge > d.eligibility.maxAge)
    out.push('The youngest age is above the oldest age.');
  if (d.window.mode === 'dates' && !(d.window.from && d.window.to && d.window.from <= d.window.to))
    out.push('Set the opening and closing dates.');
  return out;
}
