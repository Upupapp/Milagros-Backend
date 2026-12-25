import { isVisible, type FormField, type ServiceDefinition } from '../catalog/portal/service-def.ts';
import { snakeKey } from '../../lib/casing.ts';
import { ageOn } from '../residents/profile.ts';
import { AppError } from '../../lib/errors.ts';
import { normalizeMobile } from '../../ports/auth.ts';
import type { RequestContact } from '../../data/collections.ts';

/** The applicant's own details on the first step of the app's form: not questions of the form spec. */
const CONTACT_KEYS: Record<string, keyof RequestContact> = {
  applicant_full_name: 'name',
  applicant_barangay: 'barangay',
  applicant_purok: 'purok',
  applicant_contact: 'mobile',
  applicant_email: 'email',
};

/** Takes the contact details out of what the form sent (E2E 25 Dec 2026, T02). Null when none were given. */
export function splitContact(
  def: ServiceDefinition,
  raw: Record<string, unknown>,
): { contact: RequestContact | null; fields: Record<string, unknown> } {
  const asked = new Set(def.formSpec.steps.flatMap((s) => s.fields.map((f) => snakeKey(f.key))));
  const contact: RequestContact = { name: null, barangay: null, purok: null, mobile: null, email: null };
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = snakeKey(k);
    const to = asked.has(key) ? undefined : CONTACT_KEYS[key];
    if (!to) {
      fields[k] = v;
      continue;
    }
    const text = asText(v).trim();
    if (text.length > 200)
      throw new AppError(400, 'FORM_INVALID', 'One of your contact details is too long.', { fields: { [k]: 'Too long' } });
    if (!text) continue;
    contact[to] = to === 'mobile' ? normalizeMobile(text) : text;
    if (contact[to] === null)
      throw new AppError(400, 'FORM_INVALID', 'Enter an 11-digit mobile number that starts with 09.', {
        fields: { [k]: 'Must be an 11-digit mobile number that starts with 09' },
      });
  }
  return { contact: Object.values(contact).some((v) => v !== null) ? contact : null, fields };
}

/** A school average as people write it: 92, 92.5, 92% or 1.75. The question is free text on the form. */
const AVERAGE_GRADE = /(^|_)average_grade$/;
const isGrade = (v: string) => /^\d{1,3}(\.\d{1,2})?\s?%?$/.test(v) && Number.parseFloat(v) <= 100;

/** A question that asks for a phone number, by its key or its label ("Emergency Contact Number"); not a contact's name. */
const PHONE_KEY = /(^|_)(contact_(number|no)|(mobile|phone|telephone|cellphone|landline)(_(number|no))?)$/;
const PHONE_LABEL = /\b(contact|mobile|(tele|cell)?phone|landline)\s+(number|no\b)/i;
const asksPhone = (f: FormField) => PHONE_KEY.test(snakeKey(f.key)) || PHONE_LABEL.test(f.label);
/** A PH mobile, or a landline with or without its area code and extension; two numbers may be given with "/" or "or". */
const isPhone = (text: string) =>
  !text.trim().startsWith('-') &&
  text.split(/[/,;]|\bor\b/i).every((one) => {
    const digits = one.replace(/\s*(local|loc|ext)\.?\s*\d{1,5}\s*$/i, '').replace(/[\s\-().]/g, '');
    return normalizeMobile(digits) !== null || /^(?:\+?63|0)?[2-8]\d{8}$/.test(digits) || /^[2-8]\d{6,7}$/.test(digits);
  });

const asText = (v: unknown) => (v === undefined || v === null ? '' : typeof v === 'string' ? v : String(v));
const isEmpty = (v: unknown) =>
  v === undefined || v === null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validates answers against the pinned form spec, as the app's wizard does:
 *  - a question hidden by "show only when" (visibleWhen) is not asked: its answer is dropped and it is never required;
 *  - required questions must be answered (a required tick box must be ticked);
 *  - types: number, ISO date, select ∈ options, multiselect ⊆ options, checkbox boolean;
 *  - derivedAge is worked out on the server from its date question (anything sent is replaced);
 *  - keys the form does not have are rejected.
 * Returns the cleaned answers, or the problems keyed by question.
 */
