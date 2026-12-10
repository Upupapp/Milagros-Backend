import { indexEvacuationCentres } from '../evacuees/centre-index.ts';
import type { FastifyRequest } from 'fastify';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { assertCan, assertInScope, assertSub, requireStaff } from '../access/service.ts';
import { can } from '../access/engine.ts';
import { isSessionRevoked } from '../identity/sessions.ts';
import { evacuationFamily } from '../evacuees/identity.ts';
import { checkout, validateState } from '../evacuees/transitions.ts';
import { scoped as configScope } from '../centre-config/service.ts';
import { counter } from '../synthetic-arrivals/service.ts';
import { Source } from '../synthetic-arrivals/schemas.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange } from '../audit/no-change.ts';
import {
  PolicyData,
  Policy,
  Draft,
  Fields,
  Receipt,
  item,
  actions,
  boundary,
  Manifest,
  type FieldsType,
  type ReceiptType,
  type CommandType,
} from './schemas.ts';
import type { z } from 'zod';
import { assertWithin } from '../../lib/row-limits.ts';
const sha = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex'),
  time = (req: FastifyRequest) => req.server.deps.clock.now().toISOString();
const fail = (code: string, message: string): never => {
  throw new AppError(409, code, message);
};
function enabled(req: Pick<FastifyRequest, 'server'>) {
  if (
    !req.server.config.SYNTHETIC_CHECKOUT ||
    !req.server.config.SYNTHETIC_ARRIVAL ||
    req.server.config.NODE_ENV === 'production' ||
    req.server.config.AUTH_PROVIDER !== 'mock' ||
    req.server.deps.evacuationAuthority.kind !== 'unavailable'
  )
    throw new AppError(503, 'CHECKOUT_UNAVAILABLE', 'The sample checkout tool is not switched on here.');
}
async function access(req: FastifyRequest, tx: RepositoryFactory, action = 'View') {
  req.staffCtx = undefined;
  const ctx = await requireStaff(req),
    user = await tx.repo(C.users).require(ctx.user.id),
    session = req.auth?.session;
  if (
    user.disabled_at ||
    user.token_version !== ctx.user.token_version ||
    (session && (session.expiresAt <= req.server.deps.clock.now() || (session.key && (await isSessionRevoked(tx, session.key)))))
  )
    throw new AppError(401, 'SESSION_REVOKED', 'Current actual session required');
  if (ctx.viewingAs || ctx.person.superAdmin || ctx.actor.id !== ctx.person.id || user.person_id !== ctx.person.id)
    throw new AppError(403, 'CHECKOUT_ACTUAL_ACTOR', 'Actual ordinary staff required');
  assertSub(ctx.person, 'sakuna', item);
  for (const a of ['View', 'View checkout private', action]) assertCan(ctx.person, 'sakuna', item, a);
  assertCan(ctx.person, 'sakuna', 'Evacuee monitoring', 'View');
  assertCan(ctx.person, 'sakuna', 'Evacuee monitoring', 'View evacuee needs');
  return ctx;
}
async function cohort(req: FastifyRequest, tx: RepositoryFactory, id?: string) {
  enabled(req);
  const c = await tx.repo(C.checkoutCohorts).findOne({ key: 'singleton' }),
    a = await tx.repo(C.arrivalCohorts).findOne({ key: 'singleton' });
  if (!c || !a || c.arrival_cohort_id !== a.cohort_id)
    throw new AppError(503, 'CHECKOUT_COHORT_UNAVAILABLE', 'Owned checkout and arrival baseline required');
  if (id && c.cohort_id !== id) fail('CHECKOUT_COHORT_CHANGED', 'Foreign cohort cannot retarget references');
  return c.cohort_id;
}
async function scopedSource(req: FastifyRequest, tx: RepositoryFactory, id: string, ctx: Awaited<ReturnType<typeof access>>) {
  const source = await tx.repo(C.arrivalSources).require(id);
  if (!Source.safeParse(source).success)
    throw new AppError(503, 'CHECKOUT_MAPPING_UNSAFE', 'Where this record came from cannot be confirmed, so it is not used.');
  const acl = await tx.repo(C.evacuationAccess).findOne({ person_id: ctx.person.id });
  if (!acl?.office_ids.includes(source.office_id))
    throw new AppError(403, 'CHECKOUT_OFFICE_SCOPE', 'Current recorded source office required');
  const config = await configScope(req, tx, source.configuration_id, 'View', true);
  assertCan(config.ctx.person, 'sakuna', 'Centre configuration', 'View private configuration evidence');
  if (config.row.centre_id !== source.centre_id) fail('CHECKOUT_MAPPING_CHANGED', 'Recorded center mismatch');
  req.staffCtx = ctx;
  return { source, config };
}
async function family(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'View') {
  const ctx = await access(req, tx, action),
    row = await tx.repo(C.evacuationFamilies).require(id),
    acl = await tx.repo(C.evacuationAccess).findOne({ person_id: ctx.person.id });
  if (!acl?.office_ids.includes(row.office_id)) throw new AppError(403, 'CHECKOUT_OFFICE_SCOPE', 'Assigned family office required');
  const identity = await evacuationFamily(tx, row.family_id);
  if (identity.owner_account_id !== row.owner_account_id || identity.household_id !== row.household_id)
    fail('CHECKOUT_IDENTITY_CHANGED', 'Canonical ownership changed');
  for (const bid of new Set([row.barangay_id, identity.barangay_id]))
    assertInScope(ctx.person, 'sakuna', (await tx.repo(C.barangays).require(bid)).name);
  const histories = await tx.repo(C.evacuationHistory).find({ where: { aggregate_id: id }, limit: 1001 });
  assertWithin(histories.length, 1000, 'checkout records', { message: 'Narrow family history' });
  const states = [row.state, ...histories.map((h) => h.snapshot.state)],
    placements = states.flatMap((s) => [
      ...s.stays.flatMap((m) => (m.placement ? [m.placement] : [])),
      ...s.transfers.flatMap((t) => [t.source, t.destination]),
    ]);
  for (const centre of new Set(placements.map((p) => p.centre_id))) {
    const source = await tx.repo(C.arrivalSources).findOne({ centre_id: centre });
    if (!source) throw new AppError(503, 'CHECKOUT_MAPPING_UNKNOWN', 'Historical center mapping missing');
    await scopedSource(req, tx, source.id, ctx);
  }
  const needs = await tx.repo(C.vulnerability).findOne({ family_id: identity.family_id });
  if (needs && (needs.owner_account_id !== identity.owner_account_id || needs.household_id !== identity.household_id))
    fail('CHECKOUT_NEEDS_CHANGED', 'Needs canonical ownership changed');
  req.staffCtx = ctx;
  return { ctx, row, identity, needs };
}
function policyCurrent(req: FastifyRequest, p: z.infer<typeof Policy> | null, ctx: Awaited<ReturnType<typeof access>>) {
  const t = Date.parse(time(req));
  return (
    !!p &&
    Policy.safeParse(p).success &&
    !p.revoked &&
    Date.parse(p.effective) <= t &&
    t < Date.parse(p.expires) &&
    p.grants.some((g) => g.actor_user_id === ctx.user.id && g.acting_person_id === ctx.person.id)
  );
}
async function sourceView(req: FastifyRequest, tx: RepositoryFactory, a: Awaited<ReturnType<typeof family>>, id: string) {
  const { source, config } = await scopedSource(req, tx, id, a.ctx);
  if (source.office_id !== a.row.office_id) fail('CHECKOUT_MAPPING_CHANGED', 'Recorded family/source offices differ');
  const counts = await counter(tx, source),
    p = await tx.repo(C.checkoutPolicies).findOne({ source_id: id });
  if (p && (p.office_id !== source.office_id || p.centre_id !== source.centre_id || !Policy.safeParse(p).success))
    throw new AppError(503, 'CHECKOUT_POLICY_UNSAFE', 'Independent exit policy binding invalid');
  if (p) {
    const history = await tx.repo(C.checkoutPolicyHistory).find({ where: { policy_id: p.id }, limit: 1001 });
    if (
      history.length > 1000 ||
      history.length !== p.trust_revision ||
      p.version !== p.trust_revision ||
      history
        .sort((a, b) => a.snapshot.trust_revision - b.snapshot.trust_revision)
        .some(
          (h, i) =>
            !Policy.safeParse(h.snapshot).success ||
            h.snapshot.id !== p.id ||
            h.snapshot.trust_revision !== i + 1 ||
            h.snapshot.version !== i + 1 ||
            h.snapshot.source_id !== p.source_id ||
            h.snapshot.office_id !== p.office_id ||
            h.snapshot.centre_id !== p.centre_id,
        ) ||
      !isDeepStrictEqual(history.at(-1)?.snapshot, p)
    )
      throw new AppError(503, 'CHECKOUT_POLICY_UNSAFE', 'Monotonic policy history/revision inconsistent');
  }
  const warnings: string[] = [];
  for (const k of ['capacity', 'eligibility', 'baseline'] as const) {
    const proof = source[k],
      t = Date.parse(time(req));
    if (proof.revoked || t < Date.parse(proof.effective) || t >= Date.parse(proof.expires))
      warnings.push('admission_' + k + '_not_current');
  }
  if (
    source.configuration_version !== config.row.version ||
    source.configuration_sha256 !== sha(config.row) ||
    source.profile_revision !== config.profile.content_revision ||
    source.profile_sha256 !== sha(config.profile.profile)
  )
    warnings.push('admission_configuration_changed');
  if (source.limit === null || source.limit <= counts.present) warnings.push('admission_shared_capacity_not_available');
  for (const room of source.rooms) {
    const current = config.row.inventory.rooms.find((r) => r.id === room.room_id);
    if (!current) warnings.push('recorded_room_mapping_unresolved:' + room.room_id);
    if (current?.archived) warnings.push('recorded_room_archived:' + room.room_id);
    if (room.limit === null || room.limit <= counts.rooms.find((r) => r.room_id === room.room_id)!.present)
      warnings.push('admission_room_capacity_not_available:' + room.room_id);
    if (room.mobility !== true || room.medical !== true || room.assisted !== true)
      warnings.push('admission_support_not_fully_available:' + room.room_id);
  }
  if (
    !a.needs ||
    a.needs.dependency_revision === 0 ||
    a.needs.members.some((m) => ['mobility', 'medical', 'assisted'].some((k) => m[k as 'mobility'].status === 'unknown'))
  )
    warnings.push('needs_missing_or_unknown');
  if (!policyCurrent(req, p, a.ctx)) warnings.push('exit_policy_unavailable');
  const mapping = sha({ source, configuration: config.row, profile: config.profile });
  return {
    source,
    source_sha256: sha(source),
    counter: counts,
    mapping_sha256: mapping,
    policy: p,
    exit_applicable: policyCurrent(req, p, a.ctx),
    warnings,
  };
}
/** Out-of-band owned bootstrap only. No HTTP policy write/renewal or inherited staff grant. */
export async function bootstrap(req: Pick<FastifyRequest, 'server'>, tx: RepositoryFactory, input: z.infer<typeof PolicyData>) {
  enabled(req);
  const p = PolicyData.parse(input);
  if (p.trust_revision !== 1 || Date.parse(p.expires) <= Date.parse(p.effective))
    throw new AppError(400, 'CHECKOUT_POLICY', 'Fresh independent period and initial trust1 required');
  const source = await tx.repo(C.arrivalSources).require(p.source_id),
    arrival = await tx.repo(C.arrivalCohorts).findOne({ key: 'singleton' });
  if (!arrival || p.office_id !== source.office_id || p.centre_id !== source.centre_id)
    throw new AppError(400, 'CHECKOUT_POLICY', 'Independent policy must bind owned source/office/centre');
  if (await tx.repo(C.checkoutPolicies).findOne({ source_id: p.source_id }))
    fail('CHECKOUT_POLICY_EXISTS', 'No bootstrap overwrite/renewal');
  if (!(await tx.repo(C.checkoutCohorts).findOne({ key: 'singleton' })))
    await tx
      .repo(C.checkoutCohorts)
      .insert({ key: 'singleton', cohort_id: req.server.deps.ids.uuid(), arrival_cohort_id: arrival.cohort_id, contract: 'S06-C-1' });
  const row = await tx.repo(C.checkoutPolicies).insert(p);
  await tx.repo(C.checkoutPolicyHistory).insert({ policy_id: row.id, snapshot: row });
  return row;
}
/** Explicit out-of-band policy transition in a separately authorized synthetic environment, never client input. */
export async function transitionPolicy(
  req: Pick<FastifyRequest, 'server'>,
  tx: RepositoryFactory,
  id: string,
  expectedVersion: number,
  input: Omit<z.infer<typeof PolicyData>, 'trust_revision'>,
) {
  enabled(req);
  const old = await tx.repo(C.checkoutPolicies).require(id);
  assertWithin(old.trust_revision + 1, 1000, 'checkout records', { message: 'Narrow immutable exit policy history' });
  const next = PolicyData.parse({ ...input, trust_revision: old.trust_revision + 1 });
  if (
    next.source_id !== old.source_id ||
    next.office_id !== old.office_id ||
    next.centre_id !== old.centre_id ||
    Date.parse(next.expires) <= Date.parse(next.effective)
  )
    throw new AppError(400, 'CHECKOUT_POLICY', 'Policy mapping immutable; explicit valid period required');
  const updated = await tx.repo(C.checkoutPolicies).update(id, next, expectedVersion);
  await tx.repo(C.checkoutPolicyHistory).insert({ policy_id: id, snapshot: updated });
  return updated;
}
async function inputs(req: FastifyRequest, tx: RepositoryFactory, id: string, f: FieldsType, action: string) {
  const a = await family(req, tx, id, action),
    s = await sourceView(req, tx, a, f.source_id);
  const policy = s.policy;
  if (!s.exit_applicable || !policy)
    throw new AppError(409, 'CHECKOUT_EXIT_POLICY_UNAVAILABLE', 'Current independent purpose/period/granted exit policy required');
  if (
    a.row.version !== f.aggregate_version ||
    a.identity.fingerprint !== f.identity_fingerprint ||
    s.source.version !== f.source_version ||
    s.source_sha256 !== f.source_sha256 ||
    s.counter.version !== f.counter_version ||
    s.mapping_sha256 !== f.mapping_sha256 ||
    (a.needs?.dependency_revision ?? 0) !== f.needs_revision ||
    sha(a.needs) !== f.needs_sha256 ||
    policy.id !== f.policy_id ||
    policy.version !== f.policy_version ||
    policy.trust_revision !== f.policy_trust_revision
  )
    fail('CHECKOUT_INPUT_CHANGED', 'Current mapping/identity/needs/counter/exit-policy snapshot required; edit and reobserve');
  const sc = await scopedSource(req, tx, f.source_id, a.ctx);
  if (
    f.source_placement.centre_id !== s.source.centre_id ||
    !s.source.rooms.some((r) => r.room_id === f.source_placement.room_id) ||
    !sc.config.row.inventory.rooms.some((r) => r.id === f.source_placement.room_id)
  )
    fail('CHECKOUT_MAPPING_UNKNOWN', 'Recorded room must remain canonically resolvable, archived allowed');
  validateState(a.row.state);
  if (a.row.state.transfers.some((t) => ['reserved', 'in_transit'].includes(t.state) && t.member_ids.some((m) => f.member_ids.includes(m))))
    fail('CHECKOUT_MEMBER_LOCKED', 'Active hold/transit must be resolved separately');
  for (const id of f.member_ids) {
    if (!a.identity.member_ids.includes(id)) throw new AppError(403, 'CHECKOUT_MEMBER_SCOPE', 'Choose a member of this family.');
    const stay = a.row.state.stays.find((m) => m.member_id === id),
      index = await tx.repo(C.evacuationMembers).findOne({ member_id: id }),
      alias = await tx.repo(C.evacuationMembers).findOne({ identity_key: a.identity.member_keys[id]! });
    if (
      !stay ||
      stay.state !== 'present' ||
      !isDeepStrictEqual(stay.placement, f.source_placement) ||
      !index ||
      index.state !== 'present' ||
      index.aggregate_id !== a.row.id ||
      index.family_id !== a.row.family_id ||
      index.centre_id !== f.source_placement.centre_id ||
      index.room_id !== f.source_placement.room_id ||
      index.identity_key !== a.identity.member_keys[id] ||
      alias?.id !== index.id
    )
      fail('CHECKOUT_PRESENCE_CHANGED', 'Exact selected same-room stay/index/identity alias required');
  }
  req.staffCtx = a.ctx;
  return { a, s };
}
const fieldsOf = (d: z.infer<typeof Draft>): FieldsType => Fields.strip().parse(d);
function observationCurrent(
  req: FastifyRequest,
  d: z.infer<typeof Draft>,
  a: Awaited<ReturnType<typeof family>>,
  s: Awaited<ReturnType<typeof sourceView>>,
) {
  const o = d.observation,
    p = s.policy;
  return (
    Draft.safeParse(d).success &&
    !!o &&
    !!p &&
    o.purpose === 'synthetic_checkout_departure' &&
    !d.consumed_at &&
    Date.parse(o.expires_at) > Date.parse(time(req)) &&
    o.actor_user_id === a.ctx.user.id &&
    o.acting_person_id === a.ctx.person.id &&
    o.selection_revision === d.selection_revision &&
    o.aggregate_version === a.row.version &&
    s.exit_applicable &&
    d.policy_id === p.id &&
    d.policy_version === p.version &&
    d.policy_trust_revision === p.trust_revision &&
    o.policy_trust_revision === p.trust_revision &&
    d.counter_version === s.counter.version &&
    d.source_version === s.source.version &&
    d.source_sha256 === s.source_sha256 &&
    d.mapping_sha256 === s.mapping_sha256 &&
    d.identity_fingerprint === a.identity.fingerprint &&
    d.needs_revision === (a.needs?.dependency_revision ?? 0) &&
    d.needs_sha256 === sha(a.needs)
  );
}
export async function context(req: FastifyRequest, tx: RepositoryFactory) {
  const ctx = await access(req, tx);
  return {
    ...boundary,
    cohort_id: await cohort(req, tx),
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    actions: actions.filter((a) => can(ctx.person, 'sakuna', item, a)),
    server_time: time(req),
  };
}
export async function families(req: FastifyRequest, tx: RepositoryFactory, cid: string) {
  await cohort(req, tx, cid);
  const ctx = await access(req, tx),
    acl = await tx.repo(C.evacuationAccess).findOne({ person_id: ctx.person.id }),
    rows = await tx.repo(C.evacuationFamilies).find({ in: { office_id: acl?.office_ids ?? [] }, limit: 65 });
  assertWithin(rows.length, 64, 'checkout records', { message: 'Narrow families' });
  const result = [];
  for (const row of rows) {
    try {
      const a = await family(req, tx, row.id);
      result.push({ aggregate_id: row.id, family_id: row.family_id, label: a.identity.display.family_name, version: row.version });
    } catch (e) {
      if (e instanceof AppError && e.statusCode === 403) continue;
      throw e;
    }
  }
  return { ...boundary, cohort_id: cid, items: result };
}
export async function familyView(req: FastifyRequest, tx: RepositoryFactory, id: string, cid: string) {
  await cohort(req, tx, cid);
  const a = await family(req, tx, id),
    sources = await tx.repo(C.arrivalSources).find({ where: { office_id: a.row.office_id }, limit: 17 });
  assertWithin(sources.length, 16, 'checkout records', { message: 'Narrow sources' });
  const views = [];
  for (const source of sources) views.push(await sourceView(req, tx, a, source.id));
  await access(req, tx);
  return {
    ...boundary,
    cohort_id: cid,
    aggregate: a.row,
    members: a.identity.display.members.map((m) => {
      const needs = a.needs?.members.find((n) => n.individual_id === m.member_id);
      return {
        member_id: m.member_id,
        label: m.name,
        mobility: needs?.mobility.status ?? 'unknown',
        medical: needs?.medical.status ?? 'unknown',
        assisted: needs?.assisted.status ?? 'unknown',
      };
    }),
    identity_fingerprint: a.identity.fingerprint,
    needs_revision: a.needs?.dependency_revision ?? 0,
    needs_sha256: sha(a.needs),
    sources: views,
    server_time: time(req),
  };
}
async function outcome(req: FastifyRequest, tx: RepositoryFactory, r: ReceiptType) {
  const a = await family(req, tx, r.aggregate_id, 'Recover checkout outcomes');
  let draft = null,
    counts = null,
    applicable = false,
    current = false;
  let warnings: string[] = [];
  if (r.result?.kind === 'checkout_draft') draft = await tx.repo(C.checkoutDrafts).get(r.result.draft.id);
  const sourceId = draft?.source_id ?? (r.result?.kind === 'checkout' ? r.result.counter.source_id : null);
  if (sourceId) {
    const s = await sourceView(req, tx, a, sourceId);
    counts = s.counter;
    applicable = s.exit_applicable;
    warnings = s.warnings;
    if (draft) current = observationCurrent(req, draft, a, s);
  }
  await access(req, tx, 'Recover checkout outcomes');
  return {
    ...boundary,
    cohort_id: r.cohort_id,
    original: r,
    current: {
      aggregate_version: a.row.version,
      draft,
      counter: counts,
      exit_applicable: applicable,
      observation_current: current,
      warnings,
    },
    server_time: time(req),
  };
}
async function validReceipt(tx: RepositoryFactory, r: ReceiptType) {
  const parsed = Receipt.safeParse(r),
    ns = await tx.repo(C.evacuationCommands).findOne({ actor_user_id: r.actor_user_id, client_uuid: r.client_uuid });
  if (!parsed.success || !ns || !isDeepStrictEqual(ns.result, r) || (r.state === 'recorded' ? !r.result : r.result !== null))
    throw new AppError(
      503,
      'CHECKOUT_OUTCOME_INCONSISTENT',
      'The saved result of this request cannot be read. It may still have been recorded; check the list before you send it again.',
    );
  return parsed.data;
}
export async function receipt(req: FastifyRequest, tx: RepositoryFactory, id: string, cid: string) {
  await cohort(req, tx, cid);
  const ctx = await access(req, tx, 'Recover checkout outcomes'),
    row = await tx.repo(C.checkoutCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: id });
  if (!row) {
    const ns = await tx.repo(C.evacuationCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: id });
    if (ns && Receipt.safeParse(ns.result).success) throw new AppError(503, 'CHECKOUT_OUTCOME_INCONSISTENT', 'Typed command missing');
    throw new AppError(
      404,
      'CHECKOUT_OUTCOME_UNKNOWN',
      'Your earlier request has no readable result yet. It may still have been recorded; check again shortly and do not send it again.',
    );
  }
  return outcome(req, tx, await validReceipt(tx, row.receipt));
}
async function save(tx: RepositoryFactory, r: ReceiptType, digest: string | null) {
  await tx.repo(C.checkoutCommands).insert({
    actor_user_id: r.actor_user_id,
    acting_person_id: r.acting_person_id,
    client_uuid: r.client_uuid,
    aggregate_id: r.aggregate_id,
    kind: r.kind,
    digest,
    receipt: r,
  });
  await tx.repo(C.evacuationCommands).insert({
    actor_user_id: r.actor_user_id,
    client_uuid: r.client_uuid,
    aggregate_id: r.aggregate_id,
    digest: digest ?? sha({ terminal: r }),
    result: r,
  });
}
export async function command(req: FastifyRequest, tx: RepositoryFactory, b: CommandType) {
  const cid = await cohort(req, tx, b.cohort_id),
    permission =
      b.kind === 'checkout_draft_create' || b.kind === 'checkout_draft_edit'
        ? 'Prepare checkout'
        : b.kind === 'checkout_observe'
          ? 'Observe checkout'
          : b.kind === 'checkout'
            ? 'Execute checkout'
            : 'Close checkout commands',
    a = await family(req, tx, b.aggregate_id, permission);
  assertCan(a.ctx.person, 'sakuna', item, 'Recover checkout outcomes');
  const digest = sha({ cohort: cid, person: a.ctx.person.id, body: b }),
    old = await tx.repo(C.checkoutCommands).findOne({ actor_user_id: a.ctx.user.id, client_uuid: b.client_uuid });
  if (old) {
    await validReceipt(tx, old.receipt);
    if (old.kind !== b.kind || old.aggregate_id !== b.aggregate_id || old.acting_person_id !== a.ctx.person.id)
      fail('IDEMPOTENCY_CONFLICT', 'UUID kind/aggregate/person conflict');
    if (old.receipt.state === 'closed_without_execution') fail('CHECKOUT_TERMINAL', 'Original terminally fenced; no late execution');
    if (old.digest !== digest) fail('IDEMPOTENCY_CONFLICT', 'Exact original body required');
    markNoChange(req);
    return outcome(req, tx, old.receipt);
  }
  if (await tx.repo(C.evacuationCommands).findOne({ actor_user_id: a.ctx.user.id, client_uuid: b.client_uuid }))
    fail('IDEMPOTENCY_CONFLICT', 'UUID already belongs to another protocol');
  assertWithin((await tx.repo(C.checkoutCommands).count()) + 1, b.kind === 'checkout_fence' ? 1999 : 2000, 'checkout records', {
    message: 'Narrow command ledger',
  });
  const original: ReceiptType = {
    cohort_id: cid,
    actor_user_id: a.ctx.user.id,
    acting_person_id: a.ctx.person.id,
    client_uuid: b.client_uuid,
    aggregate_id: b.aggregate_id,
    kind: b.kind,
    state: 'recorded',
    result: null,
    recorded_at: time(req),
    definitive_no_execution: false,
  };
  let fields: FieldsType | null = null,
    manifest: z.infer<typeof Manifest> | null = null,
    sourceId: string | null = null,
    resultVersion: number | null = null,
    counterVersion: number | null = null,
    delta = 0;
  if (b.kind === 'checkout_fence') {
    if (b.target_uuid === b.client_uuid) fail('CHECKOUT_FENCE_SELF', 'New distinct fence UUID required');
    const target = await tx.repo(C.checkoutCommands).findOne({ actor_user_id: a.ctx.user.id, client_uuid: b.target_uuid });
    if (target && (target.kind !== b.target_kind || target.aggregate_id !== b.aggregate_id || target.acting_person_id !== a.ctx.person.id))
      fail('IDEMPOTENCY_CONFLICT', 'Target binding conflict');
    if (!target && (await tx.repo(C.evacuationCommands).findOne({ actor_user_id: a.ctx.user.id, client_uuid: b.target_uuid })))
      fail('IDEMPOTENCY_CONFLICT', 'Target belongs to another protocol');
    if (target) await validReceipt(tx, target.receipt);
    else
      await save(
        tx,
        {
          ...original,
          client_uuid: b.target_uuid,
          kind: b.target_kind,
          state: 'closed_without_execution',
          result: null,
          definitive_no_execution: true,
        },
        null,
      );
    original.result = {
      kind: 'checkout_fence',
      target_uuid: b.target_uuid,
      target_kind: b.target_kind,
      settlement: target?.receipt.state ?? 'closed_without_execution',
    };
  } else {
    let d = null;
    if (b.kind === 'checkout_draft_create' || b.kind === 'checkout_draft_edit') {
      fields = b.fields;
      if (b.kind === 'checkout_draft_edit') {
        d = await tx.repo(C.checkoutDrafts).require(b.draft_id);
        if (d.actor_user_id !== a.ctx.user.id || d.acting_person_id !== a.ctx.person.id || d.aggregate_id !== b.aggregate_id)
          throw new AppError(404, 'NOT_FOUND', 'No own checkout draft');
        if (d.consumed_at || d.version !== b.expected_draft_version)
          fail('CHECKOUT_DRAFT_CHANGED', 'Current unconsumed own draft required');
      }
    } else {
      d = await tx.repo(C.checkoutDrafts).require(b.draft_id);
      if (d.actor_user_id !== a.ctx.user.id || d.acting_person_id !== a.ctx.person.id || d.aggregate_id !== b.aggregate_id)
        throw new AppError(404, 'NOT_FOUND', 'No own checkout draft');
      if (d.version !== b.expected_draft_version || d.consumed_at) fail('CHECKOUT_DRAFT_CHANGED', 'Current unconsumed own draft required');
      fields = fieldsOf(d);
    }
    const current = await inputs(req, tx, b.aggregate_id, fields, permission);
    sourceId = current.s.source.id;
    manifest = Manifest.parse({
      identity_fingerprint: current.a.identity.fingerprint,
      needs_revision: current.a.needs?.dependency_revision ?? 0,
      needs_sha256: sha(current.a.needs),
      source: current.s.source,
      mapping_sha256: current.s.mapping_sha256,
      policy: current.s.policy,
      counter_before: current.s.counter,
      member_ids: fields.member_ids,
      source_placement: fields.source_placement,
      destination: fields.destination,
      follow_up: fields.follow_up,
    });
    if (b.kind === 'checkout_draft_create' || b.kind === 'checkout_draft_edit') {
      const draft =
        b.kind === 'checkout_draft_create'
          ? await tx.repo(C.checkoutDrafts).insert({
              ...fields,
              aggregate_id: b.aggregate_id,
              actor_user_id: a.ctx.user.id,
              acting_person_id: a.ctx.person.id,
              selection_revision: 1,
              observation: null,
              consumed_at: null,
            })
          : await tx
              .repo(C.checkoutDrafts)
              .update(d!.id, { ...fields, selection_revision: d!.selection_revision + 1, observation: null }, b.expected_draft_version);
      original.result = { kind: 'checkout_draft', draft };
      resultVersion = draft.version;
    } else if (b.kind === 'checkout_observe') {
      const draft = await tx.repo(C.checkoutDrafts).update(
        d!.id,
        {
          observation: {
            id: req.server.deps.ids.uuid(),
            expires_at: new Date(req.server.deps.clock.now().getTime() + 120000).toISOString(),
            actor_user_id: a.ctx.user.id,
            acting_person_id: a.ctx.person.id,
            purpose: 'synthetic_checkout_departure',
            selection_revision: d!.selection_revision,
            aggregate_version: d!.aggregate_version,
            policy_trust_revision: d!.policy_trust_revision,
            manual_source: b.manual_source,
          },
        },
        d!.version,
      );
      original.result = { kind: 'checkout_draft', draft };
      resultVersion = draft.version;
    } else {
      if (b.expected_aggregate_version !== current.a.row.version || !observationCurrent(req, d!, current.a, current.s))
        fail('CHECKOUT_OBSERVATION_REQUIRED', 'Fresh exact own departure observation required');
      const transition = checkout(current.a.row.state, current.a.row.family_id, {
        member_ids: fields.member_ids,
        destination: fields.destination.detail,
        follow_up: fields.follow_up.detail,
      });
      if (!isDeepStrictEqual(transition.deltas, [{ placement: fields.source_placement, present: -fields.member_ids.length, reserved: 0 }]))
        fail('CHECKOUT_MANIFEST', 'Exact selected one-room negative delta required');
      const final = await inputs(req, tx, b.aggregate_id, fields, permission);
      await access(req, tx, permission);
      if (!observationCurrent(req, d!, final.a, final.s))
        fail('CHECKOUT_OBSERVATION_REQUIRED', 'Observation/policy expired at serialization');
      const occupied = await tx.repo(C.evacuationMembers).find({ where: { centre_id: final.s.source.centre_id }, limit: 1001 });
      assertWithin(occupied.length, 1000, 'checkout records', { message: 'Narrow occupants' });
      const remaining = occupied.filter((m) => !fields!.member_ids.includes(m.member_id));
      const counts = await tx.repo(C.arrivalCounters).update(
        final.s.counter.id,
        {
          present: remaining.length,
          present_families: new Set(remaining.map((m) => m.family_id)).size,
          rooms: final.s.counter.rooms.map((room) => ({
            ...room,
            present: remaining.filter((m) => m.room_id === room.room_id).length,
            present_families: new Set(remaining.filter((m) => m.room_id === room.room_id).map((m) => m.family_id)).size,
          })),
        },
        fields.counter_version,
      );
      const agg = await tx.repo(C.evacuationFamilies).update(final.a.row.id, { state: transition.state }, final.a.row.version);
      await indexEvacuationCentres(tx, agg);
      for (const id of fields.member_ids) {
        const index = await tx.repo(C.evacuationMembers).findOne({ member_id: id });
        await tx.repo(C.evacuationMembers).update(index!.id, { state: 'departed', centre_id: null, room_id: null }, index!.version);
      }
      await tx.repo(C.checkoutDrafts).update(d!.id, { consumed_at: time(req) }, d!.version);
      await tx.repo(C.evacuationHistory).insert({
        aggregate_id: agg.id,
        action: 'checkout',
        actor_user_id: a.ctx.user.id,
        acting_person_id: a.ctx.person.id,
        snapshot: agg,
        detail: {
          member_ids: fields.member_ids,
          destination: fields.destination.status + ': ' + fields.destination.detail,
          follow_up: fields.follow_up.status + ': ' + fields.follow_up.detail,
          transfer_id: null,
        },
      });
      await tx.repo(C.checkoutJournal).insert({
        command_uuid: b.client_uuid,
        actor_user_id: a.ctx.user.id,
        aggregate_id: b.aggregate_id,
        source_id: sourceId,
        centre_id: fields.source_placement.centre_id,
        room_id: fields.source_placement.room_id,
        member_ids: fields.member_ids,
        present_delta: -fields.member_ids.length,
        counter_before_version: fields.counter_version,
        counter_after_version: counts.version,
        aggregate_after_version: agg.version,
        manifest,
      });
      original.result = {
        kind: 'checkout',
        aggregate_version: agg.version,
        counter: counts,
        member_ids: fields.member_ids,
        source_placement: fields.source_placement,
        observation_id: d!.observation!.id,
      };
      resultVersion = agg.version;
      counterVersion = counts.version;
      delta = -fields.member_ids.length;
    }
  }
  await access(req, tx, permission);
  await save(tx, original, digest);
  await tx.repo(C.checkoutEvents).insert({
    actor_user_id: a.ctx.user.id,
    acting_person_id: a.ctx.person.id,
    command_uuid: b.client_uuid,
    aggregate_id: b.aggregate_id,
    source_id: sourceId,
    kind: b.kind,
    input: fields,
    manifest,
    result_version: resultVersion,
    counter_version: counterVersion,
    present_delta: delta,
  });
  await appendAudit(tx, req, {
    action: 'synthetic_checkout.' + b.kind,
    entity: 'evacuation_family',
    entity_id: b.aggregate_id,
    after: { command_uuid: b.client_uuid, kind: b.kind, synthetic: true },
  });
  return outcome(req, tx, original);
}
