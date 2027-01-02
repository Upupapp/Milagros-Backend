import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C, type HotlineRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { foldText, hasWords } from '../../lib/fold-text.ts';
import { pageAfterId } from '../../lib/pagination.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { can } from '../access/engine.ts';
import { assertCan, assertInScope, assertSub, requireStaff } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { hash } from '../damage/service.ts';
import { isSessionRevoked } from '../identity/sessions.ts';
import { canonicalPhone, safeWebsite } from './phone.ts';
import type {
  AccessType,
  ContactDataType,
  ContactState,
  ReceiptType,
  Create,
  Edit,
  Key,
  Verify,
  Reason,
  AvailabilityInput,
  OrderInput,
  Query,
} from './schemas.ts';
import { State } from './schemas.ts';
import { assertWithin } from '../../lib/row-limits.ts';

export const item = 'Coordination directory';
const now = (req: FastifyRequest) => req.server.deps.clock.now().toISOString();
const bound = (n: number) => {
  assertWithin(n, 500, 'directory contacts', {
    message: 'Narrow or archive the local directory with an approved retention plan; no silent truncation',
  });
};
const emptyAvailability = () => ({ value: 'unknown' as const, source_evidence: '', checked_at: null, expires_at: null });
export async function coordinationStaff(req: FastifyRequest, tx: RepositoryFactory) {
  req.staffCtx = undefined;
  const ctx = await requireStaff(req);
  const currentUser = await tx.repo(C.users).require(ctx.user.id);
  if (currentUser.disabled_at) throw new AppError(401, 'ACCOUNT_DISABLED', 'Account disabled');
  if (currentUser.token_version !== ctx.user.token_version)
    throw new AppError(401, 'TOKEN_REVOKED', 'Token changed before the unit of work');
  const session = req.auth?.session;
  if (session && (session.expiresAt <= req.server.deps.clock.now() || (session.key && (await isSessionRevoked(tx, session.key)))))
    throw new AppError(401, 'SESSION_REVOKED', 'Session expired or was revoked before the unit of work');
  return ctx;
}
export async function access(req: FastifyRequest, tx: RepositoryFactory, action = 'View') {
  const ctx = await coordinationStaff(req, tx);
  assertSub(ctx.person, 'sakuna', item);
  assertCan(ctx.person, 'sakuna', item, 'View');
  assertCan(ctx.person, 'sakuna', item, action);
  const acl = await tx.repo(C.directoryAccess).findOne({ person_id: ctx.person.id });
  return { ...ctx, acl };
}
type Context = Awaited<ReturnType<typeof access>>;
async function scope(tx: RepositoryFactory, ctx: Context, data: ContactDataType, write = false) {
  await tx.repo(C.offices).require(data.office_id);
  for (const id of data.event_ids) await tx.repo(C.damageEvents).require(id);
  for (const id of data.barangay_ids) assertInScope(ctx.person, 'sakuna', (await tx.repo(C.barangays).require(id)).name);
  if (!ctx.person.superAdmin) {
    const a = ctx.acl;
    if (!a || (!a.lgu && !a.office_ids.length && !a.barangay_ids.length && !a.event_ids.length && !a.centre_ids.length))
      throw new AppError(403, 'DIRECTORY_OBJECT_SCOPE', 'Explicit object scope required');
    if ((a.office_ids.length || !a.lgu) && !a.office_ids.includes(data.office_id))
      throw new AppError(403, 'DIRECTORY_OFFICE_SCOPE', 'Office out of scope');
    for (const [assigned, requested] of [
      [a.barangay_ids, data.barangay_ids],
      [a.event_ids, data.event_ids],
      [a.centre_ids, data.centre_ids],
    ] as const) {
      if (assigned.length && (!requested.length || requested.some((id) => !assigned.includes(id))))
        throw new AppError(403, 'DIRECTORY_OBJECT_SCOPE', 'Every configured object boundary must match');
      if (!a.lgu && requested.length && !assigned.length)
        throw new AppError(403, 'DIRECTORY_OBJECT_SCOPE', 'Applicable object boundary unassigned');
    }
    if (write && !data.barangay_ids.length && ctx.person.scope !== 'lgu')
      throw new AppError(403, 'DIRECTORY_MUNICIPAL_WRITE', 'Municipal contacts require municipal base write scope');
  }
  // No accepted centre identity/scope/public-association authority exists. Never fabricate a centre grant.
  if (data.centre_ids.length)
    throw new AppError(503, 'DIRECTORY_CENTRE_AUTHORITY_UNAVAILABLE', 'Center details cannot be checked right now. Try again shortly.');
}
function state(row: HotlineRow): ContactState {
  if (!row.managed_directory || !row.coordination) throw new AppError(404, 'NOT_FOUND', 'No managed coordination contact');
  return row.coordination;
}
export async function scoped(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'View', write = false) {
  const ctx = await access(req, tx, action);
  const row = await tx.repo(C.hotlines).require(id);
  await scope(tx, ctx, state(row).data, write);
  const history = await tx.repo(C.directoryHistory).find({ where: { contact_id: id }, limit: 501 });
  bound(history.length);
  for (const h of history) await scope(tx, ctx, state(h.snapshot).data, write);
  return { ctx, row };
}
function actual(ctx: Context) {
  if (ctx.viewingAs)
    throw new AppError(403, 'DIRECTORY_ACTUAL_ACTOR_REQUIRED', 'Verification/publication/availability requires the actual signed-in actor');
}
function privateWrite(ctx: Context, data: ContactDataType) {
  if (data.private_note || data.private_location || data.source_evidence)
    assertCan(ctx.person, 'sakuna', item, 'View coordination private');
}
function current(req: FastifyRequest, s: ContactState) {
  const t = Date.parse(now(req));
  return (
    !!s.verification &&
    s.verification.content_revision === s.content_revision &&
    !s.revoked_at &&
    Date.parse(s.data.source_checked_at) <= t &&
    t < Date.parse(s.data.source_expires_at) &&
    Date.parse(s.verification.recorded_at) <= t &&
    Date.parse(s.verification.checked_at) <= t &&
    t < Date.parse(s.verification.expires_at)
  );
}
function published(req: FastifyRequest, s: ContactState) {
  return (
    current(req, s) &&
    s.data.visibility === 'public' &&
    !!s.publication &&
    Date.parse(s.publication.at) <= Date.parse(now(req)) &&
    s.publication.content_revision === s.content_revision &&
    s.publication.verification_id === s.verification?.id
  );
}
export function dto(req: FastifyRequest, row: HotlineRow, ctx: Context) {
  const s = state(row);
  const allowed = can(ctx.person, 'sakuna', item, 'View coordination private');
  const safe = allowed
    ? s
    : {
        ...s,
        data: { ...s.data, private_note: '', private_location: '', source_evidence: '' },
        verification: s.verification ? { ...s.verification, verified_by: null, evidence: '' } : null,
        publication: s.publication ? { ...s.publication, published_by: null } : null,
        availability: { ...s.availability, source_evidence: '' },
        revoked_reason: null,
      };
  return {
    id: row.id,
    version: row.version,
    created_at: row.created_at,
    updated_at: row.updated_at,
    state: safe,
    verification_current: current(req, s),
    publication_current: published(req, s),
    server_time: now(req),
  };
}
function normalize(data: ContactDataType) {
  const d = {
    ...data,
    phone: canonicalPhone(data.phone),
    website: safeWebsite(data.website),
    barangay_ids: [...new Set(data.barangay_ids)].sort(),
    event_ids: [...new Set(data.event_ids)].sort(),
    centre_ids: [...new Set(data.centre_ids)].sort(),
  };
  if (!d.phone && !d.website) throw new AppError(422, 'DIRECTORY_CHANNEL_REQUIRED', 'At least one supported phone/HTTPS channel required');
  if (Date.parse(d.source_checked_at) >= Date.parse(d.source_expires_at))
    throw new AppError(422, 'DIRECTORY_SOURCE_WINDOW', 'Source expiry must follow its check');
  return d;
}
function legacyFields(s: ContactState) {
  return {
    name: s.data.name,
    office: s.data.organization,
    number: s.data.phone,
    kind: 'emergency' as const,
    source: s.data.public_source_label,
    shown: false,
    sort: 100,
    managed_directory: true,
    coordination: s,
  };
}
async function uniqueChannel(tx: RepositoryFactory, data: ContactDataType, id?: string) {
  if (!data.phone) return;
  const rows = await tx.repo(C.hotlines).find({ where: { managed_directory: true, number: data.phone }, limit: 2 });
  if (rows.some((r) => r.id !== id))
    throw new AppError(409, 'DIRECTORY_CHANNEL_CONFLICT', 'Channel already belongs to a managed contact; resolve the duplicate explicitly');
  const legacy = await tx.repo(C.hotlines).project({ in: { managed_directory: [undefined, false] }, limit: 501 }, ['id', 'number']);
  bound(legacy.length);
  if (legacy.some((r) => r.id !== id && r.number?.replace(/[() -]/g, '') === data.phone))
    throw new AppError(
      409,
      'DIRECTORY_LEGACY_ADOPTION_REQUIRED',
      'This contact channel comes from the older directory. Adopt it first; a new proposal cannot replace it.',
    );
}
async function command(req: FastifyRequest, tx: RepositoryFactory, ctx: Context, uuid: string, payload: unknown) {
  const digest = hash({ path: req.routeOptions.url, params: req.params, acting_person: ctx.person.id, payload });
  const prior = await tx.repo(C.directoryCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid });
  if (prior && prior.digest !== digest)
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a different action. Start again from the page.');
  return { digest, prior };
}
async function remember(req: FastifyRequest, tx: RepositoryFactory, ctx: Context, uuid: string, digest: string, row: HotlineRow) {
  const result: ReceiptType = {
    entity_id: row.id,
    version: row.version,
    content_revision: state(row).content_revision,
    command_uuid: uuid,
    recorded_at: now(req),
  };
  await tx.repo(C.directoryCommands).insert({ actor_user_id: ctx.user.id, client_uuid: uuid, digest, contact_id: row.id, result });
  return result;
}
async function record(
  req: FastifyRequest,
  tx: RepositoryFactory,
  ctx: Context,
  row: HotlineRow,
  action: string,
  reason: string | null = null,
) {
  bound((await tx.repo(C.directoryHistory).count({ contact_id: row.id })) + 1);
  await tx
    .repo(C.directoryHistory)
    .insert({ contact_id: row.id, action, actor_user_id: ctx.user.id, recorded_at: now(req), reason, snapshot: row });
  await auditRead(req, tx, row, action);
}
export async function auditRead(req: FastifyRequest, tx: RepositoryFactory, row: HotlineRow | null, action = 'read') {
  await appendAudit(tx, req, {
    action: 'coordination.' + action,
    entity: 'coordination_contact',
    entity_id: row?.id ?? null,
    after: row ? { version: row.version, content_revision: state(row).content_revision } : null,
  });
}
export async function create(
  req: FastifyRequest,
  tx: RepositoryFactory,
  body: z.infer<typeof Create>,
  adoptId?: string,
  expectedVersion = 0,
) {
  const ctx = await access(req, tx, 'Edit coordination contacts');
  const data = normalize(body.data);
  await scope(tx, ctx, data, true);
  privateWrite(ctx, data);
  const cmd = await command(req, tx, ctx, body.client_uuid, { ...body, adoptId, expectedVersion });
  if (cmd.prior) {
    await scoped(req, tx, cmd.prior.contact_id, 'Edit coordination contacts', true);
    markNoChange(req);
    return cmd.prior.result;
  }
  await uniqueChannel(tx, data, adoptId);
  bound((await tx.repo(C.hotlines).count({ managed_directory: true })) + 1);
  const s: ContactState = {
    data,
    content_revision: 1,
    verification: null,
    publication: null,
    revoked_at: null,
    revoked_reason: null,
    availability: emptyAvailability(),
  };
  let row: HotlineRow;
  if (adoptId) {
    const old = await tx.repo(C.hotlines).require(adoptId);
    if (old.managed_directory) throw new AppError(409, 'DIRECTORY_ALREADY_MANAGED', 'Use the managed lifecycle');
    if (old.kind === 'emergency' && old.number === '911')
      throw new AppError(409, 'PROTECTED', 'The distinct national fallback cannot be adopted or replaced');
    if (!ctx.person.superAdmin) throw new AppError(403, 'SUPER_ADMIN_ONLY', 'Legacy adoption requires actual Super Admin');
    actual(ctx);
    assertVersion('hotline', old, expectedVersion);
    row = await tx.repo(C.hotlines).update(old.id, legacyFields(s), old.version);
  } else row = await tx.repo(C.hotlines).insert(legacyFields(s));
  await record(req, tx, ctx, row, adoptId ? 'adopt' : 'create');
  return remember(req, tx, ctx, body.client_uuid, cmd.digest, row);
}
export async function edit(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof Edit>) {
  const { ctx, row } = await scoped(req, tx, id, 'Edit coordination contacts', true);
  const data = normalize(body.data);
  await scope(tx, ctx, data, true);
  privateWrite(ctx, data);
  privateWrite(ctx, state(row).data);
  const cmd = await command(req, tx, ctx, body.client_uuid, body);
  if (cmd.prior) {
    markNoChange(req);
    return cmd.prior.result;
  }
  assertVersion('hotline', row, body.expected_version);
  await uniqueChannel(tx, data, id);
  if (isDeepStrictEqual(data, state(row).data)) {
    markNoChange(req);
    return remember(req, tx, ctx, body.client_uuid, cmd.digest, row);
  }
  const s: ContactState = {
    ...state(row),
    data,
    content_revision: state(row).content_revision + 1,
    verification: null,
    publication: null,
    revoked_at: null,
    revoked_reason: null,
    availability: emptyAvailability(),
  };
  const saved = await tx.repo(C.hotlines).update(id, legacyFields(s), row.version);
  await record(req, tx, ctx, saved, 'edit');
  return remember(req, tx, ctx, body.client_uuid, cmd.digest, saved);
}
const actions = {
  verify: 'Verify coordination contacts',
  publish: 'Publish coordination contacts',
  withdraw: 'Publish coordination contacts',
  revoke: 'Revoke coordination contacts',
  availability: 'Report contact availability',
  order: 'Edit coordination contacts',
} as const;
/** Staff-set order first (1, 2, ...); contacts with no order after them, in the order the store returns. Stable. */
const byOrder = (rows: HotlineRow[]) => [...rows].sort((a, b) => (a.coordination?.order ?? Infinity) - (b.coordination?.order ?? Infinity));
export async function operate(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  op: keyof typeof actions,
  body:
    z.infer<typeof Key> | z.infer<typeof Verify> | z.infer<typeof Reason> | z.infer<typeof AvailabilityInput> | z.infer<typeof OrderInput>,
) {
  const { ctx, row } = await scoped(req, tx, id, actions[op], true);
  actual(ctx);
  if (op === 'verify' || op === 'revoke' || op === 'availability') assertCan(ctx.person, 'sakuna', item, 'View coordination private');
  const cmd = await command(req, tx, ctx, body.client_uuid, body);
  if (cmd.prior) {
    markNoChange(req);
    return cmd.prior.result;
  }
  assertVersion('hotline', row, body.expected_version);
  const s = structuredClone(state(row));
  const t = Date.parse(now(req));
  if (
    (op === 'publish' && published(req, s)) ||
    (op === 'revoke' && s.revoked_at && s.revoked_reason === (body as z.infer<typeof Reason>).reason)
  ) {
    markNoChange(req);
    return remember(req, tx, ctx, body.client_uuid, cmd.digest, row);
  }
  if (op === 'verify') {
    const b = body as z.infer<typeof Verify>;
    if (
      Date.parse(s.data.source_checked_at) > t ||
      t >= Date.parse(s.data.source_expires_at) ||
      Date.parse(b.checked_at) > t ||
      Date.parse(b.checked_at) < Date.parse(s.data.source_checked_at) ||
      Date.parse(b.expires_at) <= t ||
      Date.parse(b.expires_at) > Date.parse(s.data.source_expires_at)
    )
      throw new AppError(409, 'DIRECTORY_SOURCE_NOT_CURRENT', 'Verification must cover current source and expire no later than source');
    if (
      current(req, s) &&
      s.verification?.verified_by === ctx.user.id &&
      s.verification.checked_at === b.checked_at &&
      s.verification.expires_at === b.expires_at &&
      s.verification.evidence === b.evidence
    ) {
      markNoChange(req);
      return remember(req, tx, ctx, body.client_uuid, cmd.digest, row);
    }
    s.verification = {
      id: randomUUID(),
      content_revision: s.content_revision,
      verified_by: ctx.user.id,
      recorded_at: now(req),
      checked_at: b.checked_at,
      expires_at: b.expires_at,
      evidence: b.evidence,
    };
    s.publication = null;
    s.revoked_at = null;
    s.revoked_reason = null;
  } else if (op === 'publish') {
    if (!current(req, s) || s.data.visibility !== 'public')
      throw new AppError(409, 'DIRECTORY_NOT_VERIFIED_PUBLIC', 'Current verification and explicit public visibility required');
    await uniqueChannel(tx, s.data, id);
    s.publication = { content_revision: s.content_revision, verification_id: s.verification!.id, published_by: ctx.user.id, at: now(req) };
  } else if (op === 'withdraw') {
    s.publication = null;
  } else if (op === 'order') {
    const o = (body as z.infer<typeof OrderInput>).order;
    if (o === (s.order ?? null)) {
      markNoChange(req);
      return remember(req, tx, ctx, body.client_uuid, cmd.digest, row);
    }
    s.order = o;
  } else if (op === 'revoke') {
    s.verification = null;
    s.publication = null;
    s.revoked_at = now(req);
    s.revoked_reason = (body as z.infer<typeof Reason>).reason;
    s.availability = emptyAvailability();
  } else {
    const a = (body as z.infer<typeof AvailabilityInput>).availability;
    if (
      a.value !== 'unknown' &&
      (!a.source_evidence ||
        !a.checked_at ||
        !a.expires_at ||
        Date.parse(a.checked_at) > t ||
        Date.parse(a.expires_at) <= t ||
        Date.parse(a.checked_at) >= Date.parse(a.expires_at))
    )
      throw new AppError(422, 'DIRECTORY_AVAILABILITY_SOURCE', 'Reported availability requires independent current source/time');
    // Live test 24 Dec 2026 (E6.4): "Working" is the result of a test call, so a contact with no phone number can't be
    // marked working (a website-only contact read "Working" in the directory). Edits clear the line status already.
    if (a.value === 'reported_available' && !s.data.phone)
      throw new AppError(
        422,
        'DIRECTORY_AVAILABILITY_NO_PHONE',
        'This contact has no phone number, so its line can’t be marked working. Add a phone number first.',
      );
    s.availability = a.value === 'unknown' ? emptyAvailability() : a;
  }
  if (isDeepStrictEqual(s, state(row))) {
    markNoChange(req);
    return remember(req, tx, ctx, body.client_uuid, cmd.digest, row);
  }
  const saved = await tx.repo(C.hotlines).update(id, legacyFields(s), row.version);
  await record(req, tx, ctx, saved, op, 'reason' in body ? body.reason : null);
  return remember(req, tx, ctx, body.client_uuid, cmd.digest, saved);
}
/** Whether a contact's name or organization holds the searched text, whatever its accents, capitals or spacing; a name is also found by any of its words. */
const named = (d: { name: string; organization: string }, search: string | undefined) =>
  !search || foldText(`${d.name} ${d.organization}`).includes(foldText(search)) || hasWords(d.name, search);
