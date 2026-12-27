/**
 * Historical imports (Kim, 20 Nov 2026): kind `tulong_history`, the MSWDO's past assistance records (Tulong › Applications,
 * action Import past records), after the Esperanza project's request import, adapted to Milagros.
 *
 * Each row becomes a closed Tulong application with the file's own dates and status (Released, Rejected or Cancelled),
 * source Imported, and what the file said kept beside it. A release also gets its payout (with the amount, when the file
 * has one), so budgets, payouts and reports include it. It counts as past help for the once-a-year / once-ever rules,
 * but takes no slot in a programme's current window, and is left out of processing-time figures.
 *
 * The resident: linked when exactly one resident is a confident match (same name and birthdate; or, with no birthdate,
 * the only person of that name in the barangay); several → staff choose (`choice.link_to`); none → saved with the name
 * in the file and linked later (by staff, or by itself when a matching resident record is created).
 * Duplicates: the same programme and reference number, or the same programme, day and person.
 */
import {
  C,
  type BarangayRow,
  type ImportJobRow,
  type ImportRowRow,
  type RequestRow,
  type ResidentAccountRow,
  type ServiceRow,
} from '../../data/collections.ts';
import { manilaDate } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { can, canAny, canOpenSub, inScope } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import type { ServiceDefinition } from '../catalog/portal/service-def.ts';
import { definitionAt } from '../catalog/service.ts';
import { fullName } from '../../lib/format-name.ts';
import { partsFullName, splitFullName, type FieldDef, type Normalized } from './fields.ts';
import {
  RowProblem,
  type Candidate,
  type CheckResult,
  type Choice,
  type ImportContext,
  type ImportHandler,
  type PreparedRow,
  type WriteResult,
} from './kinds.ts';
import { accountMatchKey, accountParts, matchKey, namesAgree, namesakesIn, type NameParts } from './link.ts';
import { barangayAliases } from './residents.ts';
import { formatDate } from '../../lib/format-date.ts';
import { formatPesoAmount } from '../../lib/format-money.ts';

const TAB = 'tulong',
  SUB = 'Applications',
  ACTION = 'Import past records';
const STATUSES = ['Released', 'Rejected', 'Cancelled'] as const;

interface Programme {
  svc: ServiceRow;
  def: ServiceDefinition;
  version: number;
}
async function programmes(tx: RepositoryFactory): Promise<Programme[]> {
  const out: Programme[] = [];
  for (const svc of (await tx.repo(C.services).all({ kind: 'tulong' })).sort((a, b) => a.item.localeCompare(b.item))) {
    const version = svc.published_version ?? svc.draft_version;
    if (version !== null) out.push({ svc, def: await definitionAt(tx, svc.key, version), version });
  }
  return out;
}
/** "Medical AICS" also reads as "medical", "medical assistance", "AICS medical", its key and its published name. */
function programmeAliases(list: readonly Programme[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { svc, def } of list) {
    const bare = svc.item.replace(/\baics\b/i, '').trim();
    for (const a of [svc.key, svc.key.replace(/^tulong_/, ''), def.name, bare, `${bare} assistance`, `aics ${bare}`, `${bare} aics`])
      if (a) out[a] = svc.item;
  }
  return out;
}

async function barangays(tx: RepositoryFactory): Promise<BarangayRow[]> {
  return (await tx.repo(C.barangays).all()).sort((a, b) => a.name.localeCompare(b.name));
}

