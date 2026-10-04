import { C, type DuplicateCandidateRow, type DuplicateRule, type ResidentAccountRow } from '../../data/collections.ts';
import type { Clock } from '../../ports/clock.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { accessLevelOf } from '../identity/access-level.ts';

/**
 * Duplicate-account matcher (Sprint 11, plan §3): same name + birthdate + barangay (strong), same name + birthdate in
 * another barangay, or a shared mobile / email. Runs when an account registers and nightly over every account.
 * A pair is flagged once; a settled pair is not flagged again (reopen it instead).
 */
const norm = (s: string | null | undefined) => (s ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z]/g, '');
const nameKey = (a: ResidentAccountRow) => `${norm(a.first_name)}|${norm(a.last_name)}`;
const digits = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '').slice(-10);

export function matchOf(x: ResidentAccountRow, y: ResidentAccountRow): { rule: DuplicateRule; fields: string[]; score: number } | null {
  const sameName = nameKey(x) === nameKey(y) && norm(x.first_name) !== '';
  const sameBirth = !!x.birthdate && x.birthdate === y.birthdate;
  const sameBrgy = x.barangay_id === y.barangay_id;
  const sameMobile = digits(x.mobile).length === 10 && digits(x.mobile) === digits(y.mobile);
  const sameEmail = !!x.email && x.email.toLowerCase() === (y.email ?? '').toLowerCase();
  const fields = [sameName && 'name', sameBirth && 'birthdate', sameBrgy && 'barangay', sameMobile && 'mobile', sameEmail && 'email'].filter(Boolean) as string[];
  if (sameName && sameBirth && sameBrgy) return { rule: 'name_birthdate_barangay', fields, score: 100 };
  if (sameMobile) return { rule: 'mobile', fields, score: 90 };
  if (sameEmail) return { rule: 'email', fields, score: 90 };
  if (sameName && sameBirth) return { rule: 'name_birthdate', fields, score: 80 };
  return null;
}

/** Which account is kept (a): the verified one, else the older sign-up. */
export function orderPair(x: ResidentAccountRow, y: ResidentAccountRow): [ResidentAccountRow, ResidentAccountRow] {
  const xv = accessLevelOf(x.status) === 'Verified';
  const yv = accessLevelOf(y.status) === 'Verified';
  if (xv !== yv) return xv ? [x, y] : [y, x];
  return x.created_at < y.created_at || (x.created_at === y.created_at && x.resident_no < y.resident_no) ? [x, y] : [y, x];
}

async function nextRef(tx: RepositoryFactory): Promise<string> {
  const n = (await tx.repo(C.duplicateCandidates).count()) + 1;
  return `DUP-${String(n).padStart(4, '0')}`;
}

/** Flags every new pair the account forms with another account. Returns the new candidates. */
export async function matchAccount(tx: RepositoryFactory, clock: Clock, account: ResidentAccountRow, by: 'register' | 'scan', all?: ResidentAccountRow[]): Promise<DuplicateCandidateRow[]> {
  const others = (all ?? (await tx.repo(C.residentAccounts).all())).filter((o) => o.id !== account.id);
  const out: DuplicateCandidateRow[] = [];
  for (const o of others) {
    const m = matchOf(account, o);
    if (!m) continue;
    const [a, b] = orderPair(account, o);
    const repo = tx.repo(C.duplicateCandidates);
    if ((await repo.findOne({ a_account_id: a.id, b_account_id: b.id })) || (await repo.findOne({ a_account_id: b.id, b_account_id: a.id }))) continue;
    const at = clock.now().toISOString();
    out.push(await repo.insert({
      ref: await nextRef(tx), a_account_id: a.id, b_account_id: b.id, barangay: b.barangay, barangay_id: b.barangay_id, match: m, detected_by: by,
      status: 'open', resolution: null, citizen_response: null, citizen_responded_at: null, merged_request_ids: [], decided_by_user_id: null, decided_by: null,
      decided_at: null, history: [{ what: `Flagged as a possible duplicate (${m.fields.join(', ')} match).`, by: 'System', at }],
    }));
  }
  return out;
}

/** The nightly scan: every account against every other (O(n²) is fine for one municipality's demo data; indexed in Postgres later). */
export async function scanAll(tx: RepositoryFactory, clock: Clock): Promise<number> {
  const all = await tx.repo(C.residentAccounts).all();
  let n = 0;
  for (const a of all) n += (await matchAccount(tx, clock, a, 'scan', all)).length;
  return n;
}
