/**
 * Historical imports (Kim, 20 Nov 2026): kind `residents`, the citizen registry (Residents › Resident registry, action
 * Import residents).
 *
 * Rows with the same household number form one household: the row marked Head (else the first) becomes the record
 * holder, an unclaimed registry record (a resident account and profile with no sign-in, status Unverified, source
 * Imported), and the others become members of that household. Someone already in the registry (same name, birthdate and
 * barangay, the duplicate check's strongest rule) is a duplicate: nothing is changed, and the rest of the household is
 * added to that person's household. When the resident later signs up in the app, the duplicate check pairs the two.
 * Keep a household's rows in one batch (the head is found in the batch or in the import's earlier batches).
 * A household is in one barangay: a row of another barangay with the same number is refused, never put in that family.
 */
import { AppError } from '../../lib/errors.ts';
import {
  C,
  type BarangayRow,
  type FamilyMemberRow,
  type ImportFill,
  type ImportJobRow,
  type IndividualRow,
  type ImportRowRow,
  type ResidentAccountRow,
} from '../../data/collections.ts';
import { normalizeMobile } from '../../ports/auth.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { can, canOpenSub, inScope } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { recordInUse } from '../duplicates/kept.ts';
import { optionLabel } from '../../lib/display-words.ts';
import { fullName } from '../../lib/format-name.ts';
import { STATUS } from '../reference/data.ts';
import { assertMemberRoom, currentHousehold, ensureHousehold, homeName, homeOf, membersOf, nextPosition } from '../residents/households.ts';
import { FOUR_PS_FIRST_YEAR, FOUR_PS_TOO_EARLY, OPTIONS } from '../residents/options.ts';
import { completeness, individualFromAccount } from '../residents/profile.ts';
import { YES, YES_NO_ALIASES, partsFullName, type FieldDef, type Normalized } from './fields.ts';
import { RowProblem, type CheckResult, type ImportContext, type ImportHandler, type PreparedRow, type WriteResult } from './kinds.ts';
import { accountNameKey, linkImportedRequests } from './link.ts';

const TAB = 'residents',
  SUB = 'Resident registry',
  ACTION = 'Import residents';
const MEMBER_RELATIONSHIPS = [
  'Spouse',
  'Son',
  'Daughter',
  'Father',
  'Mother',
  'Parent',
  'Sibling',
  'Grandchild',
  'Other Relative',
  'Non-Relative',
] as const;
const HEAD = 'Head',
  CHILD = 'Child';
const yesNo = (key: string, label: string, headers: string[]): FieldDef => ({
  key,
  label,
  required: false,
  kind: 'enum',
  options: ['Yes', 'No'],
  aliases: YES_NO_ALIASES,
  headers,
  hint: 'Yes or No (blank is No).',
});

async function barangays(tx: RepositoryFactory): Promise<BarangayRow[]> {
  return (await tx.repo(C.barangays).all()).sort((a, b) => a.name.localeCompare(b.name));
}
/** "Brgy. Tawad", "Barangay Tawad", the other name a barangay goes by → its name. */
/**
 * The next resident number nobody holds. On Firebase staging, sign-ups reserve their numbers through the onboarding
 * counter (citizen-onboarding.ts, which starts above this sequence), so this sequence can trail numbers already taken:
 * skip those (found end to end on staging, 20 Nov 2026).
 */
export async function freeResidentNo(c: {
  deps: { refs: { next(prefix: 'MM-RES'): Promise<string> } };
  tx: { repo: (col: typeof C.residentAccounts) => { findOne(where: { resident_no: string }): Promise<unknown> } };
}): Promise<string> {
  for (let i = 0; i < 500; i++) {
    const no = await c.deps.refs.next('MM-RES');
    if (!(await c.tx.repo(C.residentAccounts).findOne({ resident_no: no }))) return no;
  }
  throw new AppError(503, 'RESIDENT_NO_UNAVAILABLE', 'No free resident number was found. Try again in a moment.');
}

export function barangayAliases(rows: readonly BarangayRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const b of rows)
    for (const n of [b.name, b.alt_name].filter((x): x is string => !!x))
      for (const p of ['', 'brgy ', 'brgy. ', 'barangay ', 'bgy ', 'bgy. ']) out[`${p}${n}`] = b.name;
  return out;
}

