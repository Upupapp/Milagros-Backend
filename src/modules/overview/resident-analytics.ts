import type { FastifyRequest } from 'fastify';
import { C, SEX_VALUES, type ResidentIdRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { DAY_MS, manilaDate, manilaDays } from '../../lib/time.ts';
import { canOpenSub, canOpenTab, inScope, type Person } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { requireStaff } from '../access/service.ts';
import type { DataStore, RepositoryFactory } from '../../ports/repository.ts';
import type { Clock } from '../../ports/clock.ts';
import { ANALYTICS_LIMIT, available, compareHead, comparedBlock, denied, guarded, previousRange, rangeOf, testData, type Compared, type Range, type SourceBlock } from './envelope.ts';
import { resolveBarangay, spread, trendOf } from './service-analytics.ts';
import { combineTables, suppressTable, type SuppressedTable } from './suppress.ts';
import { residentSummary } from './summary.ts';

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
  const v = (await tx.repo(C.systemSettings).findOne({ key: RECORDING_SETTING }))?.value as { id_claimed?: string; registration_channel?: string } | undefined;
  return { id_claimed: v?.id_claimed ?? null, registration_channel: v?.registration_channel ?? null };
}

/** Q-53: the first successful fetch of the resident's own Active Digital ID, recorded once (inside that read's unit). */
export async function recordIdClaim(tx: RepositoryFactory, row: Pick<ResidentIdRow, 'id' | 'account_id' | 'barangay'>, at: string) {
  if (await tx.repo(C.residentIdClaims).findOne({ account_id: row.account_id })) return;
  await tx.repo(C.residentIdClaims).insert({ account_id: row.account_id, resident_id: row.id, barangay: row.barangay, claimed_at: at });
}

const day = (iso: string) => manilaDate(new Date(iso));
const inRange = (iso: string | null | undefined, r: Range) => !!iso && day(iso) >= r.from && day(iso) <= r.to;
const tooMany = (what: string) => new AppError(409, 'ANALYTICS_LOCAL_LIMIT', `Too many ${what} to count here; narrow the range or filters`);
const PENDING = ['Pending Review', 'Resubmitted'] as const;

/** The barangays a person sees in a tab, after the barangay filter; pushed into every query. */
interface Scope { person: Person; barangay: string | undefined; names: string[] }
async function scopeOf(tx: RepositoryFactory, p: Person, tab: string, barangay: string | undefined) {
  const all = (await tx.repo(C.barangays).find({})).map((b) => b.name).sort();
  return all.filter((n) => inScope(p, tab, n) && (!barangay || n === barangay));
}
const within = (s: Scope) => ({ barangay: s.names });

async function registrations(tx: RepositoryFactory, s: Scope, range: Range) {
  const counts = await tx.repo(C.residentAccounts).countBy('barangay', { in: within(s) as never });
  const created = await tx.repo(C.residentAccounts).project({ in: within(s) as never, range: { field: 'created_at', ...manilaDays(range.from, range.to) }, limit: ANALYTICS_LIMIT + 1 }, ['created_at']);
  if (created.length > ANALYTICS_LIMIT) throw tooMany('new resident accounts');
  const ids = new Map((await tx.repo(C.barangays).find({})).map((b) => [b.name, b.id]));
  return {
    registered: Object.values(counts).reduce((a, b) => a + b, 0), registered_in_range: created.length, by_week: trendOf(range, created.map((a) => a.created_at), 'week'),
    by_barangay: s.names.map((name) => ({ barangay_id: ids.get(name)!, barangay: name, registered: counts[name] ?? 0 })),
    note: 'counts_only_no_population' as const,
  };
}

/** Staff-entered people are members of households in scope; read in the query, never filtered afterwards. */
async function householdIds(tx: RepositoryFactory, s: Scope) {
  const rows = await tx.repo(C.households).project({ in: within(s) as never, limit: ANALYTICS_LIMIT + 1 }, ['id']);
  if (rows.length > ANALYTICS_LIMIT) throw tooMany('households');
  return rows.map((h) => h.id);
}

