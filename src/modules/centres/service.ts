import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C, type EvacuationCentreRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { pageAfterId } from '../../lib/pagination.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { assertCan, assertInScope, assertSub, requireStaff } from '../access/service.ts';
import { can, visibleBarangays, tabByKey } from '../access/engine.ts';
import { isSessionRevoked } from '../identity/sessions.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import type { CentreState, ProfileData, ReceiptData, Create, Edit, Key, Sharing, StatusChange, Query } from './schemas.ts';
import { assertWithin } from '../../lib/row-limits.ts';

export const item = 'Centre profiles';
const time = (req: FastifyRequest) => req.server.deps.clock.now().toISOString();
function bound(n: number) {
  assertWithin(n, 500, 'evacuation center records', { message: 'There are too many records to show at once. Narrow the search.' });
}
export async function access(req: FastifyRequest, tx: RepositoryFactory, action = 'View') {
  req.staffCtx = undefined;
  const ctx = await requireStaff(req);
  const user = await tx.repo(C.users).require(ctx.user.id);
  if (user.disabled_at || user.token_version !== ctx.user.token_version)
    throw new AppError(401, 'CENTRE_SESSION_CHANGED', 'Your access changed. Sign in again.');
  const s = req.auth?.session;
  if (s && (s.expiresAt <= req.server.deps.clock.now() || (s.key && (await isSessionRevoked(tx, s.key)))))
    throw new AppError(401, 'SESSION_REVOKED', 'Your session has ended. Sign in again.');
  assertSub(ctx.person, 'sakuna', item);
  assertCan(ctx.person, 'sakuna', item, 'View');
  assertCan(ctx.person, 'sakuna', item, action);
  return ctx;
}
type Context = Awaited<ReturnType<typeof access>>;
function state(row: EvacuationCentreRow): CentreState {
  if (!row.managed_profile || !row.profile_state) throw new AppError(404, 'NOT_FOUND', 'This center profile can’t be found.');
  return row.profile_state;
}
export async function scoped(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'View') {
  const ctx = await access(req, tx, action);
  const row = await tx.repo(C.evacuationCentres).require(id);
  state(row);
  assertInScope(ctx.person, 'sakuna', row.barangay);
  const history = await tx.repo(C.centreHistory).find({ where: { centre_id: id }, limit: 501 });
  bound(history.length);
  for (const h of history) assertInScope(ctx.person, 'sakuna', h.snapshot.barangay);
  return { ctx, row };
}
function shared(req: FastifyRequest, row: EvacuationCentreRow) {
  const s = state(row),
    p = s.sharing,
    t = Date.parse(time(req));
  return (
    !!p &&
    p.content_revision === s.content_revision &&
    Date.parse(p.recorded_at) <= t &&
    Date.parse(p.checked_at) <= t &&
    t < Date.parse(p.expires_at)
  );
}
export function dto(req: FastifyRequest, row: EvacuationCentreRow, ctx: Context) {
  const s = state(row),
    privateAllowed = can(ctx.person, 'sakuna', item, 'View centre private');
  return {
    id: row.id,
    version: row.version,
    created_at: row.created_at,
    updated_at: row.updated_at,
    state: privateAllowed
      ? s
      : {
          ...s,
          supplied_by: null,
          profile: { ...s.profile, manager: '', contact: '', source_evidence: '' },
          sharing: s.sharing ? { ...s.sharing, shared_by: null, evidence: '' } : null,
        },
    sharing_current: shared(req, row),
    location_review: 'unconfirmed' as const,
    operational_authority: 'unavailable' as const,
    server_time: time(req),
  };
}
export async function audit(req: FastifyRequest, tx: RepositoryFactory, row: EvacuationCentreRow | null, action = 'read') {
  await appendAudit(tx, req, {
    action: 'centre_profile.' + action,
    entity: 'centre_profile',
    entity_id: row?.id ?? null,
    after: row ? { version: row.version, content_revision: state(row).content_revision } : null,
  });
}
async function validate(tx: RepositoryFactory, ctx: Context, p: ProfileData) {
  const b = await tx.repo(C.barangays).require(p.barangay_id);
  assertInScope(ctx.person, 'sakuna', b.name);
  return b;
}
function actual(ctx: Context) {
  if (ctx.viewingAs)
    throw new AppError(403, 'CENTRE_ACTUAL_ACTOR_REQUIRED', 'Sign in as yourself to do this. You can’t while viewing as someone else.');
}
function privateWrite(ctx: Context) {
  assertCan(ctx.person, 'sakuna', item, 'View centre private');
}
export function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
async function command(req: FastifyRequest, tx: RepositoryFactory, ctx: Context, uuid: string, payload: unknown) {
  if (
    (await tx.repo(C.reviewCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid })) ||
    (await tx.repo(C.centreOriginalIntents).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid })) ||
    (await tx.repo(C.centreConfigCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid })) ||
    (await tx.repo(C.centreImportRows).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid }))
  )
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used by a finished import row. Start a new import.');
  const hash = digest({ path: req.routeOptions.url, params: req.params, acting_person: ctx.person.id, payload });
  const prior = await tx.repo(C.centreCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid });
  if (prior && prior.digest !== hash)
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a different action. Start again from the page.');
  return { hash, prior };
}
async function receipt(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  uuid: string,
  hash: string,
  row: EvacuationCentreRow,
  extra: { public_share_ended?: boolean } = {},
) {
  const result: ReceiptData = {
    entity_id: row.id,
    version: row.version,
    content_revision: state(row).content_revision,
    command_uuid: uuid,
    recorded_at: time(req),
    ...extra,
  };
  await tx.repo(C.centreCommands).insert({ actor_user_id: ctx.user.id, client_uuid: uuid, digest: hash, centre_id: row.id, result });
  return result;
}
async function record(req: FastifyRequest, tx: RepositoryFactory, ctx: Context, row: EvacuationCentreRow, action: string) {
  bound((await tx.repo(C.centreHistory).count({ centre_id: row.id })) + 1);
  await tx.repo(C.centreHistory).insert({ centre_id: row.id, action, actor_user_id: ctx.user.id, snapshot: row });
  await audit(req, tx, row, action);
}
async function unique(tx: RepositoryFactory, p: ProfileData, barangay: string, id?: string) {
  const exact = await tx.repo(C.evacuationCentres).findOne({ name: p.name });
  if (exact && exact.id !== id)
    throw new AppError(
      409,
      'CENTRE_DUPLICATE',
      'A center with this name may already exist. Open it and edit it instead of adding a new one.',
    );
  const rows = await tx.repo(C.evacuationCentres).find({ where: { barangay }, limit: 501 });
  bound(rows.length);
  if (rows.some((r) => r.id !== id && r.name.trim().toLowerCase() === p.name.trim().toLowerCase()))
    throw new AppError(
      409,
      'CENTRE_DUPLICATE',
      'A center with this name may already exist in this barangay. Open it and edit it instead of adding a new one.',
    );
}
/** Prevent legacy create/rename from producing an unmanaged public clone of a protected managed profile. */
export async function assertLegacyCentreIdentity(tx: RepositoryFactory, name: string, barangay: string, id?: string) {
  const rows = await tx.repo(C.evacuationCentres).find({ where: { managed_profile: true, barangay }, limit: 501 });
  bound(rows.length);
  if (rows.some((r) => r.id !== id && r.name.trim().toLowerCase() === name.trim().toLowerCase()))
    throw new AppError(409, 'CENTRE_MANAGED_IDENTITY', "This center is already managed. Review it from the center's own page.");
}
function preserveServices(profile: ProfileData, existing?: ProfileData): ProfileData {
  return profile.reported_services === undefined && existing?.reported_services !== undefined
    ? { ...profile, reported_services: existing.reported_services }
    : profile;
}
function legacy(p: ProfileData, barangay: string, s: CentreState) {
  return { name: p.name, barangay, managed_profile: true, profile_state: s };
}
/**
 * BE-09b: `sample` marks a new profile as a sample (sample_origin, is_sample), for the demo seed only (centres/demo.ts).
 * No route passes it, and it is refused outside a non-production mock-auth server or for an actor that is not a demo user.
 */
