import {
  C,
  type AlertRow,
  type AlertCommunityRow,
  type AlertMembershipRow,
  type UserRow,
  type ResidentAccountRow,
  type ClaimedAccount,
  isClaimed,
} from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { hash } from '../damage/service.ts';
import { phoneDevices } from '../identity/devices.ts';
import type { ContentType } from './schemas.ts';
import { assertWithin, findWithin, within } from '../../lib/row-limits.ts';
/** The residents one advisory reaches, at most (as for its audience): past it, 409 TOO_MANY_RECORDS, never a partial list. */
const REACH_MAX = 5000;
export const normalizedContent = (c: ContentType): ContentType => ({
  ...c,
  // Owner (13 Dec 2026): left out or blank is stored as null, so a draft's content has one shape.
  authority_source: c.authority_source || null,
  protective_action: c.protective_action || null,
  assistance: c.assistance || null,
  assistance_source: c.assistance_source || null,
  source_url: c.source_url || null,
  community_ids: [...c.community_ids].sort(),
  issued_at: new Date(c.issued_at).toISOString(),
  expires_at: new Date(c.expires_at).toISOString(),
});
export const currentProvenance = (p: { checked_at: string; expires_at: string }, now: string) => p.checked_at <= now && p.expires_at > now;
export function validateProvenance(p: { checked_at: string; expires_at: string }, now: string) {
  if (!currentProvenance(p, now) || p.expires_at <= p.checked_at || Date.parse(p.expires_at) - Date.parse(p.checked_at) > 366 * 86400000)
    throw new AppError(400, 'INVALID_TARGETING_TIME', 'Targeting source must be checked, nonfuture, currently valid and at most366 days');
}
export const accountFingerprint = (u: UserRow, a: ResidentAccountRow) =>
  hash({
    user_id: u.id,
    disabled_at: u.disabled_at,
    account_id: a.id,
    account_version: a.version,
    barangay_id: a.barangay_id,
    blocked: a.blocked,
    status: a.status,
  });
