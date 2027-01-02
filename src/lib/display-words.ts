/**
 * Standards batch 3 (owner, 6 Dec 2026): wording in text people read. Stored values, option values, API fields, paths
 * and access keys stay as they are; these helpers change only what is shown.
 *
 * - `NOT_RECORDED`: the one word for a missing value ("Not recorded"); zero stays 0.
 * - `optionLabel`: an option value in sentence case for display ("Solo Parent" → "Solo parent", "Person with Disability
 *   (PWD)" → "Person with disability (PWD)"), keeping acronyms and proper nouns, as the mobile app shows them. The stored
 *   sex "Prefer not" reads "Prefer not to say" everywhere.
 * - `NOT_STATED` and `notStatedLine`: where people are counted by sex, the column for both of those, and what is in it.
 * - `americanWords`: American spelling for words a label was built from a key ("open_centres" → "Open centers").
 */
export const NOT_RECORDED = 'Not recorded';

/** Words kept as written inside an option label (proper nouns and mixed-case acronyms). */
const KEEP = new Set(['Masbate', 'Milagros', 'Meralco', 'FishR', 'Pag-IBIG', 'PhilHealth', 'GCash', 'Maya', 'Filipino', 'Philippine']);

/** One word of an option label after the first: kept when it is an acronym, has a digit or is a proper noun. */
function keepWord(w: string): boolean {
  const core = w.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
  return !core || KEEP.has(core) || /\d/.test(core) || (core.length > 1 && core === core.toUpperCase());
}

/** Stored values that read differently on screen: the app stores "Prefer not" for the sex a person prefers not to say. */
const SHOWN_AS: Record<string, string> = { 'Prefer not': 'Prefer not to say' };

/** "Rent-Free with Consent" → "Rent-free with consent"; "4Ps Beneficiary" → "4Ps beneficiary"; "None" stays "None". */
export function optionLabel(value: string | null | undefined): string {
  const v = (value ?? '').trim();
  if (!v) return v;
  const shown = SHOWN_AS[v];
  if (shown) return shown;
  let first = true;
  return v.replace(/[A-Za-z0-9][A-Za-z0-9'’]*/g, (w) => {
    if (first) {
      first = false;
      return keepWord(w) ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    }
    return keepWord(w) ? w : w.toLowerCase();
  });
}

/** The column for everyone who is not counted as male or female (2 Jan 2027): nothing recorded yet, or prefers not to say. */
export const NOT_STATED = 'Not stated';
/** What is behind the "Not stated" figure: "Not stated: 5 not recorded yet, 2 prefer not to say."; '' when there is nobody. */
export function notStatedLine(notRecorded: number, preferNotToSay: number): string {
  const parts = [
    notRecorded > 0 ? `${notRecorded.toLocaleString('en-PH')} not recorded yet` : '',
    preferNotToSay > 0 ? `${preferNotToSay.toLocaleString('en-PH')} prefer not to say` : '',
  ].filter(Boolean);
  return parts.length ? `${NOT_STATED}: ${parts.join(', ')}.` : '';
}

const AMERICAN: Record<string, string> = {
  centre: 'center',
  centres: 'centers',
  programme: 'program',
  programmes: 'programs',
  catalogue: 'catalog',
  catalogues: 'catalogs',
  acknowledgement: 'acknowledgment',
  acknowledgements: 'acknowledgments',
  labelled: 'labeled',
  normalised: 'normalized',
  authorised: 'authorized',
  recognised: 'recognized',
  organisation: 'organization',
  colour: 'color',
  behaviour: 'behavior',
  enrolment: 'enrollment',
  licence: 'license',
};
/** American spelling of the words in a label made from a key; anything else is left as it is. */
export function americanWords(text: string): string {
  return text.replace(/[A-Za-z]+/g, (w) => {
    const to = AMERICAN[w.toLowerCase()];
    if (!to) return w;
    return w.charAt(0) === w.charAt(0).toUpperCase() ? to.charAt(0).toUpperCase() + to.slice(1) : to;
  });
}

/** Rule 1: a Dokyu record is a "request", a Tulong record an "application". */
export const recordNoun = (kind: string | null | undefined) => (kind === 'tulong' ? 'application' : 'request');
/** "A request" / "An application", to start a sentence. */
export const aRecord = (kind: string | null | undefined) => (kind === 'tulong' ? 'An application' : 'A request');