async function fields(tx: RepositoryFactory): Promise<FieldDef[]> {
  const list = await programmes(tx);
  const brgys = await barangays(tx);
  return [
    {
      key: 'name',
      label: 'Full name',
      required: false,
      kind: 'text',
      max: 160,
      headers: [
        'name',
        'pangalan',
        'beneficiary',
        'beneficiary name',
        'name of beneficiary',
        'client',
        'client name',
        'claimant',
        'recipient',
        'applicant',
        'applicant name',
      ],
      hint: 'The person helped: “Dela Cruz, Juan M.” or “Juan M. Dela Cruz”. Or use the three name columns below instead.',
    },
    {
      key: 'last_name',
      label: 'Last name',
      required: false,
      kind: 'text',
      max: 80,
      headers: ['surname', 'family name', 'apelyido', 'lastname'],
      hint: 'Instead of Full name.',
    },
    {
      key: 'first_name',
      label: 'First name',
      required: false,
      kind: 'text',
      max: 80,
      headers: ['given name', 'firstname', 'unang pangalan'],
      hint: 'Instead of Full name.',
    },
    {
      key: 'middle_name',
      label: 'Middle name',
      required: false,
      kind: 'text',
      max: 80,
      headers: ['middlename', 'middle initial', 'mi'],
      hint: 'Optional.',
    },
    {
      // Standards batch 2: a suffix wherever a resident's name is entered, as the citizen registry import has.
      key: 'suffix',
      label: 'Suffix',
      required: false,
      kind: 'text',
      max: 10,
      headers: ['name extension', 'extension'],
      exactHeaders: ['ext', 'jr sr'],
      hint: 'Jr., Sr., III … Optional, with the name columns.',
    },
    {
      key: 'birthdate',
      label: 'Date of birth',
      required: false,
      kind: 'date',
      past: true,
      headers: ['birthdate', 'birthday', 'birth date', 'dob', 'kaarawan'],
      hint: 'Optional; with it the record links to the right resident more surely.',
    },
    {
      key: 'barangay',
      label: 'Barangay',
      required: true,
      kind: 'enum',
      options: brgys.map((b) => b.name),
      aliases: barangayAliases(brgys),
      headers: ['brgy', 'address', 'barangay name'],
      hint: 'Required. One of the 27 barangays of Milagros.',
    },
    {
      key: 'service',
      label: 'Assistance type',
      required: true,
      kind: 'enum',
      options: list.map((p) => p.svc.item),
      aliases: programmeAliases(list),
      headers: [
        'type of assistance',
        'assistance',
        'program',
        'programme',
        'service',
        'uri ng tulong',
        'tulong',
        'kind of assistance',
        'nature of assistance',
        'category',
      ],
      hint: `Required. One of the Tulong programs: ${list.map((p) => p.svc.item).join(', ')}.`,
    },
    {
      key: 'date',
      label: 'Date released or decided',
      required: true,
      kind: 'date',
      past: true,
      headers: [
        'date released',
        'release date',
        'date of release',
        'date given',
        'date paid',
        'date decided',
        'date granted',
        'date received',
        'date',
        'petsa',
      ],
      hint: 'Required. The day the help was given (or the application was rejected or cancelled).',
    },
    {
      key: 'date_applied',
      label: 'Date applied',
      required: false,
      kind: 'date',
      past: true,
      headers: ['date filed', 'application date', 'date of application', 'date submitted', 'petsa ng aplikasyon'],
      hint: 'Optional. Blank: the same day as above.',
    },
    {
      key: 'status',
      label: 'Status',
      required: false,
      kind: 'enum',
      options: [...STATUSES],
      headers: ['remarks status', 'kalagayan', 'result', 'action taken'],
      aliases: {
        given: 'Released',
        paid: 'Released',
        claimed: 'Released',
        completed: 'Released',
        complete: 'Released',
        done: 'Released',
        served: 'Released',
        approved: 'Released',
        granted: 'Released',
        received: 'Released',
        ibinigay: 'Released',
        natanggap: 'Released',
        'approved and released': 'Released',
        denied: 'Rejected',
        disapproved: 'Rejected',
        declined: 'Rejected',
        'not approved': 'Rejected',
        tinanggihan: 'Rejected',
        'hindi naaprubahan': 'Rejected',
        canceled: 'Cancelled',
        withdrawn: 'Cancelled',
        void: 'Cancelled',
        kinansela: 'Cancelled',
      },
      hint: 'Released, Rejected or Cancelled (completed, paid, approved … count as Released). Blank: Released.',
    },
    {
      key: 'amount',
      label: 'Amount (₱)',
      required: false,
      kind: 'number',
      headers: ['amount', 'amount released', 'amount given', 'halaga', 'cash', 'total amount', 'php'],
      hint: 'Optional. Pesos given, for a release (1500 or 1,500.00).',
    },
    {
      key: 'reference_no',
      label: 'Reference no.',
      required: false,
      kind: 'text',
      max: 60,
      headers: [
        'reference number',
        'voucher no',
        'voucher number',
        'control no',
        'control number',
        'dv no',
        'check no',
        'ref no',
        'reference',
        'voucher',
        'control',
      ],
      hint: 'Optional. The voucher or control number; a second row with the same number for the same program is skipped.',
    },
    {
      key: 'remarks',
      label: 'Remarks',
      required: false,
      kind: 'text',
      max: 500,
      headers: ['notes', 'note', 'purpose', 'details', 'tala'],
      hint: 'Optional.',
    },
  ];
}

