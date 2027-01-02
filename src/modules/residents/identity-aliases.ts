import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';

/**
 * Two rows of one person without an account of their own, joined when households were combined (residents/combine.ts): both get the
 * alias `same:<the kept row's id>`, so what either row was given still counts as theirs. It is no account.
 */
const SAME_PERSON = 'same:';
export async function rememberSamePerson(tx: RepositoryFactory, keptId: string, goneId: string) {
  for (const id of [keptId, goneId]) await rememberMemberAlias(tx, { id, linked_account_id: `${SAME_PERSON}${keptId}` });
}

/** A resident's own record (`individuals`) with the account it belongs to. */
interface Holder {
  id: string;
  account_id: string;
}
/**
 * Two accounts of one person (duplicates/combined.ts, combine.ts): what either of them was given counts as theirs. They are joined
 * over the two people's own records, so no row stands beside two accounts and their family never reads as unclear. `line`: a
 * member's row that went from the one account to the other; it stands beside the kept one only.
 */
export async function rememberSameAccounts(tx: RepositoryFactory, kept: Holder, gone: Holder, line?: string) {
  for (const p of [kept, gone]) await rememberMemberAlias(tx, { id: p.id, linked_account_id: p.account_id });
  await rememberSamePerson(tx, kept.id, gone.id);
  const edge = line ? await tx.repo(C.canonicalMemberAliases).findOne({ member_id: line, account_id: gone.account_id }) : null;
  if (edge) await tx.repo(C.canonicalMemberAliases).delete(edge.id);
}
/** They are two people after all: from now on each of them counts alone. Whoever was settled into the second one stays with it. */
export async function forgetSameAccounts(tx: RepositoryFactory, goneId: string) {
  for (const edge of await tx.repo(C.canonicalMemberAliases).find({ where: { member_id: goneId } }))
    if (edge.account_id.startsWith(SAME_PERSON) && edge.account_id !== `${SAME_PERSON}${goneId}`)
      await tx.repo(C.canonicalMemberAliases).delete(edge.id);
}

/** Preserve only opaque identity edges, atomically with normal member linking/removal. */
export async function rememberMemberAlias(tx: RepositoryFactory, row: Record<string, unknown> | null) {
  if (typeof row?.id !== 'string' || typeof row.linked_account_id !== 'string') return;
  const edge = { member_id: row.id, account_id: row.linked_account_id };
  if (!(await tx.repo(C.canonicalMemberAliases).findOne(edge))) await tx.repo(C.canonicalMemberAliases).insert(edge);
}

/** Indexed closure includes current links for pre-existing rows; no historical absence inference. */
export async function recipientAliases(tx: RepositoryFactory, initial: string[]) {
  const keys = new Set(initial),
    pending = [...keys],
    edges = new Map<string, Set<string>>();
  const edge = (member: string, account: string) => {
    const accounts = edges.get(member) ?? new Set<string>();
    accounts.add(account);
    edges.set(member, accounts);
    for (const key of ['member:' + member, 'account:' + account])
      if (!keys.has(key)) {
        keys.add(key);
        pending.push(key);
      }
    if (keys.size > 500)
      throw new AppError(
        503,
        'IDENTITY_ALIAS_LIMIT',
        "The resident's full record history is needed and is not available. Try again shortly.",
      );
  };
  for (let i = 0; i < pending.length; i++) {
    const key = pending[i]!,
      account = key.startsWith('account:'),
      id = key.slice(key.indexOf(':') + 1);
    const rows = await tx.repo(C.canonicalMemberAliases).find({ where: account ? { account_id: id } : { member_id: id }, limit: 501 });
    if (rows.length > 500)
      throw new AppError(
        503,
        'IDENTITY_ALIAS_LIMIT',
        "The resident's full record history is needed and is not available. Try again shortly.",
      );
    for (const row of rows) edge(row.member_id, row.account_id);
    if (account) {
      const live = await tx.repo(C.familyMembers).find({ where: { linked_account_id: id }, limit: 501 });
      if (live.length > 500) throw new AppError(503, 'IDENTITY_ALIAS_LIMIT', 'Complete bounded current identity links required');
      for (const row of live) edge(row.id, id);
    } else if (key.startsWith('member:')) {
      const row = await tx.repo(C.familyMembers).get(id);
      if (row?.linked_account_id) edge(row.id, row.linked_account_id);
    }
  }
  return {
    keys: [...keys].sort(),
    edges: [...edges].sort(([a], [b]) => a.localeCompare(b)).map(([member, accounts]) => ({ member, accounts: [...accounts].sort() })),
    ambiguous: [...edges.values()].some((accounts) => [...accounts].filter((a) => !a.startsWith(SAME_PERSON)).length > 1),
  };
}
