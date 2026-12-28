import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C, type AlertRow, type AlertFollowupRow, type StaffProfileRow, type UserRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { manilaDate } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { can, canOpenSub, inScope } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import type { Person } from '../access/portal/types.ts';
import { assertCan, assertInScope, assertSub, loadPeople, loadPerson } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { hash } from '../damage/service.ts';
import { tellNext, type Waits } from '../next-person/people.ts';
import { access, actor, communityScope, guard, officeAllowed, scoped, snapshotScope } from './access.ts';
import { cancelWaiting } from './attempts.ts';
import {
  audience,
  currentMembership,
  normalizedContent,
  recordPublication,
  standing,
  validateProvenance,
  type AudienceDto,
} from './audience.ts';
import { noticePublished, queueRetireNotices } from './push.ts';
import type {
  AdvisoryLinkType,
  ContentType,
  Create,
  Edit,
  Adopt,
  Review,
  Publish,
  Decision,
  Supersede,
  OutreachInput,
  FollowupInput,
} from './schemas.ts';
import { assertWithin, findWithin } from '../../lib/row-limits.ts';

const now = (req: FastifyRequest) => req.server.deps.clock.now().toISOString();
/**
 * Who may own a follow-up, on rows already read: an enabled staff account, the advisory office assigned (a Super Admin
 * needs none), the community's barangay in scope. `viewsAdvisories` is the rest of the rule.
 */
const ownerRow = (
  profile: StaffProfileRow,
  user: UserRow | null | undefined,
  officeIds: readonly string[] | undefined,
  officeId: string,
  barangayName: string,
) =>
  !!user &&
  !user.disabled_at &&
  (profile.super_admin || !!officeIds?.includes(officeId)) &&
  (profile.scope === 'lgu' || profile.scope.includes(barangayName));
function viewsAdvisories(person: Person) {
  try {
    assertSub(person, 'sakuna', 'Advisories & alerts');
    assertCan(person, 'sakuna', 'Advisories & alerts', 'View');
    return true;
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 403) return false;
    throw error;
  }
}
async function followupOwner(tx: RepositoryFactory, personId: string, officeId: string, barangayName: string) {
  const profile = await tx.repo(C.staffProfiles).findOne({ person_id: personId });
  if (!profile) return false;
  const user = await tx.repo(C.users).get(profile.user_id);
  const acl = await tx.repo(C.alertAccess).findOne({ person_id: personId });
  return ownerRow(profile, user, acl?.office_ids, officeId, barangayName) && viewsAdvisories(await loadPerson(tx, profile));
}
/** The most advisory office assignments, or Super Admins, the owner list reads; past it, 409 TOO_MANY_RECORDS. */
const OWNERS_MAX = 2000;
/**
 * E2E 10 Dec 2026: every staff person `followupOwner` accepts for this community, for the follow-up form to offer, sorted
 * by name. The candidates are the people assigned the community's advisory office and every Super Admin; each is then
 * held to the same rule. Office assignments are one small row per assigned person and keep their offices as a list, which
 * no index reaches, so they are read within OWNERS_MAX; Super Admins, profiles, accounts and grants come by index.
 */