export async function currentMembership(tx: RepositoryFactory, m: AlertMembershipRow, c: AlertCommunityRow, now: string) {
  const user = await tx.repo(C.users).get(m.user_id);
  const account = await tx.repo(C.residentAccounts).findOne({ user_id: m.user_id });
  const current = !!(
    c.active &&
    m.active &&
    currentProvenance(c.provenance, now) &&
    currentProvenance(m.provenance, now) &&
    user &&
    user.kind === 'citizen' &&
    !user.disabled_at &&
    account &&
    !account.blocked &&
    account.barangay_id === c.barangay_id &&
    m.account_fingerprint === accountFingerprint(user, account)
  );
  return { current, user, account };
}
export async function audience(tx: RepositoryFactory, c: ContentType, now: string) {
  const communities: AlertCommunityRow[] = [];
  for (const id of c.community_ids) communities.push(await tx.repo(C.alertCommunities).require(id));
  const bs = await tx.repo(C.barangays).find({});
  const barangays = c.audience === 'municipality_public' ? bs : bs.filter((b) => communities.some((x) => x.barangay_id === b.id));
  const accounts = (
    await tx.repo(C.residentAccounts).find({ in: { barangay_id: barangays.map((b) => b.id), import_id: [undefined] }, limit: 5001 })
  ).filter(isClaimed);
  assertWithin(accounts.length, 5000, 'resident accounts', {
    message: 'Local bounded audience supports5000 registered accounts; unavailable is not zero reach',
  });
  const users = await tx.repo(C.users).find({ in: { id: accounts.map((a) => a.user_id) } });
  const userMap = new Map(users.map((u) => [u.id, u]));
  const memberships = await tx.repo(C.alertMemberships).find({ in: { community_id: c.community_ids }, limit: 5001 });
  assertWithin(memberships.length, 5000, 'resident accounts', { message: 'Local membership limit5000 reached' });
  // BE-21: a resident may hold memberships of several targeted communities. Each account is still read once, so the
  // eligible list (inbox notice, push, SMS) and the totals count a resident once; a community's own coverage counts its
  // current members. A resident with one targeted membership keeps the fingerprint entry it had before BE-21, so
  // advisories approved earlier stay approved; a second targeted membership adds to it (and needs approving again).
  const membershipsByUser = new Map<string, AlertMembershipRow[]>();
  for (const m of [...memberships].sort((a, b) => a.id.localeCompare(b.id)))
    membershipsByUser.set(m.user_id, [...(membershipsByUser.get(m.user_id) ?? []), m]);
  const communityMap = new Map(communities.map((x) => [x.id, x]));
  const eligible: ClaimedAccount[] = [];
  const fingerprints: unknown[] = [];
  const currentMemberships = new Set<string>();
  const heldBy = new Map<string, string[]>();
  let unresolved = 0;
  /** E2E 10 Dec 2026: the residents none of the targeted communities reaches, per barangay, for each community's figure. */
  const unresolvedIn = new Map<string, number>();
  for (const a of accounts) {
    const u = userMap.get(a.user_id);
    if (!u || u.kind !== 'citizen' || u.disabled_at || a.blocked) continue;
    if (c.audience === 'municipality_public') {
      eligible.push(a);
      continue;
    }
    const held = membershipsByUser.get(a.user_id) ?? [];
    const states: boolean[] = [];
    for (const m of held) {
      const community = communityMap.get(m.community_id);
      const ok = !!(community && (await currentMembership(tx, m, community, now)).current);
      states.push(ok);
      if (ok) currentMemberships.add(m.id);
    }
    const current = states.some(Boolean);
    const m = held[0];
    if (current)
      heldBy.set(
        a.user_id,
        held.filter((_, i) => states[i]).map((x) => x.community_id),
      );
    fingerprints.push([
      a.user_id,
      m?.id ?? null,
      m?.version ?? null,
      m?.community_id ?? null,
      accountFingerprint(u, a),
      current,
      ...held.slice(1).map((x, i) => [x.id, x.version, x.community_id, states[i + 1]]),
    ]);
    if (current) eligible.push(a);
    else {
      unresolved++;
      unresolvedIn.set(a.barangay_id, (unresolvedIn.get(a.barangay_id) ?? 0) + 1);
    }
  }
  const { muted, deviceUsers } = await channels(tx, eligible);
  const template = await tx.repo(C.notificationTemplates).findOne({ key: 'advisory.published' });
  const templatePaused = c.level !== 'danger' && template?.status === 'Paused';
  const coverage = communities.map((community) => {
    const members = memberships.filter((m) => m.community_id === community.id && currentMemberships.has(m.id));
    const ids = new Set(members.map((m) => m.user_id));
    const ready = community.active && currentProvenance(community.provenance, now);
    return {
      community_id: community.id,
      current: ready,
      reason: ready ? null : 'community_source_unavailable_or_expired',
      known_registered_eligible: members.length,
      // The residents with the app in this community's barangay whom no targeted community reaches (no current
      // membership of any of them). Two communities in one barangay share the figure; the total counts each resident once.
      unresolved_registered: unresolvedIn.get(community.barangay_id) ?? 0,
      missing_phone: eligible.filter((a) => ids.has(a.user_id) && !a.mobile).length,
      missing_device: members.filter((m) => !deviceUsers.has(m.user_id)).length,
      muted_push: c.level === 'danger' ? 0 : members.filter((m) => muted.has(m.user_id)).length,
      paused_push: templatePaused ? members.length : 0,
      provider_delivered: null,
      outreach_confirmed: false,
    };
  });
  const fingerprint = hash({
    content_scope: [c.office_id, c.audience, c.community_ids],
    communities: communities
      .map((x) => [x.id, x.version, x.active, currentProvenance(x.provenance, now)])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    memberships: fingerprints.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  });
  return {
    dto: {
      captured_at: now,
      fingerprint,
      current: coverage.every((x) => x.current),
      complete_population: 'unknown' as const,
      known_registered_eligible: eligible.length,
      unresolved_registered: unresolved,
      communities: coverage,
      template_paused: templatePaused,
      source:
        'Current registered resident accounts plus the community memberships recorded for this advisory. This is not the whole population, and it does not say how many people a provider reached.',
      provider: 'unavailable' as const,
    },
    eligible,
    muted,
    deviceUsers,
    templatePaused,
    heldBy,
  };
}
/** Who of these residents muted general advisories, and who has a phone registered for push. */
async function channels(tx: RepositoryFactory, eligible: readonly ClaimedAccount[]) {
  const prefs = await tx.repo(C.notificationPreferences).find({ in: { user_id: eligible.map((a) => a.user_id) } });
  const muted = new Set(prefs.filter((p) => p.channels.general_advisories === false).map((p) => p.user_id));
  const devices = phoneDevices(await tx.repo(C.devices).find({ in: { user_id: eligible.map((a) => a.user_id) } }));
  const deviceUsers = new Set(devices.map((d) => d.user_id));
  return { muted, deviceUsers };
}
/**
 * BE-24 (owner, 19 Nov 2026): the residents a published advisory reached, read from its recipient snapshot. An account
 * that has since been disabled, blocked or is no longer a citizen account is left out (as it is from any audience).
 * Audience changes after publication do not take the advisory away from anyone, but `left` lists the recipients who
 * hold no active membership of any targeted audience now (removed since): a later send does not text them (owner,
 * 19 Nov 2026). Municipality-wide advisories have no memberships, so nobody leaves them.
 */
