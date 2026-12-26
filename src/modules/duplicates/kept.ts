import { C, type DuplicateCandidateRow, type ResidentAccountRow } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { closedAtTheirRequest } from '../support/erasure.ts';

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

/**
 * Of the records with somebody's name and birth date, the one they use now in this barangay; null when there is none. A closed
 * copy stands for the account that was kept, and one that was deleted at the resident's request stands in nobody's way.
 */
export async function recordInUse(
  tx: RepositoryFactory,
  namesakes: ResidentAccountRow[],
  barangayId: string | undefined,
): Promise<ResidentAccountRow | null> {
  for (const namesake of namesakes) {
    const kept = await keptAccount(tx, namesake);
    if (kept.barangay_id === barangayId && !(await closedAtTheirRequest(tx, kept))) return kept;
  }
  return null;
}
