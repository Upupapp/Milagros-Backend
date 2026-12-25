import type { z } from 'zod';
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import type { canonicalFamily } from '../evacuees/identity.ts';
import { recipientAliases } from '../residents/identity-aliases.ts';
import { bodyHash } from '../relief-intake/service.ts';
import type { Claim, ManualDecision } from './schemas.ts';

type Family = Awaited<ReturnType<typeof canonicalFamily>>;

/** The head a pack is approved for, kept with the approval: this person, with this name. */
export const headOf = (family: Family) => bodyHash({ id: family.member_ids[0], name: family.display.members[0]!.name });

/**
 * Whether the family now is still the one a pack was approved for (R3, 25 Dec 2026). An approval was tied to every row of
 * the household record, so a newborn added or an address corrected stopped the pack at the desk. It holds while the head is
 * the same person with the same name, and everyone counted at the approval is still in the household record. Someone added
 * since who had a pack or a paper record of their own in this program stops it: two families became one, and it would get
 * two. The callers check the account, its owner and that it is verified.
 * `row`: the approval's claim; `counted`: the people it is linked to.
 */
export async function sameFamily(
  tx: RepositoryFactory,
  family: Family,
  decision: z.infer<typeof ManualDecision>,
  row: { program_key: string; claim: z.infer<typeof Claim>; approved_head?: string },
  counted: readonly { member_key: string }[],
): Promise<boolean> {
  if (family.fingerprint === decision.identity_fingerprint) return true;
  const head = family.member_ids[0]!;
  // Approvals from before 25 Dec 2026 have no head kept: they hold while the head's own record was not changed since.
  const sameHead = row.approved_head
    ? row.approved_head === headOf(family)
    : (await tx.repo(C.individuals).require(head)).updated_at < decision.recorded_at;
  if (!sameHead) return false;
  const people = row.claim.target.kind === 'canonical_person' ? [head] : family.member_ids,
    now = await recipientAliases(
      tx,
      people.map((id) => family.member_keys[id]!),
    ),
    before = [...new Set(counted.map((m) => m.member_key))];
  if (now.ambiguous || before.some((key) => !now.keys.includes(key))) return false;
  const added = now.keys.filter((key) => !before.includes(key));
  if (!added.length) return true;
  // What this family has itself, since the newborn came too, names someone counted as well: that is no other family's.
  const claims = tx.repo(C.reliefCoverageClaimMembers),
    records = tx.repo(C.reliefCoverageEntryMembers),
    of = (keys: string[]) => ({ where: { program_key: row.program_key }, in: { member_key: keys } }),
    ownPacks = new Set((await claims.find(of(before))).map((l) => l.claim_id)),
    ownRecords = new Set((await records.find(of(before))).map((l) => l.entry_id));
  if ((await records.find(of(added))).some((l) => !ownRecords.has(l.entry_id))) return false;
  const others = (await claims.find(of(added))).map((l) => l.claim_id).filter((id) => !ownPacks.has(id)),
    packs = await tx.repo(C.reliefCoverageClaims).find({ in: { id: [...new Set(others)] } });
  return packs.every((p) => p.claim.state === 'cancelled');
}
