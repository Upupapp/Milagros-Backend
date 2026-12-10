import { indexEvacuationCentres } from '../evacuees/centre-index.ts';
import type { FastifyRequest } from 'fastify';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { C } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { assertCan, assertInScope, assertSub, requireStaff } from '../access/service.ts';
import { isSessionRevoked } from '../identity/sessions.ts';
import { can } from '../access/engine.ts';
import { evacuationFamily } from '../evacuees/identity.ts';
import { arrive, validateState } from '../evacuees/transitions.ts';
import { scoped as configScope } from '../centre-config/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange } from '../audit/no-change.ts';
import { Journal as CheckoutJournal } from '../synthetic-checkouts/schemas.ts';
import {
  Source,
  SourceData,
  Counter,
  Manifest,
  Receipt,
  item,
  actions,
  boundary,
  type FieldsType,
  type SourceType,
  type ReceiptType,
  type CommandType,
} from './schemas.ts';
import type { z } from 'zod';
import { assertWithin, findWithin } from '../../lib/row-limits.ts';
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex'),
  time = (req: FastifyRequest) => req.server.deps.clock.now().toISOString();
function fail(code: string, message: string): never {
  throw new AppError(409, code, message);
}
function enabled(req: Pick<FastifyRequest, 'server'>) {
  if (
    !req.server.config.SYNTHETIC_ARRIVAL ||
    req.server.config.NODE_ENV === 'production' ||
    req.server.config.AUTH_PROVIDER !== 'mock' ||
    req.server.deps.evacuationAuthority.kind !== 'unavailable'
  )
    throw new AppError(503, 'ARRIVAL_UNAVAILABLE', 'Recording arrivals is not available here: the sample arrival tool is not set up.');
}
async function cohort(req: FastifyRequest, tx: RepositoryFactory, id?: string) {
  enabled(req);
  const c = await tx.repo(C.arrivalCohorts).findOne({ key: 'singleton' });
  if (!c) throw new AppError(503, 'ARRIVAL_UNCONFIGURED', 'Start a new sample set first.');
  if (id && c.cohort_id !== id) fail('ARRIVAL_COHORT_CHANGED', 'Recovery reference belongs to another API/store cohort; no retargeting');
  return c.cohort_id;
}
async function access(req: FastifyRequest, tx: RepositoryFactory, action = 'View') {
  req.staffCtx = undefined;
  const ctx = await requireStaff(req),
    u = await tx.repo(C.users).require(ctx.user.id),
    s = req.auth?.session;
  if (
    u.disabled_at ||
    u.token_version !== ctx.user.token_version ||
    (s && (s.expiresAt <= req.server.deps.clock.now() || (s.key && (await isSessionRevoked(tx, s.key)))))
  )
    throw new AppError(401, 'SESSION_REVOKED', 'Current actual session required');
  if (ctx.viewingAs || ctx.person.superAdmin || ctx.actor.id !== ctx.person.id || u.person_id !== ctx.person.id)
    throw new AppError(403, 'ARRIVAL_ACTUAL_ACTOR', 'Actual ordinary actor required');
  assertSub(ctx.person, 'sakuna', item);
  assertCan(ctx.person, 'sakuna', item, 'View');
  assertCan(ctx.person, 'sakuna', item, 'View arrival private');
  assertCan(ctx.person, 'sakuna', item, action);
  assertCan(ctx.person, 'sakuna', 'Evacuee monitoring', 'View');
  assertCan(ctx.person, 'sakuna', 'Evacuee monitoring', 'View evacuee needs');
  return ctx;
}
async function family(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'View') {
  const ctx = await access(req, tx, action),
    row = await tx.repo(C.evacuationFamilies).require(id),
    acl = await tx.repo(C.evacuationAccess).findOne({ person_id: ctx.person.id });
  if (!acl?.office_ids.includes(row.office_id)) throw new AppError(403, 'ARRIVAL_OFFICE_SCOPE', 'Assigned evacuation office required');
  const identity = await evacuationFamily(tx, row.family_id);
  if (identity.owner_account_id !== row.owner_account_id || identity.household_id !== row.household_id)
    fail('ARRIVAL_IDENTITY_CHANGED', 'Registered canonical ownership changed');
  for (const id of new Set([row.barangay_id, identity.barangay_id]))
    assertInScope(ctx.person, 'sakuna', (await tx.repo(C.barangays).require(id)).name);
  const histories = await tx.repo(C.evacuationHistory).find({ where: { aggregate_id: row.id }, limit: 1001 });
  assertWithin(histories.length, 1000, 'arrival records', {
    message: 'There is too much sample history to show. Narrow it and try again.',
  });
  const placements = [row.state, ...histories.map((h) => h.snapshot.state)].flatMap((s) => [
    ...s.stays.flatMap((m) => (m.placement ? [m.placement] : [])),
    ...s.transfers.flatMap((t) => [t.source, t.destination]),
  ]);
  for (const cid of new Set(placements.map((p) => p.centre_id))) {
    const source = await tx.repo(C.arrivalSources).findOne({ centre_id: cid });
    if (!source)
      throw new AppError(503, 'ARRIVAL_SCOPE_UNAVAILABLE', "The center's earlier records cannot be checked right now. Try again shortly.");
    await scopedSource(req, tx, source.id, ctx);
  }
  const needs = await tx.repo(C.vulnerability).findOne({ family_id: identity.family_id });
  if (needs && (needs.owner_account_id !== identity.owner_account_id || needs.household_id !== identity.household_id))
    fail('ARRIVAL_NEEDS_CHANGED', 'Needs ownership changed');
  req.staffCtx = ctx;
  return { ctx, row, identity, needs };
}
async function scopedSource(req: FastifyRequest, tx: RepositoryFactory, id: string, ctx: Awaited<ReturnType<typeof access>>) {
  const s = await tx.repo(C.arrivalSources).require(id);
  if (!Source.safeParse(s).success) throw new AppError(503, 'ARRIVAL_SOURCE_UNSAFE', 'Stored execution source invalid');
  const acl = await tx.repo(C.evacuationAccess).findOne({ person_id: ctx.person.id });
  if (!acl?.office_ids.includes(s.office_id)) throw new AppError(403, 'ARRIVAL_OFFICE_SCOPE', 'Current source office assignment required');
  const c = await configScope(req, tx, s.configuration_id, 'View', true);
  assertCan(c.ctx.person, 'sakuna', 'Centre configuration', 'View private configuration evidence');
  if (c.row.centre_id !== s.centre_id) fail('ARRIVAL_SOURCE_CHANGED', 'Canonical source center changed');
  req.staffCtx = ctx;
  return { s, c };
}
function sourceCurrent(req: FastifyRequest, s: SourceType, c: Awaited<ReturnType<typeof configScope>>) {
  const t = Date.parse(time(req)),
    proofs = [
      ['capacity', 'synthetic_arrival_capacity'],
      ['eligibility', 'synthetic_arrival_eligibility'],
      ['baseline', 'synthetic_arrival_baseline'],
    ] as const;
  return (
    proofs.every(
      ([k, p]) =>
        s[k].purpose === p &&
        !s[k].revoked &&
        s[k].qualification === 'synthetic_only' &&
        Date.parse(s[k].effective) <= t &&
        t < Date.parse(s[k].expires),
    ) &&
    s.profile_revision === c.profile.content_revision &&
    s.configuration_version === c.row.version &&
    s.dependency_revision === c.row.dependency_revision &&
    s.profile_sha256 === sha(c.profile.profile) &&
    s.configuration_sha256 === sha(c.row) &&
    s.rooms.every((r) => c.row.inventory.rooms.some((x) => x.id === r.room_id && !x.archived))
  );
}
export async function counter(tx: RepositoryFactory, s: SourceType) {
  const count = await tx.repo(C.arrivalCounters).findOne({ source_id: s.id });
  if (!count || !Counter.safeParse(count).success)
    throw new AppError(503, 'ARRIVAL_BASELINE_UNKNOWN', 'Known reconciled baseline required');
  const members = await tx.repo(C.evacuationMembers).find({ where: { centre_id: s.centre_id }, limit: 1001 }),
    events = await tx.repo(C.arrivalEvents).find({ where: { source_id: s.id }, limit: 1001 });
  assertWithin(Math.max(members.length, events.length), 1000, 'arrival records', {
    message: 'The sample set is too large. Choose a smaller one.',
  });
  const releases = await tx.repo(C.checkoutJournal).find({ where: { source_id: s.id }, limit: 1001 });
  assertWithin(releases.length, 1000, 'arrival records', { message: 'Narrow checkout journal' });
  for (const release of releases) {
    if (
      !CheckoutJournal.safeParse(release).success ||
      release.centre_id !== s.centre_id ||
      release.present_delta !== -release.member_ids.length ||
      release.counter_after_version !== release.counter_before_version + 1
    )
      throw new AppError(503, 'ARRIVAL_BASELINE_DRIFT', 'Checkout journal invalid');
    const ns = await tx.repo(C.evacuationCommands).findOne({ actor_user_id: release.actor_user_id, client_uuid: release.command_uuid });
    const cmd = await tx.repo(C.checkoutCommands).findOne({ actor_user_id: release.actor_user_id, client_uuid: release.command_uuid }),
      event = await tx.repo(C.checkoutEvents).findOne({ actor_user_id: release.actor_user_id, command_uuid: release.command_uuid });
    if (
      !cmd ||
      !ns ||
      !isDeepStrictEqual(ns.result, cmd.receipt) ||
      release.manifest.source.id !== s.id ||
      release.manifest.counter_before.version !== release.counter_before_version ||
      release.manifest.counter_before.present + release.present_delta < 0 ||
      !isDeepStrictEqual(release.manifest.member_ids, release.member_ids) ||
      release.manifest.source_placement.room_id !== release.room_id ||
      release.manifest.source_placement.centre_id !== s.centre_id ||
      cmd.kind !== 'checkout' ||
      cmd.receipt.state !== 'recorded' ||
      cmd.receipt.result?.kind !== 'checkout' ||
      cmd.receipt.result.counter.version !== release.counter_after_version ||
      !event ||
      event.present_delta !== release.present_delta ||
      !isDeepStrictEqual(event.manifest, release.manifest)
    )
      throw new AppError(503, 'ARRIVAL_BASELINE_DRIFT', 'Checkout journal/command/event mismatch');
  }
  const checkoutEvents = await tx.repo(C.checkoutEvents).find({ where: { source_id: s.id, kind: 'checkout' }, limit: 1001 });
  if (
    checkoutEvents.length !== releases.length ||
    checkoutEvents.some((e) => !releases.some((r) => r.actor_user_id === e.actor_user_id && r.command_uuid === e.command_uuid))
  )
    throw new AppError(503, 'ARRIVAL_BASELINE_DRIFT', 'Checkout event without occupancy journal');
  const occupancy = [
    ...events.filter((e) => e.kind === 'arrive').map((e) => ({ before: e.counter_version! - 1, after: e.counter_version })),
    ...releases.map((e) => ({ before: e.counter_before_version, after: e.counter_after_version })),
  ].sort((a, b) => a.before - b.before);
  if (occupancy.some((e, i) => e.before !== i + 1 || e.after !== i + 2))
    throw new AppError(503, 'ARRIVAL_BASELINE_DRIFT', 'Occupancy journal version gap');
  const registries = await tx.repo(C.evacuationFamilies).find({ where: { office_id: s.office_id }, limit: 65 });
  assertWithin(registries.length, 64, 'arrival records', {
    message: 'There are too many sample records to show. Narrow them and try again.',
  });
  const claims = registries.flatMap((a) =>
    a.state.stays
      .filter((m) => m.state === 'present' && m.placement?.centre_id === s.centre_id)
      .map((m) => ({ aggregate_id: a.id, family_id: a.family_id, stay: m })),
  );
  if (
    claims.length !== members.length ||
    claims.some(
      (c) =>
        !members.some(
          (m) =>
            m.member_id === c.stay.member_id &&
            m.aggregate_id === c.aggregate_id &&
            m.family_id === c.family_id &&
            m.room_id === c.stay.placement?.room_id,
        ),
    ) ||
    registries.some((a) =>
      a.state.transfers.some(
        (t) => ['reserved', 'in_transit'].includes(t.state) && [t.source.centre_id, t.destination.centre_id].includes(s.centre_id),
      ),
    )
  )
    throw new AppError(503, 'ARRIVAL_BASELINE_DRIFT', 'Registry claims or unsupported holds disagree with baseline');
  const ids = new Set(members.map((m) => m.member_id));
  if (
    ids.size !== members.length ||
    members.some((m) => m.state !== 'present' || !s.rooms.some((r) => r.room_id === m.room_id)) ||
    count.present !== members.length ||
    count.present_families !== new Set(members.map((m) => m.family_id)).size ||
    count.reserved !== 0 ||
    count.rooms.length !== s.rooms.length ||
    new Set(count.rooms.map((r) => r.room_id)).size !== s.rooms.length ||
    count.rooms.some(
      (r) =>
        r.reserved !== 0 ||
        r.present !== members.filter((m) => m.room_id === r.room_id).length ||
        r.present_families !== new Set(members.filter((m) => m.room_id === r.room_id).map((m) => m.family_id)).size,
    ) ||
    count.present !== events.reduce((n, e) => n + e.present_delta, 0) + releases.reduce((n, e) => n + e.present_delta, 0) ||
    count.version !== 1 + events.filter((e) => e.kind === 'arrive').length + releases.length
  )
    throw new AppError(503, 'ARRIVAL_BASELINE_DRIFT', 'Presence/counter/event baseline inconsistent; reconciliation unavailable');
  for (const m of members) {
    const a = await tx.repo(C.evacuationFamilies).require(m.aggregate_id),
      stay = a.state.stays.find((x) => x.member_id === m.member_id);
    if (
      !stay ||
      stay.state !== 'present' ||
      stay.placement?.centre_id !== s.centre_id ||
      stay.placement.room_id !== m.room_id ||
      a.family_id !== m.family_id
    )
      throw new AppError(503, 'ARRIVAL_BASELINE_DRIFT', 'Member and registry disagree');
  }
  return count;
}
async function inputs(req: FastifyRequest, tx: RepositoryFactory, aggregateId: string, f: FieldsType, action: string) {
  const a = await family(req, tx, aggregateId, action),
    { s, c } = await scopedSource(req, tx, f.source_id, a.ctx),
    counts = await counter(tx, s);
  if (s.office_id !== a.row.office_id) fail('ARRIVAL_OFFICE_CHANGED', 'Family and source offices differ');
  if (!sourceCurrent(req, s, c))
    fail('ARRIVAL_QUALIFICATION_UNAVAILABLE', 'Current purpose-qualified synthetic source and canonical rooms required');
  if (
    a.row.version !== f.aggregate_version ||
    s.version !== f.source_version ||
    sha(s) !== f.source_sha256 ||
    counts.version !== f.counter_version ||
    a.identity.fingerprint !== f.identity_fingerprint ||
    !a.needs ||
    !f.needs_revision ||
    a.needs.dependency_revision !== f.needs_revision
  )
    fail('ARRIVAL_INPUT_CHANGED', 'Current aggregate/source/counter/identity/known needs versions required');
  if (f.placement.centre_id !== s.centre_id) fail('ARRIVAL_ROOM_CHANGED', 'One canonical source center required');
  const room = s.rooms.find((r) => r.room_id === f.placement.room_id);
  if (!room || !c.row.inventory.rooms.some((r) => r.id === room.room_id && !r.archived))
    fail('ARRIVAL_ROOM_CHANGED', 'Canonical active room required');
  const mappings = [];
  for (const id of f.member_ids) {
    if (!a.identity.member_ids.includes(id)) throw new AppError(403, 'ARRIVAL_MEMBER_SCOPE', 'Choose a member of this family.');
    const n = a.needs.members.find((n) => n.individual_id === id);
    for (const k of ['mobility', 'medical', 'assisted'] as const) {
      if (!n || n[k].status === 'unknown') fail('ARRIVAL_NEEDS_UNKNOWN', 'Selected needs unknown');
      if (n[k].status === 'required' && room[k] !== true) fail('ARRIVAL_ROOM_SUPPORT', 'Selected room support unavailable');
    }
    const own = await tx.repo(C.evacuationMembers).findOne({ member_id: id }),
      linked = await tx.repo(C.evacuationMembers).findOne({ identity_key: a.identity.member_keys[id]! });
    if ((own && own.state !== 'departed') || (linked && linked.state !== 'departed'))
      fail('ARRIVAL_ALREADY_ACTIVE', 'Selected linked identity already active');
    mappings.push({
      member_id: id,
      identity_key: a.identity.member_keys[id]!,
      placement: { ...f.placement },
      needs: { mobility: n!.mobility.status, medical: n!.medical.status, assisted: n!.assisted.status },
    });
  }
  const projected = counts.present + f.member_ids.length,
    roomCount = counts.rooms.find((r) => r.room_id === room.room_id);
  if (!roomCount) throw new AppError(503, 'ARRIVAL_BASELINE_DRIFT', 'Room counter absent');
  if (!Number.isSafeInteger(projected) || !Number.isSafeInteger(roomCount.present + f.member_ids.length))
    fail('ARRIVAL_COUNT_RANGE', 'Safe person counts required');
  if (s.limit === null || room.limit === null || projected > s.limit || roomCount.present + f.member_ids.length > room.limit)
    fail('ARRIVAL_CAPACITY', 'Current room AND shared person limits required');
  req.staffCtx = a.ctx;
  return { ...a, s, c, counts, mappings };
}
export async function bootstrap(req: Pick<FastifyRequest, 'server'>, tx: RepositoryFactory, input: z.infer<typeof SourceData>) {
  enabled(req);
  const s = SourceData.parse(input);
  if (new Set(s.rooms.map((r) => r.room_id)).size !== s.rooms.length) throw new AppError(400, 'ARRIVAL_SOURCE', 'Duplicate room');
  assertWithin((await tx.repo(C.arrivalSources).count()) + 1, 16, 'arrival records', {
    message: 'There are too many sample sources. Remove some before adding more.',
  });
  const c = await tx.repo(C.centreConfigurations).require(s.configuration_id),
    centre = await tx.repo(C.evacuationCentres).require(s.centre_id);
  if (!centre.profile_state) fail('ARRIVAL_SOURCE', 'Canonical managed center required');
  if (
    c.centre_id !== s.centre_id ||
    s.configuration_version !== c.version ||
    s.dependency_revision !== c.dependency_revision ||
    s.configuration_sha256 !== sha(c) ||
    s.profile_revision !== centre.profile_state.content_revision ||
    s.profile_sha256 !== sha(centre.profile_state.profile) ||
    s.rooms.some((r) => !c.inventory.rooms.some((x) => x.id === r.room_id && !x.archived))
  )
    throw new AppError(400, 'ARRIVAL_SOURCE', 'The sources changed. Reload the page and choose them again.');
  if (await tx.repo(C.evacuationMembers).count({ centre_id: s.centre_id }))
    throw new AppError(409, 'ARRIVAL_BASELINE_UNKNOWN', 'Sample arrivals can only use a new, empty sample center.');
  if (!(await tx.repo(C.arrivalCohorts).findOne({ key: 'singleton' })))
    await tx.repo(C.arrivalCohorts).insert({ key: 'singleton', cohort_id: req.server.deps.ids.uuid(), contract: 'S06-A-1' });
  const source = await tx.repo(C.arrivalSources).insert(s);
  await tx.repo(C.arrivalCounters).insert({
    source_id: source.id,
    centre_id: s.centre_id,
    present: 0,
    present_families: 0,
    reserved: 0,
    rooms: s.rooms.map((r) => ({ room_id: r.room_id, present: 0, present_families: 0, reserved: 0 })),
    baseline: 'new_synthetic_zero_reconciled',
  });
  await counter(tx, source);
  return source;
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
export async function families(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  await cohort(req, tx, id);
  const ctx = await access(req, tx),
    acl = await tx.repo(C.evacuationAccess).findOne({ person_id: ctx.person.id }),
    rows = await tx.repo(C.evacuationFamilies).find({ in: { office_id: acl?.office_ids ?? [] }, limit: 65 });
  assertWithin(rows.length, 64, 'arrival records', { message: 'Narrow registered families' });
  const out = [];
  for (const r of rows) {
    try {
      const a = await family(req, tx, r.id);
      out.push({ aggregate_id: r.id, family_id: r.family_id, label: a.identity.display.family_name, version: r.version });
    } catch (e) {
      if (e instanceof AppError && e.statusCode === 403) continue;
      throw e;
    }
  }
  return { ...boundary, cohort_id: id, items: out };
}
export async function familyView(req: FastifyRequest, tx: RepositoryFactory, id: string, cid: string) {
  await cohort(req, tx, cid);
  const a = await family(req, tx, id),
    sources = await tx.repo(C.arrivalSources).find({ where: { office_id: a.row.office_id }, limit: 17 });
  assertWithin(sources.length, 16, 'arrival records', { message: 'Narrow sources' });
  const available = [];
  for (const s of sources) {
    const v = await scopedSource(req, tx, s.id, a.ctx);
    available.push({ source: s, source_sha256: sha(s), counter: await counter(tx, s), qualified: sourceCurrent(req, s, v.c) });
  }
  const eventRows = await tx.repo(C.arrivalEvents).find({ where: { aggregate_id: a.row.id }, limit: 1001 });
  assertWithin(eventRows.length, 1000, 'arrival records', { message: 'Narrow events' });
  await access(req, tx);
  return {
    ...boundary,
    cohort_id: cid,
    events: eventRows.map((e) => ({
      id: e.id,
      kind: e.kind,
      at: e.created_at,
      present_delta: e.present_delta,
      result_version: e.result_version,
    })),
    aggregate: a.row,
    identity_fingerprint: a.identity.fingerprint,
    needs_revision: a.needs?.dependency_revision ?? 0,
    members: a.identity.display.members.map((m) => ({
      member_id: m.member_id,
      label: m.name,
      mobility: a.needs?.members.find((n) => n.individual_id === m.member_id)?.mobility.status ?? 'unknown',
      medical: a.needs?.members.find((n) => n.individual_id === m.member_id)?.medical.status ?? 'unknown',
      assisted: a.needs?.members.find((n) => n.individual_id === m.member_id)?.assisted.status ?? 'unknown',
    })),
    sources: available,
    server_time: time(req),
  };
}
async function outcome(req: FastifyRequest, tx: RepositoryFactory, r: ReceiptType) {
  const a = await family(req, tx, r.aggregate_id, 'Recover arrival outcomes');
  let draft = null,
    counts = null,
    current = false;
  if (r.result?.kind === 'draft') draft = await tx.repo(C.arrivalDrafts).get(r.result.draft.id);
  if (r.result?.kind === 'arrival' || draft) {
    const sourceId = draft?.source_id ?? (r.result?.kind === 'arrival' ? r.result.counter.source_id : null);
    if (sourceId) {
      const s = await scopedSource(req, tx, sourceId, a.ctx);
      counts = await counter(tx, s.s);
      current = sourceCurrent(req, s.s, s.c);
    }
  }
  await access(req, tx, 'Recover arrival outcomes');
  return {
    ...boundary,
    cohort_id: r.cohort_id,
    original: r,
    current: {
      aggregate_version: a.row.version,
      draft,
      counter: counts,
      source_current: current,
      confirmation_current:
        !!draft?.confirmation &&
        !draft.consumed_at &&
        Date.parse(draft.confirmation.expires_at) > Date.parse(time(req)) &&
        draft.aggregate_version === a.row.version &&
        draft.identity_fingerprint === a.identity.fingerprint &&
        draft.needs_revision === a.needs?.dependency_revision &&
        draft.needs_sha256 === sha(a.needs) &&
        draft.counter_version === counts?.version &&
        current,
    },
    server_time: time(req),
  };
}
export async function receipt(req: FastifyRequest, tx: RepositoryFactory, uuid: string, cid: string) {
  await cohort(req, tx, cid);
  const ctx = await access(req, tx, 'Recover arrival outcomes'),
    r = await tx.repo(C.arrivalCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid });
  if (!r) {
    const namespace = await tx.repo(C.evacuationCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid });
    if (namespace && Receipt.safeParse(namespace.result).success)
      throw new AppError(
        503,
        'ARRIVAL_OUTCOME_INCONSISTENT',
        'The records for this request do not agree, so its result cannot be known. Check the list before you send it again.',
      );
  }
  if (!r)
    throw new AppError(
      404,
      'ARRIVAL_OUTCOME_UNKNOWN',
      'Your earlier request has no readable result yet. It may still have been recorded; check again shortly and do not send it again.',
    );
  return outcome(req, tx, await validateReceipt(tx, r.receipt));
}
async function saveCommand(tx: RepositoryFactory, r: ReceiptType, digest: string | null) {
  await tx.repo(C.arrivalCommands).insert({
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
async function validateReceipt(tx: RepositoryFactory, value: ReceiptType) {
  const parsed = Receipt.safeParse(value),
    namespace = await tx.repo(C.evacuationCommands).findOne({ actor_user_id: value.actor_user_id, client_uuid: value.client_uuid });
  if (
    !parsed.success ||
    !namespace ||
    !isDeepStrictEqual(namespace.result, value) ||
    (value.state === 'recorded' && !value.result) ||
    (value.state === 'closed_without_execution' && value.result !== null)
  )
    throw new AppError(
      503,
      'ARRIVAL_OUTCOME_INCONSISTENT',
      'The saved result of this request cannot be read. It may still have been recorded; check the list before you send it again.',
    );
  return parsed.data;
}
export async function command(req: FastifyRequest, tx: RepositoryFactory, b: CommandType) {
  const cid = await cohort(req, tx, b.cohort_id),
    permission =
      b.kind === 'draft_create' || b.kind === 'draft_edit'
        ? 'Prepare arrival'
        : b.kind === 'confirm'
          ? 'Confirm arrival'
          : b.kind === 'arrive'
            ? 'Execute arrival'
            : 'Close arrival commands',
    a = await family(req, tx, b.aggregate_id, permission);
  assertCan(a.ctx.person, 'sakuna', item, 'Recover arrival outcomes');
  const digest = sha({ cohort: cid, person: a.ctx.person.id, body: b }),
    prior = await tx.repo(C.arrivalCommands).findOne({ actor_user_id: a.ctx.user.id, client_uuid: b.client_uuid });
  if (prior) {
    await validateReceipt(tx, prior.receipt);
    if (prior.kind !== b.kind || prior.aggregate_id !== b.aggregate_id || prior.acting_person_id !== a.ctx.person.id)
      fail('IDEMPOTENCY_CONFLICT', 'UUID target/kind/person mismatch');
    if (prior.receipt.state === 'closed_without_execution') fail('ARRIVAL_TERMINAL', 'Original UUID terminally closed; no late execution');
    if (prior.digest !== digest) fail('IDEMPOTENCY_CONFLICT', 'UUID binds another exact request');
    markNoChange(req);
    return outcome(req, tx, prior.receipt);
  }
  if (await tx.repo(C.evacuationCommands).findOne({ actor_user_id: a.ctx.user.id, client_uuid: b.client_uuid }))
    fail('IDEMPOTENCY_CONFLICT', 'UUID already used by another S06 command');
  assertWithin((await tx.repo(C.arrivalCommands).count()) + 1, b.kind === 'fence' ? 1999 : 2000, 'arrival records', {
    message: 'There are too many sample actions. Close some before starting more.',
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
    sourceId: string | null = null,
    resultVersion: number | null = null,
    counterVersion: number | null = null,
    delta = 0;
  let manifest: z.infer<typeof Manifest> | null = null;
  if (b.kind === 'fence') {
    if (b.target_uuid === b.client_uuid) fail('ARRIVAL_FENCE_SELF', 'Fence needs its own distinct UUID');
    const target = await tx.repo(C.arrivalCommands).findOne({ actor_user_id: a.ctx.user.id, client_uuid: b.target_uuid });
    if (target && (target.aggregate_id !== b.aggregate_id || target.kind !== b.target_kind || target.acting_person_id !== a.ctx.person.id))
      fail('IDEMPOTENCY_CONFLICT', 'Target UUID has another binding');
    if (!target && (await tx.repo(C.evacuationCommands).findOne({ actor_user_id: a.ctx.user.id, client_uuid: b.target_uuid })))
      fail('IDEMPOTENCY_CONFLICT', 'Target UUID belongs to another S06 command');
    if (!target)
      await saveCommand(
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
      kind: 'fence',
      target_uuid: b.target_uuid,
      target_kind: b.target_kind,
      settlement: target?.receipt.state ?? 'closed_without_execution',
    };
  } else if (b.kind === 'draft_create' || b.kind === 'draft_edit') {
    const current = await inputs(req, tx, b.aggregate_id, b.fields, permission);
    fields = b.fields;
    sourceId = current.s.id;
    manifest = Manifest.parse({
      identity_fingerprint: current.identity.fingerprint,
      needs_revision: current.needs!.dependency_revision,
      needs_sha256: sha(current.needs),
      source: current.s,
      counter_before: current.counts,
      selected: current.mappings.map((m) => ({ member_id: m.member_id, placement: m.placement, needs: m.needs })),
    });
    let d;
    if (b.kind === 'draft_edit') {
      const old = await tx.repo(C.arrivalDrafts).require(b.draft_id);
      if (old.actor_user_id !== a.ctx.user.id || old.aggregate_id !== b.aggregate_id) throw new AppError(404, 'NOT_FOUND', 'No own draft');
      if (old.consumed_at) fail('ARRIVAL_DRAFT_CONSUMED', 'Consumed draft immutable');
      d = await tx
        .repo(C.arrivalDrafts)
        .update(
          old.id,
          { ...b.fields, selection_revision: old.selection_revision + 1, needs_sha256: sha(current.needs), confirmation: null },
          b.expected_draft_version,
        );
    } else
      d = await tx.repo(C.arrivalDrafts).insert({
        ...b.fields,
        aggregate_id: b.aggregate_id,
        actor_user_id: a.ctx.user.id,
        selection_revision: 1,
        needs_sha256: sha(current.needs),
        confirmation: null,
        consumed_at: null,
      });
    original.result = { kind: 'draft', draft: d };
    resultVersion = d.version;
  } else {
    const d = await tx.repo(C.arrivalDrafts).require(b.draft_id);
    if (d.actor_user_id !== a.ctx.user.id || d.aggregate_id !== b.aggregate_id) throw new AppError(404, 'NOT_FOUND', 'No own draft');
    if (d.version !== b.expected_draft_version || d.consumed_at) fail('ARRIVAL_DRAFT_CHANGED', 'Current unconsumed own draft required');
    fields = {
      aggregate_version: d.aggregate_version,
      source_id: d.source_id,
      source_version: d.source_version,
      source_sha256: d.source_sha256,
      counter_version: d.counter_version,
      identity_fingerprint: d.identity_fingerprint,
      needs_revision: d.needs_revision,
      member_ids: d.member_ids,
      placement: d.placement,
    };
    const current = await inputs(req, tx, b.aggregate_id, fields, permission);
    sourceId = current.s.id;
    manifest = Manifest.parse({
      identity_fingerprint: current.identity.fingerprint,
      needs_revision: current.needs!.dependency_revision,
      needs_sha256: sha(current.needs),
      source: current.s,
      counter_before: current.counts,
      selected: current.mappings.map((m) => ({ member_id: m.member_id, placement: m.placement, needs: m.needs })),
    });
    if (d.needs_sha256 !== sha(current.needs)) fail('ARRIVAL_NEEDS_CHANGED', 'Current exact selected needs required');
    if (b.kind === 'confirm') {
      const updated = await tx.repo(C.arrivalDrafts).update(
        d.id,
        {
          confirmation: {
            id: req.server.deps.ids.uuid(),
            expires_at: new Date(req.server.deps.clock.now().getTime() + 120000).toISOString(),
            selection_revision: d.selection_revision,
            aggregate_version: d.aggregate_version,
            manual_source: b.manual_source,
          },
        },
        d.version,
      );
      original.result = { kind: 'draft', draft: updated };
      resultVersion = updated.version;
    } else {
      if (
        b.expected_aggregate_version !== current.row.version ||
        !d.confirmation ||
        Date.parse(d.confirmation.expires_at) <= Date.parse(time(req)) ||
        d.confirmation.selection_revision !== d.selection_revision ||
        d.confirmation.aggregate_version !== current.row.version
      )
        fail('ARRIVAL_CONFIRMATION_REQUIRED', 'Fresh exact120second own observation required');
      const transition = arrive(current.row.state, current.row.family_id, d.member_ids, d.placement);
      validateState(transition.state);
      if (!isDeepStrictEqual(transition.deltas, [{ placement: d.placement, present: d.member_ids.length, reserved: 0 }]))
        fail('ARRIVAL_MANIFEST', 'Exact selected mapping/delta mismatch');
      // Re-resolve immediately at serialization; no remote authority or external side effect is allowed.
      const final = await inputs(req, tx, b.aggregate_id, fields, permission);
      await access(req, tx, permission);
      if (!sourceCurrent(req, final.s, final.c) || Date.parse(d.confirmation.expires_at) <= Date.parse(time(req)))
        fail('ARRIVAL_QUALIFICATION_UNAVAILABLE', 'Authority/confirmation expired at execution');
      const occupied = await findWithin(tx.repo(C.evacuationMembers), { where: { centre_id: final.s.centre_id } }, 1000, 'arrival records');
      const count = await tx.repo(C.arrivalCounters).update(
        final.counts.id,
        {
          present: final.counts.present + d.member_ids.length,
          present_families: new Set([...occupied.map((m) => m.family_id), final.row.family_id]).size,
          rooms: final.counts.rooms.map((r) =>
            r.room_id === d.placement.room_id
              ? {
                  ...r,
                  present: r.present + d.member_ids.length,
                  present_families: new Set([
                    ...occupied.filter((m) => m.room_id === r.room_id).map((m) => m.family_id),
                    final.row.family_id,
                  ]).size,
                }
              : r,
          ),
        },
        d.counter_version,
      );
      const agg = await tx.repo(C.evacuationFamilies).update(final.row.id, { state: transition.state }, final.row.version);
      await indexEvacuationCentres(tx, agg);
      for (const m of final.mappings) {
        const existing = await tx.repo(C.evacuationMembers).findOne({ member_id: m.member_id }),
          alias = await tx.repo(C.evacuationMembers).findOne({ identity_key: m.identity_key });
        if (alias && alias.member_id !== m.member_id)
          await tx.repo(C.evacuationMembers).update(alias.id, { identity_key: 'departed-alias:' + alias.member_id }, alias.version);
        const value = {
          member_id: m.member_id,
          identity_key: m.identity_key,
          aggregate_id: agg.id,
          family_id: agg.family_id,
          state: 'present' as const,
          centre_id: m.placement.centre_id,
          room_id: m.placement.room_id,
        };
        if (existing) await tx.repo(C.evacuationMembers).update(existing.id, value, existing.version);
        else await tx.repo(C.evacuationMembers).insert(value);
      }
      await tx.repo(C.arrivalDrafts).update(d.id, { consumed_at: time(req) }, d.version);
      await tx.repo(C.evacuationHistory).insert({
        aggregate_id: agg.id,
        action: 'arrive',
        actor_user_id: a.ctx.user.id,
        acting_person_id: a.ctx.person.id,
        snapshot: agg,
        detail: { member_ids: d.member_ids, destination: 'Synthetic execution only', follow_up: '', transfer_id: null },
      });
      original.result = {
        kind: 'arrival',
        aggregate_version: agg.version,
        counter: count,
        member_ids: d.member_ids,
        placement: d.placement,
        confirmation_id: d.confirmation.id,
      };
      resultVersion = agg.version;
      counterVersion = count.version;
      delta = d.member_ids.length;
    }
  }
  await access(req, tx, permission);
  await saveCommand(tx, original, digest);
  await tx.repo(C.arrivalEvents).insert({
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
    action: 'synthetic_arrival.' + b.kind,
    entity: 'evacuation_family',
    entity_id: b.aggregate_id,
    after: { command_uuid: b.client_uuid, kind: b.kind, synthetic: true },
  });
  return outcome(req, tx, original);
}
