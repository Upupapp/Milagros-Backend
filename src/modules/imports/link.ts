/**
 * Historical imports (Kim, 20 Nov 2026): linking an imported past Tulong record to the resident it was for.
 *
 * A record is linked when the import finds exactly one confident match, when staff link it by hand
 * (POST /staff/requests/{id}/link-resident), or later by itself: when a resident record with a confident match is created
 * (a registry import is finished, or a resident signs up in the app). Confident: the same first and last name and
 * birthdate, or, when the file had no birthdate, the same name in the same barangay with nobody else of that name there.
 */
import type { FastifyRequest } from 'fastify';
import { C, type RequestRow, type ResidentAccountRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { can } from '../access/engine.ts';
import { denyMissingAction, requireStaff } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { personNameKey } from '../duplicates/matcher.ts';
import { fullName } from '../../lib/format-name.ts';
import { requestForStaff, staffDetailDto } from '../requests/staff.ts';
import { splitFullName } from './fields.ts';

export const accountNameKey = (a: Pick<ResidentAccountRow, 'first_name' | 'last_name'>) => personNameKey(a.first_name, a.last_name);

/** A name's words, letters only ("Ma. Luisa" → ma, luisa). */
const wordsOf = (s: string | null | undefined) =>
  (s ?? '')
    .split(/[\s.,-]+/)
    .map((w) => personNameKey(w, '').slice(0, -1))
    .filter(Boolean);
export interface NameParts {
  first: string;
  middle?: string | null;
  last: string;
}
/**
 * Esperanza's rule (ResidentMatcher): the same surname, and every first-name word of each side is a given name of the
 * other (its first or middle name). "Rogelio Mendoza Bautista" read from one column (first "Rogelio Mendoza") is the
 * registry's first "Rogelio", middle "Mendoza", last "Bautista"; "Juan Carlos Cruz" is not "Juan Cruz".
 */
export function namesAgree(a: NameParts, b: NameParts): boolean {
  const la = personNameKey('', a.last),
    lb = personNameKey('', b.last);
  if (la === '|' || la !== lb) return false;
  const af = wordsOf(a.first),
    bf = wordsOf(b.first);
  if (!af.length || !bf.length) return false;
  const ag = [...af, ...wordsOf(a.middle)],
    bg = [...bf, ...wordsOf(b.middle)];
  return af.every((w) => bg.includes(w)) && bf.every((w) => ag.includes(w));
}
/** The key that finds candidates: the first given-name word and the surname (namesAgree then decides). */
export const matchKey = (first: string | null | undefined, last: string | null | undefined) =>
  `${wordsOf(first)[0] ?? ''}${personNameKey('', last)}`;
export const accountMatchKey = (a: Pick<ResidentAccountRow, 'first_name' | 'last_name'>) => matchKey(a.first_name, a.last_name);
export const accountParts = (a: Pick<ResidentAccountRow, 'first_name' | 'middle_name' | 'last_name'>): NameParts => ({
  first: a.first_name,
  middle: a.middle_name ?? null,
  last: a.last_name,
});
/** The accounts of a barangay whose name agrees with these parts (Esperanza's rule). */
export async function namesakesIn(tx: RepositoryFactory, barangayId: string, parts: NameParts): Promise<ResidentAccountRow[]> {
  const key = matchKey(parts.first, parts.last);
  return (await tx.repo(C.residentAccounts).find({ where: { barangay_id: barangayId } })).filter(
    (a) => accountMatchKey(a) === key && namesAgree(parts, accountParts(a)),
  );
}

/** Links the record to the account, notes it in the record's history, and moves its payout with it. */
async function linkRequest(
  tx: RepositoryFactory,
  r: RequestRow,
  account: ResidentAccountRow,
  note: { remarks: string; actor: string; by_user_id: string | null; at: string },
): Promise<RequestRow> {
  const updated = await tx.repo(C.requests).update(
    r.id,
    {
      applicant_account_id: account.id,
      applicant_user_id: account.user_id,
      applicant_name: fullName(account),
      link_key: null,
      status_history: [
        ...r.status_history,
        { status: r.status, at: note.at, remarks: note.remarks, actor: note.actor, by_user_id: note.by_user_id, kind: 'note' },
      ],
    },
    r.version,
  );
  const payout = await tx.repo(C.tulongPayouts).findOne({ request_id: r.id });
  if (payout) await tx.repo(C.tulongPayouts).update(payout.id, { account_id: account.id, user_id: account.user_id });
  return updated;
}

/** Links every unlinked imported record this account is a confident match for. Returns how many. */
export async function linkImportedRequests(tx: RepositoryFactory, account: ResidentAccountRow, at: string): Promise<number> {
  const key = accountMatchKey(account);
  if (key.startsWith('|') || key.endsWith('|')) return 0;
  let n = 0;
  let unique: boolean | null = null;
  // Records keyed by the first given-name word (24 Nov 2026), and older ones keyed by the whole first name.
  const found = new Map<string, RequestRow>();
  for (const k of new Set([key, accountNameKey(account)]))
    for (const r of await tx.repo(C.requests).find({ where: { link_key: k } })) found.set(r.id, r);
  for (const r of found.values()) {
    if (r.applicant_account_id || r.source !== 'Imported' || !r.imported) continue;
    if (!namesAgree(splitFullName(r.imported.name_in_file), accountParts(account))) continue;
    const byBirthdate = r.imported.birthdate !== null;
    if (byBirthdate ? r.imported.birthdate !== account.birthdate : r.barangay_id !== account.barangay_id) continue;
    if (!byBirthdate) {
      unique ??= (await namesakesIn(tx, account.barangay_id, accountParts(account))).length === 1;
      if (!unique) continue;
    }
    await linkRequest(tx, r, account, {
      remarks: `Linked to resident ${account.resident_no} (same name and ${byBirthdate ? 'date of birth' : 'barangay'}).`,
      actor: 'System',
      by_user_id: null,
      at,
    });
    n++;
  }
  return n;
}

const LINK_ACTION = 'Import past records';

/**
 * POST /staff/requests/{id}/link-resident: staff link an imported past Tulong record to a resident (or move it to
 * another one). Needs Import past records on its programme; one audit row (request.link_resident).
 */
export async function linkResidentByStaff(req: FastifyRequest, id: string, body: { expected_version: number; account_id: string }) {
  const ctx = await requireStaff(req);
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const r = await requestForStaff(tx, ctx.person, id);
    if (r.source !== 'Imported' || r.kind !== 'tulong')
      throw new AppError(409, 'NOT_IMPORTED', 'Only an imported past Tulong record can be linked to a resident here.');
    if (!can(ctx.person, r.kind, r.item, LINK_ACTION)) throw denyMissingAction(r.kind, r.item, LINK_ACTION);
    assertVersion('request', r, body.expected_version);
    const account = await tx.repo(C.residentAccounts).get(body.account_id);
    if (!account) throw new AppError(404, 'NOT_FOUND', 'This resident is not in the registry.');
    if (r.applicant_account_id === account.id) {
      markNoChange(req);
      return staffDetailDto(tx, ctx, r, clock.now());
    }
    const updated = await linkRequest(tx, r, account, {
      remarks: `Linked to resident ${account.resident_no} by ${ctx.actor.name}.`,
      actor: ctx.actor.name,
      by_user_id: ctx.user.id,
      at: clock.now().toISOString(),
    });
    await appendAudit(tx, req, {
      action: 'request.link_resident',
      entity: 'request',
      entity_id: r.id,
      before: { applicant_account_id: r.applicant_account_id, applicant_name: r.applicant_name },
      after: { applicant_account_id: account.id, resident_no: account.resident_no, applicant_name: updated.applicant_name },
    });
    return staffDetailDto(tx, ctx, updated, clock.now());
  });
}