/** How people came to be on record: resident accounts are self-registered in the app; staff enter household members (Q-53, Q-60). */
async function channels(tx: RepositoryFactory, s: Scope) {
  const accountTotal = Object.values(await tx.repo(C.residentAccounts).countBy('barangay', { in: within(s) as never })).reduce((a, b) => a + b, 0);
  const since = (await recordingSince(tx)).registration_channel;
  // QA3-B08: past the bound only the staff-entered split is unknown (null, with its reason); the account count stays.
  let split: { walk_in: number | null; outreach: number | null; not_recorded: number | null } = { walk_in: null, outreach: null, not_recorded: null };
  let reason: 'ANALYTICS_LOCAL_LIMIT' | null = null;
  try {
    const ids = await householdIds(tx, s);
    const members = ids.length ? await tx.repo(C.familyMembers).project({ where: { source: 'Admin Portal', linked_account_id: null }, in: { household_id: ids }, limit: ANALYTICS_LIMIT + 1 }, ['registration_channel']) : [];
    if (members.length > ANALYTICS_LIMIT) throw tooMany('household members');
    split = { walk_in: members.filter((m) => m.registration_channel === 'walk_in').length, outreach: members.filter((m) => m.registration_channel === 'outreach').length, not_recorded: members.filter((m) => !m.registration_channel).length };
  } catch (e) { if (!(e instanceof AppError && e.code === 'ANALYTICS_LOCAL_LIMIT')) throw e; reason = 'ANALYTICS_LOCAL_LIMIT'; }
  return {
    resident_accounts: { app: accountTotal, basis: 'every_account_is_self_registered_in_the_app' as const },
    staff_entered_people: { ...split, basis: 'household_members_added_by_staff_without_an_account' as const, reason },
    recorded_since: since,
    // UX-42: two kinds of record, never added together: resident accounts are "Registered residents"; household members
    // added by staff are people on record without an account. Show them as two labelled lists with no shared total.
    groups: [
      { key: 'resident_accounts' as const, label: 'Resident accounts · created in the app', rows: [{ channel: 'app' as const, count: accountTotal as number | null }], recorded_since: null as string | null },
      { key: 'staff_entered_people' as const, label: 'Household members added by staff', rows: [{ channel: 'walk_in' as const, count: split.walk_in }, { channel: 'outreach' as const, count: split.outreach }, { channel: 'not_recorded' as const, count: split.not_recorded }], recorded_since: since },
    ],
    not_summable: true as const,
  };
}


async function households(tx: RepositoryFactory, s: Scope) {
  const total = Object.values(await tx.repo(C.households).countBy('barangay', { in: within(s) as never })).reduce((a, b) => a + b, 0);
  let withMember: number | null = null, reason: string | null = null;
  try {
    const ids = await householdIds(tx, s);
    const linked = ids.length ? await tx.repo(C.familyMembers).project({ in: { household_id: ids }, limit: ANALYTICS_LIMIT + 1 }, ['household_id', 'linked_account_id']) : [];
    if (linked.length > ANALYTICS_LIMIT) throw tooMany('household members');
    withMember = new Set(linked.filter((m) => m.linked_account_id).map((m) => m.household_id)).size;
  } catch (e) { if (!(e instanceof AppError && e.code === 'ANALYTICS_LOCAL_LIMIT')) throw e; reason = 'ANALYTICS_LOCAL_LIMIT'; }
  return { households: total, with_another_member_on_the_app: withMember, with_another_member_reason: reason, note: 'every_household_is_headed_by_a_resident_account' as const };
}

