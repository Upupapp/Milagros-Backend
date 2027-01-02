import type { FastifyRequest } from 'fastify';
import { C, type ResidentIdRow } from '../../data/collections.ts';
import { NOT_STATED, notStatedLine } from '../../lib/display-words.ts';
import { AppError } from '../../lib/errors.ts';
import { DAY_MS, manilaDate, manilaDays } from '../../lib/time.ts';
import { canOpenSub, canOpenTab, inScope, type Person } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { requireStaff } from '../access/service.ts';
import type { DataStore, RepositoryFactory } from '../../ports/repository.ts';
import type { Clock } from '../../ports/clock.ts';
import {
  ANALYTICS_BOUND,
  ANALYTICS_LIMIT,
  available,
  compareHead,
  comparedBlock,
  denied,
  guarded,
  previousRange,
  rangeOf,
  testData,
  type Compared,
  type Range,
  type SourceBlock,
} from './envelope.ts';
import { resolveBarangay, spread, trendOf } from './service-analytics.ts';
import { combineTables, suppressTable, type SuppressedTable } from './suppress.ts';
import { hoursBetween, residentSummary } from './summary.ts';
import { canExportOverview } from './policy.ts';
import { SERIES_MIN_N, dayOf, endOfDay, medianPerDay, perDay, shiftDay, type Spark } from './series.ts';
import { tooManyRecords } from '../../lib/row-limits.ts';
import { householdsOnPaper, SECTOR_FIELDS, sectorMembers, type Sector } from '../registry/people.ts';
import { OPEN_HOMES } from '../residents/households.ts';

/**
 * DB-30 (API-DASHBOARDS §3): registered residents, verification, the sign-up funnel, Digital IDs (issued and claimed),
 * how people were registered and age × sex with small-cell suppression. Counts only: no census or population figure
 * anywhere (Q-52). Figures recorded only from a date (Q-53) say since when, and older records count as "not recorded".
 * Every filter is applied in the query before any bound (QA1-04, QA1-10); a bound that is reached is never a figure.
 */
const DEFAULT_DAYS = 30;
/** When the dashboard started recording Digital ID claims and the staff registration channel (Q-53). */
export const RECORDING_SETTING = 'dashboards_recording_since';
export async function ensureRecordingSince(store: DataStore, clock: Clock) {
  await store.run(async (tx) => {
    if (await tx.repo(C.systemSettings).findOne({ key: RECORDING_SETTING })) return;
    const now = clock.now().toISOString();
    await tx.repo(C.systemSettings).insert({ key: RECORDING_SETTING, value: { id_claimed: now, registration_channel: now } });
  });
}
async function recordingSince(tx: RepositoryFactory) {
  const v = (await tx.repo(C.systemSettings).findOne({ key: RECORDING_SETTING }))?.value as
    { id_claimed?: string; registration_channel?: string } | undefined;
  return { id_claimed: v?.id_claimed ?? null, registration_channel: v?.registration_channel ?? null };
}

/** Q-53: the first successful fetch of the resident's own Active Digital ID, recorded once (inside that read's unit). */
export async function recordIdClaim(tx: RepositoryFactory, row: Pick<ResidentIdRow, 'id' | 'account_id' | 'barangay'>, at: string) {
  if (await tx.repo(C.residentIdClaims).findOne({ account_id: row.account_id })) return;
  await tx.repo(C.residentIdClaims).insert({ account_id: row.account_id, resident_id: row.id, barangay: row.barangay, claimed_at: at });
}

const day = (iso: string) => manilaDate(new Date(iso));
const inRange = (iso: string | null | undefined, r: Range) => !!iso && day(iso) >= r.from && day(iso) <= r.to;
const tooMany = (what: string) =>
  tooManyRecords(ANALYTICS_LIMIT, what, {
    legacy: ANALYTICS_BOUND,
    message: `Too many ${what} to count here; narrow the range or filters`,
  });
const PENDING = ['Pending Review', 'Resubmitted'] as const;

/** The barangays a person sees in a tab, after the barangay filter; pushed into every query. */
interface Scope {
  person: Person;
  barangay: string | undefined;
  names: string[];
  /** The sector filter (owner, 7 Dec 2026); null for every resident. */
  sector: Sector | null;
  /** Who is in the sector within `names`, read once on first use (inside a block's gate, so a bound is that block's). */
  inSector: () => Promise<SectorSet>;
}
async function scopeOf(tx: RepositoryFactory, p: Person, tab: string, barangay: string | undefined) {
  const all = (await tx.repo(C.barangays).find({})).map((b) => b.name).sort();
  return all.filter((n) => inScope(p, tab, n) && (!barangay || n === barangay));
}
const within = (s: Scope) => ({ barangay: s.names });

