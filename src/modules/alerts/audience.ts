import {
  C,
  type AlertRow,
  type AlertCommunityRow,
  type AlertMembershipRow,
  type UserRow,
  type ResidentAccountRow,
  type ClaimedAccount,
} from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { hash } from '../damage/service.ts';
import { phoneDevices } from '../identity/devices.ts';
import type { ContentType } from './schemas.ts';
/**
 * What an audience needs of each resident account, its user and its memberships. An advisory reaches everyone it is
 * addressed to however many they are (it used to be refused past 5,000 accounts), so only these fields are read, in a
 * fixed number of queries, never one per resident.
 */
const ACCOUNT_FIELDS = ['id', 'version', 'user_id', 'barangay_id', 'barangay', 'mobile', 'blocked', 'status'] as const;
type AccountFacts = Pick<ResidentAccountRow, (typeof ACCOUNT_FIELDS)[number]>;
export type Reached = Pick<ClaimedAccount, (typeof ACCOUNT_FIELDS)[number]>;
const USER_FIELDS = ['id', 'kind', 'disabled_at'] as const;
type UserFacts = Pick<UserRow, (typeof USER_FIELDS)[number]>;
const MEMBERSHIP_FIELDS = ['id', 'version', 'community_id', 'user_id', 'active', 'provenance', 'account_fingerprint'] as const;
type MembershipFacts = Pick<AlertMembershipRow, (typeof MEMBERSHIP_FIELDS)[number]>;
const collator = new Intl.Collator();
/** `a.localeCompare(b)`, with the collator made once: an audience compares tens of thousands of strings. */
const compare = (a: string, b: string) => collator.compare(a, b);
/** `isClaimed` for the fields read here: an account someone signs in with. */
const claimed = (a: AccountFacts): a is Reached => typeof a.user_id === 'string' && a.user_id !== '';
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
export const accountFingerprint = (u: UserFacts, a: AccountFacts) =>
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
  return { current: holds(m, c, user, account, now), user, account };
}
/** Whether a membership is current, on rows already read. */
function holds(m: MembershipFacts, c: AlertCommunityRow, user: UserFacts | null, account: AccountFacts | null, now: string) {
  return !!(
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
}
/** The users of these accounts, by id. */
async function usersOf(tx: RepositoryFactory, accounts: readonly Reached[]) {
  const rows = accounts.length ? await tx.repo(C.users).project({ in: { id: accounts.map((a) => a.user_id) } }, USER_FIELDS) : [];
  return new Map<string, UserFacts>(rows.map((u) => [u.id, u]));
}
/** An account a notice can go to: a citizen's, neither disabled nor blocked. */
const reachable = (a: Reached, u: UserFacts | undefined): u is UserFacts => !!u && u.kind === 'citizen' && !u.disabled_at && !a.blocked;
export async function audience(tx: RepositoryFactory, c: ContentType, now: string) {
  const communities: AlertCommunityRow[] = [];
  for (const id of c.community_ids) communities.push(await tx.repo(C.alertCommunities).require(id));
  const bs = await tx.repo(C.barangays).find({});
  const barangays = c.audience === 'municipality_public' ? bs : bs.filter((b) => communities.some((x) => x.barangay_id === b.id));
  const accounts = (
    await tx.repo(C.residentAccounts).project({ in: { barangay_id: barangays.map((b) => b.id), import_id: [undefined] } }, ACCOUNT_FIELDS)
  ).filter(claimed);
  const userMap = await usersOf(tx, accounts);
  const memberships = c.community_ids.length
    ? await tx.repo(C.alertMemberships).project({ in: { community_id: c.community_ids } }, MEMBERSHIP_FIELDS)
    : [];
  // BE-21: a resident may hold memberships of several targeted communities. Each account is still read once, so the
  // eligible list (inbox notice, push, SMS) and the totals count a resident once; a community's own coverage counts its
  // current members. A resident with one targeted membership keeps the fingerprint entry it had before BE-21, so
  // advisories approved earlier stay approved; a second targeted membership adds to it (and needs approving again).
  const membershipsByUser = new Map<string, MembershipFacts[]>();
  for (const m of [...memberships].sort((a, b) => compare(a.id, b.id)))
    membershipsByUser.set(m.user_id, [...(membershipsByUser.get(m.user_id) ?? []), m]);
  const communityMap = new Map(communities.map((x) => [x.id, x]));
  const eligible: Reached[] = [];
  const fingerprints: unknown[] = [];
  const currentMemberships = new Set<string>();
  const heldBy = new Map<string, string[]>();
  let unresolved = 0;
  /** E2E 10 Dec 2026: the residents none of the targeted communities reaches, per barangay, for each community's figure. */
  const unresolvedIn = new Map<string, number>();
  for (const a of accounts) {
    const u = userMap.get(a.user_id);
    if (!reachable(a, u)) continue;
    if (c.audience === 'municipality_public') {
      eligible.push(a);
      continue;
    }
    const held = membershipsByUser.get(a.user_id) ?? [];
    const states: boolean[] = [];
    for (const m of held) {
      const community = communityMap.get(m.community_id);
      const ok = !!community && holds(m, community, u, a, now);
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
  // Only a community's coverage needs these here. Whoever publishes or sends asks for the people it is writing to.
  const { muted, deviceUsers } = await channels(tx, communities.length ? eligible.map((a) => a.user_id) : []);
  const templatePaused = await pushPaused(tx, c);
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
      not_reached:
        (unresolvedIn.get(community.barangay_id) ?? 0) +
        eligible.filter((a) => ids.has(a.user_id) && (!a.mobile || !deviceUsers.has(a.user_id))).length,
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
    // Each entry's text is made once (not at every comparison); the order, and so the fingerprint, is as it always was.
    memberships: fingerprints
      .map((entry) => ({ entry, text: JSON.stringify(entry) }))
      .sort((a, b) => compare(a.text, b.text))
      .map((x) => x.entry),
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
    templatePaused,
    heldBy,
  };
}
type Audience = Awaited<ReturnType<typeof audience>>;
export type AudienceDto = Audience['dto'];
/** Whether the paused `advisory.published` template holds this advisory's push (never a danger advisory's). */
async function pushPaused(tx: RepositoryFactory, c: ContentType) {
  return c.level !== 'danger' && (await tx.repo(C.notificationTemplates).findOne({ key: 'advisory.published' }))?.status === 'Paused';
}
/** Who of these residents muted general advisories, and who has a phone registered for push. */
export async function channels(tx: RepositoryFactory, userIds: readonly string[]) {
  const theirs = { in: { user_id: userIds } };
  const prefs = userIds.length ? await tx.repo(C.notificationPreferences).project(theirs, ['user_id', 'channels']) : [];
  const devices = userIds.length ? await tx.repo(C.devices).project(theirs, ['user_id', 'push_token']) : [];
  return {
    muted: new Set(prefs.filter((p) => p.channels.general_advisories === false).map((p) => p.user_id)),
    deviceUsers: new Set(phoneDevices(devices).map((d) => d.user_id)),
  };
}
/**
 * BE-24 (owner, 19 Nov 2026): the residents a published advisory reached, read from its recipient snapshot (`only` these
 * when given, so a batch of messages reads its own residents and no more). An account that has since been disabled,
 * blocked or is no longer a citizen account is left out (as it is from any audience). Audience changes after publication
 * do not take the advisory away from anyone, but `left` lists the recipients who hold no active membership of any
 * targeted audience now (removed since): a later send does not text them (owner, 19 Nov 2026). Municipality-wide
 * advisories have no memberships, so nobody leaves them.
 */
async function publishedRecipients(tx: RepositoryFactory, a: AlertRow, only?: readonly string[]) {
  const these: { user_id?: readonly string[] } = only ? { user_id: only } : {};
  const rows = await tx.repo(C.alertRecipients).project({ where: { advisory_id: a.id }, in: these }, ['user_id']);
  const accounts = rows.length
    ? (await tx.repo(C.residentAccounts).project({ in: { user_id: rows.map((r) => r.user_id) } }, ACCOUNT_FIELDS)).filter(claimed)
    : [];
  const users = await usersOf(tx, accounts);
  const eligible = accounts.filter((x) => reachable(x, users.get(x.user_id)));
  const left = new Set<string>();
  if (a.content.audience === 'communities' && eligible.length) {
    const active = new Set(
      (
        await tx
          .repo(C.alertMemberships)
          .project({ where: { active: true }, in: { community_id: a.content.community_ids, ...these } }, ['user_id'])
      ).map((m) => m.user_id),
    );
    for (const x of eligible) if (!active.has(x.user_id)) left.add(x.user_id);
  }
  return { eligible, left };
}
/**
 * Whether the advisory may be read as current.
 *
 * Not yet published (BE-21 rule, unchanged): its approval holds only while the audience still has the fingerprint it
 * was approved with, so any audience change needs approving again before it is published. `current` is the audience as
 * it is now, when the caller has just read it.
 * Published (BE-24, owner 19 Nov 2026): it keeps the approval it was published with whatever happens to its audiences
 * afterwards, so its audience is not read at all: residents open and list advisories all day, and that must not depend
 * on how many people are registered. Withdrawal and expiry end it as before.
 */
export async function standing(tx: RepositoryFactory, a: AlertRow, now: string, current?: Audience) {
  const valid = a.content.issued_at <= now && a.content.expires_at > now && !['Withdrawn', 'Superseded'].includes(a.state);
  const approval = a.approval?.content_revision === a.content_revision ? a.approval : null;
  if (a.state === 'Published' && a.publication) {
    const fingerprint = a.publication.audience_fingerprint;
    return { fingerprint, approved: valid && approval?.audience_fingerprint === fingerprint };
  }
  if (!current && !(valid && approval)) return { fingerprint: null, approved: false };
  const { dto } = current ?? (await audience(tx, a.content, now));
  return { fingerprint: dto.fingerprint, approved: valid && dto.current && approval?.audience_fingerprint === dto.fingerprint };
}
/**
 * The residents a send of this published advisory may go to (`only` these when given), with what each channel needs to
 * know about them: the ones it reached at publication (`alert_recipients`), or the audience as it is now for one
 * published before that was recorded.
 */
export async function sendTargets(tx: RepositoryFactory, a: AlertRow, now: string, only?: readonly string[]) {
  const { eligible, left } = a.publication
    ? await publishedRecipients(tx, a, only)
    : {
        eligible: (await audience(tx, a.content, now)).eligible.filter((x) => !only || only.includes(x.user_id)),
        left: new Set<string>(),
      };
  return {
    eligible,
    left,
    templatePaused: await pushPaused(tx, a.content),
    ...(await channels(
      tx,
      eligible.map((x) => x.user_id),
    )),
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
  scope: { eligible: readonly Reached[]; heldBy: ReadonlyMap<string, string[]>; dto: { fingerprint: string } },
  at: string,
) {
  const repo = tx.repo(C.alertRecipients);
  const known = new Set((await repo.project({ where: { advisory_id: a.id } }, ['user_id'])).map((r) => r.user_id));
  const added = scope.eligible.filter((x) => !known.has(x.user_id));
  await repo.insertMany(
    added.map((x) => ({
      advisory_id: a.id,
      content_revision: a.content_revision,
      user_id: x.user_id,
      community_ids: [...(scope.heldBy.get(x.user_id) ?? [])].sort(),
      published_at: at,
    })),
  );
  return {
    audience_fingerprint: scope.dto.fingerprint,
    recipient_count: known.size + added.length,
    captured_at: at,
    source: 'publish' as const,
  };
}