async function fields(tx: RepositoryFactory): Promise<FieldDef[]> {
  const brgys = await barangays(tx);
  return [
    {
      key: 'household_no',
      label: 'Household no.',
      required: false,
      kind: 'text',
      max: 60,
      headers: ['household no', 'household number', 'hh no', 'hh number', 'household id', 'hh id', 'sambahayan', 'bilang ng sambahayan'],
      hint: 'Rows with the same household number are one household, in one barangay. Blank: the person is a household of their own.',
    },
    {
      key: 'last_name',
      label: 'Last name',
      required: true,
      kind: 'text',
      max: 80,
      headers: ['surname', 'family name', 'apelyido', 'apelido', 'lastname'],
      hint: 'Required.',
    },
    {
      key: 'first_name',
      label: 'First name',
      required: true,
      kind: 'text',
      max: 80,
      headers: ['given name', 'firstname', 'pangalan', 'unang pangalan'],
      hint: 'Required.',
    },
    {
      key: 'middle_name',
      label: 'Middle name',
      required: false,
      kind: 'text',
      max: 80,
      headers: ['middlename', 'gitnang pangalan', 'middle initial', 'mi'],
      hint: 'Optional.',
    },
    {
      key: 'suffix',
      label: 'Suffix',
      required: false,
      kind: 'text',
      max: 10,
      headers: ['ext', 'name extension', 'extension', 'jr sr'],
      hint: 'Jr., Sr., III … Optional.',
    },
    {
      key: 'relationship_to_head',
      label: 'Relationship to head',
      required: false,
      kind: 'enum',
      options: [HEAD, ...MEMBER_RELATIONSHIPS, CHILD],
      headers: ['relationship', 'relation to head', 'relationship to household head', 'relasyon', 'kaugnayan', 'role in household'],
      aliases: {
        'household head': HEAD,
        'hh head': HEAD,
        puno: HEAD,
        'puno ng pamilya': HEAD,
        'ulo ng pamilya': HEAD,
        self: HEAD,
        wife: 'Spouse',
        husband: 'Spouse',
        asawa: 'Spouse',
        partner: 'Spouse',
        'live-in partner': 'Spouse',
        anak: CHILD,
        'anak na lalaki': 'Son',
        'anak na babae': 'Daughter',
        tatay: 'Father',
        ama: 'Father',
        nanay: 'Mother',
        ina: 'Mother',
        magulang: 'Parent',
        brother: 'Sibling',
        sister: 'Sibling',
        kapatid: 'Sibling',
        grandson: 'Grandchild',
        granddaughter: 'Grandchild',
        apo: 'Grandchild',
        relative: 'Other Relative',
        'kamag-anak': 'Other Relative',
        'in-law': 'Other Relative',
        nephew: 'Other Relative',
        niece: 'Other Relative',
        pamangkin: 'Other Relative',
        cousin: 'Other Relative',
        pinsan: 'Other Relative',
        grandmother: 'Other Relative',
        grandfather: 'Other Relative',
        lola: 'Other Relative',
        lolo: 'Other Relative',
        boarder: 'Non-Relative',
        helper: 'Non-Relative',
        kasambahay: 'Non-Relative',
        'non relative': 'Non-Relative',
      },
      hint: `Head for the head of the household; for the others ${MEMBER_RELATIONSHIPS.join(', ')} (Child is Son or Daughter by sex).`,
    },
    {
      key: 'sex',
      label: 'Sex',
      required: false,
      kind: 'enum',
      options: [...OPTIONS.sex],
      optionLabels: { 'Prefer not': optionLabel('Prefer not') },
      aliases: {
        m: 'Male',
        lalaki: 'Male',
        l: 'Male',
        f: 'Female',
        babae: 'Female',
        b: 'Female',
        'prefer not to say': 'Prefer not',
        'ayaw sabihin': 'Prefer not',
      },
      headers: ['gender', 'kasarian'],
      hint: 'Male, Female or Prefer not to say. Blank when it is not known yet.',
    },
    {
      key: 'birthdate',
      label: 'Date of birth',
      required: true,
      kind: 'date',
      past: true,
      headers: ['birthdate', 'birthday', 'birth date', 'dob', 'kaarawan', 'petsa ng kapanganakan', 'bday'],
      hint: 'Required. YYYY-MM-DD (03/15/1988 and 15 March 1988 work too).',
    },
    {
      key: 'civil_status',
      label: 'Civil status',
      required: false,
      kind: 'enum',
      options: [...OPTIONS.civilStatus],
      headers: ['marital status', 'katayuang sibil', 'status sibil'],
      aliases: {
        'walang asawa': 'Single',
        kasal: 'Married',
        widow: 'Widowed',
        widower: 'Widowed',
        balo: 'Widowed',
        biyuda: 'Widowed',
        biyudo: 'Widowed',
        hiwalay: 'Separated',
        annulled: 'Divorced',
      },
      hint: OPTIONS.civilStatus.join(', '),
    },
    {
      key: 'barangay',
      label: 'Barangay',
      required: true,
      kind: 'enum',
      options: brgys.map((b) => b.name),
      aliases: barangayAliases(brgys),
      headers: ['brgy', 'barangay name'],
      hint: 'Required. One of the 27 barangays of Milagros.',
    },
    {
      key: 'purok',
      label: 'Purok / sitio',
      required: false,
      kind: 'text',
      max: 100,
      headers: ['purok', 'sitio', 'zone', 'sitio purok'],
      hint: 'Optional.',
    },
    {
      key: 'address',
      label: 'Address',
      required: false,
      kind: 'text',
      max: 200,
      headers: ['complete address', 'street', 'tirahan', 'house no'],
      hint: 'Optional.',
    },
    {
      key: 'mobile',
      label: 'Mobile number',
      required: false,
      kind: 'text',
      max: 20,
      headers: ['mobile', 'mobile no', 'cellphone', 'cellphone number', 'cp no', 'contact number', 'contact no', 'phone', 'numero'],
      hint: '11 digits starting 09. Optional (saved as entered by staff, not verified).',
    },
    {
      key: 'occupation',
      label: 'Occupation',
      required: false,
      kind: 'text',
      max: 100,
      headers: ['trabaho', 'hanapbuhay', 'work', 'job'],
      hint: 'Optional.',
    },
    {
      key: 'education',
      label: 'Educational attainment',
      required: false,
      kind: 'enum',
      options: [...OPTIONS.educationalAttainment],
      headers: ['education', 'highest education', 'pinag-aralan', 'edukasyon'],
      aliases: {
        none: 'No Formal Education',
        'no formal': 'No Formal Education',
        'elementary graduate': 'Elementary',
        'elementary level': 'Elementary',
        'grade school': 'Elementary',
        elem: 'Elementary',
        'high school graduate': 'High School',
        'high school level': 'High School',
        hs: 'High School',
        secondary: 'High School',
        shs: 'Senior High School',
        'senior high': 'Senior High School',
        'tech-voc': 'Vocational',
        techvoc: 'Vocational',
        'college graduate': 'College',
        'college level': 'College',
        bachelor: 'College',
        masters: 'Post Graduate',
        doctorate: 'Post Graduate',
        'post-graduate': 'Post Graduate',
      },
      hint: OPTIONS.educationalAttainment.join(', '),
    },
    yesNo('senior', 'Senior citizen', ['senior citizen', 'senior', 'sc']),
    yesNo('pwd', 'PWD', ['person with disability', 'with disability', 'may kapansanan']),
    yesNo('solo_parent', 'Solo parent', ['single parent']),
    yesNo('four_ps', '4Ps', ['4ps beneficiary', 'pantawid', 'pantawid pamilya']),
    {
      key: 'four_ps_since',
      label: '4Ps member since',
      required: false,
      kind: 'month',
      past: true,
      earliest: { value: FOUR_PS_FIRST_YEAR, message: FOUR_PS_TOO_EARLY },
      headers: ['4ps since', '4ps start', '4ps start date', '4ps date', 'year joined 4ps', 'date joined 4ps', 'pantawid since'],
      hint:
        'Optional, for 4Ps members only: the year, or the year and the month (2019, 2019-03, 03/2019, Mar 2019 or Marso 2019). ' +
        'Write the year with four digits. Where 4Ps is empty, this counts as Yes.',
    },
    yesNo('farmer', 'Farmer', ['magsasaka']),
    yesNo('fisherfolk', 'Fisherfolk', ['fisherman', 'mangingisda']),
    {
      key: 'rsbsa_no',
      label: 'RSBSA no.',
      required: false,
      kind: 'text',
      max: 40,
      headers: ['rsbsa', 'rsbsa number'],
      hint: 'Optional (farmers, DA RSBSA).',
    },
    {
      key: 'fishr_no',
      label: 'FishR no.',
      required: false,
      kind: 'text',
      max: 40,
      headers: ['fishr', 'fishr number'],
      hint: 'Optional (fisherfolk, BFAR FishR).',
    },
  ];
}

