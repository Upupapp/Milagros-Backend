/**
 * People's names in text people read (standards batch 2, owner, 6 Dec 2026). The one place the backend puts a person's
 * name together from its parts; JSON fields that carry the parts (`first_name`, `middle_name`, `last_name`, `suffix`)
 * stay as they are.
 * - `displayName`: "Juan P. Dela Cruz Jr." (the middle name shortened to its initial), for a person named in a list,
 *   a notice or someone else's record.
 * - `fullName`: "Juan Pedro Dela Cruz Jr.", for the person's own record, the Name field of a detail view and printed
 *   documents.
 * - `sortedName`: "Dela Cruz, Juan Pedro Jr.", for sorted lists and an export with one Name column.
 * - `upperName`: "JUAN PEDRO DELA CRUZ JR.", only on printed certificates and the Resident ID card.
 * Missing parts are skipped, with no double spaces and no stray comma, and the case is kept as stored ("dela Cruz"
 * stays "dela Cruz"); only a middle initial is written as a capital. A name that is one string with no parts
 * ("Sample Resident 04", a staff role name) is shown as it is.
 */
interface NameParts {
  first_name?: string | null;
  middle_name?: string | null;
  last_name?: string | null;
  suffix?: string | null;
}
type Name = NameParts | string | null | undefined;

const tidy = (s: string | null | undefined) => (s ?? '').trim().replace(/\s+/g, ' ');
const join = (...parts: string[]) => parts.filter(Boolean).join(' ');
/** "Pedro" → "P.", "p." → "P.", "dela Cruz" → "D."; '' when there is no letter. */
function initial(middle: string): string {
  const letter = /\p{L}/u.exec(middle)?.[0];
  return letter ? `${letter.toUpperCase()}.` : '';
}

/** "First M. Last Suffix". */
export function displayName(n: Name): string {
  if (typeof n !== 'object' || n === null) return tidy(n);
  return join(tidy(n.first_name), initial(tidy(n.middle_name)), tidy(n.last_name), tidy(n.suffix));
}
/** "First Middle Last Suffix". */
export function fullName(n: Name): string {
  if (typeof n !== 'object' || n === null) return tidy(n);
  return join(tidy(n.first_name), tidy(n.middle_name), tidy(n.last_name), tidy(n.suffix));
}
/** "Last, First Middle Suffix"; just the last name, or "First Middle Suffix", when one side is missing. */
export function sortedName(n: Name): string {
  if (typeof n !== 'object' || n === null) return tidy(n);
  const last = tidy(n.last_name);
  const rest = join(tidy(n.first_name), tidy(n.middle_name), tidy(n.suffix));
  return last && rest ? `${last}, ${rest}` : last || rest;
}
/** The full name in capitals, for a printed certificate or the Resident ID card. */
export const upperName = (n: Name) => fullName(n).toUpperCase();