export async function ownerChoices(req: FastifyRequest, tx: RepositoryFactory, communityId: string) {
  const { community, barangay } = await communityScope(req, tx, communityId, 'Manage advisory followup');
  const offices = new Map(
    (await findWithin(tx.repo(C.alertAccess), {}, OWNERS_MAX, 'advisory office assignments')).map((r) => [r.person_id, r.office_ids]),
  );
  const assigned = [...offices].filter(([, ids]) => ids.includes(community.office_id)).map(([personId]) => personId);
  const profiles = new Map<string, StaffProfileRow>();
  for (const p of [
    ...(assigned.length ? await tx.repo(C.staffProfiles).find({ in: { person_id: assigned } }) : []),
    ...(await findWithin(tx.repo(C.staffProfiles), { where: { super_admin: true } }, OWNERS_MAX, 'Super Admins')),
  ])
    profiles.set(p.id, p);
  const rows = [...profiles.values()];
  const users = new Map((rows.length ? await tx.repo(C.users).find({ in: { id: rows.map((p) => p.user_id) } }) : []).map((u) => [u.id, u]));
  const open = rows.filter((p) => ownerRow(p, users.get(p.user_id), offices.get(p.person_id), community.office_id, barangay.name));
  const people = await loadPeople(tx, open);
  return {
    items: open
      .filter((p) => viewsAdvisories(people.get(p.id)!))
      .map((p) => ({ person_id: p.person_id, display_name: p.display_name }))
      .sort((a, b) => a.display_name.localeCompare(b.display_name) || a.person_id.localeCompare(b.person_id)),
  };
}
export async function ownerReference(req: FastifyRequest, tx: RepositoryFactory, personId: string, communityId: string) {
  const { community, barangay } = await communityScope(req, tx, communityId, 'Manage advisory followup');
  if (!(await followupOwner(tx, personId, community.office_id, barangay.name)))
    throw new AppError(404, 'NOT_FOUND', 'No staff member is assigned to follow this up right now. Assign an owner first.');
  const person = (await tx.repo(C.staffProfiles).findOne({ person_id: personId }))!;
  return { person_id: person.person_id, display_name: person.display_name, office_id: community.office_id, community_id: community.id };
}
export async function replay<T>(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Awaited<ReturnType<typeof access>>,
  uuid: string,
  payload: unknown,
  kind: string,
): Promise<{ result: T } | { digest: string }> {
  const digest = hash({ payload, acting_person_id: ctx.person.id, kind });
  const prior = await tx.repo(C.alertCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid });
  if (!prior) return { digest };
  if (prior.request_hash !== digest || prior.kind !== kind)
    throw new AppError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'This request was already used for a different advisory action. Start again from the page.',
    );
  markNoChange(req);
  return { result: prior.result as T };
}
export async function remember(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Awaited<ReturnType<typeof access>>,
  uuid: string,
  digest: string,
  kind: string,
  result: unknown,
) {
  await tx.repo(C.alertCommands).insert({ actor_user_id: ctx.user.id, client_uuid: uuid, request_hash: digest, kind, result });
}
export async function record(
  req: FastifyRequest,
  tx: RepositoryFactory,
  row: AlertRow,
  action: string,
  reason: string,
  ctx: Awaited<ReturnType<typeof access>>,
) {
  const total = await tx.repo(C.alertHistory).count({ advisory_id: row.id });
  assertWithin(total + 1, 1000, 'advisory history records', { message: 'Local1000-command limit reached; no history truncated' });
  await tx.repo(C.alertHistory).insert({ advisory_id: row.id, action, reason, ...actor(ctx, now(req)), snapshot: row });
  await appendAudit(tx, req, { action: 'alert.' + action, entity: 'alert_advisory', entity_id: row.id, after: row });
}
async function contentReferences(req: FastifyRequest, tx: RepositoryFactory, c: ContentType) {
  const ctx = await access(req, tx, 'Edit advisory');
  officeAllowed(ctx.offices, c.office_id);
  await tx.repo(C.offices).require(c.office_id);
  if (
    new Set(c.community_ids).size !== c.community_ids.length ||
    (c.audience === 'communities' ? !c.community_ids.length : !!c.community_ids.length)
  )
    throw new AppError(
      400,
      'INVALID_ADVISORY_AUDIENCE',
      'Choose each community only once, or choose the whole municipality as the audience.',
    );
  if (c.audience === 'municipality_public' && ctx.person.scope !== 'lgu')
    throw new AppError(403, 'OUT_OF_SCOPE', 'Public municipality-wide audience requires municipal scope');
  for (const id of c.community_ids) {
    const { community } = await communityScope(req, tx, id, 'Edit advisory');
    if (community.office_id !== c.office_id)
      throw new AppError(400, 'COMMUNITY_OFFICE_MISMATCH', 'All targeted communities must belong to the issuing office');
  }
  if (c.expires_at <= c.issued_at || Date.parse(c.expires_at) - Date.parse(c.issued_at) > 366 * 86400000)
    throw new AppError(400, 'INVALID_ADVISORY_VALIDITY', 'Expiry must follow issue within366 days');
  return ctx;
}
/** No resident was ever sent it: not here, nor by the older advisories before it was brought over. */
const neverSent = (a: AlertRow) => a.published_at === null && (a.legacy_origin === null || a.legacy_origin === 'Draft');
/** The advisory a draft says it replaces: one the person can open, of the same office, that residents have been sent. */
async function assertReplaceable(req: FastifyRequest, tx: RepositoryFactory, replacesId: string, officeId: string, ownId?: string) {
  const refuse = (reason: string, message: string) =>
    new AppError(400, 'INVALID_REPLACED_ADVISORY', message, { field: 'replaces_id', reason });
  if (replacesId === ownId) throw refuse('SAME_ADVISORY', 'An advisory can’t replace itself. Choose another one.');
  const { advisory: old } = await scoped(req, tx, replacesId);
  if (old.office_id !== officeId) throw refuse('OTHER_OFFICE', 'An advisory can only replace one from the same office.');
  if (neverSent(old))
    throw refuse('NEVER_PUBLISHED', 'That advisory was never published, so there is nothing to replace. Edit it instead.');
}
/** Both ends of the "replaces" links of one advisory: what it replaces and what replaces it, done or still to do. */
async function replaceLinks(tx: RepositoryFactory, row: AlertRow, ctx: Awaited<ReturnType<typeof access>>) {
  const repo = tx.repo(C.alertAdvisories);
  const named = async (id: string | null | undefined) => (id ? [await repo.get(id)].filter((a) => a !== null) : []);
  const link = async (a: AlertRow, replaced: boolean): Promise<AdvisoryLinkType[]> => {
    let visible = true;
    try {
      await snapshotScope(ctx, tx, a);
    } catch (error) {
      if (!(error instanceof AppError && error.statusCode === 403)) throw error;
      visible = false;
    }
    // Someone else's draft: not even that it exists. Once it was sent, that one replaces the other is said, not what it says.
    if (!visible && neverSent(a)) return [];
    return [
      {
        id: a.id,
        version: a.version,
        title: visible ? a.content.title : null,
        state: a.state,
        published_at: a.published_at,
        expires_at: visible ? a.content.expires_at : null,
        replaced,
      },
    ];
  };
  const once = (rows: AlertRow[]) => [...new Map(rows.map((a) => [a.id, a])).values()];
  const older = once([...(await named(row.replaces_id)), ...(await repo.find({ where: { superseded_by: row.id }, limit: 50 }))]);
  const newer = once([...(await named(row.superseded_by)), ...(await repo.find({ where: { replaces_id: row.id }, limit: 50 }))]);
  return {
    replaces: (await Promise.all(older.map((a) => link(a, a.superseded_by === row.id)))).flat(),
    replaced_by: (await Promise.all(newer.map((a) => link(a, row.superseded_by === a.id)))).flat(),
  };
}
async function areas(tx: RepositoryFactory, a: AlertRow) {
  const old = await tx.repo(C.alertAreas).find({ where: { advisory_id: a.id } });
  for (const row of old) await tx.repo(C.alertAreas).delete(row.id);
  const bs =
    a.content.audience === 'municipality_public'
      ? (await tx.repo(C.barangays).find({})).map((b) => b.id)
      : await Promise.all(a.content.community_ids.map(async (id) => (await tx.repo(C.alertCommunities).require(id)).barangay_id));
  for (const bid of new Set(bs)) await tx.repo(C.alertAreas).insert({ advisory_id: a.id, office_id: a.office_id, barangay_id: bid });
}
export async function create(req: FastifyRequest, tx: RepositoryFactory, body: z.infer<typeof Create>) {
  const c = normalizedContent(body.content);
  const ctx = await contentReferences(req, tx, c);
  const prior = await replay<AlertRow>(req, tx, ctx, body.client_uuid, { action: 'create', body: { ...body, content: c } }, 'advisory');
  if ('result' in prior) {
    await scoped(req, tx, prior.result.id, 'Edit advisory');
    return bundle(req, tx, prior.result);
  }
  if (body.replaces_id) await assertReplaceable(req, tx, body.replaces_id, c.office_id);
  const bs = await tx.repo(C.barangays).find({});
  const names = c.community_ids.length
    ? await Promise.all(
        c.community_ids.map(async (id) => {
          const community = await tx.repo(C.alertCommunities).require(id);
          return bs.find((b) => b.id === community.barangay_id)!.name;
        }),
      )
    : [];
  const legacy = await tx.repo(C.advisories).insert({
    title: c.title,
    body: c.body,
    level: c.level,
    audience_barangays: [...new Set(names)],
    status: 'Draft',
    created_by: ctx.actor.name,
    published_at: null,
    published_by: null,
    expires_at: c.expires_at,
    notified: 0,
    alert_managed: true,
  });
  const row = await tx.repo(C.alertAdvisories).insert({
    id: legacy.id,
    advisory_id: legacy.id,
    office_id: c.office_id,
    content: c,
    content_revision: 1,
    state: 'Draft',
    review: null,
    approval: null,
    published_at: null,
    published_by_user_id: null,
    withdrawal_reason: null,
    superseded_by: null,
    replaces_id: body.replaces_id ?? null,
    legacy_origin: null,
  });
  await areas(tx, row);
  await record(req, tx, row, 'create', 'Advisory draft saved', ctx);
  await remember(req, tx, ctx, body.client_uuid, prior.digest, 'advisory', row);
  return bundle(req, tx, row);
}
export async function adopt(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof Adopt>) {
  const content = normalizedContent(body.content);
  const ctx = await contentReferences(req, tx, content);
  assertCan(ctx.person, 'sakuna', 'Advisories & alerts', 'Publish');
  const prior = await replay<AlertRow>(req, tx, ctx, body.client_uuid, { action: 'adopt', id, body: { ...body, content } }, 'advisory');
  if ('result' in prior) {
    await scoped(req, tx, id);
    return bundle(req, tx, prior.result);
  }
  const legacy = await tx.repo(C.advisories).require(id);
  if (legacy.alert_managed) throw new AppError(409, 'ALERT_ALREADY_ADOPTED', 'Use dedicated advisory workflow');
  assertVersion('advisory', legacy, body.expected_version);
  if (!legacy.audience_barangays.length && ctx.person.scope !== 'lgu')
    throw new AppError(403, 'OUT_OF_SCOPE', 'Municipality-wide legacy source requires municipal scope');
  for (const name of legacy.audience_barangays) assertInScope(ctx.person, 'sakuna', name);
  const names = await Promise.all(
    content.community_ids.map(async (cid) => {
      const c = await tx.repo(C.alertCommunities).require(cid);
      return (await tx.repo(C.barangays).require(c.barangay_id)).name;
    }),
  );
  if (
    content.title !== legacy.title ||
    content.body !== legacy.body ||
    content.level !== legacy.level ||
    (!legacy.audience_barangays.length
      ? content.audience !== 'municipality_public'
      : content.audience !== 'communities' || !isDeepStrictEqual([...new Set(names)].sort(), [...legacy.audience_barangays].sort()))
  )
    throw new AppError(
      400,
      'LEGACY_ADVISORY_MAPPING_REQUIRED',
      "Keep the older advisory's text, level and audience when you adopt it. The new source still needs review.",
    );
  await tx.repo(C.alertLegacySources).insert({ advisory_id: id, source: legacy, recorded_at: now(req), actor_user_id: ctx.user.id });
  const row = await tx.repo(C.alertAdvisories).insert({
    id,
    advisory_id: id,
    office_id: content.office_id,
    content,
    content_revision: 1,
    state: 'Draft',
    review: null,
    approval: null,
    published_at: null,
    published_by_user_id: null,
    withdrawal_reason: null,
    superseded_by: null,
    legacy_origin: legacy.status,
  });
  await areas(tx, row);
  await legacySync(tx, row, ctx);
  await record(req, tx, row, 'adopt', body.reason, ctx);
  await remember(req, tx, ctx, body.client_uuid, prior.digest, 'advisory', row);
  return bundle(req, tx, row);
}
async function legacySync(tx: RepositoryFactory, row: AlertRow, ctx: Awaited<ReturnType<typeof access>>, publishing = false) {
  const base = await tx.repo(C.advisories).require(row.id);
  await tx.repo(C.advisories).update(
    row.id,
    {
      title: row.content.title,
      body: row.content.body,
      level: row.content.level,
      status: row.state === 'Published' ? 'Published' : ['Withdrawn', 'Superseded'].includes(row.state) ? 'Archived' : 'Draft',
      published_at: row.published_at,
      published_by: row.published_by_user_id ? (publishing ? ctx.actor.name : base.published_by) : null,
      expires_at: row.content.expires_at,
      alert_managed: true,
    },
    base.version,
  );
}
/**
 * Live test 24 Dec 2026 (B5.12, B5.19, F2.5): whoever wrote an advisory can't approve it; another person does. The writers
 * are the person who created (or adopted) it and the person whose edit made its current wording, by acting person or by
 * signed-in account. A Super Admin too. Review and approval stay one tick for anyone else (owner, 14 Dec 2026), and the
 * writer may still review it.
 */