const str = (v: Normalized, k: string) => (typeof v[k] === 'string' ? (v[k] as string) : null);
const flag = (v: Normalized, k: string) => v[k] === YES;
const personName = (v: Normalized) =>
  partsFullName({
    first: str(v, 'first_name') ?? '',
    middle: str(v, 'middle_name'),
    last: str(v, 'last_name') ?? '',
    suffix: str(v, 'suffix'),
  });
const memberKey = (name: string, birthdate: string | null) => `${name.trim().toLowerCase().replace(/\s+/g, ' ')}|${birthdate ?? ''}`;
const groupOf = (r: PreparedRow) => {
  const h = str(r.values, 'household_no');
  return h ? `hh:${h.toLowerCase()}` : `row:${r.row_no}`;
};
const householdLabel = (r: PreparedRow) => str(r.values, 'household_no') ?? `row ${r.row_no}`;
/**
 * Two barangays' lists put in one file often both start their household numbers at 1, so the second barangay's families
 * landed in the first one's (25 Dec 2026). They aren't told apart by guessing: the rows are held, with what to do.
 */
const numberTaken = (r: PreparedRow, head: { barangay: string; row_no: number }) =>
  `Household ${householdLabel(r)} is already a family in ${head.barangay}, row ${head.row_no}. Give each household its own number, ` +
  'or import one barangay at a time. If they are one family, write the same barangay on all its rows.';

/** Child → Son or Daughter by sex; problems the columns alone cannot show. */
function rowProblems(c: ImportContext, r: PreparedRow, role: 'holder' | 'member'): string[] {
  const out = [...r.errors];
  const v = r.values;
  if (v['relationship_to_head'] === CHILD) {
    if (v['sex'] === 'Male') v['relationship_to_head'] = 'Son';
    else if (v['sex'] === 'Female') v['relationship_to_head'] = 'Daughter';
    else if (v['sex']) out.push('Relationship to head is Child, and Sex is Prefer not to say: write Son or Daughter instead of Child.');
    else out.push('Relationship to head is Child: fill in Sex, or write Son or Daughter.');
  }
  // The 4Ps office's own list has the date and no Yes or No column: everybody on it is a member (2 Jan 2027). Only a "No" is asked about.
  if (str(v, 'four_ps_since') && !v['four_ps']) v['four_ps'] = YES;
  if (str(v, 'four_ps_since') && !flag(v, 'four_ps'))
    out.push('4Ps member since is filled in, but 4Ps is not Yes: write Yes under 4Ps, or empty 4Ps member since.');
  if (role === 'member' && !v['relationship_to_head']) out.push('Relationship to head is missing (this row is a member of the household).');
  const mobile = str(v, 'mobile');
  if (mobile) {
    const m = normalizeMobile(mobile);
    if (!m) out.push(`Mobile number “${mobile}” is not a PH mobile number (11 digits starting 09).`);
    else v['mobile'] = m;
  }
  const brgy = str(v, 'barangay');
  if (brgy && !inScope(c.staff.person, TAB, brgy)) out.push(`Barangay ${brgy} is outside your barangays.`);
  return out;
}

