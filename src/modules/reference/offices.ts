import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { findWithin } from '../../lib/row-limits.ts';

/** Words that differ between how a service definition names its office and the office directory (E2E1-04). */
const FILLER = new Set(['municipal', 'office', 'of', 'the', 'and', 'for']);
const core = (s: string) =>
  s
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((w) => w && !FILLER.has(w))
    .join(' ');

/**
 * The office a service definition's `office` label names: by key, then by exact name, then by the same name once
 * "Municipal", "Office", "of", "the", "and"/"&" and "for" are set aside ("Office of the Municipal Mayor" is "Office of the
 * Mayor"; "Municipal Disaster Risk Reduction and Management Office" is the MDRRMO). The last step counts only when
 * exactly one office matches, so a label is never guessed; anything else is null (not in the office directory).
 */
export async function resolveOfficeLabel(tx: RepositoryFactory, label: string) {
  const offices = tx.repo(C.offices);
  const exact = (await offices.findOne({ key: label.toLowerCase() })) ?? (await offices.findOne({ name: label }));
  if (exact) return exact;
  const want = core(label);
  if (!want) return null;
  // Every office (round 2 item 8: the first 501 only, before); a match past the bound would be a guess, so refuse.
  const hits = (await findWithin(offices, {}, 2000, 'offices')).filter((o) => core(o.name) === want);
  return hits.length === 1 ? hits[0]! : null;
}