export async function wroteIt(tx: RepositoryFactory, a: AlertRow, ctx: { person: { id: string }; user: { id: string } }) {
  return (await writing(tx, a)).some((h) => h.acting_person_id === ctx.person.id || h.actor_user_id === ctx.user.id);
}
/** The steps of its history that made this advisory what it says now. */
const writing = async (tx: RepositoryFactory, a: AlertRow) =>
  (await tx.repo(C.alertHistory).find({ where: { advisory_id: a.id } })).filter(
    (h) => h.action === 'create' || h.action === 'adopt' || (h.action === 'edit' && h.snapshot.content_revision === a.content_revision),
  );
/** Who approves this advisory: "Approve advisory" with its office, and every office and barangay it is meant for (snapshotScope). */
export async function advisoryWaits(tx: RepositoryFactory, a: AlertRow): Promise<Waits> {
  const offices = new Map((await tx.repo(C.alertAccess).find({})).map((x) => [x.person_id, x.office_ids])),
    written = await writing(tx, a),
    town = a.content.audience === 'municipality_public',
    places: { office_id: string; barangay: string }[] = [];
  for (const id of town ? [] : a.content.community_ids) {
    const c = await tx.repo(C.alertCommunities).require(id);
    places.push({ office_id: c.office_id, barangay: (await tx.repo(C.barangays).require(c.barangay_id)).name });
  }
  const works = (p: Person, office_id: string) => p.superAdmin || !!offices.get(p.id)?.includes(office_id);
  return {
    waiting: a.state === 'Draft' || a.state === 'In_review',
    needs: { item: guard.item, action: 'Approve advisory' },
    may: (p) =>
      canOpenSub(p, guard.tab, subSlug(guard.item)) &&
      can(p, guard.tab, guard.item, 'View') &&
      can(p, guard.tab, guard.item, 'Approve advisory') &&
      works(p, a.office_id) &&
      (!town || p.scope === 'lgu') &&
      places.every((x) => works(p, x.office_id) && inScope(p, guard.tab, x.barangay)),
    did: (m) => written.some((h) => h.acting_person_id === m.person.id || h.actor_user_id === m.user_id),
  };
}
/**
 * Owner (28 Dec 2026): publish first, follow up after. The communities whose residents the advisory doesn't all reach and
 * that have no current follow-up: one for this wording, still open, not overdue, with an owner who can still see it.
 * E2E 10 Dec 2026: each community by its own residents, not by the advisory's total.
 */