/** Someone already in the registry: same name, birthdate and barangay. */
/**
 * Esperanza's "Fill in details their records are missing (nothing already filled in is changed)": each detail the file
 * has and the existing record leaves blank is written to the record (individual and account alike). Null when nothing
 * was missing. Undo empties exactly these again while the record is unchanged since.
 */
const FILLABLE: Array<{ key: string; ind: keyof IndividualRow; acc: keyof ResidentAccountRow | null; word: string }> = [
  { key: 'sex', ind: 'sex', acc: 'sex', word: 'sex' },
  { key: 'civil_status', ind: 'civil_status', acc: 'civil_status', word: 'civil status' },
  { key: 'purok', ind: 'sitio_purok', acc: 'purok', word: 'purok' },
  { key: 'address', ind: 'complete_address', acc: 'address', word: 'address' },
  { key: 'mobile', ind: 'mobile', acc: 'mobile', word: 'mobile number' },
  { key: 'occupation', ind: 'occupation', acc: 'occupation', word: 'occupation' },
  { key: 'education', ind: 'educational_attainment', acc: null, word: 'education' },
  { key: 'rsbsa_no', ind: 'rsbsa_no', acc: null, word: 'RSBSA no.' },
  { key: 'fishr_no', ind: 'fishr_no', acc: null, word: 'FishR no.' },
  { key: 'four_ps_since', ind: 'four_ps_since', acc: null, word: '4Ps member since' },
];
async function fillBlanks(
  c: ImportContext,
  account: ResidentAccountRow,
  v: Normalized,
): Promise<{ fills: ImportFill[]; words: string[] } | null> {
  const ind = await c.tx.repo(C.individuals).findOne({ account_id: account.id });
  if (!ind) return null;
  const blank = (x: unknown) => x === null || x === undefined || x === '';
  const indPatch: Record<string, unknown> = {},
    accPatch: Record<string, unknown> = {},
    words: string[] = [];
  for (const f of FILLABLE) {
    const value = str(v, f.key);
    if (!value || !blank(ind[f.ind])) continue;
    // The marks on an existing record are not changed by a file, and the date is kept only beside a 4Ps mark.
    if (f.key === 'four_ps_since' && !ind.is_four_ps_beneficiary) continue;
    indPatch[f.ind] = value;
    if (f.acc && blank(account[f.acc])) accPatch[f.acc] = value;
    words.push(f.word);
  }
  if (!words.length) return null;
  if ('mobile' in indPatch) {
    indPatch['mobile_source'] = 'staff';
    if ('mobile' in accPatch) accPatch['mobile_source'] = 'staff';
  }
  const fills: ImportFill[] = [];
  const savedInd = await c.tx.repo(C.individuals).update(ind.id, indPatch as Partial<IndividualRow>);
  fills.push({ collection: 'individuals', id: ind.id, version: savedInd.version, fields: Object.keys(indPatch) });
  if (Object.keys(accPatch).length) {
    const savedAcc = await c.tx.repo(C.residentAccounts).update(account.id, accPatch as Partial<ResidentAccountRow>);
    fills.push({ collection: 'resident_accounts', id: account.id, version: savedAcc.version, fields: Object.keys(accPatch) });
  }
  return { fills, words };
}

/**
 * Who this row is in the registry already. A record that was settled as a copy (Duplicate accounts) leads to the account that was
 * kept: the household would join the closed copy, where no list shows it (26 Dec 2026).
 */
async function existingPerson(c: ImportContext, v: Normalized): Promise<ResidentAccountRow | null> {
  const birthdate = str(v, 'birthdate');
  if (!birthdate) return null;
  const key = accountNameKey({ first_name: str(v, 'first_name') ?? '', last_name: str(v, 'last_name') ?? '' });
  const brgy = (await c.memo('barangays', () => barangays(c.tx))).find((b) => b.name === v['barangay']);
  const namesakes = (await c.tx.repo(C.residentAccounts).find({ where: { birthdate } })).filter((a) => accountNameKey(a) === key);
  return recordInUse(c.tx, namesakes, brgy?.id);
}

/**
 * A head whose household was combined into another one (2 Jan 2027) takes nobody: where they are listed now, who is there already,
 * and what to do with the rest of the file's household.
 */
async function movedInto(c: ImportContext, account: ResidentAccountRow) {
  const own = await c.tx.repo(C.households).findOne({ owner_account_id: account.id });
  if (!own?.combined_into) return null;
  const to = await homeOf(c.tx, await currentHousehold(c.tx, own));
  const household = `the ${homeName(to)} household`;
  return {
    household,
    members: to.family ? await membersOf(c.tx, to.family.id) : [],
    why: `${fullName(account)} is now listed in ${household}. Add these people there.`,
  };
}

