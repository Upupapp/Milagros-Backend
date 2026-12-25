/**
 * Sakuna history imports (Kim, 20 Nov 2026): kind `evacuees`, past evacuee lists of one disaster, on the LGU's own
 * Pre-DisasterProfile form (Sakuna › Reports & executive, action Import records). The template download is that form,
 * empty; the upload reads it as it is (its header is row 6, its rows end above TOTAL).
 *
 * The import is tied to one disaster, chosen at start (`context.event_id`). Families: a row whose relationship is Head
 * starts a family, and the rows under it belong to it until the next Head (or until the Family # column changes, when it
 * is filled in). Each row becomes an `evacuee_records` row: who was listed, not a live admission. A person is linked to
 * the registry when exactly one registry person has the same first and last name and birthdate.
 * Duplicates: the same person already listed for the disaster (name and birthdate; with no birthdate, name and name
 * extension: `personOf`). Undo removes the rows it added.
 *
 * Imports QA (24 Nov 2026): a family is saved whole or not at all. When its head's row (or, with no head named, its first
 * row) needs fixing, the other rows are held with "Family not saved because the head's row needs fixing", so importing the
 * corrected file adds the family once. A family whose people are already listed in one family from an earlier import (a
 * head fixed later, members added later) joins that family instead of starting a second one.
 */