export async function staffList(req: FastifyRequest, tx: RepositoryFactory, q: z.infer<typeof Query>) {
  const ctx = await access(req, tx);
  const rows = await tx.repo(C.hotlines).find({ where: { managed_directory: true }, limit: 501 });
  bound(rows.length);
  const visible: HotlineRow[] = [];
  for (const row of byOrder(rows)) {
    try {
      await scoped(req, tx, row.id);
    } catch (e) {
      if (e instanceof AppError && e.statusCode === 403) continue;
      throw e;
    }
    const d = state(row).data;
    if ((q.group && d.group !== q.group) || !named(d, q.search)) continue;
    visible.push(row);
  }
  const page = pageAfterId(visible, q.cursor, q.limit, 'coord-staff:');
  await auditRead(req, tx, null, 'list');
  return { ...page, items: page.items.map((r) => dto(req, r, ctx)), server_time: now(req) };
}
async function publicDto(req: FastifyRequest, tx: RepositoryFactory, row: HotlineRow) {
  const parsed = State.safeParse(row.coordination);
  if (!parsed.success) return null;
  const s = parsed.data;
  if (!published(req, s) || s.data.centre_ids.length) return null;
  try {
    if (canonicalPhone(s.data.phone) !== s.data.phone || safeWebsite(s.data.website) !== s.data.website) return null;
  } catch (e) {
    if (e instanceof AppError && (e.code === 'DIRECTORY_PHONE_UNSAFE' || e.code === 'DIRECTORY_WEBSITE_UNSAFE')) return null;
    throw e;
  }
  if (s.data.phone && (await tx.repo(C.hotlines).find({ where: { managed_directory: true, number: s.data.phone }, limit: 2 })).length !== 1)
    return null;
  const v = s.verification!;
  const t = Date.parse(now(req));
  const a = s.availability;
  const fresh = a.value !== 'unknown' && a.checked_at && a.expires_at && Date.parse(a.checked_at) <= t && t < Date.parse(a.expires_at);
  const deadline = Math.min(
    t + 30000,
    Date.parse(v.expires_at),
    Date.parse(s.data.source_expires_at),
    fresh ? Date.parse(a.expires_at!) : Infinity,
  );
  const jurisdiction = await Promise.all(s.data.barangay_ids.map(async (id) => (await tx.repo(C.barangays).require(id)).name));
  return {
    id: row.id,
    version: row.version,
    content_revision: s.content_revision,
    name: s.data.name,
    organization: s.data.organization,
    group: s.data.group,
    jurisdiction,
    phone: s.data.phone,
    website: s.data.website,
    public_location: s.data.public_location,
    public_source_label: s.data.public_source_label,
    verification_statement: 'Channel verification recorded by authorized staff' as const,
    checked_at: v.checked_at,
    verification_expires_at: v.expires_at,
    fallback: s.data.fallback,
    availability: fresh ? a.value : ('unknown' as const),
    availability_checked_at: fresh ? a.checked_at : null,
    availability_expires_at: fresh ? a.expires_at : null,
    server_time: now(req),
    valid_until: new Date(deadline).toISOString(),
    dial_requires_fresh_detail: true as const,
  };
}
export async function publicDetail(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const row = await tx.repo(C.hotlines).get(id);
  const result = row?.managed_directory ? await publicDto(req, tx, row) : null;
  if (!result) throw new AppError(404, 'PUBLIC_CONTACT_UNAVAILABLE', 'Current published contact unavailable');
  return result;
}
export async function publicList(req: FastifyRequest, tx: RepositoryFactory, q: z.infer<typeof Query>) {
  const rows = await tx.repo(C.hotlines).find({ where: { managed_directory: true }, limit: 501 });
  bound(rows.length);
  const eligible = [];
  for (const r of byOrder(rows)) {
    const p = await publicDto(req, tx, r);
    if (p) eligible.push(p);
  }
  const safe = eligible.filter((p) => (!q.group || p.group === q.group) && named(p, q.search));
  const page = pageAfterId(safe, q.cursor, q.limit, 'coord-public:');
  return {
    ...page,
    availability: eligible.length ? ('available' as const) : ('unavailable' as const),
    server_time: now(req),
    valid_until: new Date(Math.min(Date.parse(now(req)) + 30000, ...eligible.map((p) => Date.parse(p.valid_until)))).toISOString(),
  };
}
/** Guard both legacy writes and public projection: managed lifecycle cannot be bypassed through shown+number. */
export async function assertLegacyChannel(tx: RepositoryFactory, number: string | null | undefined) {
  if (!number) return;
  const normalized = number.replace(/[() -]/g, '');
  if ((await tx.repo(C.hotlines).find({ where: { managed_directory: true, number: normalized }, limit: 1 })).length)
    throw new AppError(409, 'MANAGED_DIRECTORY_CHANNEL', 'Use managed coordination lifecycle for this channel');
}
export function assertLegacyRow(row: HotlineRow) {
  if (row.managed_directory) throw new AppError(409, 'MANAGED_DIRECTORY_CONTACT', 'Use managed coordination lifecycle and current scope');
}
export async function legacyPublicRows(tx: RepositoryFactory) {
  const [shown, managed] = await Promise.all([
    tx.repo(C.hotlines).find({ where: { shown: true }, limit: 501 }),
    tx.repo(C.hotlines).find({ where: { managed_directory: true }, limit: 501 }),
  ]);
  bound(shown.length);
  bound(managed.length);
  const phones = new Set(managed.map((r) => r.number));
  return shown.filter(
    (r) =>
      !r.managed_directory && r.number && ((r.kind === 'emergency' && r.number === '911') || !phones.has(r.number.replace(/[() -]/g, ''))),
  );
}
export async function validateAccess(tx: RepositoryFactory, a: AccessType) {
  for (const id of a.office_ids) await tx.repo(C.offices).require(id);
  for (const id of a.barangay_ids) await tx.repo(C.barangays).require(id);
  for (const id of a.event_ids) await tx.repo(C.damageEvents).require(id);
  if (a.centre_ids.length)
    throw new AppError(503, 'DIRECTORY_CENTRE_AUTHORITY_UNAVAILABLE', 'Center assignments cannot be checked right now. Try again shortly.');
}