function assertSampleAllowed(req: FastifyRequest, ctx: Context, adoptId?: string) {
  const c = req.server.config;
  if (adoptId || c.NODE_ENV === 'production' || c.AUTH_PROVIDER !== 'mock' || !ctx.user.demo)
    throw new AppError(403, 'CENTRE_SAMPLE_DEMO_ONLY', 'Sample center profiles exist only in the demo');
}
export async function create(
  req: FastifyRequest,
  tx: RepositoryFactory,
  body: z.infer<typeof Create>,
  adoptId?: string,
  expectedVersion?: number,
  opts: { sample?: true } = {},
) {
  const ctx = await access(req, tx, 'Edit centre profiles');
  actual(ctx);
  privateWrite(ctx);
  const sample = opts.sample === true;
  if (sample) assertSampleAllowed(req, ctx, adoptId);
  const b = await validate(tx, ctx, body.profile);
  const cmd = await command(req, tx, ctx, body.client_uuid, { ...body, adoptId, expectedVersion, ...(sample ? { sample } : {}) });
  if (cmd.prior) {
    await scoped(req, tx, cmd.prior.centre_id, 'Edit centre profiles');
    markNoChange(req);
    return cmd.prior.result;
  }
  await unique(tx, body.profile, b.name, adoptId);
  const old = adoptId ? await tx.repo(C.evacuationCentres).require(adoptId) : null;
  if (old) {
    if (!ctx.actor.superAdmin)
      throw new AppError(403, 'SUPER_ADMIN_ONLY', 'Only the Super Admin, signed in as themselves, can adopt an older center record.');
    if (old.managed_profile)
      throw new AppError(409, 'CENTRE_ALREADY_MANAGED', 'This center already has a profile. Edit the profile instead.');
    assertInScope(ctx.person, 'sakuna', old.barangay);
    assertVersion('evacuation_centre', old, expectedVersion);
    if (old.barangay !== b.name)
      throw new AppError(409, 'CENTRE_ADOPTION_BOUNDARY', 'Add the center in its current barangay first, then move it.');
  }
  const profile = preserveServices(body.profile, old?.profile_state?.profile);
  const s: CentreState = {
    profile,
    content_revision: 1,
    supplied_by: ctx.user.id,
    supplied_at: time(req),
    sample_origin: sample || (old?.is_sample ?? false),
    sharing: null,
  };
  const row = old
    ? await tx.repo(C.evacuationCentres).update(old.id, legacy(profile, b.name, s), old.version)
    : await tx.repo(C.evacuationCentres).insert({
        ...legacy(profile, b.name, s),
        total_capacity: 0,
        current_occupancy: 0,
        services: [],
        amenities: [],
        contact_number: null,
        status: 'Standby',
        lat: null,
        lng: null,
        is_sample: sample,
      });
  await record(req, tx, ctx, row, old ? 'adopt' : 'create');
  return receipt(req, tx, ctx, body.client_uuid, cmd.hash, row);
}
/**
 * True when nothing that was approved differs. Kim, 16 Dec 2026: the setup and its approval cover rooms, limits and needs; the map
 * pin is in neither, so adding or moving it must not stop check-ins. Decided 26 Dec 2026: the same goes for the name, the
 * manager, the phone number and the note on who gave the details. Another barangay, address, number of people or help offered
 * is a different center to approve.
 */