const str = (v: Normalized, k: string) => (typeof v[k] === 'string' ? (v[k] as string) : null);
const dayOf = (r: RequestRow) => manilaDate(new Date(r.closed_at ?? r.submitted_at));
/** A Manila date as the stored instant (08:00 Manila, so it never crosses a day). */
const instant = (day: string) => `${day}T00:00:00.000Z`;

interface Evaluated {
  problems: string[];
  programme: Programme | null;
  barangay: BarangayRow | null;
  name: string;
  key: string;
  parts: NameParts | null;
  birthdate: string | null;
  status: (typeof STATUSES)[number];
  date: string;
  applied: string;
  amount: number | null;
  reference: string | null;
  remarks: string | null;
}

function evaluate(c: ImportContext, r: PreparedRow, list: readonly Programme[], brgys: readonly BarangayRow[]): Evaluated {
  const v = r.values;
  const problems = [...r.errors];
  const full = str(v, 'name');
  const parts =
    str(v, 'last_name') && str(v, 'first_name')
      ? { first: str(v, 'first_name')!, middle: str(v, 'middle_name'), last: str(v, 'last_name')!, suffix: str(v, 'suffix') }
      : full
        ? splitFullName(full)
        : null;
  if (!parts || !parts.first || !parts.last)
    problems.push(full ? `Full name “${full}” needs a first and a last name.` : 'Full name (or Last name and First name) is missing.');
  const programme = list.find((p) => p.svc.item === v['service']) ?? null;
  if (programme && !can(c.staff.person, TAB, programme.svc.item, ACTION)) problems.push(`You cannot import ${programme.svc.item} records.`);
  const barangay = brgys.find((b) => b.name === v['barangay']) ?? null;
  if (barangay && !inScope(c.staff.person, TAB, barangay.name)) problems.push(`Barangay ${barangay.name} is outside your barangays.`);
  const status = (str(v, 'status') ?? 'Released') as Evaluated['status'];
  const date = str(v, 'date') ?? '';
  const applied = str(v, 'date_applied') ?? date;
  if (date && applied > date)
    problems.push(`Date applied ${formatDate(applied)} is after the date released or decided (${formatDate(date)}).`);
  const written = typeof v['amount'] === 'number' ? v['amount'] : null;
  // Like Esperanza: logbooks often keep the amount asked for on a denied or cancelled row. It is not money paid, so it is
  // kept as a note in the remarks and never counted; only a release carries an amount.
  const amount = status === 'Released' ? written : null;
  if (amount === 0) problems.push('The amount is zero. Leave it blank if no cash was given.');
  const amountNote =
    written !== null && status !== 'Released'
      ? `Amount in the file: ${formatPesoAmount(written)} (not paid: ${status.toLowerCase()}).`
      : null;
  return {
    problems,
    programme,
    barangay,
    name: parts ? partsFullName(parts) : (full ?? ''),
    key: parts ? matchKey(parts.first, parts.last) : '',
    parts: parts ? { first: parts.first, middle: parts.middle, last: parts.last } : null,
    birthdate: str(v, 'birthdate'),
    status,
    date,
    applied,
    amount,
    reference: str(v, 'reference_no'),
    remarks: [str(v, 'remarks'), amountNote].filter(Boolean).join(' ') || null,
  };
}