async function publishedRecipients(tx: RepositoryFactory, a: AlertRow) {
  // Round 2 item 8: every recipient or a refusal. These reads used to stop at 5,001 rows without a word, so a later send
  // could miss residents the advisory had reached.
  const rows = await findWithin(tx.repo(C.alertRecipients), { where: { advisory_id: a.id } }, REACH_MAX, 'advisory recipients');
  const accounts = (
    rows.length
      ? await findWithin(tx.repo(C.residentAccounts), { in: { user_id: rows.map((r) => r.user_id) } }, REACH_MAX, 'resident accounts')
      : []
  ).filter(isClaimed);
  const users = new Map(
    (accounts.length ? await tx.repo(C.users).find({ in: { id: accounts.map((x) => x.user_id) } }) : []).map((u) => [u.id, u]),
  );
  const eligible = accounts.filter((x) => {
    const u = users.get(x.user_id);
    return !!u && u.kind === 'citizen' && !u.disabled_at && !x.blocked;
  });
  const left = new Set<string>();
  if (a.content.audience === 'communities' && eligible.length) {
    const active = new Set(
      within(
        await tx
          .repo(C.alertMemberships)
          .find({ in: { user_id: eligible.map((x) => x.user_id), community_id: a.content.community_ids }, limit: REACH_MAX * 27 + 1 }),
        REACH_MAX * 27,
        'audience memberships',
      )
        .filter((m) => m.active)
        .map((m) => m.user_id),
    );
    for (const x of eligible) if (!active.has(x.user_id)) left.add(x.user_id);
  }
  return { eligible, left, ...(await channels(tx, eligible)) };
}
/**
 * Whether the advisory may be read as current, and who it reaches.
 *
 * Not yet published (BE-21 rule, unchanged): its approval holds only while the audience still has the fingerprint it
 * was approved with, so any audience change needs approving again before it is published.
 * Published (BE-24, owner 19 Nov 2026): it keeps the approval it was published with whatever happens to its audiences
 * afterwards, and it reaches the residents it reached at publication (`alert_recipients`), not the audience as it is now.
 * Withdrawal and expiry end it as before.
 */
export async function applicable(tx: RepositoryFactory, a: AlertRow, now: string) {
  const result = await audience(tx, a.content, now);
  const valid = a.content.issued_at <= now && a.content.expires_at > now && !['Withdrawn', 'Superseded'].includes(a.state);
  if (a.state === 'Published' && a.publication) {
    const fingerprint = a.publication.audience_fingerprint;
    return {
      ...result,
      ...(await publishedRecipients(tx, a)),
      fingerprint,
      snapshot: true,
      approved: !!(
        a.approval &&
        a.approval.content_revision === a.content_revision &&
        a.approval.audience_fingerprint === fingerprint &&
        valid
      ),
    };
  }
  return {
    ...result,
    left: new Set<string>(),
    fingerprint: result.dto.fingerprint,
    snapshot: false,
    approved: !!(
      a.approval &&
      a.approval.content_revision === a.content_revision &&
      a.approval.audience_fingerprint === result.dto.fingerprint &&
      result.dto.current &&
      valid
    ),
  };
}
/**
 * BE-24: at publication, records who the advisory reached (one row per resident, with the targeted audiences they were
 * in) and the audience fingerprint it was approved with. A re-publication after a new review adds the residents it now
 * reaches; nobody already recorded is removed.
 */
export async function recordPublication(
  tx: RepositoryFactory,
  a: AlertRow,
  scope: { eligible: readonly ClaimedAccount[]; heldBy: ReadonlyMap<string, string[]>; dto: { fingerprint: string } },
  at: string,
) {
  const repo = tx.repo(C.alertRecipients);
  const known = new Set((await findWithin(repo, { where: { advisory_id: a.id } }, REACH_MAX, 'advisory recipients')).map((r) => r.user_id));
  for (const x of scope.eligible)
    if (!known.has(x.user_id)) {
      await repo.insert({
        advisory_id: a.id,
        content_revision: a.content_revision,
        user_id: x.user_id,
        community_ids: [...(scope.heldBy.get(x.user_id) ?? [])].sort(),
        published_at: at,
      });
      known.add(x.user_id);
    }
  return { audience_fingerprint: scope.dto.fingerprint, recipient_count: known.size, captured_at: at, source: 'publish' as const };
}