import { C, type EvacueeRecordRow, type ImportJobContext, type ImportJobRow, type ImportRowRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { normalizeMobile } from '../../ports/auth.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { personNameKey } from '../duplicates/matcher.ts';
import { templateBytes } from '../evacuee-profiling/service.ts';
import { YES, YES_NO_ALIASES, partsFullName, splitFullName, squash, type FieldDef, type Normalized } from './fields.ts';
import {
  RowProblem,
  type Candidate,
  type CheckResult,
  type ImportContext,
  type ImportHandler,
  type PreparedRow,
  type WriteResult,
} from './kinds.ts';
import { accountMatchKey, accountParts, matchKey, namesAgree } from './link.ts';
import { IMPORT_RECORDS, SAKUNA_SUB, SAKUNA_TAB, canImportSakuna, municipal } from './sakuna-access.ts';
import { formatDate } from '../../lib/format-date.ts';
import { templateFileName } from '../../lib/file-names.ts';
import { displayName } from '../../lib/format-name.ts';

const yesNo = (key: string, label: string, headers: string[], hint = 'Yes or No (a tick or TRUE is Yes; blank is No).'): FieldDef => ({
  key,
  label,
  required: false,
  kind: 'enum',
  options: ['Yes', 'No'],
  aliases: YES_NO_ALIASES,
  headers,
  hint,
});
const text = (key: string, label: string, headers: string[], max = 200, hint = 'Optional.'): FieldDef => ({
  key,
  label,
  required: false,
  kind: 'text',
  max,
  headers,
  hint,
});

/** The form's columns, in its order (A, B, C … BB). */
async function fields(_tx: RepositoryFactory): Promise<FieldDef[]> {
  return [
    text(
      'centre',
      'Evacuation center / room',
      ['evacuation center/room number', 'evacuation center', 'evacuation center', 'centre', 'center', 'room', 'evacuation center room'],
      200,
      'Optional. Blank: the center of the row above in the same family.',
    ),
    text(
      'family_no',
      'Family #',
      ['family', 'family no', 'family number', 'pamilya'],
      40,
      'Optional. When filled in, a change of number starts a new family.',
    ),
    {
      key: 'last_name',
      label: 'Last name',
      required: true,
      kind: 'text',
      max: 80,
      headers: ['surname', 'family name', 'apelyido', 'lastname'],
      hint: 'Required.',
    },
    {
      key: 'first_name',
      label: 'First name',
      required: true,
      kind: 'text',
      max: 80,
      headers: ['given name', 'firstname', 'pangalan'],
      hint: 'Required.',
    },
    text('middle_name', 'Middle name', ['middlename', 'middle initial', 'mi'], 80),
    text('suffix', 'Name extension', ['name extension (sr. jr., i)', 'name extension', 'extension', 'ext', 'suffix'], 10),
    text(
      'relationship',
      'Relationship to the family head',
      ['relationship', 'relation to head', 'relationship to head', 'relasyon'],
      60,
      'Head for the head of the family (a new family starts there); for the others as written (Wife, Son …).',
    ),
    {
      key: 'birthdate',
      label: 'Date of birth',
      required: false,
      kind: 'date',
      past: true,
      headers: ['date of birth (mm/dd/yyyy)', 'birthdate', 'birthday', 'birth date', 'dob', 'kaarawan'],
      hint: 'Optional. It links the person to the registry and tells two people with the same name apart. mm/dd/yyyy or YYYY-MM-DD.',
    },
    text('place_of_birth', 'Place of birth', ['birthplace', 'lugar ng kapanganakan']),
    {
      key: 'sex',
      label: 'Sex',
      required: false,
      kind: 'enum',
      options: ['Male', 'Female'],
      aliases: { m: 'Male', f: 'Female', lalaki: 'Male', babae: 'Female' },
      headers: ['gender', 'kasarian'],
      hint: 'MALE or FEMALE.',
    },
    text('civil_status', 'Civil status', ['marital status', 'katayuang sibil'], 40),
    text('education', 'Highest educational attainment', ['education', 'educational attainment', 'highest education'], 80),
    text('occupation', 'Occupation', ['trabaho', 'hanapbuhay', 'work'], 100),
    text('contact', 'Contact number', ['primary', 'contact no', 'mobile', 'mobile number', 'cellphone'], 40),
    text('address', 'Permanent address', ['permanent address', 'address', 'tirahan'], 300),
    yesNo('pregnant', 'Pregnant', ['buntis']),
    yesNo('lactating', 'Lactating mother', ['lactating mothers', 'lactating', 'breastfeeding']),
    yesNo(
      'pwd',
      'PWD',
      ['person with disability · male', 'pwd male', 'person with disability', 'with disability'],
      'Yes or No. On the LGU form: the Male column (the Female column is the next field); a tick in either counts.',
    ),
    yesNo(
      'pwd_female',
      'PWD (female column)',
      ['person with disability · female', 'pwd female'],
      'Only for the LGU form’s Female column under PERSON WITH DISABILITY.',
    ),
    yesNo(
      'solo_parent',
      'Solo parent',
      ['solo parents · male', 'solo parent male', 'solo parent', 'solo parents'],
      'Yes or No. On the LGU form: the Male column (the Female column is the next field); a tick in either counts.',
    ),
    yesNo(
      'solo_parent_female',
      'Solo parent (female column)',
      ['solo parents · female', 'solo parent female'],
      'Only for the LGU form’s Female column under SOLO PARENTS.',
    ),
    yesNo('four_ps', '4Ps beneficiary', ['4 ps beneficiary', '4ps', 'pantawid']),
  ];
}

const HEADS = new Set(['head', 'familyhead', 'householdhead', 'hhhead', 'puno', 'punongpamilya', 'ulongpamilya', 'self', 'padredepamilya']);
const str = (v: Normalized, k: string) => (typeof v[k] === 'string' ? (v[k] as string) : null);
const isHead = (v: Normalized) => HEADS.has(squash(str(v, 'relationship') ?? ''));
const nameOf = (v: Normalized) =>
  partsFullName({
    first: str(v, 'first_name') ?? '',
    middle: str(v, 'middle_name'),
    last: str(v, 'last_name') ?? '',
    suffix: str(v, 'suffix'),
  });
const evacueeKey = (first: string, last: string, birthdate: string | null) => `${personNameKey(first, last)}|${birthdate ?? ''}`;
const keyOf = (v: Normalized) => evacueeKey(str(v, 'first_name') ?? '', str(v, 'last_name') ?? '', str(v, 'birthdate'));
/** "Jr.", "JR", "Junior" → jr. What isn't a name extension ("N/A", "none") counts as none. */
const extensionOf = (suffix: string | null) => {
  const s = squash(suffix ?? '');
  if (s === 'junior') return 'jr';
  if (s === 'senior') return 'sr';
  return /^(jr|sr|[ivx]+)$/.test(s) ? s : '';
};
/**
 * Who a listed person is: name and birthdate (`person_key`). With no birthdate the name extension counts too, so a father
 * and his son "Jr." are two people (25 Dec 2026). It is read from the record's own `suffix`, never saved in the key, so a
 * list sent again still finds the people an earlier one saved.
 */
const personOf = (key: string, suffix: string | null) => (key.endsWith('|') ? key + extensionOf(suffix) : key);
const whoIs = (v: Normalized) => personOf(keyOf(v), str(v, 'suffix'));
/** Why a row is held when its family's first row (the head's, when one is named) needs fixing. */
const heldFor = (anchor: { row_no: number; role: string | null }) =>
  anchor.role === 'head'
    ? `Family not saved because the head’s row (row ${anchor.row_no}) needs fixing. Fix that row and import the file again.`
    : `Family not saved because its first row (row ${anchor.row_no}) needs fixing. Fix that row and import the file again.`;

/**
 * Families in file order. `start`: the family the first row continues (its key and Family #), from the import's earlier
 * batches. A Head row starts a family; so does a change of Family #. Keys are `<import>:<row of the family's first row>`.
 */
function groupFamilies(rows: PreparedRow[], importKey: string, start: { key: string; no: string | null } | null) {
  let cur = start;
  for (const r of [...rows].sort((a, b) => a.row_no - b.row_no)) {
    const no = str(r.values, 'family_no');
    const head = isHead(r.values);
    if (head || !cur || (no !== null && cur.no !== null && squash(no) !== squash(cur.no))) cur = { key: `${importKey}:${r.row_no}`, no };
    else if (no !== null && cur.no === null) cur = { ...cur, no };
    r.group_key = cur.key;
    r.role = head ? 'head' : 'member';
  }
}

async function eventOf(c: ImportContext, job: ImportJobContext | null) {
  if (!job?.event_id)
    throw new AppError(400, 'CONTEXT_REQUIRED', 'Choose the disaster this evacuee list belongs to.', [
      { path: '/context/event_id', message: 'Required for evacuee lists' },
    ]);
  const ev = await c.tx.repo(C.damageEvents).get(job.event_id);
  if (!ev) throw new AppError(404, 'NOT_FOUND', 'This disaster can’t be found.');
  return ev;
}
async function checkContext(c: ImportContext, job: ImportJobContext | null) {
  if (!municipal(c.staff.person))
    throw new AppError(403, 'NO_ACCESS', 'Past evacuee lists cover the whole municipality: only staff who cover it can import them.');
  await eventOf(c, job);
}

/** Registry people with this name and birthdate: resident records (by their profile) and household members. */
async function registryMatches(
  c: ImportContext,
  first: string,
  last: string,
  birthdate: string | null,
  middle: string | null = null,
): Promise<Array<{ kind: 'individual' | 'member'; id: string; name: string; detail: string }>> {
  if (!birthdate) return [];
  // Esperanza's rule (24 Nov 2026): the same surname and given names, whether a middle name is kept apart or not.
  const parts = { first, middle, last };
  const key = matchKey(first, last);
  const accounts = (await c.tx.repo(C.residentAccounts).find({ where: { birthdate } })).filter(
    (a) => accountMatchKey(a) === key && namesAgree(parts, accountParts(a)),
  );
  const out: Array<{ kind: 'individual' | 'member'; id: string; name: string; detail: string }> = [];
  for (const a of accounts) {
    const ind = await c.tx.repo(C.individuals).findOne({ account_id: a.id });
    if (ind)
      out.push({
        kind: 'individual',
        id: ind.id,
        name: displayName(a),
        detail: [a.resident_no, a.barangay].filter(Boolean).join(' · '),
      });
  }
  const linked = new Set(accounts.map((a) => a.id));
  const members = await c.memo('members', () =>
    c.tx.repo(C.familyMembers).project({}, ['id', 'full_name', 'birthdate', 'linked_account_id']),
  );
  for (const m of members) {
    if (m.birthdate !== birthdate || (m.linked_account_id && linked.has(m.linked_account_id))) continue;
    const p = splitFullName(m.full_name);
    if (matchKey(p.first, p.last) === key && namesAgree(parts, p))
      out.push({ kind: 'member', id: m.id, name: m.full_name, detail: 'household member' });
  }
  return out;
}

const flag = (v: Normalized, ...keys: string[]) => keys.some((k) => v[k] === YES);
const describe = (v: Normalized) =>
  [str(v, 'birthdate') ? `born ${formatDate(str(v, 'birthdate')!)}` : 'no date of birth', str(v, 'sex')].filter(Boolean).join(', ');

async function check(c: ImportContext, rows: PreparedRow[]): Promise<CheckResult[]> {
  const ev = await eventOf(c, c.context);
  groupFamilies(rows, 'check', null);
  const families = new Map<string, { n: number; people: number; head: string | null }>();
  for (const r of [...rows].sort((a, b) => a.row_no - b.row_no)) {
    const f = families.get(r.group_key!) ?? { n: families.size + 1, people: 0, head: null };
    f.people++;
    if (r.role === 'head' && !f.head) f.head = nameOf(r.values);
    families.set(r.group_key!, f);
  }
  const listed = await c.memo('listed', async () => {
    const people = await c.tx.repo(C.evacueeRecords).project({ where: { event_id: ev.id } }, ['person_key', 'suffix']);
    return new Set(people.map((x) => personOf(x.person_key, x.suffix)));
  });
  const inFile = new Map<string, number>();
  // The family's first row: when it needs fixing, the rest of the family is held (as the import does).
  const anchors = new Map<string, PreparedRow>();
  for (const r of [...rows].sort((a, b) => a.row_no - b.row_no)) if (!anchors.has(r.group_key!)) anchors.set(r.group_key!, r);
  const out: CheckResult[] = [];
  for (const r of rows) {
    const f = families.get(r.group_key!)!;
    const where = `Family ${f.n} (${f.people} ${f.people === 1 ? 'person' : 'people'}${f.head ? `, head ${f.head}` : ', no head named'})`;
    if (r.errors.length) {
      out.push({ row_no: r.row_no, outcome: 'error', messages: r.errors });
      continue;
    }
    const anchor = anchors.get(r.group_key!)!;
    if (anchor !== r && anchor.errors.length) {
      out.push({ row_no: r.row_no, outcome: 'error', messages: [heldFor(anchor)] });
      continue;
    }
    const key = whoIs(r.values);
    if (listed.has(key)) {
      out.push({
        row_no: r.row_no,
        outcome: 'duplicate',
        messages: [`${nameOf(r.values)} (${describe(r.values)}) is already listed for ${ev.name}.`],
      });
      continue;
    }
    const prior = inFile.get(key);
    if (prior !== undefined) {
      const same = str(r.values, 'birthdate')
        ? `The same person as row ${prior} of this file.`
        : `Same name as row ${prior} and no date of birth on either. If they are two people, add their dates of birth and check again.`;
      out.push({ row_no: r.row_no, outcome: 'duplicate', messages: [same] });
      continue;
    }
    inFile.set(key, r.row_no);
    const role = r.role === 'head' ? 'head' : 'member';
    const matches = await registryMatches(
      c,
      str(r.values, 'first_name') ?? '',
      str(r.values, 'last_name') ?? '',
      str(r.values, 'birthdate'),
      str(r.values, 'middle_name'),
    );
    if (matches.length === 1)
      out.push({
        row_no: r.row_no,
        outcome: 'linked',
        messages: [`${where}: ${role}. Same person as ${matches[0]!.name} (${matches[0]!.detail}) in the registry.`],
      });
    else
      out.push({
        row_no: r.row_no,
        outcome: 'ok',
        messages: [
          `${where}: ${role}.${matches.length > 1 ? ` ${matches.length} registry people share this name and date of birth, so it is not linked.` : ''}`,
        ],
        ...(matches.length > 1
          ? { candidates: matches.slice(0, 5).map((m): Candidate => ({ id: m.id, name: m.name, detail: m.detail })) }
          : {}),
      });
  }
  return out;
}

async function plan(c: ImportContext, imp: ImportJobRow, rows: PreparedRow[]): Promise<PreparedRow[]> {
  const sorted = [...rows].sort((a, b) => a.row_no - b.row_no);
  if (!sorted.length) return sorted;
  // The family the batch's first row continues: the one of the import's last row before it.
  const earlier = (await c.tx.repo(C.importRows).find({ where: { import_id: imp.id } }))
    .filter((x) => x.row_no < sorted[0]!.row_no && x.group_key)
    .sort((a, b) => b.row_no - a.row_no)[0];
  const col = imp.mapping.fields['family_no'];
  const no = earlier && col !== null && col !== undefined ? (earlier.values[col] ?? '').trim() || null : null;
  groupFamilies(sorted, imp.id, earlier ? { key: earlier.group_key!, no } : null);
  // A family whose people are already listed in one family of an earlier import joins it (no second family).
  const ev = await eventOf(c, imp.context ?? null);
  const families = new Map<string, PreparedRow[]>();
  for (const r of sorted) families.set(r.group_key!, [...(families.get(r.group_key!) ?? []), r]);
  for (const [key, people] of families) {
    if (!key.startsWith(imp.id + ':')) continue;
    const read = people.filter((r) => !r.errors.length).map((r) => r.values);
    if (!read.length) continue;
    const who = new Set(read.map(whoIs));
    const namesakes = await c.tx.repo(C.evacueeRecords).find({ where: { event_id: ev.id }, in: { person_key: read.map(keyOf) } });
    const listed = namesakes.filter((x) => x.import_id !== imp.id && who.has(personOf(x.person_key, x.suffix)));
    const joined = new Set(listed.map((x) => x.family_key));
    if (joined.size === 1) for (const r of people) r.group_key = [...joined][0]!;
  }
  return sorted;
}

async function write(c: ImportContext, imp: ImportJobRow, r: PreparedRow): Promise<WriteResult> {
  if (r.errors.length) throw new RowProblem(r.errors.join(' '));
  const ev = await eventOf(c, imp.context ?? null);
  const familyKey = r.group_key ?? `${imp.id}:${r.row_no}`;
  // All or nothing: the family's first row in this import (sent before this one) must not have failed.
  const anchor = (await c.tx.repo(C.importRows).find({ where: { import_id: imp.id, group_key: familyKey } }))
    .filter((x) => x.row_no < r.row_no)
    .sort((a, b) => a.row_no - b.row_no)[0];
  if (anchor?.outcome === 'failed') throw new RowProblem(heldFor(anchor));
  const v = r.values;
  const first = str(v, 'first_name')!,
    last = str(v, 'last_name')!,
    birthdate = str(v, 'birthdate');
  const key = evacueeKey(first, last, birthdate);
  const repo = c.tx.repo(C.evacueeRecords);
  const who = whoIs(v);
  const dup = (await repo.find({ where: { event_id: ev.id, person_key: key } })).find((x) => personOf(x.person_key, x.suffix) === who);
  if (dup)
    return {
      outcome: 'duplicate',
      record_id: dup.id,
      record_ref: null,
      message: `${nameOf(v)} (${describe(v)}) is already listed for ${ev.name}.`,
      created: [],
    };
  const family = await repo.find({ where: { event_id: ev.id, family_key: familyKey } });
  const earlierImport = !familyKey.startsWith(imp.id + ':');
  const centre =
    str(v, 'centre') ??
    family.filter((x) => x.centre && (earlierImport || x.import_id === imp.id)).sort((a, b) => b.file_row - a.file_row)[0]?.centre ??
    '';
  // Joining a family an earlier import listed with no centre (its head's row had failed): the family's centre is this one.
  if (earlierImport && centre)
    for (const x of family.filter((y) => !y.centre && y.import_id !== imp.id)) await repo.update(x.id, { centre }, x.version);
  const matches = await registryMatches(c, first, last, birthdate, str(v, 'middle_name'));
  const link = matches.length === 1 ? { kind: matches[0]!.kind, id: matches[0]!.id } : null;
  const sex = str(v, 'sex') as EvacueeRecordRow['sex'];
  const saved = await repo.insert({
    event_id: ev.id,
    import_id: imp.id,
    file_row: r.row_no,
    centre,
    family_key: familyKey,
    is_head: r.role === 'head',
    last_name: last,
    first_name: first,
    middle_name: str(v, 'middle_name'),
    suffix: str(v, 'suffix'),
    relationship: str(v, 'relationship'),
    birthdate,
    sex,
    place_of_birth: str(v, 'place_of_birth'),
    civil_status: str(v, 'civil_status'),
    education: str(v, 'education'),
    occupation: str(v, 'occupation'),
    // A mobile number typed in a plain Excel cell loses its first 0 (26 Dec 2026): it is put back; anything else stays as typed.
    contact: normalizeMobile(str(v, 'contact') ?? '') ?? str(v, 'contact'),
    address: str(v, 'address'),
    pregnant: flag(v, 'pregnant'),
    lactating: flag(v, 'lactating'),
    pwd: flag(v, 'pwd', 'pwd_female'),
    solo_parent: flag(v, 'solo_parent', 'solo_parent_female'),
    four_ps: flag(v, 'four_ps'),
    person_key: key,
    person_link: link,
  });
  return {
    outcome: link ? 'linked' : 'created',
    record_id: saved.id,
    record_ref: null,
    message: `Listed for ${ev.name}${centre ? ` at ${centre}` : ''} (${saved.is_head ? 'family head' : 'family member'})${earlierImport ? '; joins the family already listed from an earlier import' : ''}${link ? `; same person as ${matches[0]!.name} in the registry` : ''}.`,
    created: [{ collection: 'evacuee_records', id: saved.id, version: saved.version }],
  };
}

async function undo(c: ImportContext, _imp: ImportJobRow, rows: ImportRowRow[]): Promise<Array<{ row_no: number; reason: string }>> {
  for (const r of rows) {
    const ref = r.created.find((x) => x.collection === 'evacuee_records');
    const rec = ref ? await c.tx.repo(C.evacueeRecords).get(ref.id) : null;
    if (rec) await c.tx.repo(C.evacueeRecords).delete(rec.id);
  }
  return [];
}

export const evacueesImport: ImportHandler = {
  kind: 'evacuees',
  label: 'Past evacuee lists',
  tab: SAKUNA_TAB,
  sub: SAKUNA_SUB,
  action: IMPORT_RECORDS,
  allowed: canImportSakuna,
  fields,
  // The template is the LGU form itself; these are never written (templateFile).
  examples: [],
  notes: [],
  templateFile: () => ({ bytes: templateBytes(), filename: templateFileName('pre-disaster-profile', 'xlsx') }),
  // The form's numbered rows below the last family (formulas, "Please choose") are blank lines, not nameless people.
  numberedForm: true,
  checkContext,
  check,
  plan,
  write,
  undo,
};