/** The programme's records (live and imported), read once per request and kept up to date as rows are saved. */
const recordsOf = (c: ImportContext, key: string) =>
  c.memo(`requests:${key}`, () => c.tx.repo(C.requests).find({ where: { service_key: key } }));

function duplicateOf(rows: readonly RequestRow[], e: Evaluated, account: ResidentAccountRow | null): RequestRow | null {
  const ref = e.reference?.toLowerCase();
  return (
    rows.find(
      (r) =>
        (ref && r.source_ref?.toLowerCase() === ref) ||
        (dayOf(r) === e.date &&
          ((account && r.applicant_account_id === account.id) || (r.imported?.name_key === e.key && r.barangay_id === e.barangay?.id))),
    ) ?? null
  );
}
const why = (d: RequestRow, e: Evaluated) =>
  e.reference && d.source_ref?.toLowerCase() === e.reference.toLowerCase()
    ? `Already recorded as ${d.reference_no} (same reference no. ${e.reference}).`
    : `Already recorded as ${d.reference_no} (same program, day and person).`;

/** Who the row is for: staff's choice, else exactly one confident match; `candidates` when several could be. */
async function resident(
  c: ImportContext,
  e: Evaluated,
  choice: Choice | null,
): Promise<{ account: ResidentAccountRow | null; candidates: ResidentAccountRow[]; chosen: boolean }> {
  if (choice?.link_to === 'none') return { account: null, candidates: [], chosen: true };
  if (choice?.link_to) {
    const a = await c.tx.repo(C.residentAccounts).get(choice.link_to);
    if (!a) throw new RowProblem('The resident chosen for this row is not in the registry.');
    return { account: a, candidates: [], chosen: true };
  }
  if (!e.barangay || !e.key) return { account: null, candidates: [], chosen: false };
  const parts = e.parts!;
  const inBarangay = await c.memo(`names:${e.barangay.id}:${e.name}`, () => namesakesIn(c.tx, e.barangay!.id, parts));
  const exact = e.birthdate
    ? (await c.tx.repo(C.residentAccounts).find({ where: { birthdate: e.birthdate } })).filter(
        (a) => accountMatchKey(a) === e.key && namesAgree(parts, accountParts(a)),
      )
    : inBarangay;
  if (exact.length === 1) return { account: exact[0]!, candidates: [], chosen: false };
  return { account: null, candidates: exact.length ? exact : inBarangay, chosen: false };
}
const candidateOf = (a: ResidentAccountRow): Candidate => ({
  id: a.id,
  name: fullName(a),
  detail: [a.resident_no, a.barangay, a.birthdate ? `born ${formatDate(a.birthdate)}` : null, a.user_id ? null : 'imported record']
    .filter(Boolean)
    .join(' · '),
});