async function verification(req: FastifyRequest, tx: RepositoryFactory, s: Scope, range: Range) {
  const open = await tx.repo(C.verificationSubmissions).project({ in: { status: [...PENDING], ...within(s) } as never, limit: ANALYTICS_LIMIT + 1 }, ['id', 'status', 'submitted_at']);
  const decided = await tx.repo(C.verificationSubmissions).project({ in: { status: ['Approved', 'Rejected', 'Revoked'], ...within(s) } as never, range: { field: 'updated_at', ...manilaDays(range.from, null) }, limit: ANALYTICS_LIMIT + 1 }, ['status', 'submitted_at', 'decided_at']);
  if (open.length > ANALYTICS_LIMIT || decided.length > ANALYTICS_LIMIT) throw tooMany('verification submissions');
  const now = req.server.deps.clock.now().getTime();
  const waiting = open.map((x) => (now - Date.parse(x.submitted_at)) / DAY_MS);
  const band = (lo: number, hi: number) => waiting.filter((w) => w >= lo && w < hi).length;
  const inR = decided.filter((d) => inRange(d.decided_at, range));
  const approved = inR.filter((d) => d.status === 'Approved' || d.status === 'Revoked');
  const t = spread(approved.map((d) => (Date.parse(d.decided_at!) - Date.parse(d.submitted_at)) / DAY_MS));
  return {
    waiting: open.length, by_status: { 'Pending Review': open.filter((x) => x.status === 'Pending Review').length, Resubmitted: open.filter((x) => x.status === 'Resubmitted').length },
    oldest_waiting_days: waiting.length ? Math.round(Math.max(...waiting) * 10) / 10 : null,
    waiting_by_age: [{ band: 'under_1_day', count: band(0, 1) }, { band: '1_to_2_days', count: band(1, 3) }, { band: '3_to_6_days', count: band(3, 7) }, { band: '7_days_or_more', count: band(7, Infinity) }],
    verified_in_range: approved.length, rejected_in_range: inR.filter((d) => d.status === 'Rejected').length,
    time_to_verify: { basis: 'submitted_to_approved', n: t.n, median_days: t.median, p90_days: t.p90 },
  };
}

/** Digital ID figures read only where the person's Digital ID scope reaches (QA1-10). */
interface IdScope { names: string[]; covers: boolean }
function idScopeOf(s: Scope): IdScope {
  const names = s.names.filter((n) => inScope(s.person, 'digital-id', n));
  return { names, covers: names.length === s.names.length };
}

/** The sign-up cohort of the range: account → submitted → verified → ID issued (→ claimed, recorded from its start date). */
async function funnel(tx: RepositoryFactory, s: Scope, range: Range, ids: boolean) {
  const cohort = await tx.repo(C.residentAccounts).project({ in: within(s) as never, range: { field: 'created_at', ...manilaDays(range.from, range.to) }, limit: ANALYTICS_LIMIT + 1 }, ['id', 'status', 'barangay']);
  if (cohort.length > ANALYTICS_LIMIT) throw tooMany('new resident accounts');
  const keys = cohort.map((a) => a.id);
  const subs = keys.length ? new Set((await tx.repo(C.verificationSubmissions).project({ in: { account_id: keys } }, ['account_id'])).map((x) => x.account_id)) : new Set<string>();
  // The ID steps need the Digital ID page over every barangay of the cohort; a narrower Digital ID scope is not mixed in.
  const scope = idScopeOf(s);
  const idsOk = ids && scope.covers;
  const issued = idsOk && keys.length ? new Set((await tx.repo(C.residentIds).project({ in: { account_id: keys } }, ['account_id'])).map((x) => x.account_id)) : new Set<string>();
  const claimed = idsOk && keys.length ? new Set((await tx.repo(C.residentIdClaims).project({ in: { account_id: keys } }, ['account_id'])).map((x) => x.account_id)) : new Set<string>();
  const since = (await recordingSince(tx)).id_claimed;
  const idReason = !ids ? 'NO_ACCESS' as const : !scope.covers ? 'DIGITAL_ID_SCOPE_NARROWER' as const : null;
  return {
    basis: 'accounts_created_in_range' as const, signed_up: cohort.length, submitted_verification: cohort.filter((a) => subs.has(a.id)).length,
    verified: cohort.filter((a) => a.status === 'Approved').length,
    id_issued: idsOk ? cohort.filter((a) => issued.has(a.id)).length : null, id_issued_reason: idReason,
    id_claimed: idsOk && since ? cohort.filter((a) => claimed.has(a.id)).length : null,
    id_claimed_reason: idReason ?? (since ? null : 'NOT_RECORDED' as const), id_claimed_recorded_since: since,
  };
}