/** Household groups in file order; the holder is the row marked Head, else the first. */
function groups(rows: PreparedRow[]): Map<string, PreparedRow[]> {
  const out = new Map<string, PreparedRow[]>();
  for (const r of rows) {
    const k = groupOf(r);
    out.set(k, [...(out.get(k) ?? []), r]);
  }
  return out;
}
const holderOf = (rows: PreparedRow[]) => rows.find((r) => r.values['relationship_to_head'] === HEAD) ?? rows[0]!;

async function check(c: ImportContext, rows: PreparedRow[]): Promise<CheckResult[]> {
  const out = new Map<number, CheckResult>();
  const holders = new Map<string, string>(); // person key → row (in-file duplicates)
  for (const [, members] of groups(rows)) {
    const holder = holderOf(members);
    const home = str(holder.values, 'barangay');
    const elsewhere = (m: PreparedRow) => {
      const own = str(m.values, 'barangay');
      return home !== null && own !== null && own !== home;
    };
    const people = members.filter((m) => !elsewhere(m)).length;
    const hp = rowProblems(c, holder, 'holder');
    let target: { family: string; members: FamilyMemberRow[] } | null = null;
    let moved: Awaited<ReturnType<typeof movedInto>> = null;
    if (hp.length) out.set(holder.row_no, { row_no: holder.row_no, outcome: 'error', messages: hp });
    else {
      const existing = await existingPerson(c, holder.values);
      const key = `${accountNameKey({ first_name: str(holder.values, 'first_name') ?? '', last_name: str(holder.values, 'last_name') ?? '' })}|${str(holder.values, 'birthdate')}|${str(holder.values, 'barangay')}`;
      if (existing) {
        const family = await c.tx.repo(C.families).findOne({ owner_account_id: existing.id });
        moved = await movedInto(c, existing);
        target = moved
          ? { family: moved.household, members: moved.members }
          : { family: `${fullName(existing)} (${existing.resident_no})`, members: family ? await membersOf(c.tx, family.id) : [] };
        out.set(holder.row_no, {
          row_no: holder.row_no,
          outcome: 'duplicate',
          messages: [
            moved
              ? `Already in the registry as ${existing.resident_no}, and now listed in ${moved.household}. Nothing is changed.`
              : `Already in the registry as ${existing.resident_no}. Nothing is changed; the rest of the household joins that record.`,
          ],
        });
      } else if (holders.has(key)) {
        target = { family: `the household of row ${holders.get(key)}`, members: [] };
        out.set(holder.row_no, { row_no: holder.row_no, outcome: 'duplicate', messages: [`Same person as row ${holders.get(key)}.`] });
      } else {
        holders.set(key, String(holder.row_no));
        target = { family: `this household (row ${holder.row_no})`, members: [] };
        out.set(holder.row_no, {
          row_no: holder.row_no,
          outcome: 'ok',
          messages: [`New registry record${people > 1 ? `, heading household ${householdLabel(holder)} (${people} people)` : ''}.`],
        });
      }
    }
    const seen = new Set((target?.members ?? []).map((m) => memberKey(m.full_name, m.birthdate)));
    let count = target?.members.length ?? 0;
    for (const m of members) {
      if (m === holder) continue;
      const problems = rowProblems(c, m, 'member');
      if (elsewhere(m)) problems.push(numberTaken(m, { barangay: home!, row_no: holder.row_no }));
      else if (m.values['relationship_to_head'] === HEAD)
        problems.push(`Row ${holder.row_no} is already the head of household ${householdLabel(m)}.`);
      if (problems.length) {
        out.set(m.row_no, { row_no: m.row_no, outcome: 'error', messages: problems });
        continue;
      }
      if (!target) {
        out.set(m.row_no, {
          row_no: m.row_no,
          outcome: 'error',
          messages: [`The head of household ${householdLabel(m)} (row ${holder.row_no}) has a problem. Fix that row first.`],
        });
        continue;
      }
      const k = memberKey(personName(m.values), str(m.values, 'birthdate'));
      if (seen.has(k)) {
        out.set(m.row_no, { row_no: m.row_no, outcome: 'duplicate', messages: [`Already listed in ${target.family}.`] });
        continue;
      }
      seen.add(k);
      if (moved) {
        out.set(m.row_no, { row_no: m.row_no, outcome: 'error', messages: [moved.why] });
        continue;
      }
      if (++count > 30) {
        out.set(m.row_no, { row_no: m.row_no, outcome: 'error', messages: ['A household can list up to 30 members.'] });
        continue;
      }
      out.set(m.row_no, { row_no: m.row_no, outcome: 'ok', messages: [`Member of ${target.family}.`] });
    }
  }
  return rows.map((r) => out.get(r.row_no)!);
}

/** The household's holder already saved by this import (created, or found as a duplicate), if any. */
async function savedHolder(c: ImportContext, imp: ImportJobRow, group: string): Promise<ImportRowRow | null> {
  return (
    (await c.tx.repo(C.importRows).find({ where: { import_id: imp.id, group_key: group } })).find(
      (x) => x.role === 'holder' && (x.outcome === 'created' || x.outcome === 'duplicate') && x.record_id !== null,
    ) ?? null
  );
}