function onlyDetailsChanged(before: ProfileData, after: ProfileData) {
  const { latitude, longitude, location_source, name, manager, contact, source_evidence } = after;
  return isDeepStrictEqual({ ...before, latitude, longitude, location_source, name, manager, contact, source_evidence }, after);
}
export async function edit(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof Edit>) {
  const { ctx, row } = await scoped(req, tx, id, 'Edit centre profiles');
  actual(ctx);
  privateWrite(ctx);
  const b = await validate(tx, ctx, body.profile);
  const cmd = await command(req, tx, ctx, body.client_uuid, body);
  if (cmd.prior) {
    markNoChange(req);
    return cmd.prior.result;
  }
  assertVersion('evacuation_centre', row, body.expected_version);
  await unique(tx, body.profile, b.name, id);
  const profile = preserveServices(body.profile, state(row).profile);
  if (isDeepStrictEqual(state(row).profile, profile)) {
    markNoChange(req);
    return receipt(req, tx, ctx, body.client_uuid, cmd.hash, row, { public_share_ended: false });
  }
  const s: CentreState = {
    ...state(row),
    profile,
    content_revision: state(row).content_revision + (onlyDetailsChanged(state(row).profile, profile) ? 0 : 1),
    supplied_by: ctx.user.id,
    supplied_at: time(req),
    sharing: null,
  };
  // QA-04 M6: the edit clears sharing as before; the receipt says whether a public share in effect ended here.
  const saved = await tx.repo(C.evacuationCentres).update(id, legacy(profile, b.name, s), row.version);
  await record(req, tx, ctx, saved, 'edit');
  return receipt(req, tx, ctx, body.client_uuid, cmd.hash, saved, { public_share_ended: shared(req, row) });
}
/**
 * Kim, 16 Dec 2026: Standby, Open, Full or Closed on its own. It is a day-to-day fact, not a change to what was checked
 * and approved, so the content revision is kept: a share in effect stays in effect with the new status, the setup stays
 * linked and an approved readiness stays approved. Any other profile change still goes through `edit`.
 */