async function check(c: ImportContext, rows: PreparedRow[]): Promise<CheckResult[]> {
  const list = await c.memo('programmes', () => programmes(c.tx));
  const brgys = await c.memo('barangays', () => barangays(c.tx));
  const out: CheckResult[] = [];
  for (const r of rows) {
    const e = evaluate(c, r, list, brgys);
    if (e.problems.length) {
      out.push({ row_no: r.row_no, outcome: 'error', messages: e.problems });
      continue;
    }
    let who;
    try {
      who = await resident(c, e, r.choice);
    } catch (err) {
      if (!(err instanceof RowProblem)) throw err;
      out.push({ row_no: r.row_no, outcome: 'error', messages: [err.message] });
      continue;
    }
    const records = await recordsOf(c, e.programme!.svc.key);
    const dup = duplicateOf(records, e, who.account);
    if (dup) {
      out.push({ row_no: r.row_no, outcome: 'duplicate', messages: [why(dup, e)] });
      continue;
    }
    // Later rows of the same file see this one (the dry run's copy of the programme's records).
    records.push({
      reference_no: `row ${r.row_no}`,
      source_ref: e.reference,
      closed_at: instant(e.date),
      submitted_at: instant(e.applied),
      applicant_account_id: who.account?.id ?? null,
      barangay_id: e.barangay!.id,
      imported: { name_key: e.key },
    } as unknown as RequestRow);
    const what = `${e.status} ${formatDate(e.date)}${e.amount !== null ? `, ${formatPesoAmount(e.amount)}` : ''}`;
    if (who.account)
      out.push({ row_no: r.row_no, outcome: 'linked', messages: [`${what}. For ${fullName(who.account)} (${who.account.resident_no}).`] });
    else if (who.candidates.length)
      out.push({
        row_no: r.row_no,
        outcome: 'possible',
        messages: [`${what}. ${who.candidates.length} residents could be this person: choose one, or save it with the name only.`],
        candidates: who.candidates.slice(0, 5).map(candidateOf),
      });
    else
      out.push({
        row_no: r.row_no,
        outcome: 'ok',
        messages: [`${what}. No resident matches yet: saved with the name in the file and linked later.`],
      });
  }
  return out;
}

async function write(c: ImportContext, imp: ImportJobRow, r: PreparedRow): Promise<WriteResult> {
  const list = await c.memo('programmes', () => programmes(c.tx));
  const brgys = await c.memo('barangays', () => barangays(c.tx));
  const e = evaluate(c, r, list, brgys);
  if (e.problems.length) throw new RowProblem(e.problems.join(' '));
  const who = await resident(c, e, r.choice);
  const records = await recordsOf(c, e.programme!.svc.key);
  const dup = duplicateOf(records, e, who.account);
  if (dup) return { outcome: 'duplicate', record_id: dup.id, record_ref: dup.reference_no, message: why(dup, e), created: [] };
  const { svc, def, version } = e.programme!;
  const brgy = e.barangay!;
  const account = who.account;
  const by = c.staff.actor.name;
  const note = `Imported past record (${imp.ref}, row ${r.row_no}${e.reference ? `, reference no. ${e.reference}` : ''}).`;
  const closedAt = instant(e.date);
  const row = await c.tx.repo(C.requests).insert({
    client_uuid: null,
    reference_no: `${imp.ref}-${r.row_no}`,
    kind: 'tulong',
    service_key: svc.key,
    service_version: version,
    item: svc.item,
    type_name: def.name,
    office: def.office,
    handled_by: def.handledBy,
    barangay: brgy.name,
    barangay_id: brgy.id,
    applicant_user_id: account?.user_id ?? null,
    applicant_account_id: account?.id ?? null,
    applicant_name: account ? fullName(account) : e.name,
    purpose: e.remarks ?? '',
    form_fields: {},
    status: e.status,
    status_history: [
      { status: 'Submitted', at: instant(e.applied), remarks: note, actor: `Imported by ${by}`, by_user_id: c.staff.user.id, kind: 'step' },
      { status: e.status, at: closedAt, remarks: e.remarks, actor: `Imported by ${by}`, by_user_id: c.staff.user.id, kind: 'step' },
    ],
    attachments: [],
    flagged_requirements: [],
    received_requirements: [],
    citizen_remarks: null,
    admin_remarks: e.remarks,
    rejection_guidance: null,
    expected_days: def.days,
    requires_payment: false,
    fee: def.fee,
    payment_method: null,
    receipt: null,
    appeal: null,
    release: null,
    submitted_at: instant(e.applied),
    closed_at: closedAt,
    rejected_at: e.status === 'Rejected' ? closedAt : null,
    claimed_by_user_id: null,
    claimed_by_name: null,
    source: 'Imported',
    encoded_by_user_id: c.staff.user.id,
    fee_assessed: false,
    import_id: imp.id,
    source_ref: e.reference,
    imported: {
      import_ref: imp.ref,
      filename: imp.filename,
      file_row: r.row_no,
      name_in_file: e.name,
      name_key: e.key,
      birthdate: e.birthdate,
      barangay: brgy.name,
      reference: e.reference,
      remarks: e.remarks,
      amount_centavos: e.amount === null ? null : Math.round(e.amount * 100),
    },
    link_key: account ? null : e.key,
  });
  records.push(row);
  const created = [{ collection: 'requests', id: row.id, version: row.version }];
  if (e.status === 'Released') {
    const p = await c.tx.repo(C.tulongPayouts).insert({
      request_id: row.id,
      request_ref: row.reference_no,
      service_key: svc.key,
      item: svc.item,
      barangay: brgy.name,
      barangay_id: brgy.id,
      account_id: account?.id ?? null,
      user_id: account?.user_id ?? null,
      form: e.amount !== null ? 'Cash' : def.assistance.form,
      amount_centavos: e.amount === null ? null : Math.round(e.amount * 100),
      description: e.remarks,
      released_to: account ? fullName(account) : e.name,
      method: null,
      by: `Imported by ${by}`,
      by_user_id: c.staff.user.id,
      paid_at: closedAt,
    });
    created.push({ collection: 'tulong_payouts', id: p.id, version: p.version });
  }
  const whom = account
    ? `for ${fullName(account)} (${account.resident_no})`
    : who.candidates.length
      ? `with the name only (${who.candidates.length} residents could be this person; link it later)`
      : 'with the name only (no resident matches yet)';
  return {
    outcome: account ? 'linked' : 'created',
    record_id: row.id,
    record_ref: row.reference_no,
    message: `Saved as ${row.reference_no}, ${whom}.`,
    created,
  };
}

