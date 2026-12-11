import { z } from 'zod';

/**
 * The rule for a password a citizen sets (owner, 26 Nov 2026). Only where a password is set: sign-in, the dev routes
 * and the staff mock-auth admin route never check it, so accounts made before the rule (and the demo accounts) still
 * sign in. Characters are counted as code points, the way JSON Schema's minLength counts them.
 */
const MIN_LENGTH = 8;
const MAX_LENGTH = 128;

/**
 * "Special" is anything that is not a letter or a digit. Not special: a space or other white space, a combining mark
 * (it belongs to the letter before it, as in a decomposed "é") and invisible control or format characters.
 */
const RULES: readonly [ok: (pw: string) => boolean, missing: string][] = [
  [(pw) => [...pw].length >= MIN_LENGTH, `at least ${MIN_LENGTH} characters`],
  [(pw) => /[\p{Lu}\p{Lt}]/u.test(pw), 'an uppercase letter'],
  [(pw) => /\p{Ll}/u.test(pw), 'a lowercase letter'],
  [(pw) => /\p{Nd}/u.test(pw), 'a number'],
  [(pw) => /[^\p{L}\p{M}\p{Nd}\s\p{Cc}\p{Cf}]/u.test(pw), 'a special character such as ! or - (a space does not count)'],
];

/** The OpenAPI wording of the rule, for every field that sets a password. */
export const PASSWORD_RULE =
  `At least ${MIN_LENGTH} and at most ${MAX_LENGTH} characters, with at least 1 uppercase letter, 1 lowercase letter, ` +
  '1 number and 1 special character (anything that is not a letter or a number; a space does not count). ' +
  'Letters and numbers from any alphabet count. A password that breaks the rule answers 400 VALIDATION_FAILED at path `/password`.';

/** What `pw` is missing, as one plain sentence naming the field ("Password needs a number and ..."), or null. */
export function passwordProblem(pw: string): string | null {
  const missing = RULES.filter(([ok]) => !ok(pw)).map(([, what]) => what);
  if (missing.length === 0) return null;
  const list = missing.length === 1 ? missing[0] : `${missing.slice(0, -1).join(', ')} and ${missing.at(-1)}`;
  return `Password needs ${list}`;
}

/** A password a citizen sets. Use this, never a bare z.string(), wherever a citizen chooses a new password. */
export const NewPassword = z
  .string()
  .max(MAX_LENGTH)
  .superRefine((pw, ctx) => {
    const problem = passwordProblem(pw);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  })
  .meta({ minLength: MIN_LENGTH, description: PASSWORD_RULE, example: 'Sample-Pass1' });