/** Digital IDs in the person's Digital ID scope: issued by status, claimed since recording began, verified with no ID. */
async function digitalIds(req: FastifyRequest, tx: RepositoryFactory, s: Scope) {
  const scope = idScopeOf(s);
  const rows = scope.names.length ? await tx.repo(C.residentIds).project({ in: { barangay: scope.names } as never, limit: ANALYTICS_LIMIT + 1 }, ['account_id', 'status', 'valid_until', 'issued_at']) : [];
  if (rows.length > ANALYTICS_LIMIT) throw tooMany('Resident IDs');
  const today = manilaDate(req.server.deps.clock.now());
  const status = (r: (typeof rows)[number]) => (r.status === 'Suspended' ? 'Suspended' : r.valid_until < today ? 'Expired' : 'Active');
  const claims = rows.length ? new Set((await tx.repo(C.residentIdClaims).project({ in: { account_id: rows.map((r) => r.account_id) } }, ['account_id'])).map((c) => c.account_id)) : new Set<string>();
  const since = (await recordingSince(tx)).id_claimed;
  const unclaimed = rows.filter((r) => !claims.has(r.account_id));
  const verified = scope.names.length ? await tx.repo(C.residentAccounts).project({ where: { status: 'Approved' }, in: { barangay: scope.names } as never, limit: ANALYTICS_LIMIT + 1 }, ['id']) : [];
  const withId = new Set(rows.map((r) => r.account_id));
  const over = verified.length > ANALYTICS_LIMIT;
  return {
    scope: 'your_digital_id_and_residents_barangays' as const,
    issued: rows.length, by_status: { Active: rows.filter((r) => status(r) === 'Active').length, Suspended: rows.filter((r) => status(r) === 'Suspended').length, Expired: rows.filter((r) => status(r) === 'Expired').length },
    claimed: since ? claims.size : null,
    // Issued before recording began and never fetched since: we cannot tell whether it was opened (Q-53). Never guessed.
    not_claimed: since ? unclaimed.filter((r) => r.issued_at >= since).length : null,
    not_recorded: since ? unclaimed.filter((r) => r.issued_at < since).length : rows.length,
    recorded_since: since, claimed_basis: 'first_successful_fetch_of_own_active_digital_id' as const,
    verified_without_id: over ? null : verified.filter((a) => !withId.has(a.id)).length, verified_without_id_reason: over ? 'ANALYTICS_LOCAL_LIMIT' as const : null,
  };
}

const AGE_BANDS: Array<[string, number, number]> = [['0-17', 0, 17], ['18-29', 18, 29], ['30-44', 30, 44], ['45-59', 45, 59], ['60+', 60, 200]];
export const AGE_ROWS = [...AGE_BANDS.map(([l]) => l), 'Not recorded'];
export const SEX_COLUMNS = [...SEX_VALUES, 'Not recorded'];
export function ageOn(birthdate: string, today: string) {
  const [y, m, d] = birthdate.split('-').map(Number) as [number, number, number];
  const [ty, tm, td] = today.split('-').map(Number) as [number, number, number];
  return ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
}
/** One barangay's age × sex counts (the suppression unit). */
export function ageSexCounts(rows: Array<{ birthdate: string | null; sex: string | null }>, today: string) {
  const counts = AGE_ROWS.map(() => SEX_COLUMNS.map(() => 0));
  for (const a of rows) {
    const age = a.birthdate ? ageOn(a.birthdate, today) : null;
    const r = age === null ? AGE_ROWS.length - 1 : AGE_BANDS.findIndex(([, lo, hi]) => age >= lo && age <= hi);
    const c = a.sex ? SEX_COLUMNS.indexOf(a.sex) : SEX_COLUMNS.length - 1;
    counts[r < 0 ? AGE_ROWS.length - 1 : r]![c < 0 ? SEX_COLUMNS.length - 1 : c]!++;
  }
  return counts;
}
/** Age × sex: each barangay suppressed on its own, then combined from the published barangay tables only (QA1-01/02). */
async function demographics(req: FastifyRequest, tx: RepositoryFactory, s: Scope) {
  const today = manilaDate(req.server.deps.clock.now());
  const parts: SuppressedTable[] = [];
  const unavailable: string[] = [];
  for (const name of s.names) {
    const rows = await tx.repo(C.residentAccounts).project({ where: { barangay: name }, limit: ANALYTICS_LIMIT + 1 }, ['birthdate', 'sex']);
    if (rows.length > ANALYTICS_LIMIT) { unavailable.push(name); continue; }
    parts.push(suppressTable(AGE_ROWS, SEX_COLUMNS, ageSexCounts(rows, today)));
  }
  if (unavailable.length) throw tooMany(`residents in ${unavailable.join(', ')}`);
  const table = parts.length ? combineTables(parts) : suppressTable(AGE_ROWS, SEX_COLUMNS, ageSexCounts([], today));
  return { basis: 'registered_residents_age_today' as const, unit: 'barangay' as const, barangays: s.names.length, hidden_barangays: parts.filter((p) => p.hidden_table).length, age_by_sex: table };
}