/** Undo: each past record (and its payout) still exactly as imported is removed; one linked or changed since is kept. */
async function undo(c: ImportContext, _imp: ImportJobRow, rows: ImportRowRow[]): Promise<Array<{ row_no: number; reason: string }>> {
  const kept: Array<{ row_no: number; reason: string }> = [];
  for (const r of rows) {
    const ref = r.created.find((x) => x.collection === 'requests');
    const req = ref ? await c.tx.repo(C.requests).get(ref.id) : null;
    if (!ref || !req) continue;
    if (req.version !== ref.version) {
      kept.push({ row_no: r.row_no, reason: 'The record was changed after the import (for example linked to a resident).' });
      continue;
    }
    const payout = await c.tx.repo(C.tulongPayouts).findOne({ request_id: req.id });
    if (payout) await c.tx.repo(C.tulongPayouts).delete(payout.id);
    await c.tx.repo(C.requests).delete(req.id);
  }
  return kept;
}

export const tulongHistoryImport: ImportHandler = {
  kind: 'tulong_history',
  label: 'Tulong past records',
  tab: TAB,
  sub: SUB,
  action: ACTION,
  allowed: (p) => canOpenSub(p, TAB, subSlug(SUB)) && canAny(p, TAB, ACTION),
  fields,
  examples: [
    [
      'Sample, Rosa L.',
      '',
      '',
      '',
      '',
      '1960-04-12',
      'Tawad',
      'Medical AICS',
      '2024-03-15',
      '2024-03-08',
      'Released',
      '2,500.00',
      'DV-2024-0001',
      'Hospital bill',
    ],
    ['', 'Sample', 'Ben', 'L', '', '', 'Tawad', 'Burial AICS', '2024-06-02', '', 'Rejected', '', 'CN-2024-0002', 'Incomplete papers'],
  ],
  notes: [
    'One row per assistance given (or application rejected or cancelled), with the day it happened.',
    'Each row is saved as a closed Tulong application with its own dates and status; a release also adds its payout.',
    'A row is linked to a resident when exactly one resident matches (same name and date of birth). If several could match, you choose; if none, it is saved with the name and linked later.',
    'A row with the same program and reference number, or the same program, day and person, as a record already saved is skipped.',
    'Column names may differ from this template: you match them when you upload the file.',
  ],
  check,
  write,
  undo,
  plan: async (_c, _imp, rows) => rows,
};