async function withoutFollowup(req: FastifyRequest, tx: RepositoryFactory, a: AlertRow, communities: AudienceDto['communities']) {
  const short = communities.filter((c) => c.not_reached > 0);
  if (!short.length) return [];
  const followups = await tx.repo(C.alertFollowups).find({ where: { advisory_id: a.id } });
  const today = manilaDate(req.server.deps.clock.now());
  const needed: { community_id: string; residents: number }[] = [];
  for (const c of short) {
    const community = await tx.repo(C.alertCommunities).require(c.community_id);
    const barangay = await tx.repo(C.barangays).require(community.barangay_id);
    let covered = false;
    for (const f of followups)
      if (
        !covered &&
        f.community_id === c.community_id &&
        f.content_revision === a.content_revision &&
        f.state === 'open' &&
        f.due_on >= today
      )
        covered = await followupOwner(tx, f.owner_person_id, a.office_id, barangay.name);
    if (!covered) needed.push({ community_id: c.community_id, residents: c.not_reached });
  }
  return needed;
}
export async function bundle(req: FastifyRequest, tx: RepositoryFactory, row: AlertRow) {
  const ctx = await access(req, tx);
  await snapshotScope(ctx, tx, row);
  const current = await audience(tx, row.content, now(req));
  const { approved } = await standing(tx, row, now(req), current);
  const allOutreach = await tx.repo(C.alertOutreach).find({ where: { advisory_id: row.id }, limit: 1001 });
  assertWithin(allOutreach.length, 1000, 'advisory history records', {
    message: 'There are too many outreach records to show at once. Narrow the list and try again.',
  });
  const outreach = [];
  for (const o of allOutreach) {
    try {
      await communityScope(req, tx, o.community_id);
      outreach.push(o);
    } catch (error) {
      if (!(error instanceof AppError && error.statusCode === 403)) throw error;
    }
  }
  const latest = new Map<string, (typeof outreach)[number]>();
  for (const o of outreach) if (o.advisory_version > (latest.get(o.community_id)?.advisory_version ?? -1)) latest.set(o.community_id, o);
  const activeContent =
    row.content.issued_at <= now(req) && row.content.expires_at > now(req) && !['Withdrawn', 'Superseded'].includes(row.state);
  for (const coverage of current.dto.communities) {
    const o = latest.get(coverage.community_id);
    const community = await tx.repo(C.alertCommunities).require(coverage.community_id);
    coverage.outreach_confirmed = !!(
      o &&
      o.content_revision === row.content_revision &&
      o.community_version === community.version &&
      coverage.current &&
      activeContent
    );
  }
  return {
    advisory: row,
    audience: current.dto,
    approval_current: approved,
    outreach: outreach.map((o) => ({
      ...o,
      applicable:
        latest.get(o.community_id)?.id === o.id &&
        o.content_revision === row.content_revision &&
        current.dto.communities.some((c) => c.community_id === o.community_id && c.outreach_confirmed),
    })),
    outreach_history_complete: outreach.length === allOutreach.length,
    provider: { state: req.server.deps.alertTransport.kind, delivery_proven: false as const },
    server_time: now(req),
    followup_needed:
      ['Withdrawn', 'Superseded'].includes(row.state) || row.content.expires_at <= now(req)
        ? []
        : row.state === 'Published'
          ? (row.publication?.followup_needed ?? [])
          : await withoutFollowup(req, tx, row, current.dto.communities),
    written_by_me: await wroteIt(tx, row, ctx),
    ...(await replaceLinks(tx, row, ctx)),
  };
}
type Mutation =
  | z.infer<typeof Edit>
  | z.infer<typeof Review>
  | z.infer<typeof Publish>
  | z.infer<typeof Decision>
  | z.infer<typeof Supersede>
  | z.infer<typeof OutreachInput>
  | z.infer<typeof FollowupInput>;
