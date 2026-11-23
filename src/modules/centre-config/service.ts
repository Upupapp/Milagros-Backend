import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { AppError } from '../../lib/errors.ts';
import { assertCan, assertInScope, assertSub, requireStaff } from '../access/service.ts';
import { can } from '../access/engine.ts';
import { isSessionRevoked } from '../identity/sessions.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { digest } from '../centres/service.ts';
import type { CentreState, ProfileData } from '../centres/schemas.ts';
const profileSnapshot = (p: ProfileData) => ({
  name: p.name,
  barangay_id: p.barangay_id,
  address: p.address,
  reported_capacity: p.reported_capacity,
  reported_status: p.reported_status,
});
import type { EvidenceFields, Inventory, Policy, ConfigRow, ReceiptType, BoundKey } from './schemas.ts';
import { assertWithin } from '../../lib/row-limits.ts';
export const item = 'Centre configuration';
export const actions = [
  'View',
  'Edit configuration inventory',
  'Record configuration evidence',
  'View private configuration evidence',
  'Edit configuration policy',
  'Submit configuration proposal',
  'View configuration history',
];
const now = (req: FastifyRequest) => req.server.deps.clock.now().toISOString();
const fail = (message: string) => new AppError(400, 'CONFIG_FIELDS', message);
export async function access(req: FastifyRequest, tx: RepositoryFactory, action = 'View', write = false) {
  req.staffCtx = undefined;
  const ctx = await requireStaff(req),
    user = await tx.repo(C.users).require(ctx.user.id),
    session = req.auth?.session;
  if (
    user.disabled_at ||
    user.token_version !== ctx.user.token_version ||
    (session && (session.expiresAt <= req.server.deps.clock.now() || (session.key && (await isSessionRevoked(tx, session.key)))))
  )
    throw new AppError(401, 'SESSION_REVOKED', 'Current session required');
  assertSub(ctx.person, 'sakuna', item);
  assertCan(ctx.person, 'sakuna', item, 'View');
  assertCan(ctx.person, 'sakuna', item, action);
  if (write && ctx.viewingAs) throw new AppError(403, 'CONFIG_ACTUAL_ACTOR', 'Use actual authenticated staff');
  return ctx;
}
export async function centre(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'View', write = false) {
  const ctx = await access(req, tx, action, write),
    row = await tx.repo(C.evacuationCentres).require(id);
  if (!row.managed_profile || !row.profile_state)
    throw new AppError(404, 'NOT_FOUND', 'This centre has no managed profile yet. Create its profile first.');
  assertInScope(ctx.person, 'sakuna', row.barangay);
  const history = await tx.repo(C.centreHistory).find({ where: { centre_id: id }, limit: 501 });
  assertWithin(history.length, 500, 'centre configuration records', { message: 'Narrow historical scope' });
  for (const h of history) assertInScope(ctx.person, 'sakuna', h.snapshot.barangay);
  return { ctx, centre: row, profile: row.profile_state };
}
export async function scoped(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'View', write = false) {
  await access(req, tx, action, write);
  const row = await tx.repo(C.centreConfigurations).require(id);
  return { ...(await centre(req, tx, row.centre_id, action, write)), row };
}
function privateWrite(ctx: Awaited<ReturnType<typeof access>>) {
  assertCan(ctx.person, 'sakuna', item, 'View private configuration evidence');
}
export function view(
  req: FastifyRequest,
  row: ConfigRow,
  currentProfileState: CentreState,
  ctx: Awaited<ReturnType<typeof access>>,
  current: ConfigRow = row,
) {
  const currentProfile = currentProfileState.content_revision,
    permitted = can(ctx.person, 'sakuna', item, 'View private configuration evidence'),
    t = Date.parse(now(req));
  return {
    ...row,
    evidence: row.evidence.map((e) => {
      const {
        subject,
        claimed_assessor,
        qualification_source,
        source,
        source_revision,
        effective,
        expires,
        finding,
        action,
        recorded_by,
        ...safe
      } = e;
      const reasons = ['source_authority_unverified', 'approval_policy_unset'];
      if (e.withdrawn) reasons.push('evidence_withdrawn');
      if (e.bindings.profile_revision !== currentProfile) reasons.push('profile_revision_mismatch');
      if (e.bindings.inventory_revision !== current.inventory_revision) reasons.push('inventory_revision_mismatch');
      if (e.bindings.policy_revision !== current.policy_revision) reasons.push('policy_revision_mismatch');
      if (e.room_id && current.inventory.rooms.find((r) => r.id === e.room_id)?.archived) reasons.push('room_archived');
      if (e.effective && t < Date.parse(e.effective)) reasons.push('proposed_effective_in_future');
      if (e.expires && t >= Date.parse(e.expires)) reasons.push('proposed_expiry_reached');
      if (!e.expires) reasons.push('source_validity_unset');
      return {
        ...safe,
        private: permitted
          ? { subject, claimed_assessor, qualification_source, source, source_revision, effective, expires, finding, action, recorded_by }
          : null,
        applicability: { approved: false as const, reasons },
      };
    }),
    policy: permitted ? row.policy : null,
    private_fields: permitted ? ('included' as const) : ('withheld' as const),
    current_profile: profileSnapshot(currentProfileState.profile),
    current_configuration_version: current.version,
    current_dependency_revision: current.dependency_revision,
    current_inventory_revision: current.inventory_revision,
    current_policy_revision: current.policy_revision,
    current_profile_revision: currentProfile,
    profile_matches: row.profile_revision === currentProfile,
    server_time: now(req),
    freshness: 'server_rechecked' as const,
    approval: {
      available: false as const,
      policy: 'unconfigured' as const,
      reasons: [
        'source_authority_unverified',
        'approver_policy_unset',
        'separation_policy_unset',
        'assessment_authority_unverified',
        'service_requirements_unset',
        ...(!row.inventory.rooms.some((r) => !r.archived) ? ['inventory_unset'] : []),
        ...(row.policy.expires && t >= Date.parse(row.policy.expires) ? ['proposed_policy_expiry_reached'] : []),
        ...(row.policy.effective && t < Date.parse(row.policy.effective) ? ['proposed_policy_effective_in_future'] : []),
        ...(row.proposal_status === 'withdrawn' ? ['proposal_withdrawn'] : []),
        ...(row.profile_revision !== currentProfile ? ['profile_revision_mismatch'] : []),
      ],
    },
    operational_authority: 'unavailable' as const,
    usable_capacity: null,
    occupancy: null,
    reservations: null,
  };
}
async function remember(
  req: FastifyRequest,
  tx: RepositoryFactory,
  row: ConfigRow,
  ctx: Awaited<ReturnType<typeof access>>,
  uuid: string,
  hash: string,
  action: string,
  resource?: { id: string; version: number },
) {
  const receipt: ReceiptType = {
    client_uuid: uuid,
    configuration_id: row.id,
    centre_id: row.centre_id,
    resource_kind: resource ? 'evidence' : 'configuration',
    resource_id: resource?.id ?? row.id,
    resource_version: resource?.version ?? row.version,
    configuration_version: row.version,
    dependency_revision: row.dependency_revision,
    recorded_at: now(req),
  };
  await tx.repo(C.centreConfigCommands).insert({
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    client_uuid: uuid,
    digest: hash,
    configuration_id: row.id,
    action,
    result: receipt,
  });
  return receipt;
}
async function prior(req: FastifyRequest, tx: RepositoryFactory, ctx: Awaited<ReturnType<typeof access>>, uuid: string, payload: unknown) {
  if (
    (await tx.repo(C.reviewCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid })) ||
    (await tx.repo(C.centreOriginalIntents).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid })) ||
    (await tx.repo(C.centreCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid })) ||
    (await tx.repo(C.centreImportRows).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid }))
  )
    throw new AppError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'This request was already used for a different centre action. Start again from the page.',
    );
  const hash = digest({ path: req.routeOptions.url, params: req.params, acting_person: ctx.person.id, payload }),
    command = await tx.repo(C.centreConfigCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid });
  if (command && (command.digest !== hash || command.acting_person_id !== ctx.person.id))
    throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a different action. Start again from the page.');
  if (command) {
    await scoped(req, tx, command.configuration_id, command.action, true);
    if (['Record configuration evidence', 'Edit configuration policy'].includes(command.action)) privateWrite(ctx);
    markNoChange(req);
  }
  return { hash, command };
}
async function history(
  req: FastifyRequest,
  tx: RepositoryFactory,
  row: ConfigRow,
  ctx: Awaited<ReturnType<typeof access>>,
  action: string,
) {
  assertWithin((await tx.repo(C.centreConfigHistory).count({ configuration_id: row.id })) + 1, 500, 'centre configuration records', {
    message: 'Configuration history limit',
  });
  await tx.repo(C.centreConfigHistory).insert({ configuration_id: row.id, action, actor_user_id: ctx.user.id, snapshot: row });
  await appendAudit(tx, req, {
    action: 'centre_configuration.' + action,
    entity: 'centre_configuration',
    entity_id: row.id,
    after: { version: row.version, dependency_revision: row.dependency_revision },
  });
}
const blankPolicy = () => ({
  source: '',
  source_revision: '',
  context: '',
  requirements: '',
  proposed_roles: [],
  proposed_approver_ids: [],
  separation: 'unset' as const,
  proposed_receiving_office_ids: [],
  proposed_receiving_offices: [],
  effective: null,
  expires: null,
});
export async function create(
  req: FastifyRequest,
  tx: RepositoryFactory,
  body: { client_uuid: string; centre_id: string; profile_revision: number },
) {
  const a = await centre(req, tx, body.centre_id, 'Edit configuration inventory', true),
    p = await prior(req, tx, a.ctx, body.client_uuid, body);
  if (p.command) return p.command.result;
  if (a.profile.content_revision !== body.profile_revision)
    throw new AppError(
      409,
      'CONFIG_PROFILE_CHANGED',
      'The centre profile changed since you opened it. Reload it and check your changes again.',
    );
  if (await tx.repo(C.centreConfigurations).findOne({ centre_id: body.centre_id }))
    throw new AppError(409, 'CONFIG_EXISTS', 'This centre already has a setup. Edit the existing setup instead.');
  const row = await tx.repo(C.centreConfigurations).insert({
    centre_id: body.centre_id,
    profile_revision: body.profile_revision,
    profile_snapshot: profileSnapshot(a.profile.profile),
    dependency_revision: 1,
    inventory_revision: 1,
    policy_revision: 1,
    inventory: { zones: [], rooms: [] },
    evidence: [],
    policy: blankPolicy(),
    proposal_status: 'draft',
  });
  await history(req, tx, row, a.ctx, 'create');
  return remember(req, tx, row, a.ctx, body.client_uuid, p.hash, 'Edit configuration inventory');
}
function dates(e: { effective: string | null; expires: string | null }) {
  if (e.expires && e.effective && Date.parse(e.expires) <= Date.parse(e.effective))
    throw fail('Proposed expiry must follow proposed effective time');
}
async function refs(tx: RepositoryFactory, config: string, values: { id: string; kind: string }[]) {
  for (const value of values) {
    const old = await tx.repo(C.centreConfigRefs).findOne({ resource_id: value.id });
    if (old && (old.configuration_id !== config || old.kind !== value.kind)) throw fail('Reference unavailable under this configuration');
    if (!old) await tx.repo(C.centreConfigRefs).insert({ resource_id: value.id, configuration_id: config, kind: value.kind });
  }
}
export async function change(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  kind: 'inventory' | 'policy' | 'evidence' | 'submit' | 'withdraw' | 'rebind',
  body: z.infer<typeof BoundKey> & {
    inventory?: z.infer<typeof Inventory>;
    policy?: z.infer<typeof Policy>;
    fields?: z.infer<typeof EvidenceFields>;
    evidence_id?: string;
    expected_configuration_version?: number;
  },
) {
  const action =
      kind === 'inventory' || kind === 'rebind'
        ? 'Edit configuration inventory'
        : kind === 'policy'
          ? 'Edit configuration policy'
          : kind === 'evidence'
            ? 'Record configuration evidence'
            : 'Submit configuration proposal',
    a = await scoped(req, tx, id, action, true);
  if (kind === 'policy' || kind === 'evidence') privateWrite(a.ctx);
  const p = await prior(req, tx, a.ctx, body.client_uuid, body);
  if (p.command) return p.command.result;
  const oldEvidence = body.evidence_id ? a.row.evidence.find((e) => e.id === body.evidence_id) : null;
  if (body.evidence_id && !oldEvidence) throw new AppError(404, 'NOT_FOUND', 'Evidence unavailable');
  assertVersion(oldEvidence ? 'centre_configuration_evidence' : 'centre_configuration', oldEvidence ?? a.row, body.expected_version);
  if (oldEvidence && body.expected_configuration_version !== a.row.version)
    throw new AppError(409, 'VERSION_CONFLICT', 'Compare current configuration version');
  if (
    body.profile_revision !== a.profile.content_revision ||
    (!['rebind', 'withdraw'].includes(kind) && a.row.profile_revision !== a.profile.content_revision)
  )
    throw new AppError(409, 'CONFIG_PROFILE_CHANGED', 'Explicitly compare and rebind current profile');
  const next = structuredClone(a.row);
  let resource: { id: string; version: number } | undefined;
  if (kind === 'inventory') {
    const value = body.inventory!;
    const ids = [...value.zones.map((z) => z.id), ...value.rooms.map((r) => r.id)];
    if (new Set(ids).size !== ids.length) throw fail('Unique zone and room references required');
    if (
      a.row.inventory.zones.some((z) => !value.zones.some((n) => n.id === z.id)) ||
      a.row.inventory.rooms.some((r) => !value.rooms.some((n) => n.id === r.id))
    )
      throw fail('Archive references rather than deleting them');
    const activeZones = value.zones.filter((z) => !z.archived);
    if (new Set(activeZones.map((z) => z.name.toLowerCase())).size !== activeZones.length) throw fail('Active zone names must be unique');
    const roomNames = new Set<string>();
    for (const r of value.rooms) {
      const zone = value.zones.find((z) => z.id === r.zone_id);
      if (!zone || (!r.archived && zone.archived)) throw fail('Every room needs its owning zone; archive rooms before zone');
      const priorRoom = a.row.inventory.rooms.find((old) => old.id === r.id);
      if (priorRoom && priorRoom.zone_id !== r.zone_id) throw fail('Room parent cannot be silently reassigned');
      const key = r.zone_id + '|' + r.name.toLowerCase();
      if (!r.archived && roomNames.has(key)) throw fail('Active room names must be unique per zone');
      if (!r.archived) roomNames.add(key);
    }
    await refs(tx, id, [...value.zones.map((z) => ({ id: z.id, kind: 'zone' })), ...value.rooms.map((r) => ({ id: r.id, kind: 'room' }))]);
    next.inventory = value;
    if (!isDeepStrictEqual(value, a.row.inventory)) next.inventory_revision++;
  } else if (kind === 'policy') {
    dates(body.policy!);
    const policy = { ...body.policy!, proposed_receiving_offices: [] as Array<{ id: string; version: number; name: string }> };
    if (
      new Set(policy.proposed_receiving_office_ids).size !== policy.proposed_receiving_office_ids.length ||
      new Set(policy.proposed_approver_ids).size !== policy.proposed_approver_ids.length
    )
      throw fail('Duplicate proposed references');
    for (const office of policy.proposed_receiving_office_ids) {
      const ref = await tx.repo(C.offices).require(office);
      policy.proposed_receiving_offices.push({ id: ref.id, version: ref.version, name: ref.name });
    }
    for (const person_id of policy.proposed_approver_ids)
      if (!(await tx.repo(C.staffProfiles).findOne({ person_id }))) throw fail('Proposed approver reference unavailable');
    next.policy = policy;
    if (!isDeepStrictEqual(policy, a.row.policy)) next.policy_revision++;
  } else if (kind === 'evidence') {
    const fields = body.fields!;
    dates(fields);
    if (fields.room_id && !a.row.inventory.rooms.some((r) => r.id === fields.room_id && !r.archived))
      throw fail('Evidence requires a current room in this configuration');
    if (fields.kind !== 'capacity' && fields.limit !== null) throw fail('Only capacity evidence carries a proposed person limit');
    if (
      fields.kind === 'service' &&
      ![
        'Water supply',
        'Toilets & hygiene',
        'Medical station',
        'Generator power',
        'Food area',
        'Child-friendly space',
        'PWD-accessible zones',
        'Security post',
        'Relief distribution point',
      ].includes(fields.subject)
    )
      throw fail('Use one of the nine named services');
    const bindings = {
        profile_revision: next.profile_revision,
        inventory_revision: next.inventory_revision,
        policy_revision: next.policy_revision,
      },
      same =
        oldEvidence &&
        Object.entries(fields).every(([k, v]) => isDeepStrictEqual(oldEvidence[k as keyof typeof oldEvidence], v)) &&
        isDeepStrictEqual(oldEvidence.bindings, bindings);
    const evidence = {
      ...fields,
      id: oldEvidence?.id ?? req.server.deps.ids.uuid(),
      version: oldEvidence ? (same ? oldEvidence.version : oldEvidence.version + 1) : 1,
      bindings,
      recorded_by: same ? oldEvidence.recorded_by : a.ctx.user.id,
      recorded_at: same ? oldEvidence.recorded_at : now(req),
      authorization: 'unverified' as const,
    };
    resource = evidence;
    if (oldEvidence) next.evidence = next.evidence.map((e) => (e.id === evidence.id ? evidence : e));
    else {
      assertWithin(next.evidence.length + 1, 200, 'centre configuration records', { message: 'Evidence limit' });
      await refs(tx, id, [{ id: evidence.id, kind: 'evidence' }]);
      next.evidence.push(evidence);
    }
  } else if (kind === 'rebind') {
    next.profile_revision = body.profile_revision;
    next.profile_snapshot = profileSnapshot(a.profile.profile);
  } else if (kind === 'submit') {
    if (!next.inventory.rooms.some((r) => !r.archived) || !next.evidence.length)
      throw new AppError(409, 'CONFIG_INCOMPLETE', 'Active inventory and evidence needed for proposal');
    next.proposal_status = 'submitted';
  } else {
    if (next.proposal_status !== 'submitted') throw new AppError(409, 'CONFIG_NOT_SUBMITTED', 'Only a submitted proposal can be withdrawn');
    next.proposal_status = 'withdrawn';
  }
  if (isDeepStrictEqual(next, a.row)) {
    markNoChange(req);
    return remember(req, tx, a.row, a.ctx, body.client_uuid, p.hash, action, resource);
  }
  if (!['submit', 'withdraw'].includes(kind)) {
    next.dependency_revision++;
    next.proposal_status = 'draft';
  }
  const { id: _id, version: _version, created_at: _created, updated_at: _updated, ...patch } = next;
  const saved = await tx.repo(C.centreConfigurations).update(id, patch, a.row.version);
  await history(req, tx, saved, a.ctx, kind);
  return remember(req, tx, saved, a.ctx, body.client_uuid, p.hash, action, resource);
}
export async function recover(req: FastifyRequest, tx: RepositoryFactory, uuid: string) {
  const ctx = await access(req, tx, 'View', true),
    c = await tx.repo(C.centreConfigCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: uuid });
  if (!c || c.acting_person_id !== ctx.person.id) throw new AppError(404, 'NOT_FOUND', 'No own configuration receipt');
  await scoped(req, tx, c.configuration_id, c.action, true);
  if (['Record configuration evidence', 'Edit configuration policy'].includes(c.action)) privateWrite(ctx);
  return c.result;
}
/** Original links are separate private resources; aggregate versions and original snapshots still change atomically. */
export async function originalChange(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  body: {
    client_uuid: string;
    expected_version: number;
    expected_configuration_version: number;
    profile_revision: number;
    evidence_id: string;
    file_id: string;
    reason?: string;
  },
  kind: 'attach' | 'unlink',
  apply: (version: number, evidenceVersion: number, dependency: number) => Promise<void>,
) {
  const a = await scoped(req, tx, id, 'Record configuration evidence', true);
  privateWrite(a.ctx);
  const p = await prior(req, tx, a.ctx, body.client_uuid, body);
  if (p.command) return p.command.result;
  const e = a.row.evidence.find((e) => e.id === body.evidence_id);
  if (!e) throw new AppError(404, 'NOT_FOUND', 'Saved evidence required');
  assertVersion('centre_configuration_evidence', e, body.expected_version);
  assertVersion('centre_configuration', a.row, body.expected_configuration_version);
  if (body.profile_revision !== a.profile.content_revision || a.row.profile_revision !== a.profile.content_revision)
    throw new AppError(409, 'CONFIG_PROFILE_CHANGED', 'Compare and explicitly rebind source first');
  const changed = { ...e, version: e.version + 1, recorded_by: a.ctx.user.id, recorded_at: now(req) },
    saved = await tx.repo(C.centreConfigurations).update(
      id,
      {
        evidence: a.row.evidence.map((v) => (v.id === e.id ? changed : v)),
        dependency_revision: a.row.dependency_revision + 1,
        proposal_status: 'draft',
      },
      a.row.version,
    );
  await apply(saved.version, changed.version, saved.dependency_revision);
  await history(req, tx, saved, a.ctx, 'original_' + kind);
  return remember(req, tx, saved, a.ctx, body.client_uuid, p.hash, 'Record configuration evidence', changed);
}