export async function residentAnalytics(req: FastifyRequest, q: { from?: string | undefined; to?: string | undefined; barangay_id?: string | undefined; compare?: 'previous' | undefined }) {
  const { person } = await requireStaff(req);
  if (!canOpenTab(person, 'residents')) throw new AppError(403, 'NO_ACCESS', 'No access to Residents');
  const range = rangeOf(req, q, 'created_at', DEFAULT_DAYS);
  const { store, clock } = req.server.deps;
  const at = clock.now().toISOString();
  const barangay = await resolveBarangay(store, person, 'residents', q.barangay_id);
  const s: Scope = { person, barangay, names: await scopeOf(store, person, 'residents', barangay) };
  const sub = (tab: string, label: string) => canOpenTab(person, tab) && canOpenSub(person, tab, subSlug(label));
  const registry = sub('residents', 'Resident registry'), queue = sub('residents', 'Verification queue'), ids = sub('digital-id', 'Resident IDs');
  const gate = async <T>(allowed: boolean, read: () => Promise<T>): Promise<SourceBlock<T>> => (allowed ? guarded(at, async () => available(at, await read())) : denied<T>(at));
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
      verification: comparedBlock(p.verification, (d) => ({ verified_in_range: d.verified_in_range, rejected_in_range: d.rejected_in_range, 'time_to_verify.median_days': d.time_to_verify.median_days, 'time_to_verify.n': d.time_to_verify.n })),
      funnel: comparedBlock(p.funnel, (d) => ({ signed_up: d.signed_up, submitted_verification: d.submitted_verification, verified: d.verified, id_issued: d.id_issued })),
    });
  }
  const households_ = await gate(sub('residents', 'Households'), () => households(store, s));
  const partialChannels = <T extends { staff_entered_people: { reason: string | null } }>(b: SourceBlock<T>): SourceBlock<T> => (b.data?.staff_entered_people.reason ? { ...b, status: 'partial', complete: false, reasons: [b.data.staff_entered_people.reason] } : b);
  const partial = (b: typeof households_) => (b.data && b.data.with_another_member_reason ? { ...b, status: 'partial' as const, complete: false, reasons: [b.data.with_another_member_reason] } : b);
  const digital = await gate(ids, () => digitalIds(req, store, s));
  const digital_id = digital.data && digital.data.verified_without_id_reason ? { ...digital, status: 'partial' as const, complete: false, reasons: [digital.data.verified_without_id_reason] } : digital;
  const body = {
    contract: 'resident-analytics-v1' as const, generated_at: at, timezone: 'Asia/Manila' as const, range, filters: { barangay_id: q.barangay_id ?? null },
    ...testData(req), compare,
    ...now,
    digital_id,
    channels: partialChannels(await gate(registry, () => channels(store, s))),
    households: partial(households_),
    demographics: await gate(registry, () => demographics(req, store, s)),
    not_available: [
      { metric: 'population_share', reason: 'No census or population figure is used (Q-52): registered counts only' },
      { metric: 'resubmission_reasons', reason: 'The reason for a resubmission is free text, not a recorded category' },
      { metric: 'digital_id_opened_before_recording', reason: 'Whether an ID issued before recording began was opened is not known (Q-53)' },
      { metric: 'channel_filter', reason: 'Every resident account is self-registered in the app, so a channel filter would show all or nothing; the split is in the channels block' },
    ],
  };
  return { ...body, summary: residentSummary(body, { barangay }) };
}