async function plan(c: ImportContext, imp: ImportJobRow, rows: PreparedRow[]): Promise<PreparedRow[]> {
  const holders: PreparedRow[] = [];
  const members: PreparedRow[] = [];
  for (const [group, list] of groups(rows)) {
    const saved = await savedHolder(c, imp, group);
    const holder = saved ? null : holderOf(list);
    for (const r of list) {
      r.group_key = group;
      r.role = r === holder ? 'holder' : 'member';
      (r === holder ? holders : members).push(r);
    }
  }
  return [...holders, ...members];
}

async function writeHolder(c: ImportContext, imp: ImportJobRow, r: PreparedRow): Promise<WriteResult> {
  const problems = rowProblems(c, r, 'holder');
  if (problems.length) throw new RowProblem(problems.join(' '));
  const v = r.values;
  const existing = await existingPerson(c, v);
  if (existing) {
    const filled = c.context?.on_match === 'fill' ? await fillBlanks(c, existing, v) : null;
    return {
      outcome: 'duplicate',
      record_id: existing.id,
      record_ref: existing.resident_no,
      message: filled
        ? `Already in the registry as ${existing.resident_no}; filled in what it was missing: ${filled.words.join(', ')}.`
        : `Already in the registry as ${existing.resident_no}; nothing was changed.`,
      created: [],
      ...(filled ? { filled: filled.fills } : {}),
    };
  }
  const brgy = (await c.memo('barangays', () => barangays(c.tx))).find((b) => b.name === v['barangay'])!;
  const mobile = str(v, 'mobile');
  const account = await c.tx.repo(C.residentAccounts).insert({
    user_id: null,
    resident_no: await freeResidentNo(c),
    first_name: str(v, 'first_name')!,
    middle_name: str(v, 'middle_name'),
    last_name: str(v, 'last_name')!,
    suffix: str(v, 'suffix'),
    birthdate: str(v, 'birthdate'),
    sex: (str(v, 'sex') as ResidentAccountRow['sex']) ?? null,
    email: null,
    mobile,
    mobile_source: mobile ? 'staff' : null,
    mobile_verified_at: null,
    barangay: brgy.name,
    barangay_id: brgy.id,
    purok: str(v, 'purok'),
    address: str(v, 'address'),
    civil_status: str(v, 'civil_status'),
    occupation: str(v, 'occupation'),
    status: STATUS.unverified!,
    profile_completeness: 0,
    blocked: false,
    terms_accepted_at: null,
    demo_scenario: null,
    import_id: imp.id,
  });
  const base = individualFromAccount(account, 'Imported');
  const ind = await c.tx.repo(C.individuals).insert({
    ...base,
    educational_attainment: str(v, 'education'),
    is_senior_citizen: flag(v, 'senior'),
    is_pwd: flag(v, 'pwd'),
    is_solo_parent: flag(v, 'solo_parent'),
    is_four_ps_beneficiary: flag(v, 'four_ps'),
    is_farmer: flag(v, 'farmer'),
    is_fisherfolk: flag(v, 'fisherfolk'),
    rsbsa_no: str(v, 'rsbsa_no'),
    fishr_no: str(v, 'fishr_no'),
    four_ps_since: flag(v, 'four_ps') ? str(v, 'four_ps_since') : null,
    mobile_source: mobile ? 'staff' : null,
    household: { ...base.household, sitio_purok: str(v, 'purok'), complete_address: str(v, 'address') },
  });
  const saved = await c.tx.repo(C.residentAccounts).update(account.id, { profile_completeness: completeness(ind).overall });
  const { household, family } = await ensureHousehold(c.tx, saved, ind);
  return {
    outcome: 'created',
    record_id: saved.id,
    record_ref: saved.resident_no,
    message: `Added to the registry as ${saved.resident_no}.`,
    created: [
      { collection: 'resident_accounts', id: saved.id, version: saved.version },
      { collection: 'individuals', id: ind.id, version: ind.version },
      { collection: 'households', id: household.id, version: household.version },
      { collection: 'families', id: family.id, version: family.version },
    ],
  };
}

