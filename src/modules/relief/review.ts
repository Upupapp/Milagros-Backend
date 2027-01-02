import type { FastifyRequest } from 'fastify';
import { NotFoundError, type RepositoryFactory } from '../../ports/repository.ts';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { pageAfterId } from '../../lib/pagination.ts';
import { access, scoped, projectStaff, referenceChecked } from './service.ts';
import { can } from '../access/engine.ts';
import { canonicalFamily } from '../evacuees/identity.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { appendAudit } from '../audit/audit.ts';
import { hash } from '../damage/service.ts';
import { Review, type ReviewBodyType } from './review-schemas.ts';
import { assertWithin } from '../../lib/row-limits.ts';
import { displayName } from '../../lib/format-name.ts';
import { hasWords } from '../../lib/fold-text.ts';

function bound(n: number) {
  assertWithin(n, 500, 'relief records', {
    message: 'Narrow the local scope; no silent truncation',
    legacy: { code: 'RELIEF_LOCAL_LIMIT', status: 409 },
  });
}
async function reviews(tx: RepositoryFactory, id: string) {
  const rows = await tx.repo(C.reliefReviews).find({ where: { request_id: id }, limit: 501 });
  bound(rows.length);
  return rows.sort((a, b) => b.review_version - a.review_version);
}
const actual = (ctx: Awaited<ReturnType<typeof access>>) => {
  if (ctx.viewingAs) throw new AppError(403, 'RELIEF_ACTUAL_ACTOR_REQUIRED', 'Administrative review requires the actual staff actor');
};
async function detail(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'View') {
  const { ctx, row } = await scoped(req, tx, id, action);
  if (row.phase !== 'draft' || row.target.kind !== 'family')
    throw new AppError(409, 'RELIEF_NOT_DRAFT', 'Only current family drafts have an administrative review');
  const identity = await canonicalFamily(tx, row.target.family_id);
  if (
    identity.owner_account_id !== row.owner_account_id ||
    identity.owner_user_id !== row.owner_user_id ||
    identity.fingerprint !== row.identity_fingerprint
  )
    throw new AppError(409, 'RELIEF_IDENTITY_CHANGED', 'The family changed. Edit the draft to refresh the family before you review it.');
  const w = await tx.repo(C.reliefWarehouses).require(row.warehouse_id),
    i = await tx.repo(C.reliefItems).require(row.item_id),
    c = await tx.repo(C.reliefCycles).require(row.cycle_id);
  for (const ref of [w, i, c]) {
    if (!ref.active) throw new AppError(409, 'RELIEF_REVIEW_REFERENCE_UNAVAILABLE', 'Current active references required');
    referenceChecked(req, ref.provenance);
  }
  const family = await tx.repo(C.families).require(identity.family_id),
    head = await tx.repo(C.individuals).require(family.head_individual_id);
  const latest = (await reviews(tx, id))[0];
  return {
    ctx,
    value: {
      contract: 'S07-REVIEW-1' as const,
      request: projectStaff(ctx, row),
      family_label: `${displayName(head)} family`,
      item_label: i.name,
      cycle_label: c.name,
      warehouse_label: w.name,
      review_version: latest?.review_version ?? 0,
      latest_review: latest ? Review.parse(latest) : null,
      capabilities: { record_review: !ctx.viewingAs && can(ctx.person, 'sakuna', 'Relief & logistics', 'Approve relief') },
      server_time: req.server.deps.clock.now().toISOString(),
    },
  };
}
export async function reviewDetail(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  return (await detail(req, tx, id)).value;
}
export async function recordReview(req: FastifyRequest, tx: RepositoryFactory, id: string, body: ReviewBodyType) {
  const current = await detail(req, tx, id, 'Approve relief');
  actual(current.ctx);
  if (await tx.repo(C.reliefRuleCommands).findOne({ actor_user_id: current.ctx.user.id, client_uuid: body.client_uuid }))
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a rule or mapping. Start again from the page.');
  if (
    (await tx.repo(C.reliefPhysicalCommands).findOne({ actor_user_id: current.ctx.user.id, client_uuid: body.client_uuid })) ||
    (await tx.repo(C.reliefCoverageCommands).findOne({ actor_user_id: current.ctx.user.id, client_uuid: body.client_uuid }))
  )
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for coverage or a decision. Start again from the page.');
  const digest = hash({ path: req.routeOptions.url, params: req.params, acting_person: current.ctx.person.id, body });
  const prior = await tx.repo(C.reliefCommands).findOne({ actor_user_id: current.ctx.user.id, client_uuid: body.client_uuid });
  if (prior) {
    if (prior.digest !== digest || prior.resource_kind !== 'request_review' || prior.resource_id !== id)
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a different action. Start again from the page.');
    const original = Review.parse(prior.result);
    if (original.acting_person_id !== current.ctx.person.id) throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Acting identity changed');
    markNoChange(req);
    return { original, current: current.value };
  }
  assertVersion('relief_request', current.value.request, body.expected_request_version);
  if (body.expected_review_version !== current.value.review_version)
    throw new AppError(409, 'RELIEF_REVIEW_VERSION_CONFLICT', 'Administrative review moved on; compare current detail');
  bound(current.value.review_version + 1);
  const original = Review.parse({
    id: req.server.deps.ids.uuid(),
    request_id: id,
    reviewed_request_version: body.expected_request_version,
    review_version: current.value.review_version + 1,
    disposition: body.disposition,
    reason: body.reason,
    source: body.source,
    actor_user_id: current.ctx.user.id,
    acting_person_id: current.ctx.person.id,
    recorded_at: req.server.deps.clock.now().toISOString(),
    command_uuid: body.client_uuid,
  });
  await tx.repo(C.reliefReviews).insert(original);
  await tx.repo(C.reliefCommands).insert({
    actor_user_id: current.ctx.user.id,
    client_uuid: body.client_uuid,
    digest,
    resource_kind: 'request_review',
    resource_id: id,
    result: original,
  });
  await appendAudit(tx, req, {
    action: 'relief.request_review',
    entity: 'relief_request',
    entity_id: id,
    after: {
      review_id: original.id,
      review_version: original.review_version,
      reviewed_request_version: original.reviewed_request_version,
      disposition: original.disposition,
    },
  });
  return { original, current: (await detail(req, tx, id)).value };
}
export async function recoverReview(req: FastifyRequest, tx: RepositoryFactory, uuid: string) {
  const ctx = await access(req, tx, 'Approve relief');
  actual(ctx);
  const cmd = await tx.repo(C.reliefCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid });
  if (!cmd || cmd.resource_kind !== 'request_review')
    throw new AppError(404, 'RELIEF_REVIEW_COMMAND_NOT_FOUND', 'No completed own review command; absence does not prove non-execution');
  const original = Review.parse(cmd.result);
  if (original.acting_person_id !== ctx.person.id)
    throw new AppError(404, 'RELIEF_REVIEW_COMMAND_NOT_FOUND', 'No own acting-person review command');
  return { original, current: (await detail(req, tx, cmd.resource_id, 'Approve relief')).value };
}
export async function reviewHistory(req: FastifyRequest, tx: RepositoryFactory, id: string, q: { limit: number; cursor?: string }) {
  const d = await detail(req, tx, id);
  const rows = (await reviews(tx, id)).map((r) => Review.parse(r));
  return pageAfterId(
    rows,
    q.cursor,
    q.limit,
    hash({
      actor: d.ctx.user.id,
      person: d.ctx.person.id,
      scope: d.ctx.person.scope,
      offices: d.ctx.offices,
      warehouses: d.ctx.warehouses,
      id,
    }) + ':',
  );
}
export async function reviewQueue(
  req: FastifyRequest,
  tx: RepositoryFactory,
  q: { review_status: string; query?: string; limit: number; cursor?: string },
) {
  const ctx = await access(req, tx),
    rows = await tx
      .repo(C.reliefRequests)
      .find({ where: { phase: 'draft' }, ...(ctx.warehouses ? { in: { warehouse_id: ctx.warehouses } } : {}), limit: 501 });
  bound(rows.length);
  const items = [];
  const query = (q.query ?? '').trim().toLowerCase();
  for (const row of rows) {
    if (row.target.kind !== 'family') continue;
    let d;
    try {
      d = (await detail(req, tx, row.id)).value;
    } catch (e) {
      if (
        e instanceof NotFoundError ||
        (e instanceof AppError &&
          ([403, 404].includes(e.statusCode) ||
            [
              'RELIEF_IDENTITY_CHANGED',
              'RELIEF_NOT_DRAFT',
              'RELIEF_REVIEW_REFERENCE_UNAVAILABLE',
              'RELIEF_SOURCE_NOT_CURRENT',
              'EVAC_IDENTITY_INCONSISTENT',
            ].includes(e.code)))
      )
        continue;
      throw e;
    }
    if (
      query &&
      ![row.id, row.target.family_id, d.family_label].some((v) => v.toLowerCase().includes(query)) &&
      !hasWords(d.family_label, query)
    )
      continue;
    const r = d.latest_review,
      stale = !!r && r.reviewed_request_version !== row.version;
    if (
      (q.review_status === 'unreviewed' && r) ||
      (q.review_status === 'stale' && !stale) ||
      (['needs_information', 'recommendation'].includes(q.review_status) && (!r || stale || r.disposition !== q.review_status))
    )
      continue;
    items.push({
      id: row.id,
      version: row.version,
      family_label: d.family_label,
      item_label: d.item_label,
      cycle_label: d.cycle_label,
      warehouse_label: d.warehouse_label,
      quantity: row.quantity,
      updated_at: row.updated_at,
      latest_review: r,
      created_at: row.created_at,
    });
  }
  items.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  return pageAfterId(
    items,
    q.cursor,
    q.limit,
    hash({
      actor: ctx.user.id,
      person: ctx.person.id,
      scope: ctx.person.scope,
      offices: ctx.offices,
      warehouses: ctx.warehouses,
      filter: q.review_status,
      query,
    }) + ':',
  );
}
