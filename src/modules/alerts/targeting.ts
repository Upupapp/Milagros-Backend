import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C, type AlertCommunityRow, type AlertMembershipRow } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { assertInScope } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { access, actor, communityScope, officeAllowed } from './access.ts';
import { accountFingerprint, validateProvenance } from './audience.ts';
import { remember, replay } from './service.ts';
import type { CommunityData, Provenance } from './schemas.ts';
const normalize = (p: z.infer<typeof Provenance>) => ({
  ...p,
  checked_at: new Date(p.checked_at).toISOString(),
  expires_at: new Date(p.expires_at).toISOString(),
});
export async function writeCommunity(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string | null,
  body: { client_uuid: string; expected_version?: number; data: z.infer<typeof CommunityData> },
) {
  const ctx = await access(req, tx, 'Manage advisory targeting');
  const data = { ...body.data, provenance: normalize(body.data.provenance) };
  officeAllowed(ctx.offices, data.office_id);
  await tx.repo(C.offices).require(data.office_id);
  const b = await tx.repo(C.barangays).require(data.barangay_id);
  assertInScope(ctx.person, 'sakuna', b.name);
  const prior = await replay<AlertCommunityRow>(
    req,
    tx,
    ctx,
    body.client_uuid,
    { action: 'community', id, body: { ...body, data } },
    'community',
  );
  if ('result' in prior) {
    await communityScope(req, tx, prior.result.id, 'Manage advisory targeting');
    return prior.result;
  }
  validateProvenance(data.provenance, req.server.deps.clock.now().toISOString());
  let saved: AlertCommunityRow;
  if (id) {
    const { community } = await communityScope(req, tx, id, 'Manage advisory targeting');
    assertVersion('alert_community', community, body.expected_version);
    if (community.office_id !== data.office_id || community.barangay_id !== data.barangay_id)
      throw new AppError(
        400,
        'COMMUNITY_PARENT_IMMUTABLE',
        "A community's office and barangay cannot be changed. Create a new community instead.",
      );
    const before = {
      office_id: community.office_id,
      barangay_id: community.barangay_id,
      name: community.name,
      provenance: community.provenance,
      active: community.active,
    };
    if (isDeepStrictEqual(before, data)) {
      markNoChange(req);
      await remember(req, tx, ctx, body.client_uuid, prior.digest, 'community', community);
      return community;
    }
    if (data.provenance.checked_at < community.updated_at)
      throw new AppError(400, 'TARGETING_CHECK_PREDATES_CHANGE', 'Source check must follow the current community revision');
    saved = await tx.repo(C.alertCommunities).update(id, data, community.version);
  } else saved = await tx.repo(C.alertCommunities).insert(data);
  await tx.repo(C.alertTargetHistory).insert({
    target_id: saved.id,
    kind: 'community',
    office_id: saved.office_id,
    barangay_id: saved.barangay_id,
    ...actor(ctx, req.server.deps.clock.now().toISOString()),
    snapshot: saved,
  });
  await appendAudit(tx, req, { action: 'alert.community', entity: 'alert_community', entity_id: saved.id, after: saved });
  await remember(req, tx, ctx, body.client_uuid, prior.digest, 'community', saved);
  return saved;
}
/**
 * BE-21 (owner, 18 Nov 2026, "Allow overlapping groups"): a resident may be in several communities, one membership per
 * (community, resident) pair. This adds, renews or removes (`active: false`) the resident's membership of this one
 * community only; their other memberships are not touched. `expected_version` is this pair's version, 0 for a new one.
 * Both `PUT /staff/alert-communities/{id}/members/{userId}` and the deprecated `PUT /staff/alert-memberships/{userId}`
 * (community in the body) come here, with the same replay payload, so the two never differ.
 */
export async function writeMembership(
  req: FastifyRequest,
  tx: RepositoryFactory,
  userId: string,
  body: { client_uuid: string; expected_version: number; community_id: string; provenance: z.infer<typeof Provenance>; active: boolean },
) {
  const { ctx, community } = await communityScope(req, tx, body.community_id, 'Manage advisory targeting');
  const existing = await tx.repo(C.alertMemberships).findOne({ community_id: community.id, user_id: userId });
  const prior = await replay<AlertMembershipRow>(req, tx, ctx, body.client_uuid, { action: 'membership', userId, body }, 'membership');
  if ('result' in prior) return prior.result;
  if (existing) assertVersion('alert_membership', existing, body.expected_version);
  else if (body.expected_version !== 0) throw new AppError(409, 'VERSION_CONFLICT', 'Initial membership version must be0');
  const provenance = normalize(body.provenance);
  validateProvenance(provenance, req.server.deps.clock.now().toISOString());
  const user = await tx.repo(C.users).require(userId);
  const account = await tx.repo(C.residentAccounts).findOne({ user_id: userId });
  if (
    user.kind !== 'citizen' ||
    !account ||
    (body.active && (user.disabled_at || account.blocked || account.barangay_id !== community.barangay_id || !community.active))
  )
    throw new AppError(400, 'INVALID_COMMUNITY_MEMBER', "Choose an active resident account in this community's barangay.");
  const data = {
    user_id: userId,
    community_id: community.id,
    provenance,
    active: body.active,
    account_fingerprint: accountFingerprint(user, account),
  };
  if (
    existing &&
    isDeepStrictEqual(data, {
      user_id: existing.user_id,
      community_id: existing.community_id,
      provenance: existing.provenance,
      active: existing.active,
      account_fingerprint: existing.account_fingerprint,
    })
  ) {
    markNoChange(req);
    await remember(req, tx, ctx, body.client_uuid, prior.digest, 'membership', existing);
    return existing;
  }
  if (provenance.checked_at < account.updated_at || (existing && provenance.checked_at < existing.updated_at))
    throw new AppError(400, 'TARGETING_CHECK_PREDATES_CHANGE', 'Membership check must follow account and previous membership changes');
  const saved = existing
    ? await tx.repo(C.alertMemberships).update(existing.id, data, existing.version)
    : await tx.repo(C.alertMemberships).insert(data);
  await tx.repo(C.alertTargetHistory).insert({
    target_id: saved.id,
    kind: 'membership',
    office_id: community.office_id,
    barangay_id: community.barangay_id,
    ...actor(ctx, req.server.deps.clock.now().toISOString()),
    snapshot: saved,
  });
  await appendAudit(tx, req, { action: 'alert.membership', entity: 'alert_membership', entity_id: saved.id, after: saved });
  await remember(req, tx, ctx, body.client_uuid, prior.digest, 'membership', saved);
  return saved;
}
