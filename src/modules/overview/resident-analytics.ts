import type { FastifyRequest } from 'fastify';
import { C, SEX_VALUES, type ResidentAccountRow, type ResidentIdRow, type VerificationSubmissionRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { DAY_MS, manilaDate, manilaDays } from '../../lib/time.ts';
import { canOpenSub, canOpenTab, inScope, type Person } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { requireStaff, scopeIn } from '../access/service.ts';
import type { DataStore, RepositoryFactory } from '../../ports/repository.ts';
import type { Clock } from '../../ports/clock.ts';
import { ANALYTICS_LIMIT, available, compareHead, comparedBlock, denied, guarded, previousRange, rangeOf, testData, type Compared, type Range, type SourceBlock } from './envelope.ts';
import { resolveBarangay, spread } from './service-analytics.ts';
import { suppressTable } from './suppress.ts';

/**
 * DB-30 (API-DASHBOARDS §3): registered residents, verification, the sign-up funnel, Digital IDs (issued and claimed),
 * how people were registered and age × sex with small-cell suppression. Counts only: no census or population figure
 * anywhere (Q-52). Figures recorded only from a date (Q-53) say since when, and older records count as "not recorded".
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

/** Q-53: the first successful fetch of the resident's own Digital ID, recorded once (called inside that read's unit). */
export async function recordIdClaim(tx: RepositoryFactory, row: Pick<ResidentIdRow, 'id' | 'account_id' | 'barangay'>, at: string) {
  if (await tx.repo(C.residentIdClaims).findOne({ account_id: row.account_id })) return;
  await tx.repo(C.residentIdClaims).insert({ account_id: row.account_id, resident_id: row.id, barangay: row.barangay, claimed_at: at });
}

const day = (iso: string) => manilaDate(new Date(iso));
const inRange = (iso: string | null | undefined, r: Range) => !!iso && day(iso) >= r.from && day(iso) <= r.to;
const tooMany = (what: string) => new AppError(409, 'ANALYTICS_LOCAL_LIMIT', `Too many ${what} to count here; narrow the range or filters`);
const PENDING = ['Pending Review', 'Resubmitted'] as const;

interface Scope { person: Person; barangay: string | undefined }
const accountIn = (s: Scope) => ({ ...scopeIn<ResidentAccountRow>(s.person, 'residents'), ...(s.barangay ? { barangay: [s.barangay] } : {}) });
async function accounts(tx: RepositoryFactory, s: Scope, range?: Range) {
  const rows = await tx.repo(C.residentAccounts).project({ in: accountIn(s) as never, ...(range ? { range: { field: 'created_at', ...manilaDays(range.from, range.to) } } : {}), limit: ANALYTICS_LIMIT + 1 }, ['id', 'barangay', 'barangay_id', 'status', 'birthdate', 'sex', 'created_at']);
  if (rows.length > ANALYTICS_LIMIT) throw tooMany('resident accounts');
  return rows;
}

/** Monday-start weeks covering the range, zero-filled. */
function weekly(range: Range, instants: string[]) {
  const monday = (d: string) => { const t = Date.parse(`${d}T00:00:00Z`); return new Date(t - ((new Date(t).getUTCDay() + 6) % 7) * DAY_MS).toISOString().slice(0, 10); };
  const points = new Map<string, number>();
  for (let t = Date.parse(`${monday(range.from)}T00:00:00Z`); t <= Date.parse(`${range.to}T00:00:00Z`); t += 7 * DAY_MS) points.set(new Date(t).toISOString().slice(0, 10), 0);
  for (const i of instants) { const d = day(i); if (d < range.from || d > range.to) continue; const k = monday(d); points.set(k, (points.get(k) ?? 0) + 1); }
  return { bucket: 'week' as const, points: [...points].map(([start, count]) => ({ start, count })) };
}

async function registrations(tx: RepositoryFactory, s: Scope, range: Range) {
  const all = await accounts(tx, s);
  const barangays = (await tx.repo(C.barangays).find({})).filter((b) => inScope(s.person, 'residents', b.name) && (!s.barangay || b.name === s.barangay)).sort((a, b) => a.name.localeCompare(b.name));
  const count = new Map<string, number>();
  for (const a of all) count.set(a.barangay, (count.get(a.barangay) ?? 0) + 1);
  const created = all.filter((a) => inRange(a.created_at, range));
  return {
    registered: all.length, registered_in_range: created.length, by_week: weekly(range, created.map((a) => a.created_at)),
    by_barangay: barangays.map((b) => ({ barangay_id: b.id, barangay: b.name, registered: count.get(b.name) ?? 0 })),
    note: 'counts_only_no_population' as const,
  };
}

/** How people came to be on record: resident accounts are self-registered in the app; staff enter household members (Q-53, Q-60). */
async function channels(tx: RepositoryFactory, s: Scope) {
  const accountTotal = (await accounts(tx, s)).length;
  const since = (await recordingSince(tx)).registration_channel;
  const members = await tx.repo(C.familyMembers).project({ where: { source: 'Admin Portal', linked_account_id: null }, limit: ANALYTICS_LIMIT + 1 }, ['household_id', 'registration_channel']);
  if (members.length > ANALYTICS_LIMIT) throw tooMany('household members');
  const households = new Map((members.length ? await tx.repo(C.households).project({ in: { id: [...new Set(members.map((m) => m.household_id))] } }, ['id', 'barangay']) : []).map((h) => [h.id, h.barangay]));
  const mine = members.filter((m) => { const b = households.get(m.household_id); return !!b && inScope(s.person, 'residents', b) && (!s.barangay || b === s.barangay); });
  return {
    resident_accounts: { app: accountTotal, basis: 'every_account_is_self_registered_in_the_app' as const },
    staff_entered_people: {
      walk_in: mine.filter((m) => m.registration_channel === 'walk_in').length, outreach: mine.filter((m) => m.registration_channel === 'outreach').length,
      not_recorded: mine.filter((m) => !m.registration_channel).length, basis: 'household_members_added_by_staff_without_an_account' as const,
    },
    recorded_since: since,
  };
}

async function households(tx: RepositoryFactory, s: Scope) {
  const rows = (await tx.repo(C.households).project({ limit: ANALYTICS_LIMIT + 1 }, ['id', 'barangay'])).filter((h) => inScope(s.person, 'residents', h.barangay) && (!s.barangay || h.barangay === s.barangay));
  if (rows.length > ANALYTICS_LIMIT) throw tooMany('households');
  const linked = rows.length ? new Set((await tx.repo(C.familyMembers).project({ in: { household_id: rows.map((h) => h.id) } }, ['household_id', 'linked_account_id'])).filter((m) => m.linked_account_id).map((m) => m.household_id)) : new Set<string>();
  return { households: rows.length, with_another_member_on_the_app: rows.filter((h) => linked.has(h.id)).length, note: 'every_household_is_headed_by_a_resident_account' as const };
}

async function verification(req: FastifyRequest, tx: RepositoryFactory, s: Scope, range: Range) {
  const scope = { ...scopeIn<VerificationSubmissionRow>(s.person, 'residents'), ...(s.barangay ? { barangay: [s.barangay] } : {}) };
  const open = await tx.repo(C.verificationSubmissions).project({ in: { status: [...PENDING], ...scope } as never, limit: ANALYTICS_LIMIT + 1 }, ['id', 'status', 'submitted_at']);
  const decided = await tx.repo(C.verificationSubmissions).project({ in: { status: ['Approved', 'Rejected', 'Revoked'], ...scope } as never, range: { field: 'updated_at', ...manilaDays(range.from, null) }, limit: ANALYTICS_LIMIT + 1 }, ['status', 'submitted_at', 'decided_at']);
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

/** The sign-up cohort of the range: account → submitted → verified → ID issued (→ claimed, recorded from its start date). */
async function funnel(tx: RepositoryFactory, s: Scope, range: Range, ids: boolean) {
  const cohort = await accounts(tx, s, range);
  const keys = cohort.map((a) => a.id);
  const subs = keys.length ? new Set((await tx.repo(C.verificationSubmissions).project({ in: { account_id: keys } }, ['account_id'])).map((x) => x.account_id)) : new Set<string>();
  const issued = ids && keys.length ? new Set((await tx.repo(C.residentIds).project({ in: { account_id: keys } }, ['account_id'])).map((x) => x.account_id)) : new Set<string>();
  const claimed = ids && keys.length ? new Set((await tx.repo(C.residentIdClaims).project({ in: { account_id: keys } }, ['account_id'])).map((x) => x.account_id)) : new Set<string>();
  const since = (await recordingSince(tx)).id_claimed;
  return {
    basis: 'accounts_created_in_range' as const, signed_up: cohort.length, submitted_verification: cohort.filter((a) => subs.has(a.id)).length,
    verified: cohort.filter((a) => a.status === 'Approved').length,
    id_issued: ids ? cohort.filter((a) => issued.has(a.id)).length : null, id_issued_reason: ids ? null : 'NO_ACCESS' as const,
    id_claimed: ids && since ? cohort.filter((a) => claimed.has(a.id)).length : null,
    id_claimed_reason: !ids ? 'NO_ACCESS' as const : since ? null : 'NOT_RECORDED' as const, id_claimed_recorded_since: since,
  };
}

/** Digital IDs in scope: issued by status, claimed since recording began, and verified residents with no ID. */
async function digitalIds(req: FastifyRequest, tx: RepositoryFactory, s: Scope) {
  const rows = (await tx.repo(C.residentIds).project({ in: { ...scopeIn<ResidentIdRow>(s.person, 'digital-id'), ...(s.barangay ? { barangay: [s.barangay] } : {}) } as never, limit: ANALYTICS_LIMIT + 1 }, ['account_id', 'status', 'valid_until', 'issued_at']));
  if (rows.length > ANALYTICS_LIMIT) throw tooMany('Resident IDs');
  const today = manilaDate(req.server.deps.clock.now());
  const status = (r: (typeof rows)[number]) => (r.status === 'Suspended' ? 'Suspended' : r.valid_until < today ? 'Expired' : 'Active');
  const claims = rows.length ? new Set((await tx.repo(C.residentIdClaims).project({ in: { account_id: rows.map((r) => r.account_id) } }, ['account_id'])).map((c) => c.account_id)) : new Set<string>();
  const since = (await recordingSince(tx)).id_claimed;
  const unclaimed = rows.filter((r) => !claims.has(r.account_id));
  const verified = await tx.repo(C.residentAccounts).project({ where: { status: 'Approved' }, in: { ...scopeIn<ResidentAccountRow>(s.person, 'residents'), ...(s.barangay ? { barangay: [s.barangay] } : {}) } as never, limit: ANALYTICS_LIMIT + 1 }, ['id']);
  const withId = new Set(rows.map((r) => r.account_id));
  return {
    issued: rows.length, by_status: { Active: rows.filter((r) => status(r) === 'Active').length, Suspended: rows.filter((r) => status(r) === 'Suspended').length, Expired: rows.filter((r) => status(r) === 'Expired').length },
    claimed: since ? claims.size : null,
    // Issued before recording began and never fetched since: we cannot tell whether it was opened (Q-53). Never guessed.
    not_claimed: since ? unclaimed.filter((r) => r.issued_at >= since).length : null,
    not_recorded: since ? unclaimed.filter((r) => r.issued_at < since).length : rows.length,
    recorded_since: since, claimed_basis: 'first_successful_fetch_of_own_digital_id' as const,
    verified_without_id: verified.filter((a) => !withId.has(a.id)).length,
  };
}

const AGE_BANDS: Array<[string, number, number]> = [['0-17', 0, 17], ['18-29', 18, 29], ['30-44', 30, 44], ['45-59', 45, 59], ['60+', 60, 200]];
export function ageOn(birthdate: string, today: string) {
  const [y, m, d] = birthdate.split('-').map(Number) as [number, number, number];
  const [ty, tm, td] = today.split('-').map(Number) as [number, number, number];
  return ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
}
async function demographics(req: FastifyRequest, tx: RepositoryFactory, s: Scope) {
  const rows = await accounts(tx, s);
  const today = manilaDate(req.server.deps.clock.now());
  const ages = [...AGE_BANDS.map(([l]) => l), 'Not recorded'];
  const sexes = [...SEX_VALUES, 'Not recorded'];
  const counts = ages.map(() => sexes.map(() => 0));
  for (const a of rows) {
    const age = a.birthdate ? ageOn(a.birthdate, today) : null;
    const r = age === null ? ages.length - 1 : AGE_BANDS.findIndex(([, lo, hi]) => age >= lo && age <= hi);
    const c = a.sex ? sexes.indexOf(a.sex) : sexes.length - 1;
    counts[r < 0 ? ages.length - 1 : r]![c < 0 ? sexes.length - 1 : c]!++;
  }
  return { basis: 'registered_residents_age_today' as const, age_by_sex: suppressTable(ages, sexes, counts) };
}

export async function residentAnalytics(req: FastifyRequest, q: { from?: string | undefined; to?: string | undefined; barangay_id?: string | undefined; compare?: 'previous' | undefined }) {
  const { person } = await requireStaff(req);
  if (!canOpenTab(person, 'residents')) throw new AppError(403, 'NO_ACCESS', 'No access to Residents');
  const range = rangeOf(req, q, 'created_at', DEFAULT_DAYS);
  const { store, clock } = req.server.deps;
  const at = clock.now().toISOString();
  const s: Scope = { person, barangay: await resolveBarangay(store, person, 'residents', q.barangay_id) };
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
      verification: comparedBlock(p.verification, (d) => ({ verified_in_range: d.verified_in_range, rejected_in_range: d.rejected_in_range, 'time_to_verify.median_days': d.time_to_verify.median_days })),
      funnel: comparedBlock(p.funnel, (d) => ({ signed_up: d.signed_up, submitted_verification: d.submitted_verification, verified: d.verified, id_issued: d.id_issued })),
    });
  }
  return {
    contract: 'resident-analytics-v1' as const, generated_at: at, timezone: 'Asia/Manila' as const, range, filters: { barangay_id: q.barangay_id ?? null },
    ...testData(req), compare,
    ...now,
    digital_id: await gate(ids, () => digitalIds(req, store, s)),
    channels: await gate(registry, () => channels(store, s)),
    households: await gate(sub('residents', 'Households'), () => households(store, s)),
    demographics: await gate(registry, () => demographics(req, store, s)),
    not_available: [
      { metric: 'population_share', reason: 'No census or population figure is used (Q-52): registered counts only' },
      { metric: 'resubmission_reasons', reason: 'The reason for a resubmission is free text, not a recorded category' },
      { metric: 'digital_id_opened_before_recording', reason: 'Whether an ID issued before recording began was opened is not known (Q-53)' },
    ],
  };
}