async function writeMember(c: ImportContext, imp: ImportJobRow, r: PreparedRow): Promise<WriteResult> {
  const problems = rowProblems(c, r, 'member');
  const holder = await savedHolder(c, imp, r.group_key!);
  const account = holder && (await c.tx.repo(C.residentAccounts).get(holder.record_id!));
  const own = (await c.memo('barangays', () => barangays(c.tx))).find((b) => b.name === r.values['barangay']);
  if (holder && account && own && own.id !== account.barangay_id)
    problems.push(numberTaken(r, { barangay: account.barangay, row_no: holder.row_no }));
  else if (r.values['relationship_to_head'] === HEAD) problems.push(`Household ${householdLabel(r)} already has its head.`);
  if (problems.length) throw new RowProblem(problems.join(' '));
  if (!holder)
    throw new RowProblem(
      `The head of household ${householdLabel(r)} is not imported yet. Fix the head’s row and send the household’s rows together.`,
    );
  if (!account) throw new RowProblem(`The head of household ${householdLabel(r)} is no longer in the registry.`);
  const { family } = await ensureHousehold(c.tx, account);
  const moved = await movedInto(c, account);
  const members = moved ? moved.members : await membersOf(c.tx, family.id);
  const v = r.values;
  const name = personName(v);
  const birthdate = str(v, 'birthdate');
  const dup = members.find((m) => memberKey(m.full_name, m.birthdate) === memberKey(name, birthdate));
  if (dup)
    return {
      outcome: 'duplicate',
      record_id: dup.id,
      record_ref: account.resident_no,
      message: moved
        ? `Already listed in ${moved.household}.`
        : `Already listed in the household of ${fullName(account)} (${account.resident_no}).`,
      created: [],
    };
  if (moved) throw new RowProblem(moved.why);
  try {
    assertMemberRoom(members.length);
  } catch {
    throw new RowProblem('The household already lists 30 members.');
  }
  const m = await c.tx.repo(C.familyMembers).insert({
    owner_account_id: account.id,
    family_id: family.id,
    household_id: family.household_id,
    position: nextPosition(members),
    full_name: name,
    relationship_to_head: str(v, 'relationship_to_head')!,
    sex: str(v, 'sex'),
    birthdate,
    civil_status: str(v, 'civil_status'),
    occupation: str(v, 'occupation'),
    educational_attainment: str(v, 'education'),
    is_senior_citizen: flag(v, 'senior'),
    is_pwd: flag(v, 'pwd'),
    is_solo_parent: flag(v, 'solo_parent'),
    is_voter: false,
    is_four_ps_beneficiary: flag(v, 'four_ps'),
    is_farmer: flag(v, 'farmer'),
    is_fisherfolk: flag(v, 'fisherfolk'),
    rsbsa_no: str(v, 'rsbsa_no'),
    fishr_no: str(v, 'fishr_no'),
    four_ps_since: flag(v, 'four_ps') ? str(v, 'four_ps_since') : null,
    linked_account_id: null,
    source: 'Imported',
    registration_channel: null,
  });
  return {
    outcome: 'created',
    record_id: m.id,
    record_ref: account.resident_no,
    message: `Added to the household of ${fullName(account)} (${account.resident_no}).`,
    created: [{ collection: 'family_members', id: m.id, version: m.version }],
  };
}

/** Why an undo leaves a row alone whose family was ever registered at an evacuation center. */
const EVACUATED = 'The family has an evacuation center record.';
/**
 * The rows whose people belong to a family with an evacuation record, inside a center or not: the family they were
 * imported with or added to, or one a record holder was made a member of since. Such a family stays as a whole, for good:
 * a center's saved readiness and its history go on naming who was inside, and a family missing there stops every check-in
 * at that center, which no screen can repair (25 Dec 2026).
 */
async function evacuatedRows(tx: RepositoryFactory, rows: ImportRowRow[]): Promise<Set<number>> {
  const rowOf = new Map(rows.flatMap((r) => r.created.map((x) => [x.id, r.row_no] as const)));
  const made = (collection: string) => rows.flatMap((r) => r.created.filter((x) => x.collection === collection).map((x) => x.id));
  const members = await tx.repo(C.familyMembers).project({ in: { id: made('family_members') } }, ['id', 'family_id']);
  const linked = await tx
    .repo(C.familyMembers)
    .project({ in: { linked_account_id: made('resident_accounts') } }, ['linked_account_id', 'family_id']);
  const belongs = [
    ...made('families').map((id) => ({ row: rowOf.get(id)!, family: id })),
    ...members.map((m) => ({ row: rowOf.get(m.id)!, family: m.family_id })),
    ...linked.map((m) => ({ row: rowOf.get(m.linked_account_id!)!, family: m.family_id })),
  ];
  const registered = new Set(
    (await tx.repo(C.evacuationFamilies).project({ in: { family_id: [...new Set(belongs.map((b) => b.family))] } }, ['family_id'])).map(
      (f) => f.family_id,
    ),
  );
  return new Set(belongs.filter((b) => registered.has(b.family)).map((b) => b.row));
}