export function validateAnswers(
  def: ServiceDefinition,
  raw: Record<string, unknown>,
  now: Date,
): { answers: Record<string, unknown>; errors: Record<string, string> } {
  const fields: FormField[] = def.formSpec.steps.flatMap((s) => s.fields);
  const known = new Set(fields.map((f) => f.key));
  // Answer keys may arrive in the app's camelCase (`dateOfBirth`); they are matched to the form's snake_case keys (decision 4).
  const bySnake = new Map(fields.map((f) => [snakeKey(f.key), f.key]));
  const input: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = known.has(k) ? k : (bySnake.get(snakeKey(k)) ?? k);
    if (!(key in input) || key === k) input[key] = v;
  }
  const errors: Record<string, string> = {};
  for (const k of Object.keys(input)) if (!known.has(k)) errors[k] = 'This form has no such question';
  const asStrings = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, asText(v)]));
  const answers: Record<string, unknown> = {};
  for (const f of fields) {
    if (!isVisible(f, asStrings, fields)) continue;
    let v = input[f.key];
    if (f.type === 'derivedAge') {
      const from = f.derivedFromKey ? input[f.derivedFromKey] : undefined;
      const age = typeof from === 'string' && ISO_DATE.test(from) ? ageOn(from, now) : null;
      if (age !== null) answers[f.key] = age;
      else if (f.required) errors[f.key] = 'Needs the date it is worked out from';
      continue;
    }
    if (f.type === 'checkbox') {
      if (v === undefined || v === null) v = false;
      if (typeof v !== 'boolean') {
        errors[f.key] = 'Must be true or false';
        continue;
      }
      if (f.required && !v) {
        errors[f.key] = 'Must be ticked';
        continue;
      }
      answers[f.key] = v;
      continue;
    }
    if (isEmpty(v)) {
      if (f.required) errors[f.key] = 'Required';
      continue;
    }
    if ((f.type === 'text' || f.type === 'number') && asksPhone(f) && !isPhone(asText(v))) {
      errors[f.key] = 'Must be a complete phone number: 11 digits for a mobile, or a landline with its area code';
      continue;
    }
    switch (f.type) {
      case 'text':
      case 'textarea':
        if (typeof v !== 'string') errors[f.key] = 'Must be text';
        else if (v.length > (f.type === 'text' ? 300 : 3000)) errors[f.key] = 'Too long';
        else if (AVERAGE_GRADE.test(snakeKey(f.key)) && !isGrade(v.trim())) errors[f.key] = 'Must be a grade from 0 to 100, such as 88.5';
        else answers[f.key] = v.trim();
        break;
      case 'number': {
        const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.replace(/,/g, '')) : NaN;
        if (!Number.isFinite(n)) errors[f.key] = 'Must be a number';
        // Every number a form asks for is an amount, a count or an age.
        else if (n < 0) errors[f.key] = 'Must be 0 or more';
        else answers[f.key] = n;
        break;
      }
      case 'date':
        if (typeof v !== 'string' || !ISO_DATE.test(v) || Number.isNaN(Date.parse(v))) errors[f.key] = 'Must be a date (YYYY-MM-DD)';
        else answers[f.key] = v;
        break;
      case 'select':
        if (typeof v !== 'string' || !(f.options ?? []).includes(v)) errors[f.key] = `Must be one of: ${(f.options ?? []).join(', ')}`;
        else answers[f.key] = v;
        break;
      case 'multiselect':
        if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && (f.options ?? []).includes(x)))
          errors[f.key] = `Must be a list of: ${(f.options ?? []).join(', ')}`;
        else answers[f.key] = Array.from(new Set(v));
        break;
      default:
        errors[f.key] = `Unsupported question type ${String(f.type)}`;
    }
  }
  return { answers, errors };
}