export async function setStatus(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof StatusChange>) {
  const { ctx, row } = await scoped(req, tx, id, 'Edit centre profiles');
  actual(ctx);
  const cmd = await command(req, tx, ctx, body.client_uuid, body);
  if (cmd.prior) {
    markNoChange(req);
    return cmd.prior.result;
  }
  assertVersion('evacuation_centre', row, body.expected_version);
  const s = state(row);
  if (s.profile.reported_status === body.reported_status) {
    markNoChange(req);
    return receipt(req, tx, ctx, body.client_uuid, cmd.hash, row);
  }
  const saved = await tx
    .repo(C.evacuationCentres)
    .update(id, { profile_state: { ...s, profile: { ...s.profile, reported_status: body.reported_status } } }, row.version);
  await record(req, tx, ctx, saved, 'status');
  return receipt(req, tx, ctx, body.client_uuid, cmd.hash, saved);
}
/** The longest a center's details are shared before someone checks them again, as an advisory or a contact at most. */
const MAX_SHARE_DAYS = 366;
export async function share(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  body: z.infer<typeof Sharing> | z.infer<typeof Key>,
  withdraw = false,
) {
  const { ctx, row } = await scoped(req, tx, id, 'Share centre profiles');
  actual(ctx);
  privateWrite(ctx);
  const cmd = await command(req, tx, ctx, body.client_uuid, body);
  if (cmd.prior) {
    markNoChange(req);
    return cmd.prior.result;
  }
  assertVersion('evacuation_centre', row, body.expected_version);
  const s = state(row);
  if (withdraw && !s.sharing) {
    markNoChange(req);
    return receipt(req, tx, ctx, body.client_uuid, cmd.hash, row);
  }
  let sharing: CentreState['sharing'] = null;
  if (!withdraw) {
    if (!('attested' in body))
      throw new AppError(422, 'CENTRE_SHARING_ATTESTATION', 'Confirm that the center’s details can be shared with residents.');
    // Each date mistake has its own answer (portal desk check, 25 Dec 2026: every one said that the source had expired).
    const t = Date.parse(time(req)),
      until = Date.parse(body.expires_at),
      refuse = (code: string, field: 'checked_at' | 'expires_at', message: string, more: { max_days?: number } = {}) =>
        new AppError(422, code, message, { field, ...more });
    if (Date.parse(body.checked_at) > t)
      throw refuse('CENTRE_SHARING_CHECKED_IN_FUTURE', 'checked_at', '“Details checked on” can’t be in the future.');
    if (until <= t) throw refuse('CENTRE_SHARING_ENDED', 'expires_at', '“Share until” has already passed. Choose a later date.');
    if (until - t > MAX_SHARE_DAYS * 86_400_000)
      throw refuse('CENTRE_SHARING_TOO_LONG', 'expires_at', `“Share until” can be at most ${MAX_SHARE_DAYS} days from now.`, {
        max_days: MAX_SHARE_DAYS,
      });
    sharing = {
      content_revision: s.content_revision,
      shared_by: ctx.user.id,
      recorded_at: time(req),
      checked_at: body.checked_at,
      expires_at: body.expires_at,
      evidence: body.evidence,
    };
  }
  const saved = await tx.repo(C.evacuationCentres).update(id, { profile_state: { ...s, sharing } }, row.version);
  await record(req, tx, ctx, saved, withdraw ? 'withdraw' : 'share');
  return receipt(req, tx, ctx, body.client_uuid, cmd.hash, saved);
}
export async function staffList(req: FastifyRequest, tx: RepositoryFactory, q: z.infer<typeof Query>) {
  const ctx = await access(req, tx);
  const bs = visibleBarangays(ctx.person, tabByKey('sakuna'));
  const rows = await tx
    .repo(C.evacuationCentres)
    .find({ where: { managed_profile: true }, ...(bs ? { in: { barangay: bs } } : {}), limit: 501 });
  bound(rows.length);
  const allowed: EvacuationCentreRow[] = [];
  for (const r of rows) {
    try {
      await scoped(req, tx, r.id);
      allowed.push(r);
    } catch (e) {
      if (e instanceof AppError && e.statusCode === 403) continue;
      throw e;
    }
  }
  await audit(req, tx, null, 'list_read');
  const page = pageAfterId(allowed, q.cursor, q.limit);
  return { ...page, items: page.items.map((r) => dto(req, r, ctx)) };
}
function publicDto(req: FastifyRequest, row: EvacuationCentreRow) {
  const s = state(row),
    p = s.profile,
    at = time(req),
    expiry = s.sharing!.expires_at;
  return {
    reported_services: p.reported_services ?? {
      water: 'unknown',
      hygiene: 'unknown',
      medical_support: 'unknown',
      generator: 'unknown',
      food: 'unknown',
      child_friendly_space: 'unknown',
      accessible_zones: 'unknown',
      security: 'unknown',
      relief: 'unknown',
    },
    services_checked_at: s.sharing!.checked_at,
    id: row.id,
    version: row.version,
    content_revision: s.content_revision,
    name: p.name,
    barangay: row.barangay,
    address: p.address,
    latitude: p.latitude,
    longitude: p.longitude,
    location_state: 'supplied_unconfirmed' as const,
    reported_capacity: p.reported_capacity,
    reported_status: p.reported_status,
    occupancy: null,
    usable_capacity: null,
    admission: 'unavailable' as const,
    navigation_authority: 'unavailable' as const,
    shared_at: s.sharing!.recorded_at,
    expires_at: expiry,
    server_time: at,
    valid_until: new Date(Math.min(Date.parse(expiry), Date.parse(at) + 30000)).toISOString(),
  };
}
export async function publicList(req: FastifyRequest, tx: RepositoryFactory, q: z.infer<typeof Query>) {
  const rows = await tx.repo(C.evacuationCentres).find({ where: { managed_profile: true }, limit: 501 });
  bound(rows.length);
  const current = rows.filter((r) => shared(req, r)),
    page = pageAfterId(current, q.cursor, q.limit),
    at = time(req);
  const expiry = Math.min(Date.parse(at) + 30000, ...current.map((r) => Date.parse(state(r).sharing!.expires_at)));
  return {
    ...page,
    items: page.items.map((r) => publicDto(req, r)),
    availability: current.length ? ('available' as const) : ('unavailable' as const),
    server_time: at,
    valid_until: new Date(expiry).toISOString(),
  };
}
export async function publicDetail(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const row = await tx.repo(C.evacuationCentres).get(id);
  if (!row?.managed_profile || !shared(req, row))
    throw new AppError(404, 'CENTRE_UNAVAILABLE', 'This center isn’t shared with residents right now.');
  return publicDto(req, row);
}
