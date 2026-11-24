import { C, type ResidentAccountRow, type VerificationSubmissionRow } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';

/**
 * v1.1.2 flags for staff views: the open info request (the latest submission is a Rejected one with `info_request`
 * and the account is not blocked, as on the citizen side) and the duplicate-pair state of each account.
 */
export async function residentFlags(tx: RepositoryFactory, accounts: ResidentAccountRow[]) {
  const ids = accounts.map((a) => a.id);
  const subs = ids.length ? await tx.repo(C.verificationSubmissions).find({ in: { account_id: ids } }) : [];
  const latest = new Map<string, VerificationSubmissionRow>();
  for (const s of subs) {
    const cur = latest.get(s.account_id);
    if (!cur || s.attempt > cur.attempt || (s.attempt === cur.attempt && s.created_at > cur.created_at)) latest.set(s.account_id, s);
  }
  const pairs = ids.length
    ? [
        ...(await tx.repo(C.duplicateCandidates).find({ in: { a_account_id: ids } })),
        ...(await tx.repo(C.duplicateCandidates).find({ in: { b_account_id: ids } })),
      ]
    : [];
  const out = new Map<
    string,
    {
      info_request: NonNullable<VerificationSubmissionRow['info_request']> | null;
      duplicate_status: 'open' | 'settled' | null;
      duplicate_id: string | null;
    }
  >();
  for (const a of accounts) {
    const l = latest.get(a.id);
    const info = l && l.status === 'Rejected' && l.info_request && !a.blocked ? (l.info_request ?? null) : null;
    const mine = pairs
      .filter((d) => d.a_account_id === a.id || d.b_account_id === a.id)
      .sort((x, y) => y.created_at.localeCompare(x.created_at));
    const open = mine.find((d) => d.status === 'open');
    out.set(a.id, {
      info_request: info,
      duplicate_status: open ? 'open' : mine.length ? 'settled' : null,
      duplicate_id: (open ?? mine[0])?.id ?? null,
    });
  }
  return out;
}