export async function mutate(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  action: 'edit' | 'review' | 'approve' | 'publish' | 'withdraw' | 'supersede' | 'outreach' | 'followup',
  body: Mutation,
) {
  const required = {
    edit: 'Edit advisory',
    review: 'Review advisory',
    approve: 'Approve advisory',
    publish: 'Publish',
    withdraw: 'Publish',
    supersede: 'Publish',
    outreach: 'Record outreach',
    followup: 'Manage advisory followup',
  }[action];
  const { ctx, advisory: a } = await scoped(req, tx, id, required);
  const prior = await replay<AlertRow>(req, tx, ctx, body.client_uuid, { action, id, body }, 'advisory');
  if ('result' in prior) return bundle(req, tx, prior.result);
  assertVersion('alert_advisory', a, body.expected_version);
  const at = now(req);
  let next = structuredClone(a);
  // Owner (14 Dec 2026): a review, approval, publication or unreviewed-draft edit may come without a source or reason.
  let reason = ('source' in body ? body.source : 'reason' in body ? body.reason : action) || '';
  if (action === 'edit') {
    if (a.published_at !== null || ['Published', 'Withdrawn', 'Superseded'].includes(a.state))
      throw new AppError(409, 'ADVISORY_CONTENT_LOCKED', 'Ever-published/withdrawn/superseded content is immutable; create a replacement');
    const b = body as z.infer<typeof Edit>;
    const content = normalizedContent(b.content);
    await contentReferences(req, tx, content);
    if (content.office_id !== a.office_id) throw new AppError(400, 'ADVISORY_OFFICE_IMMUTABLE', 'Issuing office cannot change');
    if (!isDeepStrictEqual(content, a.content)) {
      if ((a.review || a.approval) && !b.reason)
        throw new AppError(400, 'VALIDATION_FAILED', 'Correction reason is required', [
          { path: '/reason', message: 'Correction reason is required' },
        ]);
      next = { ...next, content, content_revision: a.content_revision + 1, state: 'Draft', review: null, approval: null };
    }
    // The link is not part of what residents read, so changing only it keeps a review or approval.
    if (b.replaces_id !== undefined && b.replaces_id !== (a.replaces_id ?? null)) {
      if (b.replaces_id) await assertReplaceable(req, tx, b.replaces_id, a.office_id, a.id);
      next = { ...next, replaces_id: b.replaces_id };
    }
  } else if (action === 'review' || action === 'approve') {
    if (['Withdrawn', 'Superseded'].includes(a.state))
      throw new AppError(409, 'ADVISORY_TERMINAL', 'Withdrawn or superseded content cannot be revived');
    if (a.content.issued_at > at || a.content.expires_at <= at)
      throw new AppError(409, 'ADVISORY_NOT_CURRENT', 'Only currently issued, unexpired content can be reviewed or approved');
    const scope = await audience(tx, a.content, at);
    if (!scope.dto.current) {
      // QA (1 Dec 2026): say the real reason (an audience whose source list expired or was switched off), by name.
      const names: string[] = [];
      for (const c of scope.dto.communities.filter((x) => !x.current))
        names.push((await tx.repo(C.alertCommunities).get(c.community_id))?.name ?? 'an audience');
      throw new AppError(
        409,
        'TARGETING_SOURCE_UNAVAILABLE',
        names.length
          ? `The source list of ${names.join(', ')} has expired or the audience is switched off. Update it under Audiences, or choose another audience, then review again.`
          : 'The audience list for this advisory changed. Reload the advisory and check its audience again.',
      );
    }
    const b = body as z.infer<typeof Review>;
    const evidence = {
      content_revision: a.content_revision,
      audience_fingerprint: scope.dto.fingerprint,
      checks: b.checks,
      source: b.source || null,
      ...actor(ctx, at),
    };
    if (action === 'review') {
      next.review = evidence;
      next.approval = null;
      next.state = 'In_review';
    } else {
      if (ctx.viewingAs)
        throw new AppError(
          403,
          'ACTUAL_ADVISORY_APPROVER_REQUIRED',
          'Approving needs the signed-in approver, not someone viewed as. Sign in as yourself and approve it.',
        );
      if (!a.review || a.review.content_revision !== a.content_revision || a.review.audience_fingerprint !== scope.dto.fingerprint)
        throw new AppError(409, 'CURRENT_ADVISORY_REVIEW_REQUIRED', 'Review current content and target dependency first');
      if (await wroteIt(tx, a, ctx))
        throw new AppError(
          403,
          'ADVISORY_SELF_APPROVAL',
          'You wrote this advisory, so another person must approve it. You can still review it.',
        );
      next.approval = evidence;
      next.state = a.state === 'Published' ? 'Published' : 'Approved';
    }
  } else if (action === 'publish') {
    if (a.state !== 'Approved')
      throw new AppError(409, 'APPROVED_ADVISORY_REQUIRED', 'Explicit current approval required before publication');
    const scope = await audience(tx, a.content, at);
    if (!(await standing(tx, a, at, scope)).approved || a.content.issued_at > at || a.content.expires_at <= at)
      throw new AppError(409, 'ADVISORY_APPROVAL_STALE', 'Review current content/audience/validity before publication');
    // Owner (28 Dec 2026): residents it can't reach no longer hold up a warning. It goes out, and the communities that still
    // need a follow-up are kept with the publication and written in the history until somebody creates one.
    const needed = await withoutFollowup(req, tx, a, scope.dto.communities);
    if (needed.length) {
      const names: string[] = [];
      for (const n of needed) names.push((await tx.repo(C.alertCommunities).require(n.community_id)).name);
      reason = [
        (body as z.infer<typeof Publish>).reason,
        `Still to do: a follow-up for the residents it can't reach in ${names.join(', ')}.`,
      ]
        .filter(Boolean)
        .join(' ');
    }
    next.state = 'Published';
    next.published_at = at;
    next.published_by_user_id = ctx.user.id;
    // Same inbox row as before P1-MDR-03; push only when the advisory_push switch is on (Q-06). See ./push.ts.
    await noticePublished(tx, req.server.deps, a, scope);
    // BE-24: who it reached, so later audience changes neither unverify it nor add residents to it.
    next.publication = { ...(await recordPublication(tx, a, scope, at)), followup_needed: needed };
  } else if (action === 'withdraw' || action === 'supersede') {
    if (['Withdrawn', 'Superseded'].includes(a.state))
      throw new AppError(409, 'ADVISORY_TERMINAL', 'Terminal advisory cannot be revived or silently replaced');
    if (action === 'supersede') {
      const b = body as z.infer<typeof Supersede>;
      if (b.replacement_id === id) throw new AppError(400, 'INVALID_SUPERSESSION', 'Replacement must be another advisory');
      const replacement = (await scoped(req, tx, b.replacement_id)).advisory;
      const ready = await standing(tx, replacement, at);
      if (
        replacement.state !== 'Published' ||
        !ready.approved ||
        replacement.content.expires_at <= at ||
        replacement.content.issued_at > at ||
        replacement.office_id !== a.office_id
      )
        throw new AppError(409, 'REPLACEMENT_NOT_CURRENT', 'Publish a currently approved replacement in the same issuing office');
      next.superseded_by = replacement.id;
    }
    next.state = action === 'withdraw' ? 'Withdrawn' : 'Superseded';
    // BE-05: rewrite the resident inbox rows made from this advisory (no push), in chunks, in a job queued in this unit of work. See ./push.ts.
    await queueRetireNotices(req.server.deps.jobs, tx, id, action === 'withdraw' ? 'withdrawn' : 'superseded');
    next.withdrawal_reason = (body as z.infer<typeof Decision>).reason;
    await cancelWaiting(tx, id, at);
  } else if (action === 'outreach') {
    if (['Withdrawn', 'Superseded'].includes(a.state) || a.content.expires_at <= at)
      throw new AppError(409, 'ADVISORY_NOT_CURRENT', 'Cannot confirm current outreach for withdrawn/superseded/expired content');
    const b = body as z.infer<typeof OutreachInput>;
    if (!a.content.community_ids.includes(b.community_id))
      throw new AppError(400, 'OUTREACH_TARGET_MISMATCH', 'Only a community this advisory targets can be confirmed.');
    const { community } = await communityScope(req, tx, b.community_id, 'Record outreach');
    const occurred = new Date(b.occurred_at).toISOString();
    if (occurred > at || occurred < a.content.issued_at)
      throw new AppError(400, 'INVALID_OUTREACH_TIME', 'Outreach must be nonfuture and follow issue time');
    validateProvenance(community.provenance, at);
    const existing = await tx.repo(C.alertOutreach).find({ where: { advisory_id: id, community_id: community.id }, limit: 1001 });
    assertWithin(existing.length, 1000, 'advisory history records', { message: 'Outreach local limit reached' });
    const latest = existing.sort((x, y) => y.advisory_version - x.advisory_version)[0];
    if (
      latest &&
      latest.source === b.source &&
      latest.occurred_at === occurred &&
      latest.content_revision === a.content_revision &&
      latest.community_version === community.version
    ) {
      markNoChange(req);
      await remember(req, tx, ctx, body.client_uuid, prior.digest, 'advisory', a);
      return bundle(req, tx, a);
    }
    await tx.repo(C.alertOutreach).insert({
      advisory_id: id,
      advisory_version: a.version + 1,
      office_id: a.office_id,
      community_id: community.id,
      community_version: community.version,
      content_revision: a.content_revision,
      source: b.source,
      occurred_at: occurred,
      ...actor(ctx, at),
    });
    next = { ...next };
    reason = b.source;
  } else {
    const b = body as z.infer<typeof FollowupInput>;
    if (!a.content.community_ids.includes(b.community_id))
      throw new AppError(400, 'FOLLOWUP_TARGET_MISMATCH', 'Choose one of the communities this advisory targets.');
    await communityScope(req, tx, b.community_id, 'Manage advisory followup');
    const community = await tx.repo(C.alertCommunities).require(b.community_id);
    const barangay = await tx.repo(C.barangays).require(community.barangay_id);
    if (!(await followupOwner(tx, b.owner_person_id, a.office_id, barangay.name)))
      throw new AppError(
        400,
        'INVALID_FOLLOWUP_OWNER',
        'Choose an active staff member who can view advisories for this office and community.',
      );
    if (b.due_on < manilaDate(req.server.deps.clock.now()))
      throw new AppError(400, 'INVALID_FOLLOWUP_DATE', 'Due date cannot precede the Philippine day');
    const followup = await tx.repo(C.alertFollowups).insert({
      advisory_id: id,
      office_id: a.office_id,
      community_id: b.community_id,
      content_revision: a.content_revision,
      owner_person_id: b.owner_person_id,
      finding: b.finding,
      action: b.action,
      due_on: b.due_on,
      state: 'open',
      completion_source: null,
      ...actor(ctx, at),
    });
    await tx.repo(C.alertFollowupHistory).insert({ followup_id: followup.id, advisory_id: id, ...actor(ctx, at), snapshot: followup });
    reason = b.finding;
    // The task this community was left with at publication is done: somebody follows it up now.
    if (next.publication?.followup_needed)
      next.publication = {
        ...next.publication,
        followup_needed: next.publication.followup_needed.filter((n) => n.community_id !== b.community_id),
      };
  }
  const sideEffect = action === 'outreach' || action === 'followup';
  if (isDeepStrictEqual(next, a) && !sideEffect) {
    markNoChange(req);
    await remember(req, tx, ctx, body.client_uuid, prior.digest, 'advisory', a);
    return bundle(req, tx, a);
  }
  const { id: discardId, version: discardVersion, created_at: discardCreated, updated_at: discardUpdated, ...patch } = next;
  void discardId;
  void discardVersion;
  void discardCreated;
  void discardUpdated;
  const saved = await tx.repo(C.alertAdvisories).update(id, patch, a.version);
  if (action === 'edit') await areas(tx, saved);
  await legacySync(tx, saved, ctx, action === 'publish');
  await record(req, tx, saved, action, reason, ctx);
  if (action === 'review') await tellApprovers(tx, saved, ctx);
  await remember(req, tx, ctx, body.client_uuid, prior.digest, 'advisory', saved);
  return bundle(req, tx, saved);
}
/** Checked by somebody who can't approve it too: whoever can hears that it waits. Anybody else approves in the same press. */
async function tellApprovers(tx: RepositoryFactory, a: AlertRow, by: { person: Person; user: { id: string } }) {
  const waits = await advisoryWaits(tx, a);
  if (a.state !== 'In_review' || (waits.may(by.person) && !waits.did({ user_id: by.user.id, person: by.person }))) return;
  await tellNext(
    tx,
    waits,
    { user_id: by.user.id },
    {
      category: 'advisories',
      level: 'warning',
      title: 'An advisory waits for your approval',
      detail: `${a.content.title}. Residents get it only after it is approved and sent.`,
      link: `/sakuna/advisories-and-alerts/review/${a.id}`,
      link_label: 'Open the advisory',
      key: `advisory:${a.id}:to-approve:${a.content_revision}`,
    },
  );
}
export async function publicDto(req: FastifyRequest, tx: RepositoryFactory, a: AlertRow, guest = false) {
  const at = now(req);
  if (!['Published', 'Withdrawn', 'Superseded'].includes(a.state)) throw new AppError(404, 'NOT_FOUND', 'Advisory unavailable');
  // BE-27: an advisory withdrawn or replaced before it was ever published never reached a resident; it is not listed as "Withdrawn".
  if (a.state !== 'Published' && a.published_at === null && !a.legacy_origin) throw new AppError(404, 'NOT_FOUND', 'Advisory unavailable');
  let audienceLabel = 'Municipality-wide public advisory';
  if (a.content.audience !== 'municipality_public') {
    if (guest) throw new AppError(404, 'NOT_FOUND', 'Advisory unavailable');
    const who = await requireCitizen(req);
    // BE-21: the resident may be in several of the targeted communities; any current one opens it, and the label names each, alphabetically (the advisory stores its community ids in no stable order).
    const names: string[] = [];
    if (a.publication) {
      // BE-24: a published advisory opens for the residents it reached at publication, whatever their audiences are now.
      const received = await tx.repo(C.alertRecipients).findOne({ advisory_id: a.id, user_id: who.user.id });
      if (!received) throw new AppError(404, 'NOT_FOUND', 'Advisory unavailable');
      for (const id of received.community_ids) names.push((await tx.repo(C.alertCommunities).require(id)).name);
      if (!names.length) names.push('Your advisory audience');
    } else {
      const held = await tx
        .repo(C.alertMemberships)
        .find({ where: { user_id: who.user.id }, in: { community_id: a.content.community_ids } });
      for (const id of a.content.community_ids) {
        const m = held.find((x) => x.community_id === id);
        if (!m) continue;
        const c = await tx.repo(C.alertCommunities).require(id);
        if ((await currentMembership(tx, m, c, at)).current) names.push(c.name);
      }
    }
    if (!names.length) throw new AppError(404, 'NOT_FOUND', 'Advisory unavailable');
    audienceLabel = names.sort((x, y) => x.localeCompare(y, 'en')).join(', ');
  } else if (!guest && req.auth) await requireCitizen(req);
  const state =
    a.state === 'Withdrawn'
      ? 'withdrawn'
      : a.state === 'Superseded'
        ? 'superseded'
        : a.content.issued_at > at
          ? 'scheduled'
          : a.content.expires_at <= at
            ? 'expired'
            : !(await standing(tx, a, at)).approved
              ? 'unverified'
              : 'current';
  const hidden = ['withdrawn', 'superseded'].includes(state);
  const c = a.content;
  let replacement: string | null = null;
  if (a.superseded_by) {
    const next = await tx.repo(C.alertAdvisories).get(a.superseded_by);
    if (
      next &&
      next.content.audience === 'municipality_public' &&
      next.state === 'Published' &&
      (await standing(tx, next, at)).approved &&
      next.content.expires_at > at
    )
      replacement = next.id;
  }
  return {
    id: a.id,
    version: a.version,
    content_revision: a.content_revision,
    state,
    // E2E 10 Dec 2026: a withdrawn card keeps its title ("Withdrawn · <title>", as the inbox's "Withdrawn: <title>", BE-05)
    // so the resident can tell which one it was; its body, source and actions stay suppressed. Superseded stays blank.
    title: state === 'superseded' ? null : c.title,
    authority: hidden ? null : c.authority,
    authority_source: hidden ? null : (c.authority_source ?? null),
    body: hidden ? null : c.body,
    protective_action: state === 'current' ? (c.protective_action ?? null) : null,
    assistance: state === 'current' ? (c.assistance ?? null) : null,
    assistance_source: state === 'current' ? (c.assistance_source ?? null) : null,
    source_url: hidden ? null : (c.source_url ?? null),
    issued_at: hidden ? null : c.issued_at,
    expires_at: hidden ? null : c.expires_at,
    level: hidden ? null : c.level,
    audience_label: hidden ? null : audienceLabel,
    replacement_id: replacement,
    server_time: at,
    freshness: 'server_rechecked' as const,
    delivery: 'not_proven' as const,
  };
}
export async function publicRead(req: FastifyRequest, id: string, guest = false) {
  return req.server.deps.store.run(async (tx) => {
    if (!guest) await requireCitizen(req);
    return publicDto(req, tx, await tx.repo(C.alertAdvisories).require(id), guest);
  });
}
export async function notificationRead(req: FastifyRequest, id: string) {
  return req.server.deps.store.run(async (tx) => {
    const who = await requireCitizen(req);
    const n = await tx.repo(C.notifications).require(id);
    if (n.user_id !== who.user.id || n.kind !== 'alert.published' || n.data['contract'] !== 'S04-1' || !n.data['advisory_id'])
      throw new AppError(
        404,
        'NOT_FOUND',
        "This advisory's audience is no longer available. Reload the advisory and choose its audience again.",
      );
    return publicDto(req, tx, await tx.repo(C.alertAdvisories).require(n.data['advisory_id']));
  });
}
export async function completeFollowup(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  body: { client_uuid: string; expected_version: number; advisory_expected_version: number; source: string },
) {
  const f = await tx.repo(C.alertFollowups).require(id);
  const { ctx, advisory: a } = await scoped(req, tx, f.advisory_id, 'Manage advisory followup');
  await communityScope(req, tx, f.community_id, 'Manage advisory followup');
  if (ctx.viewingAs) throw new AppError(403, 'ACTUAL_FOLLOWUP_ACTOR_REQUIRED', 'Completion records the actual signed-in actor');
  const prior = await replay<AlertFollowupRow>(req, tx, ctx, body.client_uuid, { action: 'complete_followup', id, body }, 'followup');
  if ('result' in prior) return prior.result;
  assertVersion('alert_followup', f, body.expected_version);
  assertVersion('alert_advisory', a, body.advisory_expected_version);
  if (f.state === 'completed') {
    if (f.completion_source !== body.source)
      throw new AppError(409, 'FOLLOWUP_COMPLETION_IMMUTABLE', 'Completion source is immutable; record a new follow-up');
    markNoChange(req);
    await remember(req, tx, ctx, body.client_uuid, prior.digest, 'followup', f);
    return f;
  }
  const at = now(req);
  const saved = await tx
    .repo(C.alertFollowups)
    .update(id, { state: 'completed', completion_source: body.source, ...actor(ctx, at) }, f.version);
  await tx.repo(C.alertFollowupHistory).insert({ followup_id: id, advisory_id: a.id, ...actor(ctx, at), snapshot: saved });
  const updated = await tx.repo(C.alertAdvisories).update(a.id, {}, a.version);
  await record(req, tx, updated, 'complete_followup', 'Sourced task completion is not provider delivery: ' + body.source, ctx);
  await remember(req, tx, ctx, body.client_uuid, prior.digest, 'followup', saved);
  return saved;
}
