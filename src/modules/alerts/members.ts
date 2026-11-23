/**
 * BE-16: what the portal's Advisories › Audiences page needs to keep a community's members, on top of the existing
 * community and membership writes (`targeting.ts`): who is in a community now, how many, and which residents of its
 * barangay can be added. All three run under the same office and barangay scope as the community itself
 * (`communityScope`, action "Manage advisory targeting") and return a minimal identity: no phone, email or address.
 */
import type { FastifyRequest } from 'fastify';
import { C, type AlertCommunityRow, isClaimed } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { communityScope, communityVisible } from './access.ts';
import { currentMembership } from './audience.ts';
import { assertWithin } from '../../lib/row-limits.ts';

const MANAGE = 'Manage advisory targeting';
const displayName = (a: { first_name: string; last_name: string; suffix?: string | null }) =>
  [a.first_name, a.last_name, a.suffix].filter(Boolean).join(' ');

/** Active memberships per community: the member count the audience list shows. */
export async function memberCounts(tx: RepositoryFactory, items: AlertCommunityRow[]) {
  return Promise.all(
    items.map(async (c) => ({ ...c, member_count: await tx.repo(C.alertMemberships).count({ community_id: c.id, active: true }) })),
  );
}

/** One page of a community's active members, oldest first, with the total. */
export async function listMembers(req: FastifyRequest, tx: RepositoryFactory, id: string, query: { limit: number; cursor?: string }) {
  const { community } = await communityScope(req, tx, id, MANAGE);
  const page = await tx.repo(C.alertMemberships).list({ ...query, where: { community_id: community.id, active: true } });
  const now = req.server.deps.clock.now().toISOString();
  const items = await Promise.all(
    page.items.map(async (m) => {
      const { current, account } = await currentMembership(tx, m, community, now);
      return {
        user_id: m.user_id,
        membership_id: m.id,
        version: m.version,
        display_name: account ? displayName(account) : 'Account no longer registered',
        purok: account?.purok ?? null,
        resident_no: account?.resident_no ?? '',
        current,
        checked_at: m.provenance.checked_at,
        expires_at: m.provenance.expires_at,
      };
    }),
  );
  return {
    items,
    next_cursor: page.next_cursor,
    total: await tx.repo(C.alertMemberships).count({ community_id: community.id, active: true }),
  };
}

/**
 * Registered resident accounts in the community's barangay whose name contains `q` (at least 2 letters), at most 20,
 * by last then first name. Turned-off and blocked accounts are left out: they cannot be added. Each carries its
 * membership of this community (the `expected_version` to change it) and all its memberships (BE-21).
 */
export async function searchCandidates(req: FastifyRequest, tx: RepositoryFactory, id: string, q: string) {
  const { ctx, community, barangay } = await communityScope(req, tx, id, MANAGE);
  const needle = q.trim().toLowerCase().replace(/\s+/g, ' ');
  if (needle.length < 2)
    throw new AppError(400, 'VALIDATION_FAILED', 'Type at least 2 letters of the name', [
      { path: '/q', message: 'Type at least 2 letters of the name' },
    ]);
  const accounts = (
    await tx.repo(C.residentAccounts).find({ where: { barangay: barangay.name }, in: { import_id: [undefined] }, limit: 5001 })
  ).filter(isClaimed);
  assertWithin(accounts.length, 5000, 'resident accounts', {
    message: 'There are more than 5000 accounts in this barangay to search. Type more of the name.',
  });
  const matches = accounts
    .filter(
      (a) =>
        a.barangay_id === community.barangay_id &&
        !a.blocked &&
        [displayName(a), [a.first_name, a.middle_name, a.last_name].filter(Boolean).join(' '), a.resident_no].some((t) =>
          t.toLowerCase().includes(needle),
        ),
    )
    .sort(
      (a, b) =>
        a.last_name.localeCompare(b.last_name) || a.first_name.localeCompare(b.first_name) || a.resident_no.localeCompare(b.resident_no),
    );
  const users = new Map((await tx.repo(C.users).find({ in: { id: matches.map((a) => a.user_id) } })).map((u) => [u.id, u]));
  const out = [];
  for (const a of matches) {
    const u = users.get(a.user_id);
    if (!u || u.kind !== 'citizen' || u.disabled_at) continue;
    // BE-21: every community the resident is in (or was: inactive), oldest first; `membership` is the one of this community.
    const memberships = [];
    for (const m of await tx.repo(C.alertMemberships).find({ where: { user_id: a.user_id } })) {
      const c = await tx.repo(C.alertCommunities).get(m.community_id);
      const b = c ? await tx.repo(C.barangays).get(c.barangay_id) : null;
      memberships.push({
        community_id: m.community_id,
        community_name: c && b && communityVisible(ctx.person.scope, ctx.offices, c, b.name) ? c.name : null,
        version: m.version,
        active: m.active,
      });
    }
    out.push({
      user_id: a.user_id,
      display_name: displayName(a),
      purok: a.purok ?? null,
      resident_no: a.resident_no,
      account_status: a.status,
      membership: memberships.find((m) => m.community_id === community.id) ?? null,
      memberships,
    });
    if (out.length === 20) break;
  }
  return { items: out };
}