/**
 * Sectors filter (owner, 7 Dec 2026): the resident accounts, household members and households in the sector, within the
 * barangays in scope, by the registry's rule (registry/people.ts `sectorMembers`: the record's flags, and senior also by
 * age 60+ today, for living people who have not moved out; a household is in the sector when its head or any member is).
 */
interface SectorSet {
  accounts: string[];
  members: string[];
  households: string[];
}
async function sectorSet(tx: RepositoryFactory, names: string[], sector: Sector, today: string): Promise<SectorSet> {
  const accounts = names.length
    ? await tx.repo(C.residentAccounts).project({ in: { barangay: names } as never, limit: ANALYTICS_LIMIT + 1 }, ['id', 'birthdate'])
    : [];
  if (accounts.length > ANALYTICS_LIMIT) throw tooMany('residents');
  const records = accounts.length
    ? await tx
        .repo(C.individuals)
        .project({ in: { account_id: accounts.map((a) => a.id) }, limit: ANALYTICS_LIMIT + 1 }, ['account_id', ...SECTOR_FIELDS])
    : [];
  const open = names.length
    ? await tx
        .repo(C.households)
        .project({ in: { barangay: names, ...OPEN_HOMES } as never, limit: ANALYTICS_LIMIT + 1 }, ['id', 'owner_account_id'])
    : [];
  if (open.length > ANALYTICS_LIMIT) throw tooMany('households');
  const onPaper = await householdsOnPaper(tx);
  const homes = open.filter((h) => !onPaper.has(h.id));
  const members = homes.length
    ? await tx
        .repo(C.familyMembers)
        .project({ in: { household_id: homes.map((h) => h.id) }, limit: ANALYTICS_LIMIT + 1 }, [
          'id',
          'household_id',
          'linked_account_id',
          ...SECTOR_FIELDS,
        ])
    : [];
  if (members.length > ANALYTICS_LIMIT) throw tooMany('household members');
  const x = sectorMembers(sector, today, accounts, records, homes, members);
  return { accounts: [...x.accounts], members: x.members, households: [...x.households] };
}
/** The sector as IN filters for each kind of row (none without a sector), pushed into the query like the barangays. */
async function sectorIn(s: Scope) {
  if (!s.sector) return { id: {}, account_id: {}, household: {}, member: {} };
  const x = await s.inSector();
  return { id: { id: x.accounts }, account_id: { account_id: x.accounts }, household: { id: x.households }, member: { id: x.members } };
}

async function registrations(tx: RepositoryFactory, s: Scope, range: Range) {
  const k = await sectorIn(s);
  const counts = await tx.repo(C.residentAccounts).countBy('barangay', { in: { ...within(s), ...k.id } as never });
  const created = await tx.repo(C.residentAccounts).project(
    {
      in: { ...within(s), ...k.id } as never,
      range: { field: 'created_at', ...manilaDays(range.from, range.to) },
      limit: ANALYTICS_LIMIT + 1,
    },
    ['created_at'],
  );
  if (created.length > ANALYTICS_LIMIT) throw tooMany('new resident accounts');
  const ids = new Map((await tx.repo(C.barangays).find({})).map((b) => [b.name, b.id]));
  return {
    registered: Object.values(counts).reduce((a, b) => a + b, 0),
    registered_in_range: created.length,
    by_week: trendOf(
      range,
      created.map((a) => a.created_at),
      'week',
    ),
    by_barangay: s.names.map((name) => ({ barangay_id: ids.get(name)!, barangay: name, registered: counts[name] ?? 0 })),
    note: 'counts_only_no_population' as const,
  };
}

/** Staff-entered people are members of households in scope; read in the query, never filtered afterwards. */
async function householdIds(tx: RepositoryFactory, s: Scope) {
  const k = await sectorIn(s);
  const open = { ...within(s), ...k.household, ...OPEN_HOMES };
  const rows = await tx.repo(C.households).project({ in: open as never, limit: ANALYTICS_LIMIT + 1 }, ['id']);
  if (rows.length > ANALYTICS_LIMIT) throw tooMany('households');
  return rows.map((h) => h.id);
}

