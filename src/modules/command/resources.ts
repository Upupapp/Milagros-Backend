import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { C, type CommandCaseRow, type CommandResourceRow, type StaffProfileRow } from '../../data/collections.ts';
import { findWithin } from '../../lib/row-limits.ts';
import { AppError } from '../../lib/errors.ts';
import { NotFoundError, type RepositoryFactory } from '../../ports/repository.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { hash } from '../damage/service.ts';
import { access, officeAllowed } from './access.ts';
import type { Dispatch, ResourceCheck, ResourceCreate, ResourceEdit, ResourceFields } from './schemas.ts';

/** The most command office assignments, or Super Admins, the responder list reads; past it, 409 TOO_MANY_RECORDS. */
const RESPONDERS_MAX = 2000;
/**
 * Owner (17 Dec 2026): every staff person GET /staff/command-people/{personId} resolves for this office, by name, for the
 * team page's People picker. An officer without Admin users could only type staff IDs. The rule is the same: an enabled
 * staff account with this command office assigned, or a Super Admin. Office assignments are one small row per assigned
 * person and keep their offices as a list, which no index reaches, so they are read within RESPONDERS_MAX; Super Admins,
 * profiles and accounts come by index.
 */
export async function responderChoices(tx: RepositoryFactory, officeId: string) {
  const assigned = (await findWithin(tx.repo(C.commandAccess), {}, RESPONDERS_MAX, 'command office assignments'))
    .filter((r) => r.office_ids.includes(officeId))
    .map((r) => r.person_id);
  const profiles = new Map<string, StaffProfileRow>();
  for (const p of [
    ...(assigned.length ? await tx.repo(C.staffProfiles).find({ in: { person_id: assigned } }) : []),
    ...(await findWithin(tx.repo(C.staffProfiles), { where: { super_admin: true } }, RESPONDERS_MAX, 'Super Admins')),
  ])
    profiles.set(p.id, p);
  const rows = [...profiles.values()];
  const users = new Map((rows.length ? await tx.repo(C.users).find({ in: { id: rows.map((p) => p.user_id) } }) : []).map((u) => [u.id, u]));
  return {
    items: rows
      .filter((p) => {
        const u = users.get(p.user_id);
        return !!u && u.kind === 'staff' && !u.disabled_at;
      })
      .map((p) => ({ person_id: p.person_id, name: p.display_name, role: p.role_title || null }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.person_id.localeCompare(b.person_id)),
  };
}
export async function canonicalPerson(tx: RepositoryFactory, id: string) {
  const profile = await tx.repo(C.staffProfiles).findOne({ person_id: id });
  const user = profile ? await tx.repo(C.users).get(profile.user_id) : null;
  if (!profile || !user || user.kind !== 'staff' || user.disabled_at)
    throw new AppError(400, 'INVALID_RESPONDER', 'Choose an active staff member as the responder.');
  return profile;
}
async function validFields(tx: RepositoryFactory, data: z.infer<typeof ResourceFields>, checkedAt?: string) {
  await tx.repo(C.offices).require(data.office_id);
  if (
    new Set(data.barangay_ids).size !== data.barangay_ids.length ||
    new Set(data.member_person_ids).size !== data.member_person_ids.length
  )
    throw new AppError(400, 'DUPLICATE_RESOURCE_REFERENCE', 'Roster/service area references must be unique');
  for (const id of data.barangay_ids) await tx.repo(C.barangays).require(id);
  const people = [];
  for (const id of new Set([data.lead_person_id, ...data.member_person_ids])) {
    const profile = await canonicalPerson(tx, id);
    const user = await tx.repo(C.users).require(profile.user_id);
    const acl = await tx.repo(C.commandAccess).findOne({ person_id: id });
    if (checkedAt && [profile.updated_at, user.updated_at, acl?.updated_at ?? ''].some((at) => at > checkedAt))
      throw new AppError(
        400,
        'INVALID_READINESS_TIME',
        'Inspect the resource again: its responder or office changed after the last inspection.',
      );
    if (!profile.super_admin && !acl?.office_ids.includes(data.office_id))
      throw new AppError(400, 'RESPONDER_OFFICE_UNAVAILABLE', 'Responder must have explicit command-office assignment');
    const service = await tx.repo(C.barangays).find({ in: { id: data.barangay_ids } });
    if (profile.scope !== 'lgu' && service.some((b) => !profile.scope.includes(b.name)))
      throw new AppError(400, 'RESPONDER_AREA_UNAVAILABLE', 'Responder scope must cover the resource service area');
    people.push({
      id,
      profile_version: profile.version,
      user_version: user.version,
      acl_id: acl?.id ?? null,
      acl_version: acl?.version ?? 0,
    });
  }
  if (data.kind !== 'equipment' && data.quantity !== 1)
    throw new AppError(400, 'RESOURCE_UNIT_IDENTITY', 'Each team or vehicle is one unit. Select several units if you need more than one.');
  if (data.kind === 'team' && !data.member_person_ids.includes(data.lead_person_id))
    throw new AppError(400, 'INVALID_TEAM_LEAD', 'The team lead must be a member of the team.');
  const keys = data.capabilities.map((c) => `${c.capability}:${c.unit}`);
  if (new Set(keys).size !== keys.length)
    throw new AppError(400, 'DUPLICATE_CAPABILITY', 'Capability/unit pairs must be unique per resource');
  return hash({
    name: data.name,
    kind: data.kind,
    office_id: data.office_id,
    barangay_ids: data.barangay_ids,
    lead_person_id: data.lead_person_id,
    member_person_ids: data.member_person_ids,
    quantity: data.quantity,
    capabilities: data.capabilities,
    notes: data.notes,
    people,
  });
}
const ready = (r: CommandResourceRow, now: string) =>
  !!r.readiness &&
  r.readiness.state === 'available' &&
  r.readiness.roster_checked &&
  r.readiness.equipment_checked &&
  r.readiness.comms_checked &&
  r.readiness.checked_at <= now &&
  r.readiness.expires_at > now;
async function resourceHistory(req: FastifyRequest, tx: RepositoryFactory, row: CommandResourceRow, action: string) {
  const ctx = await access(req, tx);
  await tx.repo(C.commandResourceHistory).insert({
    resource_id: row.id,
    actor_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    recorded_at: req.server.deps.clock.now().toISOString(),
    action,
    snapshot: row,
  });
}
/**
 * E2E 10 Dec 2026: allocation history rows (`allocated:<assignment id>`, `released:<assignment id>`) name the incident the
 * resource was sent to, by id and IR- reference, so the portal can say "Sent to IR-2026-0018" rather than a UUID. Two reads
 * by id for the whole page (its assignments, then their incidents); a row whose assignment or incident is gone reads null.
 * Other rows are returned as they are.
 */
export async function withIncidents<T extends { action: string }>(tx: RepositoryFactory, rows: readonly T[]) {
  const assignmentOf = (r: T) => /^(?:allocated|released):(.+)$/.exec(r.action)?.[1] ?? null;
  const ids = [...new Set(rows.map(assignmentOf).filter((x): x is string => !!x))];
  const assignments = new Map(
    (ids.length ? await tx.repo(C.commandAssignments).find({ in: { id: ids } }) : []).map((a) => [a.id, a.incident_id]),
  );
  const incidentIds = [...new Set(assignments.values())];
  const refs = new Map(
    (incidentIds.length ? await tx.repo(C.commandCases).find({ in: { id: incidentIds } }) : []).map((c) => [c.id, c.ref]),
  );
  return rows.map((r) => {
    const id = assignmentOf(r);
    if (!id) return r;
    const incidentId = assignments.get(id) ?? null;
    return { ...r, incident_id: incidentId, incident_ref: (incidentId && refs.get(incidentId)) || null };
  });
}
export async function effectiveReady(tx: RepositoryFactory, r: CommandResourceRow, now: string) {
  if (!r.readiness || r.readiness.checked_at > now || r.readiness.expires_at <= now)
    return { current: false, available: false, reason: 'readiness_missing_or_expired' };
  try {
    if ((await validFields(tx, r)) !== r.readiness_fingerprint)
      return { current: false, available: false, reason: 'readiness_dependency_changed' };
    if (r.readiness.state !== 'available') return { current: true, available: false, reason: r.readiness.state };
    return ready(r, now)
      ? { current: true, available: true, reason: null }
      : { current: false, available: false, reason: 'readiness_checks_missing' };
  } catch (error) {
    if (error instanceof NotFoundError || (error instanceof AppError && error.statusCode === 400))
      return { current: false, available: false, reason: 'canonical_readiness_dependency_unavailable' };
    throw error;
  }
}
/**
 * E2E 10 Dec 2026 (flow 05): where a resource, or one of its responders, is deployed right now. A team
 * whose lead was out on another incident was shown only as "readiness missing or expired", because
 * readiness cannot be checked again while a unit or its people are allocated. Each entry names the
 * incident by its reference.
 */
export async function allocatedElsewhere(tx: RepositoryFactory, r: CommandResourceRow) {
  const byIncident = new Map<string, { unit_reserved: boolean; responder_person_ids: string[] }>();
  const entry = (id: string) => {
    let e = byIncident.get(id);
    if (!e) byIncident.set(id, (e = { unit_reserved: false, responder_person_ids: [] }));
    return e;
  };
  if (r.reserved_quantity > 0)
    for (const a of await tx.repo(C.commandAssignments).find({ where: { state: 'active' } }))
      if (a.resources.some((s) => s.resource_id === r.id)) entry(a.incident_id).unit_reserved = true;
  // The people a dispatch of this unit would reserve (see allocate): a team's roster, a vehicle's driver.
  const people = r.kind === 'team' ? r.member_person_ids : r.kind === 'vehicle' ? [r.lead_person_id] : [];
  if (people.length)
    for (const p of await tx.repo(C.commandPersonReservations).find({ in: { person_id: people } }))
      entry(p.incident_id).responder_person_ids.push(p.person_id);
  const out = [];
  for (const [incident_id, e] of byIncident) {
    const c = await tx.repo(C.commandCases).get(incident_id);
    out.push({ incident_id, reference: c?.ref ?? null, ...e });
  }
  return out;
}
export async function resourceScoped(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'View') {
  const ctx = await access(req, tx, action);
  const resource = await tx.repo(C.commandResources).require(id);
  officeAllowed(ctx.offices, resource.office_id);
  if (ctx.person.scope !== 'lgu') {
    const allowed = await tx.repo(C.barangays).find({ in: { name: ctx.person.scope } });
    if (!allowed.some((b) => resource.barangay_ids.includes(b.id)))
      throw new AppError(403, 'OUT_OF_SCOPE', 'Resource does not serve your barangays');
  }
  return { ctx, resource };
}
export async function writeResource(
  req: FastifyRequest,
  tx: RepositoryFactory,
  action: 'create' | 'save' | 'check',
  id: string | null,
  body: z.infer<typeof ResourceCreate> | z.infer<typeof ResourceEdit> | z.infer<typeof ResourceCheck>,
) {
  const ctx = await access(req, tx, action === 'check' ? 'Verify' : 'Edit', true);
  const current = id ? (await resourceScoped(req, tx, id)).resource : null;
  const digest = hash({ action, id, body, acting_person_id: ctx.person.id });
  const prior = await tx.repo(C.commandCommands).findOne({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid });
  if (prior) {
    if (prior.request_hash !== digest || prior.result_kind !== 'resource')
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for a different action. Start again from the page.');
    const previous = prior.result as CommandResourceRow;
    officeAllowed(ctx.offices, previous.office_id);
    markNoChange(req);
    return previous;
  }
  let saved: CommandResourceRow;
  if (!current) {
    const { client_uuid: _uuid, ...data } = body as z.infer<typeof ResourceCreate>;
    officeAllowed(ctx.offices, data.office_id);
    await validFields(tx, data);
    saved = await tx.repo(C.commandResources).insert({ ...data, reserved_quantity: 0, readiness: null, readiness_fingerprint: null });
  } else {
    assertVersion('command_resources', current, (body as z.infer<typeof ResourceEdit>).expected_version);
    if (current.reserved_quantity > 0)
      throw new AppError(409, 'RESOURCE_ALLOCATED', 'Cancel/release active allocations before editing or rechecking a resource');
    if (action === 'save') {
      const data = (body as z.infer<typeof ResourceEdit>).data;
      if (data.office_id !== current.office_id || data.kind !== current.kind)
        throw new AppError(400, 'RESOURCE_IDENTITY_IMMUTABLE', 'Resource office/kind cannot be reassigned');
      await validFields(tx, data);
      const {
        id: _id,
        version: _version,
        created_at: _c,
        updated_at: _u,
        reserved_quantity: _q,
        readiness: _r,
        readiness_fingerprint: _f,
        ...before
      } = current;
      if (isDeepStrictEqual(data, before)) {
        markNoChange(req);
        saved = current;
      } else
        saved = await tx
          .repo(C.commandResources)
          .update(current.id, { ...data, readiness: null, readiness_fingerprint: null }, current.version);
    } else {
      const check = (body as z.infer<typeof ResourceCheck>).readiness;
      const checked_at = new Date(check.checked_at).toISOString(),
        expires_at = new Date(check.expires_at).toISOString(),
        now = req.server.deps.clock.now().toISOString();
      if (
        checked_at > now ||
        checked_at < current.updated_at ||
        expires_at <= now ||
        expires_at <= checked_at ||
        Date.parse(expires_at) - Date.parse(checked_at) > 24 * 3600000
      )
        throw new AppError(
          400,
          'INVALID_READINESS_TIME',
          'Readiness must follow latest edit/release, be currently valid, nonfuture checked and expire within24 hours',
        );
      const readiness_fingerprint = await validFields(tx, current, checked_at);
      if (check.state === 'available' && (!check.roster_checked || !check.equipment_checked || !check.comms_checked))
        throw new AppError(400, 'READINESS_CHECKS_REQUIRED', 'Available needs roster/equipment/communications confirmation');
      const readiness = { ...check, checked_at, expires_at, actor_user_id: ctx.user.id, acting_person_id: ctx.person.id, recorded_at: now };
      saved = await tx.repo(C.commandResources).update(current.id, { readiness, readiness_fingerprint }, current.version);
    }
  }
  if (saved !== current) {
    if (action !== 'check') {
      for (const area of await tx.repo(C.commandResourceAreas).find({ where: { resource_id: saved.id } }))
        await tx.repo(C.commandResourceAreas).delete(area.id, area.version);
      for (const barangay_id of saved.barangay_ids)
        await tx.repo(C.commandResourceAreas).insert({ resource_id: saved.id, office_id: saved.office_id, barangay_id });
    }
    await resourceHistory(req, tx, saved, action);
    await appendAudit(tx, req, {
      action: `command.resource_${action}`,
      entity: 'command_resource',
      entity_id: saved.id,
      before: current,
      after: saved,
    });
  }
  await tx
    .repo(C.commandCommands)
    .insert({ actor_user_id: ctx.user.id, client_uuid: body.client_uuid, request_hash: digest, result_kind: 'resource', result: saved });
  return saved;
}
export async function allocate(req: FastifyRequest, tx: RepositoryFactory, incident: CommandCaseRow, body: z.infer<typeof Dispatch>) {
  const ctx = await access(req, tx, 'Dispatch');
  if (
    incident.phase !== 'validated' ||
    incident.verified_revision !== incident.content_revision ||
    incident.triage?.decision !== 'validate'
  )
    throw new AppError(409, 'INCIDENT_NOT_VALIDATED', 'Validate current incident content before dispatch');
  if (new Set(body.resources.map((r) => r.resource_id)).size !== body.resources.length)
    throw new AppError(400, 'DUPLICATE_RESOURCE', 'Select each resource once with its quantity');
  const now = req.server.deps.clock.now().toISOString();
  const resources = [];
  const people = new Set<string>();
  const teamPeople = new Set<string>();
  let leadFound = false;
  const capacities = new Map<string, number>();
  const outside: { resource_id: string; reason: string }[] = [];
  for (const selection of body.resources) {
    const { resource: r } = await resourceScoped(req, tx, selection.resource_id, 'Dispatch');
    // The dispatcher may see this unit (resourceScoped), so a refusal names it.
    assertVersion('command_resources', r, selection.expected_version, r.name);
    // Sakuna live test S2.39 (25 Dec 2026): a unit that does not serve the incident's barangay can still be sent, with the
    // dispatcher's reason (nearest available, say), so a barangay no team covers is not a dead end at night. The
    // dispatcher's own access to the unit (resourceScoped), readiness, capacity and crew checks stay as they are.
    const serves = r.barangay_ids.includes(incident.barangay_id),
      reason = serves ? null : (selection.outside_area_reason?.trim() ?? '');
    if (reason === '')
      throw new AppError(
        409,
        'RESOURCE_NOT_AVAILABLE',
        `${r.name} does not usually serve ${incident.barangay}. To send it there anyway, give the reason (for example, the nearest available team).`,
        { resource_id: r.id, reason: 'outside_area' },
      );
    if (reason) outside.push({ resource_id: r.id, reason });
    // E2E 10 Dec 2026 (flow 05): a unit, or its crew, deployed elsewhere is reported as that, before readiness.
    const busy = await allocatedElsewhere(tx, r);
    const crew = busy.find((b) => b.responder_person_ids.length);
    if (crew)
      throw new AppError(
        409,
        'RESPONDER_ALREADY_ALLOCATED',
        `A selected responder is already deployed on ${crew.reference ?? 'another incident'}. Release them there first, or choose another team.`,
        { person_id: crew.responder_person_ids[0]!, incident_id: crew.incident_id, reference: crew.reference, allocated_to: busy },
      );
    if (busy.length && r.quantity - r.reserved_quantity < selection.quantity)
      throw new AppError(
        409,
        'RESOURCE_NOT_AVAILABLE',
        `${r.name} is deployed on ${[...new Set(busy.map((b) => b.reference ?? 'another incident'))].join(', ')}. Release it there first, or choose another unit.`,
        { resource_id: r.id, reason: 'allocated_to_incident', allocated_to: busy },
      );
    if (!(await effectiveReady(tx, r, now)).available || r.quantity - r.reserved_quantity < selection.quantity)
      throw new AppError(409, 'RESOURCE_NOT_AVAILABLE', 'Review current area/readiness/capacity before allocating', { resource_id: r.id });
    await validFields(tx, r);
    if (r.kind === 'team') {
      for (const person of r.member_person_ids) {
        if (teamPeople.has(person))
          throw new AppError(
            409,
            'OVERLAPPING_TEAM_ROSTER',
            'The selected teams share responders, so their capacity would be counted twice. Choose teams that do not share members.',
          );
        teamPeople.add(person);
        people.add(person);
      }
      if (r.lead_person_id === body.lead_person_id) leadFound = true;
    }
    if (r.kind === 'vehicle') people.add(r.lead_person_id);
    for (const c of r.capabilities) {
      const key = `${c.capability}:${c.unit}`;
      capacities.set(key, (capacities.get(key) ?? 0) + c.quantity * selection.quantity);
    }
    resources.push({ resource_id: r.id, quantity: selection.quantity, snapshot: r });
  }
  if (!leadFound) throw new AppError(400, 'DISPATCH_TEAM_LEAD_REQUIRED', 'Lead must be the registered lead of a selected ready team');
  // E2E 10 Dec 2026 (flow 05): the refusal names every capability that is short, with the quantity
  // needed, the quantity selected and the unit. `capability` and `unit` stay for the first shortfall.
  const shortfalls = incident.triage.requirements
    .map((need) => ({
      capability: need.capability,
      unit: need.unit,
      needed: need.quantity,
      selected: capacities.get(`${need.capability}:${need.unit}`) ?? 0,
    }))
    .filter((s) => s.selected < s.needed)
    .map((s) => ({ ...s, missing: s.needed - s.selected }));
  if (shortfalls.length)
    throw new AppError(
      409,
      'CAPABILITY_SHORTFALL',
      `The units you chose do not cover what this incident needs. Still missing: ${shortfalls
        .map((s) => `${s.capability}, ${s.missing} ${s.unit} (needs ${s.needed}, selected ${s.selected})`)
        .join('; ')}.`,
      { capability: shortfalls[0]!.capability, unit: shortfalls[0]!.unit, shortfalls },
    );
  for (const person_id of people) {
    const p = await canonicalPerson(tx, person_id);
    const acl = await tx.repo(C.commandAccess).findOne({ person_id });
    if (!p.super_admin && acl?.event_ids && incident.event_id && !acl.event_ids.includes(incident.event_id))
      throw new AppError(409, 'RESPONDER_EVENT_SCOPE', 'A selected responder is not assigned to this event');
    const held = await tx.repo(C.commandPersonReservations).findOne({ person_id });
    if (held) {
      const elsewhere = await tx.repo(C.commandCases).get(held.incident_id);
      throw new AppError(
        409,
        'RESPONDER_ALREADY_ALLOCATED',
        `A selected responder is already deployed on ${elsewhere?.ref ?? 'another incident'}. Release them there first, or choose another team.`,
        { person_id, incident_id: held.incident_id, reference: elsewhere?.ref ?? null },
      );
    }
  }
  const assignment = await tx.repo(C.commandAssignments).insert({
    incident_id: incident.id,
    office_id: incident.office_id,
    resources,
    person_ids: [...people],
    lead_person_id: body.lead_person_id,
    instructions: body.instructions,
    proposed_destination: body.proposed_destination,
    allocated_by_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
    state: 'active',
    release_reason: null,
    released_at: null,
    released_by_user_id: null,
    ...(outside.length ? { outside_area: outside } : {}),
  });
  for (const selected of resources) {
    const saved = await tx
      .repo(C.commandResources)
      .update(
        selected.resource_id,
        { reserved_quantity: selected.snapshot.reserved_quantity + selected.quantity },
        selected.snapshot.version,
      );
    await resourceHistory(req, tx, saved, `allocated:${assignment.id}`);
  }
  for (const person_id of people)
    await tx.repo(C.commandPersonReservations).insert({ person_id, incident_id: incident.id, assignment_id: assignment.id });
  return assignment;
}
export async function release(
  req: FastifyRequest,
  tx: RepositoryFactory,
  incident: CommandCaseRow,
  reason: string,
  versions?: Record<string, number>,
) {
  if (!incident.active_assignment_id) return;
  const assignment = await tx.repo(C.commandAssignments).require(incident.active_assignment_id);
  if (assignment.state !== 'active') throw new AppError(409, 'ALLOCATION_INCONSISTENT', 'Active assignment state is inconsistent');
  for (const selected of assignment.resources) {
    const current = await tx.repo(C.commandResources).require(selected.resource_id);
    if (versions) {
      const expected = versions[current.id];
      if (expected === undefined) throw new AppError(400, 'RESOURCE_VERSION_REQUIRED', 'Every allocated resource version is required');
      // The name on the assignment, which everyone who opens this incident already sees.
      assertVersion('command_resources', current, expected, selected.snapshot.name);
    }
    if (current.reserved_quantity < selected.quantity)
      throw new AppError(409, 'ALLOCATION_INCONSISTENT', 'Reserved quantity is inconsistent');
    const saved = await tx
      .repo(C.commandResources)
      .update(
        current.id,
        { reserved_quantity: current.reserved_quantity - selected.quantity, readiness: null, readiness_fingerprint: null },
        current.version,
      );
    await resourceHistory(req, tx, saved, `released:${assignment.id}`);
  }
  for (const lock of await tx.repo(C.commandPersonReservations).find({ where: { assignment_id: assignment.id } }))
    await tx.repo(C.commandPersonReservations).delete(lock.id, lock.version);
  const ctx = await access(req, tx);
  await tx.repo(C.commandAssignments).update(
    assignment.id,
    {
      state: 'released',
      release_reason: reason,
      released_at: req.server.deps.clock.now().toISOString(),
      released_by_user_id: ctx.user.id,
    },
    assignment.version,
  );
}
