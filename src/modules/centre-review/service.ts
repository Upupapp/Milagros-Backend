import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { answersPending, objectIntact } from '../../lib/unit-objects.ts';
import { assertCan, assertSub, requireStaff } from '../access/service.ts';
import { can } from '../access/engine.ts';
import { isSessionRevoked } from '../identity/sessions.ts';
import { scoped } from '../centre-config/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange } from '../audit/no-change.ts';
import {
  actions,
  item,
  PURPOSE,
  boundary,
  TrustData,
  Manifest,
  type Case,
  type Prepare,
  type Recapture,
  type Decide,
  type Revoke,
  type Provenance,
  type Receipt,
  type Fence,
} from './schemas.ts';
const now = (req: FastifyRequest) => req.server.deps.clock.now().toISOString();
const conflict = (m: string) => new AppError(409, 'REVIEW_CONFLICT', m);
const denied = (m: string) => new AppError(403, 'REVIEW_AUTHORITY', m);
const unavailable = (m: string) => new AppError(503, 'REVIEW_UNAVAILABLE', m);
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
type CaseRow = z.infer<typeof Case>;
type Kind = z.infer<typeof Fence>['kind'];
const forKind: Record<Kind, string> = {
  provenance: 'Edit review provenance',
  prepare: 'Prepare administrative review',
  recapture: 'Prepare administrative review',
  submit: 'Submit administrative review',
  decide: 'Decide administrative review',
  revoke: 'Revoke administrative review',
};
function enabled(req: FastifyRequest) {
  if (
    !req.server.config.CENTRE_REVIEW_SYNTHETIC ||
    req.server.config.NODE_ENV === 'production' ||
    req.server.config.AUTH_PROVIDER !== 'mock'
  )
    throw unavailable('Real policy unavailable; synthetic review is disabled');
}
export async function access(req: FastifyRequest, tx: RepositoryFactory, action = 'View', privateRequired = false) {
  req.staffCtx = undefined;
  const ctx = await requireStaff(req),
    u = await tx.repo(C.users).require(ctx.user.id),
    session = req.auth?.session;
  if (
    u.disabled_at ||
    u.token_version !== ctx.user.token_version ||
    (session && (session.expiresAt <= req.server.deps.clock.now() || (session.key && (await isSessionRevoked(tx, session.key)))))
  )
    throw new AppError(401, 'SESSION_REVOKED', 'Current session required');
  if (ctx.viewingAs || ctx.actor.superAdmin || ctx.person.id !== ctx.actor.id || u.person_id !== ctx.person.id)
    throw denied('Exact actual ordinary user/person required; no Super Admin or view-as');
  assertSub(ctx.person, 'sakuna', item);
  assertCan(ctx.person, 'sakuna', item, 'View');
  assertCan(ctx.person, 'sakuna', item, action);
  if (privateRequired) assertCan(ctx.person, 'sakuna', item, 'View review private');
  return ctx;
}
async function target(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'View', priv = false) {
  const ctx = await access(req, tx, action, priv),
    a = await scoped(req, tx, id, 'View', true);
  req.staffCtx = ctx;
  if (priv) assertCan(ctx.person, 'sakuna', 'Centre configuration', 'View private configuration evidence');
  return { ...a, ctx };
}
function validPeriod(req: FastifyRequest, v: { effective: string; expires: string; revoked: boolean }) {
  const t = Date.parse(now(req));
  return (
    !v.revoked &&
    Number.isFinite(Date.parse(v.effective)) &&
    Number.isFinite(Date.parse(v.expires)) &&
    Date.parse(v.effective) < Date.parse(v.expires) &&
    t >= Date.parse(v.effective) &&
    t < Date.parse(v.expires)
  );
}
async function trust(req: FastifyRequest, tx: RepositoryFactory, id: string, allowInactive = false) {
  enabled(req);
  const p = await tx.repo(C.reviewTrust).findOne({ configuration_id: id });
  if (!p) throw unavailable('No configured synthetic policy; real policy remains unavailable');
  TrustData.parse(p);
  if (p.purpose !== PURPOSE || (!allowInactive && !validPeriod(req, p)))
    throw unavailable('Synthetic policy revoked, expired or not yet effective');
  return p;
}
function designation(
  req: FastifyRequest,
  p: Awaited<ReturnType<typeof trust>>,
  ctx: Awaited<ReturnType<typeof access>>,
  role: 'preparer' | 'reviewer' | 'editor',
) {
  const d = p.designations.find(
    (d) => d.user_id === ctx.user.id && d.person_id === ctx.person.id && d.role === role && d.purpose === PURPOSE,
  );
  if (!d || !validPeriod(req, d)) throw denied('Current exact purpose-qualified synthetic designation required');
  return d;
}
export async function context(req: FastifyRequest, tx: RepositoryFactory) {
  const ctx = await access(req, tx);
  return {
    ...boundary,
    person_id: ctx.person.id,
    user_id: ctx.user.id,
    actions: actions.filter((a) => can(ctx.person, 'sakuna', item, a)),
    synthetic_enabled: req.server.config.CENTRE_REVIEW_SYNTHETIC,
    server_time: now(req),
    limits: { cases_per_configuration: 100, commands_per_configuration: 1000, events_per_configuration: 2000, selected_evidence: 50 },
  };
}
export async function policy(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const a = await target(req, tx, id),
    priv =
      can(a.ctx.person, 'sakuna', item, 'View review private') &&
      can(a.ctx.person, 'sakuna', 'Centre configuration', 'View private configuration evidence');
  const p = await tx.repo(C.reviewTrust).findOne({ configuration_id: id }),
    provenance = await tx.repo(C.reviewProvenance).findOne({ configuration_id: id });
  return {
    ...boundary,
    configuration_id: id,
    private_fields: priv ? ('included' as const) : ('withheld' as const),
    configured: !!p && req.server.config.CENTRE_REVIEW_SYNTHETIC,
    policy: priv ? p : null,
    provenance: priv ? provenance : null,
    server_time: now(req),
  };
}
/** Only a local fixture/setup script may call this, never a route. Not production or an editable trust endpoint. */
export async function bootstrap(req: Pick<FastifyRequest, 'server'>, tx: RepositoryFactory, input: z.infer<typeof TrustData>) {
  enabled(req as FastifyRequest);
  const v = TrustData.parse(input);
  if (await tx.repo(C.reviewTrust).findOne({ configuration_id: v.configuration_id }))
    throw conflict('Synthetic trust bootstrap is insert-only');
  const people = new Set(v.designations.map((d) => d.person_id)),
    users = new Set(v.designations.map((d) => d.user_id));
  if (
    people.size !== v.designations.length ||
    users.size !== v.designations.length ||
    v.designations.filter((d) => d.role === 'preparer').length !== 1 ||
    v.designations.filter((d) => d.role === 'editor').length !== 1 ||
    v.designations.filter((d) => d.role === 'reviewer').length < 2
  )
    throw denied('Distinct A preparer/C editor/B and D reviewers required');
  for (const d of v.designations) {
    const u = await tx.repo(C.users).require(d.user_id),
      p = await tx.repo(C.staffProfiles).findOne({ user_id: d.user_id });
    if (
      !p ||
      p.super_admin ||
      p.person_id !== d.person_id ||
      u.person_id !== d.person_id ||
      u.kind !== 'staff' ||
      u.disabled_at ||
      d.purpose !== PURPOSE
    )
      throw denied('Bootstrap exact normal identity mapping required');
    if (Date.parse(d.expires) <= Date.parse(d.effective)) throw conflict('Synthetic designation period must be bounded');
  }
  if (Date.parse(v.expires) <= Date.parse(v.effective)) throw conflict('Synthetic policy period must be bounded');
  await tx.repo(C.centreConfigurations).require(v.configuration_id);
  return tx.repo(C.reviewTrust).insert(v);
}
export async function capture(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const a = await target(req, tx, id, 'View', true),
    p = await trust(req, tx, id),
    provenance = await tx.repo(C.reviewProvenance).findOne({ configuration_id: id });
  if (a.row.profile_revision !== a.profile.content_revision || a.row.proposal_status === 'withdrawn')
    throw conflict('Canonical profile binding or administrative proposal changed');
  const authors = new Set<string>();
  const hist = await tx.repo(C.centreConfigHistory).find({ where: { configuration_id: id }, limit: 501 });
  if (hist.length > 500) throw unavailable('Configuration history bound reached');
  for (const h of hist) authors.add(h.actor_user_id);
  if (provenance) authors.add(provenance.edited_by);
  const evidence = [];
  for (const eid of [...new Set(p.required_evidence_ids)].sort()) {
    const e = a.row.evidence.find((e) => e.id === eid);
    if (
      !e ||
      e.withdrawn ||
      e.bindings.profile_revision !== a.profile.content_revision ||
      e.bindings.inventory_revision !== a.row.inventory_revision ||
      e.bindings.policy_revision !== a.row.policy_revision ||
      (e.room_id && !a.row.inventory.rooms.some((r) => r.id === e.room_id && !r.archived))
    )
      throw conflict('Required evidence missing, withdrawn or source bindings stale');
    if ((e.effective && Date.parse(now(req)) < Date.parse(e.effective)) || (e.expires && Date.parse(now(req)) >= Date.parse(e.expires)))
      throw conflict('Claimed evidence time boundary unavailable');
    authors.add(e.recorded_by);
    const l = await tx.repo(C.centreOriginalLinks).findOne({ configuration_id: id, evidence_id: e.id, active: true });
    let original = null;
    if (l) {
      const f = await tx.repo(C.files).get(l.file_id),
        event = await tx
          .repo(C.centreOriginalEvents)
          .findOne({ configuration_id: id, evidence_id: e.id, file_id: l.file_id, action: 'attach' });
      if (!f || f.purpose !== 'centre_configuration_evidence' || f.deleted_at || !event)
        throw unavailable('Required original identity unavailable');
      if (!(await objectIntact(req.server.deps.storage, f)) && !answersPending()) throw unavailable('Required original bytes unavailable');
      authors.add(f.owner_user_id);
      original = {
        file_id: f.id,
        mime: f.mime,
        size: f.size,
        sha256: f.sha256,
        link_id: l.id,
        link_version: l.version,
        attach_event_id: event.id,
        uploaded_by: f.owner_user_id,
      };
    }
    if (p.require_originals && !original) throw unavailable('Synthetic prerequisite requires a current target-bound original');
    evidence.push({ id: e.id, version: e.version, kind: e.kind, recorded_by: e.recorded_by, bindings: e.bindings, original });
  }
  const { created_at: _c, updated_at: _u, ...policy } = p;
  return Manifest.parse({
    centre_id: a.row.centre_id,
    profile_revision: a.profile.content_revision,
    profile_sha256: hash(a.profile.profile),
    configuration_snapshot: a.row,
    configuration_id: id,
    configuration_version: a.row.version,
    dependency_revision: a.row.dependency_revision,
    inventory_revision: a.row.inventory_revision,
    proposal_policy_revision: a.row.policy_revision,
    proposal_status: a.row.proposal_status,
    authority_policy: policy,
    provenance: provenance
      ? {
          id: provenance.id,
          version: provenance.version,
          source: provenance.source,
          source_revision: provenance.source_revision,
          notes: provenance.notes,
          edited_by: provenance.edited_by,
        }
      : null,
    input_authors: [...authors].sort(),
    evidence,
  });
}
async function namespace(tx: RepositoryFactory, user: string, uuid: string) {
  if (
    (await tx.repo(C.centreConfigCommands).findOne({ actor_user_id: user, client_uuid: uuid })) ||
    (await tx.repo(C.centreOriginalIntents).findOne({ actor_user_id: user, client_uuid: uuid })) ||
    (await tx.repo(C.centreCommands).findOne({ actor_user_id: user, client_uuid: uuid })) ||
    (await tx.repo(C.centreImportRows).findOne({ actor_user_id: user, client_uuid: uuid }))
  )
    throw conflict('UUID belongs to another centre namespace');
}
async function prior(req: FastifyRequest, tx: RepositoryFactory, id: string, kind: Kind, body: { client_uuid: string }) {
  const a = await target(req, tx, id, forKind[kind], true);
  enabled(req);
  designation(
    req,
    await trust(req, tx, id, kind === 'revoke'),
    a.ctx,
    kind === 'provenance' ? 'editor' : kind === 'decide' || kind === 'revoke' ? 'reviewer' : 'preparer',
  );
  await namespace(tx, a.ctx.user.id, body.client_uuid);
  const digest = hash({ kind, path: req.routeOptions.url, params: req.params, body, person: a.ctx.person.id }),
    c = await tx.repo(C.reviewCommands).findOne({ actor_user_id: a.ctx.user.id, client_uuid: body.client_uuid });
  if (c) {
    designation(
      req,
      await trust(req, tx, id, kind === 'revoke'),
      a.ctx,
      kind === 'provenance' ? 'editor' : kind === 'decide' || kind === 'revoke' ? 'reviewer' : 'preparer',
    );
    if (c.configuration_id !== id || c.kind !== kind || c.acting_person_id !== a.ctx.person.id)
      throw conflict('UUID target/person/kind mismatch');
    if (c.result.state === 'closed_without_execution') throw conflict('UUID terminally fenced; no late execution');
    if (c.digest !== digest) throw conflict('UUID bound to another exact payload');
    markNoChange(req);
    return { ...a, digest, receipt: c.result };
  }
  if ((await tx.repo(C.reviewCommands).count({ configuration_id: id })) >= 1000 || (await tx.repo(C.reviewCommands).count()) >= 10000)
    throw unavailable('Review command limit');
  return { ...a, digest, receipt: null };
}
async function event(req: FastifyRequest, tx: RepositoryFactory, id: string, action: string, c: CaseRow | null, reason: string) {
  if ((await tx.repo(C.reviewEvents).count({ configuration_id: id })) >= 2000 || (await tx.repo(C.reviewEvents).count()) >= 20000)
    throw unavailable('Review event limit');
  const ctx = await access(req, tx);
  await tx.repo(C.reviewEvents).insert({
    configuration_id: id,
    case_id: c?.id ?? null,
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    action,
    reason,
    snapshot: c,
    recorded_at: now(req),
  });
  await appendAudit(tx, req, {
    action: 'centre_review.' + action,
    entity: 'centre_review',
    entity_id: c?.id ?? id,
    after: { case_version: c?.version ?? null, synthetic: true },
  });
}
async function remember(
  req: FastifyRequest,
  tx: RepositoryFactory,
  a: Awaited<ReturnType<typeof prior>>,
  kind: Kind,
  uuid: string,
  id: string,
  resource: { id: string; version: number },
  caseId: string | null,
) {
  const result: z.infer<typeof Receipt> = {
    client_uuid: uuid,
    configuration_id: id,
    kind,
    state: 'recorded',
    resource_id: resource.id,
    resource_version: resource.version,
    case_id: caseId,
    recorded_at: now(req),
    definitive_no_execution: false,
  };
  await tx.repo(C.reviewCommands).insert({
    actor_user_id: a.ctx.user.id,
    acting_person_id: a.ctx.person.id,
    client_uuid: uuid,
    configuration_id: id,
    kind,
    digest: a.digest,
    result,
  });
  return result;
}
async function sameManifest(req: FastifyRequest, tx: RepositoryFactory, id: string, m: z.infer<typeof Manifest>) {
  const current = await capture(req, tx, id);
  if (!isDeepStrictEqual(current, m)) throw conflict('Manifest differs from current exact inputs; explicit draft recapture required');
  return current;
}
async function own(a: Awaited<ReturnType<typeof target>>, c: CaseRow) {
  if (c.prepared_by !== a.ctx.user.id || c.prepared_person_id !== a.ctx.person.id)
    throw denied('Only original actual preparer may recapture or submit');
}
export async function provenance(req: FastifyRequest, tx: RepositoryFactory, id: string, b: z.infer<typeof Provenance>) {
  const a = await prior(req, tx, id, 'provenance', b);
  if (a.receipt) return a.receipt;
  designation(req, await trust(req, tx, id), a.ctx, 'editor');
  const old = await tx.repo(C.reviewProvenance).findOne({ configuration_id: id });
  if ((old?.version ?? 0) !== b.expected_version) throw conflict('Provenance version changed');
  const data = { source: b.source, source_revision: b.source_revision, notes: b.notes, edited_by: a.ctx.user.id };
  const row = old
    ? await tx.repo(C.reviewProvenance).update(old.id, data, old.version)
    : await tx.repo(C.reviewProvenance).insert({ configuration_id: id, ...data });
  await event(req, tx, id, 'provenance', null, 'Synthetic provenance draft only; no designation change');
  return remember(req, tx, a, 'provenance', b.client_uuid, id, row, null);
}
export async function prepare(req: FastifyRequest, tx: RepositoryFactory, id: string, b: z.infer<typeof Prepare>) {
  const a = await prior(req, tx, id, 'prepare', b);
  if (a.receipt) return a.receipt;
  designation(req, await trust(req, tx, id), a.ctx, 'preparer');
  await sameManifest(req, tx, id, b.manifest);
  if ((await tx.repo(C.reviewCases).count({ configuration_id: id })) >= 100 || (await tx.repo(C.reviewCases).count()) >= 1000)
    throw unavailable('Review case limit');
  let head = await tx.repo(C.reviewLineage).findOne({ configuration_id: id });
  if (
    (head?.version ?? 0) !== b.expected_lineage_version ||
    (head?.current_case_id !== b.predecessor_id && !(head === null && b.predecessor_id === null))
  )
    throw conflict('Explicit predecessor/head changed');
  if (b.predecessor_id) {
    const p = await tx.repo(C.reviewCases).require(b.predecessor_id);
    if (p.configuration_id !== id || !p.decision_id) throw conflict('Decided same-configuration predecessor required');
  }
  if (!head) head = await tx.repo(C.reviewLineage).insert({ configuration_id: id, current_case_id: null });
  const row = await tx.repo(C.reviewCases).insert({
    configuration_id: id,
    centre_id: a.row.centre_id,
    prepared_by: a.ctx.user.id,
    prepared_person_id: a.ctx.person.id,
    state: 'draft',
    manifest: b.manifest,
    predecessor_id: b.predecessor_id,
    captured_lineage_version: head.version,
    reason: b.reason,
    decision_id: null,
    invalidated_at: null,
    invalidation_reasons: [],
  });
  await event(req, tx, id, 'prepare', row, b.reason);
  return remember(req, tx, a, 'prepare', b.client_uuid, id, row, row.id);
}
async function getCase(tx: RepositoryFactory, id: string, caseId: string, version?: number) {
  const c = await tx.repo(C.reviewCases).require(caseId);
  if (c.configuration_id !== id) throw new AppError(404, 'NOT_FOUND', 'Case unavailable');
  if (version !== undefined && c.version !== version) throw conflict('Case version changed');
  return c;
}
export async function recapture(req: FastifyRequest, tx: RepositoryFactory, id: string, caseId: string, b: z.infer<typeof Recapture>) {
  const a = await prior(req, tx, id, 'recapture', b);
  if (a.receipt) return a.receipt;
  designation(req, await trust(req, tx, id), a.ctx, 'preparer');
  const c = await getCase(tx, id, caseId, b.expected_version);
  await own(a, c);
  if (c.state !== 'draft') throw conflict('Only draft can recapture');
  await sameManifest(req, tx, id, b.manifest);
  const h = await tx.repo(C.reviewLineage).findOne({ configuration_id: id });
  if (h?.current_case_id !== c.predecessor_id) throw conflict('Predecessor changed; do not silently branch');
  const row = await tx.repo(C.reviewCases).update(c.id, { manifest: b.manifest, captured_lineage_version: h.version }, c.version);
  await event(req, tx, id, 'recapture', row, 'Explicit exact input recapture');
  return remember(req, tx, a, 'recapture', b.client_uuid, id, row, row.id);
}
export async function submit(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  caseId: string,
  b: { client_uuid: string; expected_version: number },
) {
  const a = await prior(req, tx, id, 'submit', b);
  if (a.receipt) return a.receipt;
  designation(req, await trust(req, tx, id), a.ctx, 'preparer');
  const c = await getCase(tx, id, caseId, b.expected_version);
  await own(a, c);
  if (c.state !== 'draft') throw conflict('Draft required');
  await sameManifest(req, tx, id, c.manifest);
  const policy = await trust(req, tx, id);
  if (
    !policy.designations.some(
      (d) =>
        d.role === 'reviewer' &&
        validPeriod(req, d) &&
        d.user_id !== c.prepared_by &&
        d.person_id !== c.prepared_person_id &&
        !c.manifest.input_authors.includes(d.user_id),
    )
  )
    throw denied('No current separated purpose-qualified synthetic reviewer');
  const h = await tx.repo(C.reviewLineage).findOne({ configuration_id: id });
  if (h?.version !== c.captured_lineage_version || h.current_case_id !== c.predecessor_id) throw conflict('Lineage changed');
  const row = await tx.repo(C.reviewCases).update(c.id, { state: 'submitted' }, c.version);
  await event(req, tx, id, 'submit', row, 'Synthetic administrative submission');
  return remember(req, tx, a, 'submit', b.client_uuid, id, row, row.id);
}
export async function decide(req: FastifyRequest, tx: RepositoryFactory, id: string, caseId: string, b: z.infer<typeof Decide>) {
  const a = await prior(req, tx, id, 'decide', b);
  if (a.receipt) return a.receipt;
  const p = await trust(req, tx, id),
    d = designation(req, p, a.ctx, 'reviewer'),
    c = await getCase(tx, id, caseId, b.expected_version);
  if (c.state !== 'submitted' || c.decision_id) throw conflict('Undecided submitted case required');
  await sameManifest(req, tx, id, c.manifest);
  if (
    c.prepared_by === a.ctx.user.id ||
    c.prepared_person_id === a.ctx.person.id ||
    c.manifest.input_authors.includes(a.ctx.user.id) ||
    p.designations.some((x) => x.user_id === a.ctx.user.id && x.role === 'editor')
  )
    throw denied('Reviewer must differ from preparer, every recorded input author/uploader/provenance editor and trust editor');
  const h = await tx.repo(C.reviewLineage).findOne({ configuration_id: id });
  if (!h || h.version !== c.captured_lineage_version || h.current_case_id !== c.predecessor_id)
    throw conflict('Another decision/revoke/replacement won; no multiple current branches');
  await target(req, tx, id, 'Decide administrative review', true);
  designation(req, await trust(req, tx, id), a.ctx, 'reviewer');
  const grants = await tx.repo(C.staffGrants).find({ where: { staff_id: a.ctx.profile.id } });
  const decision = await tx.repo(C.reviewDecisions).insert({
    case_id: c.id,
    configuration_id: id,
    case_version: c.version,
    actor_user_id: a.ctx.user.id,
    acting_person_id: a.ctx.person.id,
    outcome: b.outcome,
    reason: b.reason,
    recorded_at: now(req),
    manifest: c.manifest,
    reviewer_profile_version: a.ctx.profile.version,
    reviewer_grants: grants.map((g) => ({ id: g.id, version: g.version })).sort((a, b) => a.id.localeCompare(b.id)),
    reviewer_token_version: a.ctx.user.token_version,
    reviewer_designation: d,
  });
  const row = await tx.repo(C.reviewCases).update(c.id, { state: b.outcome, decision_id: decision.id }, c.version);
  await tx.repo(C.reviewLineage).update(h.id, { current_case_id: c.id }, h.version);
  await target(req, tx, id, 'Decide administrative review', true);
  designation(req, await trust(req, tx, id), a.ctx, 'reviewer');
  await event(req, tx, id, 'decide', row, b.reason);
  return remember(req, tx, a, 'decide', b.client_uuid, id, row, row.id);
}
export async function revoke(req: FastifyRequest, tx: RepositoryFactory, id: string, caseId: string, b: z.infer<typeof Revoke>) {
  const a = await prior(req, tx, id, 'revoke', b);
  if (a.receipt) return a.receipt;
  designation(req, await trust(req, tx, id, true), a.ctx, 'reviewer');
  const c = await getCase(tx, id, caseId, b.expected_version);
  if (c.state === 'revoked' || !c.decision_id || c.decision_id !== b.decision_id) throw conflict('Exact nonrevoked decision required');
  if (c.prepared_by === a.ctx.user.id || c.prepared_person_id === a.ctx.person.id || c.manifest.input_authors.includes(a.ctx.user.id))
    throw denied('Preparer may not revoke own case');
  const row = await tx.repo(C.reviewCases).update(c.id, { state: 'revoked' }, c.version),
    h = await tx.repo(C.reviewLineage).findOne({ configuration_id: id });
  if (h?.current_case_id === c.id) await tx.repo(C.reviewLineage).update(h.id, { current_case_id: c.id }, h.version);
  await event(req, tx, id, 'revoke', row, b.reason);
  return remember(req, tx, a, 'revoke', b.client_uuid, id, row, row.id);
}
export async function receipt(req: FastifyRequest, tx: RepositoryFactory, id: string, uuid: string) {
  const a = await target(req, tx, id, 'View', true);
  await namespace(tx, a.ctx.user.id, uuid);
  const c = await tx.repo(C.reviewCommands).findOne({ actor_user_id: a.ctx.user.id, client_uuid: uuid });
  if (!c || c.configuration_id !== id || c.acting_person_id !== a.ctx.person.id)
    throw new AppError(
      404,
      'REVIEW_COMMAND_UNKNOWN',
      'The result is not known yet. It may still have been recorded; check the list before you send it again.',
    );
  const current = await target(req, tx, id, forKind[c.kind], true);
  designation(
    req,
    await trust(req, tx, id, c.kind === 'revoke'),
    current.ctx,
    c.kind === 'provenance' ? 'editor' : c.kind === 'decide' || c.kind === 'revoke' ? 'reviewer' : 'preparer',
  );
  return c.result;
}
export async function fence(req: FastifyRequest, tx: RepositoryFactory, id: string, uuid: string, b: { kind: Kind }) {
  const a = await target(req, tx, id, forKind[b.kind], true);
  enabled(req);
  await namespace(tx, a.ctx.user.id, uuid);
  const c = await tx.repo(C.reviewCommands).findOne({ actor_user_id: a.ctx.user.id, client_uuid: uuid });
  if (c) {
    if (c.configuration_id !== id || c.kind !== b.kind || c.acting_person_id !== a.ctx.person.id)
      throw conflict('UUID target/kind/person mismatch');
    markNoChange(req);
    return c.result;
  }
  if ((await tx.repo(C.reviewCommands).count({ configuration_id: id })) >= 1000) throw unavailable('Review command limit');
  const result: z.infer<typeof Receipt> = {
    client_uuid: uuid,
    configuration_id: id,
    kind: b.kind,
    state: 'closed_without_execution',
    resource_id: null,
    resource_version: null,
    case_id: null,
    recorded_at: now(req),
    definitive_no_execution: true,
  };
  await tx.repo(C.reviewCommands).insert({
    actor_user_id: a.ctx.user.id,
    acting_person_id: a.ctx.person.id,
    client_uuid: uuid,
    configuration_id: id,
    kind: b.kind,
    digest: null,
    result,
  });
  await event(req, tx, id, 'terminal_fence', null, 'Explicit serialized nonexecution fence');
  return result;
}
export async function current(req: FastifyRequest, tx: RepositoryFactory, id: string, caseId: string) {
  await target(req, tx, id, 'View', true);
  let c = await getCase(tx, id, caseId);
  const decision = c.decision_id ? await tx.repo(C.reviewDecisions).require(c.decision_id) : null;
  let head = await tx.repo(C.reviewLineage).findOne({ configuration_id: id });
  let manifest: z.infer<typeof Manifest> | null = null;
  const reasons: string[] = [];
  try {
    manifest = await capture(req, tx, id);
    if (!isDeepStrictEqual(manifest, c.manifest)) reasons.push('input_manifest_changed');
  } catch (e) {
    if (e instanceof AppError && [409, 503].includes(e.statusCode)) reasons.push(e.code);
    else throw e;
  }
  if (c.state !== 'administratively_approved') reasons.push(c.state);
  if (head?.current_case_id !== c.id) reasons.push('superseded_or_not_head');
  if (c.invalidated_at) reasons.push(...c.invalidation_reasons);
  if (decision) {
    const u = await tx.repo(C.users).get(decision.actor_user_id),
      p = await tx.repo(C.staffProfiles).findOne({ user_id: decision.actor_user_id }),
      grants = p ? await tx.repo(C.staffGrants).find({ where: { staff_id: p.id } }) : [];
    if (
      !u ||
      u.disabled_at ||
      u.token_version !== decision.reviewer_token_version ||
      !p ||
      p.version !== decision.reviewer_profile_version ||
      p.person_id !== decision.acting_person_id ||
      !isDeepStrictEqual(
        grants.map((g) => ({ id: g.id, version: g.version })).sort((a, b) => a.id.localeCompare(b.id)),
        decision.reviewer_grants,
      )
    )
      reasons.push('reviewer_authority_revision_changed');
    if (!validPeriod(req, decision.reviewer_designation)) reasons.push('reviewer_qualification_expired_or_revoked');
  }
  // Durable observation latch: a successful private current read may append ONE invalidation event/audit.
  const invalid = reasons.filter(
    (r) => !['draft', 'submitted', 'administratively_rejected', 'revoked', 'superseded_or_not_head'].includes(r),
  );
  if (c.state === 'administratively_approved' && !c.invalidated_at && invalid.length) {
    await target(req, tx, id, 'View', true);
    c = await tx.repo(C.reviewCases).update(c.id, { invalidated_at: now(req), invalidation_reasons: [...new Set(invalid)] }, c.version);
    if (head?.current_case_id === c.id) head = await tx.repo(C.reviewLineage).update(head.id, { current_case_id: c.id }, head.version);
    await event(req, tx, id, 'invalidate', c, invalid.join(', '));
  }
  return {
    ...boundary,
    case: c,
    decision,
    lineage: head ? { id: head.id, version: head.version, current_case_id: head.current_case_id } : null,
    applicability: { administratively_current: reasons.length === 0, reasons: [...new Set(reasons)], invalidated_at: c.invalidated_at },
    current_manifest: manifest,
    comparison_available: manifest !== null,
    server_time: now(req),
  };
}
export async function history(req: FastifyRequest, tx: RepositoryFactory, id: string, query: { limit?: number; cursor?: string | null }) {
  const a = await target(req, tx, id, 'View review history', true);
  assertCan(a.ctx.person, 'sakuna', 'Centre configuration', 'View configuration history');
  return tx.repo(C.reviewEvents).list({ ...query, where: { configuration_id: id } });
}
export async function cases(req: FastifyRequest, tx: RepositoryFactory, id: string, query: { limit?: number; cursor?: string | null }) {
  await target(req, tx, id, 'View', true);
  const page = await tx.repo(C.reviewCases).list({ ...query, where: { configuration_id: id } });
  return {
    ...page,
    items: page.items.map((c) => ({
      id: c.id,
      version: c.version,
      state: c.state,
      predecessor_id: c.predecessor_id,
      created_at: c.created_at,
    })),
  };
}