/** How people came to be on record: resident accounts are self-registered in the app; staff enter household members (Q-53, Q-60). */
async function channels(tx: RepositoryFactory, s: Scope, range: Range) {
  const k = await sectorIn(s);
  const accountTotal = Object.values(
    await tx.repo(C.residentAccounts).countBy('barangay', { in: { ...within(s), ...k.id } as never }),
  ).reduce((a, b) => a + b, 0);
  const since = (await recordingSince(tx)).registration_channel;
  // QA3-B08: past the bound only the staff-entered split is unknown (null, with its reason); the account count stays.
  let split: { walk_in: number | null; outreach: number | null; not_recorded: number | null } = {
    walk_in: null,
    outreach: null,
    not_recorded: null,
  };
  let inRangeSplit: { walk_in: number | null; outreach: number | null; not_recorded: number | null } = {
    walk_in: null,
    outreach: null,
    not_recorded: null,
  };
  let reason: 'ANALYTICS_LOCAL_LIMIT' | null = null;
  try {
    const ids = await householdIds(tx, s);
    const members = ids.length
      ? await tx.repo(C.familyMembers).project(
          {
            where: { source: 'Admin Portal', linked_account_id: null },
            in: { household_id: ids, ...k.member },
            limit: ANALYTICS_LIMIT + 1,
          },
          ['registration_channel', 'created_at'],
        )
      : [];
    if (members.length > ANALYTICS_LIMIT) throw tooMany('household members');
    split = {
      walk_in: members.filter((m) => m.registration_channel === 'walk_in').length,
      outreach: members.filter((m) => m.registration_channel === 'outreach').length,
      not_recorded: members.filter((m) => !m.registration_channel).length,
    };
    const added = members.filter((m) => inRange(m.created_at, range));
    inRangeSplit = {
      walk_in: added.filter((m) => m.registration_channel === 'walk_in').length,
      outreach: added.filter((m) => m.registration_channel === 'outreach').length,
      not_recorded: added.filter((m) => !m.registration_channel).length,
    };
  } catch (e) {
    if (!(e instanceof AppError && e.code === 'ANALYTICS_LOCAL_LIMIT')) throw e;
    reason = 'ANALYTICS_LOCAL_LIMIT';
  }
  const createdInRange = (await tx.repo(C.residentAccounts).countBy('barangay', {
    in: { ...within(s), ...k.id } as never,
    range: { field: 'created_at', ...manilaDays(range.from, range.to) },
  })) as Record<string, number>;
  return {
    resident_accounts: { app: accountTotal, basis: 'every_account_is_self_registered_in_the_app' as const },
    staff_entered_people: { ...split, basis: 'household_members_added_by_staff_without_an_account' as const, reason },
    recorded_since: since,
    // UX-42: two kinds of record, never added together: resident accounts are "Registered residents"; household members
    // added by staff are people on record without an account. Show them as two labelled lists with no shared total.
    groups: [
      {
        key: 'resident_accounts' as const,
        label: 'Resident accounts · created in the app',
        rows: [{ channel: 'app' as const, count: accountTotal as number | null }],
        recorded_since: null as string | null,
      },
      {
        key: 'staff_entered_people' as const,
        label: 'Household members added by staff',
        rows: [
          { channel: 'walk_in' as const, count: split.walk_in },
          { channel: 'outreach' as const, count: split.outreach },
          { channel: 'not_recorded' as const, count: split.not_recorded },
        ],
        recorded_since: since,
      },
    ],
    not_summable: true as const,
    // GF-25: the same two kinds of record, added in the range (the board's "Added in this range" bar); never summed.
    added_in_range: [
      {
        group: 'resident_accounts' as const,
        channel: 'app' as const,
        count: Object.values(createdInRange).reduce((a, b) => a + b, 0) as number | null,
      },
      { group: 'staff_entered_people' as const, channel: 'walk_in' as const, count: inRangeSplit.walk_in },
      { group: 'staff_entered_people' as const, channel: 'outreach' as const, count: inRangeSplit.outreach },
      { group: 'staff_entered_people' as const, channel: 'not_recorded' as const, count: inRangeSplit.not_recorded },
    ],
  };
}

async function households(tx: RepositoryFactory, s: Scope) {
  // Under a sector: the households with at least one member (the head included) in it.
  const k = await sectorIn(s);
  // A household that was combined into another one (2 Jan 2027) is not counted beside it.
  const open = { ...within(s), ...k.household, ...OPEN_HOMES };
  const all = Object.values(await tx.repo(C.households).countBy('barangay', { in: open as never })).reduce((a, b) => a + b, 0);
  // Nor is the empty household of somebody who is listed in another one (under a sector, `sectorSet` has left it out already).
  const onPaper = s.sector ? [] : [...(await householdsOnPaper(tx)).values()].filter((h) => s.names.includes(h.barangay));
  const total = all - onPaper.length;
  let withMember: number | null = null,
    reason: string | null = null;
  try {
    const ids = await householdIds(tx, s);
    const linked = ids.length
      ? await tx
          .repo(C.familyMembers)
          .project({ in: { household_id: ids }, limit: ANALYTICS_LIMIT + 1 }, ['household_id', 'linked_account_id'])
      : [];
    if (linked.length > ANALYTICS_LIMIT) throw tooMany('household members');
    withMember = new Set(linked.filter((m) => m.linked_account_id).map((m) => m.household_id)).size;
  } catch (e) {
    if (!(e instanceof AppError && e.code === 'ANALYTICS_LOCAL_LIMIT')) throw e;
    reason = 'ANALYTICS_LOCAL_LIMIT';
  }
  return {
    households: total,
    with_another_member_on_the_app: withMember,
    with_another_member_reason: reason,
    note: 'every_household_is_headed_by_a_resident_account' as const,
  };
}

