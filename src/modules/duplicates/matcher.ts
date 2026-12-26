import { C, type DuplicateCandidateRow, type DuplicateRule, type ResidentAccountRow } from '../../data/collections.ts';
import type { Clock } from '../../ports/clock.ts';
import type { RepositoryFactory, UnitOfWork } from '../../ports/repository.ts';
import { accessLevelOf } from '../identity/access-level.ts';
import { nextReference } from '../reference/sequences.ts';
import { closedAtTheirRequest } from '../support/erasure.ts';

/**
 * Duplicate-account matcher (Sprint 11, plan §3): same name + birthdate + barangay (strong), same name + birthdate in
 * another barangay, or a shared mobile / email. Runs when an account registers and nightly over every account.
 * A pair is flagged once; a settled pair is not flagged again (reopen it instead).
 */
const norm = (s: string | null | undefined) =>
  (s ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z]/g, '');
/** The name the rules compare: first and last name, letters only (historical imports match file rows with it too). */
export const personNameKey = (first: string | null | undefined, last: string | null | undefined) => `${norm(first)}|${norm(last)}`;
const nameKey = (a: ResidentAccountRow) => personNameKey(a.first_name, a.last_name);
const digits = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '').slice(-10);

export function matchOf(x: ResidentAccountRow, y: ResidentAccountRow): { rule: DuplicateRule; fields: string[]; score: number } | null {
  const sameName = nameKey(x) === nameKey(y) && norm(x.first_name) !== '';
  const sameBirth = !!x.birthdate && x.birthdate === y.birthdate;
  const sameBrgy = x.barangay_id === y.barangay_id;
  const sameMobile = digits(x.mobile).length === 10 && digits(x.mobile) === digits(y.mobile);
  const sameEmail = !!x.email && x.email.toLowerCase() === (y.email ?? '').toLowerCase();
  const fields = [
    sameName && 'name',
    sameBirth && 'birthdate',
    sameBrgy && 'barangay',
    sameMobile && 'mobile',
    sameEmail && 'email',
  ].filter(Boolean) as string[];
  if (sameName && sameBirth && sameBrgy) return { rule: 'name_birthdate_barangay', fields, score: 100 };
  if (sameMobile) return { rule: 'mobile', fields, score: 90 };
  if (sameEmail) return { rule: 'email', fields, score: 90 };
  if (sameName && sameBirth) return { rule: 'name_birthdate', fields, score: 80 };
  return null;
}

/**
 * Which account is kept (a): the verified one, else one the resident signs in with over an imported registry record
 * (historical imports: the resident's own sign-up takes over from the imported copy), else the older sign-up.
 */
export function orderPair(x: ResidentAccountRow, y: ResidentAccountRow): [ResidentAccountRow, ResidentAccountRow] {
  const xv = accessLevelOf(x.status) === 'Verified';
  const yv = accessLevelOf(y.status) === 'Verified';
  if (xv !== yv) return xv ? [x, y] : [y, x];
  if (!!x.user_id !== !!y.user_id) return x.user_id ? [x, y] : [y, x];
  return x.created_at < y.created_at || (x.created_at === y.created_at && x.resident_no < y.resident_no) ? [x, y] : [y, x];
}

/**
 * Blocking keys: two accounts can only match under some rule if they share at least one key, because every rule
 * needs an equal name+birthdate, mobile or email. So candidates come from key buckets, never from all pairs.
 */
function blockingKeys(a: ResidentAccountRow): string[] {
  const keys: string[] = [];
  if (norm(a.first_name) !== '' && a.birthdate) keys.push(`nb:${nameKey(a)}|${a.birthdate}`);
  const m = digits(a.mobile);
  if (m.length === 10) keys.push(`m:${m}`);
  if (a.email) keys.push(`e:${a.email.toLowerCase()}`);
  return keys;
}

/** Key → accounts, in the order given. */
class BlockIndex {
  private readonly buckets = new Map<string, ResidentAccountRow[]>();
  private readonly pos = new Map<string, number>();
  constructor(accounts: ResidentAccountRow[]) {
    accounts.forEach((a, i) => {
      this.pos.set(a.id, i);
      for (const k of blockingKeys(a)) {
        const b = this.buckets.get(k);
        if (b) b.push(a);
        else this.buckets.set(k, [a]);
      }
    });
  }
  /** Other accounts sharing a key with `a`, in their original order (so references come out the same as a full scan). */
  candidates(a: ResidentAccountRow): ResidentAccountRow[] {
    const seen = new Map<string, ResidentAccountRow>();
    for (const k of blockingKeys(a)) for (const o of this.buckets.get(k) ?? []) if (o.id !== a.id) seen.set(o.id, o);
    return [...seen.values()].sort((x, y) => (this.pos.get(x.id) ?? 0) - (this.pos.get(y.id) ?? 0));
  }
}

/**
 * Register-time candidates from indexed reads: same birthdate (covers the name rules), the usual spellings of the
 * mobile (09…, +639…, 639…, 9…), and the email as typed or lower-cased. The nightly scan stays the complete check
 * (it blocks on normalised keys, so it also catches odd spellings this misses).
 */
