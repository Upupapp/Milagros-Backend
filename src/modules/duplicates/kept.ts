import { C, type DuplicateCandidateRow, type ResidentAccountRow } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';

/**
 * A pair settled as the same person leaves its second account on record, blocked (26 Dec 2026). One account can be the second
 * one in several pairs, and the first one of a pair can itself have been settled as somebody's second. These say which account
 * a person really uses.
 */

/** The latest pair, other than `except`, that settled this account as somebody's second one: that pair's block stays on it. */
export async function heldBy(tx: RepositoryFactory, accountId: string, except?: string): Promise<DuplicateCandidateRow | null> {
  const pairs = await tx.repo(C.duplicateCandidates).find({ where: { b_account_id: accountId, status: 'settled', resolution: 'same' } });
  return pairs.filter((d) => d.id !== except).sort((x, y) => (y.decided_at ?? '').localeCompare(x.decided_at ?? ''))[0] ?? null;
}

/** The account that is kept for this one: itself, or where its settled pairs lead to. */
export async function keptAccount(tx: RepositoryFactory, account: ResidentAccountRow): Promise<ResidentAccountRow> {
  let kept = account;
  const seen = new Set([account.id]);
  while (kept.blocked) {
    const pair = await heldBy(tx, kept.id);
    if (!pair || seen.has(pair.a_account_id)) break;
    seen.add(pair.a_account_id);
    kept = await tx.repo(C.residentAccounts).require(pair.a_account_id);
  }
  return kept;
}