async function verification(req: FastifyRequest, tx: RepositoryFactory, s: Scope, range: Range) {
  const k = await sectorIn(s);
  const pending = await tx
    .repo(C.verificationSubmissions)
    .project({ in: { status: [...PENDING], ...within(s), ...k.account_id } as never, limit: ANALYTICS_LIMIT + 1 }, [
      'id',
      'account_id',
      'status',
      'submitted_at',
    ]);
  // A blocked or closed account is not waiting, as in the queue and the dashboard card (desk-X05, 25 Dec 2026).
  const blocked = new Set((await tx.repo(C.residentAccounts).project({ where: { blocked: true } }, ['id'])).map((a) => a.id));
  const open = pending.filter((x) => !blocked.has(x.account_id));
  const decided = await tx.repo(C.verificationSubmissions).project(
    {
      in: { status: ['Approved', 'Rejected', 'Revoked'], ...within(s), ...k.account_id } as never,
      range: { field: 'updated_at', ...manilaDays(range.from, null) },
      limit: ANALYTICS_LIMIT + 1,
    },
    ['status', 'submitted_at', 'decided_at'],
  );
  if (pending.length > ANALYTICS_LIMIT || decided.length > ANALYTICS_LIMIT) throw tooMany('verification submissions');
  const now = req.server.deps.clock.now().getTime();
  const waiting = open.map((x) => (now - Date.parse(x.submitted_at)) / DAY_MS);
  const band = (lo: number, hi: number) => waiting.filter((w) => w >= lo && w < hi).length;
  const inR = decided.filter((d) => inRange(d.decided_at, range));
  const approved = inR.filter((d) => d.status === 'Approved' || d.status === 'Revoked');
  const t = spread(approved.map((d) => (Date.parse(d.decided_at!) - Date.parse(d.submitted_at)) / DAY_MS));
  return {
    waiting: open.length,
    by_status: {
      'Pending Review': open.filter((x) => x.status === 'Pending Review').length,
      Resubmitted: open.filter((x) => x.status === 'Resubmitted').length,
    },
    oldest_waiting_days: waiting.length ? Math.round(Math.max(...waiting) * 10) / 10 : null,
    oldest_waiting_hours: waiting.length ? Math.max(...open.map((x) => hoursBetween(x.submitted_at, now))) : null,
    waiting_by_age: [
      { band: 'under_1_day', count: band(0, 1) },
      { band: '1_to_2_days', count: band(1, 3) },
      { band: '3_to_6_days', count: band(3, 7) },
      { band: '7_days_or_more', count: band(7, Infinity) },
    ],
    // GF-25 (interim until Kim answers Q-68): the board's bands by Manila calendar days since submission; they add up to waiting.
    waiting_by_day: (() => {
      const today = manilaDate(req.server.deps.clock.now());
      const age = (iso: string) => Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${day(iso)}T00:00:00Z`)) / DAY_MS);
      const ages = open.map((x) => age(x.submitted_at));
      return [
        { band: 'today' as const, count: ages.filter((a) => a <= 0).length },
        { band: '1_day' as const, count: ages.filter((a) => a === 1).length },
        { band: '2_days_or_more' as const, count: ages.filter((a) => a >= 2).length },
      ];
    })(),
    waiting_by_day_basis: 'days_since_submission' as const,
    verified_in_range: approved.length,
    rejected_in_range: inR.filter((d) => d.status === 'Rejected').length,
    time_to_verify: { basis: 'submitted_to_approved', n: t.n, median_days: t.median, p90_days: t.p90 },
  };
}

/** Digital ID figures read only where the person's Digital ID scope reaches (QA1-10). */
interface IdScope {
  names: string[];
  covers: boolean;
}
function idScopeOf(s: Scope): IdScope {
  const names = s.names.filter((n) => inScope(s.person, 'digital-id', n));
  return { names, covers: names.length === s.names.length };
}

/** The sign-up cohort of the range: account → submitted → verified → ID issued (→ claimed, recorded from its start date). */
async function funnel(tx: RepositoryFactory, s: Scope, range: Range, ids: boolean) {
  const k = await sectorIn(s);
  const cohort = await tx.repo(C.residentAccounts).project(
    {
      in: { ...within(s), ...k.id } as never,
      range: { field: 'created_at', ...manilaDays(range.from, range.to) },
      limit: ANALYTICS_LIMIT + 1,
    },
    ['id', 'status', 'barangay'],
  );
  if (cohort.length > ANALYTICS_LIMIT) throw tooMany('new resident accounts');
  const keys = cohort.map((a) => a.id);
  const subs = keys.length
    ? new Set((await tx.repo(C.verificationSubmissions).project({ in: { account_id: keys } }, ['account_id'])).map((x) => x.account_id))
    : new Set<string>();
  // The ID steps need the Digital ID page over every barangay of the cohort; a narrower Digital ID scope is not mixed in.
  const scope = idScopeOf(s);
  const idsOk = ids && scope.covers;
  const issued =
    idsOk && keys.length
      ? new Set((await tx.repo(C.residentIds).project({ in: { account_id: keys } }, ['account_id'])).map((x) => x.account_id))
      : new Set<string>();
  const claimed =
    idsOk && keys.length
      ? new Set((await tx.repo(C.residentIdClaims).project({ in: { account_id: keys } }, ['account_id'])).map((x) => x.account_id))
      : new Set<string>();
  const since = (await recordingSince(tx)).id_claimed;
  const idReason = !ids ? ('NO_ACCESS' as const) : !scope.covers ? ('DIGITAL_ID_SCOPE_NARROWER' as const) : null;
  return {
    basis: 'accounts_created_in_range' as const,
    signed_up: cohort.length,
    submitted_verification: cohort.filter((a) => subs.has(a.id)).length,
    verified: cohort.filter((a) => a.status === 'Approved').length,
    id_issued: idsOk ? cohort.filter((a) => issued.has(a.id)).length : null,
    id_issued_reason: idReason,
    id_claimed: idsOk && since ? cohort.filter((a) => claimed.has(a.id)).length : null,
    id_claimed_reason: idReason ?? (since ? null : ('NOT_RECORDED' as const)),
    id_claimed_recorded_since: since,
  };
}

/** Digital IDs in the person's Digital ID scope: issued by status, claimed since recording began, verified with no ID. */
async function digitalIds(req: FastifyRequest, tx: RepositoryFactory, s: Scope) {
  const scope = idScopeOf(s);
  const k = await sectorIn(s);
  const rows = scope.names.length
    ? await tx
        .repo(C.residentIds)
        .project({ in: { barangay: scope.names, ...k.account_id } as never, limit: ANALYTICS_LIMIT + 1 }, [
          'account_id',
          'status',
          'valid_until',
          'issued_at',
        ])
    : [];
  if (rows.length > ANALYTICS_LIMIT) throw tooMany('Resident IDs');
  const today = manilaDate(req.server.deps.clock.now());
  const status = (r: (typeof rows)[number]) => (r.status === 'Suspended' ? 'Suspended' : r.valid_until < today ? 'Expired' : 'Active');
  const claims = rows.length
    ? new Set(
        (await tx.repo(C.residentIdClaims).project({ in: { account_id: rows.map((r) => r.account_id) } }, ['account_id'])).map(
          (c) => c.account_id,
        ),
      )
    : new Set<string>();
  const since = (await recordingSince(tx)).id_claimed;
  const unclaimed = rows.filter((r) => !claims.has(r.account_id));
  const verified = scope.names.length
    ? await tx
        .repo(C.residentAccounts)
        .project({ where: { status: 'Approved' }, in: { barangay: scope.names, ...k.id } as never, limit: ANALYTICS_LIMIT + 1 }, ['id'])
    : [];
  const withId = new Set(rows.map((r) => r.account_id));
  const over = verified.length > ANALYTICS_LIMIT;
  return {
    scope: 'your_digital_id_and_residents_barangays' as const,
    issued: rows.length,
    by_status: {
      Active: rows.filter((r) => status(r) === 'Active').length,
      Suspended: rows.filter((r) => status(r) === 'Suspended').length,
      Expired: rows.filter((r) => status(r) === 'Expired').length,
    },
    claimed: since ? claims.size : null,
    // Issued before recording began and never fetched since: we cannot tell whether it was opened (Q-53). Never guessed.
    not_claimed: since ? unclaimed.filter((r) => r.issued_at >= since).length : null,
    not_recorded: since ? unclaimed.filter((r) => r.issued_at < since).length : rows.length,
    recorded_since: since,
    claimed_basis: 'first_successful_fetch_of_own_active_digital_id' as const,
    verified_without_id: over ? null : verified.filter((a) => !withId.has(a.id)).length,
    verified_without_id_reason: over ? ('ANALYTICS_LOCAL_LIMIT' as const) : null,
  };
}

const AGE_BANDS: Array<[string, number, number]> = [
  ['0-17', 0, 17],
  ['18-29', 18, 29],
  ['30-44', 30, 44],
  ['45-59', 45, 59],
  ['60+', 60, 200],
];
const AGE_ROWS = [...AGE_BANDS.map(([l]) => l), 'Not recorded'];
/**
 * 2 Jan 2027: people whose sex is not recorded yet and people who prefer not to say stand in one last column, as in the
 * registry's reports; `notStated` says who they are.
 */
const SEX_COLUMNS = ['Male', 'Female', NOT_STATED];
export function ageOn(birthdate: string, today: string) {
  const [y, m, d] = birthdate.split('-').map(Number) as [number, number, number];
  const [ty, tm, td] = today.split('-').map(Number) as [number, number, number];
  return ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
}
/** One barangay's age × sex counts (the suppression unit). */
function ageSexCounts(rows: Array<{ birthdate: string | null; sex: string | null }>, today: string) {
  const counts = AGE_ROWS.map(() => SEX_COLUMNS.map(() => 0));
  for (const a of rows) {
    const age = a.birthdate ? ageOn(a.birthdate, today) : null;
    const r = age === null ? AGE_ROWS.length - 1 : AGE_BANDS.findIndex(([, lo, hi]) => age >= lo && age <= hi);
    const c = a.sex ? SEX_COLUMNS.indexOf(a.sex) : SEX_COLUMNS.length - 1;
    counts[r < 0 ? AGE_ROWS.length - 1 : r]![c < 0 ? SEX_COLUMNS.length - 1 : c]!++;
  }
  return counts;
}
/** One barangay's people without "Male" or "Female"; `exact` when both numbers may be shown (none of them 1 to 4). */
function notStatedIn(rows: Array<{ sex: string | null }>, table: SuppressedTable) {
  const prefer = rows.filter((a) => a.sex === 'Prefer not').length;
  const gaps = rows.filter((a) => a.sex !== 'Male' && a.sex !== 'Female').length - prefer;
  const showable = (k: number) => k === 0 || k >= SERIES_MIN_N;
  return { gaps, prefer, exact: table.column_totals.at(-1)!.value !== null && showable(gaps) && showable(prefer) };
}
/**
 * The line under the table. As the table itself, a number is given only when every barangay's own number may be shown;
 * otherwise it says in words who is in the column. Null when nobody is, or when the table is not shown.
 */
function notStated(table: SuppressedTable, parts: Array<ReturnType<typeof notStatedIn>>): string | null {
  if (table.hidden_table || table.column_totals.at(-1)!.value === 0) return null;
  const sum = (pick: (p: ReturnType<typeof notStatedIn>) => number) => parts.reduce((a, p) => a + pick(p), 0);
  return parts.every((p) => p.exact)
    ? notStatedLine(
        sum((p) => p.gaps),
        sum((p) => p.prefer),
      )
    : `${NOT_STATED}: sex not recorded yet, or prefer not to say.`;
}
/** Age × sex: each barangay suppressed on its own, then combined from the published barangay tables only (QA1-01/02). */
async function demographics(req: FastifyRequest, tx: RepositoryFactory, s: Scope) {
  const today = manilaDate(req.server.deps.clock.now());
  const parts: SuppressedTable[] = [];
  const others: Array<ReturnType<typeof notStatedIn>> = [];
  const unavailable: string[] = [];
  const k = await sectorIn(s);
  for (const name of s.names) {
    const rows = await tx
      .repo(C.residentAccounts)
      .project({ where: { barangay: name }, in: k.id, limit: ANALYTICS_LIMIT + 1 }, ['birthdate', 'sex']);
    if (rows.length > ANALYTICS_LIMIT) {
      unavailable.push(name);
      continue;
    }
    const own = suppressTable(AGE_ROWS, SEX_COLUMNS, ageSexCounts(rows, today));
    parts.push(own);
    others.push(notStatedIn(rows, own));
  }
  if (unavailable.length) throw tooMany(`residents in ${unavailable.join(', ')}`);
  const table = parts.length ? combineTables(parts) : suppressTable(AGE_ROWS, SEX_COLUMNS, ageSexCounts([], today));
  return {
    basis: 'registered_residents_age_today' as const,
    unit: 'barangay' as const,
    barangays: s.names.length,
    hidden_barangays: parts.filter((p) => p.hidden_table).length,
    age_by_sex: table,
    not_stated: notStated(table, others),
  };
}

// ---------------------------------------------------------------- GF-20: series for the Residents figure cards

/**
 * R-k2 to R-k6 (R-k1 is the weekly `by_week` already). Each under its block's gate. These are the cards' own record
 * counts (submissions, claims), not demographic cells, so the Q-17 age × sex suppression does not apply; medians keep
 * the n < 5 rule. Claims start on their recorded-since date: earlier days are null (BEFORE_RECORDING).
 */
async function residentSeries(
  req: FastifyRequest,
  tx: RepositoryFactory,
  s: Scope,
  range: Range,
  verificationBlock: SourceBlock<unknown>,
  digitalBlock: SourceBlock<unknown>,
) {
  const today = manilaDate(req.server.deps.clock.now());
  const w = { today, firstDay: null };
  const earliest = [range.from, shiftDay(today, -30)].sort()[0]!;
  const gateOf = (b: SourceBlock<unknown>) => ({ status: b.status, reasons: b.reasons });
  const off = (b: SourceBlock<unknown>) => ({ ...gateOf(b), data: null });
  const cards: Record<string, { status: SourceBlock<unknown>['status']; reasons: string[]; data: Spark | null }> = {};
  if (verificationBlock.data === null)
    for (const k of ['waiting', 'verified', 'median_to_verify', 'resubmitted']) cards[k] = off(verificationBlock);
  else {
    const k = await sectorIn(s);
    const open = await tx
      .repo(C.verificationSubmissions)
      .project({ in: { status: [...PENDING], ...within(s), ...k.account_id } as never, limit: ANALYTICS_LIMIT + 1 }, [
        'id',
        'attempt',
        'submitted_at',
        'decided_at',
        'status',
      ]);
    const closed = await tx.repo(C.verificationSubmissions).project(
      {
        in: { status: ['Approved', 'Rejected', 'Revoked'], ...within(s), ...k.account_id } as never,
        range: { field: 'updated_at', ...manilaDays(earliest, null) },
        limit: ANALYTICS_LIMIT + 1,
      },
      ['id', 'attempt', 'submitted_at', 'decided_at', 'status'],
    );
    if (open.length > ANALYTICS_LIMIT || closed.length > ANALYTICS_LIMIT)
      for (const k of ['waiting', 'verified', 'median_to_verify', 'resubmitted'])
        cards[k] = { status: 'unavailable', reasons: ['ANALYTICS_LOCAL_LIMIT'], data: null };
    else {
      const rows = [...open, ...closed];
      const pendingAt = (r: (typeof rows)[number], end: number) =>
        Date.parse(r.submitted_at) < end && (!r.decided_at || Date.parse(r.decided_at) >= end);
      const approved = closed.filter((d) => (d.status === 'Approved' || d.status === 'Revoked') && d.decided_at);
      const g = gateOf(verificationBlock);
      cards['waiting'] = {
        ...g,
        data: endOfDay(
          'R-k2',
          'submissions',
          'submitted_at_and_decided_at',
          range,
          w,
          (end) => rows.filter((r) => pendingAt(r, end)).length,
        ),
      };
      cards['verified'] = {
        ...g,
        data: perDay(
          'R-k3',
          'submissions',
          'decided_at',
          range,
          w,
          approved.map((d) => ({ at: d.decided_at! })),
        ),
      };
      cards['median_to_verify'] = {
        ...g,
        data: medianPerDay(
          'R-k5',
          'days',
          'submitted_to_approved',
          range,
          w,
          approved.map((d) => ({ at: d.decided_at!, value: (Date.parse(d.decided_at!) - Date.parse(d.submitted_at)) / DAY_MS })),
        ),
      };
      // A resubmission is a later attempt (attempt 2+, opened as Resubmitted) while it waits.
      cards['resubmitted'] = {
        ...g,
        data: endOfDay(
          'R-k6',
          'submissions',
          'attempt_2_or_later_waiting',
          range,
          w,
          (end) => rows.filter((r) => r.attempt > 1 && pendingAt(r, end)).length,
        ),
      };
    }
  }
  const since = (await recordingSince(tx)).id_claimed;
  if (digitalBlock.data === null) cards['claimed'] = off(digitalBlock);
  else if (!since) cards['claimed'] = { status: 'unavailable', reasons: ['NOT_RECORDED'], data: null };
  else {
    const scope = idScopeOf(s);
    const k = await sectorIn(s);
    const claims = scope.names.length
      ? await tx
          .repo(C.residentIdClaims)
          .project({ in: { barangay: scope.names, ...k.account_id } as never, limit: ANALYTICS_LIMIT + 1 }, ['claimed_at'])
      : [];
    if (claims.length > ANALYTICS_LIMIT) cards['claimed'] = { status: 'unavailable', reasons: ['ANALYTICS_LOCAL_LIMIT'], data: null };
    else {
      const times = claims.map((c) => Date.parse(c.claimed_at));
      const spark = endOfDay(
        'R-k4',
        'digital_ids',
        'first_fetch_of_own_active_id_since_recording',
        range,
        { today, firstDay: dayOf(since) },
        (end) => times.filter((t) => t < end).length,
      );
      cards['claimed'] = {
        ...gateOf(digitalBlock),
        data: { ...spark, null_reasons: spark.null_reasons.map((r) => (r === 'BEFORE_FIRST_RECORD' ? 'BEFORE_RECORDING' : r)) },
      };
    }
  }
  return { bucket: 'day' as const, today, min_n: SERIES_MIN_N, recorded_since: { id_claimed: since }, cards };
}

export async function residentAnalytics(
  req: FastifyRequest,
  q: {
    from?: string | undefined;
    to?: string | undefined;
    barangay_id?: string | undefined;
    compare?: 'previous' | undefined;
    sector?: Sector | undefined;
  },
) {
  const { person } = await requireStaff(req);
  if (!canOpenTab(person, 'residents')) throw new AppError(403, 'NO_ACCESS', 'No access to Residents');
  const range = rangeOf(req, q, 'created_at', DEFAULT_DAYS);
  const { store, clock } = req.server.deps;
  const at = clock.now().toISOString();
  const barangay = await resolveBarangay(store, person, 'residents', q.barangay_id);
  const names = await scopeOf(store, person, 'residents', barangay);
  const sector = q.sector ?? null;
  let sectorRead: Promise<SectorSet> | undefined;
  const s: Scope = {
    person,
    barangay,
    names,
    sector,
    inSector: () => (sectorRead ??= sectorSet(store, names, sector!, manilaDate(clock.now()))),
  };
  const sub = (tab: string, label: string) => canOpenTab(person, tab) && canOpenSub(person, tab, subSlug(label));
  const registry = sub('residents', 'Resident registry'),
    queue = sub('residents', 'Verification queue'),
    ids = sub('digital-id', 'Resident IDs');
  const gate = async <T>(allowed: boolean, read: () => Promise<T>): Promise<SourceBlock<T>> =>
    allowed ? guarded(at, async () => available(at, await read())) : denied<T>(at);
  const ranged = async (r: Range) => ({
    registrations: await gate(registry, () => registrations(store, s, r)),
    verification: await gate(queue, () => verification(req, store, s, r)),
    funnel: await gate(registry, () => funnel(store, s, r, ids)),
  });
  const now = await ranged(range);
  let compare: Compared | null = null;
  if (q.compare === 'previous') {
    const prev = previousRange(range);
    const p = await ranged(prev);
    compare = compareHead(prev, {
      registrations: comparedBlock(p.registrations, (d) => ({ registered_in_range: d.registered_in_range })),
      verification: comparedBlock(p.verification, (d) => ({
        verified_in_range: d.verified_in_range,
        rejected_in_range: d.rejected_in_range,
        'time_to_verify.median_days': d.time_to_verify.median_days,
        'time_to_verify.n': d.time_to_verify.n,
      })),
      funnel: comparedBlock(p.funnel, (d) => ({
        signed_up: d.signed_up,
        submitted_verification: d.submitted_verification,
        verified: d.verified,
        id_issued: d.id_issued,
      })),
    });
  }
  const households_ = await gate(sub('residents', 'Households'), () => households(store, s));
  const partialChannels = <T extends { staff_entered_people: { reason: string | null } }>(b: SourceBlock<T>): SourceBlock<T> =>
    b.data?.staff_entered_people.reason ? { ...b, status: 'partial', complete: false, reasons: [b.data.staff_entered_people.reason] } : b;
  const partial = (b: typeof households_) =>
    b.data && b.data.with_another_member_reason
      ? { ...b, status: 'partial' as const, complete: false, reasons: [b.data.with_another_member_reason] }
      : b;
  const digital = await gate(ids, () => digitalIds(req, store, s));
  const digital_id =
    digital.data && digital.data.verified_without_id_reason
      ? { ...digital, status: 'partial' as const, complete: false, reasons: [digital.data.verified_without_id_reason] }
      : digital;
  const body = {
    contract: 'resident-analytics-v1' as const,
    generated_at: at,
    timezone: 'Asia/Manila' as const,
    range,
    filters: { barangay_id: q.barangay_id ?? null, sector },
    // Sectors filter (owner, 7 Dec 2026): every figure counts only residents in this sector; null for every resident.
    sector,
    can_export: await canExportOverview(store, person, 'residents'),
    ...testData(req),
    compare,
    ...now,
    digital_id,
    channels: partialChannels(await gate(registry, () => channels(store, s, range))),
    households: partial(households_),
    demographics: await gate(registry, () => demographics(req, store, s)),
    // GF-20: the daily series for the figure cards, each under its block gate (API-DASHBOARDS §6).
    series: await residentSeries(req, store, s, range, now.verification, digital_id),
    not_available: [
      { metric: 'population_share', reason: 'No census or population figure is used: registered counts only' },
      { metric: 'resubmission_reasons', reason: 'The reason for a resubmission is free text, not a recorded category' },
      { metric: 'digital_id_opened_before_recording', reason: 'Whether an ID issued before recording began was opened is not known' },
      {
        metric: 'channel_filter',
        reason:
          'Every resident account is created in the app, so a channel filter would show all or nothing; the split is shown under "How residents registered"',
      },
    ],
  };
  return { ...body, summary: residentSummary(body, { barangay, sector }) };
}