async function candidatesFor(tx: RepositoryFactory, account: ResidentAccountRow): Promise<ResidentAccountRow[]> {
  const repo = tx.repo(C.residentAccounts);
  const lookups: Partial<ResidentAccountRow>[] = [];
  if (account.birthdate) lookups.push({ birthdate: account.birthdate });
  const m = digits(account.mobile);
  if (m.length === 10) for (const mobile of new Set([account.mobile!, `0${m}`, `+63${m}`, `63${m}`, m])) lookups.push({ mobile });
  if (account.email) for (const email of new Set([account.email, account.email.toLowerCase()])) lookups.push({ email });
  const pool = new Map<string, ResidentAccountRow>();
  for (const where of lookups) for (const r of await repo.find({ where })) if (r.id !== account.id) pool.set(r.id, r);
  const keys = new Set(blockingKeys(account));
  return [...pool.values()]
    .filter((o) => blockingKeys(o).some((k) => keys.has(k)))
    .sort((x, y) => x.created_at.localeCompare(y.created_at) || x.id.localeCompare(y.id));
}

/** Flags the pair once (in either order); null when it no longer matches or is already flagged or settled. */
async function flagPair(
  tx: RepositoryFactory,
  clock: Clock,
  account: ResidentAccountRow,
  o: ResidentAccountRow,
  by: 'register' | 'scan',
): Promise<DuplicateCandidateRow | null> {
  const m = matchOf(account, o);
  if (!m) return null;
  // An account that was deleted at the resident's request is no second account (26 Dec 2026): "Same person" would keep the
  // closed one and block their new record.
  if ((await closedAtTheirRequest(tx, account)) || (await closedAtTheirRequest(tx, o))) return null;
  const [a, b] = orderPair(account, o);
  const repo = tx.repo(C.duplicateCandidates);
  if ((await repo.findOne({ a_account_id: a.id, b_account_id: b.id })) || (await repo.findOne({ a_account_id: b.id, b_account_id: a.id })))
    return null;
  const at = clock.now().toISOString();
  return repo.insert({
    // Standards batch 4: DUP-YYYY-#### from the per-year counter (DUP-0019 before; flagged pairs keep theirs).
    ref: await nextReference(tx, clock, 'DUP'),
    a_account_id: a.id,
    b_account_id: b.id,
    barangay: b.barangay,
    barangay_id: b.barangay_id,
    match: m,
    detected_by: by,
    status: 'open',
    resolution: null,
    citizen_response: null,
    citizen_responded_at: null,
    merged_request_ids: [],
    decided_by_user_id: null,
    decided_by: null,
    decided_at: null,
    history: [{ what: `Flagged as a possible duplicate (${m.fields.join(', ')} match).`, by: 'System', at }],
  });
}

/** Flags every new pair the account forms with another account. Returns the new candidates. */
export async function matchAccount(
  tx: RepositoryFactory,
  clock: Clock,
  account: ResidentAccountRow,
  by: 'register' | 'scan',
): Promise<DuplicateCandidateRow[]> {
  const out: DuplicateCandidateRow[] = [];
  for (const o of await candidatesFor(tx, account)) {
    const made = await flagPair(tx, clock, account, o, by);
    if (made) out.push(made);
  }
  return out;
}

/**
 * Pairs the nightly scan flags per write unit (round 2, item 7, 23 Nov 2026). The scan used to be one unit of work over
 * every account, holding the write lock for all of it; now it reads in a read unit (no lock) and writes in units of
 * this many pairs, so a registration or a request filed meanwhile waits for one short batch at most.
 */
const SCAN_BATCH = 50;

/**
 * The nightly scan: every account against the accounts sharing a blocking key (O(n + pairs), not O(n²)). The accounts
 * are read in one read unit (a consistent snapshot, no write lock) and the matching pairs found there; each pair is then
 * flagged in a short write unit that reads both accounts again, so an account changed or removed since the read is
 * judged as it is now. Pairs are flagged in the order the single-unit scan flagged them, so references come out the
 * same. Returns how many it flagged.
 */
export async function scanAll(store: UnitOfWork, clock: Clock, batch = SCAN_BATCH): Promise<number> {
  const pairs = await store.read(async (tx) => {
    const all = await tx.repo(C.residentAccounts).all();
    const index = new BlockIndex(all);
    const seen = new Set<string>();
    const out: Array<[string, string]> = [];
    for (const a of all) {
      for (const o of index.candidates(a)) {
        if (!matchOf(a, o)) continue;
        const key = a.id < o.id ? `${a.id}\n${o.id}` : `${o.id}\n${a.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push([a.id, o.id]);
      }
    }
    return out;
  });
  let n = 0;
  for (let i = 0; i < pairs.length; i += batch) {
    n += await store.run(async (tx) => {
      const accounts = tx.repo(C.residentAccounts);
      let made = 0;
      for (const [aId, oId] of pairs.slice(i, i + batch)) {
        const a = await accounts.get(aId);
        const o = a ? await accounts.get(oId) : null;
        if (a && o && (await flagPair(tx, clock, a, o, 'scan'))) made++;
      }
      return made;
    });
  }
  return n;
}