/** Undo: members first, then record holders that still look exactly as imported and nothing else points to. */
async function undo(c: ImportContext, _imp: ImportJobRow, rows: ImportRowRow[]): Promise<Array<{ row_no: number; reason: string }>> {
  const kept: Array<{ row_no: number; reason: string }> = [];
  const tx = c.tx;
  const version = (rec: { version: number } | null, ref: { version: number }) => !!rec && rec.version === ref.version;
  const evacuated = await evacuatedRows(tx, rows);
  // Details filled in on existing records: emptied again while the record is unchanged since.
  for (const r of rows.filter((x) => x.filled?.length)) {
    for (const f of r.filled!) {
      const repo = f.collection === 'individuals' ? tx.repo(C.individuals) : tx.repo(C.residentAccounts);
      const rec = await repo.get(f.id);
      if (!rec) continue;
      if (rec.version !== f.version) {
        kept.push({ row_no: r.row_no, reason: 'The details filled in on the existing record were changed after the import.' });
        continue;
      }
      await repo.update(f.id, Object.fromEntries(f.fields.map((k) => [k, null])) as never);
    }
  }
  for (const r of rows.filter((x) => x.role === 'member' && x.outcome !== 'duplicate')) {
    const ref = r.created[0]!;
    const m = await tx.repo(C.familyMembers).get(ref.id);
    if (!m) continue;
    if (evacuated.has(r.row_no)) {
      kept.push({ row_no: r.row_no, reason: EVACUATED });
      continue;
    }
    if (!version(m, ref) || m.linked_account_id) {
      kept.push({ row_no: r.row_no, reason: 'The household member was changed after the import.' });
      continue;
    }
    await tx.repo(C.familyMembers).delete(m.id);
  }
  for (const r of rows.filter((x) => x.role === 'holder' && x.outcome !== 'duplicate')) {
    const ref = (name: string) => r.created.find((x) => x.collection === name)!;
    const account = await tx.repo(C.residentAccounts).get(ref('resident_accounts').id);
    if (!account) continue;
    const ind = await tx.repo(C.individuals).get(ref('individuals').id);
    const household = await tx.repo(C.households).get(ref('households').id);
    const family = await tx.repo(C.families).get(ref('families').id);
    let reason = '';
    if (evacuated.has(r.row_no)) reason = EVACUATED;
    else if (
      account.user_id ||
      !version(account, ref('resident_accounts')) ||
      !version(ind, ref('individuals')) ||
      !version(household, ref('households')) ||
      !version(family, ref('families'))
    )
      reason = 'The registry record was changed after the import.';
    else if ((await tx.repo(C.familyMembers).count({ family_id: family!.id })) > 0)
      reason = 'The household has members that were added or changed after the import.';
    else if ((await tx.repo(C.requests).count({ applicant_account_id: account.id })) > 0)
      reason = 'Requests or past records are linked to this resident.';
    else if (
      (await tx.repo(C.duplicateCandidates).count({ a_account_id: account.id })) +
        (await tx.repo(C.duplicateCandidates).count({ b_account_id: account.id })) >
      0
    )
      reason = 'The record is in a duplicate pair.';
    if (reason) {
      kept.push({ row_no: r.row_no, reason });
      continue;
    }
    await tx.repo(C.families).delete(family!.id);
    await tx.repo(C.households).delete(household!.id);
    await tx.repo(C.individuals).delete(ind!.id);
    await tx.repo(C.residentAccounts).delete(account.id);
  }
  return kept;
}

/** Finishing: past Tulong records waiting for these residents are linked to them. */
async function finish(c: ImportContext, _imp: ImportJobRow, rows: ImportRowRow[]): Promise<string | null> {
  let n = 0;
  for (const r of rows) {
    if (r.role !== 'holder' || r.outcome !== 'created' || !r.record_id || r.undone_at) continue;
    const account = await c.tx.repo(C.residentAccounts).get(r.record_id);
    if (account) n += await linkImportedRequests(c.tx, account, c.now.toISOString());
  }
  return n ? `${n} past Tulong record${n === 1 ? '' : 's'} linked to the imported residents.` : null;
}

export const residentsImport: ImportHandler = {
  kind: 'residents',
  // The only context: on_match (skip or fill); a disaster is refused.
  async checkContext(_c, job) {
    if (job?.event_id)
      throw new AppError(400, 'VALIDATION_FAILED', 'A resident import is not tied to a disaster.', [
        { path: '/context/event_id', message: 'Not used by this kind' },
      ]);
  },
  label: 'Resident registry',
  tab: TAB,
  sub: SUB,
  action: ACTION,
  allowed: (p) => canOpenSub(p, TAB, subSlug(SUB)) && can(p, TAB, SUB, ACTION),
  fields,
  examples: [
    [
      'HH-0001',
      'Sample',
      'Rosa',
      'Lim',
      '',
      'Head',
      'Female',
      '1960-04-12',
      'Widowed',
      'Tawad',
      'Purok 2',
      '',
      '09170000001',
      'Vendor',
      'Elementary',
      'Yes',
      'No',
      'No',
      'Yes',
      '2019-03',
      'No',
      'No',
      '',
      '',
    ],
    [
      'HH-0001',
      'Sample',
      'Ben',
      'Lim',
      '',
      'Son',
      'Male',
      '1990-08-30',
      'Single',
      'Tawad',
      'Purok 2',
      '',
      '',
      'Fisherman',
      'High School',
      'No',
      'No',
      'No',
      'No',
      '',
      'No',
      'Yes',
      '',
      'SAMPLE-FR-0001',
    ],
  ],
  notes: [
    'One row per person. Rows with the same household number are one household, in one barangay; mark its head “Head”.',
    'If the lists of two barangays use the same household numbers, import one barangay at a time.',
    'The head becomes a registry record (no sign-in yet, status Unverified). The others become members of that household.',
    'Someone already in the registry (same name, date of birth and barangay) is not added again and nothing about them is changed.',
    'When the resident signs up in the Milagros app, the duplicate check pairs the sign-up with the imported record.',
    'Column names may differ from this template: you match them when you upload the file.',
  ],
  check,
  plan,
  write: (c, imp, r) => (r.role === 'holder' ? writeHolder(c, imp, r) : writeMember(c, imp, r)),
  finish,
  undo,
};
