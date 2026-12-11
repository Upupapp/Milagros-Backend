import { isVisible, type FormField, type ServiceDefinition } from '../catalog/portal/service-def.ts';
import { snakeKey } from '../../lib/casing.ts';
import { ageOn } from '../residents/profile.ts';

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
    switch (f.type) {
      case 'text':
      case 'textarea':
        if (typeof v !== 'string') errors[f.key] = 'Must be text';
        else if (v.length > (f.type === 'text' ? 300 : 3000)) errors[f.key] = 'Too long';
        else answers[f.key] = v.trim();
        break;
      case 'number': {
        const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.replace(/,/g, '')) : NaN;
        if (!Number.isFinite(n)) errors[f.key] = 'Must be a number';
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
